import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquire, aliveVia, clearStale, ownerPid, readOwner, release, startOf, walkLockDir } from '../scripts/walk-lock.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/walk-lock.mjs', import.meta.url));
const lockIn = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-walk-')), 'walk.lock');
const alive = (pids) => (pid) => pids.includes(pid);
// a pid that is certainly not running: a child that has already exited
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const holdBy = (dir, pid, key, start) => {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'owner'), `${pid} ${key}${start ? ` ${start}` : ''}\n`);
};
const START = 'Wed Dec  2 10:00:00 2026';

// the CLI, run as its own process; resolves to { code, out }
const cli = (args, env) =>
	new Promise((resolve) => {
		const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
		let out = '';
		p.stdout.on('data', (d) => (out += d));
		p.on('close', (code) => resolve({ code, out }));
	});

test('two keys never hold it at once', async () => {
	const dir = lockIn();
	assert.deepEqual(await acquire({ dir, key: 'APP-1', pid: 100, timeoutMs: 0, alive: alive([100, 200]) }), { ok: true });
	const r = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]) });
	assert.equal(r.ok, false);
	assert.deepEqual(r.holder, { pid: 100, key: 'APP-1' });
	assert.deepEqual(readOwner(dir), { pid: 100, key: 'APP-1' });
});

test('two keys never hold it at once, across processes racing for a free lock', async () => {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-walk-state-'));
	const env = { DF_STATE_DIR: state, DF_OWNER_PID: String(process.pid) };
	const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => cli(['acquire', '--key', `APP-${i}`, '--timeout', '0'], env)));
	assert.equal(runs.filter((r) => r.code === 0).length, 1, JSON.stringify(runs));
	assert.equal(runs.filter((r) => r.code === 75).length, 7, JSON.stringify(runs));
});

test("a dead owner's lock is taken over", async () => {
	const dir = lockIn();
	holdBy(dir, 4321, 'APP-1');
	assert.deepEqual(await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([200]) }), { ok: true });
	assert.deepEqual(readOwner(dir), { pid: 200, key: 'APP-2' });
});

test("a dead owner's lock is taken over by exactly one of several waiters", async () => {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-walk-state-'));
	holdBy(walkLockDir({ ...process.env, DF_STATE_DIR: state }), deadPid(), 'APP-0');
	const env = { DF_STATE_DIR: state, DF_OWNER_PID: String(process.pid) };
	const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => cli(['acquire', '--key', `APP-${i + 1}`, '--timeout', '0'], env)));
	assert.equal(runs.filter((r) => r.code === 0).length, 1, JSON.stringify(runs));
	const winner = JSON.parse(runs.find((r) => r.code === 0).out);
	const { pid, key, start } = readOwner(walkLockDir({ ...process.env, DF_STATE_DIR: state }));
	assert.deepEqual({ pid, key }, { pid: process.pid, key: winner.key });
	assert.ok(start, 'the CLI records the owner start time');
});

test("a live owner's lock is not taken over, however long the wait", async () => {
	const dir = lockIn();
	holdBy(dir, process.pid, 'APP-1');
	let t = 0;
	const r = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 60000, now: () => t, sleep: async (ms) => void (t += ms) });
	assert.equal(r.ok, false);
	assert.deepEqual(readOwner(dir), { pid: process.pid, key: 'APP-1' });
});

test('a live holder is waited on, and the lock is taken once it is released', async () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1');
	let t = 0;
	const sleep = async (ms) => {
		t += ms;
		if (t >= 3000) release({ dir, key: 'APP-1', pid: 100 });
	};
	assert.deepEqual(await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 60000, now: () => t, sleep, alive: alive([100, 200]) }), {
		ok: true,
	});
	assert.ok(t >= 3000 && t < 60000);
	assert.deepEqual(readOwner(dir), { pid: 200, key: 'APP-2' });
});

test('timeout returns ok:false with the holder', async () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1');
	let t = 0;
	let naps = 0;
	const r = await acquire({
		dir,
		key: 'APP-2',
		pid: 200,
		timeoutMs: 5000,
		interval: 1000,
		now: () => t,
		sleep: async (ms) => void ((t += ms), naps++),
		alive: alive([100, 200]),
	});
	assert.deepEqual(r, { ok: false, holder: { pid: 100, key: 'APP-1' } });
	assert.equal(naps, 5);
});

test('the holder taking it again is not blocked by itself', async () => {
	const dir = lockIn();
	await acquire({ dir, key: 'APP-1', pid: 100, timeoutMs: 0, alive: alive([100]) });
	assert.deepEqual(await acquire({ dir, key: 'APP-1', pid: 100, timeoutMs: 0, alive: alive([100]) }), { ok: true });
});

test('release by a non-owner is refused', async () => {
	const dir = lockIn();
	await acquire({ dir, key: 'APP-1', pid: 100, timeoutMs: 0, alive: alive([100]) });
	const other = release({ dir, key: 'APP-2', pid: 100 });
	assert.equal(other.ok, false);
	assert.deepEqual(other.holder, { pid: 100, key: 'APP-1' });
	assert.equal(release({ dir, key: 'APP-1', pid: 999, alive: alive([100, 999]) }).ok, false, 'the same key from another session is not the owner');
	assert.ok(fs.existsSync(dir));
	assert.deepEqual(release({ dir, key: 'APP-1', pid: 100 }), { ok: true, released: true });
	assert.equal(fs.existsSync(dir), false);
	assert.deepEqual(release({ dir, key: 'APP-1', pid: 100 }), { ok: true, released: false }, 'nothing held: nothing to do');
});

test('a lock with no owner file is being taken: waited on while fresh, taken over once it is old', async () => {
	const dir = lockIn();
	fs.mkdirSync(dir);
	let t = Date.now();
	const fresh = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([200]), now: () => t });
	assert.equal(fresh.ok, false);
	const old = new Date(Date.now() - 60000);
	fs.utimesSync(dir, old, old);
	assert.deepEqual(await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([200]) }), { ok: true });
});

test('clearStale removes a dead owner and never a live one', () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1');
	assert.deepEqual(clearStale({ dir, alive: alive([100]) }), { cleared: false, holder: { pid: 100, key: 'APP-1' } });
	assert.ok(fs.existsSync(dir));
	assert.deepEqual(clearStale({ dir, alive: alive([]) }), { cleared: true, holder: { pid: 100, key: 'APP-1' } });
	assert.equal(fs.existsSync(dir), false);
	assert.deepEqual(clearStale({ dir, alive: alive([]) }), { cleared: false, holder: null });
});

test('the CLI takes and gives back the lock in the state folder, and refuses a release by another key', async () => {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-walk-state-'));
	const env = { DF_STATE_DIR: state, DF_OWNER_PID: String(process.pid) };
	const dir = walkLockDir({ ...process.env, DF_STATE_DIR: state });
	assert.equal(dir, path.join(state, 'walk.lock'));
	assert.equal((await cli(['acquire', '--key', 'APP-1'], env)).code, 0);
	assert.deepEqual({ ...readOwner(dir), start: undefined }, { pid: process.pid, key: 'APP-1', start: undefined });
	const held = await cli(['acquire', '--key', 'APP-2', '--timeout', '0'], env);
	assert.equal(held.code, 75);
	assert.match(held.out, /APP-1/);
	assert.equal((await cli(['release', '--key', 'APP-2'], env)).code, 1);
	assert.ok(fs.existsSync(dir));
	assert.equal((await cli(['release', '--key', 'APP-1'], env)).code, 0);
	assert.equal(fs.existsSync(dir), false);
	assert.equal((await cli(['acquire'], env)).code, 1, 'a key is required');
});

// ---- review fixes ----

test('the CLI waits about 90 s by default, so one call stays inside a Bash tool call', () => {
	const src = fs.readFileSync(SCRIPT, 'utf8');
	assert.match(src, /DEFAULT_CLI_TIMEOUT_S = 90\b/);
	assert.doesNotMatch(src, /\? 900 :/);
});

test("the owner's start time is recorded, and a start that no longer matches is a dead owner (the pid was reused)", async () => {
	const dir = lockIn();
	await acquire({ dir, key: 'APP-1', pid: 100, start: START, timeoutMs: 0, alive: alive([100]) });
	assert.deepEqual(readOwner(dir), { pid: 100, key: 'APP-1', start: 'Wed Dec 2 10:00:00 2026' }, 'spacing normalised');
	const same = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]), startOf: () => 'Wed  Dec 2 10:00:00 2026' });
	assert.equal(same.ok, false, 'the same start (spacing aside) is the same process');
	const reused = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]), startOf: () => 'Thu Dec  3 09:00:00 2026' });
	assert.deepEqual(reused, { ok: true });
	const unknown = lockIn();
	holdBy(unknown, 100, 'APP-1', START);
	const r = await acquire({ dir: unknown, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]), startOf: () => null });
	assert.equal(r.ok, false, 'a start that cannot be read is no proof of death');
});

test('a lock older than two hours is stale even when its owner runs', async () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1');
	const young = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]), now: () => Date.now() + 119 * 60000 });
	assert.equal(young.ok, false);
	const old = await acquire({ dir, key: 'APP-2', pid: 200, timeoutMs: 0, alive: alive([100, 200]), now: () => Date.now() + 121 * 60000 });
	assert.deepEqual(old, { ok: true });
	assert.equal(readOwner(dir).key, 'APP-2');
});

test("release takes the matching key when the recorded owner is dead, and never another key's", () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1', START);
	assert.equal(release({ dir, key: 'APP-1', pid: 999, alive: alive([100, 999]) }).ok, false, 'a live owner: only it releases');
	assert.equal(release({ dir, key: 'APP-2', pid: 999, alive: alive([999]) }).ok, false, 'another key never');
	assert.deepEqual(release({ dir, key: 'APP-1', pid: 999, alive: alive([999]) }), { ok: true, released: true });
	assert.equal(fs.existsSync(dir), false);
	holdBy(dir, 100, 'APP-1', START);
	assert.deepEqual(
		release({ dir, key: 'APP-1', pid: 999, alive: alive([100, 999]), startOf: () => 'Fri Jan  1 00:00:00 2027' }),
		{ ok: true, released: true },
		'a reused pid is a dead owner',
	);
});

test("clearStale with a key removes that key's lock whatever its pid, and leaves another key's live lock", () => {
	const dir = lockIn();
	holdBy(dir, 100, 'APP-1');
	assert.equal(clearStale({ dir, alive: alive([100]), key: 'APP-2' }).cleared, false);
	assert.ok(fs.existsSync(dir));
	assert.equal(clearStale({ dir, alive: alive([100]), key: 'APP-1' }).cleared, true);
	assert.equal(fs.existsSync(dir), false);
});

test('aliveVia reads kill -0: success or EPERM is alive, anything else is not', () => {
	const via = (status, stderr = '') => aliveVia(() => ({ status, stdout: '', stderr }));
	assert.equal(via(0)(500), true);
	assert.equal(via(1, 'kill: 500: Operation not permitted')(500), true);
	assert.equal(via(1, 'kill: 500: No such process')(500), false);
	assert.equal(via(0)(1), false, 'pid 1 is never an owner');
});

test('startOf reads ps lstart and normalises its spacing; nothing when ps has none', () => {
	assert.equal(
		startOf(5, () => ({ status: 0, stdout: 'Wed Dec  2 10:00:00 2026\n' })),
		'Wed Dec 2 10:00:00 2026',
	);
	assert.equal(
		startOf(5, () => ({ status: 1, stdout: '' })),
		null,
	);
});

// ownerPid against a scripted process table, never the real one
const table = (rows) => () => ({ status: 0, stdout: rows.map(([pid, ppid, cmd]) => `${pid} ${ppid} ${cmd}`).join('\n') });

test('ownerPid prefers DF_OWNER_PID', () => {
	assert.equal(ownerPid({ DF_OWNER_PID: '4242' }, table([]), 30), 4242);
});

test('ownerPid finds the nearest claude above by the first word of its command', () => {
	const rows = [
		[10, 1, '/bin/zsh -l'],
		[20, 10, 'claude --resume abc'],
		[25, 20, '/bin/zsh -c node walk-lock.mjs acquire'],
		[30, 25, 'node walk-lock.mjs acquire --key APP-1'],
	];
	assert.equal(ownerPid({}, table(rows), 25), 20);
	const path_ = [
		[20, 1, '/usr/local/bin/claude -p /dev-factory:tick'],
		[25, 20, 'bash -c x'],
	];
	assert.equal(ownerPid({}, table(path_), 25), 20, 'a path ending /claude');
});

test('ownerPid does not take a command that only mentions claude, and falls back to the parent', () => {
	const rows = [
		[20, 1, 'node /opt/tools/claude-helper.js'],
		[22, 20, 'vim notes-about-claude'],
		[25, 22, 'bash -c x'],
	];
	assert.equal(ownerPid({}, table(rows), 25), 25);
	assert.equal(
		ownerPid({}, () => ({ status: 1, stdout: '' }), 25),
		25,
		'no table: the parent',
	);
});
