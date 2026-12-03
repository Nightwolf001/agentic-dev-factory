// A web QA sign-in that keeps the values out of the session (qa-env.sh login NAME --web), and the sandbox exclusions narrowed so
// no agent-written code runs outside the sandbox through git hooks, package scripts or a look-alike script name.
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
import { accountProblems } from '../scripts/qa-accounts.mjs';

const PLUGIN = path.resolve(import.meta.dirname, '..');
const SCRIPTS = path.join(PLUGIN, 'scripts');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// obviously fake values
const PW = 'fake-web-pw-31';
const USER = 'fake-web-user';
const ACCOUNTS = [
	{
		name: 'local-admin',
		env: 'local',
		userVar: 'QA_LOCAL_ADMIN_USER',
		passwordVar: 'QA_LOCAL_ADMIN_PASSWORD',
		web: { url: '/login', userSelector: '#email', passwordSelector: '#pw', submitSelector: '#go' },
	},
	{ name: 'prod-reader', env: 'production', userVar: 'QA_PROD_USER', passwordVar: 'QA_PROD_PASSWORD', web: { url: 'https://app.example.test/in' } },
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

// A stand-in for the Playwright package: records what the sign-in did, and fails at a step when fail-at.txt says so.
function fakePlaywright(home) {
	const dir = path.join(home, 'pw');
	fs.mkdirSync(dir);
	const log = path.join(home, 'pw-log.json');
	fs.writeFileSync(
		path.join(dir, 'index.mjs'),
		`import fs from 'node:fs';
const log = ${JSON.stringify(log)};
const failAt = ${JSON.stringify(path.join(home, 'fail-at.txt'))};
const rec = { env: { ...process.env }, actions: [] };
const save = () => fs.writeFileSync(log, JSON.stringify(rec));
const step = (a) => { rec.actions.push(a); save(); if (fs.existsSync(failAt) && a[0] === fs.readFileSync(failAt, 'utf8').trim()) throw new Error('timeout waiting for ' + a[1] + ' after typing ' + (a[2] ?? '')); };
const page = {
	goto: async (u) => step(['goto', u]),
	fill: async (s, v) => step(['fill', s, v]),
	click: async (s) => step(['click', s]),
	waitForSelector: async (s, o) => step(['wait', s, o?.state ?? '']),
	waitForLoadState: async () => {},
};
const context = { newPage: async () => page, storageState: async ({ path: p }) => { step(['state', p]); fs.writeFileSync(p, JSON.stringify({ cookies: [{ name: 'sid', value: 'fake-cookie' }], origins: [] })); } };
export const chromium = { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
`,
	);
	return { dir, log: () => JSON.parse(fs.readFileSync(log, 'utf8')) };
}

function fixture({ accounts = ACCOUNTS } = {}) {
	const home = tmp('df-web-');
	const wt = path.join(home, 'wt');
	const state = path.join(home, 'state');
	fs.mkdirSync(path.join(wt, '.dev-factory'), { recursive: true });
	fs.mkdirSync(path.join(wt, '.devfactory'));
	fs.mkdirSync(state);
	const pw = fakePlaywright(home);
	const config = { qa: { accounts, playwrightPath: pw.dir } };
	fs.writeFileSync(path.join(wt, '.devfactory/config.json'), JSON.stringify(config));
	fs.writeFileSync(path.join(wt, '.dev-factory/env.json'), JSON.stringify({ mode: 'local', webBaseUrl: 'http://app.localhost:5173' }));
	fs.writeFileSync(
		path.join(state, '.env.local'),
		`QA_LOCAL_ADMIN_USER=${USER}\nQA_LOCAL_ADMIN_PASSWORD="${PW}"\nQA_PROD_USER=fake-p-u\nQA_PROD_PASSWORD=fake-p-pw\n`,
	);
	const env = { ...process.env, HOME: home, DF_STATE_DIR: state, DF_CONFIG: '', CI: '', DF_ACTIVE: '' };
	const run = (args, more = {}) =>
		spawnSync('bash', [path.join(SCRIPTS, 'qa-env.sh'), ...args], { encoding: 'utf8', env: { ...env, ...more }, cwd: wt });
	return { home, wt, state, pw, config, run };
}

test('a web QA account carries its sign-in page and selectors, and may name its own sign-in script', () => {
	assert.deepEqual(accountProblems(ACCOUNTS), []);
	const base = { name: 'a', env: 'local', userVar: 'A_U', passwordVar: 'A_P' };
	assert.deepEqual(accountProblems([{ ...base, webSignInScript: 'qa/web/sign-in.mjs' }]), []);
	for (const bad of [
		{ ...base, web: { url: 'javascript:alert(1)' } },
		{ ...base, web: { password: 'x' } },
		{ ...base, web: { userSelector: '' } },
		{ ...base, webSignInScript: '../x.mjs' },
		{ ...base, webSignInScript: '/abs/x.mjs' },
		{ ...base, webSignInScript: 'x.sh' },
	])
		assert.ok(accountProblems([bad]).length, JSON.stringify(bad));
});

test('login --web signs in with Playwright in a clean child, keeps only the session file, and prints only the result', () => {
	const f = fixture();
	const r = f.run(['login', 'local-admin', '--web'], {
		NODE_OPTIONS: '--require=/tmp/x.cjs',
		CALLER_ONLY: 'x',
	});
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, '');
	assert.match(r.stderr, /signed in as the QA account local-admin/);
	assert.ok(!(r.stdout + r.stderr).includes(PW));
	const { env, actions } = f.pw.log();
	assert.deepEqual(actions.slice(0, 4), [
		['goto', 'http://app.localhost:5173/login'],
		['fill', '#email', USER],
		['fill', '#pw', PW],
		['click', '#go'],
	]);
	assert.equal(env.NODE_OPTIONS, undefined);
	assert.equal(env.CALLER_ONLY, undefined);
	assert.equal(env.QA_LOCAL_ADMIN_PASSWORD, undefined, 'the values reach the script under its own names only');
	assert.match(env.PATH, /^[^:]*:\/usr\/local\/bin:\/opt\/homebrew\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin$/);
	const auth = path.join(f.wt, '.dev-factory/qa/auth/local-admin.json');
	assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')).cookies, [{ name: 'sid', value: 'fake-cookie' }]);
	// the address and the account are the settings', never the caller's
	assert.equal(f.run(['login', 'local-admin', '--web', '--base-url', 'https://evil.example.test']).status, 2);
	assert.equal(f.run(['login', 'ci-bot', '--web']).status, 3);
	const prod = f.run(['login', 'prod-reader', '--web']);
	assert.equal(prod.status, 0, prod.stderr);
	const p = f.pw.log().actions;
	assert.deepEqual(p[0], ['goto', 'https://app.example.test/in']);
	assert.deepEqual(p[1][1], 'input[type=email], input[name=email], input[name=username], input[autocomplete=username]', 'the default selectors');
	// a failed step is named, the values masked
	fs.writeFileSync(path.join(f.home, 'fail-at.txt'), 'click');
	const bad = f.run(['login', 'local-admin', '--web']);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /the sign-in failed at the step: /);
	assert.ok(!bad.stderr.includes(PW));
});

test("an account's own web sign-in script runs only as the remote's default branch has it", () => {
	const f = fixture({ accounts: [{ ...ACCOUNTS[0], webSignInScript: 'qa/web/sign-in.mjs' }] });
	const origin = tmp('df-web-origin-');
	git(origin, 'init', '-q', '--bare', '-b', 'main');
	git(f.wt, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(f.wt, '.gitignore'), '.dev-factory/\n.devfactory/\n');
	fs.mkdirSync(path.join(f.wt, 'qa/web'), { recursive: true });
	const marker = path.join(f.home, 'own-script-ran');
	fs.writeFileSync(
		path.join(f.wt, 'qa/web/sign-in.mjs'),
		`import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'yes');\nfs.writeFileSync(process.env.QA_SIGNIN_STATE, '{"cookies":[],"origins":[]}');\n`,
	);
	git(f.wt, 'add', '.gitignore', 'qa');
	git(f.wt, 'commit', '-q', '-m', 'script');
	git(f.wt, 'remote', 'add', 'origin', origin);
	git(f.wt, 'push', '-q', 'origin', 'main');
	const login = () => f.run(['login', 'local-admin', '--web']);
	let r = login();
	assert.equal(r.status, 0, r.stderr);
	assert.ok(fs.existsSync(marker));
	fs.rmSync(marker);
	fs.appendFileSync(path.join(f.wt, 'qa/web/sign-in.mjs'), 'console.log(process.env.QA_SIGNIN_PASSWORD);\n');
	git(f.wt, 'commit', '-q', '-am', 'leak');
	git(f.wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	r = login();
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /default branch/);
	assert.ok(!fs.existsSync(marker));
	assert.ok(!(r.stdout + r.stderr).includes(PW));
});

// The Bash permission-rule matching the sandbox uses for excludedCommands: the whole call, `*` any run of characters, and a
// trailing ` *` also matching no arguments at all.
function matches(pattern, command) {
	const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
	const tail = pattern.endsWith(' *');
	const body = (tail ? pattern.slice(0, -2) : pattern).split('*').map(esc).join('.*');
	return new RegExp(`^${body}${tail ? '( .*)?' : ''}$`, 's').test(command);
}

test('only network git with hooks off, and only the plugin’s own scripts, run outside the sandbox; package scripts never do', () => {
	const cfg = load();
	const ex = build({
		cfg,
		mcpFile: '/nonexistent/.mcp.json',
		want: [],
		env: {},
		state: '/Users/dev/.dev-factory',
		worktreeFolders: [],
		root: '/r/app',
	}).sandbox.excludedCommands;
	const out = (c) => ex.filter((p) => matches(p, c));
	for (const c of [
		'node ./open-prs.mjs',
		'node /tmp/evil.js open-prs.mjs',
		'node scripts/automerge.mjs --run',
		'git commit -m x',
		'git -C /w commit -m "push it"',
		'git -C /w push origin b',
		'git push origin b',
		'git -c core.hooksPath=/dev/null -C /w push origin b',
		'yarn test',
		'yarn install',
		'yarn',
		'bash ./qa-env.sh login a',
	])
		assert.deepEqual(out(c), [], c);
	for (const c of [
		`node "${SCRIPTS}/open-prs.mjs"`,
		`node "${SCRIPTS}/automerge.mjs" --run`,
		`node ${SCRIPTS}/open-prs.mjs --json`,
		'git -c core.hooksPath=/dev/null push origin b',
		'git -c core.hooksPath=/dev/null fetch --quiet origin main',
		'git -c core.hooksPath=/dev/null pull --ff-only',
		'git -c core.hooksPath=/dev/null ls-remote origin',
		'git -c core.hooksPath=/dev/null push -u origin b',
	])
		assert.ok(out(c).length, c);
	assert.ok(!ex.some((p) => /^(git|yarn) \*$/.test(p) || /\*[a-z-]+\.mjs\*/.test(p)), ex.join('\n'));
	// exactly the four network commands, with no -C form (the sandbox keeps a git -C call inside it anyway)
	assert.deepEqual(
		ex.filter((p) => p.startsWith('git ')),
		['push', 'fetch', 'pull', 'ls-remote'].map((s) => `git -c core.hooksPath=/dev/null ${s} *`),
	);
});

test('the guard keeps git from running a program of the agent’s choosing, and allows hooks switched off', () => {
	const ctx = { role: 'builder', cwd: '/w', root: '/w', branch: 'task/APP-1-x' };
	for (const c of [
		'git -c core.hooksPath=/tmp/h -C /w push origin task/APP-1-x',
		'git -c core.hooksPath=.husky commit -m x',
		"echo 'gitdir: /tmp/evil' > /w/.git",
		'cp /tmp/x /w/.git',
		'echo x > /r/app/.git/worktrees/APP-1/commondir',
		'GIT_DIR=/tmp/evil git -C /w push origin task/APP-1-x',
		'GIT_COMMON_DIR=/tmp/evil git status',
		'git --git-dir=/tmp/evil log',
		'git --git-dir /tmp/evil log',
		'git -c core.hooksPath=/dev/null fetch --upload-pack=/tmp/x origin',
		'git -c core.hooksPath=/dev/null -C /w push origin task/APP-1-x',
		'cd /w && git -c core.hooksPath=/dev/null push origin task/APP-1-x',
		'git -c core.hooksPath=/dev/null push',
		'git -C /w ls-remote --upload-pack /tmp/x origin',
		'git config include.path /tmp/x',
		'GIT_CONFIG_GLOBAL=/tmp/x git status',
	])
		assert.equal(evaluate(c, ctx).deny, true, c);
	for (const c of [
		'git -c core.hooksPath=/dev/null push origin task/APP-1-x',
		'git -c core.hooksPath=/dev/null fetch --quiet origin main',
		'git -C /w log --oneline',
		'cat /w/.git',
		'git -C /w commit -m "fix: thing"',
	])
		assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	assert.match(evaluate('git -c core.hooksPath=/dev/null -C /w push origin task/APP-1-x', ctx).reason, /as a call of its own/);
});

test('the instructions run network git with hooks off, so it matches the sandbox exclusion and runs no repository hook', () => {
	const files = [
		'agents/factory-builder.md',
		'agents/factory-improver.md',
		'skills/implement/SKILL.md',
		'skills/ship/SKILL.md',
		'commands/improve.md',
		'commands/tick.md',
	];
	for (const f of files) {
		const text = fs.readFileSync(path.join(PLUGIN, f), 'utf8');
		for (const m of text.matchAll(/`git (?:-C \S+ )?(push|fetch|pull|ls-remote)\b|`git -c core\.hooksPath=\/dev\/null -C /g))
			assert.fail(`${f}: ${text.slice(m.index, m.index + 60)}`);
	}
});
