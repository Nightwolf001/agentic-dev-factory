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
	fs.writeFileSync(path.join(wt, '.devfactory/config.json'), JSON.stringify({ qa: { accounts }, environment: { seedCommand } }));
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
		DF_APP_ID: 'com.example.app',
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
	return { home, wt, run, file: (f) => fs.readFileSync(path.join(home, f), 'utf8') };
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
	assert.match(r.stdout, /Input text \*\*\*/);
	assert.doesNotMatch(r.stdout + r.stderr, new RegExp(LOCAL_PASSWORD));
	assert.match(r.stderr, /signed in as the QA account \(QA_LOCAL_ADMIN_USER\)/);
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
		DF_APP_ID: 'com.example.app',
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
