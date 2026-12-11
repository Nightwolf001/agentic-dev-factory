import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RESULT, ROOT, logOf, passFixture, pluginWithoutDoctor } from './scheduler-fixtures.mjs';

// ---- usage-aware passes: the gate, the stream and the budget ----

const STREAM = fs.readFileSync(path.join(ROOT, 'test/fixtures/usage/pass-stream.jsonl'), 'utf8');
const readRunsOf = (f) => {
	const file = path.join(f.state, 'runs', 'runs.jsonl');
	return fs.existsSync(file)
		? fs
				.readFileSync(file, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l))
		: [];
};
const argAfter = (f, flag) => {
	const args = fs.readFileSync(path.join(f.home, 'claude-args'), 'utf8').trim().split('\n');
	return args[args.indexOf(flag) + 1];
};
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test('a pass is deferred when the factory share is used', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '90');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.match(log, /usage: deferred \(factory share used: 5h 90% \/ 85%/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false, 'no session was started');
	const pass = readRunsOf(f).filter((x) => x.type === 'pass');
	assert.equal(pass.length, 1);
	assert.equal(pass[0].outcome, 'deferred');
	assert.equal(pass[0].usage5hStart, 90);
	assert.equal(fs.existsSync(f.pending), false, 'the pending frontier is discarded');
	assert.equal(fs.existsSync(f.committed), false, 'and not remembered');
});

test('a pass exports the slots and writes the stream and last-pass.json', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	// an earlier pass's spend is never read as this one's
	fs.writeFileSync(path.join(f.state, 'pass-spend.json'), JSON.stringify({ costEquivUsd: 99, budgetUsd: 40, reached75: true }));
	fs.writeFileSync(path.join(f.home, 'pass-sleep'), '1');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1', log);
	assert.equal(argAfter(f, '--output-format'), 'stream-json');
	assert.ok(fs.readFileSync(path.join(f.home, 'claude-args'), 'utf8').split('\n').includes('--verbose'));
	const passes = fs.readdirSync(path.join(f.state, 'passes')).filter((n) => n.endsWith('.jsonl'));
	assert.equal(passes.length, 1, passes.join(' '));
	assert.equal(fs.readFileSync(path.join(f.state, 'passes', passes[0]), 'utf8'), STREAM, 'the whole stream is kept');
	const last = JSON.parse(fs.readFileSync(path.join(f.state, 'last-pass.json'), 'utf8'));
	assert.equal(last.type, 'result');
	assert.equal(last.result, 'tick: done');
	const runs = readRunsOf(f);
	const usage = runs.filter((x) => x.type === 'usage');
	assert.ok(
		usage.some((x) => x.role === 'builder'),
		JSON.stringify(usage),
	);
	assert.ok(usage.some((x) => x.role === 'orchestrator'));
	assert.equal(new Set(usage.map((x) => x.pass)).size, 1, 'one ingest, one pass id');
	assert.equal(usage.filter((x) => x.role === 'orchestrator').length, 1, 'ingested once');
	const pass = runs.filter((x) => x.type === 'pass').at(-1);
	assert.equal(pass.costUsd, 0.41049, 'the pass record reads the result line');
	assert.equal(pass.usage5hStart, 10);
	assert.equal(typeof pass.usage5hEnd, 'number');
	assert.equal(pass.outcome, undefined);
	const spend = JSON.parse(fs.readFileSync(path.join(f.state, 'pass-spend.json'), 'utf8'));
	assert.equal(spend.budgetUsd, 40, 'the watcher wrote the spend of this pass');
	assert.equal(spend.reached75, false);
	assert.ok(fs.existsSync(f.committed), 'a clean pass commits its frontier');
});

test('the pass budget scales with maxConcurrent', () => {
	const f = passFixture(RESULT);
	f.env.DF_MAX_CONCURRENT = '4';
	const r = f.tick();
	assert.equal(r.status, 0, logOf(f));
	assert.equal(argAfter(f, '--max-budget-usd'), '160');
	assert.match(logOf(f), /--budget 160|budget 160/);
});

test('the refresher and watcher are gone after the pass', () => {
	// a refresh every 0.702 s, and a pass long enough for several
	const f = passFixture(RESULT, { stream: STREAM, config: { usage: { pollMinutes: 0.0117 } } });
	fs.writeFileSync(path.join(f.home, 'pass-sleep'), '3');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	const refresher = Number(/usage: refresher pid (\d+)/.exec(log)?.[1]);
	const watcher = Number(/ledger: watch pid (\d+)/.exec(log)?.[1]);
	assert.ok(refresher > 0 && watcher > 0, log);
	const probes = fs.readFileSync(path.join(f.home, 'probes.log'), 'utf8').trim().split('\n').length;
	assert.ok(probes >= 2, `the refresher ran during the pass (${probes} probes)`);
	const deadline = Date.now() + 5000;
	while ((alive(refresher) || alive(watcher)) && Date.now() < deadline) spawnSync('sleep', ['0.1']);
	assert.equal(alive(refresher), false, 'the refresher is gone');
	assert.equal(alive(watcher), false, 'the watcher is gone');
	const ps = spawnSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' }).stdout;
	assert.doesNotMatch(ps, /^sleep 0\.702$/m, 'no sleep is left behind');
});

test('passes/ keeps 20', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	const dir = path.join(f.state, 'passes');
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < 25; i++) {
		const file = path.join(dir, `2020-01-01T00:00:${String(i).padStart(2, '0')}Z.jsonl`);
		fs.writeFileSync(file, '{}\n');
		const t = new Date(Date.UTC(2020, 0, 1, 0, 0, i));
		fs.utimesSync(file, t, t);
	}
	fs.writeFileSync(path.join(dir, 'improve-2020-01-01T00:00:00Z.jsonl'), '{}\n');
	const r = f.tick();
	assert.equal(r.status, 0, logOf(f));
	const left = fs.readdirSync(dir).filter((n) => !n.startsWith('improve-'));
	assert.equal(left.length, 20, left.join(' '));
	assert.ok(!left.includes('2020-01-01T00:00:00Z.jsonl'), 'the oldest went');
	assert.ok(
		left.some((n) => n.startsWith('20') && !n.startsWith('2020')),
		'the new stream stayed',
	);
	assert.ok(fs.existsSync(path.join(dir, 'improve-2020-01-01T00:00:00Z.jsonl')), "the scan's streams are pruned by the scan");
});

test('usage.enabled false starts the pass without a probe', () => {
	const f = passFixture(RESULT, { stream: STREAM, config: { usage: { enabled: false } } });
	f.env.DF_MAX_CONCURRENT = '3';
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '99');
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.existsSync(path.join(f.home, 'probes.log')), false, 'no get_usage probe');
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')));
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '3');
	assert.equal(argAfter(f, '--max-budget-usd'), '120', 'the budget still scales');
	assert.doesNotMatch(log, /usage: refresher pid/);
	assert.ok(
		readRunsOf(f).some((x) => x.type === 'usage'),
		'the ledger still runs',
	);
});

test('gate failure starts the pass with one slot', () => {
	const plugin = pluginWithoutDoctor();
	const file = path.join(plugin, 'scripts/usage.mjs');
	// the gate itself breaks: exit 2 with a message; read and refresh still work
	fs.writeFileSync(
		file,
		`if (process.argv[2] === 'gate') { console.error('usage.mjs: boom'); process.exit(2); }\n${fs.readFileSync(file, 'utf8')}`,
	);
	const f = passFixture(RESULT, { stream: STREAM });
	f.env.DF_MAX_CONCURRENT = '4';
	fs.writeFileSync(f.pending, JSON.stringify({ fingerprint: 'abc', at: new Date().toISOString() }));
	const r = spawnSync('bash', [path.join(plugin, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.match(log, /usage: gate failed \(.*boom.*\)/);
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')), 'the pass started');
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1');
	// and an answer that is not JSON is a failure too
	fs.writeFileSync(file, `if (process.argv[2] === 'gate') { console.log('not json'); process.exit(0); }\n${fs.readFileSync(file, 'utf8')}`);
	fs.rmSync(path.join(f.home, 'session-started'));
	spawnSync('bash', [path.join(plugin, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	assert.match(logOf(f), /usage: gate failed \(.*not JSON.*\)/);
	assert.ok(fs.existsSync(path.join(f.home, 'session-started')));
});

test('a rejected rate limit in the stream sets the throttle and the next pass is deferred', () => {
	const resetsAt = Math.floor(Date.now() / 1000) + 3600;
	const rejected = {
		type: 'rate_limit_event',
		rate_limit_info: {
			status: 'rejected',
			resetsAt,
			rateLimitType: 'five_hour',
			utilization: 1,
			unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } },
		},
	};
	const result = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'usage limit reached', total_cost_usd: 0.01 };
	const f = passFixture(RESULT, { stream: `${JSON.stringify(rejected)}\n${JSON.stringify(result)}\n` });
	const r1 = f.tick();
	assert.equal(r1.status, 0, logOf(f));
	const snap = JSON.parse(fs.readFileSync(path.join(f.state, 'usage.json'), 'utf8'));
	assert.equal(snap.throttle?.status, 'rejected', JSON.stringify(snap));
	assert.equal(snap.throttle.resetsAt, new Date(resetsAt * 1000).toISOString());
	assert.equal(fs.existsSync(f.committed), false, 'an error pass does not remember its frontier');
	fs.rmSync(path.join(f.home, 'session-started'));
	const r2 = f.tick();
	assert.equal(r2.status, 0, logOf(f));
	assert.match(logOf(f), /usage: deferred \(deferred until .*usage limit reached/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false, 'the next pass started no session');
});

test('an allowed_warning in the stream never sets the throttle', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	f.tick();
	const snap = JSON.parse(fs.readFileSync(path.join(f.state, 'usage.json'), 'utf8'));
	assert.equal(snap.throttle, null);
});

test('improve.sh asks the improve gate, runs on the unscaled budget and keeps its own stream', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	f.env.DF_LOG = path.join(f.home, 'improve.log');
	f.env.DF_MAX_CONCURRENT = '4';
	const run = () => spawnSync('bash', [path.join(ROOT, 'scripts/improve.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	let r = run();
	assert.equal(r.status, 0, `${r.stderr}\n${logOf(f)}`);
	assert.equal(argAfter(f, '--max-budget-usd'), '40');
	assert.equal(argAfter(f, '--output-format'), 'stream-json');
	assert.equal(fs.readFileSync(path.join(f.home, 'slots'), 'utf8').trim(), '1', 'the scan takes one slot at most');
	const passes = fs.readdirSync(path.join(f.state, 'passes'));
	assert.ok(passes.length === 1 && passes[0].startsWith('improve-'), passes.join(' '));
	assert.match(logOf(f), /tick: done/, 'the result reaches the log');
	assert.ok(readRunsOf(f).some((x) => x.type === 'usage' && x.pass?.startsWith('improve-')));
	// at 75% a task still fits (8% of 10% left), but the scan needs twice a task's headroom; the fresh snapshot goes, so the probe runs
	fs.writeFileSync(path.join(f.home, 'usage-5h'), '75');
	fs.rmSync(path.join(f.state, 'usage.json'));
	fs.rmSync(path.join(f.home, 'session-started'));
	r = run();
	assert.equal(r.status, 0);
	assert.match(logOf(f), /usage: deferred \(/);
	assert.equal(fs.existsSync(path.join(f.home, 'session-started')), false);
});

test('a pass with no result line leaves no stale last-pass.json, discards the frontier, records nulls and says so in the log', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	assert.equal(f.tick().status, 0, logOf(f));
	assert.ok(fs.existsSync(path.join(f.state, 'last-pass.json')), 'the first pass left its result');
	fs.rmSync(f.committed, { force: true });
	// the next session dies before its result line: only the start of its stream is there
	const cut = STREAM.split('\n').slice(0, 4).join('\n') + '\n';
	fs.writeFileSync(path.join(f.home, 'claude-result.json'), cut);
	const r = f.tick();
	const log = logOf(f);
	assert.equal(r.status, 0, `${r.stderr}\n${log}`);
	assert.equal(fs.existsSync(path.join(f.state, 'last-pass.json')), false, 'no stale last-pass.json');
	assert.equal(fs.existsSync(f.pending), false, 'the pending frontier is discarded');
	assert.equal(fs.existsSync(f.committed), false, 'and not remembered');
	const pass = readRunsOf(f)
		.filter((x) => x.type === 'pass')
		.at(-1);
	assert.deepEqual([pass.costUsd, pass.turns, pass.subtype, pass.durationMs], [null, null, null, null]);
	assert.match(log, /no result in the stream \(.*\/passes\/[^)]+\.jsonl\)/);
});

test('the ledger watcher is told the pass it belongs to', () => {
	const f = passFixture(RESULT, { stream: STREAM });
	assert.equal(f.tick().status, 0, logOf(f));
	assert.match(logOf(f), /ledger: watch pid \d+ \(budget 40, owner \d+\)/);
});
