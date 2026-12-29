import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AGENT_MODELS } from '../scripts/config.mjs';
import { runsFile } from '../scripts/run-record.mjs';
import { snapshotPath } from '../scripts/usage.mjs';
import { buildRecords, ingest, priceFor, watch } from '../scripts/usage-ledger.mjs';

const FIXTURE = new URL('./fixtures/usage/pass-stream.jsonl', import.meta.url);
const BUILDER = 'ab04b2d39581c091e';
const REVIEWER = 'ac15c3e4a692d1a2f';
const fixtureLines = () =>
	fs
		.readFileSync(FIXTURE, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `df-ledger-${p}-`));
const toFile = (lines, dir = tmp('stream')) => {
	const f = path.join(dir, 'stream.jsonl');
	fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
	return f;
};
const bind = (stateDir, id, worktree, role) => {
	fs.mkdirSync(path.join(stateDir, 'agents'), { recursive: true });
	fs.writeFileSync(path.join(stateDir, 'agents', `${id}.json`), JSON.stringify({ worktree, role }));
};
const setup = (lines = fixtureLines()) => {
	const stateDir = tmp('state');
	process.env.DF_STATE_DIR = stateDir;
	bind(stateDir, BUILDER, '/w/TASK-7', 'builder');
	return { stateDir, streamFile: toFile(lines), passId: 'pass-1' };
};
const byRole = (recs, role) => recs.filter((r) => r.role === role);
const sum = (recs) => recs.reduce((n, r) => n + r.costEquivUsd, 0);
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} is not within ${eps} of ${b}`);

// The fixture has the shape of a real multi-turn pass (docs/investigations/2026-12-02-stream-json-spike.md, "Multi-turn subagents"): an
// opus orchestrator (result.usage 30 in, 600 out, 41000 cache read, 21500 cache write), a foreground opus builder of 4 turns (3 streamed,
// the last in its tool_result) and a background sonnet reviewer of 3 turns (2 streamed, then a notification). The true cumulative figures
// are builder 8 / 900 / 101000 / 36200 and reviewer 9 / 397 / 42000 / 22100; modelUsage is the orchestrator plus them.
const ORCH = { input: 30, output: 600, cacheRead: 41000, cacheWrite: 21500 };
const BUILDER_TRUE = { input: 8, output: 900, cacheRead: 101000, cacheWrite: 36200 };
const REVIEWER_TRUE = { input: 9, output: 397, cacheRead: 42000, cacheWrite: 22100 };
const TOTAL = 0.41049;

test('a multi-turn foreground subagent gets its cumulative use, not its last turn', () => {
	const recs = ingest(setup());
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(b.type, 'usage');
	assert.equal(b.pass, 'pass-1');
	assert.equal(b.key, 'TASK-7');
	assert.equal(b.role, 'builder');
	assert.equal(b.turns, 4, '3 streamed turns and the final one');
	assert.equal(b.toolUses, 3);
	assert.equal(b.durationMs, 120000);
	assert.deepEqual(b.models, { 'claude-opus-5-5': BUILDER_TRUE });
	assert.deepEqual(b.tokens, { ...BUILDER_TRUE, total: 138108 });
	near(b.costEquivUsd, 0.219232); // 8*4 + 900*20 + 101000*0.2 + 36200*5 per 1M
	assert.ok(!b.approx, 'the only subagent on its model gets the remainder exactly');
});

test('a background subagent gets its cumulative use from its streamed turns and the session total', () => {
	const recs = ingest(setup());
	const r = recs.find((x) => x.agentId === REVIEWER);
	assert.equal(r.key, null); // no binding
	assert.equal(r.role, 'reviewer'); // from the Agent tool_use subagent_type, prefix stripped
	assert.deepEqual(r.models, { 'claude-sonnet-5-5': REVIEWER_TRUE });
	assert.equal(r.tokens.total, 64506);
	near(r.costEquivUsd, 0.063438); // 9*2 + 397*10 + 42000*0.1 + 22100*2.5 per 1M
	assert.equal(r.turns, 3);
	assert.equal(r.toolUses, 2);
	assert.equal(r.durationMs, 60000);
	assert.ok(!r.approx);
});

test('the orchestrator is result.usage, its cumulative use', () => {
	const recs = ingest(setup());
	const o = byRole(recs, 'orchestrator');
	assert.equal(o.length, 1);
	assert.equal(o[0].key, null);
	assert.equal(o[0].agentId, null);
	assert.deepEqual(o[0].models, { 'claude-opus-5-5': ORCH });
	near(o[0].costEquivUsd, 0.12782);
	assert.equal(o[0].turns, 3);
	assert.ok(!o[0].approx);
});

test('the records add up to total_cost_usd exactly: no unattributed record', () => {
	const recs = ingest(setup());
	assert.equal(byRole(recs, 'unattributed').length, 0);
	near(sum(recs), TOTAL, 1e-9);
	assert.equal(recs.length, 3);
});

// The reviewer moved to opus: two subagents now share opus's remainder (17 in, 1297 out, 143000 read, 58300 write) per token kind, in
// proportion to their streamed turns plus the builder's final turn (builder 8 / 172 / 101000 / 36200, reviewer 6 / 8 / 20000 / 22000).
const reviewerOnOpus = () => {
	const lines = JSON.parse(
		JSON.stringify(fixtureLines()).replaceAll('claude-sonnet-5-5', 'claude-opus-5-5').replaceAll('"model":"sonnet"', '"model":"opus"'),
	);
	const res = lines.at(-1);
	const mu = Object.values(res.modelUsage)[0];
	res.modelUsage = {
		'claude-opus-5-5': { inputTokens: 47, outputTokens: 1897, cacheReadInputTokens: 184000, cacheCreationInputTokens: 79800, costUSD: 0.473928 },
	};
	res.total_cost_usd = 0.473928;
	assert.ok(mu);
	return lines;
};

test('two subagents on one model share its remainder in proportion to their turns and are marked approx', () => {
	const recs = ingest(setup(reviewerOnOpus()));
	const b = recs.find((r) => r.agentId === BUILDER);
	const r = recs.find((x) => x.agentId === REVIEWER);
	assert.equal(b.approx, true);
	assert.equal(r.approx, true);
	assert.deepEqual(b.models['claude-opus-5-5'], {
		input: Math.round((17 * 8) / 14),
		output: Math.round((1297 * 172) / 180),
		cacheRead: Math.round((143000 * 101000) / 121000),
		cacheWrite: Math.round((58300 * 36200) / 58200),
	});
	for (const c of ['input', 'output', 'cacheRead', 'cacheWrite'])
		assert.equal(
			b.models['claude-opus-5-5'][c] + r.models['claude-opus-5-5'][c],
			{ input: 17, output: 1297, cacheRead: 143000, cacheWrite: 58300 }[c],
			c,
		);
	near(sum(recs), 0.473928, 1e-9);
	assert.equal(byRole(recs, 'unattributed').length, 0);
});

test('a background agent known only by its notification weighs its total against the others on its model', () => {
	// no streamed turns and no model named: it is priced at the pass's dominant model (opus) and shares opus's remainder with the builder
	const lines = fixtureLines().filter((l) => !(l.type === 'assistant' && l.parent_tool_use_id === 'toolu_r1'));
	for (const l of lines) {
		const c = l.message?.content?.[0];
		if (c?.name === 'Agent' && c.input.run_in_background) delete c.input.model;
	}
	const recs = ingest(setup(lines));
	const r = recs.find((x) => x.agentId === REVIEWER);
	const b = recs.find((x) => x.agentId === BUILDER);
	assert.deepEqual(Object.keys(r.models), ['claude-opus-5-5']);
	assert.equal(r.approx, true);
	assert.equal(b.approx, true);
	// the builder weighs its streamed turns and final turn (137380 tokens), the reviewer its 22492 notification total
	near(r.tokens.total / (r.tokens.total + b.tokens.total), 22492 / (22492 + 137380), 0.005);
	// sonnet has no subagent left: its use goes to the orchestrator
	assert.deepEqual(byRole(recs, 'orchestrator')[0].models['claude-sonnet-5-5'], REVIEWER_TRUE);
	near(sum(recs), TOTAL, 1e-9);
});

test('ingest takes key and role from the binding when there is one', () => {
	const ctx = setup();
	bind(ctx.stateDir, REVIEWER, '/w/TASK-7', 'reviewer');
	const r = ingest(ctx).find((x) => x.agentId === REVIEWER);
	assert.equal(r.key, 'TASK-7');
	assert.equal(r.role, 'reviewer');
});

test('ingest gives an unbound agent with no subagent_type the role unknown', () => {
	const lines = fixtureLines().map((l) => {
		const c = l.message?.content?.[0];
		if (c?.name === 'Agent' && c.input.run_in_background) delete c.input.subagent_type;
		if (l.task_id === REVIEWER) delete l.subagent_type;
		if (l.agent_id === REVIEWER) delete l.subagent_type;
		return l;
	});
	const r = ingest(setup(lines)).find((x) => x.agentId === REVIEWER);
	assert.equal(r.role, 'unknown');
});

test('ingest de-duplicates: a repeated line and a tool_result plus task_notification for one agent give one record', () => {
	const lines = fixtureLines();
	const result = lines.find((l) => l.tool_use_result?.agentId === BUILDER);
	const turn = lines.find((l) => l.message?.id === 'msg_b2');
	lines.splice(lines.indexOf(result), 0, result);
	lines.splice(lines.indexOf(turn), 0, turn);
	lines.splice(lines.length - 1, 0, {
		type: 'system',
		subtype: 'task_notification',
		task_id: BUILDER,
		tool_use_id: 'toolu_b1',
		status: 'completed',
		usage: { total_tokens: 99999, tool_uses: 1, duration_ms: 1 },
	});
	const recs = ingest(setup(lines));
	const mine = recs.filter((r) => r.agentId === BUILDER);
	assert.equal(mine.length, 1);
	assert.deepEqual(mine[0].models['claude-opus-5-5'], BUILDER_TRUE);
	assert.equal(mine[0].turns, 4);
	assert.ok(!mine[0].approx);
});

test('a result.usage above the session total is held to it: nothing is negative', () => {
	const lines = fixtureLines();
	lines.at(-1).usage.output_tokens = 2000; // more than opus's 1500 in modelUsage
	const recs = ingest(setup(lines));
	const o = byRole(recs, 'orchestrator')[0];
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(o.models['claude-opus-5-5'].output, 1500);
	assert.equal(b.models['claude-opus-5-5'].output, 0);
	for (const r of recs) for (const m of Object.values(r.models)) for (const v of Object.values(m)) assert.ok(v >= 0);
	near(sum(recs), TOTAL, 1e-9);
});

test('a small difference (within $0.01 of the total) adds no record', () => {
	const lines = fixtureLines();
	lines.at(-1).total_cost_usd = TOTAL + 0.009;
	const recs = ingest(setup(lines));
	assert.equal(byRole(recs, 'unattributed').length, 0);
	near(sum(recs), TOTAL, 0.01);
});

test('the reconcile record is the signed difference: a total $0.05 over and $0.05 under both add up', () => {
	for (const delta of [0.05, -0.05]) {
		const lines = fixtureLines();
		lines.at(-1).total_cost_usd = TOTAL + delta;
		const recs = ingest(setup(lines));
		const u = byRole(recs, 'unattributed');
		assert.equal(u.length, 1, `delta ${delta}`);
		near(u[0].costEquivUsd, delta, 1e-9);
		assert.equal(u[0].deltaUsd, u[0].costEquivUsd);
		assert.equal(u[0].key, null);
		near(sum(recs), TOTAL + delta, 1e-9);
	}
});

test('an unknown model gets no price and falls back to the modelUsage ratio', () => {
	const lines = JSON.parse(JSON.stringify(fixtureLines()).replaceAll('claude-opus-5-5', 'claude-mystery-9'));
	const recs = ingest(setup(lines));
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(priceFor('claude-mystery-9'), null);
	near(b.costEquivUsd, (138108 * 0.347052) / 201238);
	near(sum(recs), TOTAL, 1e-9);
});

test('ingest appends the records to runs.jsonl', () => {
	const ctx = setup();
	const before = fs.existsSync(runsFile()) ? fs.readFileSync(runsFile(), 'utf8').split('\n').filter(Boolean).length : 0;
	const recs = ingest(ctx);
	const after = fs
		.readFileSync(runsFile(), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	assert.equal(after.length - before, recs.length);
	assert.deepEqual(after.slice(before), recs);
});

test('ingest appends to <stateDir>/runs/runs.jsonl when stateDir differs from DF_STATE_DIR', () => {
	const ctx = setup();
	const other = tmp('other-state');
	bind(other, BUILDER, '/w/TASK-9', 'builder');
	const recs = ingest({ ...ctx, stateDir: other });
	const file = path.join(other, 'runs', 'runs.jsonl');
	assert.deepEqual(
		fs
			.readFileSync(file, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((l) => JSON.parse(l)),
		recs,
	);
	assert.equal(recs.find((r) => r.agentId === BUILDER).key, 'TASK-9'); // the bindings of that state folder
	assert.ok(!fs.existsSync(path.join(ctx.stateDir, 'runs', 'runs.jsonl')));
});

// No result line: what streamed. Orchestrator 30 / 12 / 41000 / 21500 ($0.11606), builder streamed plus its final turn 8 / 172 / 101000 /
// 36200 ($0.204672), reviewer streamed 6 / 8 / 20000 / 22000 ($0.057092): all approx, the output tokens too low.
const LIVE = 0.11606 + 0.204672 + 0.057092;

test('ingest with no result line records what streamed, every record approx', () => {
	const lines = fixtureLines().filter((l) => l.type !== 'result');
	const recs = ingest(setup(lines));
	const o = byRole(recs, 'orchestrator');
	assert.equal(o.length, 1);
	assert.deepEqual(o[0].models, { 'claude-opus-5-5': { input: 30, output: 12, cacheRead: 41000, cacheWrite: 21500 } });
	assert.deepEqual(recs.find((r) => r.agentId === BUILDER).models, {
		'claude-opus-5-5': { input: 8, output: 172, cacheRead: 101000, cacheWrite: 36200 },
	});
	assert.ok(recs.every((r) => r.approx));
	near(sum(recs), LIVE, 1e-9);
});

test('price table covers every model in the allowlist', () => {
	const table = JSON.parse(fs.readFileSync(new URL('../scripts/model-prices.json', import.meta.url), 'utf8'));
	for (const alias of AGENT_MODELS) {
		assert.ok(table.aliases[alias], `no alias for ${alias}`);
		assert.ok(priceFor(table.aliases[alias]), `${alias} -> ${table.aliases[alias]} is not priced`);
	}
});

test('priceFor matches by prefix, longest first', () => {
	assert.equal(priceFor('claude-haiku-5-5-20261101').input, 0.1);
	assert.equal(priceFor('claude-opus-5-5-x').input, 4);
	assert.equal(priceFor('claude-opus-5').input, 5);
	assert.equal(priceFor('gpt-4'), null);
});

// Without a row of its own a new version takes an older one's price through the prefix match (claude-opus-5-6 -> claude-opus-5).
test('the current models are priced by their own row, not by an older version', () => {
	const table = JSON.parse(fs.readFileSync(new URL('../scripts/model-prices.json', import.meta.url), 'utf8'));
	for (const [alias, id] of Object.entries(table.aliases)) assert.ok(Object.hasOwn(table.prices, id), `${alias} -> ${id} has no row`);
	assert.deepEqual(priceFor('claude-opus-5-6'), { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
	assert.deepEqual(priceFor('claude-sonnet-5-6'), { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
});

test('buildRecords is pure: same lines, same records', () => {
	const ctx = setup();
	const a = buildRecords(fixtureLines(), { stateDir: ctx.stateDir, passId: 'p', at: '2026-12-02T10:00:00Z' });
	const b = buildRecords(fixtureLines(), { stateDir: ctx.stateDir, passId: 'p', at: '2026-12-02T10:00:00Z' });
	assert.deepEqual(a, b);
});

// ---- watch ----
const watchCtx = (lines) => {
	const stateDir = tmp('wstate');
	process.env.DF_STATE_DIR = stateDir;
	return { stateDir, streamFile: toFile(lines) };
};
const FAST = { pollMs: 10, idleMs: 80 };
const rateEvent = (status, over = {}) => ({
	type: 'rate_limit_event',
	rate_limit_info: {
		status,
		resetsAt: 1796200000,
		rateLimitType: 'five_hour',
		utilization: 0.6,
		unifiedWindows: {
			five_hour: { utilization: 0.6, resetsAt: 1796200000, status },
			seven_day: { utilization: 0.3, resetsAt: 1796600000, status: 'allowed' },
		},
		...over,
	},
});
const seedSnapshot = () => {
	fs.mkdirSync(path.dirname(snapshotPath()), { recursive: true });
	fs.writeFileSync(
		snapshotPath(),
		JSON.stringify({
			fetchedAt: '2026-12-02T08:00:00.000Z',
			source: 'get_usage',
			fiveHour: { pct: 10, resetsAt: '2026-12-02T12:00:00.000Z' },
			week: { pct: 20, resetsAt: '2026-12-07T04:00:00.000Z' },
			scoped: [],
			throttle: null,
		}),
	);
};
const result = () => fixtureLines().at(-1);

test('watch updates the snapshot percents (0..1 becomes 0..100) and ignores allowed_warning for throttle', async () => {
	const ctx = watchCtx([rateEvent('allowed_warning'), result()]);
	seedSnapshot();
	const throttles = [];
	await watch({ ...ctx, budgetUsd: 10, onThrottle: (i) => throttles.push(i), ...FAST });
	const snap = JSON.parse(fs.readFileSync(snapshotPath(), 'utf8'));
	near(snap.fiveHour.pct, 60);
	near(snap.week.pct, 30);
	assert.equal(snap.throttle, null);
	assert.deepEqual(throttles, []);
});

test('watch sets throttle on a rejected rate_limit_event and calls onThrottle', async () => {
	const ctx = watchCtx([rateEvent('rejected'), result()]);
	seedSnapshot();
	const throttles = [];
	await watch({ ...ctx, budgetUsd: 10, onThrottle: (i) => throttles.push(i), ...FAST });
	const snap = JSON.parse(fs.readFileSync(snapshotPath(), 'utf8'));
	assert.equal(snap.throttle.status, 'rejected');
	assert.equal(snap.throttle.resetsAt, new Date(1796200000 * 1000).toISOString());
	assert.ok(Date.parse(snap.throttle.at) > 0);
	assert.equal(throttles.length, 1);
	assert.equal(throttles[0].status, 'rejected');
});

test('watch writes throttle even when there is no snapshot yet', async () => {
	const ctx = watchCtx([rateEvent('rejected'), result()]);
	assert.ok(!fs.existsSync(snapshotPath()));
	await watch({ ...ctx, budgetUsd: 10, ...FAST });
	assert.equal(JSON.parse(fs.readFileSync(snapshotPath(), 'utf8')).throttle.status, 'rejected');
});

test('watch writes pass-spend.json and flags reached75 at 75% of the budget', async () => {
	const ctx = watchCtx(fixtureLines());
	let hit = 0;
	await watch({ ...ctx, budgetUsd: 0.2, onBudget75: () => hit++, ...FAST });
	const spend = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'pass-spend.json'), 'utf8'));
	near(spend.costEquivUsd, TOTAL, 1e-9); // the session total once the result line is in
	assert.equal(spend.budgetUsd, 0.2);
	assert.equal(spend.reached75, true); // 0.41 >= 0.15
	assert.equal(hit, 1);
});

test('watch does not flag reached75 below 75%', async () => {
	const ctx = watchCtx(fixtureLines());
	await watch({ ...ctx, budgetUsd: 10, ...FAST });
	const spend = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'pass-spend.json'), 'utf8'));
	assert.equal(spend.reached75, false);
});

test('before the result arrives the running spend is every streamed message plus finished final turns', async () => {
	const ctx = watchCtx(fixtureLines().filter((l) => l.type !== 'result'));
	const ac = new AbortController();
	const p = watch({ ...ctx, budgetUsd: 10, signal: ac.signal, ...FAST });
	await new Promise((r) => setTimeout(r, 200));
	const spend = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'pass-spend.json'), 'utf8'));
	near(spend.costEquivUsd, LIVE, 1e-9); // the orchestrator's own turns count too, and the builder's every turn
	ac.abort(); // SIGTERM stands in for this
	await p;
});

test('watch tails a file that grows and exits 2 s (idleMs) after the result line', async () => {
	const dir = tmp('grow');
	const stateDir = tmp('gstate');
	process.env.DF_STATE_DIR = stateDir;
	const streamFile = path.join(dir, 'stream.jsonl');
	const lines = fixtureLines();
	fs.writeFileSync(
		streamFile,
		lines
			.slice(0, 5)
			.map((l) => JSON.stringify(l) + '\n')
			.join(''),
	);
	let done = false;
	const p = watch({ streamFile, stateDir, budgetUsd: 10, ...FAST }).then(() => (done = true));
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(done, false);
	// a line written in two pieces is read whole
	const rest = lines
		.slice(5)
		.map((l) => JSON.stringify(l) + '\n')
		.join('');
	fs.appendFileSync(streamFile, rest.slice(0, 50));
	await new Promise((r) => setTimeout(r, 50));
	fs.appendFileSync(streamFile, rest.slice(50));
	await p;
	assert.ok(done);
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, TOTAL, 1e-9);
});

test('watch waits for a stream file that does not exist yet', async () => {
	const dir = tmp('late');
	const stateDir = tmp('lstate');
	process.env.DF_STATE_DIR = stateDir;
	const streamFile = path.join(dir, 'stream.jsonl');
	const p = watch({ streamFile, stateDir, budgetUsd: 10, ...FAST });
	await new Promise((r) => setTimeout(r, 60));
	fs.writeFileSync(
		streamFile,
		fixtureLines()
			.map((l) => JSON.stringify(l) + '\n')
			.join(''),
	);
	await p;
	assert.ok(fs.existsSync(path.join(stateDir, 'pass-spend.json')));
});

test('onThrottle is called and the failure logged when the snapshot cannot be written', async () => {
	const ctx = watchCtx([rateEvent('rejected'), result()]);
	// a machine folder under a plain file: the snapshot lock cannot be made
	const blocker = path.join(tmp('blocker'), 'file');
	fs.writeFileSync(blocker, 'x');
	const env = { ...process.env, DF_STATE_DIR: path.join(blocker, 'state') };
	const throttles = [];
	const written = [];
	const realWrite = process.stderr.write;
	process.stderr.write = (chunk) => (written.push(String(chunk)), true);
	try {
		await watch({ ...ctx, budgetUsd: 10, env, onThrottle: (i) => throttles.push(i), ...FAST });
	} finally {
		process.stderr.write = realWrite;
	}
	assert.equal(throttles.length, 1);
	assert.equal(throttles[0].status, 'rejected');
	assert.ok(
		written.some((w) => w.includes('usage snapshot')),
		written.join(''),
	);
	assert.ok(fs.existsSync(path.join(ctx.stateDir, 'pass-spend.json')), 'the watch carried on');
});

test('a final result line with no trailing newline still ends watch', async () => {
	const stateDir = tmp('nl-state');
	process.env.DF_STATE_DIR = stateDir;
	const streamFile = path.join(tmp('nl'), 'stream.jsonl');
	const lines = fixtureLines();
	fs.writeFileSync(streamFile, lines.map((l) => JSON.stringify(l)).join('\n')); // no newline after the last line
	await Promise.race([
		watch({ streamFile, stateDir, budgetUsd: 10, ...FAST }),
		new Promise((_, rej) => setTimeout(() => rej(new Error('watch did not end')), 3000)),
	]);
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, TOTAL, 1e-9);
});

test('a half-written last line is kept, not dropped, while the writer pauses', async () => {
	const stateDir = tmp('half-state');
	process.env.DF_STATE_DIR = stateDir;
	const streamFile = path.join(tmp('half'), 'stream.jsonl');
	const lines = fixtureLines();
	const text = lines.map((l) => JSON.stringify(l)).join('\n');
	const cut = text.length - 40;
	fs.writeFileSync(streamFile, text.slice(0, cut));
	const p = watch({ streamFile, stateDir, budgetUsd: 10, ...FAST });
	await new Promise((r) => setTimeout(r, 250)); // longer than idleMs
	fs.appendFileSync(streamFile, text.slice(cut));
	await p;
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, TOTAL, 1e-9);
});

test('watch ends when its owner is gone, even with no result line in the stream', async () => {
	const stateDir = tmp('owner-state');
	process.env.DF_STATE_DIR = stateDir;
	const streamFile = toFile(fixtureLines().filter((l) => l.type !== 'result'));
	let alive = true;
	setTimeout(() => (alive = false), 100);
	await Promise.race([
		watch({ streamFile, stateDir, budgetUsd: 10, ownerAlive: () => alive, ...FAST }),
		new Promise((_, rej) => setTimeout(() => rej(new Error('watch outlived its owner')), 3000)),
	]);
});

test('usage-ledger.mjs watch --owner exits once that process is gone', async () => {
	const { spawn, spawnSync } = await import('node:child_process');
	const gone = spawnSync(process.execPath, ['-e', '0']).pid; // a process that has already exited
	const stateDir = tmp('owner-cli');
	const streamFile = toFile(fixtureLines().filter((l) => l.type !== 'result'));
	const script = new URL('../scripts/usage-ledger.mjs', import.meta.url).pathname;
	const child = spawn(process.execPath, [script, 'watch', '--stream', streamFile, '--state', stateDir, '--budget', '10', '--owner', String(gone)], {
		env: { ...process.env, DF_STATE_DIR: stateDir },
		stdio: 'ignore',
	});
	const code = await Promise.race([new Promise((r) => child.on('exit', (c) => r(c))), new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
	if (code === 'timeout') child.kill('SIGKILL');
	assert.equal(code, 0);
	assert.equal(
		spawnSync(process.execPath, [script, 'watch', '--stream', streamFile, '--state', stateDir, '--owner', 'abc']).status,
		2,
		'a pid that is not a number is a usage error',
	);
});

// The stage record a bind leaves (scripts/run-context.mjs recordPhase), which outlives the binding.
const phase = (stateDir, id, fields) => {
	fs.mkdirSync(path.join(stateDir, 'agent-phases'), { recursive: true });
	fs.writeFileSync(path.join(stateDir, 'agent-phases', `${id}.json`), JSON.stringify({ agentId: id, ...fields }));
};
const T0 = Date.parse('2026-12-04T10:00:00.000Z');
const iso = (s) => new Date(T0 + s * 1000).toISOString();
// the builder's three streamed turns at 10 s, 20 s and 30 s after T0
const timed = () =>
	fixtureLines().map((l) => {
		const at = { msg_b1: 10, msg_b2: 20, msg_b3: 30 }[l.message?.id];
		return at === undefined ? l : { ...l, timestamp: iso(at) };
	});
const qaRun = (worktree, n, fields) => {
	fs.mkdirSync(path.join(worktree, '.dev-factory', 'qa'), { recursive: true });
	fs.writeFileSync(path.join(worktree, '.dev-factory', 'qa', `run-${n}.json`), JSON.stringify({ run: n, ...fields }));
};

test('a record takes key and stage from the stage record when the binding is gone, with no stale field', () => {
	const ctx = setup();
	fs.rmSync(path.join(ctx.stateDir, 'agents'), { recursive: true, force: true }); // the stop gate removed the bindings
	phase(ctx.stateDir, BUILDER, { key: 'APP-9', role: 'builder', until: 'build', dispatch: 'fix', worktree: '/w/x', at: iso(0) });
	phase(ctx.stateDir, REVIEWER, { key: 'APP-9', role: 'reviewer', axis: 'peer', stage: 'find', worktree: '/w/x', at: iso(0) });
	const recs = ingest(ctx);
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(b.key, 'APP-9');
	assert.equal(b.role, 'builder');
	assert.equal(b.until, 'build');
	assert.equal(b.dispatch, 'fix');
	assert.equal(b.axis, undefined);
	const r = recs.find((x) => x.agentId === REVIEWER);
	assert.equal(r.key, 'APP-9');
	assert.equal(r.axis, 'peer');
	assert.equal(r.stage, 'find');
	assert.equal(r.until, undefined);
	near(sum(recs), TOTAL, 1e-9);
});

test("a builder's tokens split into implement and QA at its first qa.mjs start, and the halves add up to the record", () => {
	const ctx = setup(timed());
	const worktree = tmp('wt');
	phase(ctx.stateDir, BUILDER, { key: 'APP-9', role: 'builder', until: 'build', dispatch: 'build', worktree, at: iso(0) });
	qaRun(worktree, 1, { key: 'APP-9', startedAt: iso(25) }); // between the second and the third turn
	qaRun(worktree, 2, { key: 'APP-9', startedAt: iso(29) }); // a later run of the same walk
	qaRun(worktree, 3, { key: 'OTHER', startedAt: iso(15) }); // another key
	qaRun(worktree, 4, { key: 'APP-9', startedAt: iso(-60) }); // before this agent bound
	const b = ingest(ctx).find((r) => r.agentId === BUILDER);
	assert.equal(b.split.qaStartedAt, iso(25));
	// streamed before: turns 1 and 2; after: turn 3 and the final turn. The record's output (900, of 172 streamed) is shared 12 : 160.
	assert.deepEqual(b.split.implement.tokens, { input: 4, output: 63, cacheRead: 30000, cacheWrite: 35000, total: 65067 });
	assert.deepEqual(b.split.qa.tokens, { input: 4, output: 837, cacheRead: 71000, cacheWrite: 1200, total: 73041 });
	near(b.split.implement.costEquivUsd + b.split.qa.costEquivUsd, b.costEquivUsd, 1e-9);
	assert.ok(b.split.qa.costEquivUsd > 0 && b.split.implement.costEquivUsd > 0);
});

test('no split without a QA start in the agent lifetime, without message times, or for a ship dispatch', () => {
	const worktree = tmp('wt');
	const base = { key: 'APP-9', role: 'builder', until: 'build', worktree, at: iso(0) };
	// no QA run at all (mark-na, a block before QA)
	let ctx = setup(timed());
	phase(ctx.stateDir, BUILDER, base);
	assert.equal(ingest(ctx).find((r) => r.agentId === BUILDER).split, undefined);
	// a QA run started after the agent's last message belongs to a later agent
	qaRun(worktree, 1, { key: 'APP-9', startedAt: iso(120) });
	ctx = setup(timed());
	phase(ctx.stateDir, BUILDER, base);
	assert.equal(ingest(ctx).find((r) => r.agentId === BUILDER).split, undefined);
	// a message without a time: nothing to split by
	qaRun(worktree, 2, { key: 'APP-9', startedAt: iso(25) });
	ctx = setup(fixtureLines());
	phase(ctx.stateDir, BUILDER, base);
	assert.equal(ingest(ctx).find((r) => r.agentId === BUILDER).split, undefined);
	// the ship dispatch walks no QA
	ctx = setup(timed());
	phase(ctx.stateDir, BUILDER, { ...base, until: 'ship' });
	const ship = ingest(ctx).find((r) => r.agentId === BUILDER);
	assert.equal(ship.split, undefined);
	assert.equal(ship.until, 'ship');
});

// A pass runs as a sequence of sessions, and the 75% cushion is the pass's: a session that starts with most of the budget already
// spent must not claim new work just because its own stream is still cheap.
test('the watcher counts what earlier sessions of the pass spent, so reached75 is the pass’s and not one session’s', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-watch-spent-'));
	const stream = path.join(dir, 's2.jsonl');
	fs.writeFileSync(stream, '');
	const ac = new AbortController();
	const hit = [];
	const done = watch({
		streamFile: stream,
		stateDir: dir,
		budgetUsd: 40,
		spentUsd: 31,
		pollMs: 10,
		idleMs: 30,
		signal: ac.signal,
		onBudget75: (x) => hit.push(x),
	});
	// this session has spent little; the pass has spent 31 of 40 already
	fs.appendFileSync(stream, `${JSON.stringify({ type: 'result', total_cost_usd: 0.5, num_turns: 1 })}\n`);
	const out = await done;
	assert.equal(out.reached75, true, 'the pass is past 75% of 40 once the earlier sessions are counted');
	assert.equal(hit.length, 1);
	assert.ok(out.costEquivUsd >= 31, `the figure is the pass's, got ${out.costEquivUsd}`);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'pass-spend.json'), 'utf8')).reached75, true);
});
