// Device telemetry for post-merge validation of firmware: crash and reboot rates from a device source (telemetry.device.source,
// one file under scripts/telemetry/), compared before and after the release that carries the merge. Sentry and Axiom are read through
// their MCP servers; a fleet of devices reports elsewhere, so this script is the one reader of that source, and its token never
// reaches a session: a scheduled pass drops it from its environment (runtime.sh), the pass sandbox runs this script outside it, and
// it reads the token from the state folder's .env.local itself.
//
//   device-telemetry.mjs fetch --worktree DIR --version V --since ISO [--previous V] [--until ISO] [--signature S]
//       reads both windows and keeps their aggregates in DIR/.dev-factory/telemetry/device.json (counts only, nothing raw)
//   device-telemetry.mjs decide --worktree DIR
//       the verdict on that file, offline: exit 0 pass, 1 fail, 3 inconclusive (the debugger's red-capable loop)
//   device-telemetry.mjs token                          exit 0 when the token of the configured source is there (never prints it)
//   device-telemetry.mjs doctor [--live] [--lenient]    doctor lines; --live makes one small read (a hand-run doctor only)
//
// The windows: after is [since, since + windowDays] (cut at --until or now) on the release --version names; before is the same length
// just before `since`, on --previous when given, else on every release the cohort ran then.
import fs from 'node:fs';
import path from 'node:path';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { redactText } from './scrub-lib.mjs';
import { machineDir, parseEnvText, stateDir } from './state-env.mjs';
import { SOURCES } from './telemetry/index.mjs';

export class TelemetryError extends Error {}

export const EXIT = { pass: 0, fail: 1, inconclusive: 3 };
export const snapshotFile = (worktree) => path.join(worktree, '.dev-factory', 'telemetry', 'device.json');

// The settings in effect, with the defaults of config.json filled in by the layers.
export function settings(cfg) {
	const g = (k) => get(`telemetry.device.${k}`, { config: cfg });
	const maxDays = get('telemetry.maxWindowDays', { config: cfg }) ?? 14;
	return {
		source: g('source') ?? null,
		project: g('project') ?? null,
		cohort: g('cohort') ?? null,
		crashRateThreshold: g('crashRateThreshold') ?? 0.25,
		crashRateFloor: g('crashRateFloor') ?? 1,
		minDevices: g('minDevices') ?? 20,
		minHours: g('minHours') ?? 200,
		// never longer than any telemetry read may span
		windowDays: Math.min(g('windowDays') ?? 7, maxDays),
		maxEvents: g('maxEvents') ?? 20000,
	};
}

// The value of the source's token: the environment of a person at the keyboard first, else the state folder's .env.local, else the
// machine folder's. Only the fetch request carries it.
export function readSecret(name, env = process.env) {
	if (env[name]) return env[name];
	for (const dir of new Set([stateDir(env), machineDir(env)])) {
		try {
			const v = parseEnvText(fs.readFileSync(path.join(dir, '.env.local'), 'utf8')).get(name);
			if (v) return v;
		} catch {
			// no file there
		}
	}
	return null;
}

export function sourceOf(name) {
	const s = SOURCES[name];
	if (!s)
		throw new TelemetryError(
			`telemetry.device.source ${name ?? 'is not set'}${name ? ' is not a device source' : ''} (one of ${Object.keys(SOURCES).join(', ')})`,
		);
	return s;
}

const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
// -> { before: {since, until}, after: {since, until} } as ISO strings
export function windows({ since, until = null, windowDays, now = new Date() }) {
	if (!ISO.test(String(since)) || !Number.isFinite(Date.parse(since)))
		throw new TelemetryError('--since must be an ISO date or time: when the release went out');
	if (until != null && (!ISO.test(String(until)) || !Number.isFinite(Date.parse(until))))
		throw new TelemetryError('--until must be an ISO date or time');
	const start = Date.parse(since);
	const span = windowDays * 86400_000;
	const end = Math.min(start + span, until == null ? now.getTime() : Date.parse(until), now.getTime());
	if (end <= start) throw new TelemetryError('the release is in the future or --until is before --since: there is no window after it');
	const iso = (t) => new Date(t).toISOString();
	return { before: { since: iso(start - (end - start)), until: iso(start) }, after: { since: iso(start), until: iso(end) } };
}

// Crashes per 1000 device-hours; null without exposure.
export const rate = (crashes, hours) => (hours > 0 ? Math.round((crashes / hours) * 1000 * 1000) / 1000 : null);

// The verdict on two windows. Pure.
//   inconclusive: either window is truncated, or the after window (and, for the rate, the before window) has fewer than minDevices
//                 devices or minHours device-hours: too little data is never a pass
//   fail:         the named signature still occurs after the release (more than signatureMax times), or the after crash rate is above
//                 the before rate by more than crashRateThreshold (relative) and by at least crashRateFloor (absolute, per 1000 hours)
//   pass:         otherwise; with a signature and too little before data, the signature's absence alone decides
export function decide({ before, after, signature = null, signatureMax = 0, opts }) {
	const { crashRateThreshold, crashRateFloor, minDevices, minHours } = opts;
	const r = { before: rate(before.crashes, before.hours), after: rate(after.crashes, after.hours) };
	const small = (w) => w.devices < minDevices || w.hours < minHours;
	const out = (verdict, why) => ({ verdict, why, rates: r });
	if (before.truncated || after.truncated)
		return out('inconclusive', 'a window held more events than telemetry.device.maxEvents; narrow the cohort or raise the limit');
	if (small(after))
		return out(
			'inconclusive',
			`after the release: ${after.devices} devices, ${after.hours} device-hours; at least ${minDevices} devices and ${minHours} hours are needed`,
		);
	if (signature && after.signatureCount > signatureMax)
		return out('fail', `signature ${signature} occurred ${after.signatureCount} times after the release (allowed ${signatureMax})`);
	if (small(before)) {
		if (signature) return out('pass', `signature ${signature} did not occur after the release; too little data before it to compare crash rates`);
		return out(
			'inconclusive',
			`before the release: ${before.devices} devices, ${before.hours} device-hours; at least ${minDevices} devices and ${minHours} hours are needed`,
		);
	}
	const [b, a] = [r.before ?? 0, r.after ?? 0];
	if (a > b * (1 + crashRateThreshold) && a - b >= crashRateFloor)
		return out(
			'fail',
			`crash rate rose from ${r.before} to ${r.after} per 1000 device-hours (more than ${Math.round(crashRateThreshold * 100)}% and at least ${crashRateFloor})`,
		);
	return out(
		'pass',
		`crash rate ${r.before} before, ${r.after} after per 1000 device-hours${signature ? `; signature ${signature} did not occur after the release` : ''}`,
	);
}

// The aggregates as lines a person reads and a record cites. Counts only.
export function describe(snap, verdict) {
	const w = (name, x) =>
		`${name}: ${x.release ?? 'any release'}, ${x.since} to ${x.until}: ${x.devices} devices, ${x.hours} device-hours${x.hoursEstimated ? ` (${x.hoursEstimated} heartbeats without operational_hours counted as 1 hour)` : ''}, ${x.crashes} crashes (rate ${rate(x.crashes, x.hours) ?? 'n/a'} per 1000 device-hours); reboots panic ${x.reboots.panic}, watchdog ${x.reboots.watchdog}, brownout ${x.reboots.brownout}, other ${x.reboots.other}, expected ${x.reboots.expected}${x.signatureCount != null ? `; signature ${x.signatureCount}` : ''}${x.truncated ? '; truncated' : ''}`;
	return [
		`${snap.source} ${snap.project}${snap.cohort ? ` cohort ${snap.cohort}` : ''}, version ${snap.version}${snap.signature ? `, signature ${snap.signature}` : ''}`,
		w('before', snap.windows.before),
		w('after', snap.windows.after),
		...(verdict ? [`verdict: ${verdict.verdict}: ${verdict.why}`] : []),
	].join('\n');
}

const VERSION = /^[\w.+-]{1,80}$/;
const SIGNATURE = /^(pc:0x[0-9a-fA-F]{1,16}|[\w]{1,40})$/;

// A worktree of a run: the snapshot goes into its run state and nowhere else.
function runWorktree(worktree) {
	if (!worktree) throw new TelemetryError('--worktree is required: the run worktree whose .dev-factory/ keeps the result');
	const dir = path.resolve(worktree);
	if (!fs.existsSync(path.join(dir, '.dev-factory', 'run.json')))
		throw new TelemetryError(`${dir} has no .dev-factory/run.json: give the worktree of the validation run`);
	return dir;
}

export async function fetchBoth({
	worktree,
	version,
	previous = null,
	since,
	until = null,
	signature = null,
	cfg,
	env = process.env,
	fetch = globalThis.fetch,
	now = new Date(),
}) {
	const dir = runWorktree(worktree);
	const config = cfg ?? load(undefined, { from: dir });
	const s = settings(config);
	const src = sourceOf(s.source);
	if (!s.project) throw new TelemetryError('telemetry.device.project is not set: the device project to read');
	if (!VERSION.test(String(version ?? '')))
		throw new TelemetryError('--version must be the software version the release reports (letters, digits, . _ + -)');
	if (previous != null && !VERSION.test(String(previous))) throw new TelemetryError('--previous must be a software version');
	if (signature != null && !SIGNATURE.test(String(signature))) throw new TelemetryError('--signature must be a reboot reason, a class or pc:0x...');
	const token = readSecret(src.SECRET, env);
	if (!token) throw new TelemetryError(`${src.SECRET} is not set: store it with dev-factory settings set secret:${src.SECRET}`);
	const win = windows({ since, until, windowDays: s.windowDays, now });
	const common = { fetch, token, project: s.project, cohort: s.cohort, signature, maxEvents: s.maxEvents };
	let before;
	let after;
	try {
		before = await src.fetchWindow({ ...common, release: previous, ...win.before });
		after = await src.fetchWindow({ ...common, release: version, ...win.after });
	} catch (e) {
		// whatever a failure says, the token is not in it
		throw new TelemetryError(redactText(String(e?.message ?? e), { secrets: [token] }).text);
	}
	const snap = {
		source: s.source,
		project: s.project,
		cohort: s.cohort,
		version,
		previous,
		signature,
		windows: { before, after },
		fetchedAt: now.toISOString(),
	};
	const file = snapshotFile(dir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(snap, null, 2) + '\n');
	return { file, snap, token };
}

export function decideFile({ worktree, cfg }) {
	const dir = runWorktree(worktree);
	const file = snapshotFile(dir);
	if (!fs.existsSync(file)) throw new TelemetryError(`no ${file}: run device-telemetry.mjs fetch first`);
	const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
	const opts = settings(cfg ?? load(undefined, { from: dir }));
	const verdict = decide({ before: snap.windows.before, after: snap.windows.after, signature: snap.signature, opts });
	return { snap, verdict };
}

// -> doctor lines ('ok ...', 'warn ...', 'FAIL ...'); none when no device source is set.
export async function doctorLines({ cfg, env = process.env, live = false, lenient = false, fetch = globalThis.fetch }) {
	const s = settings(cfg);
	if (!s.source) return [];
	const bad = lenient ? 'warn' : 'FAIL';
	let src;
	try {
		src = sourceOf(s.source);
	} catch (e) {
		return [`FAIL ${e.message}`];
	}
	const lines = [];
	if (!s.project) lines.push(`${bad} telemetry.device.project is not set: post-merge validation cannot read ${s.source}`);
	const token = readSecret(src.SECRET, env);
	if (!token) {
		lines.push(`${bad} ${src.SECRET} not set: post-merge validation cannot read ${s.source} (dev-factory settings set secret:${src.SECRET})`);
		return lines;
	}
	lines.push(`ok ${src.SECRET} set (telemetry.device.source ${s.source})`);
	if (live && s.project) {
		try {
			const r = await src.probe({ fetch, token, project: s.project });
			lines.push(
				r.ok
					? `ok ${s.source} answers for ${s.project}`
					: `${bad} ${s.source} refused ${s.project} with HTTP ${r.status}: check the token and telemetry.device.project`,
			);
		} catch (e) {
			lines.push(`warn ${s.source} could not be reached (${redactText(String(e?.message ?? e), { secrets: [token] }).text})`);
		}
	}
	return lines;
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const cmd = argv[0];
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	let token = null;
	const say = (t) => console.log(token ? redactText(t, { secrets: [token] }).text : t);
	try {
		if (cmd === 'fetch') {
			const r = await fetchBoth({
				worktree: val('worktree'),
				version: val('version'),
				previous: val('previous') ?? null,
				since: val('since'),
				until: val('until') ?? null,
				signature: val('signature') ?? null,
			});
			token = r.token;
			say(`${describe(r.snap)}\nkept in ${r.file}; decide with device-telemetry.mjs decide --worktree <worktree>`);
		} else if (cmd === 'decide') {
			const { snap, verdict } = decideFile({ worktree: val('worktree') });
			say(describe(snap, verdict));
			process.exitCode = EXIT[verdict.verdict];
		} else if (cmd === 'token') {
			const s = settings(load());
			const src = sourceOf(s.source);
			const has = Boolean(readSecret(src.SECRET));
			console.log(`${src.SECRET} is ${has ? '' : 'not '}set`);
			process.exitCode = has ? 0 : 1;
		} else if (cmd === 'doctor') {
			let cfg;
			try {
				cfg = load();
			} catch {
				process.exit(0); // an unreadable configuration is the config check's to report
			}
			for (const l of await doctorLines({ cfg, live: argv.includes('--live'), lenient: argv.includes('--lenient') })) console.log(l);
		} else {
			console.error(
				'usage: device-telemetry.mjs fetch --worktree DIR --version V --since ISO [--previous V] [--until ISO] [--signature S] | decide --worktree DIR | token | doctor [--live] [--lenient]',
			);
			process.exitCode = 2;
		}
	} catch (e) {
		console.error(`device-telemetry: ${token ? redactText(String(e.message), { secrets: [token] }).text : e.message}`);
		process.exitCode = 2;
	}
}
