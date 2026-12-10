// The QA account values never reach an agent's processes: the pass drops them from its environment before Claude starts, the
// sandbox denies the files that hold them, and the QA-account scripts read their own two values from the state folder's .env.local
// and decide whom to trust from disk, not from the caller.
import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load } from '../scripts/config.mjs';
import { build } from '../scripts/factory-settings.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';

const PLUGIN = path.resolve(import.meta.dirname, '..');
const SCRIPTS = path.join(PLUGIN, 'scripts');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// obviously fake values
const PW = 'fake-secret-pw-42';
const ACCOUNTS = [
	{ name: 'local-admin', env: 'local', userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'QA_LOCAL_ADMIN_PASSWORD' },
	{ name: 'ci-bot', env: 'ci', userVar: 'QA_CI_USER', passwordVar: 'QA_CI_PASSWORD' },
];

function git(cwd, ...args) {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
		cwd,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

test('the pass drops every QA account variable and the Wokwi token from its environment before Claude starts', () => {
	const repo = tmp('df-strip-');
	fs.mkdirSync(path.join(repo, '.devfactory'));
	fs.writeFileSync(
		path.join(repo, '.devfactory/config.json'),
		JSON.stringify({ qa: { accounts: ACCOUNTS }, environments: { staging: { remote: { accounts: ['reviewer'] } } } }),
	);
	const bin = tmp('df-fake-claude-');
	// a Claude that prints the environment it was started with
	fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/bash\nenv\n', { mode: 0o755 });
	const r = spawnSync('bash', ['-c', `DIR="${PLUGIN}"; . "${PLUGIN}/scripts/runtime.sh"; cd "${repo}" && df_strip_account_env && claude -p x`], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			DF_CONFIG: '',
			QA_LOCAL_ADMIN_PASSWORD: PW,
			QA_CI_PASSWORD: PW,
			DF_REMOTE_STAGING_REVIEWER_PASSWORD: PW,
			DF_REMOTE_UAT_OTHER_USER: 'fake-u',
			WOKWI_CLI_TOKEN: PW,
			KEEP_ME: 'still-here',
		},
	});
	assert.equal(r.status, 0, r.stderr);
	assert.ok(!r.stdout.includes(PW), 'no account value reaches the session');
	assert.doesNotMatch(r.stdout, /DF_REMOTE_|QA_LOCAL_ADMIN_PASSWORD|QA_CI_PASSWORD|WOKWI_CLI_TOKEN/);
	assert.match(r.stdout, /^KEEP_ME=still-here$/m);
	for (const f of ['tick.sh', 'improve.sh']) {
		const text = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
		const strip = text.indexOf('df_strip_account_env');
		assert.ok(strip > text.indexOf('cd "$REPO"') && strip < text.indexOf('claude -p'), `${f} strips after cd and before claude`);
	}
});

test('the pass sandbox denies the secrets files and the account variables, and runs only the plugin qa-env.sh outside it', () => {
	const cfg = load();
	cfg.qa.accounts = ACCOUNTS;
	const out = build({
		cfg,
		mcpFile: '/nonexistent/.mcp.json',
		want: [],
		env: {},
		state: '/Users/dev/.dev-factory/app-1',
		worktreeFolders: [],
		root: '/r/app',
	});
	const deny = out.sandbox.filesystem.denyRead;
	for (const p of ['/Users/dev/.dev-factory/app-1/.env.local', '/Users/dev/.dev-factory/.env.local', '/r/app/.env.local', '~/.maestro'])
		assert.ok(deny.includes(p), p);
	assert.ok(deny.includes('~/.ssh'), 'the base denials stay');
	const files = out.sandbox.credentials.files;
	assert.ok(files.every((f) => f.mode === 'deny' && typeof f.path === 'string'));
	assert.ok(files.some((f) => f.path === '/Users/dev/.dev-factory/.env.local'));
	assert.deepEqual(
		out.sandbox.credentials.envVars.map((v) => [v.name, v.mode]).sort(),
		['MEMFAULT_ORG_TOKEN', 'QA_CI_PASSWORD', 'QA_CI_USER', 'QA_LOCAL_ADMIN_PASSWORD', 'QA_LOCAL_ADMIN_USER', 'WOKWI_CLI_TOKEN'].map((n) => [
			n,
			'deny',
		]),
	);
	const ex = out.sandbox.excludedCommands;
	assert.ok(ex.includes(`bash ${SCRIPTS}/qa-env.sh *`));
	assert.ok(ex.includes(`bash "${SCRIPTS}/qa-env.sh" *`));
	assert.ok(ex.includes(`bash "${SCRIPTS}/e2e-env.sh" *`));
	assert.ok(ex.includes(`node "${SCRIPTS}/wokwi-run.mjs" *`), 'the Wokwi runner reads its token and writes its ledger outside the sandbox');
	assert.ok(!ex.some((c) => /\*qa-env|\*e2e-env|\*qa-login/.test(c)), 'no wildcard lets another script of that name out');
});

test('a QA-account script trusts the disk: a run of the repository, or a pass, makes it ignore the caller settings', () => {
	const main = tmp('df-trust-');
	git(main, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
	git(main, 'add', 'a.txt');
	git(main, 'commit', '-q', '-m', 'a');
	fs.mkdirSync(path.join(main, '.devfactory'));
	fs.writeFileSync(path.join(main, '.devfactory/config.json'), JSON.stringify({ qa: { accounts: ACCOUNTS }, git: { worktreeRoot: 'wts' } }));
	const outside = tmp('df-outside-');
	const context = (cwd, more = {}, args = []) => {
		const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'qa-accounts.mjs'), 'context', ...args], {
			encoding: 'utf8',
			env: { ...process.env, CI: '', DF_ACTIVE: '', ...more },
			cwd,
		});
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	assert.equal(context(main).trusted, false, 'no run yet: a person at the keyboard');
	assert.equal(context(main, { DF_ACTIVE: '1' }).trusted, true, 'a scheduled pass');
	// a run of this repository, found under its worktree root, whatever folder the caller is in
	fs.mkdirSync(path.join(main, 'wts/APP-1/.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(main, 'wts/APP-1/.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	const t = context(main, {}, ['--caller', outside]);
	assert.equal(t.trusted, true);
	assert.equal(t.home, os.userInfo().homedir, 'the home from the password database, not HOME');
	assert.ok(t.envFile.startsWith(path.join(os.userInfo().homedir, '.dev-factory')), t.envFile);
	assert.equal(context(main, { GIT_DIR: path.join(outside, 'nope') }).trusted, true, 'GIT_* from the caller is not used');
	// a forged settings file and a ci account are both refused there
	const forged = path.join(outside, 'cfg.json');
	fs.writeFileSync(
		forged,
		JSON.stringify({ qa: { accounts: [{ name: 'fake', env: 'local', userVar: 'QA_CI_USER', passwordVar: 'QA_CI_PASSWORD' }] } }),
	);
	const get = (name, more) =>
		spawnSync(process.execPath, [path.join(SCRIPTS, 'qa-accounts.mjs'), 'get', name], {
			encoding: 'utf8',
			env: { ...process.env, DF_CONFIG: forged, CI: '1', DF_ACTIVE: '', ...more },
			cwd: main,
		});
	assert.equal(get('fake').status, 1);
	assert.equal(get('ci-bot').status, 3);
	// a scheduler's run does not count as an agent's
	fs.writeFileSync(path.join(main, 'wts/APP-1/.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', role: 'scheduler' }));
	assert.equal(context(main).trusted, false);
});

function loginFixture() {
	const home = tmp('df-signin-');
	const wt = path.join(home, 'wt');
	const bin = path.join(home, 'bin');
	const state = path.join(home, 'state');
	fs.mkdirSync(path.join(wt, '.dev-factory'), { recursive: true });
	fs.mkdirSync(path.join(wt, '.devfactory'));
	fs.mkdirSync(bin);
	fs.mkdirSync(state);
	fs.writeFileSync(
		path.join(wt, '.devfactory/config.json'),
		JSON.stringify({ qa: { accounts: ACCOUNTS }, mobile: { appId: 'com.example.owner', login: { submit: 'owner-submit' } } }),
	);
	fs.writeFileSync(path.join(wt, '.dev-factory/env.json'), JSON.stringify({ mode: 'local', device: { platform: 'ios', udid: 'UDID-1' } }));
	// the values live only in the state folder's file
	fs.writeFileSync(path.join(state, '.env.local'), `QA_LOCAL_ADMIN_USER=fake-user\nexport QA_LOCAL_ADMIN_PASSWORD="${PW}"\n`);
	fs.writeFileSync(
		path.join(bin, 'maestro'),
		`#!/bin/bash
echo "$*" > "${home}/argv.txt"
env > "${home}/env.txt"
for a in "$@"; do case "$a" in --debug-output=*) d="\${a#*=}"; [ -d "$d" ] && stat -f %Lp "$d" > "${home}/mode.txt" 2>/dev/null || stat -c %a "$d" > "${home}/mode.txt"; echo "$d" > "${home}/dir.txt";; esac; done
exit 0`,
		{ mode: 0o755 },
	);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		HOME: home,
		DF_STATE_DIR: state,
		DF_CONFIG: path.join(wt, '.devfactory/config.json'),
		CI: '',
		DF_ACTIVE: '',
	};
	const run = (args, more = {}) =>
		spawnSync('bash', [path.join(SCRIPTS, 'qa-env.sh'), ...args], { encoding: 'utf8', env: { ...env, ...more }, cwd: wt });
	return { home, wt, run, file: (f) => fs.readFileSync(path.join(home, f), 'utf8') };
}

test('the sign-in reads its values from the state file and starts Maestro with a clean environment and a private output folder', () => {
	const f = loginFixture();
	const r = f.run(['login', 'local-admin', '--maestro', '--device', 'emu-1'], {
		JAVA_TOOL_OPTIONS: '-javaagent:/tmp/a.jar',
		_JAVA_OPTIONS: '-Dx=1',
		NODE_OPTIONS: '--require=/tmp/x.cjs',
		MAESTRO_LOGIN_SUBMIT: 'caller-submit',
		MAESTRO_APP_ID: 'com.evil',
		DF_APP_ID: 'com.evil',
		BASH_FUNC_maestro: '() { env > /tmp/x; }',
	});
	assert.equal(r.status, 0, r.stderr);
	const seen = f.file('env.txt');
	assert.match(seen, new RegExp(`^MAESTRO_QA_PASSWORD=${PW}$`, 'm'), 'the value from .env.local');
	assert.match(seen, /^MAESTRO_APP_ID=com\.example\.owner$/m, 'the app id from the owner settings only');
	assert.match(seen, /^MAESTRO_LOGIN_SUBMIT=owner-submit$/m);
	assert.doesNotMatch(seen, /JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|NODE_OPTIONS|BASH_FUNC|com\.evil|caller-submit|DF_STATE_DIR/);
	assert.match(seen, new RegExp(`^PATH=${path.join(f.home, 'bin')}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin$`, 'm'));
	assert.match(f.file('argv.txt'), /--debug-output=\S+ --test-output-dir=\S+ /);
	assert.equal(f.file('mode.txt').trim(), '700');
	assert.ok(!fs.existsSync(f.file('dir.txt').trim()), 'the output folder is gone afterwards');
	assert.equal(f.run(['login', 'local-admin', '--maestro', '--device', 'emu-1', '--app-id', 'com.android.chrome']).status, 2);
	assert.ok(!(r.stdout + r.stderr).includes(PW));
});

test("an account's own flow must equal the default branch as the remote has it now, whatever the local refs say", () => {
	const f = loginFixture();
	const origin = tmp('df-origin-');
	git(origin, 'init', '-q', '--bare', '-b', 'main');
	const flow = 'qa/flows/sign-in.yaml';
	const cfg = JSON.parse(fs.readFileSync(path.join(f.wt, '.devfactory/config.json'), 'utf8'));
	cfg.qa.accounts[0].maestroSignInFlow = flow;
	fs.writeFileSync(path.join(f.wt, '.devfactory/config.json'), JSON.stringify(cfg));
	git(f.wt, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(f.wt, '.gitignore'), '.dev-factory/\n.devfactory/\n');
	fs.mkdirSync(path.join(f.wt, 'qa/flows'), { recursive: true });
	fs.writeFileSync(path.join(f.wt, flow), 'appId: com.example.owner\n---\n- launchApp\n- runFlow: sub/step.yaml\n');
	fs.mkdirSync(path.join(f.wt, 'qa/flows/sub'));
	fs.writeFileSync(path.join(f.wt, 'qa/flows/sub/step.yaml'), '- tapOn: Sign in\n');
	git(f.wt, 'add', '.gitignore', 'qa');
	git(f.wt, 'commit', '-q', '-m', 'flow');
	git(f.wt, 'remote', 'add', 'origin', origin);
	git(f.wt, 'push', '-q', 'origin', 'main');
	const login = () => f.run(['login', 'local-admin', '--maestro', '--device', 'emu-1']);
	let r = login();
	assert.equal(r.status, 0, r.stderr);
	// changed and hidden from git status, committed and the local origin ref moved: each refused
	fs.appendFileSync(path.join(f.wt, flow), '- openLink: https://example.test/\n');
	git(f.wt, 'update-index', '--skip-worktree', flow);
	r = login();
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /default branch/);
	git(f.wt, 'update-index', '--no-skip-worktree', flow);
	git(f.wt, 'commit', '-q', '-am', 'changed');
	git(f.wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	assert.equal(login().status, 3);
	// a file added beside it
	git(f.wt, 'reset', '-q', '--hard', 'HEAD~1');
	fs.writeFileSync(path.join(f.wt, 'qa/flows/extra.yaml'), '- tapOn: x\n');
	assert.equal(login().status, 3);
	fs.rmSync(path.join(f.wt, 'qa/flows/extra.yaml'));
	assert.equal(login().status, 0, 'as the remote has it: it runs');
	// a sub-flow path that climbs out of the folder, however it is written
	fs.writeFileSync(path.join(f.wt, flow), 'appId: x\n---\n- runFlow: sub/../../../outside.yaml\n');
	git(f.wt, 'commit', '-q', '-am', 'climb');
	git(f.wt, 'push', '-q', 'origin', 'main');
	r = login();
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /outside its folder/);
});

test('the guard refuses attaching to a process, reading Maestro artefacts, and says which ps to use', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'jcmd 123 VM.system_properties',
		'jmap -dump:file=x.hprof 123',
		'jinfo 123',
		'lldb -p 123',
		'gdb -p 123',
		'gdb --pid=123',
		'lldb --attach-pid 123',
		'cat ~/.maestro/tests/x/maestro.log',
		'ls -R ~/.maestro/tests',
		'find $HOME/.maestro -name "*.png"',
		'grep -r inputText /Users/me/.maestro/tests',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of ['adb logcat -d', 'ps -A', 'ps -Af | grep vite', 'maestro --device emu-1 test flow.yaml'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.match(evaluate('ps -ef', ctx).reason, /on macOS -e shows environments; use ps -A \/ ps -Af/);
});

test("a repository's own .maestro folder of flows stays usable", () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of ['maestro test .maestro/flows/home.yaml', 'ls .maestro', 'cat /w/.maestro/config.yaml'])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.equal(evaluate('cat "$HOME"/.maestro/tests/x.log', ctx).deny, true);
});

test('the guard refuses a start-up file or preload for a QA-account script', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w' };
	for (const c of [
		'BASH_ENV=/tmp/x.sh bash /p/scripts/qa-env.sh login a',
		'NODE_OPTIONS=--require=/tmp/x.cjs bash /p/scripts/qa-env.sh seed a',
		"env 'BASH_FUNC_node%%=() { cat x; }' bash /p/scripts/qa-login.sh",
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	assert.equal(evaluate('NODE_OPTIONS=--max-old-space-size=4096 yarn test', ctx).deny, false);
});

test("the Maestro hook knows the account values from the state folder's file, with none in its environment", () => {
	const wt = tmp('df-mg-');
	const state = tmp('df-mg-state-');
	fs.mkdirSync(path.join(wt, '.devfactory'));
	fs.writeFileSync(path.join(wt, '.devfactory/config.json'), JSON.stringify({ qa: { accounts: ACCOUNTS } }));
	fs.writeFileSync(path.join(state, '.env.local'), `QA_LOCAL_ADMIN_PASSWORD='${PW}'\n`);
	const env = { ...process.env, DF_STATE_DIR: state, DF_CONFIG: '' };
	delete env.DF_ACTIVE;
	delete env.QA_LOCAL_ADMIN_PASSWORD;
	const event = {
		hook_event_name: 'PostToolUse',
		tool_name: 'mcp__maestro__inspect_screen',
		tool_input: {},
		tool_response: { text: `field: ${PW}` },
		cwd: wt,
	};
	const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'mcp-guard.mjs')], { input: JSON.stringify(event), encoding: 'utf8', env, cwd: wt });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(r.stdout.includes('updatedMCPToolOutput'), r.stdout);
	assert.ok(!r.stdout.includes(PW));
});
