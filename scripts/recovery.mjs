// The recovery ladder for a stuck board of the bench (environment.type hil). When a hardware walk meets the bench, not the firmware
// (esptool cannot connect, the chip stopped answering, the port went away), flasher.mjs climbs this ladder once before it answers
// infra_error, so a board that only needed a reset does not cost a person's visit:
//
//   1. soft_reset      esptool --before default_reset --after hard_reset chip_id: the RTS/DTR toggle of the USB-serial bridge
//   2. power_cycle     uhubctl -l <hub> -p <port> -a cycle: the board's own hub port off and on (needs hub and hubPort)
//   3. force_download  the owner's relay command with action download (GPIO0 low through an EN pulse), a chip_id with
//                      --before no_reset, then the relay with action run (needs relay)
//   4. erase_golden    erase_flash, then write_flash of the golden image, a plain development build (needs golden)
//
// After each rung the board is probed (chip_id with a reset: does the chip answer on its USB serial?), and the ladder stops at the
// first rung after which it does. A rung the board's registry entry gives nothing for is logged as skipped. When the last rung has
// failed, the board is marked offline in the registry (boards.mjs never hands it out again until a person runs `dev-factory boards
// online`), the worktree's lock is released and a person is alerted: a macOS notification when alerts.notify is on, and always the
// offline record that `dev-factory boards list`, /dev-factory:board and the doctor show.
//
// Every rung and the end of the ladder are appended to boards/<id>.recovery.jsonl in the machine folder, beside the board's lock:
// {at, board, worktree, key, rung, started, ended, result, probe, port, tail}.
//
//   recovery.mjs run --worktree W     climb the ladder for the board W holds (a person's hand run; a run's ladder is flasher.mjs's)
//   recovery.mjs log --id ID [--lines N]   the last N entries of a board's recovery log (read-only)
//
// Only the board a worktree holds is ever touched: its hub port, relay and golden image come from the registry (which a run cannot
// write), never from the agent or a project file, and uhubctl and the relay command are refused to every factory role by the guard,
// because power-cycling a hub port that is not the board's would cut another run's board, or a disk. The executor is injected, so
// the tests never run esptool, uhubctl or a relay.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	goldenProblems,
	heldBoard,
	locksDir,
	macState,
	portResolver,
	readRegistry,
	registryFile,
	relayWords,
	release,
	repoint,
	setOffline,
	usbOf,
} from './boards.mjs';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { macNotify } from './preflight-alert.mjs';

export const RUNGS = ['soft_reset', 'power_cycle', 'force_download', 'erase_golden'];
// The bench problems a reset or a power cycle can cure. A busy port is another process's (power-cycling would not free it and could
// hurt it), missing host tools are the host's, and a lost lock means there is no board to recover.
export const RECOVERABLE = new Set([
	'esptool could not connect',
	'no serial data',
	'chip stopped responding',
	'wrong boot mode',
	'esptool lost the link',
	'port could not be opened',
	'port missing',
	'port went away',
	'board missing',
]);
// A port that would not open because another process has it (EBUSY, an exclusive lock) is matched as "port could not be opened" too.
const BUSY = /\[Errno 16\]|Resource busy|Could not exclusively lock/i;
// Whether a bench problem ({ signature, line } of flash-verdict.mjs benchProblem) is one the ladder is climbed for.
export const recoverable = (bench) => !!bench && RECOVERABLE.has(bench.signature) && !BUSY.test(bench.line ?? '');
const ESPTOOL_SECONDS = 60;
const WRITE_SECONDS = 300;
const SETTLE_MS = 3000;

export class RecoveryError extends Error {}

const defaultExec = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, ...opts });
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const tail = (s, n = 400) => {
	const t = String(s ?? '').trim();
	return t.length > n ? `...${t.slice(-n)}` : t;
};
export const logFile = (id, dir = locksDir()) => path.join(dir, `${id}.recovery.jsonl`);

// One command through the executor -> { ok, output }. A program that is not installed, or that ran out of time, is a failure.
function step(exec, cmd, args, seconds) {
	const r = exec(cmd, args, { timeout: seconds * 1000 }) ?? {};
	let output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
	if (r.error?.code === 'ENOENT') output += `\n${cmd} is not installed`;
	else if (r.error?.code === 'ETIMEDOUT') output += `\n${cmd} stopped after ${seconds} s`;
	return { ok: r.status === 0 && !r.error, output: `$ ${[cmd, ...args].join(' ')}\n${output}` };
}

// The board driver: each operation -> { result: ok|failed|skipped|refused, output, port? }. exec(cmd, args, {timeout}) is spawnSync's
// shape; python the host Python with esptool (environment.hil.python); resolve(usbOf(board)) -> port, read afresh each time (a power
// cycle can give the board a new port name). A board registered by its USB location is known by its MAC address: a chip_id that reads
// another one has failed, and the erase is preceded by one, so a board swapped into the socket is never erased.
export function driver({ exec = defaultExec, python = 'python3', resolve = (s) => portResolver()(s), sleep = sleepSync } = {}) {
	const esptool = (board, port, before, after, ...cmd) => {
		const asksId = cmd[0] === 'chip_id';
		const r = step(
			exec,
			python,
			['-m', 'esptool', '--chip', board.chip, '--port', port, '--before', before, '--after', after, ...cmd],
			asksId ? ESPTOOL_SECONDS : WRITE_SECONDS,
		);
		if (!(r.ok && asksId && board.mac)) return r;
		const id = macState(board, r.output);
		if (id.state === 'ok') return r;
		const why =
			id.state === 'wrong'
				? `another chip answered: its MAC address is ${id.mac}, not ${board.mac}`
				: 'esptool printed no MAC address to know the board by';
		return { ok: false, output: `${r.output}\n${why}` };
	};
	const relay = (board, action) => {
		const words = relayWords(board.relay, { board: board.id, action });
		if (!words) return { ok: false, output: `the relay command of ${board.id} is not a plain command template` };
		return step(exec, words[0], words.slice(1), 30);
	};
	const portOf = (board) => resolve(usbOf(board)) ?? null;
	const notOnUsb = (board) => ({
		result: 'failed',
		output: board.usbSerial ? `no USB device with serial ${board.usbSerial}` : `no serial port at USB location ${board.usbLocation}`,
	});
	const run = (steps) => {
		const outs = [];
		for (const s of steps) {
			const r = s();
			outs.push(r.output);
			if (!r.ok) return { result: 'failed', output: outs.join('\n') };
		}
		return { result: 'ok', output: outs.join('\n') };
	};
	return {
		softReset(board) {
			const port = portOf(board);
			if (!port) return notOnUsb(board);
			return run([() => esptool(board, port, 'default_reset', 'hard_reset', 'chip_id')]);
		},
		powerCycle(board) {
			if (!board.hub || !board.hubPort) return { result: 'skipped', output: 'no hub and hubPort registered for the board' };
			const r = run([() => step(exec, 'uhubctl', ['-l', board.hub, '-p', String(board.hubPort), '-a', 'cycle', '-d', '2'], 30)]);
			// the board enumerates again on USB before it can be probed
			sleep(SETTLE_MS);
			return r;
		},
		forceDownload(board) {
			if (!board.relay) return { result: 'skipped', output: 'no relay command registered for the board' };
			const steps = [() => relay(board, 'download')];
			steps.push(() => {
				const port = portOf(board);
				return port ? esptool(board, port, 'no_reset', 'no_reset', 'chip_id') : { ok: false, output: notOnUsb(board).output };
			});
			steps.push(() => relay(board, 'run'));
			return run(steps);
		},
		eraseAndGolden(board) {
			if (!board.golden) return { result: 'skipped', output: 'no golden image registered for the board' };
			const problems = goldenProblems(board.golden);
			if (problems.length) return { result: 'refused', output: problems.join('\n') };
			const port = portOf(board);
			if (!port && !board.relay) return notOnUsb(board);
			// with a relay the chip is held in its ROM bootloader first, so a firmware that took the USB pins over cannot stop the erase
			const before = board.relay ? 'no_reset' : 'default_reset';
			const steps = [];
			if (board.relay) steps.push(() => relay(board, 'download'));
			const at = () => portOf(board);
			if (board.mac)
				steps.push(() => (at() ? esptool(board, at(), before, 'no_reset', 'chip_id') : { ok: false, output: notOnUsb(board).output }));
			steps.push(() => (at() ? esptool(board, at(), before, 'no_reset', 'erase_flash') : { ok: false, output: notOnUsb(board).output }));
			steps.push(() =>
				at()
					? esptool(board, at(), before, 'hard_reset', 'write_flash', board.golden.offset, board.golden.image)
					: { ok: false, output: notOnUsb(board).output },
			);
			if (board.relay) steps.push(() => relay(board, 'run'));
			return run(steps);
		},
		probe(board) {
			const port = portOf(board);
			if (!port) return { ...notOnUsb(board), port: null };
			const r = esptool(board, port, 'default_reset', 'hard_reset', 'chip_id');
			return { result: r.ok ? 'ok' : 'failed', output: r.output, port };
		},
	};
}
const OPS = { soft_reset: 'softReset', power_cycle: 'powerCycle', force_download: 'forceDownload', erase_golden: 'eraseAndGolden' };

function append(file, entry) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

// Climbs the ladder for one registry entry -> { recovered, by, port, rungs: [{rung, result, probe}], lastError }. log(entry) is called
// for every rung.
export function climb(board, { drv, log = () => {}, now = () => new Date() }) {
	const rungs = [];
	let lastError = null;
	for (const rung of RUNGS) {
		const started = now().toISOString();
		const r = drv[OPS[rung]](board);
		if (r.result === 'skipped') {
			const entry = { rung, started, ended: now().toISOString(), result: 'skipped', probe: null, tail: tail(r.output) };
			log(entry);
			rungs.push({ rung, result: 'skipped', probe: null });
			continue;
		}
		const p = drv.probe(board);
		const entry = {
			rung,
			started,
			ended: now().toISOString(),
			result: r.result,
			probe: p.result,
			port: p.port ?? null,
			tail: tail(`${r.output}\n${p.output}`),
		};
		log(entry);
		rungs.push({ rung, result: r.result, probe: p.result });
		if (p.result === 'ok') return { recovered: true, by: rung, port: p.port ?? null, rungs, lastError: null };
		lastError = `${rung}: ${r.result === 'ok' ? `the board did not answer afterwards (${tail(p.output, 200)})` : tail(r.output, 200)}`;
	}
	return { recovered: false, by: null, port: null, rungs, lastError };
}

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};

// The ladder for the board `worktree` holds, as the flasher's walk (or a person) runs it. The board must be held by that worktree in
// the lock folder and the worktree's run, when there is one, must be the flasher's. -> { attempted, recovered, by, port, rungs, log,
// offline, alerted, why }
export function recoverBoard({
	worktree,
	problem = null,
	exec = defaultExec,
	python = 'python3',
	resolve,
	sleep,
	file = registryFile(),
	dir = locksDir(),
	notify = macNotify,
	notifyEnabled = false,
	now = () => new Date(),
	...lockOpts
} = {}) {
	if (!worktree || !path.isAbsolute(worktree)) throw new RecoveryError('needs --worktree, an absolute path to a worktree');
	const run = readJson(path.join(worktree, '.dev-factory', 'run.json'));
	if (run?.role && run.role !== 'flasher')
		throw new RecoveryError(`the run in ${worktree} is for the ${run.role} role: only the flasher holding the board recovers it`);
	const held = heldBoard({ worktree, dir, ...lockOpts });
	if (!held) return { attempted: false, recovered: false, why: 'this worktree holds no board' };
	const entry = readRegistry(file).boards.find((b) => b.id === held.id);
	if (!entry) return { attempted: false, recovered: false, why: `${held.id} is not in the registry` };
	if (entry.offline) return { attempted: false, recovered: false, why: `${held.id} is offline` };
	const board = { ...entry, port: held.port };
	const log = logFile(board.id, dir);
	const base = { board: board.id, worktree, key: run?.key ?? held.key ?? null };
	append(log, { at: now().toISOString(), ...base, event: 'start', problem });
	const drv = driver({ exec, python, ...(resolve ? { resolve } : {}), ...(sleep ? { sleep } : {}) });
	const r = climb(board, { drv, now, log: (e) => append(log, { at: now().toISOString(), ...base, ...e }) });
	if (r.recovered) {
		if (r.port && r.port !== held.port) repoint({ worktree, port: r.port, dir });
		append(log, { at: now().toISOString(), ...base, event: 'recovered', by: r.by, port: r.port });
		return { attempted: true, ...r, log };
	}
	// the last rung failed: the board waits for a person, and the run gives it back
	const reason = `recovery failed after ${r.rungs.map((x) => `${x.rung} ${x.result}`).join(', ')}; last error: ${r.lastError ?? problem ?? 'none'}`;
	setOffline(board.id, { reason, log, file, now });
	release({ worktree, dir });
	const text = `Board ${board.id} is offline: ${r.lastError ?? problem ?? 'it did not answer'}. Log: ${log}`;
	let alerted = false;
	if (notifyEnabled)
		try {
			notify(text, `board ${board.id} taken offline`);
			alerted = true;
		} catch {
			/* no notification centre here: the offline record still stands */
		}
	append(log, { at: now().toISOString(), ...base, event: 'offline', reason, alerted });
	return { attempted: true, ...r, log, offline: true, alerted, alert: text };
}

// Whether alerts.notify asks for a notification here (macOS only).
export function notifyOn(cfg, platform = process.platform) {
	try {
		return platform === 'darwin' && get('alerts.notify', { config: cfg }) === true;
	} catch {
		return false;
	}
}

export function readLog(id, { dir = locksDir(), lines = 20 } = {}) {
	let text = '';
	try {
		text = fs.readFileSync(logFile(id, dir), 'utf8');
	} catch {
		return [];
	}
	return text
		.split('\n')
		.filter(Boolean)
		.slice(-lines)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return { unreadable: l.slice(0, 200) };
			}
		});
}

if (isMain(import.meta.url)) {
	const [verb, ...argv] = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	try {
		if (verb === 'run') {
			if (!val('worktree')) throw new RecoveryError('run needs --worktree');
			const worktree = path.resolve(val('worktree'));
			const cfg = load(undefined, { from: worktree });
			const setting = get('environment.hil.python', { config: cfg }) || 'python3';
			const python = setting.startsWith('~/') ? path.join(os.homedir(), setting.slice(2)) : setting;
			console.log(JSON.stringify(recoverBoard({ worktree, python, notifyEnabled: notifyOn(cfg) })));
		} else if (verb === 'log') {
			if (!val('id') || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(val('id'))) throw new RecoveryError('log needs --id, a board id');
			for (const e of readLog(val('id'), { lines: Number(val('lines')) || 20 })) console.log(JSON.stringify(e));
		} else {
			console.error('usage: recovery.mjs run --worktree W | log --id ID [--lines N]');
			process.exit(3);
		}
	} catch (e) {
		if (!(e instanceof RecoveryError)) throw e;
		console.error(`recovery: ${e.message}`);
		process.exit(1);
	}
}
