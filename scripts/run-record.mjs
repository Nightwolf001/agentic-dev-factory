// One JSON line per ticket pass in ~/.dev-factory/runs/runs.jsonl, the input of /dev-factory:improve.
//   run-record.mjs ticket --worktree W [--env E] [--cost USD] [--duration S] [--outcome O]
//   run-record.mjs pass --result-file F --started ISO [--exit N] [--usage-start JSON] [--usage-end JSON] [--outcome O] [--in-flight N]
//       [--stream F ...] [--cost-usd USD] [--turns N] [--sessions N]
//       (--stream: a pass's stream-json, once per session it ran; the record then says which skills it loaded, which MCP servers it
//       called and which expected skills a build ran without. --cost-usd, --turns and --sessions are the pass's totals over them)
//       (session cost from the claude result JSON; the usage snapshots are what `usage.mjs read` prints, taken at the start and the end of the pass)
//   run-record.mjs learnings --worktree W --key K       index the ticket's short learnings for later builds
//   run-record.mjs preload --text-file F                the few learnings that match the paths a ticket mentions
//   run-record.mjs clusters [--since ISO] [--min N]                recurring causes, as JSON
//   run-record.mjs budget-stop --at ISO                 how the pass running at that time ended: shared (its budget stopped it
//                                                       with more than one task in flight), own (its budget, one task or unknown), none
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passStart, qaRetries } from '../bin/qa.mjs';
import { get, load } from './config.mjs';
import { listRecords } from './debug-lib.mjs';
import { isMain } from './is-main.mjs';
import { learningRequired, parseLearnings, preload } from './learnings-lib.mjs';
import { liveWorktrees } from './run-context.mjs';

export const learningsIndex = () => path.join(path.dirname(path.dirname(runsFile())), 'learnings.jsonl');
export const runsFile = () => path.join(process.env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'), 'runs', 'runs.jsonl');

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};

const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// What the ticket's own usage records add up to (records with this key only: the orchestrator and unattributed records have none).
// -> null when there is no record for the key. A record with no token split (an old approx one: a total only) adds cost and time but no tokens.
// Information only: the ticket record is written inside the pass, before that pass's own usage records are ingested, so it misses its own
// pass. The scheduler's per-task estimate sums the usage records itself (usage-lib.mjs estimatePerTask).
export function ticketUsage(key, records) {
	const mine = key ? records.filter((r) => r?.type === 'usage' && r.key === key) : [];
	if (!mine.length) return null;
	const sum = (f) => mine.reduce((n, r) => n + (isNum(f(r)) ? f(r) : 0), 0);
	return {
		costUsd: sum((r) => r.costEquivUsd),
		durationS: sum((r) => r.durationMs) / 1000,
		tokens: Object.fromEntries(TOKEN_FIELDS.map((f) => [f, sum((r) => r.tokens?.[f])])),
		approx: mine.some((r) => r.approx),
	};
}

// `file` is the runs file the usage records are read from (this repository's, by default). Usage, when there is any for the ticket,
// replaces the cost and duration given; without it they stay as given.
export function buildTicketRecord({ worktree, env = null, costUsd = null, durationS = null, outcome = null, now = new Date(), file = runsFile() }) {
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
	const usage = ticketUsage(run.key ?? null, readRuns(file));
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
		// findings raised again in a later round (bin/qa.mjs markRepeats): what the builder's fixes did not settle
		reviewRepeats: reviews
			.flatMap((r) =>
				(Array.isArray(r.findings) ? r.findings : [])
					.filter((f) => Number.isInteger(f?.repeatOf))
					.map((f) => ({ axis: r.axis, round: r.round ?? null, repeatOf: f.repeatOf, file: f.file, severity: f.severity })),
			)
			.sort((a, b) => (a.round ?? 0) - (b.round ?? 0)),
		qaAttempts: qaRuns,
		// the failed QA runs this pass and in all: the budget runs across passes, so a reader sees how the ticket spends it
		qaRetries: run.key ? qaRetries({ root: worktree, key: run.key, since: passStart(worktree) }) : { pass: 0, total: 0 },
		qaFingerprints: qaFingerprints(qaDir, run.key ?? null),
		debugRounds: debug.filter((d) => d.trigger !== 'validate').length,
		fingerprints: debug.map((d) => d.fingerprint),
		blockedReason: blocked?.reason ?? null,
		learningRequired: learningRequired({ debugRounds: debug.length, reviewCounts: counts }),
		costUsd: usage ? usage.costUsd : costUsd,
		durationS: usage ? usage.durationS : durationS,
		tokens: usage ? usage.tokens : null,
		...(usage?.approx ? { approx: true } : {}),
		outcome: outcome ?? (blocked ? 'blocked' : has('ship.done') ? 'shipped' : 'incomplete'),
	};
}

// The failing QA cases of this ticket by fingerprint (bin/qa.mjs failureFingerprint), with the number of runs each failed in, most first:
// the improvement scan sees a failure the builder kept repeating.
function qaFingerprints(qaDir, key) {
	const seen = new Map();
	let files = [];
	try {
		files = fs.readdirSync(qaDir).filter((f) => /^run-\d+\.json$/.test(f));
	} catch {
		return [];
	}
	for (const f of files) {
		const m = readJson(path.join(qaDir, f));
		if (!m || (key && m.key !== key) || !Array.isArray(m.cases)) continue;
		for (const c of new Map(m.cases.filter((c) => c?.status === 'fail' && c.fingerprint).map((c) => [c.fingerprint, c])).values()) {
			const had = seen.get(c.fingerprint) ?? { slug: c.slug, fingerprint: c.fingerprint, runs: 0 };
			had.runs++;
			seen.set(c.fingerprint, had);
		}
	}
	return [...seen.values()].sort((a, b) => b.runs - a.runs);
}

// One scheduled pass. `duration_ms` in claude's result covers only the last session, so a pass that resumed or ran several
// looked short: `wallMs` is the clock time from the start of the pass to its end. `subtype` says how it ended (success,
// error_max_turns, error_during_execution, ...).
// What a usage snapshot (as `usage.mjs read` prints it) says: the percent of each window and when the 5-hour one resets. A snapshot that
// is missing, not an object or without a figure gives no field, never an error: the pass record is written all the same.
function windowFields(snap, side) {
	const pct = (w) => (isNum(w?.pct) ? w.pct : undefined);
	const resets = Number.isFinite(Date.parse(snap?.fiveHour?.resetsAt)) ? snap.fiveHour.resetsAt : undefined;
	const fields = {
		[`usage5h${side}`]: pct(snap?.fiveHour),
		[`usageWeek${side}`]: pct(snap?.week),
		[`usage5hResetsAt${side}`]: resets,
	};
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

// The skills every build is expected to load (skills/implement names them as required steps).
export const EXPECTED_METHODS = ['superpowers:test-driven-development', 'superpowers:verification-before-completion'];

const CACHED_SKILL = /\/plugins\/cache\/[^/]+\/([^/]+)\/[^/]+\/skills\/(?:.*\/)?([^/]+)\/SKILL\.md$/;
const SIMPLIFIER = /\/code-simplifier\/[^/]+\/agents\/code-simplifier\.md$/;
const OWN_IMPLEMENT = /\/skills\/implement\/SKILL\.md$/;

// The skill a tool call loads: by the Skill tool, or by reading a plugin's SKILL.md (a cached plugin's file is `<plugin>:<skill>`;
// the code-simplifier agent's instructions count as `code-simplifier:code-simplifier`; the factory's own implement skill read from
// a checkout outside the cache is `dev-factory:implement`). null for any other call.
function skillOf(c) {
	const input = c.input ?? {};
	if (c.name === 'Skill' && typeof input.skill === 'string') return input.skill;
	if (c.name !== 'Read' || typeof input.file_path !== 'string') return null;
	const f = input.file_path;
	const m = CACHED_SKILL.exec(f);
	if (m) return `${m[1]}:${m[2]}`;
	if (SIMPLIFIER.test(f)) return 'code-simplifier:code-simplifier';
	if (OWN_IMPLEMENT.test(f)) return 'dev-factory:implement';
	return null;
}

// Whether a tool call writes a worktree's build.done: with the edit tools, or from the shell.
const BUILD_DONE = /\.dev-factory\/build\.done\b/;
const writesBuildDone = (c) =>
	(['Write', 'Edit'].includes(c.name) && BUILD_DONE.test(String(c.input?.file_path ?? ''))) ||
	(c.name === 'Bash' && BUILD_DONE.test(String(c.input?.command ?? '')) && />/.test(String(c.input?.command ?? '')));

// What a pass used, from the lines of its stream-json (the scheduler's own calls and every dispatched agent's, which carry the
// dispatch's tool id as parent_tool_use_id): the skills loaded (skillOf), the MCP calls by server (the factory's
// `plugin_dev-factory_` prefix dropped), how many builders it dispatched, and, per builder dispatch, whether it was a build: it wrote
// build.done and its prompt did not say the base moved (a conflict-only fix writes no test). `missing` is the expected skills some
// build ran without, so one build that used them does not hide another. A line that is not JSON is skipped.
// -> { skills, mcp, builders, builds, implemented, missing }
export function methodUse(lines = []) {
	const skills = {};
	const mcp = {};
	const dispatches = new Map();
	const bump = (map, k) => (map[k] = (map[k] ?? 0) + 1);
	for (const line of lines) {
		let d;
		try {
			d = JSON.parse(line);
		} catch {
			continue;
		}
		const content = d?.message?.content;
		if (!Array.isArray(content)) continue;
		const mine = dispatches.get(d.parent_tool_use_id);
		for (const c of content) {
			if (c?.type !== 'tool_use' || typeof c.name !== 'string') continue;
			const skill = skillOf(c);
			if (skill) {
				bump(skills, skill);
				mine?.skills.add(skill);
			} else if (c.name === 'Agent' && /factory-builder$/.test(String(c.input?.subagent_type ?? ''))) {
				dispatches.set(c.id ?? `dispatch-${dispatches.size}`, {
					skills: new Set(),
					done: false,
					moved: /base moved/i.test(String(c.input?.prompt ?? '')),
				});
			} else if (c.name.startsWith('mcp__')) {
				const server = /^mcp__(.+?)__/.exec(c.name)?.[1];
				if (server) bump(mcp, server.replace(/^plugin_dev-factory_/, ''));
			}
			if (mine && writesBuildDone(c)) mine.done = true;
		}
	}
	const builds = [...dispatches.values()].filter((x) => x.done && !x.moved);
	const missing = EXPECTED_METHODS.filter((id) => builds.some((b) => !b.skills.has(id)));
	return {
		skills,
		mcp,
		builders: dispatches.size,
		builds: builds.length,
		implemented: (skills['dev-factory:implement'] ?? 0) > 0,
		missing,
	};
}

// The expected skills some build of the pass ran without; none when the pass built nothing.
export function skippedMethods(use) {
	return Array.isArray(use?.missing) ? use.missing : [];
}

// `usageStart` / `usageEnd` are the snapshots at the start and the end of the pass; `outcome` is 'deferred' for a pass the usage gate held back;
// `inFlight` is how many tasks had an agent running when the pass ended (liveTaskCount), left out when that is not known.
export function passRecord(
	res,
	{
		started = null,
		exit = 0,
		now = new Date(),
		usageStart = null,
		usageEnd = null,
		outcome = null,
		inFlight = null,
		use = null,
		// a pass runs one session or several (scripts/tick.sh): what it cost and how many turns it took are the totals over them,
		// and `sessions` says how many there were. Without them the newest session's own result stands, as it did when there was one.
		costUsd = null,
		turns = null,
		sessions = null,
	} = {},
) {
	const t0 = Date.parse(started ?? '');
	return {
		type: 'pass',
		at: now.toISOString(),
		startedAt: started,
		exit: Number(exit ?? 0),
		costUsd: Number.isFinite(Number(costUsd)) && costUsd !== null ? Number(costUsd) : res.total_cost_usd ?? null,
		durationMs: res.duration_ms ?? null,
		wallMs: Number.isFinite(t0) ? Math.max(0, now.getTime() - t0) : null,
		subtype: res.subtype ?? null,
		turns: Number.isFinite(Number(turns)) && turns !== null ? Number(turns) : res.num_turns ?? null,
		...(Number.isInteger(Number(sessions)) && Number(sessions) > 0 ? { sessions: Number(sessions) } : {}),
		result:
			String(res.result ?? '')
				.split('\n')
				.filter((l) => l.startsWith('tick:'))
				.pop() ?? null,
		...windowFields(usageStart, 'Start'),
		...windowFields(usageEnd, 'End'),
		...(outcome ? { outcome } : {}),
		...(Number.isInteger(inFlight) && inFlight >= 0 ? { inFlight } : {}),
		...(use ? { skills: use.skills, mcp: use.mcp, builds: use.builds, skipped: skippedMethods(use) } : {}),
	};
}

// The subtype claude's result gives a session that --max-budget-usd stopped.
export const BUDGET_STOP = 'error_max_budget_usd';

// Whether a pass record says its session was stopped by the pass budget.
export const endedOnBudget = (record) => record?.type === 'pass' && record.subtype === BUDGET_STOP;

// How the pass that was running at `at` (a stray's last update) ended: `budget` when its budget stopped it, `shared` when, besides,
// more than one task had an agent running when it ended (the pass record's `inFlight`). One budget covers every task of a pass,
// so with several in flight none of them was stopped by anything of its own, and resuming them is not charged against
// caps.maxResumes. With one task in flight the budget was that task's spending: the stop was its own and counts, and so does a
// record that says nothing usable about the tasks. A time outside every recorded pass, or one that is not a time, is no budget stop.
// -> { budget, shared }
export function budgetStopAt(records, at) {
	const t = Date.parse(at ?? '');
	const pass = Number.isFinite(t)
		? records.find((r) => r?.type === 'pass' && Date.parse(r.startedAt ?? '') <= t && t <= Date.parse(r.at ?? ''))
		: null;
	const budget = endedOnBudget(pass);
	return { budget, shared: budget && Number.isInteger(pass.inFlight) && pass.inFlight > 1 };
}

// The tasks of this state folder with an agent running now (live agent bindings active within caps.stallMinutes), or null when
// that cannot be read. Read as a pass ends: a budget stop leaves its agents' bindings in place.
export function liveTaskCount(env = process.env, now = Date.now()) {
	try {
		const minutes = Number(get('caps.stallMinutes', { config: load(), env }));
		return liveWorktrees(env, now, { activeMs: minutes > 0 ? minutes * 60000 : undefined }).length;
	} catch {
		return null;
	}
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
// outcome of a repeated review High, or a repeated environment failure.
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
	// a build that ran without an expected skill, counted by pass (a pass record has no ticket key)
	for (const r of records.filter((x) => x.type === 'pass' && Array.isArray(x.skipped)))
		for (const id of new Set(r.skipped)) add('skill-skipped', id, { key: r.startedAt ?? r.at ?? 'unknown' }, `a build ran without ${id}`);
	return [...groups.values()]
		.filter((g) => g.tickets.size >= min)
		.map((g) => ({ kind: g.kind, key: g.key, count: g.tickets.size, tickets: [...g.tickets], sample: g.sample }))
		.sort((a, b) => b.count - a.count);
}

// What the pass's stream shows it used, or null when there is no stream to read (the record then leaves the fields out).
// The method report over every stream of the pass: a pass is a sequence of sessions, each with its own.
function streamUse(files) {
	const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
	if (!list.length) return null;
	const lines = [];
	for (const f of list) {
		try {
			lines.push(...fs.readFileSync(f, 'utf8').split('\n'));
		} catch {
			// a stream that cannot be read leaves the others readable
		}
	}
	return lines.length ? methodUse(lines) : null;
}

function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (!argv[i].startsWith('--')) {
			out._.push(argv[i]);
			continue;
		}
		const name = argv[i].slice(1 + 1);
		const value = argv[++i];
		// a flag given more than once keeps every value (--stream, one per session of a pass)
		out[name] = name in out ? [].concat(out[name], value) : value;
	}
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
		const snap = (text) => {
			try {
				return text ? JSON.parse(text) : null;
			} catch {
				return null; // a snapshot that does not parse is left out; the pass is still recorded
			}
		};
		console.log(
			JSON.stringify(
				append(
					passRecord(readJson(a['result-file']) ?? {}, {
						started: a.started,
						exit: a.exit,
						usageStart: snap(a['usage-start']),
						usageEnd: snap(a['usage-end']),
						outcome: a.outcome,
						inFlight: a['in-flight'] !== undefined ? Number(a['in-flight']) : liveTaskCount(),
						use: streamUse(a.stream),
						costUsd: a['cost-usd'] ?? null,
						turns: a.turns ?? null,
						sessions: a.sessions ?? null,
					}),
				),
			),
		);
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
	} else if (cmd === 'budget-stop') {
		const stop = budgetStopAt(readRuns(), a.at);
		console.log(stop.shared ? 'shared' : stop.budget ? 'own' : 'none');
	} else {
		console.error('usage: run-record.mjs ticket|pass|learnings|preload|clusters|budget-stop');
		process.exit(3);
	}
}
