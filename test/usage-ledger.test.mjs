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

test('ingest attributes a foreground subagent to its task and role from the tool_result usage', () => {
	const recs = ingest(setup());
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(b.type, 'usage');
	assert.equal(b.pass, 'pass-1');
	assert.equal(b.key, 'TASK-7');
	assert.equal(b.role, 'builder');
	assert.equal(b.turns, 9);
	assert.equal(b.toolUses, 9);
	assert.equal(b.durationMs, 120000);
	assert.deepEqual(b.models, { 'claude-opus-5-5': { input: 500, output: 3000, cacheRead: 40000, cacheWrite: 10000 } });
	assert.equal(b.tokens.total, 53500);
	near(b.costEquivUsd, 0.12); // 500*4 + 3000*20 + 40000*0.2 + 10000*5 per 1M
	assert.ok(!b.approx);
});

test('ingest records a background subagent from its task_notification as approx, priced by the modelUsage ratio', () => {
	const recs = ingest(setup());
	const r = recs.find((x) => x.agentId === REVIEWER);
	assert.equal(r.key, null); // no binding
	assert.equal(r.role, 'reviewer'); // from the Agent tool_use subagent_type, prefix stripped
	assert.equal(r.approx, true);
	assert.equal(r.tokens.total, 30000);
	assert.equal(r.turns, 4);
	assert.equal(r.durationMs, 60000);
	near(r.costEquivUsd, (30000 * 0.0312) / 30500);
	assert.deepEqual(Object.keys(r.models), ['claude-sonnet-5-5']);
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
		if (l.subtype === 'task_started' && l.task_id === REVIEWER) delete l.subagent_type;
		return l;
	});
	const r = ingest(setup(lines)).find((x) => x.agentId === REVIEWER);
	assert.equal(r.role, 'unknown');
});

test('a background subagent whose model is not given is priced at the pass dominant model', () => {
	const lines = fixtureLines().map((l) => {
		const c = l.message?.content?.[0];
		if (c?.name === 'Agent' && c.input.run_in_background) delete c.input.model;
		return l;
	});
	const r = ingest(setup(lines)).find((x) => x.agentId === REVIEWER);
	assert.deepEqual(Object.keys(r.models), ['claude-opus-5-5']); // the costliest model in modelUsage
	near(r.costEquivUsd, (30000 * 0.1448) / 76200);
});

test('ingest records the orchestrator as modelUsage minus the subagents, per model', () => {
	const recs = ingest(setup());
	const o = byRole(recs, 'orchestrator');
	assert.equal(o.length, 1);
	assert.equal(o[0].key, null);
	assert.equal(o[0].agentId, null);
	assert.deepEqual(o[0].models['claude-opus-5-5'], { input: 200, output: 500, cacheRead: 20000, cacheWrite: 2000 });
	near(o[0].costEquivUsd, 0.0248 + (0.0312 * 500) / 30500);
});

test('ingest reconciles: no unattributed record when the sum matches the result total', () => {
	const recs = ingest(setup());
	assert.equal(byRole(recs, 'unattributed').length, 0);
	near(sum(recs), 0.176, 0.0005);
});

test('ingest reconciles: one unattributed record when the result total is $0.05 higher', () => {
	const lines = fixtureLines();
	lines.at(-1).total_cost_usd = 0.176 + 0.05;
	const recs = ingest(setup(lines));
	const u = byRole(recs, 'unattributed');
	assert.equal(u.length, 1);
	near(u[0].costEquivUsd, 0.05, 0.001);
	assert.equal(u[0].key, null);
});

test('ingest de-duplicates: a repeated line and a tool_result plus task_notification for one agent give one record', () => {
	const lines = fixtureLines();
	const result = lines.find((l) => l.tool_use_result?.agentId === BUILDER);
	// a repeated line, and a rollup notification for the same (foreground) agent with a different figure
	lines.splice(lines.indexOf(result), 0, result);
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
	assert.equal(mine[0].tokens.total, 53500); // the tool_result wins
	assert.ok(!mine[0].approx);
});

const overClaim = (output) => {
	const lines = fixtureLines();
	// the builder reports more opus output than the whole session did (3500)
	lines.find((l) => l.tool_use_result?.agentId === BUILDER).tool_use_result.usage.output_tokens = output;
	return lines;
};

test('an over-claim zeroes the orchestrator figure and is carried once, negative, by the reconcile record', () => {
	const recs = ingest(setup(overClaim(5000)));
	const o = byRole(recs, 'orchestrator')[0];
	assert.equal(o.models['claude-opus-5-5'].output, 0);
	for (const m of Object.values(o.models)) for (const v of Object.values(m)) assert.ok(v >= 0);
	assert.ok(!recs.some((r) => r.reason === 'clamped'), 'no separate clamped record');
	const b = recs.find((r) => r.agentId === BUILDER);
	near(b.costEquivUsd, 0.16); // 500*4 + 5000*20 + 40000*0.2 + 10000*5 per 1M
	near(o.costEquivUsd, 0.0008 + 0.004 + 0.01 + (0.0312 * 500) / 30500); // opus 200 in, 20000 cache read, 2000 cache write; sonnet remainder
	const u = byRole(recs, 'unattributed');
	assert.equal(u.length, 1);
	near(u[0].costEquivUsd, 0.176 - (b.costEquivUsd + o.costEquivUsd + recs.find((r) => r.agentId === REVIEWER).costEquivUsd), 1e-9);
	near(u[0].costEquivUsd, -0.03, 0.002);
	assert.equal(u[0].deltaUsd, u[0].costEquivUsd);
	near(sum(recs), 0.176, 0.01);
});

test('a small over-claim (within $0.01 of the total) adds no record', () => {
	const recs = ingest(setup(overClaim(3600)));
	assert.equal(byRole(recs, 'unattributed').length, 0);
	near(sum(recs), 0.176, 0.01);
});

test('the reconcile record is the signed difference: a total $0.05 over and $0.05 under both add up', () => {
	for (const delta of [0.05, -0.05]) {
		const lines = fixtureLines();
		lines.at(-1).total_cost_usd = 0.176 + delta;
		const recs = ingest(setup(lines));
		const u = byRole(recs, 'unattributed');
		assert.equal(u.length, 1, `delta ${delta}`);
		near(u[0].costEquivUsd, delta, 0.001);
		assert.equal(u[0].deltaUsd, u[0].costEquivUsd);
		near(sum(recs), 0.176 + delta, 1e-9);
	}
});

test('an unknown model gets no price and falls back to the modelUsage ratio', () => {
	const lines = JSON.parse(JSON.stringify(fixtureLines()).replaceAll('claude-opus-5-5', 'claude-mystery-9'));
	const recs = ingest(setup(lines));
	const b = recs.find((r) => r.agentId === BUILDER);
	assert.equal(priceFor('claude-mystery-9'), null);
	near(b.costEquivUsd, (53500 * 0.1448) / 76200);
	assert.equal(b.approx, true);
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

test('ingest with no result line still records the subagents and no orchestrator', () => {
	const lines = fixtureLines().filter((l) => l.type !== 'result');
	const recs = ingest(setup(lines));
	assert.equal(byRole(recs, 'orchestrator').length, 0);
	assert.ok(recs.some((r) => r.agentId === BUILDER));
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
	near(spend.costEquivUsd, 0.176, 0.0005); // subagents plus the orchestrator estimate from the result
	assert.equal(spend.budgetUsd, 0.2);
	assert.equal(spend.reached75, true); // 0.176 >= 0.15
	assert.equal(hit, 1);
});

test('watch does not flag reached75 below 75%', async () => {
	const ctx = watchCtx(fixtureLines());
	await watch({ ...ctx, budgetUsd: 10, ...FAST });
	const spend = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'pass-spend.json'), 'utf8'));
	assert.equal(spend.reached75, false);
});

test('before the result arrives the running spend is the subagents only', async () => {
	const ctx = watchCtx(fixtureLines().filter((l) => l.type !== 'result'));
	const ac = new AbortController();
	const p = watch({ ...ctx, budgetUsd: 10, signal: ac.signal, ...FAST });
	await new Promise((r) => setTimeout(r, 200));
	const spend = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'pass-spend.json'), 'utf8'));
	near(spend.costEquivUsd, 0.12 + 0.06, 0.0005); // no result yet: the background reviewer counts at the sonnet input price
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
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, 0.176, 0.0005);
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
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, 0.176, 0.0005);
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
	near(JSON.parse(fs.readFileSync(path.join(stateDir, 'pass-spend.json'), 'utf8')).costEquivUsd, 0.176, 0.0005);
});
