// The pass ledger: what one pass of claude spent, per task and role, read from its stream-json output (--output-format stream-json
// --verbose). The shapes it reads are in docs/investigations/2026-12-02-stream-json-spike.md ("Multi-turn subagents"): a subagent's turns
// stream as assistant lines but its last, which is the parent's tool_result line (tool_use_result.usage); none of the per-agent totals
// claude reports is cumulative, so a subagent's share is what the session total (modelUsage) has beyond the orchestrator (result.usage).
//   usage-ledger.mjs ingest --stream F --state D --pass ID   append one usage record per subagent (and the orchestrator) to runs.jsonl
//   usage-ledger.mjs watch --stream F --state D --budget N [--owner PID]   tail the stream while it grows: rate limits into the snapshot,
//                                                          spend to pass-spend.json; it ends when the process PID (the pass) is gone
// A cost here is an API-price equivalent in USD (costEquivUsd), not what the subscription charges: it is the unit the pass budget and the
// per-task estimate are in.
// A subagent's record carries its task key and stage from the record its bind left (run-context.mjs readPhase, which outlives the
// binding): role, and where they apply until, dispatch, axis, stage, debugBefore and purpose; a builder's build record also has `split`,
// its tokens and cost before and after its first `qa.mjs start`.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';
import { readPhase } from './run-context.mjs';
import { append, runsFile } from './run-record.mjs';
import { updateSnapshot } from './usage.mjs';

const TABLE = JSON.parse(fs.readFileSync(new URL('./model-prices.json', import.meta.url), 'utf8'));
const PRICE_IDS = Object.keys(TABLE.prices).sort((a, b) => b.length - a.length);
const CATS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const MU_FIELD = { input: 'inputTokens', output: 'outputTokens', cacheRead: 'cacheReadInputTokens', cacheWrite: 'cacheCreationInputTokens' };
const RESULT_FIELD = {
	input: 'input_tokens',
	output: 'output_tokens',
	cacheRead: 'cache_read_input_tokens',
	cacheWrite: 'cache_creation_input_tokens',
};
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECONCILE_USD = 0.01;
export const BUDGET_SHARE = 0.75;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms, signal) =>
	new Promise((resolve) => {
		const stop = () => (clearTimeout(t), resolve());
		const t = setTimeout(() => (signal?.removeEventListener('abort', stop), resolve()), ms);
		signal?.addEventListener('abort', stop, { once: true });
	});

// USD per 1M tokens of a model id as claude reports it, or null for a model with no price. The longest id that is a prefix of it wins,
// so a dated or suffixed id still matches.
export function priceFor(model) {
	if (typeof model !== 'string') return null;
	const id = PRICE_IDS.find((p) => model.startsWith(p));
	return id ? TABLE.prices[id] : null;
}

// The model id an Agent call's `model` stands for: an alias (opus, sonnet, ...) or a full id. null when it is neither.
const resolveModel = (m) => (typeof m !== 'string' ? null : TABLE.aliases[m] ?? (m.startsWith('claude-') ? m : null));

const priced = (price, cats) => CATS.reduce((n, c) => n + (num(cats[c]) * price[c]) / 1e6, 0);
const total = (cats) => CATS.reduce((n, c) => n + num(cats[c]), 0);
const roleOf = (type) => {
	if (typeof type !== 'string' || !type) return null;
	return type.replace(/^dev-factory:factory-/, '').replace(/^factory-/, '') || null;
};

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};

// What the stream says about each agent, the orchestrator, the session total and the rate limits. Assistant messages are kept once
// per message.id (one message can come on several lines, a thinking block and a tool_use block, with the same usage).
function scan(lines) {
	const s = {
		calls: new Map(),
		starts: new Map(),
		results: new Map(),
		notes: new Map(),
		messages: new Map(), // message.id -> { owner: null (orchestrator) | agent id, model, cats, at (ms, NaN when the line has none) }
		result: null,
		order: [],
		initModel: null,
	};
	const see = (id) => id && !s.order.includes(id) && s.order.push(id);
	const toolOwner = new Map(); // Agent tool_use id -> agent id
	const ownerOf = (l) => {
		if (!l.parent_tool_use_id) return null;
		const id = (typeof l.agent_id === 'string' && l.agent_id) || toolOwner.get(l.parent_tool_use_id) || `tool:${l.parent_tool_use_id}`;
		see(id);
		return id;
	};
	for (const l of lines) {
		if (!isObject(l)) continue;
		if (l.type === 'system' && l.subtype === 'init' && typeof l.model === 'string') s.initModel = l.model;
		if (l.type === 'assistant') {
			const content = Array.isArray(l.message?.content) ? l.message.content : [];
			for (const c of content) if (c?.type === 'tool_use' && (c.name === 'Agent' || c.name === 'Task')) s.calls.set(c.id, c.input ?? {});
			const u = l.message?.usage;
			if (!isObject(u)) continue;
			const owner = ownerOf(l);
			const id = typeof l.message.id === 'string' ? l.message.id : `line:${s.messages.size}`;
			const cats = Object.fromEntries(CATS.map((c) => [c, num(u[RESULT_FIELD[c]])]));
			const was = s.messages.get(id);
			if (was) for (const c of CATS) was.cats[c] = Math.max(was.cats[c], cats[c]);
			else
				s.messages.set(id, {
					owner,
					model: typeof l.message.model === 'string' ? l.message.model : null,
					cats,
					at: typeof l.timestamp === 'string' ? Date.parse(l.timestamp) : NaN,
				});
		} else if (l.type === 'system' && l.subtype === 'task_started' && l.task_id) {
			s.starts.set(l.task_id, l);
			if (l.tool_use_id) toolOwner.set(l.tool_use_id, l.task_id);
		} else if (l.type === 'system' && l.subtype === 'task_notification' && l.task_id && isObject(l.usage)) {
			s.notes.set(l.task_id, l);
			see(l.task_id);
		} else if (l.type === 'result') {
			s.result = l;
		} else if (l.type === 'user' && isObject(l.tool_use_result) && l.tool_use_result.agentId && isObject(l.tool_use_result.usage)) {
			const id = l.tool_use_result.agentId;
			const tuid = l.message?.content?.[0]?.tool_use_id ?? null;
			if (tuid) toolOwner.set(tuid, id);
			if (!s.results.has(id)) s.results.set(id, { tool_use_id: tuid, tur: l.tool_use_result });
			see(id);
		}
	}
	return s;
}

const zero = () => Object.fromEntries(CATS.map((c) => [c, 0]));
const addTo = (acc, cats) => {
	for (const c of CATS) acc[c] += num(cats?.[c]);
	return acc;
};
const mostUsed = (models) => {
	const n = new Map();
	for (const m of models) if (m) n.set(m, (n.get(m) ?? 0) + 1);
	return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

// The stage fields of a phase record (scripts/run-context.mjs recordPhase) that a usage record carries.
const PHASE_KEYS = ['until', 'dispatch', 'axis', 'stage', 'debugBefore', 'purpose'];
const phaseFields = (phase) =>
	Object.fromEntries(PHASE_KEYS.filter((k) => typeof phase?.[k] === 'string' || typeof phase?.[k] === 'number').map((k) => [k, phase[k]]));

// When a builder's QA began: the earliest `startedAt` of the QA runs (`qa.mjs start`, <worktree>/.dev-factory/qa/run-N.json) of its key
// started after it bound. The run files are written by qa.mjs alone (the guard keeps agents' edits out of that folder). null when it
// started none: a ship dispatch, a mark-na, a block before QA.
function qaStartOf(phase) {
	const bound = Date.parse(phase.at);
	if (!Number.isFinite(bound) || typeof phase.worktree !== 'string' || !path.isAbsolute(phase.worktree)) return null;
	const dir = path.join(phase.worktree, '.dev-factory', 'qa');
	let names;
	try {
		names = fs.readdirSync(dir).filter((n) => /^run-\d+\.json$/.test(n));
	} catch {
		return null;
	}
	let first = null;
	for (const n of names) {
		const m = readJson(path.join(dir, n));
		const t = Date.parse(m?.startedAt);
		if (m?.key !== phase.key || !Number.isFinite(t) || t < bound) continue;
		if (first === null || t < first) first = t;
	}
	return first;
}

// A builder's tokens before and after its QA began, from the time of each streamed message (the final turn, which has no time, comes
// after the QA start when there was one). Case authoring comes before `qa.mjs start`, so it counts as implement. null when there is
// nothing to split by: not a build dispatch, no QA start within the agent's messages, or a message with no time.
function qaParts(phase, streamed, finalTurn) {
	if (phase.role !== 'builder' || phase.until === 'ship' || !streamed.length) return null;
	if (!streamed.every((m) => Number.isFinite(m.at))) return null;
	const qaStart = qaStartOf(phase);
	if (qaStart === null || qaStart > Math.max(...streamed.map((m) => m.at))) return null;
	const implement = zero();
	const qa = zero();
	for (const m of streamed) addTo(m.at < qaStart ? implement : qa, m.cats);
	if (finalTurn) addTo(qa, finalTurn);
	return { qaStartedAt: new Date(qaStart).toISOString(), implement, qa };
}

// The record's own figures (its share of the session total) divided between implement and QA in the proportion, per token kind, of
// the streamed parts: the two halves add up to the record.
function splitOf(parts, final, costOfCats, rounded) {
	const catsOf = (side) =>
		Object.fromEntries(
			CATS.map((c) => {
				const seen = parts.implement[c] + parts.qa[c];
				return [c, seen > 0 ? (final.cats[c] * parts[side][c]) / seen : side === 'implement' ? final.cats[c] : 0];
			}),
		);
	const sides = { implement: catsOf('implement'), qa: catsOf('qa') };
	// priced like the record, then held to the record's own cost so the halves add up to it
	const priced = { implement: costOfCats(sides.implement), qa: costOfCats(sides.qa) };
	const sum = priced.implement + priced.qa;
	const toks = (side) => total(sides[side]);
	const cost = (side) =>
		sum > 0
			? (final.cost * priced[side]) / sum
			: toks('implement') + toks('qa') > 0
				? (final.cost * toks(side)) / (toks('implement') + toks('qa'))
				: 0;
	const half = (side) => {
		const r = rounded(sides[side]);
		return { tokens: { ...r, total: total(r) }, costEquivUsd: cost(side) };
	};
	return { qaStartedAt: parts.qaStartedAt, implement: half('implement'), qa: half('qa') };
}

// The ledger of one pass, from the parsed lines of its stream: one record per subagent, one for the orchestrator and one `unattributed`
// record when they do not add up to the session total (the signed difference). Pure: no write. What the stream carries is in
// docs/investigations/2026-12-02-stream-json-spike.md, "Multi-turn subagents": a subagent's turns stream as assistant lines (every turn
// but the last), its last turn is the tool_result's `tool_use_result.usage`, and neither that nor `totalTokens` nor a task_notification
// is cumulative. Streamed output tokens are counted before the reply finished, so they are too low.
//   With the result line: the orchestrator is `result.usage` (its cumulative use, exact). Per model, what `modelUsage` has beyond the
//     orchestrator belongs to the subagents of that model and is split across them, per token kind, in proportion to each one's streamed
//     turns plus its final turn (an agent known only from a task_notification: its total, spread like the model's remainder). One subagent
//     on a model gets it exactly; two or more share it and are marked approx. A model no subagent used is the orchestrator's.
//   Without it (the live spend, a pass cut short): every record is its streamed messages plus a subagent's final turn, marked approx.
export function buildRecords(lines, { stateDir, passId = null, at = new Date().toISOString() } = {}) {
	const s = scan(lines);
	const mu = isObject(s.result?.modelUsage) ? s.result.modelUsage : null;
	const muCats = (u) => Object.fromEntries(CATS.map((c) => [c, num(u?.[MU_FIELD[c]])]));
	const muKeys = mu ? Object.keys(mu) : [];
	const muKeyFor = (model) =>
		!model ? null : muKeys.find((k) => k === model) ?? muKeys.find((k) => k.startsWith(model) || model.startsWith(k)) ?? null;
	const perToken = (k) => (k && total(muCats(mu[k])) > 0 ? num(mu[k].costUSD) / total(muCats(mu[k])) : 0);
	const dominant = muKeys.slice().sort((a, b) => num(mu[b].costUSD) - num(mu[a].costUSD) || total(muCats(mu[b])) - total(muCats(mu[a])))[0] ?? null;
	const costOf = (model, muKey, cats) => {
		const price = priceFor(model) ?? priceFor(muKey);
		return price ? priced(price, cats) : perToken(muKey) * total(cats);
	};
	const rounded = (cats) => Object.fromEntries(CATS.map((c) => [c, Math.round(cats[c])]));

	// every subagent: its streamed turns, its final turn, its model and the figures of its tool_result or notification
	const agents = [];
	for (const id of s.order) {
		const r = s.results.get(id);
		const note = s.notes.get(id);
		const streamed = [...s.messages.values()].filter((m) => m.owner === id);
		const tuid = r?.tool_use_id ?? note?.tool_use_id ?? s.starts.get(id)?.tool_use_id ?? (id.startsWith('tool:') ? id.slice(5) : null);
		const call = s.calls.get(tuid) ?? {};
		const binding = AGENT_ID.test(id) && stateDir ? readJson(path.join(stateDir, 'agents', `${id}.json`)) : null;
		const phase = AGENT_ID.test(id) ? readPhase(stateDir, id) : null;
		const start = s.starts.get(id);
		// a background task that is not an agent (a shell command, say) has no call, no subagent type, no binding and no turns
		if (!r && !streamed.length && !s.calls.has(tuid) && !start?.subagent_type && !binding && !phase) continue;
		const cats = zero();
		for (const m of streamed) addTo(cats, m.cats);
		const finalTurn = r ? Object.fromEntries(CATS.map((c) => [c, num(r.tur.usage[RESULT_FIELD[c]])])) : null;
		if (finalTurn) addTo(cats, finalTurn);
		const model =
			(typeof r?.tur.resolvedModel === 'string' && r.tur.resolvedModel) ||
			mostUsed(streamed.map((m) => m.model)) ||
			resolveModel(call.model) ||
			dominant;
		agents.push({
			id,
			model,
			muKey: muKeyFor(model) ?? (r || streamed.length ? null : dominant),
			cats,
			totalOnly: total(cats) > 0 ? 0 : num(note?.usage.total_tokens),
			parts: phase ? qaParts(phase, streamed, finalTurn) : null,
			rec: {
				type: 'usage',
				at,
				pass: passId,
				key:
					(typeof phase?.key === 'string' && phase.key) ||
					(typeof binding?.worktree === 'string' && binding.worktree ? path.basename(binding.worktree) : null),
				role:
					(typeof phase?.role === 'string' && phase.role) ||
					(typeof binding?.role === 'string' && binding.role) ||
					roleOf(call.subagent_type) ||
					roleOf(start?.subagent_type) ||
					roleOf(r?.tur.agentType) ||
					'unknown',
				...phaseFields(phase),
				agentId: id,
				turns: streamed.length + (r || note ? 1 : 0),
				toolUses: num(r?.tur.totalToolUseCount ?? note?.usage.tool_uses),
				durationMs: num(r?.tur.totalDurationMs ?? note?.usage.duration_ms),
			},
		});
	}

	// the orchestrator: result.usage when the result line is in, else its streamed messages
	const own = [...s.messages.values()].filter((m) => m.owner === null);
	const orchModel = mostUsed(own.map((m) => m.model)) || s.initModel || dominant;
	const orchKey = muKeyFor(orchModel) ?? dominant;
	const orchCats = zero();
	const exactOrch = Boolean(mu && isObject(s.result.usage));
	if (exactOrch) addTo(orchCats, Object.fromEntries(CATS.map((c) => [c, num(s.result.usage[RESULT_FIELD[c]])])));
	else for (const m of own) addTo(orchCats, m.cats);
	const orchModels = {}; // model -> cats
	let orchCost = 0;
	const giveOrch = (model, muKey, cats) => {
		if (total(cats) < 0.5) return;
		orchModels[model] = addTo(orchModels[model] ?? zero(), cats);
		orchCost += costOf(model, muKey, cats);
	};

	if (mu) {
		const left = Object.fromEntries(muKeys.map((k) => [k, muCats(mu[k])]));
		if (orchKey && left[orchKey]) {
			// a result.usage above the session total is held to it: nothing is ever negative
			const mine = Object.fromEntries(CATS.map((c) => [c, Math.min(orchCats[c], left[orchKey][c])]));
			for (const c of CATS) left[orchKey][c] -= mine[c];
			giveOrch(orchKey, orchKey, mine);
		} else giveOrch(orchModel ?? 'unknown', null, orchCats);
		for (const k of muKeys) {
			const R = left[k];
			const share = agents.filter((a) => a.muKey === k);
			if (!share.length || total(R) <= 0) {
				giveOrch(k, k, R);
				continue;
			}
			// an agent known only by its notification total weighs that total, spread like the remainder of its model
			const weights = share.map((a) => (a.totalOnly ? Object.fromEntries(CATS.map((c) => [c, (a.totalOnly * R[c]) / total(R)])) : a.cats));
			const sumW = weights.reduce((acc, w) => addTo(acc, w), zero());
			const totW = total(sumW);
			share.forEach((a, i) => {
				const cats = Object.fromEntries(
					CATS.map((c) => [
						c,
						sumW[c] > 0 ? (R[c] * weights[i][c]) / sumW[c] : totW > 0 ? (R[c] * total(weights[i])) / totW : R[c] / share.length,
					]),
				);
				a.final = { model: a.model ?? k, cats, cost: costOf(a.model, k, cats), approx: share.length > 1 };
			});
		}
	}
	if (!mu) giveOrch(orchModel ?? 'unknown', null, orchCats);
	// a subagent with no share of modelUsage (no result line yet, or a model the session total does not list): its own figures
	for (const a of agents)
		if (!a.final) a.final = { model: a.model, cats: a.cats, cost: a.model ? costOf(a.model, a.muKey, a.cats) : 0, approx: true };

	const records = agents.map(({ rec, final, totalOnly, parts, muKey }) => {
		const cats = rounded(final.cats);
		return {
			...rec,
			models: final.model ? { [final.model]: cats } : {},
			tokens: { ...cats, total: total(cats) || (mu ? 0 : totalOnly) },
			costEquivUsd: final.cost,
			...(parts ? { split: splitOf(parts, final, (c) => costOf(final.model, muKey, c), rounded) } : {}),
			...(final.approx ? { approx: true } : {}),
		};
	});
	if (mu || own.length) {
		const models = Object.fromEntries(Object.entries(orchModels).map(([m, c]) => [m, rounded(c)]));
		records.push({
			type: 'usage',
			at,
			pass: passId,
			key: null,
			role: 'orchestrator',
			agentId: null,
			models,
			tokens: {
				...Object.fromEntries(CATS.map((c) => [c, Object.values(models).reduce((n, m) => n + m[c], 0)])),
				total: Object.values(models).reduce((n, m) => n + total(m), 0),
			},
			costEquivUsd: orchCost,
			turns: mu ? num(s.result.num_turns) : own.length,
			durationMs: num(s.result?.duration_ms),
			...(exactOrch ? {} : { approx: true }),
		});
	}
	// The one reconcile record makes the records add up to the session total: costEquivUsd is the signed difference between the result
	// line's total_cost_usd and the other records (the price table against claude's own pricing). Within $0.01 nothing is added.
	if (isNum(s.result?.total_cost_usd)) {
		const diff = s.result.total_cost_usd - records.reduce((n, r) => n + r.costEquivUsd, 0);
		if (Math.abs(diff) > RECONCILE_USD)
			records.push({
				type: 'usage',
				at,
				pass: passId,
				key: null,
				role: 'unattributed',
				agentId: null,
				models: {},
				costEquivUsd: diff,
				deltaUsd: diff,
			});
	}
	return records;
}

const parseLines = (text) =>
	text
		.split('\n')
		.filter((l) => l.trim())
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null; // a line cut short is skipped
			}
		})
		.filter(Boolean);

// Reads a finished stream, appends its records to <stateDir>/runs/runs.jsonl (runsFile() when no stateDir is given) and returns them.
export function ingest({ streamFile, stateDir, passId = null, at } = {}) {
	const records = buildRecords(parseLines(fs.readFileSync(streamFile, 'utf8')), { stateDir, passId, at });
	const file = stateDir ? path.join(stateDir, 'runs', 'runs.jsonl') : runsFile();
	for (const r of records) append(r, file);
	return records;
}

const WINDOWS = [
	['five_hour', 'fiveHour'],
	['seven_day', 'week'],
];
const isoOfEpoch = (s) => (isNum(s) ? new Date(s * 1000).toISOString() : null);
const EMPTY_SNAPSHOT = {
	fetchedAt: null,
	source: 'get_usage',
	subscription: null,
	fiveHour: null,
	week: null,
	scoped: [],
	activeLimit: null,
	throttle: null,
};

// What one rate_limit_event says: the percent of each window it names (the event's `utilization` is 0..1, the snapshot's percent is
// 0..100) and, only when the status is `rejected`, the throttle. `allowed_warning` and the other statuses never set a throttle.
// -> { updates, throttle } or null
function rateLimitChange(event, now) {
	const info = event.rate_limit_info;
	if (!isObject(info)) return null;
	const updates = {};
	for (const [type, field] of WINDOWS) {
		const w = info.unifiedWindows?.[type];
		const top = info.rateLimitType === type;
		const util = isNum(w?.utilization) ? w.utilization : top && isNum(info.utilization) ? info.utilization : null;
		if (util === null) continue;
		updates[field] = { pct: Math.round(util * 10000) / 100, resetsAt: isoOfEpoch(w?.resetsAt) ?? (top ? isoOfEpoch(info.resetsAt) : null) };
	}
	const throttle =
		info.status === 'rejected'
			? {
					status: 'rejected',
					resetsAt: isoOfEpoch(info.resetsAt) ?? isoOfEpoch(info.unifiedWindows?.[info.rateLimitType]?.resetsAt),
					at: now.toISOString(),
				}
			: null;
	return !throttle && !Object.keys(updates).length ? null : { updates, throttle };
}

// The change into the machine snapshot. A percent has nothing to update when there is no snapshot yet; a throttle is recorded either way.
const applyRateLimit = ({ updates, throttle }, env) =>
	updateSnapshot(
		(cur) => {
			if (!cur && !throttle) return cur;
			const next = { ...(cur ?? EMPTY_SNAPSHOT) };
			for (const [field, u] of Object.entries(updates)) {
				const was = next[field];
				const resetsAt = u.resetsAt ?? was?.resetsAt ?? null;
				if (resetsAt) next[field] = { ...was, pct: u.pct, resetsAt };
			}
			if (throttle) next.throttle = throttle;
			return next;
		},
		{ env },
	);

function writeAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`);
	fs.renameSync(tmp, file);
}

// Tails a growing stream file (a poll every pollMs, from the last offset). Each rate_limit_event goes into the machine snapshot
// (rateLimitChange; onThrottle gets the throttle of a rejected one). <state>/pass-spend.json holds { costEquivUsd, budgetUsd, reached75 }
// as the stream grows: every streamed message, the orchestrator's and the subagents', once per message.id and priced, plus each finished
// subagent's final turn; once the result line is in, the session total. Before it the figure errs low (streamed output tokens are counted
// before the reply finished). reached75 stays true once the spend has reached 75% of budgetUsd (onBudget75 is called once then). Ends when
// the stream has a result line and has not grown for idleMs, when `signal` aborts (SIGTERM, in the CLI), or when `ownerAlive` says the
// pass is gone (a pass killed outright runs no trap, so nothing would stop the watcher). -> the last { costEquivUsd, budgetUsd, reached75 }
export async function watch({
	streamFile,
	stateDir,
	budgetUsd = null,
	// what earlier sessions of this pass already spent: the budget and its 75% cushion are the pass's, not one session's
	spentUsd = 0,
	onThrottle,
	onBudget75,
	pollMs = 1000,
	idleMs = 2000,
	signal,
	env = process.env,
	passId = null,
	ownerAlive = () => true,
} = {}) {
	const spendFile = path.join(stateDir, 'pass-spend.json');
	let offset = 0;
	let pending = Buffer.alloc(0);
	let lines = [];
	let sawResult = false;
	let lastGrowth = Date.now();
	let reached75 = false;
	const before = isNum(Number(spentUsd)) && Number(spentUsd) > 0 ? Number(spentUsd) : 0;
	let spend = { costEquivUsd: before, budgetUsd, reached75: false };
	let written = null;
	const flush = () => {
		const records = buildRecords(lines, { stateDir, passId });
		// with the result line: the session total, reconcile record included, plus what the pass spent before this session
		const cost = before + records.reduce((n, r) => n + r.costEquivUsd, 0);
		if (!reached75 && isNum(budgetUsd) && budgetUsd > 0 && cost >= BUDGET_SHARE * budgetUsd) {
			reached75 = true;
			onBudget75?.({ costEquivUsd: cost, budgetUsd });
		}
		spend = { costEquivUsd: cost, budgetUsd, reached75 };
		const text = JSON.stringify(spend);
		if (text !== written) {
			writeAtomic(spendFile, spend);
			written = text;
		}
	};
	// a rate limit goes into the snapshot even when that write fails (a busy lock, an unwritable folder): the failure is logged, not fatal
	const consume = async (fresh) => {
		for (const l of fresh) {
			lines.push(l);
			if (l.type === 'result') sawResult = true;
			const change = l.type === 'rate_limit_event' ? rateLimitChange(l, new Date()) : null;
			if (!change) continue;
			try {
				await applyRateLimit(change, env);
			} catch (e) {
				process.stderr.write(`usage-ledger: could not record the rate limit in the usage snapshot: ${e?.message || e}\n`);
			}
			if (change.throttle) onThrottle?.(change.throttle);
		}
		flush();
	};
	flush();
	while (!signal?.aborted && ownerAlive()) {
		let size = -1;
		try {
			size = fs.statSync(streamFile).size;
		} catch {
			// not there yet
		}
		if (size >= 0 && size < offset) {
			offset = 0;
			pending = Buffer.alloc(0);
			lines = [];
			sawResult = false;
		}
		if (size > offset) {
			const fd = fs.openSync(streamFile, 'r');
			const buf = Buffer.alloc(size - offset);
			try {
				fs.readSync(fd, buf, 0, buf.length, offset);
			} finally {
				fs.closeSync(fd);
			}
			offset = size;
			lastGrowth = Date.now();
			pending = Buffer.concat([pending, buf]);
			const end = pending.lastIndexOf(10);
			if (end >= 0) {
				const fresh = parseLines(pending.subarray(0, end).toString('utf8'));
				pending = pending.subarray(end + 1);
				await consume(fresh);
			}
		} else if (pending.length && Date.now() - lastGrowth >= idleMs) {
			// the writer stopped without a newline after its last line (the result line, say): it counts when it is whole JSON
			const last = parseLines(pending.toString('utf8'));
			if (last.length) {
				pending = Buffer.alloc(0);
				await consume(last);
			}
		}
		if (sawResult && Date.now() - lastGrowth >= idleMs) break;
		await sleep(pollMs, signal);
	}
	flush();
	return spend;
}

const USAGE =
	'usage: usage-ledger.mjs ingest --stream <file> --state <dir> --pass <id> | watch --stream <file> --state <dir> --budget <usd> [--owner <pid>]';

function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	const allowed = { ingest: ['--stream', '--state', '--pass'], watch: ['--stream', '--state', '--budget', '--spent', '--owner'] }[cmd];
	if (!allowed) return null;
	const flags = {};
	for (let i = 0; i < rest.length; i += 2) {
		if (!allowed.includes(rest[i]) || rest[i + 1] === undefined || rest[i + 1].startsWith('--')) return null;
		flags[rest[i].slice(2)] = rest[i + 1];
	}
	if (!flags.stream || !flags.state) return null;
	if (cmd === 'ingest' && !flags.pass) return null;
	if (flags.budget !== undefined && !(Number(flags.budget) > 0)) return null;
	if (flags.spent !== undefined && !(Number(flags.spent) >= 0)) return null;
	if (flags.owner !== undefined && !/^[1-9]\d*$/.test(flags.owner)) return null;
	return { cmd, flags };
}

// Whether a process is still there: signal 0 tests without sending anything (EPERM means it is there but not ours).
export function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}

async function main(argv) {
	const parsed = parseArgs(argv);
	if (!parsed) {
		console.error(USAGE);
		process.exit(2);
	}
	const { cmd, flags } = parsed;
	const stateDir = path.resolve(flags.state);
	process.env.DF_STATE_DIR = stateDir; // runsFile() and the machine folder follow it
	if (cmd === 'ingest') {
		const records = ingest({ streamFile: flags.stream, stateDir, passId: flags.pass });
		console.log(
			JSON.stringify({
				pass: flags.pass,
				records: records.length,
				costEquivUsd: records.reduce((n, r) => n + r.costEquivUsd, 0),
			}),
		);
		return;
	}
	const ac = new AbortController();
	process.on('SIGTERM', () => ac.abort());
	process.on('SIGINT', () => ac.abort());
	const spend = await watch({
		streamFile: flags.stream,
		stateDir,
		budgetUsd: flags.budget === undefined ? null : Number(flags.budget),
		spentUsd: flags.spent === undefined ? 0 : Number(flags.spent),
		signal: ac.signal,
		ownerAlive: flags.owner === undefined ? undefined : () => alive(Number(flags.owner)),
	});
	console.log(JSON.stringify(spend));
}

if (isMain(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(`usage-ledger.mjs: ${e?.message || e}`);
		process.exit(1);
	});
}
