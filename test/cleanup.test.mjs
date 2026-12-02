import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
	cleanup,
	defaultRun,
	isLocalHost,
	lineage,
	listeners,
	portsFor,
	processes,
	protectedReason,
	restore,
	stopProcess,
} from '../scripts/cleanup.mjs';
import { load, merge, validate } from '../scripts/config.mjs';
import { takeoverOn } from '../scripts/takeover.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-cleanup-'));

// A scripted machine: `ps` rows, `lsof` listeners, docker containers; every other command is recorded.
function machine({ ps = [], ports = {}, containers = {}, alive = [] } = {}) {
	const calls = [];
	const run = (cmd, args) => {
		calls.push([cmd, ...args]);
		if (cmd === 'ps') return { status: 0, stdout: ps.map((p) => `${p.pid} ${p.ppid} ${p.command}`).join('\n'), stderr: '' };
		if (cmd === 'lsof') {
			const port = /TCP:(\d+)/.exec(args.join(' '))[1];
			return { status: 0, stdout: (ports[port] ?? []).map((h) => `p${h.pid}\nc${h.name}`).join('\n'), stderr: '' };
		}
		if (cmd === 'docker' && args[0] === 'ps') {
			const port = /publish=(\d+)/.exec(args.join(' '))[1];
			return { status: 0, stdout: (containers[port] ?? []).map((c) => `${c.id}\t${c.name}\t`).join('\n'), stderr: '' };
		}
		if (cmd === 'kill' && args[0] === '-0') return { status: alive.includes(Number(args[1])) ? 0 : 1, stdout: '', stderr: '' };
		return { status: 0, stdout: '', stderr: '' };
	};
	const stopped = [];
	const stop = async (pid) => (stopped.push(pid), 'stopped');
	return { run, calls, stop, stopped };
}
const noWorktreeState = () => ({ state: tmp(), cfg: load() });

test('processes and lineage read ps rows and walk up to the session', () => {
	const m = machine({
		ps: [
			{ pid: 10, ppid: 1, command: '/bin/zsh -l' },
			{ pid: 20, ppid: 10, command: 'claude --resume' },
			{ pid: 30, ppid: 20, command: 'node cleanup.mjs' },
		],
	});
	const procs = processes(m.run);
	assert.equal(procs.length, 3);
	assert.deepEqual([...lineage(procs, 30)].sort(), [10, 20, 30]);
});

test('protected programs are never stopped: shells, Claude, terminals, system services, the session itself', () => {
	const keep = new Set([77]);
	const why = (command, pid = 500) => protectedReason({ pid, command }, keep);
	for (const c of [
		'-zsh',
		'/bin/bash -c x',
		'/usr/local/bin/claude --x',
		'/Applications/Claude.app/Contents/MacOS/Claude',
		'/System/Library/CoreServices/Finder.app/x',
		'/usr/libexec/launchd',
		'/usr/bin/tmux new',
		'login -pf me',
	])
		assert.ok(why(c), c);
	assert.ok(why('node server.js', 77), 'a parent of the session');
	assert.ok(why('anything', 1), 'pid 1');
	assert.equal(why('node server.js'), null);
	assert.equal(why('/usr/local/bin/node /app/node_modules/.bin/next dev'), null);
});

test('listeners parses lsof field output', () => {
	const m = machine({ ports: { 3000: [{ pid: 4242, name: 'node' }] } });
	assert.deepEqual(listeners(3000, m.run), [{ pid: 4242, name: 'node' }]);
	assert.deepEqual(listeners(3001, m.run), []);
});

test('portsFor collects the config ports, Metro (only with an app), the web address and the compose ports', () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, 'compose.yml'), 'services: {}\n');
	const cfg = merge(load(), {
		cleanup: { ports: [9229] },
		mobile: { appDir: 'app', metroPort: 8089 },
		environment: { type: 'compose', composeFile: 'compose.yml', webBaseUrl: 'http://localhost:3000' },
	});
	const run = (cmd, args) => ({
		status: 0,
		stderr: '',
		stdout: args.includes('config') ? JSON.stringify({ services: { web: { ports: [{ published: 3000 }, '1337:1337'] } } }) : '',
	});
	assert.deepEqual(
		portsFor({ cfg, worktree: dir, extra: [5555], run }).sort((a, b) => a - b),
		[1337, 3000, 5555, 8089, 9229],
	);
	assert.deepEqual(portsFor({ cfg: load(), worktree: dir, run }), [], 'nothing configured, nothing to free');
});

test('a run recorded as none or direct frees neither the web address port nor the compose-file ports, and keeps the rest', () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, 'compose.yml'), 'services: {}\n');
	const cfg = merge(load(), {
		cleanup: { ports: [9229] },
		mobile: { appDir: 'app', metroPort: 8089 },
		environment: { type: 'compose', composeFile: 'compose.yml', webBaseUrl: 'http://localhost:3000' },
	});
	const run = (cmd, args) => ({
		status: 0,
		stderr: '',
		stdout: args.includes('config') ? JSON.stringify({ services: { web: { ports: [{ published: 3000 }, '1337:1337'] } } }) : '',
	});
	const ports = (recordedPorts) => portsFor({ cfg, worktree: dir, extra: [5555], run, recordedPorts }).sort((a, b) => a - b);
	for (const recordedPorts of ['none', 'direct'])
		assert.deepEqual(ports(recordedPorts), [5555, 8089, 9229], `${recordedPorts}: only the explicit, configured and Metro ports`);
	const before = [1337, 3000, 5555, 8089, 9229];
	for (const recordedPorts of ['canonical', undefined, '', 'isolated', 'Direct'])
		assert.deepEqual(ports(recordedPorts), before, `${JSON.stringify(recordedPorts)}: as without a record`);
});

test("Metro is the run's own recorded port: one of several tasks at once never frees another task's Metro", () => {
	const dir = tmp();
	const cfg = merge(load(), { mobile: { appDir: 'app', metroPort: 8081 } });
	const run = () => ({ status: 0, stderr: '', stdout: '' });
	assert.deepEqual(portsFor({ cfg, worktree: dir, run, recordedPorts: 'direct', recordedMetro: 8083 }), [8083]);
	assert.deepEqual(portsFor({ cfg, worktree: dir, run, recordedPorts: 'direct' }), [8081], 'no record: mobile.metroPort');
});

test('a run recorded as direct stops nothing on the compose-file ports under takeover; recorded as canonical it does', async () => {
	const setup = (ports) => {
		const wt = tmp();
		fs.mkdirSync(path.join(wt, '.dev-factory'));
		fs.writeFileSync(path.join(wt, '.dev-factory', 'env.json'), JSON.stringify({ project: 'df-app-1', ports }));
		fs.writeFileSync(path.join(wt, 'compose.yml'), 'services: {}\n');
		const cfg = merge(load(), { environment: { type: 'compose', composeFile: 'compose.yml' } });
		const base = machine({
			ps: [{ pid: 900, ppid: 1, command: 'node dev.js' }],
			ports: { 3000: [{ pid: 900, name: 'node' }] },
			containers: { 3000: [{ id: 'abc', name: 'someone-elses-web' }] },
		});
		// the compose file publishes 3000; every other command is the scripted machine's, so no real docker or ps runs
		const run = (cmd, args, opts) =>
			cmd === 'docker' && args[0] === 'compose'
				? { status: 0, stderr: '', stdout: JSON.stringify({ services: { web: { ports: [{ published: 3000 }] } } }) }
				: base.run(cmd, args, opts);
		return { wt, cfg, run, base };
	};
	const direct = setup('direct');
	const r = await cleanup({ worktree: direct.wt, takeover: true, run: direct.run, stop: direct.base.stop, state: tmp(), cfg: direct.cfg });
	assert.deepEqual(direct.base.stopped, [], "the process holding the canonical port is not this run's to stop");
	assert.ok(!direct.base.calls.some((c) => c[0] === 'docker' && c[1] === 'stop'), 'nor the container');
	assert.ok(!r.left.some((l) => l.what === 'port'), 'and it is not reported as a left-over port of this run');
	const none = setup('none');
	await cleanup({ worktree: none.wt, takeover: true, run: none.run, stop: none.base.stop, state: tmp(), cfg: none.cfg });
	assert.deepEqual(none.base.stopped, []);

	const canonical = setup('canonical');
	await cleanup({ worktree: canonical.wt, takeover: true, run: canonical.run, stop: canonical.base.stop, state: tmp(), cfg: canonical.cfg });
	assert.deepEqual(canonical.base.stopped, [900], 'a canonical run still frees its published port');
	assert.ok(canonical.base.calls.some((c) => c.join(' ') === 'docker stop abc'));
});

test('stopProcess terms, waits, then kills what is still alive', async () => {
	const sent = [];
	const run = (c, a) => (sent.push(a.join(' ')), { status: 0, stdout: '', stderr: '' });
	assert.equal(await stopProcess(5, { run, wait: 250, alive: () => false }), 'stopped');
	assert.deepEqual(sent, ['-TERM 5']);
	sent.length = 0;
	let calls = 0;
	assert.equal(await stopProcess(6, { run, wait: 250, alive: () => calls++ < 2 }), 'killed', 'gone after the KILL');
	assert.deepEqual(sent, ['-TERM 6', '-KILL 6']);
	assert.equal(await stopProcess(7, { run, wait: 250, alive: () => true }), 'failed', 'still there after the KILL: not claimed as stopped');
});

test('without takeover the run tears down only its own and reports what else holds a port', async () => {
	const m = machine({
		ps: [{ pid: 900, ppid: 1, command: 'node dev.js' }],
		ports: { 3000: [{ pid: 900, name: 'node' }] },
		containers: { 3000: [{ id: 'abc', name: 'mine-db' }] },
	});
	const { state } = noWorktreeState();
	const r = await cleanup({ takeover: false, ports: [3000], run: m.run, stop: m.stop, state, cfg: load() });
	assert.deepEqual(m.stopped, []);
	assert.ok(!m.calls.some((c) => c[0] === 'docker' && c[1] === 'stop'));
	const held = r.left.find((l) => l.what === 'port');
	assert.match(held.why, /container mine-db/);
	assert.match(held.why, /DF_TAKEOVER/);
});

test('with takeover it stops the container and the process on the port, never a protected one', async () => {
	const m = machine({
		ps: [
			{ pid: 900, ppid: 1, command: 'node dev.js' },
			{ pid: 901, ppid: 1, command: '/bin/zsh' },
			{ pid: 902, ppid: 1, command: 'com.docker.backend proxy' },
		],
		ports: {
			3000: [
				{ pid: 900, name: 'node' },
				{ pid: 902, name: 'com.docker.backend' },
			],
			4000: [{ pid: 901, name: 'zsh' }],
		},
		containers: { 3000: [{ id: 'abc', name: 'old-web' }] },
	});
	const { state } = noWorktreeState();
	const r = await cleanup({ takeover: true, ports: [3000, 4000], run: m.run, stop: m.stop, state, cfg: load() });
	assert.deepEqual(m.stopped, [900], 'the node server only: the docker proxy goes with its container, the shell is protected');
	assert.ok(m.calls.some((c) => c.join(' ') === 'docker stop abc'));
	assert.match(r.left.find((l) => l.target === '4000').why, /Claude, a shell/);
});

test('dry run changes nothing and says what it would do', async () => {
	const m = machine({ ps: [{ pid: 900, ppid: 1, command: 'node dev.js' }], ports: { 3000: [{ pid: 900, name: 'node' }] } });
	const { state } = noWorktreeState();
	const r = await cleanup({ takeover: true, dryRun: true, ports: [3000], run: m.run, stop: m.stop, state, cfg: load() });
	assert.deepEqual(m.stopped, []);
	assert.ok(r.done.every((d) => d.result === 'would run'));
	assert.ok(r.done.some((d) => d.what === 'process stop'));
});

test('browser and Maestro sessions: reported by default, stopped with takeover, MCP servers kept', async () => {
	const ps = [
		{ pid: 601, ppid: 1, command: '/x/ms-playwright/chromium-1/chrome --user-data-dir=/tmp/playwright_chromiumdev_profile-abc' },
		{ pid: 602, ppid: 1, command: 'node /x/@playwright/mcp/cli.js' },
		{ pid: 603, ppid: 1, command: 'java -jar maestro-driver-ios.jar' },
		{ pid: 604, ppid: 1, command: 'maestro mcp' },
	];
	const { state } = noWorktreeState();
	const off = machine({ ps });
	const r0 = await cleanup({ takeover: false, run: off.run, stop: off.stop, state, cfg: load() });
	assert.deepEqual(off.stopped, []);
	assert.match(r0.left.find((l) => l.what === 'browser or Maestro sessions').target, /2 process/);
	const on = machine({ ps });
	await cleanup({ takeover: true, run: on.run, stop: on.stop, state, cfg: load() });
	assert.deepEqual(on.stopped.sort(), [601, 603]);
});

test('its own scope: the recorded stack is brought down, a simulator only when the run booted it', async () => {
	const wt = tmp();
	fs.mkdirSync(path.join(wt, '.dev-factory'));
	fs.writeFileSync(
		path.join(wt, '.dev-factory', 'env.json'),
		JSON.stringify({ project: 'df-app-1', device: { udid: 'U-1', bootedByFactory: true } }),
	);
	const { state } = noWorktreeState();
	const m = machine();
	const r = await cleanup({ worktree: wt, run: m.run, stop: m.stop, state, cfg: load() });
	assert.ok(m.calls.some((c) => c[0] === 'bash' && c.includes('down') && c[1].endsWith('e2e-env.sh')));
	assert.ok(m.calls.some((c) => c.join(' ') === 'xcrun simctl shutdown U-1'));
	assert.ok(r.done.some((d) => d.what === 'compose project down'));

	fs.writeFileSync(
		path.join(wt, '.dev-factory', 'env.json'),
		JSON.stringify({ project: 'df-app-1', device: { udid: 'U-2', bootedByFactory: false } }),
	);
	const m2 = machine();
	const r2 = await cleanup({ worktree: wt, run: m2.run, stop: m2.stop, state, cfg: load() });
	assert.ok(!m2.calls.some((c) => c[0] === 'xcrun'), 'a simulator that was already running stays up');
	assert.match(r2.left.find((l) => l.what === 'simulator').why, /already running/);
	const m3 = machine();
	await cleanup({ worktree: wt, takeover: true, run: m3.run, stop: m3.stop, state, cfg: load() });
	assert.ok(m3.calls.some((c) => c.join(' ') === 'xcrun simctl shutdown U-2'));
});

test('the ports lock goes when its owner is gone, stays while the owner runs, goes with takeover', async () => {
	const lockOf = (owner) => {
		const state = tmp();
		fs.mkdirSync(path.join(state, 'ports.lock'));
		fs.writeFileSync(path.join(state, 'ports.lock', 'owner'), String(owner));
		return state;
	};
	const dead = lockOf(321);
	await cleanup({ run: machine({ alive: [] }).run, state: dead, cfg: load() });
	assert.equal(fs.existsSync(path.join(dead, 'ports.lock')), false);
	const live = lockOf(322);
	const r = await cleanup({ run: machine({ alive: [322] }).run, state: live, cfg: load() });
	assert.equal(fs.existsSync(path.join(live, 'ports.lock')), true);
	assert.match(r.left.find((l) => l.what === 'ports lock').why, /pid 322/);
	await cleanup({ takeover: true, run: machine({ alive: [322] }).run, state: live, cfg: load() });
	assert.equal(fs.existsSync(path.join(live, 'ports.lock')), false);
});

test('the walk lock goes when its owner is gone and stays while the owner runs, even with takeover', async () => {
	const lockOf = (owner) => {
		const state = tmp();
		fs.mkdirSync(path.join(state, 'walk.lock'));
		fs.writeFileSync(path.join(state, 'walk.lock', 'owner'), `${owner} APP-1\n`);
		return state;
	};
	const dead = lockOf(321);
	const d = await cleanup({ run: machine({ alive: [] }).run, state: dead, cfg: load() });
	assert.equal(fs.existsSync(path.join(dead, 'walk.lock')), false);
	assert.ok(d.done.some((x) => x.what === 'walk lock released'));
	const live = lockOf(322);
	const r = await cleanup({ takeover: true, run: machine({ alive: [322] }).run, state: live, cfg: load() });
	assert.equal(fs.existsSync(path.join(live, 'walk.lock')), true);
	assert.match(r.left.find((l) => l.what === 'walk lock').why, /pid 322.*APP-1/);
});

test("cleanup --worktree removes the walk lock its run's key holds, whatever the pid, and never another key's", async () => {
	const wt = tmp();
	fs.mkdirSync(path.join(wt, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(wt, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	const lockOf = (key) => {
		const state = tmp();
		fs.mkdirSync(path.join(state, 'walk.lock'));
		fs.writeFileSync(path.join(state, 'walk.lock', 'owner'), `322 ${key}\n`);
		return state;
	};
	// the pass (pid 322) still runs, but the builder that took the lock for APP-1 died mid-walk
	const mine = lockOf('APP-1');
	const r = await cleanup({ worktree: wt, run: machine({ alive: [322] }).run, state: mine, cfg: load() });
	assert.equal(fs.existsSync(path.join(mine, 'walk.lock')), false);
	assert.ok(r.done.some((x) => x.what === 'walk lock released'));
	const theirs = lockOf('APP-2');
	const t = await cleanup({ worktree: wt, run: machine({ alive: [322] }).run, state: theirs, cfg: load() });
	assert.equal(fs.existsSync(path.join(theirs, 'walk.lock')), true);
	assert.match(t.left.find((l) => l.what === 'walk lock').why, /APP-2/);
	const dry = lockOf('APP-1');
	const d = await cleanup({ worktree: wt, dryRun: true, run: machine({ alive: [322] }).run, state: dry, cfg: load() });
	assert.ok(d.done.some((x) => x.what === 'walk lock released' && x.result === 'would run'));
	assert.equal(fs.existsSync(path.join(dry, 'walk.lock')), true, 'a dry run removes nothing');
});

test('EPERM from kill -0 is a running owner, for the walk lock and the ports lock alike', async () => {
	const state = tmp();
	fs.mkdirSync(path.join(state, 'walk.lock'));
	fs.writeFileSync(path.join(state, 'walk.lock', 'owner'), '322 APP-1\n');
	fs.mkdirSync(path.join(state, 'ports.lock'));
	fs.writeFileSync(path.join(state, 'ports.lock', 'owner'), '322\n');
	const base = machine({ alive: [] });
	const run = (cmd, args, opts) =>
		cmd === 'kill' && args[0] === '-0' && args[1] === '322'
			? { status: 1, stdout: '', stderr: 'kill: 322: Operation not permitted' }
			: base.run(cmd, args, opts);
	const r = await cleanup({ run, state, cfg: load() });
	assert.equal(fs.existsSync(path.join(state, 'walk.lock')), true);
	assert.equal(fs.existsSync(path.join(state, 'ports.lock')), true);
	assert.ok(r.left.some((l) => l.what === 'walk lock'));
	assert.ok(r.left.some((l) => l.what === 'ports lock'));
});

test("a walk lock whose owner pid now belongs to another process (another start time) is a dead owner's", async () => {
	const state = tmp();
	fs.mkdirSync(path.join(state, 'walk.lock'));
	fs.writeFileSync(path.join(state, 'walk.lock', 'owner'), '322 APP-1 Wed Dec 2 10:00:00 2026\n');
	const base = machine({ alive: [322] });
	const startIs = (s) => (cmd, args, opts) =>
		cmd === 'ps' && args.includes('lstart=') ? { status: 0, stdout: `${s}\n`, stderr: '' } : base.run(cmd, args, opts);
	await cleanup({ run: startIs('Wed Dec  2 10:00:00 2026'), state, cfg: load() });
	assert.equal(fs.existsSync(path.join(state, 'walk.lock')), true, 'the same process');
	await cleanup({ run: startIs('Thu Dec  3 08:00:00 2026'), state, cfg: load() });
	assert.equal(fs.existsSync(path.join(state, 'walk.lock')), false, 'the pid was reused');
});

test('cleanup passes its own state folder to the commands it runs', async () => {
	const { state, cfg } = noWorktreeState();
	const calls = [];
	const run = (cmd, args, opts) => (calls.push({ cmd, args, opts }), { status: 0, stdout: '', stderr: '' });
	await cleanup({ takeover: false, ports: [], state, cfg, run });
	const sweep = calls.find((c) => String(c.args[0]).endsWith('e2e-env.sh') && c.args[1] === 'sweep');
	assert.ok(sweep, 'the sweep ran');
	assert.equal(sweep.opts?.env?.DF_STATE_DIR, state, 'the sweep reads the state folder the caller named');
	assert.ok(
		calls.every((c) => c.opts?.env?.DF_STATE_DIR === state),
		'every command it starts gets the same folder',
	);
});

test('a real process holding a port is left by default and stopped with takeover', async () => {
	const child = spawn(
		process.execPath,
		['-e', "require('net').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port)});setInterval(()=>{},1000)"],
		{ stdio: ['ignore', 'pipe', 'ignore'] },
	);
	// a process the default scope would stop on a real machine (a Maestro driver); this test never lists it, so it must survive
	const decoy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'maestro-driver-ios'], { stdio: 'ignore' });
	try {
		// a listener that cannot bind exits: fail then, instead of waiting on a port that will never be printed
		const port = await new Promise((res, rej) => {
			child.stdout.once('data', (d) => res(Number(String(d).trim())));
			child.once('exit', (code) => rej(new Error(`the listener exited (${code}) before it bound a port`)));
		});
		const { state, cfg } = noWorktreeState();
		// Real `lsof` and `kill` against the two processes above. The machine's own `ps`, docker and sweep are never run: `ps` is
		// answered with exactly the child and this process, in the format processes() parses.
		const rows = [`${child.pid} ${process.pid} node -e listener`, `${process.pid} ${process.ppid} node --test cleanup.test.mjs`];
		const run = (cmd, args, opts) => {
			if (cmd === 'ps') return { status: 0, stdout: rows.join('\n'), stderr: '' };
			if (cmd === 'docker') return { status: 1, stdout: '', stderr: '' };
			if (cmd === 'bash' && String(args[0]).endsWith('e2e-env.sh') && args[1] === 'sweep') return { status: 0, stdout: '', stderr: '' };
			return defaultRun(cmd, args, opts);
		};
		const left = await cleanup({ takeover: false, ports: [port], state, cfg, run });
		assert.ok(
			left.left.some((l) => l.target === String(port)),
			JSON.stringify(left),
		);
		assert.equal(child.exitCode, null, 'still running');
		const taken = await cleanup({ takeover: true, ports: [port], state, cfg, run });
		assert.ok(
			taken.done.some((d) => d.what === 'process stop' && d.target.includes(`port ${port}`)),
			JSON.stringify(taken),
		);
		await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once('exit', res)));
		assert.ok(child.exitCode !== null || child.signalCode);
		assert.equal(decoy.exitCode, null, 'the decoy was not stopped');
		assert.equal(decoy.signalCode, null, 'the decoy was not signalled');
		assert.ok(!taken.done.some((d) => d.target.includes(String(decoy.pid))), 'the decoy is not in what takeover did');
		await new Promise((res, rej) =>
			net
				.createServer()
				.once('error', rej)
				.listen(port, '127.0.0.1', function () {
					this.close(res);
				}),
		);
	} finally {
		child.kill('SIGKILL');
		decoy.kill('SIGKILL');
	}
});

test('cleanup.ports is validated; cleanup.takeover is no longer a setting and is reported when a file sets it', () => {
	assert.equal(load().cleanup.takeover, undefined, 'no default for it');
	assert.deepEqual(load().cleanup.ports, []);
	assert.deepEqual(validate(merge(load(), { cleanup: { ports: [3000] } })), []);
	assert.match(validate(merge(load(), { cleanup: { takeover: true } })).join('\n'), /cleanup\.takeover is not a setting/);
	assert.match(validate(merge(load(), { cleanup: { ports: ['x'] } })).join('\n'), /cleanup\.ports must be a list of port numbers/);
});

test('takeover is read from the environment alone: a repository config cannot switch it on', () => {
	assert.equal(takeoverOn({ env: {} }), false);
	for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) assert.equal(takeoverOn({ env: { DF_TAKEOVER: v } }), true, v);
	for (const v of ['0', 'false', '', 'no', 'maybe']) assert.equal(takeoverOn({ env: { DF_TAKEOVER: v } }), false, v);
	assert.equal(takeoverOn({ cfg: merge(load(), { cleanup: { takeover: true } }), env: {} }), false, 'a config value is ignored');
});

test('the cleanup command refuses --takeover, so a command line cannot grant it', () => {
	const r = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'cleanup.mjs'), '--takeover', '--dry-run'], {
		encoding: 'utf8',
		env: { ...process.env, DF_STATE_DIR: tmp() },
	});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /DF_TAKEOVER/);
	assert.equal(r.stdout, '');
});

test('the web address frees a port only when it is this machine', () => {
	const base = (url) => merge(load(), { environment: { webBaseUrl: url } });
	const ports = (url) => portsFor({ cfg: base(url), run: machine().run });
	assert.deepEqual(ports('http://localhost:3000'), [3000]);
	assert.deepEqual(ports('http://127.0.0.1:8080/app'), [8080]);
	assert.deepEqual(ports('http://myapp.test'), [80]);
	assert.deepEqual(ports('https://staging.example.com'), [], 'a deployed host names no port to free here');
	assert.deepEqual(ports('https://app.example.com:8443'), []);
	for (const h of ['localhost', '127.0.0.1', '[::1]', 'a.local', 'x.test']) assert.equal(isLocalHost(h), true, h);
	for (const h of ['example.com', 'localhost.evil.com', 'notlocal']) assert.equal(isLocalHost(h), false, h);
});

test('a ports lock with no owner file is abandoned and goes', async () => {
	const state = tmp();
	fs.mkdirSync(path.join(state, 'ports.lock'));
	const r = await cleanup({ run: machine({ alive: [] }).run, state, cfg: load() });
	assert.equal(fs.existsSync(path.join(state, 'ports.lock')), false);
	assert.ok(r.done.some((d) => d.what === 'ports lock released'));
});

test('takeover records what it stopped; --restore starts the containers again and only lists processes', async () => {
	const m = machine({
		ps: [{ pid: 900, ppid: 1, command: 'node dev.js' }],
		ports: { 3000: [{ pid: 900, name: 'node' }] },
		containers: { 4000: [{ id: 'abc', name: 'old-web' }] },
	});
	const state = tmp();
	await cleanup({ takeover: true, ports: [3000, 4000], run: m.run, stop: m.stop, state, cfg: load() });
	const rec = JSON.parse(fs.readFileSync(path.join(state, 'takeover-stopped.json'), 'utf8'));
	assert.equal(rec.containers[0].name, 'old-web');
	assert.equal(rec.processes[0].pid, 900);

	const dry = restore({ dryRun: true, run: m.run, state });
	assert.equal(dry.done[0].result, 'would run');
	assert.ok(fs.existsSync(path.join(state, 'takeover-stopped.json')), 'a dry run changes nothing');

	const back = restore({ run: m.run, state });
	assert.ok(m.calls.some((c) => c.join(' ') === 'docker start abc'));
	assert.equal(back.done[0].result, 'restarted');
	assert.match(back.left.find((l) => l.what === 'process').why, /cannot be restarted/);
	assert.equal(fs.existsSync(path.join(state, 'takeover-stopped.json')), false, 'nothing left to give back');
});

test('a container that will not start again stays on the list', async () => {
	const state = tmp();
	fs.writeFileSync(path.join(state, 'takeover-stopped.json'), JSON.stringify({ containers: [{ id: 'abc', name: 'old-web' }], processes: [] }));
	const failing = (cmd, args) => ({ status: cmd === 'docker' && args[0] === 'start' ? 1 : 0, stdout: '', stderr: '' });
	const r = restore({ run: failing, state });
	assert.match(r.left[0].why, /would not start/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'takeover-stopped.json'), 'utf8')).containers.length, 1);
});

test('a dry run records nothing, and without takeover nothing is recorded', async () => {
	const m = machine({ ps: [], ports: {}, containers: { 4000: [{ id: 'abc', name: 'old-web' }] } });
	const state = tmp();
	await cleanup({ takeover: true, dryRun: true, ports: [4000], run: m.run, stop: m.stop, state, cfg: load() });
	await cleanup({ takeover: false, ports: [4000], run: m.run, stop: m.stop, state, cfg: load() });
	assert.equal(fs.existsSync(path.join(state, 'takeover-stopped.json')), false);
});

test('an Android emulator the run booted is killed through adb; one that was already running stays unless the owner allows takeover', async () => {
	const wt = tmp();
	fs.mkdirSync(path.join(wt, '.dev-factory'));
	const record = (bootedByFactory) =>
		fs.writeFileSync(
			path.join(wt, '.dev-factory', 'env.json'),
			JSON.stringify({ project: 'df-app-1', device: { platform: 'android', serial: 'emulator-5554', bootedByFactory } }),
		);
	const { state } = noWorktreeState();
	record(true);
	fs.writeFileSync(path.join(wt, '.dev-factory', 'emulator.pid'), '4242');
	const m = machine();
	const r = await cleanup({ worktree: wt, run: m.run, stop: m.stop, state, cfg: load() });
	assert.ok(m.calls.some((c) => c[0].endsWith('adb') && c.slice(1).join(' ') === '-s emulator-5554 emu kill'));
	assert.ok(!m.calls.some((c) => c[0] === 'xcrun'), 'nothing of the iOS lane');
	assert.ok(r.done.some((d) => d.what === 'emulator kill' && d.result === 'killed'));
	assert.equal(fs.existsSync(path.join(wt, '.dev-factory', 'emulator.pid')), false);

	record(false);
	const m2 = machine();
	const r2 = await cleanup({ worktree: wt, run: m2.run, stop: m2.stop, state, cfg: load() });
	assert.ok(!m2.calls.some((c) => c.includes('kill') && c.includes('emulator-5554')), 'an emulator that was already running stays up');
	assert.match(r2.left.find((l) => l.what === 'emulator').why, /already running/);
	const m3 = machine();
	await cleanup({ worktree: wt, takeover: true, run: m3.run, stop: m3.stop, state, cfg: load() });
	assert.ok(m3.calls.some((c) => c.slice(1).join(' ') === '-s emulator-5554 emu kill'));

	// adb that cannot reach the emulator: the process the run started is stopped instead
	record(true);
	fs.writeFileSync(path.join(wt, '.dev-factory', 'emulator.pid'), '4242');
	const calls = [];
	await cleanup({
		worktree: wt,
		run: (c, a) => (
			calls.push([c, ...a]),
			{ status: c.endsWith('adb') ? 1 : 0, stdout: c === 'ps' ? '/sdk/emulator/qemu-system-aarch64 -avd Pixel\n' : '', stderr: '' }
		),
		stop: m.stop,
		state,
		cfg: load(),
	});
	assert.ok(calls.some((c) => c[0] === 'kill' && c[1] === '-TERM' && c[2] === '4242'));

	// a pid file left behind: the number now belongs to something else, which is not stopped
	record(true);
	fs.writeFileSync(path.join(wt, '.dev-factory', 'emulator.pid'), '4242');
	const reused = [];
	await cleanup({
		worktree: wt,
		run: (c, a) => (
			reused.push([c, ...a]), { status: c.endsWith('adb') ? 1 : 0, stdout: c === 'ps' ? '/usr/bin/vim notes.txt\n' : '', stderr: '' }
		),
		stop: m.stop,
		state,
		cfg: load(),
	});
	assert.ok(!reused.some((c) => c[0] === 'kill'), 'a process that is no longer an emulator is left alone');
});

test('an unreadable env.json does not stop the clean-up, and what was stopped is on record even when a later step throws', async () => {
	const wt = tmp();
	fs.mkdirSync(path.join(wt, '.dev-factory'));
	fs.writeFileSync(path.join(wt, '.dev-factory', 'env.json'), '{ not json');
	const { state } = noWorktreeState();
	const m = machine({ ports: { 3000: [{ pid: 901, name: 'node' }] }, ps: [{ pid: 901, ppid: 1, command: 'node server.js' }] });
	const r = await cleanup({ worktree: wt, takeover: true, run: m.run, stop: m.stop, state, cfg: load(), ports: [3000] });
	assert.ok(r.done.some((d) => d.what === 'process stop'));
	const rec = JSON.parse(fs.readFileSync(path.join(state, 'takeover-stopped.json'), 'utf8'));
	assert.equal(rec.processes[0].pid, 901);
	// a stop that failed is not on record as stopped
	fs.rmSync(path.join(state, 'takeover-stopped.json'));
	const m2 = machine({ ports: { 3000: [{ pid: 902, name: 'node' }] }, ps: [{ pid: 902, ppid: 1, command: 'node other.js' }] });
	await cleanup({ worktree: wt, takeover: true, run: m2.run, stop: async () => 'failed', state, cfg: load(), ports: [3000] });
	assert.equal(fs.existsSync(path.join(state, 'takeover-stopped.json')), false);
});
