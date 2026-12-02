import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageShapeError, effectivePct, estimatePerTask, factoryCaps, gateDecision, parseGetUsage, snapshotState } from '../scripts/usage-lib.mjs';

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
	const b = base({ inFlightMachine: 0 });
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
const tickets = (n, cost = 16) => Array.from({ length: n }, () => ({ costUsd: cost }));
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
