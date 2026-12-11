import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, fixture, logOf, plistOf, slugOf } from './scheduler-fixtures.mjs';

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
