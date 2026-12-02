// Pure usage policy: parse a get_usage response, work out the limits the factory may reach, estimate one
// task's use of them and decide how many new tasks a pass may start. No I/O and no clock: callers pass `now`.

const WEEK_MS = 7 * 24 * 3600 * 1000;
const MIN_PER_TASK_PCT = 0.1;
const MIN_SAMPLES = 5;
const MAX_SAMPLES = 20;
const LEARNED_FLOOR = 0.25;
const LEARNED_CEILING = 3;
const SAME_RESET_MS = 5 * 60000;
export const TRICKLE_REASON = 'usage: trickle (estimate exceeds headroom)';

export class UsageShapeError extends Error {
	constructor(message) {
		super(message);
		this.name = 'UsageShapeError';
	}
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function isoOf(value, where) {
	const t = typeof value === 'string' ? Date.parse(value) : NaN;
	if (!Number.isFinite(t)) throw new UsageShapeError(`${where}.resets_at is not a date`);
	return new Date(t).toISOString();
}

function parseWindow(win, where) {
	if (!win || typeof win !== 'object' || !isNum(win.utilization)) throw new UsageShapeError(`${where}.utilization is not a number`);
	return { pct: win.utilization, resetsAt: isoOf(win.resets_at, where) };
}

// The get_usage response: `utilization` is a percent from 0 to 100, `resets_at` an ISO string.
export function parseGetUsage(response, now) {
	if (!response || typeof response !== 'object') throw new UsageShapeError('get_usage returned no object');
	const limits = Array.isArray(response.limits) ? response.limits : [];
	const snap = {
		fetchedAt: now.toISOString(),
		source: 'get_usage',
		subscription: typeof response.subscription_type === 'string' ? response.subscription_type : null,
		fiveHour: null,
		week: null,
		scoped: [],
		activeLimit: limits.find((l) => l && l.is_active && typeof l.kind === 'string')?.kind ?? null,
		throttle: null,
		error: null,
		errorAt: null,
	};
	if (response.rate_limits_available === false) return snap;
	const rl = response.rate_limits;
	if (!rl || typeof rl !== 'object') throw new UsageShapeError('rate_limits is missing');
	snap.fiveHour = parseWindow(rl.five_hour, 'rate_limits.five_hour');
	if (rl.seven_day != null) snap.week = parseWindow(rl.seven_day, 'rate_limits.seven_day');
	// a scoped row that does not parse (no percent, no reset date) is skipped: one odd row must not cost the whole snapshot
	for (const l of limits) {
		if (!l || l.kind !== 'weekly_scoped' || !isNum(l.percent)) continue;
		const t = typeof l.resets_at === 'string' ? Date.parse(l.resets_at) : NaN;
		if (!Number.isFinite(t)) continue;
		snap.scoped.push({
			kind: l.kind,
			label: typeof l.label === 'string' ? l.label : null,
			...(typeof l.model === 'string' ? { model: l.model } : {}),
			pct: l.percent,
			resetsAt: new Date(t).toISOString(),
		});
	}
	return snap;
}

// fresh: younger than 3 polls; stale: older; unknown: nothing usable (no snapshot, or no rate limits in it).
export function snapshotState(snap, now, pollMinutes) {
	if (!snap || !snap.fiveHour || !snap.week) return 'unknown';
	const at = Date.parse(snap.fetchedAt);
	if (!Number.isFinite(at)) return 'unknown';
	return now.getTime() - at <= 3 * pollMinutes * 60000 ? 'fresh' : 'stale';
}

// A window that has reset since the snapshot counts as empty.
export function effectivePct(win, now) {
	if (!win) return 0;
	return Date.parse(win.resetsAt) <= now.getTime() ? 0 : win.pct;
}

// The most of each limit the factory may reach. Even mode follows a pace line across the week.
export function factoryCaps({ share, mode, week, now }) {
	let capWeek = share;
	if (mode === 'even' && week && Number.isFinite(Date.parse(week.resetsAt))) {
		const elapsed = (now.getTime() - (Date.parse(week.resetsAt) - WEEK_MS)) / WEEK_MS;
		capWeek = share * Math.min(1, Math.max(0, elapsed));
	}
	return { cap5h: share, capWeek };
}

const median = (values) => {
	const s = [...values].sort((a, b) => a - b);
	if (!s.length) return null;
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// A pass whose start and end sit in one window shows a rise; a fall means the window reset in between. A reset that the pass still ended
// above its start is only seen in the window's reset time: when the record has both (`resetsKeys`), they must be within 5 minutes of each
// other (the account reports a window's reset time with some jitter). Old records without them keep the `end >= start` rule.
function learnedRatio(passes, startKey, endKey, resetsKeys = null) {
	const ratios = [];
	for (const p of passes) {
		const start = p?.[startKey];
		const end = p?.[endKey];
		if (!isNum(start) || !isNum(end) || end < start || !isNum(p.costUsd) || p.costUsd <= 0) continue;
		const [r0, r1] = resetsKeys ? [p[resetsKeys[0]], p[resetsKeys[1]]] : [];
		if (Number.isFinite(Date.parse(r0)) && Number.isFinite(Date.parse(r1)) && Math.abs(Date.parse(r0) - Date.parse(r1)) > SAME_RESET_MS) continue;
		ratios.push((end - start) / p.costUsd);
	}
	return ratios.slice(-MAX_SAMPLES);
}

// What each task cost: its usage records summed per task (per repository and key), over every pass it ran in. The orchestrator and the
// reconcile records carry no key. A ticket record's own costUsd is not read: it is written inside the pass, before that pass is ingested.
function taskCosts(records) {
	const by = new Map();
	for (const r of records || []) {
		if (r?.type !== 'usage' || !r.key || r.role === 'unattributed' || r.role === 'orchestrator' || !isNum(r.costEquivUsd)) continue;
		const k = `${r.repo ?? ''}\0${r.key}`;
		by.set(k, (by.get(k) ?? 0) + r.costEquivUsd);
	}
	return [...by.values()].filter((c) => c > 0);
}

// One task's use of each limit: the median percent per dollar of the last passes, times the median task cost (from the usage records).
// A learned figure stays between a quarter of its starting estimate and the smaller of three times that estimate and the factory share
// (`defaults.share`), so one odd run of passes can neither open unlimited slots nor shut the factory out for good.
export function estimatePerTask(passes, usageRecords, defaults) {
	const ticketCost = median(taskCosts(usageRecords));
	const list = Array.isArray(passes) ? passes : [];
	const r5h = learnedRatio(list, 'usage5hStart', 'usage5hEnd', ['usage5hResetsAtStart', 'usage5hResetsAtEnd']);
	const rWeek = learnedRatio(list, 'usageWeekStart', 'usageWeekEnd');
	// A learned figure is never below a quarter of its default: a run of cheap passes must not open unlimited slots.
	const ceiling = (fallback) => Math.min(fallback * LEARNED_CEILING, isNum(defaults.share) && defaults.share > 0 ? defaults.share : Infinity);
	const learn = (ratios, fallback) =>
		ratios.length >= MIN_SAMPLES && ticketCost
			? Math.min(Math.max(median(ratios) * ticketCost, fallback * LEARNED_FLOOR), ceiling(fallback))
			: fallback;
	return {
		perTask5h: learn(r5h, defaults.pct5h),
		perTaskWeek: learn(rWeek, defaults.pctWeek),
		samples: r5h.length,
		learned: r5h.length >= MIN_SAMPLES && Boolean(ticketCost),
	};
}

const fmtPct = (n) => String(Number(n.toFixed(1)));
const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const earliest = (isos) => isos.filter((i) => Number.isFinite(Date.parse(i))).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

// How many new tasks this pass may start now. `inFlightMachine` and `inFlightRepo` are tasks with an agent running now.
// `trickle` false (the improvement scan, which needs twice a task's headroom) never takes the one-task trickle below.
export function gateDecision({ snap, state, caps, perTask, inFlightMachine, inFlightRepo, maxConcurrent, now, trickle = true }) {
	const repoRoom = Math.max(0, maxConcurrent - inFlightRepo);
	const done = (start, slots, st, reason, nextCheckAt = null) => ({ start, slots, state: st, reason, nextCheckAt });
	// Nothing usable to size from: one task on the whole machine, as long as this repository has room for it.
	const blind = (st) => {
		const slots = inFlightMachine === 0 ? Math.min(1, repoRoom) : 0;
		return done(slots > 0, slots, st, st === 'stale' ? 'usage unknown (snapshot stale)' : 'usage unknown', null);
	};

	const throttle = snap?.throttle;
	if (throttle?.status === 'rejected' && Date.parse(throttle.resetsAt) > now.getTime()) {
		return done(false, 0, state, `deferred until ${fmtTime(throttle.resetsAt)} (usage limit reached)`, new Date(throttle.resetsAt).toISOString());
	}

	if (state === 'unknown' || state === 'stale' || !snap?.fiveHour || !snap?.week) {
		return blind(state === 'stale' ? 'stale' : 'unknown');
	}

	const per5h = Math.max(perTask.perTask5h, MIN_PER_TASK_PCT);
	const perWeek = Math.max(perTask.perTaskWeek, MIN_PER_TASK_PCT);
	const pace = caps.capWeek < caps.cap5h;
	const windows = [
		{ name: '5h', pct: effectivePct(snap.fiveHour, now), cap: caps.cap5h, per: per5h, resetsAt: snap.fiveHour.resetsAt, pace: false },
		{ name: 'week', pct: effectivePct(snap.week, now), cap: caps.capWeek, per: perWeek, resetsAt: snap.week.resetsAt, pace },
		...(snap.scoped || []).map((s) => ({
			name: s.label ? `week (${s.label})` : 'week (scoped)',
			pct: effectivePct(s, now),
			cap: caps.capWeek,
			per: perWeek,
			resetsAt: s.resetsAt,
			pace,
		})),
	].map((w) => ({ ...w, remaining: w.cap - w.pct, fit: Math.floor((w.cap - w.pct) / w.per) }));

	const machineFit = Math.min(...windows.map((w) => w.fit));
	// A figure that is not a finite number (a bad estimate, a cap that did not parse) sizes nothing: treat it as blind, never as NaN slots.
	if (!Number.isFinite(machineFit) || !windows.every((w) => [w.pct, w.cap, w.per, w.fit].every(Number.isFinite))) return blind('unknown');
	if (machineFit <= 0) {
		const limiting = windows.filter((w) => w.fit <= 0);
		// The estimate is larger than what is left, but every window is still below its cap and nothing runs anywhere: one task, so the
		// ledger keeps learning and an estimate that is too high cannot stop the factory for good. (A rejected throttle returned above.)
		if (trickle && inFlightMachine === 0 && repoRoom > 0 && limiting.every((w) => w.remaining > 0)) return done(true, 1, state, TRICKLE_REASON);
		const over = limiting.filter((w) => w.remaining <= 0);
		const prefix = over.some((w) => w.pace) ? 'ahead of pace' : over.length ? 'factory share used' : 'less than one task of headroom';
		const detail = limiting.map((w) => `${w.name} ${fmtPct(w.pct)}% / ${fmtPct(w.cap)}%`).join(', ');
		const next = earliest(limiting.map((w) => w.resetsAt));
		return done(false, 0, state, `${prefix}: ${detail}${next ? `, resets ${fmtTime(next)}` : ''}`, next);
	}

	const slots = Math.max(0, Math.min(machineFit - inFlightMachine, repoRoom));
	if (slots === 0) {
		const why =
			repoRoom === 0 ? `repository at its limit of ${maxConcurrent}` : `${inFlightMachine} in flight on this machine, room for ${machineFit}`;
		return done(false, 0, state, `no free slot: ${why}`);
	}
	return done(true, slots, state, `room for ${slots} new task${slots === 1 ? '' : 's'}`);
}
