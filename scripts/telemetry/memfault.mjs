// Memfault, read over its REST API (api.memfault.com) with an Organization Auth Token sent as a bearer token. Read-only: the only
// request is GET .../events, the events of one project, filtered by type, release, cohort and time. From the public API reference
// (docs.memfault.com/api, its OpenAPI file and the events page):
//   - list events: GET /api/v0/organizations/{org}/projects/{project}/events, with `type`, `release` (the software version),
//     `cohort`, `since`, `until`, `page` and `per_page` (at most 100); each event has `type`, `device`, `release`, `captured_date`
//     and `event_info`
//   - a `heartbeat` event carries `event_info.metrics`, where `operational_hours` is one of the core metrics on MCU
//   - a `trace` event carries `event_info.reason` (a reboot reason id: below 0x8000 expected, from 0x8000 unexpected, which Memfault
//     counts as a crash on MCU) and `pc`, `lr`
// What is assumed, not proven against a live project: that `device` is an object with `device_serial` (a plain string is read too),
// that a heartbeat with no `operational_hours` covers one hour (the SDK's default heartbeat interval), and that `reason` is a number
// (a hex string or an object with `value` or `id` is read too).
export const id = 'memfault';
export const SECRET = 'MEMFAULT_ORG_TOKEN';
export const HOST = 'https://api.memfault.com';
const PER_PAGE = 100;

// Reboot reason ids (docs.memfault.com, Reboot reason IDs) -> the class a crash rate is broken down by.
const CLASSES = {
	panic: [0x8000, 0x8001, 0x8004, 0x8008, 0x800a, 0x800b],
	watchdog: [0x8002, 0x8005, 0x8006, 0x800c],
	brownout: [0x8003],
};
export function reasonClass(code) {
	if (!Number.isInteger(code)) return 'unknown';
	if (code < 0x8000) return 'expected';
	for (const [name, ids] of Object.entries(CLASSES)) if (ids.includes(code)) return name;
	// the ARM fault family (bus, memory, usage, hard fault, lockup) is a panic on any core
	if (code >= 0x9100 && code < 0x9500) return 'panic';
	return 'other';
}
const NAMES = {
	unexpected_reset: 0x8000,
	assert: 0x8001,
	brownout: 0x8003,
	nmi: 0x8004,
	hardware_watchdog: 0x8005,
	software_watchdog: 0x8006,
	kernel_panic: 0x8008,
	out_of_memory: 0x800a,
	stack_overflow: 0x800b,
	task_watchdog: 0x800c,
	hard_fault: 0x9400,
};

export function reasonCode(reason) {
	const v = reason && typeof reason === 'object' ? reason.value ?? reason.id ?? reason.code : reason;
	if (Number.isInteger(v)) return v;
	if (typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim())) return Number(v.trim());
	return null;
}

// A crash signature a bug task names: a reboot reason (`task_watchdog`, `0x800C`), a class (`watchdog`, `panic`, `brownout`), or the
// program counter of the crash (`pc:0x400d1234`, from the panic the triage decoded). -> a test on one trace event, or null.
export function signatureMatcher(signature) {
	if (!signature) return null;
	const s = String(signature).trim().toLowerCase();
	const pc = /^pc:(0x[0-9a-f]+)$/.exec(s);
	if (pc) return (info) => reasonCode(info?.pc) === Number(pc[1]);
	if (Object.hasOwn(CLASSES, s)) return (info) => reasonClass(reasonCode(info?.reason)) === s;
	const code = Object.hasOwn(NAMES, s) ? NAMES[s] : /^(0x[0-9a-f]+|\d+)$/.test(s) ? Number(s) : null;
	if (code == null) throw new Error(`signature ${signature} is not a reboot reason, a class (panic, watchdog, brownout) or pc:0x...`);
	return (info) => reasonCode(info?.reason) === code;
}

const deviceOf = (e) => (typeof e?.device === 'string' ? e.device : e?.device?.device_serial ?? e?.device?.id ?? null);

// Every page of one event type in one window, up to `budget` events. -> { events, truncated }
async function listEvents({ fetch, token, org, project, type, release, cohort, since, until, budget }) {
	const events = [];
	for (let page = 1; events.length < budget; page++) {
		const q = new URLSearchParams({ type, since, until, page: String(page), per_page: String(PER_PAGE) });
		if (release) q.append('release', release);
		if (cohort) q.append('cohort', cohort);
		const url = `${HOST}/api/v0/organizations/${encodeURIComponent(org)}/projects/${encodeURIComponent(project)}/events?${q}`;
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
			signal: AbortSignal.timeout(30000),
		});
		// the status only: a body could repeat what was sent
		if (!res.ok) throw new Error(`Memfault answered HTTP ${res.status} for the ${type} events of ${org}/${project}`);
		const body = await res.json();
		const data = Array.isArray(body?.data) ? body.data : [];
		events.push(...data);
		if (data.length < PER_PAGE) return { events: events.slice(0, budget), truncated: false };
	}
	return { events: events.slice(0, budget), truncated: true };
}

// One window's aggregates. Device identifiers are counted in memory and never returned.
export async function fetchWindow({ fetch, token, project, cohort = null, release = null, since, until, signature = null, maxEvents = 20000 }) {
	const [org, proj] = String(project ?? '').split('/');
	if (!org || !proj) throw new Error('telemetry.device.project must be <organization>/<project>, the two slugs of the Memfault project');
	const match = signatureMatcher(signature);
	const common = { fetch, token, org, project: proj, release, cohort, since, until };
	const beats = await listEvents({ ...common, type: 'heartbeat', budget: maxEvents });
	const traces = await listEvents({ ...common, type: 'trace', budget: maxEvents });
	const devices = new Set();
	let hours = 0;
	let estimated = 0;
	for (const e of beats.events) {
		const d = deviceOf(e);
		if (d) devices.add(d);
		const h = e?.event_info?.metrics?.operational_hours;
		if (typeof h === 'number' && Number.isFinite(h) && h >= 0) hours += h;
		else {
			hours += 1;
			estimated++;
		}
	}
	const reboots = { panic: 0, watchdog: 0, brownout: 0, other: 0, expected: 0, unknown: 0 };
	let crashes = 0;
	let signatureCount = match ? 0 : null;
	for (const e of traces.events) {
		const d = deviceOf(e);
		if (d) devices.add(d);
		const cls = reasonClass(reasonCode(e?.event_info?.reason));
		reboots[cls]++;
		if (cls !== 'expected' && cls !== 'unknown') crashes++;
		if (match && match(e?.event_info)) signatureCount++;
	}
	return {
		since,
		until,
		release,
		devices: devices.size,
		hours: Math.round(hours * 100) / 100,
		hoursEstimated: estimated,
		crashes,
		reboots,
		signatureCount,
		events: beats.events.length + traces.events.length,
		truncated: beats.truncated || traces.truncated,
	};
}

// The hand-run doctor's live check: one page of one cohort proves the token and the project.
export async function probe({ fetch, token, project }) {
	const [org, proj] = String(project ?? '').split('/');
	const url = `${HOST}/api/v0/organizations/${encodeURIComponent(org)}/projects/${encodeURIComponent(proj)}/cohorts?per_page=1`;
	const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
	return { ok: res.ok, status: res.status };
}
