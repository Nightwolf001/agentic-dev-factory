// The walk lock: one QA walk at a time drives the shared browser. Builders that run at once in one session share its one
// Playwright server, one browser and one current tab, so a walk's navigation or browser_close lands on another walk's page.
// A walk takes this lock before its first browser_* call and gives it back after browser_close. At caps.maxConcurrent 1 there
// is no second walk, and skills/qa takes no lock at all.
//
//   walk-lock.mjs acquire --key KEY [--timeout SECONDS]   exit 0 held, 75 another walk still holds it after the timeout (default
//                                                         90 s, so one call fits in a Bash tool call; skills/qa calls it again)
//   walk-lock.mjs release --key KEY                       exit 0 given back (or nothing was held), 1 held by another walk
//
// The lock is the directory walk.lock in the machine folder (scripts/state-env.mjs machineDir), made with mkdir, which only
// one process can win. Its `owner` file holds `pid key start`: the key is the ticket, the pid the process whose life the lock is
// tied to (DF_OWNER_PID, which the scheduler sets to the pass, else the Claude session above this process), the start that
// process's start time (`ps -o lstart=`), so a pid the system gave to another process is not taken for the owner. A lock is
// taken over when its owner is not running, when that pid now has another start time, or when it is older than two hours (no
// walk takes that long, so a lock that old was left behind). One held by its running owner is waited on until the timeout.
// Taking over is one process at a time, under a second directory (walk.lock.reclaim), and the stale lock is renamed aside
// before it is removed, so two waiters that both saw a dead owner never both take it, and neither removes the lock the other
// just made. Prints one JSON line. scripts/cleanup.mjs clears an abandoned lock, and one held by the key of the run it cleans.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';
import { machineDir } from './state-env.mjs';

export const walkLockDir = (env = process.env) => path.join(machineDir(env), 'walk.lock');
export const DEFAULT_CLI_TIMEOUT_S = 90;
export const MAX_AGE_MS = 2 * 60 * 60 * 1000;

const runCmd = (cmd, args) => {
	const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
	return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

// running, or running as someone this process may not signal
export function isAlive(pid) {
	if (!(Number.isInteger(pid) && pid > 1)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}

// The same reading as isAlive through `kill -0` run by `run` (a { status, stderr } result), for callers that run every command
// through a runner they are handed (scripts/cleanup.mjs): success, or EPERM (running as someone else), is alive.
export const aliveVia = (run) => (pid) => {
	if (!(Number.isInteger(pid) && pid > 1)) return false;
	const r = run('kill', ['-0', String(pid)]);
	return r.status === 0 || /not permitted/i.test(String(r.stderr ?? ''));
};

const squash = (s) =>
	String(s ?? '')
		.trim()
		.replace(/\s+/g, ' ');

// When the process started, as `ps -o lstart=` prints it (spacing normalised), or null when ps has nothing for it.
export function startOf(pid, run = runCmd) {
	const r = run('ps', ['-o', 'lstart=', '-p', String(pid)]);
	return (r.status === 0 && squash(r.stdout)) || null;
}

const ownerText = (dir) => {
	try {
		return fs.readFileSync(path.join(dir, 'owner'), 'utf8');
	} catch {
		return null;
	}
};
const parseOwner = (text) => {
	const m = /^\s*(\d+)\s+(\S+)(?:[ \t]+([^\n]*\S))?/.exec(text ?? '');
	if (!m) return null;
	return m[3] ? { pid: Number(m[1]), key: m[2], start: m[3] } : { pid: Number(m[1]), key: m[2] };
};
export const readOwner = (dir) => parseOwner(ownerText(dir));

const ageMs = (p, now) => {
	try {
		return now() - fs.statSync(p).mtimeMs;
	} catch {
		return 0;
	}
};

// The owner is running: its pid is alive and, when a start time was recorded and ps can still tell, it is the same process.
const ownerAlive = (owner, { alive, startOf: start }) => {
	if (!alive(owner.pid)) return false;
	if (!owner.start) return true;
	const seen = start(owner.pid);
	return !seen || squash(seen) === squash(owner.start);
};

// A lock nobody holds: its owner is not running, it is older than maxAgeMs, it is held by `forKey` (the run being cleaned up),
// or it has had no owner for longer than the winner of the mkdir needs to write one.
const abandoned = (dir, text, opts) => {
	const owner = parseOwner(text);
	if (!owner) return ageMs(dir, opts.now) > opts.graceMs;
	if (opts.forKey && owner.key === opts.forKey) return true;
	if (ageMs(path.join(dir, 'owner'), opts.now) > opts.maxAgeMs) return true;
	return !ownerAlive(owner, opts);
};
const options = ({ alive = isAlive, startOf: start = startOf, now = Date.now, graceMs = 10000, maxAgeMs = MAX_AGE_MS, forKey } = {}) => ({
	alive,
	startOf: start,
	now,
	graceMs,
	maxAgeMs,
	forKey,
});

// Removes the lock when it is still exactly what was seen and still abandoned. One reclaimer at a time; a reclaimer that died
// leaves its mutex, which is cleared once it is a minute old.
function takeOver(dir, seen, opts) {
	const mutex = `${dir}.reclaim`;
	try {
		fs.mkdirSync(mutex);
	} catch {
		if (ageMs(mutex, opts.now) > 60000) fs.rmSync(mutex, { recursive: true, force: true });
		return false;
	}
	try {
		const now = ownerText(dir);
		if (now !== seen || !fs.existsSync(dir) || !abandoned(dir, now, opts)) return false;
		const aside = `${dir}.stale-${process.pid}-${Date.now()}`;
		try {
			fs.renameSync(dir, aside);
		} catch {
			return false;
		}
		// a release and a fresh mkdir slipped in between the read and the rename: that lock is someone's, put it back
		if (ownerText(aside) !== seen) {
			try {
				fs.renameSync(aside, dir);
			} catch {
				/* the place is taken again: the newer lock stands, this one was the old owner's */
			}
			return false;
		}
		fs.rmSync(aside, { recursive: true, force: true });
		return true;
	} finally {
		fs.rmSync(mutex, { recursive: true, force: true });
	}
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `start` is the owner's start time (startOf(pid)); without one only the pid says whether the owner runs.
// -> { ok: true } | { ok: false, holder: { pid, key, start? } | null }
export async function acquire({
	dir = walkLockDir(),
	key,
	pid,
	start = null,
	timeoutMs = DEFAULT_CLI_TIMEOUT_S * 1000,
	now = Date.now,
	sleep = realSleep,
	interval = 1000,
	alive = isAlive,
	startOf: startFn = startOf,
	graceMs = 10000,
	maxAgeMs = MAX_AGE_MS,
} = {}) {
	if (!key || /\s/.test(key)) throw new Error('a key without spaces is required');
	if (!(Number.isInteger(pid) && pid > 0)) throw new Error('an owner pid is required');
	const opts = options({ alive, startOf: startFn, now, graceMs, maxAgeMs });
	fs.mkdirSync(path.dirname(dir), { recursive: true });
	const begun = now();
	for (;;) {
		try {
			fs.mkdirSync(dir);
			// written aside and renamed in, so a reader sees the whole line or no owner at all
			const tmp = path.join(dir, `owner.${process.pid}`);
			fs.writeFileSync(tmp, `${pid} ${key}${start ? ` ${squash(start)}` : ''}\n`);
			fs.renameSync(tmp, path.join(dir, 'owner'));
			return { ok: true };
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
		}
		const seen = ownerText(dir);
		const holder = parseOwner(seen);
		if (holder && holder.key === key && holder.pid === pid) {
			// the same walk taking it again: its age starts over
			try {
				const t = new Date();
				fs.utimesSync(path.join(dir, 'owner'), t, t);
			} catch {
				/* released in between: it stays released, the walk takes it again on its next call */
			}
			return { ok: true };
		}
		if (abandoned(dir, seen, opts) && takeOver(dir, seen, opts)) continue;
		if (now() - begun >= timeoutMs) return { ok: false, holder };
		await sleep(interval);
	}
}

// The owner (the same key and pid) gives the lock back; so does a call with the same key once the recorded owner is dead (the
// session that took it ended before its walk released it). -> { ok: true, released } | { ok: false, holder }
export function release({ dir = walkLockDir(), key, pid, alive = isAlive, startOf: startFn = startOf } = {}) {
	if (!fs.existsSync(dir)) return { ok: true, released: false };
	const holder = readOwner(dir);
	if (!holder || holder.key !== key) return { ok: false, holder };
	if (holder.pid !== pid && ownerAlive(holder, { alive, startOf: startFn })) return { ok: false, holder };
	const aside = `${dir}.released-${process.pid}-${Date.now()}`;
	fs.renameSync(dir, aside);
	fs.rmSync(aside, { recursive: true, force: true });
	return { ok: true, released: true };
}

// For scripts/cleanup.mjs: removes the lock when it is abandoned (as a takeover would), or, given `key`, when that key holds it
// whatever its pid: the run being cleaned up is over, so no walk of its is still going. -> { cleared, holder }
export function clearStale({
	dir = walkLockDir(),
	key,
	alive = isAlive,
	startOf: startFn = startOf,
	now = Date.now,
	graceMs = 10000,
	maxAgeMs = MAX_AGE_MS,
} = {}) {
	if (!fs.existsSync(dir)) return { cleared: false, holder: null };
	const seen = ownerText(dir);
	const holder = parseOwner(seen);
	const opts = options({ alive, startOf: startFn, now, graceMs, maxAgeMs, forKey: key });
	return { cleared: abandoned(dir, seen, opts) && takeOver(dir, seen, opts), holder };
}

// What clearStale would do, without doing it (cleanup --dry-run). -> { stale, holder }
export function staleness({
	dir = walkLockDir(),
	key,
	alive = isAlive,
	startOf: startFn = startOf,
	now = Date.now,
	graceMs = 10000,
	maxAgeMs = MAX_AGE_MS,
} = {}) {
	if (!fs.existsSync(dir)) return { stale: false, holder: null };
	const seen = ownerText(dir);
	return { stale: abandoned(dir, seen, options({ alive, startOf: startFn, now, graceMs, maxAgeMs, forKey: key })), holder: parseOwner(seen) };
}

// The process the lock lives as long as: the pass (DF_OWNER_PID), else the nearest Claude process above `ppid` (this one's
// parent), else that parent. `run` lists the process table (tests hand it a scripted one).
export function ownerPid(env = process.env, run = runCmd, ppid = process.ppid) {
	const set = Number(env.DF_OWNER_PID);
	if (Number.isInteger(set) && set > 1) return set;
	const rows = String(run('ps', ['-axo', 'pid=,ppid=,command=']).stdout ?? '')
		.split('\n')
		.map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
		.filter(Boolean)
		.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), program: m[3].trim().split(/\s+/)[0] }));
	const byPid = new Map(rows.map((r) => [r.pid, r]));
	const seen = new Set();
	// the program is the first word of the command line: `claude`, or a path ending /claude. A command that only names claude in a
	// later word, or a program called claude-something, is not the session.
	for (let p = ppid; p > 1 && !seen.has(p); p = byPid.get(p)?.ppid ?? 0) {
		seen.add(p);
		if (/(^|\/)claude$/i.test(byPid.get(p)?.program ?? '')) return p;
	}
	return ppid;
}

if (isMain(import.meta.url)) {
	const [verb, ...argv] = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	const key = val('key');
	const out = (o) => console.log(JSON.stringify(o));
	if (!['acquire', 'release'].includes(verb) || !key || key.startsWith('--')) {
		console.error('usage: walk-lock.mjs acquire|release --key KEY [--timeout SECONDS]');
		process.exit(1);
	}
	const pid = ownerPid();
	try {
		if (verb === 'release') {
			const r = release({ key, pid });
			out({ ...r, key, pid });
			process.exit(r.ok ? 0 : 1);
		}
		const seconds = val('timeout') === undefined ? DEFAULT_CLI_TIMEOUT_S : Number(val('timeout'));
		if (!(seconds >= 0)) throw new Error('--timeout takes a number of seconds');
		const r = await acquire({ key, pid, start: startOf(pid), timeoutMs: seconds * 1000 });
		out({ ...r, key, pid, lock: walkLockDir() });
		process.exit(r.ok ? 0 : 75);
	} catch (e) {
		console.error(`walk-lock: ${e.message}`);
		process.exit(1);
	}
}
