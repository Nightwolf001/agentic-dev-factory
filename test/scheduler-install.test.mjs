import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeStub } from './stub.mjs';
import { ROOT, SCRIPT, fixture, plistOf, slugOf } from './scheduler-fixtures.mjs';

test('install: optional plugins are installed by default, DF_INSTALL_OPTIONAL=0 skips them, and a failed install fails the run', () => {
	const f = fixture();
	const claudeCalls = () =>
		f
			.calls()
			.split('\n')
			.filter((l) => /claude plugin install/.test(l));
	let r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env: f.env, cwd: f.repo });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(
		claudeCalls().some((l) => /frontend-design@/.test(l)),
		'optional plugin installed by default',
	);
	const g = fixture();
	g.env.DF_INSTALL_OPTIONAL = '0';
	r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env: g.env, cwd: g.repo });
	assert.match(r.stdout, /frontend-design@.* is optional, skipped/);
	assert.ok(
		!g
			.calls()
			.split('\n')
			.some((l) => /claude plugin install.*frontend-design/.test(l)),
	);
	// a claude that cannot install
	const h = fixture();
	writeStub(
		path.join(h.home, 'bin/claude'),
		'#!/bin/sh\ncase "$*" in "plugin install"*) exit 1 ;; "plugin list --json"*) echo "[]" ;; esac\nexit 0\n',
	);
	r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env: h.env, cwd: h.repo });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /FAILED: claude plugin install superpowers@/);
	assert.match(r.stderr, /could not be installed/);
	// ... and the dry run never installs, so it never fails on it
	r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh')], { encoding: 'utf8', env: h.env, cwd: h.repo });
	assert.equal(r.status, 0, r.stderr);
});

test('install installs the plugins at user scope by default, and at local scope for one the repository turns on for itself', () => {
	const f = fixture();
	fs.mkdirSync(path.join(f.repo, '.devfactory'));
	fs.writeFileSync(
		path.join(f.repo, '.devfactory/config.json'),
		JSON.stringify({ plugins: { enabled: { 'frontend-design@claude-plugins-official': true } } }),
	);
	const r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env: f.env, cwd: f.repo });
	assert.equal(r.status, 0, r.stderr);
	const installs = f
		.calls()
		.split('\n')
		.filter((l) => /claude plugin install/.test(l));
	assert.ok(
		installs.some((l) => /superpowers@\S+ --scope user$/.test(l)),
		installs.join('\n'),
	);
	assert.ok(
		installs.some((l) => /frontend-design@\S+ --scope local$/.test(l)),
		installs.join('\n'),
	);
});

test('install --apply syncs the MCP servers after it writes the launcher, so a jira server saved before is added; the dry run only plans', () => {
	const f = fixture();
	fs.mkdirSync(path.join(f.home, 'state'), { recursive: true });
	fs.writeFileSync(path.join(f.home, 'state/config.json'), JSON.stringify({ mcp: { servers: { jira: true } } }));
	const adds = () =>
		f
			.calls()
			.split('\n')
			.filter((l) => /claude mcp add-json/.test(l));
	let r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^add\s+jira\s+\(all projects\)$/m);
	assert.deepEqual(adds(), [], 'a dry run adds nothing');
	r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env: f.env, cwd: f.repo });
	assert.equal(r.status, 0, r.stderr);
	const jira = adds().find((l) => / -s user jira /.test(l));
	assert.ok(jira, adds().join('\n'));
	assert.ok(jira.includes(path.join(f.home, 'state/bin/dev-factory')), 'through the launcher install just wrote');
	assert.deepEqual(
		JSON.parse(fs.readFileSync(path.join(f.home, 'state/managed.json'), 'utf8'))
			.mcp.user.map((r) => r.id)
			.sort(),
		['jira', 'playwright'],
	);
});

test('install outside a repository is a machine-only setup: launcher, env file and plugins, no scheduler', () => {
	const f = fixture();
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-install-nogit-')));
	const env = { ...f.env };
	delete env.DF_REPO;
	let r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh')], { encoding: 'utf8', env, cwd });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /no repository here: machine setup only \(launcher, env file, plugins\); run it in a repository to add its scheduler/);
	assert.match(r.stdout, /install\s+superpowers@claude-plugins-official/);
	assert.ok(!/\.plist/.test(r.stdout), 'no scheduler job is rendered');
	assert.equal(fs.existsSync(path.join(f.home, 'state/bin/dev-factory')), false, 'a dry run writes nothing');
	r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply'], { encoding: 'utf8', env, cwd });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(fs.existsSync(path.join(f.home, 'state/bin/dev-factory')), 'the launcher was written');
	assert.ok(fs.existsSync(path.join(f.home, 'state/.env.local')), 'the env file was created');
	assert.ok(/claude plugin install superpowers@\S+ --scope user/.test(f.calls()), f.calls());
	assert.ok(!/launchctl|\.plist/.test(f.calls()), 'no scheduler step ran');
	assert.equal(fs.existsSync(path.join(f.home, 'Library/LaunchAgents')), false);
});
const installSh = (f, ...args) => spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), ...args], { encoding: 'utf8', env: f.env, cwd: f.repo });

test('install --isolate gives the repository a state folder of its own and shares the secrets and the launcher', () => {
	const f = fixture();
	const machine = path.join(f.home, 'state');
	const own = path.join(machine, slugOf(f));
	const plan = installSh(f, '--isolate');
	assert.equal(plan.status, 0, plan.stderr);
	assert.match(plan.stdout, /plan .*state folder of its own/);
	assert.equal(fs.existsSync(own), false, 'a dry run writes nothing');
	const r = installSh(f, '--apply', '--isolate');
	assert.equal(r.status, 0, r.stderr);
	for (const name of ['.env.local', 'bin', 'plugin-dir'])
		assert.equal(fs.realpathSync(path.join(own, name)), fs.realpathSync(path.join(machine, name)), `${name} is the machine's, not a copy`);
	for (const job of ['tick', 'improve']) {
		const plist = plistOf(f, job);
		assert.match(plist, new RegExp(`<key>DF_STATE_DIR</key><string>${own}</string>`), `${job} runs on its own state`);
		assert.match(plist, new RegExp(`<key>WorkingDirectory</key><string>${own}</string>`));
		assert.match(plist, new RegExp(`<string>${machine}/bin/dev-factory</string>`), 'the launcher stays the machine one');
	}
	// installing again without the flag keeps the repository isolated rather than moving its jobs back
	assert.equal(installSh(f, '--apply').status, 0);
	assert.match(plistOf(f, 'tick'), new RegExp(`<key>DF_STATE_DIR</key><string>${own}</string>`));
});

test("an isolated repository's jobs read the machine's settings for all projects and managed.json, not copies in their own folder", () => {
	const f = fixture();
	const machine = path.join(f.home, 'state');
	const own = path.join(machine, slugOf(f));
	assert.equal(installSh(f, '--apply', '--isolate').status, 0);
	fs.writeFileSync(path.join(machine, 'config.json'), JSON.stringify({ scheduler: { intervalMinutes: 23 } }));
	// the environment the rendered job gives a pass
	const env = { ...f.env, DF_STATE_DIR: own, DF_SCHEDULER_INTERVAL_MINUTES: '' };
	const get = spawnSync('node', [path.join(ROOT, 'scripts/config.mjs'), 'get', 'scheduler.intervalMinutes'], {
		encoding: 'utf8',
		env,
		cwd: f.repo,
	});
	assert.equal(get.stdout.trim(), '23', get.stderr);
	const where = spawnSync(
		'node',
		['--input-type=module', '-e', `import { managedFile } from '${ROOT}/scripts/mcp-scope.mjs'; console.log(managedFile());`],
		{ encoding: 'utf8', env },
	);
	assert.equal(where.stdout.trim(), path.join(machine, 'managed.json'), where.stderr);
	for (const name of ['config.json', 'managed.json']) assert.equal(fs.existsSync(path.join(own, name)), false, `no ${name} of its own`);
});

test('install --isolate outside a repository is a usage error, and writes nothing', () => {
	const f = fixture();
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-install-nogit-')));
	const env = { ...f.env };
	delete env.DF_REPO;
	const r = spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), '--apply', '--isolate'], { encoding: 'utf8', env, cwd });
	assert.equal(r.status, 3);
	assert.match(r.stderr, /install --isolate gives one repository a state folder of its own: run it from inside that repository/);
	assert.equal(fs.existsSync(path.join(f.home, 'state')), false);
});

test('install without --isolate gives the repository a state folder of its own all the same', () => {
	const f = fixture();
	const own = path.join(f.home, 'state', slugOf(f));
	assert.equal(installSh(f, '--apply').status, 0);
	assert.match(plistOf(f, 'tick'), new RegExp(`<key>DF_STATE_DIR</key><string>${own}</string>`));
	assert.equal(fs.realpathSync(path.join(own, '.env.local')), fs.realpathSync(path.join(f.home, 'state', '.env.local')));
});

test('the pause switch is kept in the machine folder, and one an older install left in the repository folder is still read', () => {
	const f = fixture();
	const slug = f.install();
	const env = { ...f.env };
	delete env.DF_STATE_DIR;
	const machine = path.join(f.home, '.dev-factory');
	const own = path.join(machine, slug);
	const off = spawnSync('bash', [SCRIPT, 'off'], { encoding: 'utf8', env, cwd: f.repo });
	assert.equal(off.status, 0, off.stderr);
	assert.ok(fs.existsSync(path.join(machine, `paused.${slug}.tick`)), 'the switch does not move with the state folder');
	assert.equal(fs.existsSync(path.join(own, `paused.${slug}.tick`)), false);
	const paused = (job) =>
		spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; df_job_paused "${f.repo}" ${job} && echo yes || echo no`], {
			encoding: 'utf8',
			env,
			cwd: f.repo,
		}).stdout.trim();
	assert.equal(paused('tick'), 'yes');
	assert.equal(spawnSync('bash', [SCRIPT, 'on'], { encoding: 'utf8', env, cwd: f.repo }).status, 0);
	assert.equal(paused('tick'), 'no');
	// an older install kept an isolated repository's switch in its own folder: it still pauses, and `on` clears it
	fs.mkdirSync(own, { recursive: true });
	fs.writeFileSync(path.join(own, `paused.${slug}.improve`), '');
	assert.equal(paused('improve'), 'yes');
	assert.equal(paused('tick'), 'no', 'a switch for one job pauses only that job');
	assert.equal(spawnSync('bash', [SCRIPT, 'on', 'improve'], { encoding: 'utf8', env, cwd: f.repo }).status, 0);
	assert.equal(paused('improve'), 'no');
});

// ---- scheduler.wake: the tick job also starts when the wake file changes ----

test('install renders WatchPaths on the wake file only with scheduler.wake true, and only for the tick job', () => {
	const f = fixture({ scheduler: { wake: true } });
	const own = path.join(f.home, 'state', slugOf(f));
	const r = installSh(f, '--apply');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /when the wake file changes/);
	const tick = plistOf(f, 'tick');
	assert.match(tick, new RegExp(`<key>WatchPaths</key><array><string>${own}/wake</string></array>`));
	assert.match(tick, /<key>StartInterval<\/key><integer>300<\/integer>/, 'the interval stays');
	assert.doesNotMatch(plistOf(f, 'improve'), /WatchPaths|__WATCH__/);
	assert.doesNotMatch(f.calls(), /launchctl/, 'install without --load loads nothing');

	const g = fixture();
	assert.equal(installSh(g, '--apply').status, 0);
	for (const job of ['tick', 'improve']) assert.doesNotMatch(plistOf(g, job), /WatchPaths|__WATCH__/, job);
	const template = fs.readFileSync(path.join(ROOT, 'launchd/tick.plist.template'), 'utf8');
	assert.equal(plistOf(g, 'tick').split('\n').length, template.split('\n').length - 1, 'off, the placeholder line is removed and nothing else');
});

test(
	'the rendered plist passes plutil -lint, with and without scheduler.wake',
	{ skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/plutil') },
	() => {
		for (const config of [{ scheduler: { wake: true } }, {}]) {
			const f = fixture(config);
			assert.equal(installSh(f, '--apply').status, 0);
			const file = path.join(f.agents, `com.dev-factory.${slugOf(f)}.tick.plist`);
			const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' });
			assert.equal(lint.status, 0, lint.stdout + lint.stderr);
		}
	},
);
