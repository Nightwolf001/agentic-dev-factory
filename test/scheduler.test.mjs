import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = new URL('../', import.meta.url).pathname.replace(/\/$/, '');
const SCRIPT = path.join(ROOT, 'scripts/scheduler.sh');

// A repository, a home folder and stubs for launchctl and gh that remember what they were asked to do.
function fixture(config = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-sched-')));
	const repo = path.join(home, 'repo');
	const bin = path.join(home, 'bin');
	fs.mkdirSync(repo);
	fs.mkdirSync(bin);
	fs.mkdirSync(path.join(home, 'loaded'));
	spawnSync('git', ['init', '-q'], { cwd: repo });
	fs.writeFileSync(path.join(repo, 'dev-factory.config.json'), JSON.stringify(config));
	// launchctl: bootstrap loads a label, bootout unloads it, print succeeds only for a loaded one
	fs.writeFileSync(
		path.join(bin, 'launchctl'),
		`#!/bin/sh
echo "launchctl $@" >> "$HOME/calls.log"
case "$1" in
  bootstrap) b=$(basename "$3" .plist); : > "$HOME/loaded/$b" ;;
  bootout) b=$(basename "$2"); [ -f "$HOME/loaded/$b" ] && rm "$HOME/loaded/$b" || exit 3 ;;
  print) b=$(basename "$2"); [ -f "$HOME/loaded/$b" ] || exit 113 ;;
esac
exit 0
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(bin, 'gh'),
		`#!/bin/sh
echo "gh $@" >> "$HOME/calls.log"
case "$*" in
  "workflow list"*) cat "$HOME/wf-state" 2>/dev/null ;;
  "workflow disable"*) echo disabled_manually > "$HOME/wf-state" ;;
  "workflow enable"*) echo active > "$HOME/wf-state" ;;
esac
exit 0
`,
		{ mode: 0o755 },
	);
	// claude and plutil are stubs too: install.sh must not reach the network or touch the real plugin set
	// (claude lists no plugin as installed: plugins.mjs reads `plugin list --json`)
	for (const n of ['claude', 'plutil'])
		fs.writeFileSync(
			path.join(bin, n),
			`#!/bin/sh\necho "$0 $@" >> "$HOME/calls.log"\ncase "$*" in "plugin list --json"*) echo '[]' ;; esac\nexit 0\n`,
			{ mode: 0o755 },
		);
	const env = {
		...process.env,
		HOME: home,
		PATH: `${bin}:${process.env.PATH}`,
		DF_STATE_DIR: path.join(home, 'state'),
		DF_REPO: repo,
		DF_RUNTIME: 'local',
		DF_SCHEDULER: 'launchd',
	};
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env, cwd: repo });
	const calls = () => (fs.existsSync(path.join(home, 'calls.log')) ? fs.readFileSync(path.join(home, 'calls.log'), 'utf8') : '');
	const agents = path.join(home, 'Library/LaunchAgents');
	// pretend the jobs were installed and loaded
	const install = () => {
		fs.mkdirSync(agents, { recursive: true });
		const slug = spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; df_slug "${repo}"`], {
			encoding: 'utf8',
			env,
		}).stdout.trim();
		for (const j of ['tick', 'improve']) {
			fs.writeFileSync(path.join(agents, `com.dev-factory.${slug}.${j}.plist`), '<plist/>');
			fs.writeFileSync(path.join(home, 'loaded', `com.dev-factory.${slug}.${j}`), '');
		}
		return slug;
	};
	return { home, repo, env, run, calls, install, agents };
}

test('status says which scheduler it is, whether each job runs, and the pause switch', () => {
	const f = fixture();
	let r = f.run('status');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /scheduler:\s+launchd \(local\)/);
	assert.match(r.stdout, /tick: not installed/);
	assert.match(r.stdout, /pause switch: off/);
	f.install();
	r = f.run('status');
	assert.match(r.stdout, /tick: running/);
	assert.match(r.stdout, /improve: running/);
});

test('off unloads the launchd jobs and sets the pause switch; on loads them again and clears it', () => {
	const f = fixture();
	const slug = f.install();
	const off = f.run('off');
	assert.equal(off.status, 0, off.stderr);
	assert.match(f.calls(), new RegExp(`launchctl bootout gui/\\d+/com\\.dev-factory\\.${slug}\\.tick`));
	assert.match(f.calls(), new RegExp(`launchctl bootout gui/\\d+/com\\.dev-factory\\.${slug}\\.improve`));
	assert.ok(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.tick`)));
	assert.ok(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.improve`)));
	assert.match(f.run('status').stdout, /pause switch tick: ON/);
	assert.match(f.run('status').stdout, /tick: installed, stopped/);
	assert.ok(fs.existsSync(path.join(f.agents, `com.dev-factory.${slug}.tick.plist`)), 'off keeps the job definitions');
	const on = f.run('on');
	assert.equal(on.status, 0, on.stderr);
	assert.match(f.calls(), /launchctl bootstrap gui\/\d+ .*\.tick\.plist/);
	assert.equal(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.tick`)), false);
	assert.equal(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.improve`)), false);
	assert.match(f.run('status').stdout, /tick: running/);
	assert.match(f.calls(), /launchctl kickstart gui\/\d+\/com\.dev-factory\..*\.tick/, 'a tick starts at once');
	assert.doesNotMatch(f.calls(), /kickstart .*improve/);
});

test('one job can be switched on its own, and switching twice is harmless', () => {
	const f = fixture();
	f.install();
	assert.equal(f.run('off', 'improve').status, 0);
	const s = f.run('status').stdout;
	assert.match(s, /tick: running/);
	assert.match(s, /improve: installed, stopped/);
	assert.match(f.run('off', 'improve').stdout, /improve was not running/);
	assert.match(f.run('on', 'tick').stdout, /tick already running/);
	assert.equal(f.run('bogus').status, 3);
	assert.equal(f.run('on', 'weekly').status, 3);
});

test('on installs the jobs first when they never were', () => {
	const f = fixture();
	// the real install.sh runs; give it nothing slow to do
	const r = f.run('on');
	assert.match(r.stdout, /jobs were never installed here; installing/);
	assert.ok(fs.existsSync(path.join(f.home, 'state/bin/dev-factory')), 'install ran');
});

test('GitHub Actions: off disables the workflow and on enables it', () => {
	const f = fixture();
	f.env.DF_SCHEDULER = 'github-actions';
	fs.writeFileSync(path.join(f.home, 'wf-state'), 'active\n');
	assert.match(f.run('status').stdout, /scheduler:\s+github-actions/);
	assert.match(f.run('off').stdout, /disabled workflow dev-factory-tick\.yml/);
	assert.match(f.calls(), /gh workflow disable dev-factory-tick\.yml/);
	assert.match(f.run('on').stdout, /enabled workflow dev-factory-tick\.yml/);
	assert.match(f.calls(), /gh workflow enable dev-factory-tick\.yml/);
});

test('a routine is switched in Claude, and a repository with no scheduler says so', () => {
	const f = fixture();
	f.env.DF_SCHEDULER = 'routine';
	assert.match(f.run('off').stdout, /\/schedule/);
	f.env.DF_SCHEDULER = 'none';
	assert.match(f.run('status').stdout, /nothing runs by itself/);
	assert.equal(f.run('on').status, 1);
});

test('a scheduled pass does nothing while the pause switch is set, and a manual pass is not affected', () => {
	const f = fixture();
	f.install();
	f.run('off');
	const logOf = (job) => path.join(f.home, `${job}.log`);
	for (const job of ['tick', 'improve']) {
		const env = { ...f.env, DF_SCHEDULED: '1', DF_LOG: logOf(job) };
		const scheduled = spawnSync('bash', [path.join(ROOT, 'scripts', `${job}.sh`)], { encoding: 'utf8', env, cwd: f.repo });
		assert.equal(scheduled.status, 0, scheduled.stderr);
		const log = fs.readFileSync(logOf(job), 'utf8');
		assert.match(log, /paused/);
		assert.doesNotMatch(log, /pass start|improve start/);
	}
	// a manual run is not stopped by the switch: it gets as far as writing its start line (the stubs end it soon after)
	const env = { ...f.env, DF_LOG: path.join(f.home, 'manual.log'), DF_PREFLIGHT: 'off' };
	spawnSync('bash', [path.join(ROOT, 'scripts/tick.sh')], { encoding: 'utf8', env, cwd: f.repo, timeout: 60000 });
	assert.match(fs.readFileSync(path.join(f.home, 'manual.log'), 'utf8'), /pass start/);
});

test('the jobs and the workflow tell their passes they are scheduled, so the switch applies to them', () => {
	for (const j of ['tick', 'improve'])
		assert.match(fs.readFileSync(path.join(ROOT, `launchd/${j}.plist.template`), 'utf8'), /DF_SCHEDULED<\/key><string>1/);
	assert.match(fs.readFileSync(path.join(ROOT, 'templates/dev-factory-tick.yml'), 'utf8'), /DF_SCHEDULED: '1'/);
});

test('the slash command and the CLI both reach the script', () => {
	const md = fs.readFileSync(path.join(ROOT, 'commands/scheduler.md'), 'utf8');
	assert.match(md, /scripts\/scheduler\.sh/);
	assert.match(md, /on\|off\|status/);
	assert.match(fs.readFileSync(path.join(ROOT, 'scripts/cli.mjs'), 'utf8'), /scheduler: \['bash', 'scripts\/scheduler\.sh'\]/);
});

test('off and on touch only the job they name: one job never pauses or resumes the other', () => {
	const f = fixture();
	const slug = f.install();
	const switchOf = (j) => path.join(f.home, 'state', `paused.${slug}.${j}`);
	f.run('off', 'improve');
	assert.ok(fs.existsSync(switchOf('improve')));
	assert.equal(fs.existsSync(switchOf('tick')), false, 'tick keeps running');
	assert.match(f.run('status').stdout, /pause switch improve: ON/);
	assert.doesNotMatch(f.run('status').stdout, /pause switch tick: ON/);
	f.run('off', 'tick');
	f.run('on', 'tick');
	assert.equal(fs.existsSync(switchOf('tick')), false);
	assert.ok(fs.existsSync(switchOf('improve')), 'on tick leaves improve paused');
	f.run('on', 'improve');
	assert.equal(fs.existsSync(switchOf('improve')), false);

	// each pass reads its own switch
	fs.mkdirSync(path.join(f.home, 'state'), { recursive: true });
	fs.writeFileSync(switchOf('improve'), '');
	const pass = (job) => {
		const log = path.join(f.home, `${job}.log`);
		spawnSync('bash', [path.join(ROOT, 'scripts', `${job}.sh`)], {
			encoding: 'utf8',
			env: { ...f.env, DF_SCHEDULED: '1', DF_LOG: log, DF_PREFLIGHT: 'off' },
			cwd: f.repo,
			timeout: 60000,
		});
		return fs.readFileSync(log, 'utf8');
	};
	assert.match(pass('improve'), /paused/);
	assert.doesNotMatch(pass('tick'), /paused/);
});

test('the older switch that paused both jobs still pauses them, and turning one on keeps the other paused', () => {
	const f = fixture();
	const slug = f.install();
	fs.mkdirSync(path.join(f.home, 'state'), { recursive: true });
	fs.writeFileSync(path.join(f.home, 'state', `paused.${slug}`), '');
	const log = path.join(f.home, 'tick.log');
	spawnSync('bash', [path.join(ROOT, 'scripts/tick.sh')], { encoding: 'utf8', env: { ...f.env, DF_SCHEDULED: '1', DF_LOG: log }, cwd: f.repo });
	assert.match(fs.readFileSync(log, 'utf8'), /paused/);
	f.run('on', 'tick');
	assert.equal(fs.existsSync(path.join(f.home, 'state', `paused.${slug}`)), false);
	assert.equal(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.tick`)), false);
	assert.ok(fs.existsSync(path.join(f.home, 'state', `paused.${slug}.improve`)), 'improve stays paused');
});

test('GitHub Actions has only a tick job: off and on for improve are refused and change nothing', () => {
	const f = fixture();
	f.env.DF_SCHEDULER = 'github-actions';
	fs.writeFileSync(path.join(f.home, 'wf-state'), 'active\n');
	for (const action of ['off', 'on']) {
		const r = f.run(action, 'improve');
		assert.equal(r.status, 1);
		assert.match(r.stderr, /only a tick job/);
	}
	assert.doesNotMatch(f.calls(), /gh workflow (disable|enable)/);
	assert.equal(f.run('off', 'tick').status, 0);
	assert.match(f.calls(), /gh workflow disable/);
});

test('the tick interval is one setting: it drives the launchd job, the workflow and the routine text', async () => {
	const { cronFor, renderWorkflow, routineHelp } = await import('../scripts/cloud.mjs');
	assert.deepEqual(cronFor(15), { cron: '*/15 * * * *', minutes: 15, note: null });
	assert.equal(cronFor(5).cron, '*/5 * * * *');
	assert.match(cronFor(2).note, /at most every 5 minutes/);
	assert.equal(cronFor(2).minutes, 5);
	assert.equal(cronFor(1).cron, '*/5 * * * *');
	assert.match(cronFor(17).note, /became 15/);
	assert.equal(cronFor(120).cron, '0 */2 * * *');
	assert.equal(cronFor(1440).cron, '0 0 * * *');
	// "every N hours" restarts at midnight, so only a divisor of 24 has equal gaps
	for (const [asked, hours] of [
		[60, 1],
		[180, 3],
		[300, 4],
		[420, 6],
		[540, 8],
		[600, 8],
		[660, 12],
		[780, 12],
		[900, 12],
		[1000, 12],
		[1300, 24],
	])
		assert.equal(cronFor(asked).minutes, hours * 60, `${asked} minutes`);
	assert.equal(cronFor(300).cron, '0 */4 * * *');
	assert.match(cronFor(300).note, /divide the day/);
	assert.throws(() => cronFor(0), /whole number/);
	const yml = fs.readFileSync(path.join(ROOT, 'templates/dev-factory-tick.yml'), 'utf8');
	assert.match(renderWorkflow(yml, 'o/r', 10), /cron: '\*\/10 \* \* \* \*'/);
	assert.doesNotMatch(renderWorkflow(yml, 'o/r', 10), /__CRON__/);
	assert.match(routineHelp(30), /every 30 minutes/);

	// launchd: StartInterval is minutes x 60, from the setting or DF_SCHEDULER_INTERVAL_MINUTES
	const f = fixture({ scheduler: { intervalMinutes: 7 } });
	f.run('on'); // installs the jobs
	const plist = fs.readFileSync(
		path.join(
			f.agents,
			fs.readdirSync(f.agents).find((n) => n.endsWith('.tick.plist')),
		),
		'utf8',
	);
	assert.match(plist, /<key>StartInterval<\/key><integer>420<\/integer>/);
	const g = fixture({ scheduler: { intervalMinutes: 7 } });
	g.env.DF_SCHEDULER_INTERVAL_MINUTES = '3';
	g.run('on');
	assert.match(
		fs.readFileSync(
			path.join(
				g.agents,
				fs.readdirSync(g.agents).find((n) => n.endsWith('.tick.plist')),
			),
			'utf8',
		),
		/<integer>180<\/integer>/,
	);
	assert.match(g.run('status').stdout, /every 3 minutes/);
});

test('scheduled jobs run in a real environment: a terminal type, a UTF-8 locale and the state folder as home directory', () => {
	for (const j of ['tick', 'improve']) {
		const t = fs.readFileSync(path.join(ROOT, `launchd/${j}.plist.template`), 'utf8');
		assert.match(t, /<key>TERM<\/key><string>xterm-256color/);
		assert.match(t, /<key>LANG<\/key><string>en_US\.UTF-8/);
		assert.match(t, /<key>LC_ALL<\/key><string>en_US\.UTF-8/);
		assert.match(t, /<key>WorkingDirectory<\/key><string>__STATE__/);
	}
});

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
	fs.writeFileSync(
		path.join(h.home, 'bin/claude'),
		'#!/bin/sh\ncase "$*" in "plugin install"*) exit 1 ;; "plugin list --json"*) echo "[]" ;; esac\nexit 0\n',
		{ mode: 0o755 },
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
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'state/managed.json'), 'utf8')).mcp.user.sort(), ['jira', 'playwright']);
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

// ---- a pass that could not reach a tool keeps its frontier ----

// A machine on which the doctor passes: a git identity, a claude that lists the required plugins and answers with `claudeResult`.
function passFixture(claudeResult) {
	const f = fixture({ tasks: { source: 'local' }, sources: { local: { dir: '.factory/tasks' } } });
	spawnSync('git', ['config', 'user.name', 'Dev One'], { cwd: f.repo });
	spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.repo });
	const out = path.join(f.home, 'claude-result.json');
	fs.writeFileSync(out, JSON.stringify(claudeResult));
	fs.writeFileSync(
		path.join(f.home, 'bin/claude'),
		`#!/bin/sh
case "$1 $2" in
  "plugin list") echo "superpowers@claude-plugins-official frontend-design@claude-plugins-official code-simplifier@claude-plugins-official dev-factory@dev-factory"; exit 0 ;;
  "plugin marketplace") exit 0 ;;
esac
case "$1" in --version) echo "9.9.9"; exit 0 ;; esac
printf '%s\\n' "$@" > "${path.join(f.home, 'claude-args')}"
cat "${out}"
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(f.home, 'bin/gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
	const state = path.join(f.home, 'state');
	fs.mkdirSync(state, { recursive: true });
	Object.assign(f.env, {
		DF_PREFLIGHT: 'off',
		CLAUDE_CODE_OAUTH_TOKEN: 'x',
		DF_LOG: path.join(f.home, 'tick.log'),
		DF_SCHEDULER_INTERVAL_MINUTES: '',
	});
	const pending = path.join(state, 'frontier.pending.json');
	const committed = path.join(state, 'frontier.json');
	const tick = () => {
		fs.writeFileSync(pending, JSON.stringify({ fingerprint: 'abc', at: new Date().toISOString() }));
		return spawnSync('bash', [path.join(ROOT, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	};
	return { ...f, pending, committed, tick, state };
}

test('a pass that ended with "tick: aborted" discards the frontier it was about to remember; a normal pass commits it', () => {
	const aborted = passFixture({
		result: 'could not reach the task source\ntick: aborted task source unreachable',
		is_error: false,
		subtype: 'success',
	});
	const r1 = aborted.tick();
	assert.equal(
		fs.existsSync(aborted.committed),
		false,
		`the next pass must read the same queue\n${r1.stderr}${fs.readFileSync(aborted.env.DF_LOG, 'utf8')}`,
	);
	assert.equal(fs.existsSync(aborted.pending), false, 'and nothing is left pending');

	const normal = passFixture({ result: 'tick: claimed=1 resumed=0 shipped=1 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' });
	normal.tick();
	assert.equal(fs.existsSync(normal.committed), true, fs.readFileSync(normal.env.DF_LOG, 'utf8'));
	// pass records now carry the wall-clock time and the subtype
	const runs = fs
		.readFileSync(path.join(normal.state, 'runs', 'runs.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));
	assert.equal(runs.at(-1).subtype, 'success');
	assert.equal(typeof runs.at(-1).wallMs, 'number');
});

// ---- the pass starts from the generated MCP config ----

const RESULT = { result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' };

// Runs a pass script on a passFixture and returns the arguments the stub claude was started with (the last call) and the pass log.
function runPass(f, script = 'tick') {
	const listing = path.join(f.home, 'listing.txt');
	fs.writeFileSync(listing, '');
	f.env.DF_MCP_LISTING = listing;
	if (script === 'tick') f.tick();
	else spawnSync('bash', [path.join(ROOT, 'scripts', `${script}.sh`)], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	const argsFile = path.join(f.home, 'claude-args');
	return {
		args: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n') : [],
		log: fs.readFileSync(f.env.DF_LOG, 'utf8'),
	};
}

for (const script of ['tick', 'improve']) {
	test(`${script}.sh starts claude from the generated .devfactory/mcp.json, strictly when nothing else is wanted`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		const { args, log } = runPass(f, script);
		const file = path.join(f.repo, '.devfactory', 'mcp.json');
		const at = args.indexOf('--mcp-config');
		assert.ok(at > 0, `no --mcp-config in: ${args.join(' ')}\n${log}`);
		assert.equal(args[at + 1], file);
		assert.ok(args.includes('--strict-mcp-config'), args.join(' '));
		assert.ok(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers).includes('playwright'));
	});

	test(`${script}.sh is not strict, and logs why, while a legacy .mcp.json holds other servers`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		const { args, log } = runPass(f, script);
		assert.ok(args.includes('--mcp-config'), args.join(' '));
		assert.ok(!args.includes('--strict-mcp-config'), args.join(' '));
		assert.match(log, /note: mine comes from \.mcp\.json/);
	});

	test(`${script}.sh keeps its log clean when mktemp fails, and still falls back`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		fs.writeFileSync(path.join(f.repo, '.devfactory'), 'in the way');
		f.env.TMPDIR = path.join(f.home, 'no-such-folder');
		const { args, log } = runPass(f, script);
		assert.ok(args.includes('--mcp-config'), args.join(' '));
		assert.match(log, /could not write the MCP config; using \.mcp\.json when present/);
		assert.doesNotMatch(log, /mktemp/);
	});

	test(`${script}.sh falls back to the legacy .mcp.json and says why when the config cannot be written`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		// a file where the folder should be
		fs.writeFileSync(path.join(f.repo, '.devfactory'), 'in the way');
		const { args, log } = runPass(f, script);
		assert.deepEqual(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2), [
			'--mcp-config',
			path.join(f.repo, '.mcp.json'),
		]);
		assert.ok(!args.includes('--strict-mcp-config'));
		assert.match(log, /could not write the MCP config/);
		assert.match(log, new RegExp(script === 'tick' ? 'pass end rc=0' : 'improve end rc=0'));
	});
}

test('the pass scripts take their MCP arguments from write-config and never hard-code --strict-mcp-config', () => {
	for (const f of ['tick.sh', 'improve.sh', 'runtime.sh']) {
		const text = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
		assert.doesNotMatch(text, /--strict-mcp-config/, f);
	}
	for (const f of ['tick.sh', 'improve.sh']) assert.match(fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'), /df_mcp_args/, f);
	assert.match(fs.readFileSync(path.join(ROOT, 'scripts/runtime.sh'), 'utf8'), /mcp\.mjs" write-config/);
});

test('a failed preflight is recorded once, shown by status, and cleared by a pass that gets through', () => {
	const f = passFixture({ result: 'tick: claimed=0', is_error: false });
	// make the doctor fail: no git identity
	spawnSync('git', ['config', '--unset', 'user.name'], { cwd: f.repo });
	spawnSync('git', ['config', '--unset', 'user.email'], { cwd: f.repo });
	f.env.GIT_CONFIG_GLOBAL = '/dev/null';
	f.env.GIT_CONFIG_SYSTEM = '/dev/null';
	const r = f.tick();
	assert.equal(r.status, 1);
	const rec = JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8'));
	assert.match(rec.reason, /^doctor: .*git user\.name/);
	assert.match(f.run('status').stdout, /last preflight failure: doctor: /);
	spawnSync('git', ['config', 'user.name', 'Dev One'], { cwd: f.repo });
	spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.repo });
	f.tick();
	assert.equal(fs.existsSync(path.join(f.state, 'preflight-alert.json')), false, 'cleared');
});

// ---- a state folder of its own per repository (install --isolate) ----

const slugOf = (f) =>
	spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; df_slug "${f.repo}"`], { encoding: 'utf8', env: f.env }).stdout.trim();
const installSh = (f, ...args) => spawnSync('bash', [path.join(ROOT, 'scripts/install.sh'), ...args], { encoding: 'utf8', env: f.env, cwd: f.repo });
const plistOf = (f, job) => fs.readFileSync(path.join(f.agents, `com.dev-factory.${slugOf(f)}.${job}.plist`), 'utf8');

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

// ---- the pass runs with the validated model and effort ----

// A copy of the plugin whose doctor always passes, so the pass script's own check is what is tested.
function pluginWithoutDoctor() {
	const copy = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-plugin-'))), 'plugin');
	fs.cpSync(ROOT, copy, { recursive: true, filter: (src) => !/\/(\.git|node_modules)$/.test(src) });
	fs.writeFileSync(path.join(copy, 'scripts/doctor.sh'), '#!/usr/bin/env bash\necho "ok    doctor stand-in"\nexit 0\n');
	return copy;
}

for (const script of ['tick', 'improve']) {
	const role = script === 'tick' ? 'orchestrator' : 'improve-scan';
	test(`${script}.sh starts claude with the ${role} model and effort`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(
			path.join(f.repo, 'dev-factory.config.json'),
			JSON.stringify({
				tasks: { source: 'local' },
				sources: { local: { dir: '.factory/tasks' } },
				models: { orchestrator: 'opus[1m]', efforts: { orchestrator: 'max', improver: 'medium' } },
			}),
		);
		const { args, log } = runPass(f, script);
		const at = (flag) => args[args.indexOf(flag) + 1];
		assert.equal(at('--model'), script === 'tick' ? 'opus[1m]' : 'sonnet', log);
		assert.equal(at('--effort'), script === 'tick' ? 'max' : 'medium', log);
	});

	test(`${script}.sh refuses to start claude on an invalid model or effort and logs why`, () => {
		const plugin = pluginWithoutDoctor();
		const f = passFixture(RESULT);
		const log = path.join(f.home, `${script}.log`);
		const env = { ...f.env, DF_LOG: log, ...(script === 'tick' ? { DF_MODEL: 'fabel' } : {}) };
		if (script === 'improve')
			fs.writeFileSync(
				path.join(f.repo, 'dev-factory.config.json'),
				JSON.stringify({
					tasks: { source: 'local' },
					sources: { local: { dir: '.factory/tasks' } },
					models: { efforts: { improver: 'ultra' } },
				}),
			);
		const r = spawnSync('bash', [path.join(plugin, 'scripts', `${script}.sh`)], { encoding: 'utf8', env, cwd: f.repo, timeout: 90000 });
		assert.notEqual(r.status, 0);
		assert.equal(fs.existsSync(path.join(f.home, 'claude-args')), false, 'claude was never started');
		const text = fs.readFileSync(log, 'utf8');
		const why =
			script === 'tick' ? /orchestrator: DF_MODEL=fabel \(models\.orchestrator\)/ : /improve-scan: models\.efforts\.improver is "ultra"/;
		assert.match(text, why);
		if (script === 'tick') assert.match(JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8')).reason, why);
	});
}

test('a bad model stops the pass at the doctor, and the alert names the key', () => {
	const f = passFixture(RESULT);
	f.env.DF_MODEL = 'fabel';
	const r = f.tick();
	assert.equal(r.status, 1);
	const args = path.join(f.home, 'claude-args');
	assert.equal(fs.existsSync(args) && fs.readFileSync(args, 'utf8').split('\n').includes('-p'), false, 'no session was started');
	assert.match(
		JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8')).reason,
		/^doctor: config\.json invalid: DF_MODEL=fabel/,
	);
});

// config.mjs in a plugin copy answers `agent` from DF_TEST_AGENT: "noise" prints a warning on stderr before valid JSON,
// "empty" prints a pair with no values and exits 0.
function pluginWithAgentStandIn() {
	const copy = pluginWithoutDoctor();
	const file = path.join(copy, 'scripts/config.mjs');
	const standIn = `if (process.argv[2] === 'agent' && process.env.DF_TEST_AGENT) {
	if (process.env.DF_TEST_AGENT === 'noise') console.error('(node) warning: something unrelated');
	console.log(process.env.DF_TEST_AGENT === 'noise' ? JSON.stringify({ model: 'opus', effort: 'low' }) : '{}');
	process.exit(0);
}
`;
	// first in the file, so it answers before the real command line runs (import declarations are hoisted above it)
	fs.writeFileSync(file, standIn + fs.readFileSync(file, 'utf8'));
	return copy;
}

for (const script of ['tick', 'improve']) {
	test(`${script}.sh reads the model and effort from stdout only, and refuses an empty one`, () => {
		const plugin = pluginWithAgentStandIn();
		const run = (mode) => {
			const f = passFixture(RESULT);
			const log = path.join(f.home, `${script}.log`);
			const listing = path.join(f.home, 'listing.txt');
			fs.writeFileSync(listing, '');
			const env = { ...f.env, DF_LOG: log, DF_TEST_AGENT: mode, DF_MCP_LISTING: listing };
			const r = spawnSync('bash', [path.join(plugin, 'scripts', `${script}.sh`)], { encoding: 'utf8', env, cwd: f.repo, timeout: 90000 });
			const argsFile = path.join(f.home, 'claude-args');
			return {
				r,
				log: fs.readFileSync(log, 'utf8'),
				args: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n') : [],
			};
		};
		const noisy = run('noise');
		const at = (flag) => noisy.args[noisy.args.indexOf(flag) + 1];
		assert.equal(at('--model'), 'opus', noisy.log);
		assert.equal(at('--effort'), 'low', noisy.log);
		assert.match(noisy.log, /warning: something unrelated/, 'stderr goes to the log');
		const empty = run('empty');
		assert.notEqual(empty.r.status, 0);
		assert.deepEqual(empty.args, [], 'claude was never started');
		assert.match(empty.log, /refused to start: no model or effort/);
	});
}
