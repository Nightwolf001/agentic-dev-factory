// Tears down what a run leaves behind, so the next run starts from nothing: its compose project, its dev server, the
// simulator it booted, its locks. With the takeover toggle (DF_TAKEOVER=1 in the owner's environment, see takeover.mjs) it
// also stops whatever stands in the way: processes and containers holding the ports the run needs, and the Playwright and
// Maestro sessions a run opens. The toggle is not a flag: `--takeover` is refused, so it cannot be set from a command line.
//
//   cleanup.mjs [--worktree DIR] [--ports 3000,1337] [--dry-run]
//   cleanup.mjs --merged [--repo DIR] [--dry-run]   remove the task worktrees whose PR is merged, with their df-<key> stack, images,
//                                         networks and volumes (see mergedCleanup)
//   cleanup.mjs --disk [--repo DIR]       the pass-start disk check: free space against cleanup.minFreeGb, cleaning merged
//                                         worktrees when it is low and cleanup.mergedWorktrees is on (see diskCheck)
//   cleanup.mjs --restore [--dry-run]     give back what takeover stopped: restart the containers it recorded in
//                                         <state>/takeover-stopped.json; processes cannot be restarted and are only listed
//
// Default scope (always): the compose project and Metro of the worktree (through e2e-env.sh and mobile-env.sh), the firmware runs
//   of the worktree on this machine (the Wokwi runner, exec clients of its fw container, a QEMU or wokwi-cli naming it), the board of
//   the bench it holds (the serial monitors on that board's port are stopped, then its lock is given back), a simulator
//   the factory booted, stale locks (the ports lock, and the walk lock of scripts/walk-lock.mjs when its owner is gone or the
//   worktree's run.json key holds it) and orphaned stacks. Nothing here belongs to anyone else.
// Takeover scope: the above, plus
//   - the listener on each port the run publishes or serves on (a container is stopped, any other process gets TERM and
//     then KILL), the ports being those of the compose file, mobile.metroPort, the web address, and cleanup.ports. A run
//     whose stack was recorded as `none` or `direct` publishes no host port, so the compose file's ports and the web
//     address's port are left alone: what holds them is not this run's (another ticket's stack, the developer's own app)
//   - browsers started by Playwright and drivers started by Maestro (their MCP servers stay: the session uses them)
//   - the simulator recorded for the run
// Never touched, even in takeover: this process and its parents, Claude itself, shells and terminals, system services.
//
// Prints one JSON object: { takeover, done: [...], left: [...] }. Exit 0 when it finished, 1 on a usage error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { takeoverOn } from './takeover.mjs';
import { heldBoard, locksDir, release as releaseBoards } from './boards.mjs';
import { aliveVia, clearStale, staleness, startOf, walkLockDir } from './walk-lock.mjs';
import { backupDiff, worktreeRoot } from './worktree.mjs';
import { liveWorktrees } from './run-context.mjs';

const SELF = path.dirname(fileURLToPath(import.meta.url));

// The first word of a command line (a program path, or a login shell such as -zsh) that is never stopped.
export const PROTECTED_PROGRAM =
	/(^|\/)(-?(zsh|bash|fish|sh)|claude|Claude|anthropic|launchd|sshd|WindowServer|loginwindow|Finder|Dock|SystemUIServer|Terminal|iTerm2?|tmux|screen|login)$|Claude\.app|^\/System\/|^\/usr\/libexec\//;
export const DOCKER_NAMES = /docker|com\.docker|vpnkit|OrbStack|colima|lima|rancher/i;
const PLAYWRIGHT_BROWSER = /playwright_chromiumdev_profile|ms-playwright\/|playwright-mcp-profile|mcp-chrome-/;
const PLAYWRIGHT_SERVER = /@playwright\/mcp|playwright-mcp\/cli|playwright.*\bmcp\b/;
// A serial monitor or flasher of a board: ESP-IDF's and PlatformIO's monitors, pyserial's miniterm (or any pyserial program), screen,
// picocom, minicom, tio, cu and esptool. Only one that also names the board's port is the run's (portPattern).
export const SERIAL_MONITOR =
	/\bidf(\.py)?\b.*\bmonitor\b|\b(pio|platformio)\b.*\bdevice\s+monitor\b|miniterm|serial\.tools|pyserial|(^|\/)(screen|picocom|minicom|tio|cu)\s|\besptool(\.py)?\b/;
// The names a board's port goes by: as recorded, its /dev/tty.* twin on macOS, and the device a /dev/serial/by-id link points at.
export function portNames(port, realpath = fs.realpathSync) {
	if (typeof port !== 'string' || !port.startsWith('/dev/')) return [];
	const names = new Set([port]);
	if (port.startsWith('/dev/cu.')) names.add(`/dev/tty.${port.slice(8)}`);
	try {
		names.add(realpath(port));
	} catch {
		/* unplugged, or not a link */
	}
	return [...names];
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A command line naming one of the port's names as a whole word (/dev/cu.usbmodem11 is not /dev/cu.usbmodem1101).
export const portPattern = (names) => (names.length ? new RegExp(`(${names.map(escapeRe).join('|')})(?![\\w.-])`) : null);
const MAESTRO_PROCESS = /maestro(-driver|\.cli|\.android|\.ios)|dev\.mobile\.maestro|maestro[^ ]* (test|studio|record)\b|maestro-driver-ios/i;

// adb from the PATH, else from the Android SDK
export const adbBin = (env = process.env) => {
	const sdk = env.ANDROID_SDK_ROOT || env.ANDROID_HOME;
	return sdk && fs.existsSync(path.join(sdk, 'platform-tools', 'adb')) ? path.join(sdk, 'platform-tools', 'adb') : 'adb';
};

export const defaultRun = (cmd, args, opts = {}) => {
	const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout ?? 60000, env: opts.env ?? process.env, cwd: opts.cwd });
	return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

// `ps` as { pid, ppid, command } rows
export function processes(run = defaultRun) {
	return run('ps', ['-axo', 'pid=,ppid=,command='])
		.stdout.split('\n')
		.map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
		.filter(Boolean)
		.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}

// This process and every parent of it: they run the session and must outlive the cleanup.
export function lineage(procs, pid = process.pid) {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	const out = new Set();
	for (let p = pid; p > 1 && !out.has(p); p = byPid.get(p)?.ppid ?? 0) out.add(p);
	return out;
}

export function protectedReason(proc, keep) {
	if (proc.pid <= 1) return 'a system process';
	if (keep.has(proc.pid)) return 'this session or one of its parents';
	const program = proc.command.split(' ')[0];
	if (PROTECTED_PROGRAM.test(program) || /\bclaude\b/.test(proc.command.split(' ').slice(0, 2).join(' ')))
		return 'Claude, a shell, a terminal or a system service';
	return null;
}

// Listeners on a TCP port: [{ pid, name }]
export function listeners(port, run = defaultRun) {
	const found = [];
	for (const line of run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc']).stdout.split('\n')) {
		if (line.startsWith('p')) found.push({ pid: Number(line.slice(1)), name: '' });
		else if (line.startsWith('c') && found.length) found[found.length - 1].name = line.slice(1);
	}
	return found;
}

export function containersOn(port, run = defaultRun) {
	return run('docker', ['ps', '--filter', `publish=${port}`, '--format', '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}'])
		.stdout.split('\n')
		.filter(Boolean)
		.map((l) => {
			const [id, name, project] = l.split('\t');
			return { id, name, project };
		});
}

// A host that is this machine. A deployed address (staging, a vendor) names a port on somebody else's machine, never one to free here.
export const isLocalHost = (host) => /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[?::1\]?|[^/]+\.(local|localhost|test))$/i.test(host);

// Ports the run needs: the compose file's published ports, Metro, the web address when it is local, and cleanup.ports.
// `recordedPorts` is the mode its stack was started in (`ports` in env.json). A stack started with none or direct publishes no
// host port and takes no ports lock, so the compose file's ports and the web address's port are not its to free: whatever holds
// them is another ticket's canonical stack or the developer's own copy of the app. The explicit ports, cleanup.ports and Metro
// (a device run's own dev server) stay. With no record, or any other mode, nothing changes. Metro is the port the run recorded
// (`device.metroPort`: each run of several at once has its own), else mobile.metroPort.
export function portsFor({ cfg, worktree, extra = [], run = defaultRun, recordedPorts, recordedMetro }) {
	const ports = new Set(extra.map(Number));
	for (const p of get('cleanup.ports', { config: cfg }) ?? []) ports.add(Number(p));
	const metro = Number(recordedMetro) > 0 ? Number(recordedMetro) : get('mobile.metroPort', { config: cfg });
	if (get('mobile.appDir', { config: cfg }) && metro) ports.add(Number(metro));
	const publishesNothing = recordedPorts === 'none' || recordedPorts === 'direct';
	if (publishesNothing) return [...ports].filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
	const web = get('environment.webBaseUrl', { config: cfg });
	if (web) {
		try {
			const u = new URL(web);
			if (isLocalHost(u.hostname)) ports.add(Number(u.port || (u.protocol === 'https:' ? 443 : 80)));
		} catch {
			/* not a URL */
		}
	}
	const compose = get('environment.composeFile', { config: cfg });
	if (get('environment.type', { config: cfg }) === 'compose' && compose) {
		const file = path.resolve(worktree ?? '.', compose);
		if (fs.existsSync(file)) {
			try {
				const j = JSON.parse(run('docker', ['compose', '-f', file, 'config', '--format', 'json']).stdout || '{}');
				for (const s of Object.values(j.services ?? {}))
					for (const p of s.ports ?? []) ports.add(Number(typeof p === 'object' ? p.published : String(p).split(':').slice(-2)[0]));
			} catch {
				/* compose not answering */
			}
		}
	}
	return [...ports].filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// kill -0 succeeding, or refused with EPERM (a process of another user), is a running process: the same reading as walk-lock.mjs
const isAlive = aliveVia(defaultRun);

// TERM, wait up to `wait` ms for the process to go, then KILL.
export async function stopProcess(pid, { run = defaultRun, wait = 3000, alive = isAlive } = {}) {
	run('kill', ['-TERM', String(pid)]);
	for (let t = 0; t < wait; t += 250) {
		if (!alive(pid)) return 'stopped';
		await sleep(250);
	}
	if (!alive(pid)) return 'stopped';
	run('kill', ['-KILL', String(pid)]);
	await sleep(100);
	return alive(pid) ? 'failed' : 'killed';
}

// What takeover stopped, so it can be given back: containers can be started again, processes only listed.
export const stoppedFile = (state) => path.join(state, 'takeover-stopped.json');
function readStopped(state) {
	try {
		const j = JSON.parse(fs.readFileSync(stoppedFile(state), 'utf8'));
		return { containers: Array.isArray(j.containers) ? j.containers : [], processes: Array.isArray(j.processes) ? j.processes : [] };
	} catch {
		return { containers: [], processes: [] };
	}
}
function writeStopped(state, rec) {
	if (!rec.containers.length && !rec.processes.length) return fs.rmSync(stoppedFile(state), { force: true });
	fs.mkdirSync(state, { recursive: true });
	fs.writeFileSync(stoppedFile(state), JSON.stringify(rec, null, 2) + '\n');
}

// Restarts the containers takeover stopped. A container that is gone or will not start stays on the list and is reported.
export function restore({
	dryRun = false,
	run = defaultRun,
	env = process.env,
	state = env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'),
} = {}) {
	const rec = readStopped(state);
	const done = [];
	const left = [];
	const keep = { containers: [], processes: [] };
	for (const c of rec.containers) {
		if (dryRun) {
			done.push({ what: 'container start', target: c.name, result: 'would run' });
			continue;
		}
		const ok = run('docker', ['start', c.id], { timeout: 120000 }).status === 0;
		if (ok) done.push({ what: 'container start', target: c.name, result: 'restarted' });
		else {
			keep.containers.push(c);
			left.push({
				what: 'container',
				target: c.name,
				why: 'it would not start again (a port may be taken, or it was removed); start it yourself',
			});
		}
	}
	for (const p of rec.processes)
		left.push({
			what: 'process',
			target: `${p.name} (was pid ${p.pid}, port ${p.port})`,
			why: 'a stopped process cannot be restarted from here; start it yourself',
		});
	if (!dryRun) writeStopped(state, { containers: keep.containers, processes: [] });
	return { restore: true, done, left };
}

export async function cleanup({
	worktree,
	takeover = false,
	ports: extraPorts = [],
	dryRun = false,
	cfg = load(),
	// Every command cleanup starts takes its environment from this one (with DF_STATE_DIR set to `state`), so a partial `env`
	// would drop PATH and HOME for all of them; pass a full copy of process.env with changes (no caller passes one today).
	env = process.env,
	run = defaultRun,
	stop = stopProcess,
	state = env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'),
} = {}) {
	// every command below, and every helper that is handed `run`, reads the state folder this call names: the sweep of orphaned
	// stacks must never look at the machine's default folder when the caller pointed at another
	const baseRun = run;
	run = (cmd, args, opts = {}) => baseRun(cmd, args, { ...opts, env: { ...env, DF_STATE_DIR: state } });
	const done = [];
	const left = [];
	const record = { containers: [], processes: [] };
	// written as each stop happens: a failure later in the run must not lose what was already stopped
	const remember = (kind, item) => {
		record[kind].push(item);
		if (dryRun) return;
		const before = readStopped(state);
		writeStopped(state, {
			containers: kind === 'containers' ? [...before.containers, item] : before.containers,
			processes: kind === 'processes' ? [...before.processes, item].slice(-50) : before.processes,
		});
	};
	const act = (what, target, fn) => done.push({ what, target, result: dryRun ? 'would run' : fn() });
	const envJson = worktree ? path.join(worktree, '.dev-factory', 'env.json') : null;
	let recorded = {};
	try {
		if (envJson && fs.existsSync(envJson)) recorded = JSON.parse(fs.readFileSync(envJson, 'utf8')) ?? {};
	} catch {
		/* an unreadable record must not stop the rest of the clean-up: act on what the machine shows */
	}

	// ---- what the factory started ----
	const procs = processes(run);
	const keep = lineage(procs);
	// a firmware run's own processes on this machine, before its stack goes: the Wokwi runner (wokwi-run.mjs, which records the minutes
	// of a run it stops) and the docker compose exec clients of the worktree's fw container (a build, a QEMU or a Wokwi run in it), and
	// a QEMU started on this machine on the worktree's image. Only processes that name this worktree: another run's are its own.
	if (worktree) {
		const fwFile = path.join(worktree, '.dev-factory', 'compose.fw.yml');
		const ours = procs.filter(
			(p) =>
				(/wokwi-run\.mjs\b/.test(p.command) && p.command.includes(worktree)) ||
				(p.command.includes(fwFile) && /\bexec\b/.test(p.command)) ||
				(/\b(qemu-system-(xtensa|riscv32)|wokwi-cli)\b/.test(p.command) && p.command.includes(worktree)),
		);
		for (const p of ours) {
			if (protectedReason(p, keep)) continue;
			done.push({
				what: 'firmware run stop',
				target: `pid ${p.pid} ${p.command.slice(0, 60)}`,
				result: dryRun ? 'would run' : await stop(p.pid, { run, wait: 2000 }),
			});
		}
	}
	// a hil run's board: the serial monitors on its port, then the lock. Both come from the lock folder, which the run cannot write;
	// env.json's boardLock is the run's own record and could name another run's port. screen is a monitor here, not the terminal
	// the PROTECTED_PROGRAM rule keeps, since it names the board's port; this session and its parents still stay.
	if (worktree) {
		const dir = locksDir({ ...env, DF_STATE_DIR: state });
		const held = heldBoard({ worktree, dir, anyOwner: true });
		const names = portPattern(portNames(held?.port));
		if (names)
			for (const p of procs.filter((q) => SERIAL_MONITOR.test(q.command) && names.test(q.command))) {
				if (keep.has(p.pid) || p.pid <= 1 || /(^|\/)claude$/i.test(p.command.split(' ')[0])) continue;
				done.push({
					what: 'serial monitor stop',
					target: `pid ${p.pid} ${p.command.slice(0, 60)}`,
					result: dryRun ? 'would run' : await stop(p.pid, { run, wait: 2000 }),
				});
			}
		if (held)
			act('board lock released', `${held.id} (${held.port ?? 'no port'})`, () =>
				releaseBoards({ worktree, dir }).length ? 'released' : 'already released',
			);
	}
	if (worktree && recorded.project)
		act('compose project down', recorded.project, () =>
			run('bash', [path.join(SELF, 'e2e-env.sh'), 'down', '--worktree', worktree], { timeout: 300000 }).status === 0 ? 'down' : 'failed',
		);
	if (worktree && fs.existsSync(path.join(worktree, '.dev-factory', 'metro.pid')))
		act('dev server stop', 'Metro', () =>
			run('bash', [path.join(SELF, 'mobile-env.sh'), 'down', '--worktree', worktree]).status === 0 ? 'stopped' : 'failed',
		);
	// an Android emulator the run booted is killed (adb emu kill, then the process if it is still ours); one already running stays
	const serial = recorded.device?.platform === 'android' ? recorded.device.serial : null;
	if (serial && (recorded.device.bootedByFactory || takeover)) {
		act('emulator kill', serial, () => {
			const killed = run(adbBin(), ['-s', serial, 'emu', 'kill']).status === 0;
			const pidFile = worktree ? path.join(worktree, '.dev-factory', 'emulator.pid') : null;
			if (pidFile && fs.existsSync(pidFile)) {
				const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
				// a pid file outlives its process: only a process that is still an emulator is stopped
				const command = pid > 1 ? run('ps', ['-p', String(pid), '-o', 'command=']).stdout?.toString() ?? '' : '';
				if (pid > 1 && pid !== process.pid && !killed && /emulator|qemu/i.test(command)) run('kill', ['-TERM', String(pid)]);
				fs.rmSync(pidFile, { force: true });
			}
			return killed ? 'killed' : 'already off';
		});
	} else if (serial)
		left.push({
			what: 'emulator',
			target: serial,
			why: 'it was already running before the factory started (the owner sets DF_TAKEOVER to shut it down)',
		});
	const udid = recorded.device?.platform === 'android' ? null : recorded.device?.udid;
	if (udid && (recorded.device.bootedByFactory || takeover))
		act('simulator shutdown', udid, () => (run('xcrun', ['simctl', 'shutdown', udid]).status === 0 ? 'shut down' : 'already off'));
	else if (udid)
		left.push({
			what: 'simulator',
			target: udid,
			why: 'it was already running before the factory started (the owner sets DF_TAKEOVER to shut it down)',
		});
	act('orphaned stacks swept', 'df-* projects with no live owner', () =>
		run('bash', [path.join(SELF, 'e2e-env.sh'), 'sweep']).status === 0 ? 'swept' : 'failed',
	);

	// ---- whatever stands in the way ----
	const ports = portsFor({ cfg, worktree, extra: extraPorts, run, recordedPorts: recorded.ports, recordedMetro: recorded.device?.metroPort });
	for (const port of ports) {
		const holders = listeners(port, run);
		const containers = containersOn(port, run);
		if (!holders.length && !containers.length) continue;
		if (!takeover) {
			const who = [...containers.map((c) => `container ${c.name}`), ...holders.map((h) => `${h.name} (pid ${h.pid})`)].join(', ');
			left.push({
				what: 'port',
				target: String(port),
				why: `held by ${who}; not started by the factory (the owner sets DF_TAKEOVER to stop it)`,
			});
			continue;
		}
		for (const c of containers)
			act('container stop', `${c.name} (port ${port})`, () => {
				const stopped = run('docker', ['stop', c.id], { timeout: 120000 }).status === 0;
				if (stopped) remember('containers', { id: c.id, name: c.name, project: c.project, port, at: new Date().toISOString() });
				return stopped ? 'stopped' : 'failed';
			});
		for (const h of holders) {
			const proc = procs.find((p) => p.pid === h.pid) ?? { pid: h.pid, command: h.name };
			if (containers.length && DOCKER_NAMES.test(`${h.name} ${proc.command}`)) continue; // the container's own proxy goes with the container
			const why = protectedReason(proc, keep);
			if (why) left.push({ what: 'port', target: String(port), why: `pid ${h.pid} ${h.name} is ${why}` });
			else {
				const result = dryRun ? 'would run' : await stop(h.pid, { run });
				if (!dryRun && result !== 'failed')
					remember('processes', { pid: h.pid, name: h.name, command: proc.command.slice(0, 200), port, at: new Date().toISOString() });
				done.push({ what: 'process stop', target: `${h.name} (pid ${h.pid}, port ${port})`, result });
			}
		}
	}

	if (takeover) {
		for (const [what, re, exclude] of [
			['Playwright browser stop', PLAYWRIGHT_BROWSER, PLAYWRIGHT_SERVER],
			['Maestro session stop', MAESTRO_PROCESS, /\bmcp\b/],
		]) {
			for (const p of procs.filter((q) => re.test(q.command) && !exclude.test(q.command))) {
				if (protectedReason(p, keep)) continue;
				done.push({
					what,
					target: `pid ${p.pid} ${p.command.slice(0, 60)}`,
					result: dryRun ? 'would run' : await stop(p.pid, { run, wait: 2000 }),
				});
			}
		}
	} else {
		const sessions = procs.filter(
			(q) =>
				(PLAYWRIGHT_BROWSER.test(q.command) && !PLAYWRIGHT_SERVER.test(q.command)) ||
				(MAESTRO_PROCESS.test(q.command) && !/\bmcp\b/.test(q.command)),
		);
		if (sessions.length)
			left.push({
				what: 'browser or Maestro sessions',
				target: `${sessions.length} process(es)`,
				why: 'the session may still be using them (the owner sets DF_TAKEOVER to stop them)',
			});
	}

	// ---- locks ----
	// host ports belong to the machine: a repository's own state folder keeps the ports lock in the machine folder above it (e2e-env.sh)
	const machine = path.join(env.HOME || os.homedir(), '.dev-factory');
	const lock = path.join(path.dirname(path.resolve(state)) === path.resolve(machine) ? machine : state, 'ports.lock');
	if (fs.existsSync(lock)) {
		// a lock with no readable owner was abandoned part-way: nobody is holding it
		let owner = 0;
		try {
			owner = Number(fs.readFileSync(path.join(lock, 'owner'), 'utf8').trim() || 0);
		} catch {
			/* no owner file */
		}
		const dead = !aliveVia(run)(owner);
		if (dead || takeover) act('ports lock released', lock, () => (fs.rmSync(lock, { recursive: true, force: true }), 'released'));
		else left.push({ what: 'ports lock', target: lock, why: `held by running pid ${owner}` });
	}
	// the walk lock of the shared browser: gone with a dead owner (or one whose pid now has another start time, or a lock over two
	// hours old), and gone when it is held by this run's own key, whatever the pid: the owner pid is often the pass, which outlives
	// a builder that died mid-walk, and this run is being cleaned up, so no walk of its is going on. Another key's lock with a
	// running owner stays, even under takeover, since its walk is still driving the browser and a second walk would land on its page.
	const walkLock = walkLockDir({ ...env, DF_STATE_DIR: state });
	if (fs.existsSync(walkLock)) {
		let key;
		try {
			key = worktree ? JSON.parse(fs.readFileSync(path.join(worktree, '.dev-factory', 'run.json'), 'utf8')).key : undefined;
		} catch {
			/* no run record: only an abandoned lock goes */
		}
		const opts = {
			dir: walkLock,
			key: typeof key === 'string' && key ? key : undefined,
			alive: aliveVia(run),
			startOf: (pid) => startOf(pid, run),
		};
		const heldBy = (h) => (h ? `held by running pid ${h.pid} (${h.key})` : 'being taken by another walk');
		if (dryRun) {
			const s = staleness(opts);
			if (s.stale) done.push({ what: 'walk lock released', target: walkLock, result: 'would run' });
			else left.push({ what: 'walk lock', target: walkLock, why: heldBy(s.holder) });
		} else {
			const r = clearStale(opts);
			if (r.cleared) done.push({ what: 'walk lock released', target: walkLock, result: 'released' });
			else if (fs.existsSync(walkLock)) left.push({ what: 'walk lock', target: walkLock, why: heldBy(r.holder) });
		}
	}
	return { takeover, done, left };
}

// ---- merged-only clean-up and the disk check ----

// The compose project e2e-env.sh names after a task key (project_for there).
export const projectFor = (key) =>
	`df-${String(key)
		.toLowerCase()
		.replace(/[^a-z0-9_-]/g, '-')}`;

const realOr = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};

// The task worktrees of `repo` that sit in the worktree folder `root`: [{ path, branch }]. The main checkout (always the first
// entry git lists), a detached head and a worktree anywhere else are never listed, so nothing outside the factory's own folder is
// ever a candidate.
export function taskWorktrees(repo, root, run = defaultRun) {
	const r = run('git', ['-C', repo, 'worktree', 'list', '--porcelain']);
	if (r.status !== 0) return [];
	const inside = realOr(root) + path.sep;
	const out = [];
	let cur = null;
	let first = true;
	for (const line of `${r.stdout}\n`.split('\n')) {
		if (line.startsWith('worktree ')) cur = { path: line.slice(9), branch: null };
		else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
		else if (line === '' && cur) {
			if (!first && cur.branch && realOr(cur.path).startsWith(inside)) out.push({ path: realOr(cur.path), branch: cur.branch });
			first = false;
			cur = null;
		}
	}
	return out;
}

// The worktrees an agent is bound to now, in this repository's state folder and in the machine folder (where an interactive
// /build or /quick keeps its bindings): those are being worked in, whatever their PR says.
export function liveTaskWorktrees(state, env = process.env) {
	const machine = path.join(env.HOME || os.homedir(), '.dev-factory');
	const roots = new Set();
	for (const dir of new Set([state, machine].filter(Boolean))) for (const w of liveWorktrees({ ...env, DF_STATE_DIR: dir })) roots.add(realOr(w));
	return [...roots];
}

// Why a worktree must stay, or null when its work is merged and nothing would be lost by removing it. Only a merged PR counts:
// a branch that is merely contained in the base is also what a new worktree with no commits looks like.
function keepReason({ repo, wt, run, live }) {
	if (!fs.existsSync(path.join(wt.path, '.dev-factory', 'run.json'))) return 'it has no .dev-factory/run.json, so the factory did not make it';
	if (live.includes(wt.path)) return 'an agent is bound to it';
	if (fs.existsSync(path.join(wt.path, '.dev-factory', 'blocked.json'))) return 'the task is blocked';
	const r = run('gh', ['pr', 'list', '--head', wt.branch, '--state', 'all', '--json', 'number,state,headRefOid', '--limit', '20'], {
		cwd: repo,
	});
	let prs;
	try {
		prs = r.status === 0 ? JSON.parse(r.stdout || '[]') : null;
	} catch {
		prs = null;
	}
	if (!Array.isArray(prs)) return `could not read its PRs (${(r.stderr || '').trim().split('\n')[0] || `gh exit ${r.status}`})`;
	if (prs.some((p) => p.state === 'OPEN')) return 'it has an open PR';
	const merged = prs.filter((p) => p.state === 'MERGED');
	if (!merged.length) return 'it has no merged PR';
	// every commit of the worktree must be in a merged PR: one made after the merge exists nowhere else
	const head = run('git', ['-C', wt.path, 'rev-parse', 'HEAD']).stdout.trim();
	const held = merged.some(
		(p) => p.headRefOid && (p.headRefOid === head || run('git', ['-C', wt.path, 'merge-base', '--is-ancestor', head, p.headRefOid]).status === 0),
	);
	if (!held) return 'it holds commits the merged PR does not hold';
	return null;
}

// The compose project of a worktree: the one its env.json recorded, else the key's. -> { project, recorded }
function projectOf(wt) {
	try {
		const recorded = JSON.parse(fs.readFileSync(path.join(wt.path, '.dev-factory', 'env.json'), 'utf8'))?.project;
		if (typeof recorded === 'string' && /^df-[a-z0-9_-]+$/.test(recorded)) return { project: recorded, recorded: true };
	} catch {
		/* no stack on record: the project is the key's */
	}
	return { project: projectFor(path.basename(wt.path)), recorded: false };
}

// Removes the worktrees whose PR is merged, with their local branch, and then the containers, images, networks and volumes labelled
// with their own df-<key> project. Uncommitted changes are saved to <state>/backups first. Blocked, open, draft and PR-less
// worktrees stay, so do one without a run record and one an agent is bound to, and every worktree stays when GitHub cannot be read.
// Docker is touched only after the worktree is gone, and not when its project name from the key alone is shared with another
// worktree (A.1 and A-1 both map to df-a-1). Never a prune, never an unlabelled image. -> { done: [...], left: [...] }
export function mergedCleanup({
	repo,
	root,
	run = defaultRun,
	state = process.env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'),
	dryRun = false,
	live = liveTaskWorktrees(state),
}) {
	const done = [];
	const left = [];
	const all = taskWorktrees(repo, root, run);
	const keyProjects = all.map((w) => projectFor(path.basename(w.path)));
	for (const wt of all) {
		const why = keepReason({ repo, wt, run, live });
		if (why) {
			left.push({ what: 'worktree', target: wt.path, why });
			continue;
		}
		const { project, recorded } = projectOf(wt);
		if (dryRun) {
			done.push({ what: 'worktree removed', target: wt.path, result: 'would run', project });
			continue;
		}
		let backup;
		try {
			backup = backupDiff(wt.path, wt.branch, state);
		} catch (e) {
			left.push({ what: 'worktree', target: wt.path, why: e.message });
			continue;
		}
		if (backup.skipped.length) {
			left.push({ what: 'worktree', target: wt.path, why: `${backup.skipped.length} untracked file(s) the backup cannot keep` });
			continue;
		}
		const removed = run('git', ['-C', repo, 'worktree', 'remove', '--force', wt.path]).status === 0;
		if (removed) run('git', ['-C', repo, 'branch', '-D', wt.branch]);
		done.push({ what: 'worktree removed', target: wt.path, result: removed ? 'removed' : 'failed', backup: backup.file ?? null });
		if (!removed) continue;
		if (!recorded && keyProjects.filter((p) => p === project).length > 1) {
			left.push({ what: 'docker objects', target: project, why: `the project name is ambiguous: another worktree's key maps to ${project}` });
			continue;
		}
		const label = `label=com.docker.compose.project=${project}`;
		const ids = (args) =>
			run('docker', args)
				.stdout.split('\n')
				.map((s) => s.trim())
				.filter(Boolean);
		const containers = ids(['ps', '-aq', '--filter', label]);
		if (containers.length) run('docker', ['rm', '-f', ...containers], { timeout: 120000 });
		for (const kind of ['image', 'network', 'volume']) {
			const found = ids([kind, 'ls', '-q', '--filter', label]);
			if (found.length) {
				const ok = run('docker', [kind, 'rm', ...found], { timeout: 120000 }).status === 0;
				done.push({ what: `${kind}s removed`, target: project, result: ok ? `${found.length} removed` : 'failed' });
			}
		}
	}
	return { done, left };
}

// Free space, in GB, on the volume that holds `dir` (statfs: blocks available to this user times the block size), or null when it
// cannot be read. A folder that does not exist yet is read on its nearest existing parent.
export function freeGb(dir, statfs = fs.statfsSync) {
	let at = path.resolve(dir);
	while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
	try {
		const s = statfs(at);
		const bytes = Number(s.bavail) * Number(s.bsize);
		return Number.isFinite(bytes) ? Math.round((bytes / 1024 ** 3) * 10) / 10 : null;
	} catch {
		return null;
	}
}

// The check a pass starts with: the merged-only clean-up (when cleanup.mergedWorktrees is on), then the free space against
// cleanup.minFreeGb. -> { path, freeGb, minFreeGb, low, cleaned? }. A space that cannot be read is never low: a broken read must
// not stop the factory.
export function diskCheck({ repo, root, run = defaultRun, state, cfg = load(), statfs = fs.statfsSync, live }) {
	const minFreeGb = get('cleanup.minFreeGb', { config: cfg }) ?? 10;
	const out = { path: root };
	if (get('cleanup.mergedWorktrees', { config: cfg }) !== false) out.cleaned = mergedCleanup({ repo, root, run, state, ...(live ? { live } : {}) });
	out.freeGb = freeGb(root, statfs);
	out.minFreeGb = minFreeGb;
	out.low = out.freeGb != null && out.freeGb < minFreeGb;
	return out;
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	if (argv.some((a) => /^--takeover/.test(a))) {
		console.error('cleanup: takeover is not a flag. The machine owner sets DF_TAKEOVER=1 in <state>/.env.local (or the shell that starts a run)');
		process.exit(1);
	}
	if (argv.includes('--merged') || argv.includes('--disk')) {
		// the repository is the one the command runs in (or --repo), its worktree folder the configured one
		const repo = path.resolve(val('repo') ?? process.cwd());
		let root;
		try {
			root = worktreeRoot(repo);
		} catch (e) {
			console.error(`cleanup: ${e.message}`);
			process.exit(1);
		}
		const r = argv.includes('--disk') ? diskCheck({ repo, root }) : mergedCleanup({ repo, root, dryRun: argv.includes('--dry-run') });
		console.log(JSON.stringify(r, null, 2));
		process.exit(0);
	}
	if (argv.includes('--restore')) {
		console.log(JSON.stringify(restore({ dryRun: argv.includes('--dry-run') }), null, 2));
		process.exit(0);
	}
	let cfg;
	try {
		cfg = load();
	} catch (e) {
		console.error(`cleanup: ${e.message}`);
		process.exit(1);
	}
	const worktree = val('worktree') ? path.resolve(val('worktree')) : undefined;
	const ports = (val('ports') ?? '').split(',').filter(Boolean);
	cleanup({ worktree, takeover: takeoverOn(), ports, dryRun: argv.includes('--dry-run'), cfg })
		.then((r) => console.log(JSON.stringify(r, null, 2)))
		.catch((e) => {
			console.error(`cleanup: ${e.message}`);
			process.exit(1);
		});
}
