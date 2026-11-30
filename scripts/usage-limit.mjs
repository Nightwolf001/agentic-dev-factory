// The Claude usage limit. A pass refused for it (HTTP 429, "You've hit your 5-hour limit · resets 8pm (Africa/Johannesburg)")
// ends after one turn, but only after the doctor, the preflight, a fetch and MCP start-up; on the normal interval that repeats
// every few minutes until the limit resets. So the refused pass leaves a marker in the state folder with the time passes may run
// again, and tick.sh and improve.sh stop at it until then.
//   usage-limit.mjs record --result-file F --state S       set the marker when the claude result JSON shows the limit
//   usage-limit.mjs check --state S [--label pass|improve] exit 10 and print one log line while the marker holds; an expired one is removed
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';

export const MARKER = 'usage-limit.json';
// without a reset time in the message, passes wait this long
const FALLBACK_MS = 60 * 60_000;
// a reset further away than this is a misreading (the longest limit window is a week), and is ignored
const MAX_AHEAD_MS = 8 * 24 * 3600_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function isUsageLimit({ apiErrorStatus = null, text = '' } = {}) {
	if (Number(apiErrorStatus) === 429) return true;
	return /\bhit your\b[^\n]{0,40}\blimit\b|\busage limit reached\b/i.test(String(text ?? ''));
}

// The wall clock of instant t in zone tz, as the UTC instant with the same fields.
function wall(t, tz) {
	const p = {};
	const f = new Intl.DateTimeFormat('en-US', {
		timeZone: tz,
		hourCycle: 'h23',
		year: 'numeric',
		month: 'numeric',
		day: 'numeric',
		hour: 'numeric',
		minute: 'numeric',
		second: 'numeric',
	});
	for (const x of f.formatToParts(new Date(t))) p[x.type] = Number(x.value);
	return { y: p.year, mo: p.month - 1, d: p.day, ms: Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) };
}

// The instant at which the zone's clock shows y-mo-d h:mi. Two rounds settle the offset on a day the clocks change.
function instant(y, mo, d, h, mi, tz) {
	const fields = Date.UTC(y, mo, d, h, mi);
	let t = fields;
	for (let i = 0; i < 2; i++) t = fields - (wall(t, tz).ms - Math.floor(t / 1000) * 1000);
	return t;
}

// When the limit resets, from the message: "resets 8pm (Zone)", "resets 5:50pm (Zone)", "resets Dec 3, 5pm (Zone)" (the next
// occurrence of that wall time in that zone; without a zone, the machine's), or the older "usage limit reached|<epoch>".
// -> Date, or null when the message names no usable time.
export function resetAt(text, now = new Date()) {
	const s = String(text ?? '');
	const n = now.getTime();
	let t = null;
	const epoch = s.match(/usage limit reached\|(\d{10})\b/i);
	if (epoch) t = Number(epoch[1]) * 1000;
	const m =
		!epoch &&
		s.match(
			/\bresets\s+(?:(?:at|on)\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b\.?\s*(?:\(([^)]+)\))?/i,
		);
	if (m) {
		const [, monthName, day, hh, mm = '0', ap, zone] = m;
		const hour = Number(hh);
		const minute = Number(mm);
		if (hour < 1 || hour > 12 || minute > 59) return null;
		const h = (hour % 12) + (ap.toLowerCase() === 'p' ? 12 : 0);
		const tz = zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
		try {
			const today = wall(n, tz);
			if (monthName) {
				const mo = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
				if (mo < 0) return null;
				t = instant(today.y, mo, Number(day), h, minute, tz);
				if (t <= n) t = instant(today.y + 1, mo, Number(day), h, minute, tz);
			} else {
				t = instant(today.y, today.mo, today.d, h, minute, tz);
				// Date.UTC carries day 32 into the next month
				if (t <= n) t = instant(today.y, today.mo, today.d + 1, h, minute, tz);
			}
		} catch {
			return null; // a zone Intl does not know
		}
	}
	if (t === null || !Number.isFinite(t) || t <= n || t - n > MAX_AHEAD_MS) return null;
	return new Date(t);
}

export const cooldownUntil = (text, now = new Date()) => resetAt(text, now) ?? new Date(now.getTime() + FALLBACK_MS);

const markerFile = (stateDir) => path.join(stateDir, MARKER);

// Sets the marker when the claude result JSON shows a usage limit. -> { until } or null
export function recordLimit(res, stateDir, now = new Date()) {
	if (!res || res.is_error !== true || !isUsageLimit({ apiErrorStatus: res.api_error_status, text: res.result })) return null;
	const until = cooldownUntil(res.result, now);
	fs.mkdirSync(stateDir, { recursive: true });
	fs.writeFileSync(markerFile(stateDir), JSON.stringify({ until: until.toISOString(), at: now.toISOString() }) + '\n');
	return { until };
}

// -> { skip: true, until } while the marker is in the future, else { skip: false, removed } (a marker that has expired, or
// cannot be read, is removed: it must never stop passes for good).
export function checkMarker(stateDir, now = new Date()) {
	const f = markerFile(stateDir);
	if (!fs.existsSync(f)) return { skip: false, removed: false };
	let until = NaN;
	try {
		until = Date.parse(JSON.parse(fs.readFileSync(f, 'utf8')).until);
	} catch {
		/* damaged: removed below */
	}
	if (Number.isFinite(until) && until > now.getTime()) return { skip: true, until: new Date(until) };
	fs.rmSync(f, { force: true });
	return { skip: false, removed: true };
}

const short = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
	return out;
}

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	const a = parseArgs(rest);
	if (!a.state) {
		console.error('usage: usage-limit.mjs record --result-file F --state S | check --state S [--label L]');
		process.exit(3);
	}
	if (cmd === 'record') {
		let res = null;
		try {
			res = JSON.parse(fs.readFileSync(a['result-file'], 'utf8'));
		} catch {
			/* no result: nothing to record */
		}
		const set = recordLimit(res, a.state);
		if (set) console.log(`${short(new Date())} usage limit: passes wait until ${short(set.until)}`);
	} else if (cmd === 'check') {
		const c = checkMarker(a.state);
		if (c.skip) {
			console.log(`${short(new Date())} ${a.label || 'pass'} skipped: usage limit until ${short(c.until)}`);
			process.exit(10);
		}
	} else {
		console.error('usage: usage-limit.mjs record --result-file F --state S | check --state S [--label L]');
		process.exit(3);
	}
}
