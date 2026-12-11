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

test('dev-factory scheduler on, for a repository never installed, uses the machine folder: one state folder, and its secrets', () => {
	const f = fixture();
	const machine = path.join(f.home, '.dev-factory');
	fs.mkdirSync(machine);
	fs.writeFileSync(path.join(machine, '.env.local'), 'CONTEXT7_API_KEY=kept\n');
	// the CLI, as a person runs it: it finds the repository's own folder and passes it on as DF_STATE_DIR
	const env = { ...f.env };
	delete env.DF_STATE_DIR;
	const r = spawnSync('node', [path.join(ROOT, 'scripts/cli.mjs'), 'scheduler', 'on', 'tick'], { encoding: 'utf8', env, cwd: f.repo });
	assert.match(r.stdout, /jobs were never installed here; installing/, r.stderr);
	const slug = slugOf(f);
	const own = path.join(machine, slug);
	assert.match(plistOf(f, 'tick'), new RegExp(`<key>DF_STATE_DIR</key><string>${own}</string>`));
	assert.equal(fs.existsSync(path.join(own, slug)), false, 'no state folder inside the state folder');
	assert.equal(fs.readFileSync(path.join(own, '.env.local'), 'utf8'), 'CONTEXT7_API_KEY=kept\n', "the machine's secrets, not the blank template");
	assert.equal(fs.realpathSync(path.join(own, 'bin')), fs.realpathSync(path.join(machine, 'bin')));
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

// ---- a pass that could not reach a tool keeps its frontier ----

// A machine on which the doctor passes: a git identity, a claude that lists the required plugins and answers with `claudeResult`.
// The stand-in claude answers the usage probe (started with --input-format stream-json) with the 5-hour percent in $HOME/usage-5h
// (10 when absent) and counts each probe in $HOME/probes.log. Any other call is a pass: it records its arguments, the DF_USAGE_SLOTS
// it was given and a session marker, sleeps $HOME/pass-sleep seconds when that file exists, and prints a stream-json pass:
// `opts.stream` (the lines as they are) or the one result line made from `claudeResult`.
function passFixture(claudeResult, opts = {}) {
	const f = fixture({ tasks: { source: 'local' }, sources: { local: { dir: '.factory/tasks' } }, ...(opts.config ?? {}) });
	spawnSync('git', ['config', 'user.name', 'Dev One'], { cwd: f.repo });
	spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.repo });
	const out = path.join(f.home, 'claude-result.json');
	fs.writeFileSync(out, opts.stream ?? `${JSON.stringify({ type: 'result', ...claudeResult })}\n`);
	const probeAnswer = (pct) =>
		JSON.stringify({
			type: 'control_response',
			response: {
				subtype: 'success',
				request_id: 'u1',
				response: {
					subscription_type: 'max',
					rate_limits_available: true,
					rate_limits: {
						five_hour: { utilization: pct, resets_at: '2099-01-01T00:00:00Z' },
						seven_day: { utilization: 20, resets_at: '2099-01-02T00:00:00Z' },
					},
				},
			},
		});
	fs.writeFileSync(
		path.join(f.home, 'bin/claude'),
		`#!/bin/sh
case "$1 $2" in
  "plugin list") echo "superpowers@claude-plugins-official frontend-design@claude-plugins-official code-simplifier@claude-plugins-official dev-factory@dev-factory"; exit 0 ;;
  "plugin marketplace") exit 0 ;;
esac
case "$1" in --version) echo "9.9.9"; exit 0 ;; --help) echo help >> "$HOME/help-calls"; cat "$HOME/claude-help" 2>/dev/null || echo "  --autocompact <auto|tokens>"; exit 0 ;; esac
for a in "$@"; do
  if [ "$a" = "--input-format" ]; then
    read -r line
    echo probe >> "$HOME/probes.log"
    pct=$(cat "$HOME/usage-5h" 2>/dev/null || echo 10)
    printf '%s\\n' '${probeAnswer('PCT')}' | sed "s/\\"PCT\\"/$pct/"
    exit 0
  fi
done
printf '%s\\n' "$@" > "${path.join(f.home, 'claude-args')}"
if [ "$1" = -p ]; then
  echo "\${DF_USAGE_SLOTS-unset}" > "$HOME/slots"
  echo "\${DF_DISK_LOW-unset}" > "$HOME/disk-low"
  : > "$HOME/session-started"
  env > "$HOME/session-env"
  [ -f "$HOME/pass-sleep" ] && sleep "$(cat "$HOME/pass-sleep")"
fi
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

// ---- the disk check at pass start ----

test('a pass on a disk below cleanup.minFreeGb starts with no new slots and tells the session; enough space changes nothing', () => {
	// the real free space of the test machine, against a threshold no disk meets and one every disk meets
	const pass = (minFreeGb) => {
		const f = passFixture(
			{ result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' },
			{ config: { cleanup: { minFreeGb } } },
		);
		f.tick();
		const read = (name) => fs.readFileSync(path.join(f.home, name), 'utf8').trim();
		return { slots: read('slots'), low: read('disk-low'), log: fs.readFileSync(f.env.DF_LOG, 'utf8') };
	};
	const low = pass(1e9);
	assert.equal(low.low, '1', low.log);
	assert.equal(low.slots, '0');
	assert.match(low.log, /disk: [\d.]+ GB free, below cleanup\.minFreeGb 1000000000: no new task this pass/);
	assert.match(low.log, /"cleaned"/, 'the merged clean-up ran');
	const fine = pass(0);
	assert.equal(fine.low, 'unset', fine.log);
	assert.notEqual(fine.slots, '0');
	assert.match(fine.log, /"cleaned"/, 'the merged clean-up runs on every pass, not only on a low disk');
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

	// Claude Code sets an auto-compact window per session (--autocompact) or per agent definition (a fixed autoCompactWindow), never
	// per Agent-tool call, so models.builderContextWindow reaches the builder through the pass session it runs in.
	if (script === 'tick')
		test('tick.sh starts claude with --autocompact from models.builderContextWindow, and with none when it is null', () => {
			const write = (models) =>
				fs.writeFileSync(
					path.join(f.repo, 'dev-factory.config.json'),
					JSON.stringify({ tasks: { source: 'local' }, sources: { local: { dir: '.factory/tasks' } }, models }),
				);
			const f = passFixture(RESULT);
			f.env.DF_LOG = path.join(f.home, 'tick.log');
			write({});
			let { args, log } = runPass(f, 'tick');
			assert.equal(args[args.indexOf('--autocompact') + 1], '400000', log);
			write({ builderContextWindow: 250000 });
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args[args.indexOf('--autocompact') + 1], '250000', log);
			write({ builderContextWindow: null });
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args.includes('--autocompact'), false, 'null leaves the window to Claude Code');
			// an older claude without the flag: the pass still starts, without it, and the log says why
			write({});
			fs.writeFileSync(path.join(f.home, 'claude-help'), '  --model <model>\n');
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args.includes('-p'), true, log);
			assert.equal(args.includes('--autocompact'), false);
			assert.match(log, /this claude has no --autocompact: models\.builderContextWindow 400000 is not applied/);
			// the variable overrides the flag: the pass says so
			fs.rmSync(path.join(f.home, 'claude-help'));
			f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '200000';
			({ args, log } = runPass(f, 'tick'));
			assert.match(log, /CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000 is set and overrides models\.builderContextWindow/);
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

// ---- usage-aware passes: the gate, the stream and the budget ----

const STREAM = fs.readFileSync(path.join(ROOT, 'test/fixtures/usage/pass-stream.jsonl'), 'utf8');
const readRunsOf = (f) => {
	const file = path.join(f.state, 'runs', 'runs.jsonl');
	return fs.existsSync(file)
		? fs
				.readFileSync(file, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l))
		: [];
};
const argAfter = (f, flag) => {
	const args = fs.readFileSync(path.join(f.home, 'claude-args'), 'utf8').trim().split('\n');
	return args[args.indexOf(flag) + 1];
};
const logOf = (f) => fs.readFileSync(f.env.DF_LOG, 'utf8');
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test('a pass is deferred when the factory share is used', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '90');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.match(log, /usage: deferred \(factory share used: 5h 90% \/ 85%/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false, 'no session was started');
	const pass = readRunsOf(f).filter((x) => x.type === 'pass');
	assert.equal(pass.length, 1);
	assert.equal(pass[0].outcome, 'deferred');
	assert.equal(pass[0].usage5hStart, 90);
	assert.equal(fs.existsSync(f.pending), false, 'the pending frontier is discarded');
	assert.equal(fs.existsSync(f.committed), false, 'and not remembered');
});

test('a pass exports the slots and writes the stream and last-pass.json', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	// an earlier pass's spend is never read as this one's
	fs.writeFileSync(path.join(f.state, 'pass-spend.json'), JSON.stringify({ costEquivUsd: 99, budgetUsd: 40, reached75: true }));
	fs.writeFileSync(path.join(f.home, 'pass-sleep'), '1');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1', log);
	assert.equal(argAfter(f, '--output-format'), 'stream-json');
	assert.ok(fs.readFileSync(path.join(f.home, 'claude-args'), 'utf8').split('\n').includes('--verbose'));
	const passes = fs.readdirSync(path.join(f.state, 'passes')).filter((n) => n.endsWith('.jsonl'));
	assert.equal(passes.length, 1, passes.join(' '));
	assert.equal(fs.readFileSync(path.join(f.state, 'passes', passes[0]), 'utf8'), STREAM, 'the whole stream is kept');
	const last = JSON.parse(fs.readFileSync(path.join(f.state, 'last-pass.json'), 'utf8'));
	assert.equal(last.type, 'result');
	assert.equal(last.result, 'tick: done');
	const runs = readRunsOf(f);
	const usage = runs.filter((x) => x.type === 'usage');
	assert.ok(
		usage.some((x) => x.role === 'builder'),
		JSON.stringify(usage),
	);
	assert.ok(usage.some((x) => x.role === 'orchestrator'));
	assert.equal(new Set(usage.map((x) => x.pass)).size, 1, 'one ingest, one pass id');
	assert.equal(usage.filter((x) => x.role === 'orchestrator').length, 1, 'ingested once');
	const pass = runs.filter((x) => x.type === 'pass').at(-1);
	assert.equal(pass.costUsd, 0.41049, 'the pass record reads the result line');
	assert.equal(pass.usage5hStart, 10);
	assert.equal(typeof pass.usage5hEnd, 'number');
	assert.equal(pass.outcome, undefined);
	const spend = JSON.parse(fs.readFileSync(path.join(f.state, 'pass-spend.json'), 'utf8'));
	assert.equal(spend.budgetUsd, 40, 'the watcher wrote the spend of this pass');
	assert.equal(spend.reached75, false);
	assert.ok(fs.existsSync(f.committed), 'a clean pass commits its frontier');
});

test('the pass budget scales with maxConcurrent', () => {
	const f = passFixture(RESULT);
	f.env.DF_MAX_CONCURRENT = '4';
	const r = f.tick();
	assert.equal(r.status, 0, logOf(f));
	assert.equal(argAfter(f, '--max-budget-usd'), '160');
	assert.match(logOf(f), /--budget 160|budget 160/);
});

test('the refresher and watcher are gone after the pass', () => {
	// a refresh every 0.702 s, and a pass long enough for several
	const f = passFixture(RESULT, { stream: STREAM, config: { usage: { pollMinutes: 0.0117 } } });
	fs.writeFileSync(path.join(f.home, 'pass-sleep'), '3');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	const refresher = Number(/usage: refresher pid (\d+)/.exec(log)?.[1]);
	const watcher = Number(/ledger: watch pid (\d+)/.exec(log)?.[1]);
	assert.ok(refresher > 0 && watcher > 0, log);
	const probes = fs.readFileSync(path.join(f.home, 'probes.log'), 'utf8').trim().split('\n').length;
	assert.ok(probes >= 2, `the refresher ran during the pass (${probes} probes)`);
	const deadline = Date.now() + 5000;
	while ((alive(refresher) || alive(watcher)) && Date.now() < deadline) spawnSync('sleep', ['0.1']);
	assert.equal(alive(refresher), false, 'the refresher is gone');
	assert.equal(alive(watcher), false, 'the watcher is gone');
	const ps = spawnSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' }).stdout;
	assert.doesNotMatch(ps, /^sleep 0\.702$/m, 'no sleep is left behind');
});

test('passes/ keeps 20', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	const dir = path.join(f.state, 'passes');
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < 25; i++) {
		const file = path.join(dir, `2020-01-01T00:00:${String(i).padStart(2, '0')}Z.jsonl`);
		fs.writeFileSync(file, '{}\n');
		const t = new Date(Date.UTC(2020, 0, 1, 0, 0, i));
		fs.utimesSync(file, t, t);
	}
	fs.writeFileSync(path.join(dir, 'improve-2020-01-01T00:00:00Z.jsonl'), '{}\n');
	const r = f.tick();
	assert.equal(r.status, 0, logOf(f));
	const left = fs.readdirSync(dir).filter((n) => !n.startsWith('improve-'));
	assert.equal(left.length, 20, left.join(' '));
	assert.ok(!left.includes('2020-01-01T00:00:00Z.jsonl'), 'the oldest went');
	assert.ok(
		left.some((n) => n.startsWith('20') && !n.startsWith('2020')),
		'the new stream stayed',
	);
	assert.ok(fs.existsSync(path.join(dir, 'improve-2020-01-01T00:00:00Z.jsonl')), "the scan's streams are pruned by the scan");
});

test('usage.enabled false starts the pass without a probe', () => {
	const f = passFixture(RESULT, { stream: STREAM, config: { usage: { enabled: false } } });
	f.env.DF_MAX_CONCURRENT = '3';
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '99');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.existsSync(path.join(f.home, 'probes.log')), false, 'no get_usage probe');
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')));
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '3');
	assert.equal(argAfter(f, '--max-budget-usd'), '120', 'the budget still scales');
	assert.doesNotMatch(log, /usage: refresher pid/);
	assert.ok(
		readRunsOf(f).some((x) => x.type === 'usage'),
		'the ledger still runs',
	);
});

test('gate failure starts the pass with one slot', () => {
	const plugin = pluginWithoutDoctor();
	const file = path.join(plugin, 'scripts/usage.mjs');
	// the gate itself breaks: exit 2 with a message; read and refresh still work
	fs.writeFileSync(
		file,
		`if (process.argv[2] === 'gate') { console.error('usage.mjs: boom'); process.exit(2); }\n${fs.readFileSync(file, 'utf8')}`,
	);
	const f = passFixture(RESULT, { stream: STREAM });
	f.env.DF_MAX_CONCURRENT = '4';
	fs.writeFileSync(f.pending, JSON.stringify({ fingerprint: 'abc', at: new Date().toISOString() }));
	const r = spawnSync('bash', [path.join(plugin, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.match(log, /usage: gate failed \(.*boom.*\)/);
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')), 'the pass started');
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1');
	// and an answer that is not JSON is a failure too
	fs.writeFileSync(file, `if (process.argv[2] === 'gate') { console.log('not json'); process.exit(0); }\n${fs.readFileSync(file, 'utf8')}`);
	fs.rmSync(path.join(f.home, 'session-started'));
	spawnSync('bash', [path.join(plugin, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	assert.match(logOf(f), /usage: gate failed \(.*not JSON.*\)/);
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')));
});

test('a rejected rate limit in the stream sets the throttle and the next pass is deferred', () => {
	const resetsAt = Math.floor(Date.now() / 1000) + 3600;
	const rejected = {
		type: 'rate_limit_event',
		rate_limit_info: {
			status: 'rejected',
			resetsAt,
			rateLimitType: 'five_hour',
			utilization: 1,
			unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } },
		},
	};
	const result = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'usage limit reached', total_cost_usd: 0.01 };
	const f = passFixture(RESULT, { stream: `${JSON.stringify(rejected)}\n${JSON.stringify(result)}\n` });
	const r1 = f.tick();
	assert.equal(r1.status, 0, logOf(f));
	const snap = JSON.parse(fs.readFileSync(path.join(f.state, 'usage.json'), 'utf8'));
	assert.equal(snap.throttle?.status, 'rejected', JSON.stringify(snap));
	assert.equal(snap.throttle.resetsAt, new Date(resetsAt * 1000).toISOString());
	assert.equal(fs.existsSync(f.committed), false, 'an error pass does not remember its frontier');
	fs.rmSync(path.join(f.home, 'session-started'));
	const r2 = f.tick();
	assert.equal(r2.status, 0, logOf(f));
	assert.match(logOf(f), /usage: deferred \(deferred until .*usage limit reached/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false, 'the next pass started no session');
});

test('an allowed_warning in the stream never sets the throttle', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	f.tick();
	const snap = JSON.parse(fs.readFileSync(path.join(f.state, 'usage.json'), 'utf8'));
	assert.equal(snap.throttle, null);
});

test('improve.sh asks the improve gate, runs on the unscaled budget and keeps its own stream', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	f.env.DF_LOG = path.join(f.home, 'improve.log');
	f.env.DF_MAX_CONCURRENT = '4';
	const run = () => spawnSync('bash', [path.join(ROOT, 'scripts/improve.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	let r = run();
	assert.equal(r.status, 0, `${r.stderr}\n${logOf(f)}`);
	assert.equal(argAfter(f, '--max-budget-usd'), '40');
	assert.equal(argAfter(f, '--output-format'), 'stream-json');
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1', 'the scan takes one slot at most');
	const passes = fs.readdirSync(path.join(f.state, 'passes'));
	assert.ok(passes.length === 1 && passes[0].startsWith('improve-'), passes.join(' '));
	assert.match(logOf(f), /tick: done/, 'the result reaches the log');
	assert.ok(readRunsOf(f).some((x) => x.type === 'usage' && x.pass?.startsWith('improve-')));
	// at 75% a task still fits (8% of 10% left), but the scan needs twice a task's headroom; the fresh snapshot goes, so the probe runs
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '75');
	fs.rmSync(path.join(f.state, 'usage.json'));
	fs.rmSync(path.join(f.home, 'session-started'));
	r = run();
	assert.equal(r.status, 0);
	assert.match(logOf(f), /usage: deferred \(/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false);
});

test('a pass with no result line leaves no stale last-pass.json, discards the frontier, records nulls and says so in the log', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	assert.equal(f.tick().status, 0, logOf(f));
	assert.ok(fs.existsSync(path.join(f.state, 'last-pass.json')), 'the first pass left its result');
	fs.rmSync(f.committed, { force: true });
	// the next session dies before its result line: only the start of its stream is there
	const cut = STREAM.split('\n').slice(0, 4).join('\n') + '\n';
	fs.writeFileSync(path.join(f.home, 'claude-result.json'), cut);
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.existsSync(path.join(f.state, 'last-pass.json')), false, 'no stale last-pass.json');
	assert.equal(fs.existsSync(f.pending), false, 'the pending frontier is discarded');
	assert.equal(fs.existsSync(f.committed), false, 'and not remembered');
	const pass = readRunsOf(f)
		.filter((x) => x.type === 'pass')
		.at(-1);
	assert.deepEqual([pass.costUsd, pass.turns, pass.subtype, pass.durationMs], [null, null, null, null]);
	assert.match(log, /no result in the stream \(.*\/passes\/[^)]+\.jsonl\)/);
});

test('the ledger watcher is told the pass it belongs to', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	assert.equal(f.tick().status, 0, logOf(f));
	assert.match(logOf(f), /ledger: watch pid \d+ \(budget 40, owner \d+\)/);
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

test('a pass starts Claude with no QA account value in its environment, though the state file holds them', () => {
	const f = passFixture(
		{ result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' },
		{
			config: {
				qa: { accounts: [{ name: 'local-admin', env: 'local', userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'QA_LOCAL_ADMIN_PASSWORD' }] },
			},
		},
	);
	// obviously fake values, in the file the pass loads
	fs.writeFileSync(
		path.join(f.state, '.env.local'),
		'QA_LOCAL_ADMIN_USER=fake-qa-user\nQA_LOCAL_ADMIN_PASSWORD=fake-qa-pw-77\nDF_REMOTE_STAGING_REVIEWER_PASSWORD=fake-remote-pw-88\nOTHER_SETTING=kept\n',
	);
	const r = f.tick();
	assert.ok(fs.existsSync(path.join(f.home, 'session-env')), `the pass started\n${r.stderr}${fs.readFileSync(f.env.DF_LOG, 'utf8')}`);
	const seen = fs.readFileSync(path.join(f.home, 'session-env'), 'utf8');
	assert.doesNotMatch(seen, /fake-qa-user|fake-qa-pw-77|fake-remote-pw-88/);
	assert.match(seen, /^OTHER_SETTING=kept$/m, 'the rest of the file still reaches the pass');
});
