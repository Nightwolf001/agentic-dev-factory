// The pass ledger: what one pass of claude spent, per task and role, read from its stream-json output (--output-format stream-json
// --verbose). The shapes it reads are in docs/investigations/2026-12-02-stream-json-spike.md: a subagent's own messages are not streamed, so
// its usage comes from the parent's tool_result line (tool_use_result: per-model split, a foreground subagent) or, for a background one,
// from a later system/task_notification line (a total only).
//   usage-ledger.mjs ingest --stream F --state D --pass ID   append one usage record per subagent (and the orchestrator) to runs.jsonl
//   usage-ledger.mjs watch --stream F --state D --budget N   tail the stream while it grows: rate limits into the snapshot, spend to pass-spend.json
// A cost here is an API-price equivalent in USD (costEquivUsd), not what the subscription charges: it is the unit the pass budget and the
// per-task estimate are in.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';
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
		const t = setTimeout(resolve, ms);
		signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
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

// What the stream says about each agent, the session total and the rate limits. Each agentId is kept once: the first tool_result with
// usage, the last task_notification with usage.
function scan(lines) {
	const s = { calls: new Map(), starts: new Map(), results: new Map(), notes: new Map(), result: null, order: [] };
	const see = (id) => id && !s.order.includes(id) && s.order.push(id);
	for (const l of lines) {
		if (!isObject(l)) continue;
		if (l.type === 'assistant') {
			for (const c of Array.isArray(l.message?.content) ? l.message.content : [])
				if (c?.type === 'tool_use' && (c.name === 'Agent' || c.name === 'Task')) s.calls.set(c.id, c.input ?? {});
		} else if (l.type === 'system' && l.subtype === 'task_started' && l.task_id) {
			s.starts.set(l.task_id, l);
		} else if (l.type === 'system' && l.subtype === 'task_notification' && l.task_id && isObject(l.usage)) {
			s.notes.set(l.task_id, l);
			see(l.task_id);
		} else if (l.type === 'result') {
			s.result = l;
		} else if (l.type === 'user' && isObject(l.tool_use_result) && l.tool_use_result.agentId && isObject(l.tool_use_result.usage)) {
			const id = l.tool_use_result.agentId;
			if (!s.results.has(id)) s.results.set(id, { tool_use_id: l.message?.content?.[0]?.tool_use_id ?? null, tur: l.tool_use_result });
			see(id);
		}
	}
	return s;
}

// The ledger of one pass, from the parsed lines of its stream: one record per subagent, one for the orchestrator (the session total in
// the result line minus the subagents, per model), and one `unattributed` record when they do not add up to the session total (the signed difference). Pure: no write.
// Subagent records:
//   from a tool_result (foreground): the per-model split, priced from model-prices.json; a model with no price is priced by the modelUsage
//     ratio (that model's costUSD over its tokens in the result line) and the record is marked approx;
//   from a task_notification (background): tokens.total only, priced by that ratio, always approx. Its model is the Agent call's, else the
//     pass's dominant model. Before the result line there is no ratio, so a priced model counts every token at its input price.
export function buildRecords(lines, { stateDir, passId = null, at = new Date().toISOString() } = {}) {
	const s = scan(lines);
	const mu = isObject(s.result?.modelUsage) ? s.result.modelUsage : null;
	const muCats = (u) => Object.fromEntries(CATS.map((c) => [c, num(u?.[MU_FIELD[c]])]));
	const muKeys = mu ? Object.keys(mu) : [];
	const muKeyFor = (model) => muKeys.find((k) => k === model) ?? muKeys.find((k) => k.startsWith(model) || model.startsWith(k)) ?? null;
	const perToken = (k) => (k && total(muCats(mu[k])) > 0 ? num(mu[k].costUSD) / total(muCats(mu[k])) : 0);
	const dominant = muKeys.slice().sort((a, b) => num(mu[b].costUSD) - num(mu[a].costUSD) || total(muCats(mu[b])) - total(muCats(mu[a])))[0] ?? null;

	const base = (id, tuid, tur) => {
		const binding = AGENT_ID.test(id) && stateDir ? readJson(path.join(stateDir, 'agents', `${id}.json`)) : null;
		const call = s.calls.get(tuid) ?? {};
		return {
			call,
			rec: {
				type: 'usage',
				at,
				pass: passId,
				key: typeof binding?.worktree === 'string' && binding.worktree ? path.basename(binding.worktree) : null,
				role:
					(typeof binding?.role === 'string' && binding.role) ||
					roleOf(call.subagent_type) ||
					roleOf(s.starts.get(id)?.subagent_type) ||
					roleOf(tur?.agentType) ||
					'unknown',
				agentId: id,
			},
		};
	};

	const subs = []; // { rec, muKey, cats?, approxTokens? }
	for (const id of s.order) {
		const r = s.results.get(id);
		if (r) {
			const { tur } = r;
			const { rec } = base(id, r.tool_use_id, tur);
			const model = typeof tur.resolvedModel === 'string' ? tur.resolvedModel : null;
			const cats = Object.fromEntries(CATS.map((c) => [c, num(tur.usage[RESULT_FIELD[c]])]));
			const tokens = isNum(tur.totalTokens) ? tur.totalTokens : total(cats);
			const price = priceFor(model);
			const muKey = model ? muKeyFor(model) : null;
			subs.push({
				rec: {
					...rec,
					models: model ? { [model]: cats } : {},
					tokens: { ...cats, total: tokens },
					costEquivUsd: price ? priced(price, cats) : perToken(muKey) * tokens,
					turns: num(tur.totalToolUseCount),
					toolUses: num(tur.totalToolUseCount),
					durationMs: num(tur.totalDurationMs),
					...(price ? {} : { approx: true }),
				},
				muKey,
				cats,
			});
			continue;
		}
		const note = s.notes.get(id);
		const tuid = note.tool_use_id ?? s.starts.get(id)?.tool_use_id;
		const { rec, call } = base(id, tuid, null);
		// a background task that is not an agent (a shell command, say) has no call, no subagent type and no binding
		if (!s.calls.has(tuid) && !s.starts.get(id)?.subagent_type && rec.key === null && rec.role === 'unknown') continue;
		const wanted = resolveModel(call.model);
		const muKey = (wanted && muKeyFor(wanted)) || dominant;
		const model = muKey ?? wanted;
		const tokens = num(note.usage.total_tokens);
		const price = priceFor(model);
		subs.push({
			rec: {
				...rec,
				models: model ? { [model]: { total: tokens } } : {},
				tokens: { total: tokens },
				costEquivUsd: mu ? perToken(muKey) * tokens : price ? (tokens * price.input) / 1e6 : 0,
				turns: num(note.usage.tool_uses),
				toolUses: num(note.usage.tool_uses),
				durationMs: num(note.usage.duration_ms),
				approx: true,
			},
			muKey,
			approxTokens: tokens,
		});
	}

	const records = subs.map((x) => x.rec);
	if (mu) {
		const models = {};
		let cost = 0;
		for (const k of muKeys) {
			const mine = subs.filter((x) => x.muKey === k);
			const rem = Object.fromEntries(CATS.map((c) => [c, muCats(mu[k])[c] - mine.reduce((n, x) => n + num(x.cats?.[c]), 0)]));
			const price = priceFor(k);
			// a subagent that claims more than the session total leaves nothing for the orchestrator; the reconcile record carries the excess
			for (const c of CATS) rem[c] = Math.max(0, rem[c]);
			const approx = mine.reduce((n, x) => n + num(x.approxTokens), 0);
			const left = total(rem);
			let scale = 1;
			if (approx > 0) scale = approx >= left ? 0 : (left - approx) / left;
			const scaled = Object.fromEntries(CATS.map((c) => [c, rem[c] * scale]));
			cost += price ? priced(price, scaled) : perToken(k) * total(scaled);
			if (total(scaled) >= 0.5) models[k] = Object.fromEntries(CATS.map((c) => [c, Math.round(scaled[c])]));
		}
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
			costEquivUsd: cost,
			turns: num(s.result.num_turns),
			durationMs: num(s.result.duration_ms),
		});
	}
	// The one reconcile record makes the records add up to the session total: costEquivUsd is the signed difference between the result
	// line's total_cost_usd and the other records (negative when the subagents claim more than the session paid). Within $0.01 nothing is added.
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
// as the records accumulate: the subagents seen so far, plus the orchestrator's estimate once the result line is in. reached75 stays true
// once the spend has reached 75% of budgetUsd (onBudget75 is called once then). Ends when the stream has a result line and has not grown
// for idleMs, or when `signal` aborts (SIGTERM, in the CLI). -> the last { costEquivUsd, budgetUsd, reached75 }
export async function watch({
	streamFile,
	stateDir,
	budgetUsd = null,
	onThrottle,
	onBudget75,
	pollMs = 1000,
	idleMs = 2000,
	signal,
	env = process.env,
	passId = null,
} = {}) {
	const spendFile = path.join(stateDir, 'pass-spend.json');
	let offset = 0;
	let pending = Buffer.alloc(0);
	let lines = [];
	let sawResult = false;
	let lastGrowth = Date.now();
	let reached75 = false;
	let spend = { costEquivUsd: 0, budgetUsd, reached75: false };
	let written = null;
	const flush = () => {
		const records = buildRecords(lines, { stateDir, passId });
		const cost = records.filter((r) => r.role !== 'unattributed').reduce((n, r) => n + r.costEquivUsd, 0);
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
	while (!signal?.aborted) {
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

const USAGE = 'usage: usage-ledger.mjs ingest --stream <file> --state <dir> --pass <id> | watch --stream <file> --state <dir> --budget <usd>';

function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	const allowed = { ingest: ['--stream', '--state', '--pass'], watch: ['--stream', '--state', '--budget'] }[cmd];
	if (!allowed) return null;
	const flags = {};
	for (let i = 0; i < rest.length; i += 2) {
		if (!allowed.includes(rest[i]) || rest[i + 1] === undefined || rest[i + 1].startsWith('--')) return null;
		flags[rest[i].slice(2)] = rest[i + 1];
	}
	if (!flags.stream || !flags.state) return null;
	if (cmd === 'ingest' && !flags.pass) return null;
	if (flags.budget !== undefined && !(Number(flags.budget) > 0)) return null;
	return { cmd, flags };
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
				costEquivUsd: records.filter((r) => r.role !== 'unattributed').reduce((n, r) => n + r.costEquivUsd, 0),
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
		signal: ac.signal,
	});
	console.log(JSON.stringify(spend));
}

if (isMain(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(`usage-ledger.mjs: ${e?.message || e}`);
		process.exit(1);
	});
}
