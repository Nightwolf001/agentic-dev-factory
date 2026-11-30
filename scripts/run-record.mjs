// One JSON line per ticket pass in ~/.dev-factory/runs/runs.jsonl, the input of /dev-factory:improve.
//   run-record.mjs ticket --worktree W [--env E] [--cost USD] [--duration S] [--outcome O]
//   run-record.mjs pass --result-file F --started ISO [--exit N]   (session cost from the claude result JSON)
//   run-record.mjs learnings --worktree W --key K       index the ticket's short learnings for later builds
//   run-record.mjs preload --text-file F                the few learnings that match the paths a ticket mentions
//   run-record.mjs clusters [--since ISO] [--min N]                recurring causes, as JSON
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listRecords } from './debug-lib.mjs';
import { isMain } from './is-main.mjs';
import { learningRequired, parseLearnings, preload } from './learnings-lib.mjs';
import { redactText } from './scrub-lib.mjs';
import { isUsageLimit, resetAt } from './usage-limit.mjs';

export const learningsIndex = () => path.join(path.dirname(path.dirname(runsFile())), 'learnings.jsonl');
export const runsFile = () => path.join(process.env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'), 'runs', 'runs.jsonl');

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};

export function buildTicketRecord({ worktree, env = null, costUsd = null, durationS = null, outcome = null, now = new Date() }) {
	const dir = path.join(worktree, '.dev-factory');
	const run = readJson(path.join(dir, 'run.json')) ?? {};
	const reviewDir = path.join(dir, 'review');
	const reviews = fs.existsSync(reviewDir)
		? fs
				.readdirSync(reviewDir)
				.filter((f) => f.endsWith('.json'))
				.map((f) => readJson(path.join(reviewDir, f)))
				.filter(Boolean)
		: [];
	const qaDir = path.join(dir, 'qa');
	const qaRuns = fs.existsSync(qaDir) ? fs.readdirSync(qaDir).filter((f) => /^run-\d+\.json$/.test(f)).length : 0;
	const debug = listRecords(worktree);
	const blocked = readJson(path.join(dir, 'blocked.json'));
	const has = (f) => fs.existsSync(path.join(dir, f));
	const phases = ['environment', has('build.done') && 'build', qaRuns && 'qa', reviews.length && 'review', has('ship.done') && 'ship'].filter(
		Boolean,
	);
	const counts = reviews.map((r) => r.counts);
	return {
		type: 'ticket',
		at: now.toISOString(),
		key: run.key ?? null,
		kind: run.kind ?? null,
		environment: env,
		phases,
		reviewRounds: new Set(reviews.map((r) => r.head)).size,
		reviewHigh: counts.reduce((n, c) => n + (c.critical ?? 0) + (c.high ?? 0), 0),
		reviewAxes: [...new Set(reviews.map((r) => r.axis))],
		qaAttempts: qaRuns,
		debugRounds: debug.filter((d) => d.trigger !== 'validate').length,
		fingerprints: debug.map((d) => d.fingerprint),
		blockedReason: blocked?.reason ?? null,
		learningRequired: learningRequired({ debugRounds: debug.length, reviewCounts: counts }),
		costUsd,
		durationS,
		outcome: outcome ?? (blocked ? 'blocked' : has('ship.done') ? 'shipped' : 'incomplete'),
	};
}

// One scheduled pass. `duration_ms` in claude's result covers only the last session, so a pass that resumed or ran several
// looked short: `wallMs` is the clock time from the start of the pass to its end. `subtype` says how it ended (success,
// error_max_turns, error_during_execution, ...), but a session refused on its first request (the usage limit, HTTP 429) still
// ends as `success`: `isError`, `apiErrorStatus` and `error`, the first 200 characters of what it said (scrubbed), keep the cause.
export function passRecord(res, { started = null, exit = 0, now = new Date() } = {}) {
	const t0 = Date.parse(started ?? '');
	const text = String(res.result ?? '');
	return {
		type: 'pass',
		at: now.toISOString(),
		startedAt: started,
		exit: Number(exit ?? 0),
		costUsd: res.total_cost_usd ?? null,
		durationMs: res.duration_ms ?? null,
		wallMs: Number.isFinite(t0) ? Math.max(0, now.getTime() - t0) : null,
		subtype: res.subtype ?? null,
		turns: res.num_turns ?? null,
		isError: typeof res.is_error === 'boolean' ? res.is_error : null,
		apiErrorStatus: res.api_error_status ?? null,
		error: res.is_error === true && text.trim() ? redactText(text.slice(0, 2000)).text.replace(/\s+/g, ' ').trim().slice(0, 200) : null,
		result:
			text
				.split('\n')
				.filter((l) => l.startsWith('tick:'))
				.pop() ?? null,
	};
}

export function append(record, file = runsFile()) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, JSON.stringify(record) + '\n');
	return record;
}

// Adds learnings to the index, except the ones it already holds (the same ticket, scope and text): running the command again for a
// ticket must not repeat them. -> { indexed, skipped }
export function indexLearnings(file, rows) {
	const have = new Set();
	if (fs.existsSync(file))
		for (const l of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
			try {
				const r = JSON.parse(l);
				have.add(`${r.key}\0${r.scope}\0${r.text}`);
			} catch {
				/* a damaged line holds nothing */
			}
		}
	const fresh = rows.filter((r) => !have.has(`${r.key}\0${r.scope}\0${r.text}`));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	for (const r of fresh) fs.appendFileSync(file, JSON.stringify(r) + '\n');
	return { indexed: fresh.length, skipped: rows.length - fresh.length };
}

export function readRuns(file = runsFile(), since = null) {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null; // a line cut short by a crash is skipped, not fatal for every later reading
			}
		})
		.filter((r) => r && (!since || r.at > since));
}

const norm = (s) => s.toLowerCase().replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 120);

// Causes that recur across different tickets: same debug fingerprint, same blocked reason, same
// outcome of a repeated review High, or a repeated environment failure. Passes refused by the Claude usage limit have no
// ticket: they count by distinct limit window (the reset time their message names, else the hour they ended in).
export function clusters(records, min = 2) {
	const groups = new Map();
	const add = (kind, key, r, sample) => {
		const id = `${kind}:${key}`;
		const g = groups.get(id) ?? { kind, key, tickets: new Set(), sample };
		g.tickets.add(r.key ?? 'unknown');
		groups.set(id, g);
	};
	for (const r of records.filter((x) => x.type === 'ticket')) {
		for (const fp of new Set(r.fingerprints ?? [])) add('fingerprint', fp, r, `debug fingerprint ${fp.slice(0, 12)}`);
		if (r.blockedReason) add('blocked', norm(r.blockedReason), r, r.blockedReason);
		if ((r.reviewHigh ?? 0) > 0)
			add('review-high', (r.reviewAxes ?? []).sort().join('+') || 'review', r, 'review rounds with Critical or High findings');
		if ((r.qaAttempts ?? 0) > 2) add('qa-retries', r.kind ?? 'any', r, 'more than two QA attempts');
	}
	const out = [...groups.values()]
		.filter((g) => g.tickets.size >= min)
		.map((g) => ({ kind: g.kind, key: g.key, count: g.tickets.size, tickets: [...g.tickets], sample: g.sample }));
	const limited = records.filter((x) => x.type === 'pass' && isUsageLimit({ apiErrorStatus: x.apiErrorStatus, text: x.error }));
	const windows = new Set();
	for (const p of limited) {
		const at = new Date(p.at);
		const reset = Number.isFinite(at.getTime()) ? resetAt(p.error ?? '', at) : null;
		windows.add(reset ? reset.toISOString() : `ended ${String(p.at).slice(0, 13)}h`);
	}
	if (windows.size >= min)
		out.push({
			kind: 'usage-limit',
			key: 'usage-limit',
			count: windows.size,
			tickets: [],
			windows: [...windows].sort(),
			passes: limited.length,
			sample: 'passes refused by the Claude usage limit (HTTP 429)',
		});
	return out.sort((a, b) => b.count - a.count);
}

function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) argv[i].startsWith('--') ? (out[argv[i].slice(2)] = argv[++i]) : out._.push(argv[i]);
	return out;
}

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	const a = parseArgs(rest);
	if (cmd === 'ticket') {
		console.log(
			JSON.stringify(
				append(
					buildTicketRecord({
						worktree: a.worktree,
						env: a.env,
						costUsd: a.cost ? Number(a.cost) : null,
						durationS: a.duration ? Number(a.duration) : null,
						outcome: a.outcome,
					}),
				),
			),
		);
	} else if (cmd === 'pass') {
		console.log(JSON.stringify(append(passRecord(readJson(a['result-file']) ?? {}, { started: a.started, exit: a.exit }))));
	} else if (cmd === 'learnings') {
		const text = fs.readFileSync(path.join(a.worktree, '.dev-factory', 'learnings.md'), 'utf8');
		const rows = parseLearnings(text)
			.filter((e) => e.scope)
			.map((e) => ({ at: new Date().toISOString(), key: a.key, scope: e.scope, text: e.text }));
		console.log(JSON.stringify(indexLearnings(learningsIndex(), rows)));
	} else if (cmd === 'preload') {
		const f = learningsIndex();
		const entries = fs.existsSync(f)
			? fs
					.readFileSync(f, 'utf8')
					.split('\n')
					.filter(Boolean)
					.map((l) => {
						try {
							return JSON.parse(l);
						} catch {
							return null;
						}
					})
					.filter(Boolean)
			: [];
		console.log(preload({ entries, ticketText: fs.readFileSync(a['text-file'], 'utf8') }).join('\n'));
	} else if (cmd === 'clusters') {
		console.log(JSON.stringify(clusters(readRuns(runsFile(), a.since), Number(a.min ?? 2)), null, 2));
	} else {
		console.error('usage: run-record.mjs ticket|pass|clusters');
		process.exit(3);
	}
}
