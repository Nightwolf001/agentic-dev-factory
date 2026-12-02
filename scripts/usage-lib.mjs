// Pure usage policy: parse a get_usage response, work out the limits the factory may reach, estimate one
// task's use of them and decide how many new tasks a pass may start. No I/O and no clock: callers pass `now`.

const WEEK_MS = 7 * 24 * 3600 * 1000;
const MIN_PER_TASK_PCT = 0.1;
const MIN_SAMPLES = 5;
const MAX_SAMPLES = 20;
const LEARNED_FLOOR = 0.25;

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
	for (const l of limits) {
		if (!l || l.kind !== 'weekly_scoped' || !isNum(l.percent)) continue;
		snap.scoped.push({
			kind: l.kind,
			label: typeof l.label === 'string' ? l.label : null,
			pct: l.percent,
			resetsAt: isoOf(l.resets_at, 'limits[]'),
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
// above its start is only seen in the window's reset time: when the record has both (`resetsKeys`), they must be equal. Old records
// without them keep the `end >= start` rule.
function learnedRatio(passes, startKey, endKey, resetsKeys = null) {
	const ratios = [];
	for (const p of passes) {
		const start = p?.[startKey];
		const end = p?.[endKey];
		if (!isNum(start) || !isNum(end) || end < start || !isNum(p.costUsd) || p.costUsd <= 0) continue;
		const [r0, r1] = resetsKeys ? [p[resetsKeys[0]], p[resetsKeys[1]]] : [];
		if (Number.isFinite(Date.parse(r0)) && Number.isFinite(Date.parse(r1)) && Date.parse(r0) !== Date.parse(r1)) continue;
		ratios.push((end - start) / p.costUsd);
	}
	return ratios.slice(-MAX_SAMPLES);
}

// One task's use of each limit: the median percent per dollar of the last passes, times the median task cost.
export function estimatePerTask(passes, tasks, defaults) {
	const costs = (tasks || []).map((t) => t?.costUsd).filter((c) => isNum(c) && c > 0);
	const ticketCost = median(costs);
	const list = Array.isArray(passes) ? passes : [];
	const r5h = learnedRatio(list, 'usage5hStart', 'usage5hEnd', ['usage5hResetsAtStart', 'usage5hResetsAtEnd']);
	const rWeek = learnedRatio(list, 'usageWeekStart', 'usageWeekEnd');
	// A learned figure is never below a quarter of its default: a run of cheap passes must not open unlimited slots.
	const learn = (ratios, fallback) =>
		ratios.length >= MIN_SAMPLES && ticketCost ? Math.max(median(ratios) * ticketCost, fallback * LEARNED_FLOOR) : fallback;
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
export function gateDecision({ snap, state, caps, perTask, inFlightMachine, inFlightRepo, maxConcurrent, now }) {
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
