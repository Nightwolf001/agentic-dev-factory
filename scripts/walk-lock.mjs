// The walk lock: one QA walk at a time drives the shared browser. Builders that run at once in one session share its one
// Playwright server, one browser and one current tab, so a walk's navigation or browser_close lands on another walk's page.
// A walk takes this lock before its first browser_* call and gives it back after browser_close.
//
//   walk-lock.mjs acquire --key KEY [--timeout SECONDS]   exit 0 held, 75 another walk held it past the timeout (default 900 s)
//   walk-lock.mjs release --key KEY                       exit 0 given back (or nothing was held), 1 held by another walk
//
// The lock is the directory walk.lock in the machine folder (scripts/state-env.mjs machineDir), made with mkdir, which only
// one process can win. Its `owner` file holds `pid key`: the key is the ticket, the pid the process whose life the lock is tied
// to (DF_OWNER_PID, which the scheduler sets to the pass, else the Claude session above this process). A lock whose pid is
// no longer running is taken over; one held by a running pid never is, it is waited on until the timeout. Taking over is one
// process at a time, under a second directory (walk.lock.reclaim), and the stale lock is renamed aside before it is removed,
// so two waiters that both saw the dead owner never both take it, and neither removes the lock the other just made.
// Prints one JSON line. scripts/cleanup.mjs clears a lock whose owner is dead.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';
import { machineDir } from './state-env.mjs';

export const walkLockDir = (env = process.env) => path.join(machineDir(env), 'walk.lock');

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

const ownerText = (dir) => {
	try {
		return fs.readFileSync(path.join(dir, 'owner'), 'utf8');
	} catch {
		return null;
	}
};
const parseOwner = (text) => {
	const m = /^\s*(\d+)\s+(\S+)/.exec(text ?? '');
	return m ? { pid: Number(m[1]), key: m[2] } : null;
};
export const readOwner = (dir) => parseOwner(ownerText(dir));

const ageMs = (p, now) => {
	try {
		return now() - fs.statSync(p).mtimeMs;
	} catch {
		return 0;
	}
};

// A lock nobody holds: its owner is not running, or it has had no owner for longer than the winner of the mkdir needs to write one.
const abandoned = (dir, text, { alive, now, graceMs }) => {
	const owner = parseOwner(text);
	return owner ? !alive(owner.pid) : ageMs(dir, now) > graceMs;
};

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

// -> { ok: true } | { ok: false, holder: { pid, key } | null }
export async function acquire({
	dir = walkLockDir(),
	key,
	pid,
	timeoutMs = 900000,
	now = Date.now,
	sleep = realSleep,
	interval = 1000,
	alive = isAlive,
	graceMs = 10000,
} = {}) {
	if (!key || /\s/.test(key)) throw new Error('a key without spaces is required');
	if (!(Number.isInteger(pid) && pid > 0)) throw new Error('an owner pid is required');
	const opts = { alive, now, graceMs };
	fs.mkdirSync(path.dirname(dir), { recursive: true });
	const start = now();
	for (;;) {
		try {
			fs.mkdirSync(dir);
			// written aside and renamed in, so a reader sees the whole line or no owner at all
			const tmp = path.join(dir, `owner.${process.pid}`);
			fs.writeFileSync(tmp, `${pid} ${key}\n`);
			fs.renameSync(tmp, path.join(dir, 'owner'));
			return { ok: true };
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
		}
		const seen = ownerText(dir);
		const holder = parseOwner(seen);
		if (holder && holder.key === key && holder.pid === pid) return { ok: true };
		if (abandoned(dir, seen, opts) && takeOver(dir, seen, opts)) continue;
		if (now() - start >= timeoutMs) return { ok: false, holder };
		await sleep(interval);
	}
}

// Only the owner (the same key and pid) gives the lock back. -> { ok: true, released } | { ok: false, holder }
export function release({ dir = walkLockDir(), key, pid } = {}) {
	if (!fs.existsSync(dir)) return { ok: true, released: false };
	const holder = readOwner(dir);
	if (!holder || holder.key !== key || holder.pid !== pid) return { ok: false, holder };
	const aside = `${dir}.released-${process.pid}-${Date.now()}`;
	fs.renameSync(dir, aside);
	fs.rmSync(aside, { recursive: true, force: true });
	return { ok: true, released: true };
}

// For scripts/cleanup.mjs: removes the lock when its owner is not running. -> { cleared, holder }
export function clearStale({ dir = walkLockDir(), alive = isAlive, now = Date.now, graceMs = 10000 } = {}) {
	if (!fs.existsSync(dir)) return { cleared: false, holder: null };
	const seen = ownerText(dir);
	const holder = parseOwner(seen);
	const opts = { alive, now, graceMs };
	return { cleared: abandoned(dir, seen, opts) && takeOver(dir, seen, opts), holder };
}

// The process the lock lives as long as: the pass (DF_OWNER_PID), else the nearest Claude process above this one, else the parent.
export function ownerPid(env = process.env, run = spawnSync) {
	const set = Number(env.DF_OWNER_PID);
	if (Number.isInteger(set) && set > 1) return set;
	const rows = String(run('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).stdout ?? '')
		.split('\n')
		.map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
		.filter(Boolean)
		.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3].trim() }));
	const byPid = new Map(rows.map((r) => [r.pid, r]));
	const seen = new Set();
	for (let p = process.ppid; p > 1 && !seen.has(p); p = byPid.get(p)?.ppid ?? 0) {
		seen.add(p);
		if (/(^|\/)claude$/i.test(byPid.get(p)?.comm ?? '')) return p;
	}
	return process.ppid;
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
		const seconds = val('timeout') === undefined ? 900 : Number(val('timeout'));
		if (!(seconds >= 0)) throw new Error('--timeout takes a number of seconds');
		const r = await acquire({ key, pid, timeoutMs: seconds * 1000 });
		out({ ...r, key, pid, lock: walkLockDir() });
		process.exit(r.ok ? 0 : 75);
	} catch (e) {
		console.error(`walk-lock: ${e.message}`);
		process.exit(1);
	}
}
