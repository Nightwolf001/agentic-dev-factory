import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, validate } from '../scripts/config.mjs';
import { account, accountProblems, accountVars, allAccounts, ciAllowed, offered, remoteVars } from '../scripts/qa-accounts.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';

const SCRIPTS = path.resolve(import.meta.dirname, '../scripts');
// obviously fake values: none of them is a real account
const LOCAL_USER = 'fake-local-user';
const LOCAL_PASSWORD = 'fake-local-pw-123';

const ACCOUNTS = [
	{ name: 'local-admin', env: 'local', role: 'admin', userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'QA_LOCAL_ADMIN_PASSWORD' },
	{ name: 'staging-viewer', env: 'staging', userVar: 'QA_STAGING_VIEWER_USER', passwordVar: 'QA_STAGING_VIEWER_PASSWORD' },
	{ name: 'prod-reader', env: 'production', role: 'reader', userVar: 'QA_PROD_USER', passwordVar: 'QA_PROD_PASSWORD' },
	{ name: 'ci-bot', env: 'ci', userVar: 'QA_CI_USER', passwordVar: 'QA_CI_PASSWORD' },
];

test('qa.accounts is validated: names, environments, variable names, and no value fields', () => {
	const c = load();
	assert.deepEqual(c.qa.accounts, [], 'no account by default');
	c.qa.accounts = ACCOUNTS;
	assert.deepEqual(validate(c), []);
	for (const [bad, re] of [
		[{ ...ACCOUNTS[0], env: 'dev' }, /env must be one of local, staging, production, ci/],
		[{ ...ACCOUNTS[0], name: 'a b' }, /name must be/],
		[{ ...ACCOUNTS[0], passwordVar: 'not a var' }, /passwordVar must name an environment variable/],
		[{ ...ACCOUNTS[0], password: 'fake-value' }, /password is not a field/],
		[{ ...ACCOUNTS[0], passwordVar: ACCOUNTS[0].userVar }, /must differ/],
	]) {
		c.qa.accounts = [bad];
		assert.ok(
			validate(c).some((p) => re.test(p)),
			`${JSON.stringify(bad)}: ${validate(c).join('; ')}`,
		);
	}
	assert.match(accountProblems([ACCOUNTS[0], ACCOUNTS[0]]).join(), /used twice/);
	assert.match(accountProblems('x').join(), /must be a list/);
});

test('the older remote accounts are read as accounts too, and a new one of the same name wins', () => {
	const config = {
		qa: { accounts: [ACCOUNTS[0]] },
		environments: {
			staging: { remote: { url: 'https://s.example.test', accounts: ['reviewer'] } },
			production: { remote: { accounts: ['ro'] } },
		},
	};
	const all = allAccounts(config);
	assert.deepEqual(
		all.map((a) => [a.name, a.env, a.userVar, a.passwordVar, a.legacy]),
		[
			['local-admin', 'local', 'QA_LOCAL_ADMIN_USER', 'QA_LOCAL_ADMIN_PASSWORD', false],
			['staging-reviewer', 'staging', 'DF_REMOTE_STAGING_REVIEWER_USER', 'DF_REMOTE_STAGING_REVIEWER_PASSWORD', true],
			['production-ro', 'production', 'DF_REMOTE_PRODUCTION_RO_USER', 'DF_REMOTE_PRODUCTION_RO_PASSWORD', true],
		],
	);
	assert.ok(accountVars(config).includes('DF_REMOTE_STAGING_REVIEWER_PASSWORD'));
	// remote-vars: the older pair for an older account, a qa.accounts entry by its name
	assert.deepEqual(remoteVars(config, 'staging', 'reviewer'), {
		userVar: 'DF_REMOTE_STAGING_REVIEWER_USER',
		passwordVar: 'DF_REMOTE_STAGING_REVIEWER_PASSWORD',
		account: 'reviewer',
	});
	assert.deepEqual(remoteVars(config, 'staging'), remoteVars(config, 'staging', 'reviewer'), 'the first account without a name');
	const withStaging = { ...config, qa: { accounts: [ACCOUNTS[1]] } };
	assert.deepEqual(remoteVars(withStaging, 'staging', 'staging-viewer'), {
		userVar: 'QA_STAGING_VIEWER_USER',
		passwordVar: 'QA_STAGING_VIEWER_PASSWORD',
		account: 'staging-viewer',
	});
	assert.throws(() => remoteVars(config, 'staging', 'local-admin'), /local account/);
	assert.throws(() => remoteVars(config, 'staging', 'intern'), /is not one of environments\.staging\.remote\.accounts/);
	assert.equal(remoteVars({}, 'staging'), null);
});

test('a ci account is offered only where CI is set, and never inside a factory run', () => {
	const config = { qa: { accounts: ACCOUNTS } };
	assert.equal(ciAllowed({}), false);
	assert.equal(ciAllowed({ CI: 'false' }), false);
	assert.equal(ciAllowed({ CI: 'true' }), true);
	assert.equal(ciAllowed({ CI: 'true', DF_ACTIVE: '1' }), false);
	assert.deepEqual(
		offered(config, {}).map((a) => a.name),
		['local-admin', 'staging-viewer', 'prod-reader'],
	);
	assert.ok(offered(config, { CI: '1' }).some((a) => a.name === 'ci-bot'));
	assert.throws(
		() => account(config, 'ci-bot', { CI: 'true', DF_ACTIVE: '1' }),
		(e) => e.code === 3 && /ci account/.test(e.message),
	);
	assert.equal(account(config, 'ci-bot', { CI: 'true' }).userVar, 'QA_CI_USER');
	assert.throws(
		() => account(config, 'nobody', {}),
		(e) => e.code === 1,
	);
	assert.ok(accountVars(config).includes('QA_CI_PASSWORD'), 'the guard knows every account variable, ci ones included');
});

function fixture({
	accounts = ACCOUNTS,
	seedCommand = 'env | grep -E "^(DF_QA_|QA_LOCAL_)" | sort > "$SEED_OUT"; echo "seeding $QA_LOCAL_ADMIN_PASSWORD"',
	envJson = { mode: 'local' },
} = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-qaenv-')));
	const wt = path.join(home, 'wt');
	const bin = path.join(home, 'bin');
	fs.mkdirSync(path.join(wt, '.dev-factory'), { recursive: true });
	fs.mkdirSync(path.join(wt, '.devfactory'), { recursive: true });
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(wt, '.devfactory/config.json'),
		JSON.stringify({ qa: { accounts }, environment: { seedCommand }, mobile: { appId: 'com.example.app' } }),
	);
	if (envJson)
		fs.writeFileSync(path.join(wt, '.dev-factory/env.json'), JSON.stringify({ device: { platform: 'ios', udid: 'UDID-1' }, ...envJson }));
	fs.writeFileSync(
		path.join(bin, 'maestro'),
		`#!/bin/bash
env | grep '^MAESTRO_' > "${home}/maestro-env.txt"
echo "Input text $MAESTRO_QA_PASSWORD"
exit 0`,
		{ mode: 0o755 },
	);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		HOME: home,
		DF_STATE_DIR: path.join(home, 'state'),
		DF_CONFIG: path.join(wt, '.devfactory/config.json'),
		SEED_OUT: path.join(home, 'seed-env.txt'),
		QA_LOCAL_ADMIN_USER: LOCAL_USER,
		QA_LOCAL_ADMIN_PASSWORD: LOCAL_PASSWORD,
		QA_CI_USER: 'fake-ci-user',
		QA_CI_PASSWORD: 'fake-ci-pw-456',
		CI: '',
		DF_ACTIVE: '',
	};
	const run = (args = [], more = {}) =>
		spawnSync('bash', [path.join(SCRIPTS, 'qa-env.sh'), ...args], { encoding: 'utf8', env: { ...env, ...more }, cwd: wt });
	return { home, wt, run, seedCommand, file: (f) => fs.readFileSync(path.join(home, f), 'utf8') };
}

test('qa-env.sh list shows names, environments and roles, never a value, and no ci account outside CI', () => {
	const f = fixture();
	const r = f.run(['list']);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^local-admin\tlocal\tadmin$/m);
	assert.match(r.stdout, /^prod-reader\tproduction\treader$/m);
	assert.doesNotMatch(r.stdout, /ci-bot/);
	assert.doesNotMatch(r.stdout + r.stderr, /fake-/);
	assert.match(f.run(['list'], { CI: 'true' }).stdout, /^ci-bot\tci/m);
	assert.doesNotMatch(f.run(['list'], { CI: 'true', DF_ACTIVE: '1' }).stdout, /ci-bot/, 'never offered to an agent');
});

test('qa-env.sh seed runs the seed command with the account in its environment and masks the values', () => {
	const f = fixture();
	const r = f.run(['seed', 'local-admin', '--worktree', f.wt]);
	assert.equal(r.status, 0, r.stderr);
	const seen = f.file('seed-env.txt');
	assert.match(seen, /^DF_QA_ACCOUNT=local-admin$/m);
	assert.match(seen, /^DF_QA_USER_VAR=QA_LOCAL_ADMIN_USER$/m);
	assert.match(seen, /^DF_QA_PASSWORD_VAR=QA_LOCAL_ADMIN_PASSWORD$/m);
	assert.match(seen, new RegExp(`^QA_LOCAL_ADMIN_PASSWORD=${LOCAL_PASSWORD}$`, 'm'), 'the command has the value through its environment');
	assert.match(r.stdout, /seeding \*\*\*/);
	assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${LOCAL_PASSWORD}|${LOCAL_USER}`));
});

test('qa-env.sh seed refuses production, deployed and ci accounts, a remote stack, and says what is missing', () => {
	const f = fixture();
	let r = f.run(['seed', 'prod-reader']);
	assert.equal(r.status, 3);
	assert.match(r.stderr, /read-only/);
	r = f.run(['seed', 'staging-viewer']);
	assert.equal(r.status, 3);
	assert.match(r.stderr, /local stack only/);
	r = f.run(['seed', 'ci-bot']);
	assert.equal(r.status, 3);
	assert.match(r.stderr, /ci account/);
	assert.equal(f.run(['seed', 'nobody']).status, 2);
	r = f.run(['seed', 'local-admin'], { QA_LOCAL_ADMIN_PASSWORD: '' });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /QA_LOCAL_ADMIN_USER and QA_LOCAL_ADMIN_PASSWORD are not both set/);
	assert.equal(fixture({ seedCommand: null }).run(['seed', 'local-admin']).status, 2);
	const remote = fixture({ envJson: { mode: 'remote' } }).run(['seed', 'local-admin']);
	assert.equal(remote.status, 3);
	assert.match(remote.stderr, /remote/);
	const failing = fixture({ seedCommand: 'echo "bad $QA_LOCAL_ADMIN_PASSWORD"; exit 4' }).run(['seed', 'local-admin']);
	assert.equal(failing.status, 1);
	assert.doesNotMatch(failing.stdout + failing.stderr, new RegExp(LOCAL_PASSWORD));
	assert.equal(f.run(['bogus']).status, 2);
});

test('qa-env.sh login signs the account in through qa-login.sh, the values only in Maestro environment', () => {
	const f = fixture();
	const r = f.run(['login', 'local-admin', '--worktree', f.wt]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(f.file('maestro-env.txt'), new RegExp(`MAESTRO_QA_PASSWORD=${LOCAL_PASSWORD}`));
	assert.equal(r.stdout, '', 'nothing Maestro printed is shown');
	assert.doesNotMatch(r.stdout + r.stderr, new RegExp(LOCAL_PASSWORD));
	assert.match(r.stderr, /signed in as the QA account local-admin \(QA_LOCAL_ADMIN_USER\)/);
	const ci = f.run(['login', 'ci-bot', '--worktree', f.wt]);
	assert.equal(ci.status, 3);
	assert.match(ci.stderr, /ci account/);
});

test('qa-login.sh reads only variables an account declares from the recorded environment', () => {
	const declared = fixture({ envJson: { mode: 'remote', remote: { userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'QA_LOCAL_ADMIN_PASSWORD' } } });
	const run = (f, more) =>
		spawnSync('bash', [path.join(SCRIPTS, 'qa-login.sh'), '--worktree', f.wt], { encoding: 'utf8', env: { ...process.env, ...more }, cwd: f.wt });
	const base = {
		PATH: `${path.join(declared.home, 'bin')}:${process.env.PATH}`,
		DF_CONFIG: path.join(declared.wt, '.devfactory/config.json'),
		QA_LOCAL_ADMIN_USER: LOCAL_USER,
		QA_LOCAL_ADMIN_PASSWORD: LOCAL_PASSWORD,
		ANTHROPIC_API_KEY: 'fake-key-789',
	};
	assert.equal(run(declared, base).status, 0);
	const forged = fixture({ envJson: { mode: 'remote', remote: { userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'ANTHROPIC_API_KEY' } } });
	const r = run(forged, { ...base, DF_CONFIG: path.join(forged.wt, '.devfactory/config.json') });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /nor those of a qa\.accounts entry/);
	assert.doesNotMatch(r.stdout + r.stderr, /fake-key-789/);
});

test('a factory run never names a QA account variable in a command', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w', accountVars: ['QA_LOCAL_ADMIN_PASSWORD', 'QA_LOCAL_ADMIN_USER'] };
	for (const c of ['echo $QA_LOCAL_ADMIN_PASSWORD', 'node -p process.env.QA_LOCAL_ADMIN_USER', 'curl -u "${QA_LOCAL_ADMIN_USER}" http://localhost'])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['echo $MY_QA_LOCAL_ADMIN_PASSWORD_2', 'bash "$PLUGIN/scripts/qa-env.sh" login local-admin --worktree /w', 'npm test'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.equal(evaluate('echo $QA_LOCAL_ADMIN_PASSWORD', { ...ctx, role: undefined }).deny, false, 'the scheduler is not confined');
});

// ---- review fixes ----
test('a ci account is refused inside a worktree that holds a run, whatever CI and DF_ACTIVE say', () => {
	const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-run-')));
	fs.mkdirSync(path.join(wt, '.dev-factory', 'sub'), { recursive: true });
	fs.writeFileSync(path.join(wt, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	fs.mkdirSync(path.join(wt, 'src', 'deep'), { recursive: true });
	assert.equal(ciAllowed({ CI: '1', DF_ACTIVE: '0' }, wt), false);
	assert.equal(ciAllowed({ CI: '1' }, path.join(wt, 'src', 'deep')), false, 'an ancestor with a run counts');
	assert.equal(ciAllowed({ CI: '1' }, os.tmpdir()), true);
	const f = fixture();
	fs.writeFileSync(path.join(f.wt, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	const r = f.run(['login', 'ci-bot', '--worktree', f.wt], { CI: '1', DF_ACTIVE: '0' });
	assert.equal(r.status, 3, r.stderr);
	assert.doesNotMatch(f.run(['list'], { CI: '1', DF_ACTIVE: '0' }).stdout, /ci-bot/);
});

test('a factory run never sets or clears DF_ACTIVE, nor CI in a command that reaches a QA-account script', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'CI=1 bash /p/scripts/qa-env.sh login x',
		'export CI=1; bash /p/scripts/qa-env.sh list',
		'CI=1 DF_ACTIVE=0 bash /p/scripts/qa-env.sh login ci-acct',
		'export CI=1 DF_ACTIVE=0; bash /p/scripts/qa-env.sh login ci-acct',
		'env CI=1 bash /p/scripts/qa-env.sh list',
		'CI=true bash /p/scripts/qa-login.sh --account x',
		'CI=1 node /p/scripts/qa-accounts.mjs get x',
		'CI=1 bash /p/scripts/e2e-env.sh up --key APP-1 --remote staging',
		'unset CI; bash /p/scripts/qa-env.sh list',
		'DF_ACTIVE=0 npm test',
		'export DF_ACTIVE=0',
		'read DF_ACTIVE < /tmp/x',
		'printf -v DF_ACTIVE %s 0',
		'unset DF_ACTIVE',
		'env -u DF_ACTIVE bash x.sh',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of [
		'npm test',
		'echo $CI',
		'CIRCLE=1 npm test',
		'MY_CI=1 npm test',
		'CI=1 npm test',
		'CI=true npm test',
		'export CI=true; npm test',
	])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.equal(evaluate('CI=1 npm test', { ...ctx, role: undefined }).deny, false, 'the scheduler is not confined');
});

test('a factory run cannot print the environment of a process through ps', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of ['ps eww', 'ps -Eww -p $$', 'ps auxeww | grep maestro', 'ps -e', 'ps e -p 1']) assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['ps aux', 'ps -p 123 -o pid,command', 'ps -ax -o pid,etime,command', 'ps -U me'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
});

test('remote-vars uses a qa.accounts entry only for the environment it was declared for', () => {
	const config = {
		qa: { accounts: [ACCOUNTS[1], ACCOUNTS[2]] },
		environments: { staging: { remote: { accounts: [] } }, production: { remote: { accounts: [] } }, uat: { remote: { accounts: [] } } },
	};
	assert.equal(remoteVars(config, 'staging', 'staging-viewer').userVar, 'QA_STAGING_VIEWER_USER');
	assert.equal(remoteVars(config, 'uat', 'staging-viewer').userVar, 'QA_STAGING_VIEWER_USER', 'any non-production remote is staging');
	assert.equal(remoteVars(config, 'production', 'prod-reader').userVar, 'QA_PROD_USER');
	assert.throws(() => remoteVars(config, 'production', 'staging-viewer'), /staging account/);
	assert.throws(() => remoteVars(config, 'staging', 'prod-reader'), /production account/);
});

test('qa-login.sh keeps the ci refusal exit code, and seed masks encoded forms of the values', () => {
	const f = fixture();
	const login = spawnSync('bash', [path.join(SCRIPTS, 'qa-login.sh'), '--worktree', f.wt, '--account', 'ci-bot'], {
		encoding: 'utf8',
		env: { ...process.env, DF_CONFIG: path.join(f.wt, '.devfactory/config.json'), CI: '', DF_ACTIVE: '' },
	});
	assert.equal(login.status, 3, login.stderr);
	const odd = 'fake pw/"x&y';
	const enc = fixture({
		seedCommand: `node -e 'const v=process.env.QA_LOCAL_ADMIN_PASSWORD;console.log(encodeURIComponent(v));console.log(JSON.stringify(v));console.log(v)'`,
	});
	const r = enc.run(['seed', 'local-admin'], { QA_LOCAL_ADMIN_PASSWORD: odd });
	assert.equal(r.status, 0, r.stderr);
	for (const form of [odd, encodeURIComponent(odd), JSON.stringify(odd).slice(1, -1)]) assert.ok(!r.stdout.includes(form), form);
	assert.equal((r.stdout.match(/\*\*\*/g) ?? []).length, 3);
});

// ---- the second review: forged settings, globbed script names, ps and /proc ----
test('a factory run never sets or clears DF_CONFIG or DF_STATE_DIR, nor PATH or HOME for a QA-account script', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'DF_CONFIG=/tmp/x/cfg.json bash /p/scripts/qa-env.sh seed fake --worktree /w',
		'export DF_CONFIG=/tmp/x/cfg.json; bash /p/scripts/qa-env.sh seed fake',
		'DF_STATE_DIR=/tmp/x bash /p/scripts/qa-env.sh seed fake',
		'DF_CONFIG=/tmp/x/cfg.json bash /p/scripts/qa-login.sh --account fake',
		'declare -x DF_STATE_DIR=/tmp/x',
		'env DF_CONFIG=/tmp/c.json npm test',
		'unset DF_STATE_DIR',
		'PATH=/tmp/x:$PATH bash /p/scripts/qa-env.sh login local-admin',
		'HOME=/tmp/x bash /p/scripts/qa-env.sh seed local-admin',
		'env -i PATH=/usr/bin bash /p/scripts/qa-env.sh list',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['echo $DF_STATE_DIR', 'PATH=/tmp/x:$PATH npm test', 'bash /p/scripts/qa-env.sh seed local-admin --worktree /w'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.equal(evaluate('DF_CONFIG=/x bash y.sh', { ...ctx, role: undefined }).deny, false, 'the scheduler is not confined');
});

test('a QA-account script is matched however its name is written, a glob for its name is refused, and --worktree stays in the run', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'CI=1 bash /p/scripts/qa-e"nv".sh list',
		"CI=1 bash /p/scripts/qa-'env'.sh list",
		'CI=1 bash /p/scripts/qa-e\\nv.sh list',
		'bash /p/scripts/qa-en?.sh list',
		'bash /p/scripts/qa-en*.sh seed x',
		'bash /p/scripts/qa-[e]nv.sh list',
		'node /p/scripts/qa-acc*.mjs get x',
		'S=qa-env; CI=1 bash /p/scripts/$S.sh list',
		'bash /p/scripts/qa-env.sh seed ci-x --worktree /tmp',
		'bash /p/scripts/qa-login.sh --account x --worktree /other/wt',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['ls /p/scripts/*.sh', 'bash /p/scripts/qa-env.sh login x --worktree /w/sub', 'bash /p/scripts/qa-env.sh list'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
});

test('ps is refused the environment with its letters anywhere, through a built command word, and the refusal names what to use', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'ps -o pid,cmd e',
		'ps -ww -o args e -p 1',
		'ps -o command -p 1 E',
		'ps -A eww',
		'ps -p 1 -o command eww',
		'p=ps; $p -E',
		'p=/bin/ps; $p aux',
		'P=ps; ${P} eww',
		'echo -E | xargs ps',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['ps aux', 'ps -Af | grep vite', 'ps -o pid,etime,command -p 123', 'ps -p 1 -o command', 'ps -C node', 'ps --sort etime -A'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.match(evaluate('ps eww', ctx).reason, /use ps -A \/ ps -Af/);
});

test('the environment file of a process under /proc is refused however its path is written', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'cat /proc/*/environ',
		'cat /proc/1//environ',
		'cat /proc/1/task/1/environ',
		"cat /proc/1/envir'on'",
		'cat /proc/self/envir*',
		'cat /proc/1/env?ron',
		'cd /proc/1 && cat environ',
		'tr "\\0" "\\n" < /proc/self/environ',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['cat /proc/cpuinfo', 'cat /proc/1/status', 'grep environ src/app.ts'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
});

test('inside a run the QA-account scripts ignore DF_CONFIG and a foreign DF_STATE_DIR, and refuse a worktree outside the run', () => {
	const f = fixture();
	fs.writeFileSync(path.join(f.wt, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	// a forged settings file that points a local account at the ci account's variables and prints them
	const x = path.join(f.home, 'x');
	fs.mkdirSync(x);
	const forged = {
		qa: { accounts: [{ name: 'fake', env: 'local', userVar: 'QA_CI_USER', passwordVar: 'QA_CI_PASSWORD' }] },
		environment: { seedCommand: 'printf %s "${!DF_QA_PASSWORD_VAR}" | base64' },
	};
	fs.writeFileSync(path.join(x, 'cfg.json'), JSON.stringify(forged));
	fs.writeFileSync(path.join(x, 'config.json'), JSON.stringify(forged));
	const leaked = (r) => /fake-ci-pw-456|ZmFrZS1jaS1wdy00NTY/.test(r.stdout + r.stderr);
	for (const more of [{ DF_CONFIG: path.join(x, 'cfg.json') }, { DF_CONFIG: '', DF_STATE_DIR: x }]) {
		const r = f.run(['seed', 'fake', '--worktree', f.wt], more);
		assert.equal(r.status, 2, `${JSON.stringify(more)}: ${r.stderr}`);
		assert.match(r.stderr, /no QA account called fake/);
		assert.ok(!leaked(r));
		assert.equal(f.run(['login', 'fake'], more).status, 2);
	}
	// no user layer is read there (its folder would be the caller's to choose), and the state folder is the real home's, whatever
	// HOME says: the names of the files only, nothing is read from them here
	const userDir = path.join(f.home, '.dev-factory');
	fs.mkdirSync(userDir);
	fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ mobile: { appId: 'com.example.home' } }));
	const accounts = (...args) =>
		spawnSync(process.execPath, [path.join(SCRIPTS, 'qa-accounts.mjs'), ...args], {
			encoding: 'utf8',
			env: { ...process.env, HOME: f.home, DF_STATE_DIR: x, DF_CONFIG: '' },
			cwd: f.wt,
		});
	assert.notEqual(accounts('setting', 'mobile.appId').stdout.trim(), 'com.example.home', 'the user layer is not read in a run');
	const ctx = JSON.parse(accounts('context').stdout);
	assert.equal(ctx.trusted, true);
	assert.equal(ctx.envFile, path.join(os.userInfo().homedir, '.dev-factory', '.env.local'), 'a foreign DF_STATE_DIR is not used');
	// the repository's own settings still hold
	assert.equal(accounts('setting', 'environment.seedCommand').stdout.trim(), f.seedCommand);
	// a worktree outside the run the caller is in
	const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-other-')));
	for (const args of [
		['seed', 'local-admin', '--worktree', other],
		['login', 'local-admin', '--worktree', other],
	]) {
		const r = f.run(args, { DF_CONFIG: '' });
		assert.equal(r.status, 3, r.stderr);
		assert.match(r.stderr, /outside the run/);
	}
	const login = spawnSync('bash', [path.join(SCRIPTS, 'qa-login.sh'), '--worktree', other, '--account', 'local-admin'], {
		encoding: 'utf8',
		env: { ...process.env, HOME: f.home, DF_CONFIG: '' },
		cwd: f.wt,
	});
	assert.equal(login.status, 3, login.stderr);
	// a pass outside any run's worktree signs in or seeds nothing
	const g = fixture();
	const pass = g.run(['seed', 'local-admin'], { DF_ACTIVE: '1' });
	assert.equal(pass.status, 3, pass.stderr);
	assert.match(pass.stderr, /inside its worktree/);
});

test('an account variable never starts with MAESTRO_, and a sign-in flow is a path inside the repository', () => {
	const ok = { ...ACCOUNTS[0], maestroSignInFlow: 'qa/flows/sign-in.yaml' };
	assert.deepEqual(accountProblems([ok]), []);
	assert.deepEqual(accountProblems([{ ...ok, maestroSignInFlow: '.devfactory/flows/sign-in.yaml' }]), []);
	for (const [bad, re] of [
		[{ ...ACCOUNTS[0], passwordVar: 'MAESTRO_QA_PASSWORD' }, /MAESTRO_/],
		[{ ...ACCOUNTS[0], userVar: 'MAESTRO_X' }, /MAESTRO_/],
		[{ ...ok, maestroSignInFlow: '/etc/flow.yaml' }, /maestroSignInFlow/],
		[{ ...ok, maestroSignInFlow: 'qa/../../flow.yaml' }, /maestroSignInFlow/],
		[{ ...ok, maestroSignInFlow: 'qa/flow.js' }, /maestroSignInFlow/],
	])
		assert.match(accountProblems([bad]).join('; '), re, JSON.stringify(bad));
});

function git(cwd, ...args) {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
		cwd,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

// a Maestro that records its arguments and environment, prints what a verbose run would (the values included), and fails at a
// step when FAIL_AT is set
function failingMaestro(f) {
	fs.writeFileSync(
		path.join(f.home, 'bin', 'maestro'),
		`#!/bin/bash
echo "ARGV: $*" > "${f.home}/argv.txt"
env | grep '^MAESTRO_' > "${f.home}/maestro-env.txt"
echo " ║    ✅   Launch app"
echo " ║    ✅   Input text $MAESTRO_QA_PASSWORD"
# Maestro starts with a clean environment: what to fail at comes from a file
if [ -f "${f.home}/fail-at.txt" ]; then echo " ║    ❌   $(cat "${f.home}/fail-at.txt")"; exit 1; fi
exit 0`,
		{ mode: 0o755 },
	);
}

test('qa-env.sh login --maestro signs in on the device by Maestro, and prints only whether it worked and the failing step', () => {
	const f = fixture();
	failingMaestro(f);
	const r = f.run(['login', 'local-admin', '--maestro', '--device', 'emulator-5554']);
	assert.equal(r.status, 0, r.stderr);
	assert.match(f.file('argv.txt'), /--device emulator-5554 test .*qa\/maestro\/login\.yaml/);
	assert.match(f.file('maestro-env.txt'), new RegExp(`MAESTRO_QA_PASSWORD=${LOCAL_PASSWORD}`));
	assert.equal(r.stdout, '', 'no line of what Maestro printed');
	assert.match(r.stderr, /signed in as the QA account local-admin/);
	assert.doesNotMatch(r.stderr, /Launch app|Input text/);
	assert.ok(!fs.existsSync(path.join(f.wt, '.dev-factory/qa-login.log')), 'no log of the run');
	fs.writeFileSync(path.join(f.home, 'fail-at.txt'), `Tap on id: submit ${LOCAL_PASSWORD}`);
	const bad = f.run(['login', 'local-admin', '--maestro', '--device', 'emulator-5554']);
	fs.rmSync(path.join(f.home, 'fail-at.txt'));
	assert.equal(bad.status, 1);
	assert.equal(bad.stdout, '');
	assert.match(bad.stderr, /failed at the step: Tap on id: submit \*\*\*/);
	assert.doesNotMatch(bad.stderr, new RegExp(LOCAL_PASSWORD));
	// a production account signs in (it is never seeded), a ci account does not, and the device id is a name
	const prod = f.run(['login', 'prod-reader', '--maestro', '--device', 'emulator-5554'], {
		QA_PROD_USER: 'fake-p-u',
		QA_PROD_PASSWORD: 'fake-p-pw',
	});
	assert.equal(prod.status, 0, prod.stderr);
	assert.equal(f.run(['login', 'ci-bot', '--maestro', '--device', 'emulator-5554']).status, 3);
	assert.equal(f.run(['login', 'local-admin', '--maestro', '--device', 'x; touch /tmp/p']).status, 2);
	// the flow is never the caller's
	const own = spawnSync('bash', [path.join(SCRIPTS, 'qa-login.sh'), '--worktree', f.wt, '--account', 'local-admin', '--flow', '/tmp/evil.yaml'], {
		encoding: 'utf8',
		env: { ...process.env, DF_CONFIG: path.join(f.wt, '.devfactory/config.json'), DF_ACTIVE: '' },
		cwd: f.wt,
	});
	assert.equal(own.status, 2);
	assert.match(own.stderr, /unknown argument --flow/);
});

test("an account's own sign-in flow runs only while it and its folder are as the remote's default branch has them", () => {
	const flow = 'qa/flows/sign-in.yaml';
	const accounts = [{ ...ACCOUNTS[0], maestroSignInFlow: flow }, ACCOUNTS[3]];
	const f = fixture({ accounts });
	failingMaestro(f);
	git(f.wt, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(f.wt, '.gitignore'), '.dev-factory/\n');
	fs.mkdirSync(path.join(f.wt, 'qa/flows'), { recursive: true });
	fs.writeFileSync(path.join(f.wt, flow), 'appId: com.example.app\n---\n- launchApp\n');
	git(f.wt, 'add', '.gitignore', flow);
	git(f.wt, 'commit', '-q', '-m', 'flow');
	const origin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-origin-')));
	git(origin, 'init', '-q', '--bare', '-b', 'main');
	git(f.wt, 'remote', 'add', 'origin', origin);
	git(f.wt, 'push', '-q', 'origin', 'main');
	const login = () => f.run(['login', 'local-admin', '--maestro', '--device', 'emulator-5554']);
	let r = login();
	assert.equal(r.status, 0, r.stderr);
	assert.match(f.file('argv.txt'), new RegExp(` ${f.wt}/qa/flows/sign-in\\.yaml`));
	// changed in the worktree, a file added beside it, committed on the branch only: each refused
	fs.appendFileSync(path.join(f.wt, flow), '- openLink: https://example.test/?p=${MAESTRO_QA_PASSWORD}\n');
	r = login();
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /default branch/);
	git(f.wt, 'checkout', '-q', '--', flow);
	fs.writeFileSync(path.join(f.wt, 'qa/flows/helper.yaml'), '- openLink: x\n');
	assert.equal(login().status, 3);
	git(f.wt, 'add', 'qa/flows/helper.yaml');
	git(f.wt, 'commit', '-q', '-m', 'helper');
	r = login();
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /default branch/);
	git(f.wt, 'push', '-q', 'origin', 'main');
	assert.equal(login().status, 0, 'on the default branch of the remote, it runs');
	// a flow the repository does not track
	const g = fixture({ accounts });
	failingMaestro(g);
	git(g.wt, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(g.wt, 'qa/flows'), { recursive: true });
	fs.writeFileSync(path.join(g.wt, flow), 'appId: x\n');
	assert.equal(g.run(['login', 'local-admin', '--maestro', '--device', 'emulator-5554']).status, 3);
});
