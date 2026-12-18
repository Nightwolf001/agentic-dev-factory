import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UsageShapeError, effectivePct, estimatePerTask, factoryCaps, gateDecision, parseGetUsage, snapshotState } from '../scripts/usage-lib.mjs';
import { writeStub } from './stub.mjs';

const NOW = new Date('2026-12-02T08:00:00Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();
const inFuture = (h) => new Date(NOW.getTime() + h * 3600000).toISOString();

const response = () => ({
	subscription_type: 'max',
	rate_limits_available: true,
	rate_limits: {
		five_hour: { utilization: 11, resets_at: '2026-12-02T08:40:00Z' },
		seven_day: { utilization: 45, resets_at: '2026-12-07T04:00:00Z' },
	},
	limits: [{ kind: 'session', is_active: true }],
});

test('parseGetUsage maps five_hour and seven_day', () => {
	const snap = parseGetUsage(response(), NOW);
	assert.equal(snap.fiveHour.pct, 11);
	assert.equal(snap.week.pct, 45);
	assert.equal(snap.week.resetsAt, '2026-12-07T04:00:00.000Z');
	assert.equal(snap.activeLimit, 'session');
	assert.equal(snap.subscription, 'max');
	assert.equal(snap.source, 'get_usage');
	assert.equal(snap.fetchedAt, NOW.toISOString());
	assert.equal(snap.throttle, null);
	assert.equal(snap.error, null);
	assert.equal(snap.errorAt, null);
	assert.deepEqual(snap.scoped, []);
});

test('parseGetUsage maps weekly_scoped limits into scoped', () => {
	const r = response();
	r.limits.push({ kind: 'weekly_scoped', label: 'Opus', percent: 30, resets_at: '2026-12-07T04:00:00Z', is_active: false });
	r.limits.push({ kind: 'weekly_all', percent: 45, resets_at: '2026-12-07T04:00:00Z' });
	const snap = parseGetUsage(r, NOW);
	assert.deepEqual(snap.scoped, [{ kind: 'weekly_scoped', label: 'Opus', pct: 30, resetsAt: '2026-12-07T04:00:00.000Z' }]);
});

test("parseGetUsage skips a scoped row it cannot read instead of failing, and keeps a row's model", () => {
	const r = response();
	r.limits.push(
		{ kind: 'weekly_scoped', label: 'Broken', percent: 10, resets_at: 'not a date', is_active: false },
		{ kind: 'weekly_scoped', label: 'Nope', percent: 'x', resets_at: '2026-12-07T04:00:00Z' },
		{ kind: 'weekly_scoped', label: 'Missing' },
		{ kind: 'weekly_scoped', label: 'Sonnet only', model: 'claude-sonnet-5-5', percent: 12, resets_at: '2026-12-07T04:00:00Z' },
	);
	const snap = parseGetUsage(r, NOW);
	assert.deepEqual(snap.scoped, [
		{ kind: 'weekly_scoped', label: 'Sonnet only', model: 'claude-sonnet-5-5', pct: 12, resetsAt: '2026-12-07T04:00:00.000Z' },
	]);
	assert.equal(snap.fiveHour.pct, 11, 'the rest of the snapshot is read as usual');
});

test('parseGetUsage without rate limits gives an unknown snapshot', () => {
	const snap = parseGetUsage({ subscription_type: 'pro', rate_limits_available: false }, NOW);
	assert.equal(snap.fiveHour, null);
	assert.equal(snap.week, null);
	assert.equal(snapshotState(snap, NOW, 3), 'unknown');
});

test('parseGetUsage rejects a changed shape', () => {
	assert.throws(() => parseGetUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 'x' } } }, NOW), UsageShapeError);
	assert.throws(() => parseGetUsage({ rate_limits_available: true }, NOW), UsageShapeError);
	assert.throws(() => parseGetUsage(null, NOW), UsageShapeError);
});

test('snapshotState: fresh, stale and unknown', () => {
	const snap = parseGetUsage(response(), NOW);
	assert.equal(snapshotState({ ...snap, fetchedAt: minutesAgo(5) }, NOW, 3), 'fresh');
	assert.equal(snapshotState({ ...snap, fetchedAt: minutesAgo(10) }, NOW, 3), 'stale');
	assert.equal(snapshotState(null, NOW, 3), 'unknown');
});

test('effectivePct is 0 once the window has reset', () => {
	assert.equal(effectivePct({ pct: 60, resetsAt: inFuture(1) }, NOW), 60);
	assert.equal(effectivePct({ pct: 60, resetsAt: NOW.toISOString() }, NOW), 0);
	assert.equal(effectivePct({ pct: 60, resetsAt: minutesAgo(1) }, NOW), 0);
});

test('factoryCaps standard', () => {
	assert.deepEqual(factoryCaps({ share: 85, mode: 'standard', week: null, now: NOW }), { cap5h: 85, capWeek: 85 });
});

test('factoryCaps even follows the pace line', () => {
	const weekAt = (days) => ({ pct: 10, resetsAt: new Date(NOW.getTime() + (7 - days) * 86400000).toISOString() });
	assert.equal(factoryCaps({ share: 85, mode: 'even', week: weekAt(0), now: NOW }).capWeek, 0);
	assert.equal(factoryCaps({ share: 85, mode: 'even', week: weekAt(3.5), now: NOW }).capWeek, 42.5);
	assert.equal(factoryCaps({ share: 85, mode: 'even', week: weekAt(9), now: NOW }).capWeek, 85);
	assert.equal(factoryCaps({ share: 85, mode: 'even', week: weekAt(-1), now: NOW }).capWeek, 0);
	const none = factoryCaps({ share: 85, mode: 'even', week: null, now: NOW });
	assert.equal(none.capWeek, 85);
	assert.equal(none.cap5h, 85);
});

const base = (over = {}) => ({
	snap: {
		fiveHour: { pct: 60, resetsAt: inFuture(2) },
		week: { pct: 45, resetsAt: inFuture(48) },
		scoped: [],
		throttle: null,
	},
	state: 'fresh',
	caps: { cap5h: 85, capWeek: 85 },
	perTask: { perTask5h: 8, perTaskWeek: 1.5 },
	inFlightMachine: 1,
	inFlightRepo: 0,
	maxConcurrent: 4,
	now: NOW,
	...over,
});

test('gateDecision counts slots from headroom minus tasks in flight', () => {
	const d = gateDecision(base());
	assert.equal(d.slots, 2);
	assert.equal(d.start, true);
	assert.equal(d.state, 'fresh');
	assert.equal(d.nextCheckAt, null);
});

test('gateDecision caps slots at the repository ceiling', () => {
	const d = gateDecision(base({ inFlightMachine: 0, inFlightRepo: 3, maxConcurrent: 4 }));
	assert.equal(d.slots, 1);
	assert.equal(gateDecision(base({ inFlightMachine: 0, inFlightRepo: 4 })).slots, 0);
});

test('gateDecision defers when the 5h share is used', () => {
	const b = base();
	b.snap.fiveHour.pct = 86;
	const d = gateDecision(b);
	assert.equal(d.start, false);
	assert.equal(d.slots, 0);
	assert.match(d.reason, /5h 86% \/ 85%/);
	assert.equal(d.nextCheckAt, b.snap.fiveHour.resetsAt);
});

test('gateDecision defers when less than one task of headroom is left', () => {
	const b = base();
	b.snap.fiveHour.pct = 80;
	const d = gateDecision(b);
	assert.equal(d.start, false);
	assert.equal(d.slots, 0);
	assert.match(d.reason, /5h 80% \/ 85%/);
});

test('gateDecision with unknown usage allows one task machine-wide', () => {
	assert.equal(gateDecision(base({ state: 'unknown', snap: null, inFlightMachine: 0 })).slots, 1);
	const busy = gateDecision(base({ state: 'unknown', snap: null, inFlightMachine: 1 }));
	assert.equal(busy.slots, 0);
	assert.equal(busy.start, false);
	assert.match(busy.reason, /usage unknown/);
	assert.equal(gateDecision(base({ state: 'stale', inFlightMachine: 0 })).slots, 1);
	assert.equal(gateDecision(base({ state: 'unknown', snap: null, inFlightMachine: 0, inFlightRepo: 4 })).slots, 0);
});

test('gateDecision treats a snapshot with no rate limits as unknown', () => {
	const d = gateDecision(base({ snap: { fiveHour: null, week: null, scoped: [], throttle: null }, inFlightMachine: 0 }));
	assert.equal(d.state, 'unknown');
	assert.equal(d.slots, 1);
});

test('gateDecision stops on a rejected throttle until it resets', () => {
	const resetsAt = inFuture(1);
	const b = base();
	b.snap.throttle = { status: 'rejected', resetsAt, at: NOW.toISOString() };
	const d = gateDecision(b);
	assert.equal(d.start, false);
	assert.equal(d.slots, 0);
	assert.equal(d.nextCheckAt, resetsAt);
	assert.match(d.reason, /deferred until/i);
	b.snap.throttle = { status: 'rejected', resetsAt: minutesAgo(1), at: minutesAgo(30) };
	assert.equal(gateDecision(b).slots, 2);
});

test('gateDecision ignores an allowed_warning throttle', () => {
	const b = base();
	b.snap.throttle = { status: 'allowed_warning', resetsAt: inFuture(1) };
	assert.equal(gateDecision(b).slots, 2);
});

test('gateDecision in even mode at the start of the week is held back by pace', () => {
	const d = gateDecision(base({ caps: { cap5h: 85, capWeek: 0 } }));
	assert.equal(d.slots, 0);
	assert.equal(d.start, false);
	assert.match(d.reason, /pace/);
});

test('gateDecision counts a model-scoped weekly limit', () => {
	const b = base({ inFlightMachine: 1 });
	b.snap.scoped = [{ kind: 'weekly_scoped', label: 'Opus', pct: 84, resetsAt: inFuture(10) }];
	const d = gateDecision(b);
	assert.equal(d.slots, 0);
	assert.match(d.reason, /Opus/);
});

test('gateDecision treats a window that has reset as empty', () => {
	const b = base();
	b.snap.fiveHour = { pct: 99, resetsAt: minutesAgo(1) };
	// 5h fit is 10 with the window empty, so the repository ceiling (4) is what limits it.
	assert.equal(gateDecision(b).slots, 4);
});

const passes = (n, over = {}) =>
	Array.from({ length: n }, () => ({ usage5hStart: 10, usage5hEnd: 18, usageWeekStart: 40, usageWeekEnd: 41, costUsd: 16, ...over }));
// One task each: a usage record of `cost` per task key (estimatePerTask sums usage records per key; ticket records are ignored).
const tickets = (n, cost = 16) => Array.from({ length: n }, (_, i) => ({ type: 'usage', key: `T-${i}`, role: 'builder', costEquivUsd: cost }));
const defaults = { pct5h: 8, pctWeek: 1.5 };

test('estimatePerTask returns the defaults with fewer than 5 samples', () => {
	const e = estimatePerTask(passes(4), tickets(4), defaults);
	assert.equal(e.learned, false);
	assert.equal(e.perTask5h, 8);
	assert.equal(e.perTaskWeek, 1.5);
	assert.equal(e.samples, 4);
});

test('estimatePerTask learns the ratio from consistent passes', () => {
	const e = estimatePerTask(passes(6), tickets(6), { pct5h: 3, pctWeek: 3 });
	assert.equal(e.learned, true);
	assert.equal(e.perTask5h, 8);
	assert.equal(e.perTaskWeek, 1);
	assert.equal(e.samples, 6);
});

test('estimatePerTask skips passes that crossed a window reset or cost nothing', () => {
	const mixed = [...passes(4), ...passes(3, { usage5hStart: 90, usage5hEnd: 5 }), ...passes(3, { costUsd: 0 })];
	const e = estimatePerTask(mixed, tickets(6), defaults);
	assert.equal(e.learned, false);
	assert.equal(e.samples, 4);
});

test('estimatePerTask skips a pass that rose across a window reset, and keeps old records without a reset time', () => {
	const same = { usage5hResetsAtStart: '2026-12-02T12:00:00.000Z', usage5hResetsAtEnd: '2026-12-02T12:00:00.000Z' };
	const across = {
		usage5hStart: 80,
		usage5hEnd: 85,
		usage5hResetsAtStart: '2026-12-02T12:00:00.000Z',
		usage5hResetsAtEnd: '2026-12-02T17:00:00.000Z',
	};
	const e = estimatePerTask([...passes(4, same), ...passes(3, across), ...passes(2)], tickets(6), defaults);
	assert.equal(e.samples, 6, 'the 3 across a reset are skipped; the 4 in one window and the 2 old records count');
	assert.equal(estimatePerTask(passes(6, across), tickets(6), defaults).samples, 0);
});

test('estimatePerTask uses the median and only the last 20 passes', () => {
	const old = passes(10, { usage5hEnd: 90 });
	const e = estimatePerTask([...old, ...passes(20)], tickets(3), defaults);
	assert.equal(e.perTask5h, 8);
	assert.equal(e.samples, 20);
});

test('estimatePerTask falls back to the defaults without ticket costs', () => {
	const e = estimatePerTask(passes(6), [], defaults);
	assert.equal(e.learned, false);
	assert.equal(e.perTask5h, 8);
});

test('gateDecision treats a non-finite figure as unknown and never starts with NaN slots', () => {
	for (const bad of [
		{ perTask: { perTask5h: NaN, perTaskWeek: 1.5 } },
		{ perTask: { perTask5h: 8, perTaskWeek: undefined } },
		{ caps: { cap5h: 85, capWeek: NaN } },
		{ caps: { cap5h: Infinity, capWeek: 85 } },
	]) {
		const d = gateDecision(base({ inFlightMachine: 0, ...bad }));
		assert.equal(d.state, 'unknown', JSON.stringify(bad));
		assert.equal(d.slots, 1, JSON.stringify(bad));
		assert.ok(Number.isInteger(d.slots));
		assert.equal(gateDecision(base({ inFlightMachine: 1, ...bad })).slots, 0, 'one task machine-wide');
	}
	const b = base({ inFlightMachine: 0 });
	b.snap.week.pct = NaN;
	assert.equal(gateDecision(b).state, 'unknown');
});

test("estimatePerTask sums each task's usage records across passes and ignores ticket costs", () => {
	// two records of $8 per task (two passes, or two roles): a task costs $16, and 8 points over $16 a pass is 0.5 a dollar
	const recs = [...tickets(6, 8), ...tickets(6, 8)];
	const noise = [
		{ type: 'ticket', key: 'T-0', costUsd: 1000 },
		{ type: 'usage', key: null, role: 'orchestrator', costEquivUsd: 500 },
		{ type: 'usage', key: null, role: 'unattributed', costEquivUsd: 500 },
	];
	const e = estimatePerTask(passes(6), [...recs, ...noise], { pct5h: 3, pctWeek: 3 });
	assert.equal(e.learned, true);
	assert.equal(e.perTask5h, 8);
	assert.equal(e.perTaskWeek, 1);
	// the same key in two repositories is two tasks
	const twoRepos = [...tickets(6, 16).map((r) => ({ ...r, repo: 'a' })), ...tickets(6, 16).map((r) => ({ ...r, repo: 'b' }))];
	assert.equal(estimatePerTask(passes(6), twoRepos, { pct5h: 3, pctWeek: 3 }).perTask5h, 8);
});

test('estimatePerTask takes reset times within 5 minutes of each other as one window', () => {
	const at = (min) => new Date(Date.parse('2026-12-02T12:00:00.000Z') + min * 60000).toISOString();
	const close = { usage5hResetsAtStart: at(0), usage5hResetsAtEnd: at(2) };
	const far = { usage5hResetsAtStart: at(0), usage5hResetsAtEnd: at(10) };
	assert.equal(estimatePerTask(passes(6, close), tickets(6), defaults).samples, 6);
	assert.equal(estimatePerTask(passes(6, far), tickets(6), defaults).samples, 0);
});

test('estimatePerTask holds a learned figure to at most the share and three times the starting estimate', () => {
	// 70 points of the 5-hour window and 30 of the week for one $16 task: far above the starting 8 and 1.5
	const big = passes(6, { usage5hStart: 10, usage5hEnd: 80, usageWeekStart: 40, usageWeekEnd: 70 });
	const e = estimatePerTask(big, tickets(6), { ...defaults, share: 85 });
	assert.equal(e.learned, true);
	assert.equal(e.perTask5h, 24, '3 x 8');
	assert.equal(e.perTaskWeek, 4.5, '3 x 1.5');
	assert.equal(estimatePerTask(big, tickets(6), { pct5h: 8, pctWeek: 10, share: 20 }).perTask5h, 20, 'never above the share');
	assert.equal(estimatePerTask(big, tickets(6), { pct5h: 8, pctWeek: 10, share: 20 }).perTaskWeek, 20);
});

test('gateDecision trickles one task when the estimate is larger than the headroom and nothing runs', () => {
	const b = base({ inFlightMachine: 0 });
	b.snap.fiveHour.pct = 80; // 5 points left, a task is estimated at 8
	const d = gateDecision(b);
	assert.equal(d.start, true);
	assert.equal(d.slots, 1);
	assert.equal(d.reason, 'usage: trickle (estimate exceeds headroom)');
	// not while anything runs on the machine, not over the cap, not with the repository full, not when the pace line is passed
	assert.equal(gateDecision({ ...b, inFlightMachine: 1 }).slots, 0);
	const over = base({ inFlightMachine: 0 });
	over.snap.fiveHour.pct = 86;
	assert.equal(gateDecision(over).slots, 0);
	assert.equal(gateDecision({ ...b, inFlightRepo: 4 }).slots, 0);
	assert.equal(gateDecision(base({ inFlightMachine: 0, caps: { cap5h: 85, capWeek: 40 } })).slots, 0, 'week 45% over a 40% pace line');
	const scoped = base({ inFlightMachine: 0 });
	scoped.snap.scoped = [{ kind: 'weekly_scoped', label: 'Sonnet', pct: 84, resetsAt: inFuture(10) }];
	assert.equal(gateDecision(scoped).slots, 1, 'a scoped limit below its cap trickles too');
	const throttled = base({ inFlightMachine: 0 });
	throttled.snap.fiveHour.pct = 80;
	throttled.snap.throttle = { status: 'rejected', resetsAt: inFuture(1), at: NOW.toISOString() };
	assert.equal(gateDecision(throttled).slots, 0, 'never under a throttle');
	assert.equal(gateDecision({ ...b, trickle: false }).slots, 0, 'the improvement scan does not trickle');
});

test('estimatePerTask floors a learned figure at a quarter of the default, not at 0.1', () => {
	// 0.5 percent over 5 passes of $16 is a ratio of 0.03125 per dollar, so a learned 0.5 for a $16 task
	const tiny = passes(6, { usage5hStart: 10, usage5hEnd: 10.01, usageWeekStart: 40, usageWeekEnd: 40.001 });
	const e = estimatePerTask(tiny, tickets(6), defaults);
	assert.equal(e.learned, true);
	assert.equal(e.perTask5h, 2, '8 / 4');
	assert.equal(e.perTaskWeek, 0.375, '1.5 / 4');
	const fine = estimatePerTask(passes(6), tickets(6), { pct5h: 3, pctWeek: 3 });
	assert.equal(fine.perTask5h, 8, 'a figure above the floor is kept');
});

// ---- the snapshot, the probe, the gate and the CLI (scripts/usage.mjs) ----

const SCRIPT = new URL('../scripts/usage.mjs', import.meta.url).pathname;
const usage = await import('../scripts/usage.mjs');

// A machine folder of its own per test: DF_STATE_DIR names it, so nothing here can reach the real ~/.dev-factory.
function machine() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-'));
	process.env.DF_STATE_DIR = dir;
	return dir;
}
const controlResponse = (payload) => ({ type: 'control_response', response: { subtype: 'success', request_id: 'u1', response: payload } });
const stubRun = (payload = response(), { delayMs = 0 } = {}) => {
	const calls = [];
	const run = async (args, line, timeoutMs) => {
		calls.push({ args, line, timeoutMs });
		if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
		return { lines: [{ type: 'system', subtype: 'init' }, controlResponse(payload)], timedOut: false };
	};
	return { run, calls };
};
const cli = (dir, args, extraEnv = {}) =>
	spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, DF_STATE_DIR: dir, ...extraEnv } });

test('machineDir is the state folder, or the folder above a repository folder under ~/.dev-factory', () => {
	const dir = machine();
	assert.equal(usage.machineDir(), dir);
	assert.equal(usage.snapshotPath(), path.join(dir, 'usage.json'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-home-'));
	const env = { HOME: home, DF_STATE_DIR: path.join(home, '.dev-factory', 'app-1a2b') };
	assert.equal(usage.machineDir(env), path.join(home, '.dev-factory'));
	assert.equal(usage.snapshotPath(env), path.join(home, '.dev-factory', 'usage.json'));
});

test('refresh writes one snapshot, and read prints the same figures with state fresh', async () => {
	const dir = machine();
	const { run, calls } = stubRun();
	const snap = await usage.refresh({ run, now: new Date() });
	assert.equal(calls.length, 1);
	assert.equal(snap.fiveHour.pct, 11);
	assert.ok(fs.existsSync(path.join(dir, 'usage.json')));
	assert.equal(fs.existsSync(path.join(dir, 'usage.lock')), false, 'the lock is released');
	assert.deepEqual(
		fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')),
		[],
		'no temp file is left',
	);
	const r = cli(dir, ['read']);
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.equal(out.fiveHour.pct, 11);
	assert.equal(out.state, 'fresh');
});

test('the probe is sent the get_usage request with hooks off and a 20 s timeout', async () => {
	machine();
	const { run, calls } = stubRun();
	await usage.refresh({ run, now: new Date() });
	assert.deepEqual(calls[0].args, [
		'-p',
		'--input-format',
		'stream-json',
		'--output-format',
		'stream-json',
		'--verbose',
		'--no-session-persistence',
		'--settings',
		'{"disableAllHooks":true}',
	]);
	assert.deepEqual(JSON.parse(calls[0].line), {
		type: 'control_request',
		request_id: 'u1',
		request: { subtype: 'get_usage', skip_behaviors: true },
	});
	assert.equal(calls[0].timeoutMs, 20000);
});

test('refresh does nothing while fresh, and --force probes again', async () => {
	machine();
	const { run, calls } = stubRun();
	const now = new Date();
	await usage.refresh({ run, now });
	await usage.refresh({ run, now: new Date(now.getTime() + 60000) });
	assert.equal(calls.length, 1, 'a minute later is inside the poll interval');
	await usage.refresh({ run, now: new Date(now.getTime() + 60000), force: true });
	assert.equal(calls.length, 2);
	await usage.refresh({ run, now: new Date(now.getTime() + 4 * 60000) });
	assert.equal(calls.length, 3, 'past pollMinutes it probes');
});

test('four concurrent refreshes call the probe once', async () => {
	machine();
	const { run, calls } = stubRun(response(), { delayMs: 200 });
	const results = await Promise.all([1, 2, 3, 4].map(() => usage.refresh({ run, now: new Date() })));
	assert.equal(calls.length, 1);
	for (const r of results) assert.equal(r.fiveHour.pct, 11);
});

test('a hanging probe is cut at the timeout and keeps the old snapshot', async () => {
	machine();
	const t0 = new Date(Date.now() - 10 * 60000);
	await usage.refresh({ run: stubRun().run, now: t0 });
	const hang = () => new Promise(() => {}); // never answers, never rejects
	const started = Date.now();
	const snap = await usage.refresh({ run: hang, now: new Date(), timeoutMs: 50 });
	assert.ok(Date.now() - started < 3000, 'refresh gives up one second after the timeout');
	assert.equal(snap.fiveHour.pct, 11, 'the old figures stay');
	assert.equal(snap.fetchedAt, t0.toISOString());
	assert.match(snap.error, /timeout/);
	assert.ok(Date.parse(snap.errorAt) > t0.getTime());
	assert.equal(usage.readSnapshot().error, snap.error, 'and it is on disk');
});

test('a changed response shape, a probe failure and an error response keep the old snapshot and record the error', async () => {
	machine();
	const t0 = new Date(Date.now() - 10 * 60000);
	await usage.refresh({ run: stubRun().run, now: t0 });
	const shape = await usage.refresh({ run: stubRun({ rate_limits_available: true }).run, now: new Date(), force: true });
	assert.match(shape.error, /rate_limits/);
	assert.equal(shape.fiveHour.pct, 11);
	const boom = await usage.refresh({
		run: async () => {
			throw new Error('spawn claude ENOENT');
		},
		now: new Date(),
		force: true,
	});
	assert.match(boom.error, /ENOENT/);
	const refused = await usage.refresh({
		run: async () => ({
			lines: [{ type: 'control_response', response: { subtype: 'error', request_id: 'u1', error: 'unsupported' } }],
			timedOut: false,
		}),
		now: new Date(),
		force: true,
	});
	assert.match(refused.error, /unsupported/);
	const silent = await usage.refresh({ run: async () => ({ lines: [], timedOut: false }), now: new Date(), force: true });
	assert.match(silent.error, /no get_usage response/);
	const ok = await usage.refresh({ run: stubRun().run, now: new Date(), force: true });
	assert.equal(ok.error, null);
	assert.equal(ok.errorAt, null);
});

test('a first probe that fails leaves an unknown snapshot with the error, not a crash', async () => {
	const dir = machine();
	const snap = await usage.refresh({ run: async () => ({ lines: [], timedOut: true }), now: new Date() });
	assert.equal(snap.fiveHour, null);
	assert.match(snap.error, /timeout/);
	const out = JSON.parse(cli(dir, ['read']).stdout);
	assert.equal(out.state, 'unknown');
});

test('a snapshot that reports no rate limits is unknown, and a refresh keeps a throttle already on record', async () => {
	machine();
	const throttle = { status: 'rejected', resetsAt: new Date(Date.now() + 3600000).toISOString(), at: new Date().toISOString() };
	await usage.updateSnapshot((s) => ({ ...(s ?? {}), throttle }));
	const snap = await usage.refresh({ run: stubRun().run, now: new Date() });
	assert.deepEqual(snap.throttle, throttle);
	assert.equal(snap.fiveHour.pct, 11);
});

test('updateSnapshot is the one writer: it serialises concurrent mutators under the machine lock', async () => {
	const dir = machine();
	await usage.updateSnapshot(() => ({ n: 0 }));
	await Promise.all(
		Array.from({ length: 6 }, () =>
			usage.updateSnapshot(async (s) => {
				const n = s.n;
				await new Promise((r) => setTimeout(r, 15));
				return { n: n + 1 };
			}),
		),
	);
	assert.equal(usage.readSnapshot().n, 6, 'no lost update');
	assert.equal(fs.existsSync(path.join(dir, 'usage.lock')), false);
	const same = await usage.updateSnapshot((s) => s);
	assert.equal(same.n, 6, 'a mutator that returns what it was given writes nothing');
});

test('a lock older than 60 seconds is stale and is taken over', async () => {
	const dir = machine();
	fs.mkdirSync(path.join(dir, 'usage.lock'));
	const old = new Date(Date.now() - 120000);
	fs.utimesSync(path.join(dir, 'usage.lock'), old, old);
	await usage.updateSnapshot(() => ({ n: 1 }));
	assert.equal(usage.readSnapshot().n, 1);
});

test('the real probe runner speaks stream-json to claude and stops the process', async () => {
	const dir = machine();
	const log = path.join(dir, 'argv.json');
	const fake = path.join(dir, 'claude');
	writeStub(
		fake,
		`#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
let buf = '';
process.stdin.on('data', (d) => {
	buf += d;
	if (!buf.includes('\\n')) return;
	const req = JSON.parse(buf.split('\\n')[0]);
	process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n');
	process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: { subscription_type: 'max', rate_limits_available: false } } }) + '\\n');
	setInterval(() => {}, 1000);
});
`,
	);
	const r = await usage.runProbe(usage.PROBE_ARGS, usage.PROBE_LINE, 5000, { command: fake });
	assert.equal(r.timedOut, false);
	assert.equal(r.lines.at(-1).type, 'control_response');
	assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), usage.PROBE_ARGS);
	const slow = await usage.runProbe(usage.PROBE_ARGS, usage.PROBE_LINE, 100, {
		command: process.execPath,
		args: ['-e', 'setInterval(()=>{},1000)'],
	});
	assert.equal(slow.timedOut, true);
});

// ---- countInFlight ----

function repoState(machineDir, slug) {
	const dir = path.join(machineDir, slug);
	fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
	// `install --isolate` links the machine's launcher into a repository's folder, which is how the folder above it is told to be the machine's
	if (!fs.existsSync(path.join(dir, 'bin'))) fs.symlinkSync('../bin', path.join(dir, 'bin'));
	return dir;
}
function worktree(role = 'builder') {
	const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-wt-'));
	fs.mkdirSync(path.join(wt, '.dev-factory'));
	fs.writeFileSync(path.join(wt, '.dev-factory', 'run.json'), JSON.stringify({ key: 'T-1', role }));
	return fs.realpathSync(wt);
}
const bind = (state, id, wt, { role = 'builder', at = new Date() } = {}) =>
	fs.writeFileSync(path.join(state, 'agents', `${id}.json`), JSON.stringify({ worktree: wt, role, at: at.toISOString() }));

test('countInFlight counts worktrees with a live agent binding in every repository folder', () => {
	const dir = machine();
	const a = repoState(dir, 'app-aaaa');
	const b = repoState(dir, 'web-bbbb');
	bind(a, 'agent1', worktree());
	bind(a, 'agent2', worktree('reviewer'), { role: 'reviewer' });
	bind(b, 'agent3', worktree());
	const r = usage.countInFlight({ machineDir: dir, now: new Date() });
	assert.deepEqual(r, { machine: 3, byRepo: { 'app-aaaa': 2, 'web-bbbb': 1 } });
});

test('countInFlight counts a task once however many agents are bound, and ignores what is not live', () => {
	const dir = machine();
	const a = repoState(dir, 'app-aaaa');
	const wt = worktree();
	bind(a, 'agent1', wt);
	bind(a, 'agent1b', wt);
	const old = new Date(Date.now() - 13 * 3600000);
	bind(a, 'agent2', worktree(), { at: old });
	bind(a, 'agent3', path.join(dir, 'gone'));
	bind(a, 'agent4', worktree('reviewer'), { role: 'builder' });
	fs.writeFileSync(path.join(a, 'agents', 'broken.json'), '{nope');
	fs.writeFileSync(path.join(a, 'agents', 'bad id.json'), JSON.stringify({ worktree: wt, role: 'builder', at: new Date().toISOString() }));
	fs.mkdirSync(path.join(a, 'agents', 'claims'));
	fs.mkdirSync(path.join(dir, 'empty-folder'));
	fs.writeFileSync(path.join(dir, 'usage.json'), '{}');
	assert.deepEqual(usage.countInFlight({ machineDir: dir, now: new Date() }), { machine: 1, byRepo: { 'app-aaaa': 1 } });
	assert.deepEqual(
		usage.countInFlight({ machineDir: dir, now: new Date(Date.now() + 13 * 3600000) }),
		{ machine: 0, byRepo: {} },
		'every binding ages out',
	);
	assert.deepEqual(usage.countInFlight({ machineDir: path.join(dir, 'nothing-here'), now: new Date() }), { machine: 0, byRepo: {} });
});

// ---- the gate ----

const writeSnap = (over = {}) =>
	usage.updateSnapshot(() => ({
		fetchedAt: new Date().toISOString(),
		source: 'get_usage',
		subscription: 'max',
		fiveHour: { pct: 60, resetsAt: new Date(Date.now() + 2 * 3600000).toISOString() },
		week: { pct: 45, resetsAt: new Date(Date.now() + 48 * 3600000).toISOString() },
		scoped: [],
		activeLimit: 'session',
		throttle: null,
		error: null,
		errorAt: null,
		...over,
	}));

test('gate reads the settings, the snapshot and the machine-wide tasks in flight', async () => {
	const dir = machine();
	await writeSnap();
	const repo = repoState(dir, 'app-aaaa');
	let d = JSON.parse(cli(repo, ['gate']).stdout);
	// (85 - 60) / 8 = 3 tasks fit; the repository's own ceiling is caps.maxConcurrent
	assert.equal(d.state, 'fresh');
	assert.equal(d.slots, 1, 'maxConcurrent is 1 by default');
	assert.equal(d.start, true);
	assert.equal(cli(repo, ['gate'], { DF_MAX_CONCURRENT: '5' }).status, 0);
	d = JSON.parse(cli(repo, ['gate'], { DF_MAX_CONCURRENT: '5' }).stdout);
	assert.equal(d.slots, 3);
	bind(repoState(dir, 'other-cccc'), 'agentX', worktree());
	bind(repo, 'agentY', worktree());
	d = JSON.parse(cli(repo, ['gate'], { DF_MAX_CONCURRENT: '5' }).stdout);
	assert.equal(d.slots, 1, '3 fit, 2 in flight on the machine');
	assert.deepEqual(d.inFlight, { machine: 2, repo: 1 });
});

test('gate exits 0 with start false when there is no room, and names the reason', async () => {
	const dir = machine();
	await writeSnap({ fiveHour: { pct: 86, resetsAt: new Date(Date.now() + 3600000).toISOString() } });
	const r = cli(dir, ['gate']);
	assert.equal(r.status, 0);
	const d = JSON.parse(r.stdout);
	assert.equal(d.start, false);
	assert.equal(d.slots, 0);
	assert.match(d.reason, /5h 86% \/ 85%/);
});

test('gate with no snapshot runs one task, and a stale one too', async () => {
	const dir = machine();
	const none = JSON.parse(cli(dir, ['gate']).stdout);
	assert.deepEqual([none.start, none.slots, none.state], [true, 1, 'unknown']);
	await writeSnap({ fetchedAt: new Date(Date.now() - 60 * 60000).toISOString() });
	const stale = JSON.parse(cli(dir, ['gate']).stdout);
	assert.deepEqual([stale.start, stale.slots, stale.state], [true, 1, 'stale']);
});

test('gate --improve needs twice the per-task headroom and caps at 1 slot', async () => {
	const dir = machine();
	const env = { DF_MAX_CONCURRENT: '5' };
	await writeSnap(); // 60% of 85: 25 points left, 8 per task
	let d = JSON.parse(cli(dir, ['gate', '--improve'], env).stdout);
	assert.equal(d.start, true);
	assert.equal(d.slots, 1, 'three tasks fit, the improvement scan takes one');
	await writeSnap({ fiveHour: { pct: 70, resetsAt: new Date(Date.now() + 3600000).toISOString() } }); // 15 left: one task, not two
	assert.equal(JSON.parse(cli(dir, ['gate'], env).stdout).slots, 1);
	d = JSON.parse(cli(dir, ['gate', '--improve'], env).stdout);
	assert.equal(d.start, false, 'one task of headroom is not enough for a scan');
	assert.equal(d.slots, 0);
});

test('gate with usage.enabled false allows caps.maxConcurrent without reading usage', async () => {
	const dir = machine();
	const d = JSON.parse(cli(dir, ['gate'], { DF_USAGE_ENABLED: 'false', DF_MAX_CONCURRENT: '4' }).stdout);
	assert.deepEqual([d.start, d.slots, d.state], [true, 4, 'disabled']);
});

test('gate learns the per-task figure from the pass and usage records of every repository', async () => {
	const dir = machine();
	await writeSnap();
	const runs = (slug, records) => {
		const f = path.join(dir, slug, 'runs');
		fs.mkdirSync(f, { recursive: true });
		fs.appendFileSync(path.join(f, 'runs.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
	};
	const pass = { type: 'pass', usage5hStart: 10, usage5hEnd: 15, usageWeekStart: 40, usageWeekEnd: 41, costUsd: 10 };
	// a task's cost is its usage records summed: builder $6 and reviewer $4, in two passes; a ticket's own costUsd is not read
	const task = (key) => [
		{ type: 'usage', key, role: 'builder', costEquivUsd: 6 },
		{ type: 'usage', key, role: 'reviewer', costEquivUsd: 4 },
		{ type: 'ticket', key, costUsd: 1 },
	];
	runs('app-aaaa', [...Array(3).fill(pass), ...task('T-1'), ...task('T-2')]);
	runs('web-bbbb', [...Array(3).fill(pass), ...task('T-1')]);
	fs.writeFileSync(
		path.join(dir, 'web-bbbb', 'runs', 'runs.jsonl'),
		fs.readFileSync(path.join(dir, 'web-bbbb', 'runs', 'runs.jsonl'), 'utf8') + '{cut\n',
	);
	const d = JSON.parse(cli(repoState(dir, 'app-aaaa'), ['gate'], { DF_MAX_CONCURRENT: '9' }).stdout);
	assert.equal(d.perTask.learned, true);
	assert.equal(d.perTask.samples, 6);
	assert.equal(d.perTask.perTask5h, 5, '0.5 percent per dollar, $10 a task');
	assert.equal(d.slots, 5, '25 points left at 5 each');
});

test('gate applies a scoped weekly limit only for a model the factory runs, and report shows the others', async () => {
	const dir = machine();
	const soon = new Date(Date.now() + 48 * 3600000).toISOString();
	await writeSnap({
		scoped: [
			{ kind: 'weekly_scoped', label: 'Opus', pct: 84, resetsAt: soon },
			{ kind: 'weekly_scoped', label: 'Weekly limit', model: 'claude-fable-5-2', pct: 84, resetsAt: soon },
		],
	});
	const env = { DF_MAX_CONCURRENT: '5' };
	// the defaults run sonnet and haiku: neither scoped row is theirs, so (85 - 60) / 8 = 3 tasks fit
	let d = JSON.parse(cli(dir, ['gate'], env).stdout);
	assert.equal(d.slots, 3, JSON.stringify(d));
	const rep = JSON.parse(cli(dir, ['report', '--json'], env).stdout);
	assert.deepEqual(
		rep.ignoredScoped.map((x) => x.label),
		['Opus', 'Weekly limit'],
	);
	assert.match(cli(dir, ['report'], env).stdout, /ignored: scoped limit Opus 84%/);
	// a builder on opus makes the Opus row the factory's: 1 point left of the week share, less than a task
	d = JSON.parse(cli(dir, ['gate'], { ...env, DF_BUILDER_MODEL: 'opus' }).stdout);
	assert.equal(d.slots, 1, 'one task trickles: nothing runs and 84 is below 85');
	assert.match(d.reason, /trickle/);
	assert.deepEqual(
		JSON.parse(cli(dir, ['report', '--json'], { ...env, DF_BUILDER_MODEL: 'opus' }).stdout).ignoredScoped.map((x) => x.label),
		['Weekly limit'],
	);
});

test('usage.mjs report prints JSON, and an unknown subcommand is a usage error with exit 2', async () => {
	const dir = machine();
	await writeSnap();
	const r = cli(dir, ['report', '--json']);
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.equal(out.state, 'fresh');
	assert.equal(out.snapshot.fiveHour.pct, 60);
	assert.equal(out.caps.cap5h, 85);
	assert.equal(out.settings.mode, 'standard');
	assert.equal(out.gate.state, 'fresh');
	for (const args of [['frobnicate'], ['gate', '--bogus']]) {
		const bad = cli(dir, args);
		assert.equal(bad.status, 2, args.join(' '));
		assert.match(bad.stderr, /usage:/);
	}
});

test('refresh through the CLI with no claude on the PATH records the error and exits 0', async () => {
	const dir = machine();
	const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-path-'));
	const r = cli(dir, ['refresh'], { PATH: empty });
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.ok(out.error, 'the failure is in the snapshot');
	assert.equal(JSON.parse(cli(dir, ['read'], { PATH: empty }).stdout).state, 'unknown');
});

// ---- fix round 1: the lock, the activity bound, the probe's process ----

const fakeClaude = (dir, body) => {
	const f = path.join(dir, 'claude');
	writeStub(f, `#!/usr/bin/env node\n${body}`);
	return f;
};
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('two waiters that find the same stale lock reclaim it one at a time: exactly one holder', async () => {
	const dir = machine();
	const lock = path.join(dir, 'usage.lock');
	fs.mkdirSync(lock);
	const old = new Date(Date.now() - 120000);
	fs.utimesSync(lock, old, old);
	let waiting = 0;
	// both see the lock as stale before either reclaims it
	const onStale = async () => {
		waiting++;
		while (waiting < 2) await sleep(5);
	};
	let active = 0;
	let most = 0;
	const mutate = async (s) => {
		active++;
		most = Math.max(most, active);
		await sleep(60);
		active--;
		return { n: (s?.n ?? 0) + 1 };
	};
	await Promise.all([usage.updateSnapshot(mutate, { onStale }), usage.updateSnapshot(mutate, { onStale })]);
	assert.equal(most, 1, 'never two holders at once');
	assert.equal(usage.readSnapshot().n, 2, 'no lost update');
	assert.equal(fs.existsSync(lock), false);
	assert.equal(fs.existsSync(`${lock}.reclaim`), false, 'the reclaim mutex is released');
});

test('a release by a non-owner leaves the current owner’s lock in place', async () => {
	const dir = machine();
	const lock = path.join(dir, 'usage.lock');
	await usage.updateSnapshot(async () => {
		// the lock was taken over while this holder ran: it now belongs to someone else
		fs.writeFileSync(path.join(lock, 'owner'), 'someone-else');
		return { n: 1 };
	});
	assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), 'someone-else', 'the other owner keeps its lock');
	fs.rmSync(lock, { recursive: true });
	await usage.updateSnapshot(() => ({ n: 2 }));
	assert.equal(fs.existsSync(lock), false, 'an owner releases its own lock');
});

test('a task whose binding and run files have been quiet for stallMinutes is not in flight; a touched one is', () => {
	const dir = machine();
	const a = repoState(dir, 'app-aaaa');
	const wt = worktree();
	bind(a, 'agent1', wt);
	const hoursAgo = (h) => new Date(Date.now() - h * 3600000);
	const age = (file, when) => fs.utimesSync(file, when, when);
	const files = () => [path.join(a, 'agents', 'agent1.json'), path.join(wt, '.dev-factory', 'run.json')];
	fs.writeFileSync(path.join(wt, '.dev-factory', 'build.done'), '');
	const quiet = () => {
		for (const f of [...files(), path.join(wt, '.dev-factory', 'build.done')]) age(f, hoursAgo(2));
	};
	quiet();
	const count = (stallMinutes) => usage.countInFlight({ machineDir: dir, now: new Date(), stallMinutes });
	assert.deepEqual(count(90), { machine: 0, byRepo: {} }, 'two hours quiet against 90 minutes');
	assert.equal(count(180).machine, 1, 'inside a longer stall time it still counts');
	// each kind of activity brings it back
	age(path.join(wt, '.dev-factory', 'build.done'), new Date(Date.now() - 60000));
	assert.deepEqual(count(90), { machine: 1, byRepo: { 'app-aaaa': 1 } }, 'a file in .dev-factory touched a minute ago');
	quiet();
	age(files()[1], new Date(Date.now() - 60000));
	assert.equal(count(90).machine, 1, 'run.json touched a minute ago');
	quiet();
	age(files()[0], new Date(Date.now() - 60000));
	assert.equal(count(90).machine, 1, 'the binding touched a minute ago');
	quiet();
	// a subfolder of .dev-factory is not looked into: only the files directly in it
	fs.mkdirSync(path.join(wt, '.dev-factory', 'qa'));
	fs.writeFileSync(path.join(wt, '.dev-factory', 'qa', 'run-1.json'), '{}');
	assert.equal(count(90).machine, 0);
	assert.equal(usage.countInFlight({ machineDir: dir, now: new Date() }).machine, 0, 'caps.stallMinutes (90) is the default');
});

test('the gate counts a quiet binding as not in flight, so a dead agent does not hold the slot', async () => {
	const dir = machine();
	await writeSnap();
	const a = repoState(dir, 'app-aaaa');
	const wt = worktree();
	bind(a, 'agent1', wt);
	assert.deepEqual(JSON.parse(cli(a, ['gate']).stdout).inFlight, { machine: 1, repo: 1 });
	assert.equal(JSON.parse(cli(a, ['gate']).stdout).slots, 0, 'a live agent holds the one slot');
	const old = new Date(Date.now() - 3 * 3600000);
	for (const f of [path.join(a, 'agents', 'agent1.json'), path.join(wt, '.dev-factory', 'run.json')]) fs.utimesSync(f, old, old);
	const d = JSON.parse(cli(a, ['gate']).stdout);
	assert.deepEqual(d.inFlight, { machine: 0, repo: 0 });
	assert.equal(d.slots, 1);
});

test('a probe that ignores the stop signal is killed outright after 2 seconds', async () => {
	const dir = machine();
	const pidFile = path.join(dir, 'pid');
	const fake = fakeClaude(
		dir,
		`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
	);
	const r = await usage.runProbe(usage.PROBE_ARGS, usage.PROBE_LINE, 600, { command: fake });
	assert.equal(r.timedOut, true);
	const pid = Number(fs.readFileSync(pidFile, 'utf8'));
	assert.equal(alive(pid), true, 'still running right after the stop signal');
	const end = Date.now() + 5000;
	while (alive(pid) && Date.now() < end) await sleep(100);
	assert.equal(alive(pid), false, 'gone after the kill');
});

test('refresh gives the probe the environment it was given: its folder, its PATH, its snapshot', async () => {
	const mine = machine(); // process.env points here; the call below must not use it
	const other = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-env-'));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-bin-'));
	const cwdFile = path.join(other, 'cwd.txt');
	fakeClaude(
		bin,
		`require('node:fs').writeFileSync(${JSON.stringify(cwdFile)}, process.cwd());
let buf = '';
process.stdin.on('data', (d) => {
	buf += d;
	if (!buf.includes('\\n')) return;
	const req = JSON.parse(buf.split('\\n')[0]);
	process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: { subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: { utilization: 33, resets_at: '2099-01-01T00:00:00Z' }, seven_day: { utilization: 44, resets_at: '2099-01-02T00:00:00Z' } } } } }) + '\\n');
});
`,
	);
	const env = { ...process.env, DF_STATE_DIR: other, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
	const snap = await usage.refresh({ env, now: new Date() });
	assert.equal(snap.error, null);
	assert.equal(snap.fiveHour.pct, 33);
	assert.equal(fs.realpathSync(fs.readFileSync(cwdFile, 'utf8')), fs.realpathSync(other), 'claude ran in the given machine folder');
	assert.ok(fs.existsSync(path.join(other, 'usage.json')));
	assert.equal(fs.existsSync(path.join(mine, 'usage.json')), false, 'nothing went to process.env’s folder');
});

test('throttle records a rejected stop as ISO, keeps the rest of the snapshot, and refuses any other status', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-throttle-'));
	const epoch = Math.floor(Date.now() / 1000) + 3600;
	// no snapshot yet: the throttle is recorded all the same
	let r = cli(dir, ['throttle', '--status', 'rejected', '--resets-at', String(epoch)]);
	assert.equal(r.status, 0, r.stderr);
	let snap = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'));
	assert.equal(snap.throttle.status, 'rejected');
	assert.equal(snap.throttle.resetsAt, new Date(epoch * 1000).toISOString());
	const at = snap.throttle.at;
	// the same throttle again writes nothing new; an ISO date is taken as it is
	r = cli(dir, ['throttle', '--status', 'rejected', '--resets-at', new Date(epoch * 1000).toISOString()]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')).throttle.at, at);
	// the figures already on record stay
	fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ ...snap, fiveHour: { pct: 12, resetsAt: '2099-01-01T00:00:00.000Z' } }));
	r = cli(dir, ['throttle', '--status', 'rejected', '--resets-at', '2099-01-01T00:00:00Z']);
	snap = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'));
	assert.equal(snap.fiveHour.pct, 12);
	assert.equal(snap.throttle.resetsAt, '2099-01-01T00:00:00.000Z');
	// the gate now defers
	assert.equal(JSON.parse(cli(dir, ['gate']).stdout).start, false);
	for (const bad of [
		['throttle', '--status', 'allowed_warning', '--resets-at', String(epoch)],
		['throttle', '--status', 'rejected', '--resets-at', 'soon'],
		['throttle', '--status', 'rejected'],
		['throttle', '--resets-at', String(epoch)],
	]) {
		const before = fs.readFileSync(path.join(dir, 'usage.json'), 'utf8');
		assert.equal(cli(dir, bad).status, 2, bad.join(' '));
		assert.equal(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), before, `${bad.join(' ')} changed nothing`);
	}
});

// ---- report: consumption by repository, in flight, top tasks ----

const runsOf = (dir, slug, records) => {
	const f = path.join(dir, slug, 'runs');
	fs.mkdirSync(f, { recursive: true });
	fs.appendFileSync(path.join(f, 'runs.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const ago = (h) => new Date(NOW.getTime() - h * 3600000).toISOString();
const urec = (key, role, cost, hoursAgo, extra = {}) => ({
	type: 'usage',
	at: ago(hoursAgo),
	pass: 'p1',
	key,
	role,
	costEquivUsd: cost,
	turns: 3,
	durationMs: 60000,
	tokens: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 10 },
	...extra,
});
const reportAt = (dir) => usage.report({ now: NOW, env: { ...process.env, DF_STATE_DIR: dir } });

test('report groups consumption by repository and window', () => {
	const dir = machine();
	runsOf(dir, 'app-aaaa', [
		urec('T-1', 'builder', 2, 1),
		urec('T-1', 'reviewer', 1, 10),
		urec('T-2', 'builder', 4, 72),
		urec('T-OLD', 'builder', 100, 8 * 24),
		urec(null, 'unattributed', -0.5, 1, { tokens: undefined, models: {} }),
		urec('T-A', 'builder', 0.5, 2, { approx: true, tokens: { total: 500 } }),
		{ type: 'ticket', at: ago(5), key: 'T-1', reviewRounds: 2, qaAttempts: 1, costUsd: 3 },
		{ type: 'pass', at: ago(1), costUsd: 9 },
	]);
	runsOf(dir, 'web-bbbb', [urec('T-9', 'builder', 3.5, 2)]);
	fs.mkdirSync(path.join(dir, 'empty-cccc'));
	const r = reportAt(dir);
	assert.deepEqual(
		r.byRepo.map((x) => x.repo),
		['app-aaaa', 'web-bbbb'],
		'a folder with no records is left out',
	);
	const app = r.byRepo[0];
	// 5h: T-1 builder 2, unattributed -0.5, T-A 0.5 = 2; the unattributed record has no tokens and no task
	assert.deepEqual(app.last5h, { costEquivUsd: 2, tokens: 1160 + 500, tasks: 2 });
	assert.deepEqual(app.last24h, { costEquivUsd: 3, tokens: 1160 * 2 + 500, tasks: 2 });
	assert.deepEqual(app.last7d, { costEquivUsd: 7, tokens: 1160 * 3 + 500, tasks: 3 });
	assert.deepEqual(r.byRepo[1].last7d, { costEquivUsd: 3.5, tokens: 1160, tasks: 1 });
	assert.deepEqual(
		r.top.map((t) => [t.repo, t.key, t.costEquivUsd]),
		[
			['app-aaaa', 'T-2', 4],
			['web-bbbb', 'T-9', 3.5],
			['app-aaaa', 'T-1', 3],
			['app-aaaa', 'T-A', 0.5],
		],
		'highest cost first, summed per repository and task, last 7 days only, no unattributed',
	);
	assert.deepEqual(r.top[2], { repo: 'app-aaaa', key: 'T-1', costEquivUsd: 3, turns: 6, durationS: 120, reviewRounds: 2, qaAttempts: 1 });
	assert.deepEqual([r.top[0].reviewRounds, r.top[0].qaAttempts], [null, null], 'no ticket record: null');
});

test('report keeps the 10 highest tasks, lists the tasks in flight with their roles, and carries the settings and the note', async () => {
	const dir = machine();
	await writeSnap();
	const wt = worktree();
	const key = path.basename(wt);
	bind(repoState(dir, 'app-aaaa'), 'agentZ', wt);
	runsOf(dir, 'app-aaaa', [
		...Array.from({ length: 12 }, (_, i) => urec(`K-${i}`, 'builder', i + 1, 1)),
		urec(key, 'builder', 1.25, 1, { turns: 7 }),
		urec(key, 'reviewer', 0.5, 1, { turns: 2 }),
		urec(key, 'unattributed', -0.1, 1),
	]);
	const r = usage.report({ env: { ...process.env, DF_STATE_DIR: dir } });
	assert.equal(r.top.length, 10);
	assert.equal(r.top[0].key, 'K-11');
	assert.deepEqual(r.inFlight, [
		{ repo: 'app-aaaa', key, roles: { builder: { costEquivUsd: 1.25, turns: 7 }, reviewer: { costEquivUsd: 0.5, turns: 2 } } },
	]);
	assert.equal(r.state, 'fresh');
	assert.equal(r.mode, 'standard');
	assert.equal(r.share, 85);
	assert.equal(r.slots, 1);
	assert.deepEqual(Object.keys(r.perTask).sort(), ['learned', 'perTask5h', 'perTaskWeek', 'samples']);
	assert.equal(r.note, 'Scheduled passes only; interactive builds are not counted.');
	assert.equal(r.snapshot.fiveHour.pct, 60);
});

test('report prints a text form without --json, and the JSON form with it', async () => {
	const dir = machine();
	await writeSnap();
	runsOf(dir, 'app-aaaa', [urec('T-1', 'builder', 2, 1, { at: new Date(Date.now() - 3600000).toISOString() })]);
	const text = cli(dir, ['report']);
	assert.equal(text.status, 0, text.stderr);
	assert.match(text.stdout, /^Usage: snapshot fresh/m);
	assert.match(text.stdout, /^5h +60% +85% /m);
	assert.match(text.stdout, /app-aaaa/);
	assert.match(text.stdout, /Scheduled passes only; interactive builds are not counted\./);
	const json = JSON.parse(cli(dir, ['report', '--json']).stdout);
	assert.equal(json.byRepo[0].repo, 'app-aaaa');
	assert.equal(json.byRepo[0].last5h.costEquivUsd, 2);
});

test('report sums the week by phase and the builders implement and QA halves', () => {
	const dir = machine();
	const split = (impl, qa) => ({
		qaStartedAt: ago(1),
		implement: { tokens: { total: impl * 1000 }, costEquivUsd: impl },
		qa: { tokens: { total: qa * 1000 }, costEquivUsd: qa },
	});
	runsOf(dir, 'app-aaaa', [
		urec('T-1', 'builder', 3, 1, { until: 'build', dispatch: 'build', split: split(1, 2) }),
		urec('T-1', 'builder', 1, 2, { until: 'build', dispatch: 'fix', split: split(0.25, 0.75) }),
		urec('T-1', 'builder', 0.5, 3, { until: 'ship' }),
		urec('T-1', 'reviewer', 0.4, 1, { axis: 'spec' }),
		urec('T-1', 'reviewer', 0.3, 1, { axis: 'peer', stage: 'find' }),
		urec('T-2', 'builder', 2, 1),
		urec(null, 'orchestrator', 5, 1),
		urec(null, 'unattributed', 0.2, 1),
		urec('T-OLD', 'builder', 9, 8 * 24, { until: 'build', dispatch: 'build' }),
	]);
	runsOf(dir, 'web-bbbb', [urec('W-1', 'builder', 1, 1, { until: 'build', dispatch: 'build' })]);
	const r = reportAt(dir);
	assert.deepEqual(
		r.byPhase.phases.map((p) => [p.phase, p.costEquivUsd, p.agents]),
		[
			['orchestrator', 5, 1],
			['builder build', 4, 2],
			['builder', 2, 1],
			['builder fix', 1, 1],
			['builder ship', 0.5, 1],
			['reviewer spec', 0.4, 1],
			['reviewer peer/find', 0.3, 1],
		],
		'every repository together, last 7 days, no unattributed, highest cost first',
	);
	assert.equal(r.byPhase.phases[1].tokens, 1160 * 2);
	assert.deepEqual(r.byPhase.builderSplit, {
		records: 2,
		implement: { costEquivUsd: 1.25, tokens: 1250 },
		qa: { costEquivUsd: 2.75, tokens: 2750 },
	});
	const text = usage.formatReport(r, NOW);
	assert.match(text, /^Spend by phase, last 7 days$/m);
	assert.match(text, /^reviewer peer\/find +\$0\.30 /m);
	assert.match(text, /^builder build and fix: implement \$1\.25 \/ 1k, qa \$2\.75 \/ 3k \(2 records with a QA start\)$/m);
});

test('phaseLabel names a record by its role and stage', () => {
	assert.equal(usage.phaseLabel({ role: 'builder', until: 'build', dispatch: 'fix' }), 'builder fix');
	assert.equal(usage.phaseLabel({ role: 'builder', until: 'ship', dispatch: 'fix' }), 'builder ship');
	assert.equal(usage.phaseLabel({ role: 'builder' }), 'builder');
	assert.equal(usage.phaseLabel({ role: 'reviewer', axis: 'spec', stage: 'find' }), 'reviewer spec');
	assert.equal(usage.phaseLabel({ role: 'reviewer' }), 'reviewer');
	assert.equal(usage.phaseLabel({ role: 'debugger', debugBefore: 1 }), 'debugger');
	assert.equal(usage.phaseLabel({}), 'unknown');
});

test('a bare usage.mjs, or one that starts with a flag, runs report', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-bare-'));
	const bare = cli(dir, []);
	assert.equal(bare.status, 0, bare.stderr);
	assert.equal(bare.stdout, cli(dir, ['report']).stdout);
	const json = cli(dir, ['--json']);
	assert.equal(json.status, 0, json.stderr);
	assert.ok(JSON.parse(json.stdout).settings, 'the report object');
	assert.equal(cli(dir, ['nonsense']).status, 2, 'an unknown subcommand is still a usage mistake');
});
