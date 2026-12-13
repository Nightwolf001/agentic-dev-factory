import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RESULT, ROOT, logOf, passFixture, pluginWithoutDoctor } from './scheduler-fixtures.mjs';

test('a pass that ended with "tick: aborted" discards the frontier it was about to remember; a normal pass commits it', () => {
	const aborted = passFixture({
		result: 'could not reach the task source\ntick: aborted task source unreachable',
		is_error: false,
		subtype: 'success',
	});
	const r1 = aborted.tick();
	assert.equal(
		fs.existsSync(aborted.committed),
		false,
		`the next pass must read the same queue\n${r1.stderr}${fs.readFileSync(aborted.env.DF_LOG, 'utf8')}`,
	);
	assert.equal(fs.existsSync(aborted.pending), false, 'and nothing is left pending');

	const normal = passFixture({ result: 'tick: claimed=1 resumed=0 shipped=1 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' });
	normal.tick();
	assert.equal(fs.existsSync(normal.committed), true, fs.readFileSync(normal.env.DF_LOG, 'utf8'));
	// pass records now carry the wall-clock time and the subtype
	const runs = fs
		.readFileSync(path.join(normal.state, 'runs', 'runs.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));
	assert.equal(runs.at(-1).subtype, 'success');
	assert.equal(typeof runs.at(-1).wallMs, 'number');
});

// ---- the disk check at pass start ----

test('a pass on a disk below cleanup.minFreeGb starts with no new slots and tells the session; enough space changes nothing', () => {
	// the real free space of the test machine, against a threshold no disk meets and one every disk meets
	const pass = (minFreeGb) => {
		const f = passFixture(
			{ result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' },
			{ config: { cleanup: { minFreeGb } } },
		);
		f.tick();
		const read = (name) => fs.readFileSync(path.join(f.home, name), 'utf8').trim();
		return { slots: read('slots'), low: read('disk-low'), log: fs.readFileSync(f.env.DF_LOG, 'utf8') };
	};
	const low = pass(1e9);
	assert.equal(low.low, '1', low.log);
	assert.equal(low.slots, '0');
	assert.match(low.log, /disk: [\d.]+ GB free, below cleanup\.minFreeGb 1000000000: no new task this pass/);
	assert.match(low.log, /"cleaned"/, 'the merged clean-up ran');
	const fine = pass(0);
	assert.equal(fine.low, 'unset', fine.log);
	assert.notEqual(fine.slots, '0');
	assert.match(fine.log, /"cleaned"/, 'the merged clean-up runs on every pass, not only on a low disk');
});

// Runs a pass script on a passFixture and returns the arguments the stub claude was started with (the last call) and the pass log.
function runPass(f, script = 'tick') {
	const listing = path.join(f.home, 'listing.txt');
	fs.writeFileSync(listing, '');
	f.env.DF_MCP_LISTING = listing;
	if (script === 'tick') f.tick();
	else spawnSync('bash', [path.join(ROOT, 'scripts', `${script}.sh`)], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	const argsFile = path.join(f.home, 'claude-args');
	return {
		args: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n') : [],
		log: fs.readFileSync(f.env.DF_LOG, 'utf8'),
	};
}

for (const script of ['tick', 'improve']) {
	test(`${script}.sh starts claude from the generated .devfactory/mcp.json, strictly when nothing else is wanted`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		const { args, log } = runPass(f, script);
		const file = path.join(f.repo, '.devfactory', 'mcp.json');
		const at = args.indexOf('--mcp-config');
		assert.ok(at > 0, `no --mcp-config in: ${args.join(' ')}\n${log}`);
		assert.equal(args[at + 1], file);
		assert.ok(args.includes('--strict-mcp-config'), args.join(' '));
		assert.ok(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers).includes('playwright'));
	});

	test(`${script}.sh is not strict, and logs why, while a legacy .mcp.json holds other servers`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		const { args, log } = runPass(f, script);
		assert.ok(args.includes('--mcp-config'), args.join(' '));
		assert.ok(!args.includes('--strict-mcp-config'), args.join(' '));
		assert.match(log, /note: mine comes from \.mcp\.json/);
	});

	test(`${script}.sh keeps its log clean when mktemp fails, and still falls back`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		fs.writeFileSync(path.join(f.repo, '.devfactory'), 'in the way');
		f.env.TMPDIR = path.join(f.home, 'no-such-folder');
		const { args, log } = runPass(f, script);
		assert.ok(args.includes('--mcp-config'), args.join(' '));
		assert.match(log, /could not write the MCP config; using \.mcp\.json when present/);
		assert.doesNotMatch(log, /mktemp/);
	});

	test(`${script}.sh falls back to the legacy .mcp.json and says why when the config cannot be written`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(path.join(f.repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
		// a file where the folder should be
		fs.writeFileSync(path.join(f.repo, '.devfactory'), 'in the way');
		const { args, log } = runPass(f, script);
		assert.deepEqual(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2), [
			'--mcp-config',
			path.join(f.repo, '.mcp.json'),
		]);
		assert.ok(!args.includes('--strict-mcp-config'));
		assert.match(log, /could not write the MCP config/);
		assert.match(log, new RegExp(script === 'tick' ? 'pass end rc=0' : 'improve end rc=0'));
	});
}

test('the pass scripts take their MCP arguments from write-config and never hard-code --strict-mcp-config', () => {
	for (const f of ['tick.sh', 'improve.sh', 'runtime.sh']) {
		const text = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
		assert.doesNotMatch(text, /--strict-mcp-config/, f);
	}
	for (const f of ['tick.sh', 'improve.sh']) assert.match(fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'), /df_mcp_args/, f);
	assert.match(fs.readFileSync(path.join(ROOT, 'scripts/runtime.sh'), 'utf8'), /mcp\.mjs" write-config/);
});

test('a failed preflight is recorded once, shown by status, and cleared by a pass that gets through', () => {
	const f = passFixture({ result: 'tick: claimed=0', is_error: false });
	// make the doctor fail: no git identity
	spawnSync('git', ['config', '--unset', 'user.name'], { cwd: f.repo });
	spawnSync('git', ['config', '--unset', 'user.email'], { cwd: f.repo });
	f.env.GIT_CONFIG_GLOBAL = '/dev/null';
	f.env.GIT_CONFIG_SYSTEM = '/dev/null';
	const r = f.tick();
	assert.equal(r.status, 1);
	const rec = JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8'));
	assert.match(rec.reason, /^doctor: .*git user\.name/);
	assert.match(f.run('status').stdout, /last preflight failure: doctor: /);
	spawnSync('git', ['config', 'user.name', 'Dev One'], { cwd: f.repo });
	spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.repo });
	f.tick();
	assert.equal(fs.existsSync(path.join(f.state, 'preflight-alert.json')), false, 'cleared');
});

for (const script of ['tick', 'improve']) {
	const role = script === 'tick' ? 'orchestrator' : 'improve-scan';
	test(`${script}.sh starts claude with the ${role} model and effort`, () => {
		const f = passFixture(RESULT);
		f.env.DF_LOG = path.join(f.home, `${script}.log`);
		fs.writeFileSync(
			path.join(f.repo, 'dev-factory.config.json'),
			JSON.stringify({
				tasks: { source: 'local' },
				sources: { local: { dir: '.factory/tasks' } },
				models: { orchestrator: 'opus[1m]', efforts: { orchestrator: 'max', improver: 'medium' } },
			}),
		);
		const { args, log } = runPass(f, script);
		const at = (flag) => args[args.indexOf(flag) + 1];
		assert.equal(at('--model'), script === 'tick' ? 'opus[1m]' : 'sonnet', log);
		assert.equal(at('--effort'), script === 'tick' ? 'max' : 'medium', log);
	});

	// Claude Code sets an auto-compact window per session (--autocompact) or per agent definition (a fixed autoCompactWindow), never
	// per Agent-tool call, so models.builderContextWindow reaches the builder through the pass session it runs in.
	if (script === 'tick')
		test('tick.sh starts claude with --autocompact from models.builderContextWindow, and with none when it is null', () => {
			const write = (models) =>
				fs.writeFileSync(
					path.join(f.repo, 'dev-factory.config.json'),
					JSON.stringify({ tasks: { source: 'local' }, sources: { local: { dir: '.factory/tasks' } }, models }),
				);
			const f = passFixture(RESULT);
			f.env.DF_LOG = path.join(f.home, 'tick.log');
			write({});
			let { args, log } = runPass(f, 'tick');
			assert.equal(args[args.indexOf('--autocompact') + 1], '400000', log);
			write({ builderContextWindow: 250000 });
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args[args.indexOf('--autocompact') + 1], '250000', log);
			write({ builderContextWindow: null });
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args.includes('--autocompact'), false, 'null leaves the window to Claude Code');
			// an older claude without the flag: the pass still starts, without it, and the log says why
			write({});
			fs.writeFileSync(path.join(f.home, 'claude-help'), '  --model <model>\n');
			({ args, log } = runPass(f, 'tick'));
			assert.equal(args.includes('-p'), true, log);
			assert.equal(args.includes('--autocompact'), false);
			assert.match(log, /this claude has no --autocompact: models\.builderContextWindow 400000 is not applied/);
			// the variable overrides the flag: the pass says so
			fs.rmSync(path.join(f.home, 'claude-help'));
			f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '200000';
			({ args, log } = runPass(f, 'tick'));
			assert.match(log, /CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000 is set and overrides models\.builderContextWindow/);
		});

	test(`${script}.sh refuses to start claude on an invalid model or effort and logs why`, () => {
		const plugin = pluginWithoutDoctor();
		const f = passFixture(RESULT);
		const log = path.join(f.home, `${script}.log`);
		const env = { ...f.env, DF_LOG: log, ...(script === 'tick' ? { DF_MODEL: 'fabel' } : {}) };
		if (script === 'improve')
			fs.writeFileSync(
				path.join(f.repo, 'dev-factory.config.json'),
				JSON.stringify({
					tasks: { source: 'local' },
					sources: { local: { dir: '.factory/tasks' } },
					models: { efforts: { improver: 'ultra' } },
				}),
			);
		const r = spawnSync('bash', [path.join(plugin, 'scripts', `${script}.sh`)], { encoding: 'utf8', env, cwd: f.repo, timeout: 90000 });
		assert.notEqual(r.status, 0);
		assert.equal(fs.existsSync(path.join(f.home, 'claude-args')), false, 'claude was never started');
		const text = fs.readFileSync(log, 'utf8');
		const why =
			script === 'tick' ? /orchestrator: DF_MODEL=fabel \(models\.orchestrator\)/ : /improve-scan: models\.efforts\.improver is "ultra"/;
		assert.match(text, why);
		if (script === 'tick') assert.match(JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8')).reason, why);
	});
}

test('a bad model stops the pass at the doctor, and the alert names the key', () => {
	const f = passFixture(RESULT);
	f.env.DF_MODEL = 'fabel';
	const r = f.tick();
	assert.equal(r.status, 1);
	const args = path.join(f.home, 'claude-args');
	assert.equal(fs.existsSync(args) && fs.readFileSync(args, 'utf8').split('\n').includes('-p'), false, 'no session was started');
	assert.match(
		JSON.parse(fs.readFileSync(path.join(f.state, 'preflight-alert.json'), 'utf8')).reason,
		/^doctor: config\.json invalid: DF_MODEL=fabel/,
	);
});

// config.mjs in a plugin copy answers `agent` from DF_TEST_AGENT: "noise" prints a warning on stderr before valid JSON,
// "empty" prints a pair with no values and exits 0.
function pluginWithAgentStandIn() {
	const copy = pluginWithoutDoctor();
	const file = path.join(copy, 'scripts/config.mjs');
	const standIn = `if (process.argv[2] === 'agent' && process.env.DF_TEST_AGENT) {
	if (process.env.DF_TEST_AGENT === 'noise') console.error('(node) warning: something unrelated');
	console.log(process.env.DF_TEST_AGENT === 'noise' ? JSON.stringify({ model: 'opus', effort: 'low' }) : '{}');
	process.exit(0);
}
`;
	// first in the file, so it answers before the real command line runs (import declarations are hoisted above it)
	fs.writeFileSync(file, standIn + fs.readFileSync(file, 'utf8'));
	return copy;
}

for (const script of ['tick', 'improve']) {
	test(`${script}.sh reads the model and effort from stdout only, and refuses an empty one`, () => {
		const plugin = pluginWithAgentStandIn();
		const run = (mode) => {
			const f = passFixture(RESULT);
			const log = path.join(f.home, `${script}.log`);
			const listing = path.join(f.home, 'listing.txt');
			fs.writeFileSync(listing, '');
			const env = { ...f.env, DF_LOG: log, DF_TEST_AGENT: mode, DF_MCP_LISTING: listing };
			const r = spawnSync('bash', [path.join(plugin, 'scripts', `${script}.sh`)], { encoding: 'utf8', env, cwd: f.repo, timeout: 90000 });
			const argsFile = path.join(f.home, 'claude-args');
			return {
				r,
				log: fs.readFileSync(log, 'utf8'),
				args: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n') : [],
			};
		};
		const noisy = run('noise');
		const at = (flag) => noisy.args[noisy.args.indexOf(flag) + 1];
		assert.equal(at('--model'), 'opus', noisy.log);
		assert.equal(at('--effort'), 'low', noisy.log);
		assert.match(noisy.log, /warning: something unrelated/, 'stderr goes to the log');
		const empty = run('empty');
		assert.notEqual(empty.r.status, 0);
		assert.deepEqual(empty.args, [], 'claude was never started');
		assert.match(empty.log, /refused to start: no model or effort/);
	});
}

test('a pass starts Claude with no QA account value in its environment, though the state file holds them', () => {
	const f = passFixture(
		{ result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' },
		{
			config: {
				qa: { accounts: [{ name: 'local-admin', env: 'local', userVar: 'QA_LOCAL_ADMIN_USER', passwordVar: 'QA_LOCAL_ADMIN_PASSWORD' }] },
			},
		},
	);
	// obviously fake values, in the file the pass loads
	fs.writeFileSync(
		path.join(f.state, '.env.local'),
		'QA_LOCAL_ADMIN_USER=fake-qa-user\nQA_LOCAL_ADMIN_PASSWORD=fake-qa-pw-77\nDF_REMOTE_STAGING_REVIEWER_PASSWORD=fake-remote-pw-88\nOTHER_SETTING=kept\n',
	);
	const r = f.tick();
	assert.ok(fs.existsSync(path.join(f.home, 'session-env')), `the pass started\n${r.stderr}${fs.readFileSync(f.env.DF_LOG, 'utf8')}`);
	const seen = fs.readFileSync(path.join(f.home, 'session-env'), 'utf8');
	assert.doesNotMatch(seen, /fake-qa-user|fake-qa-pw-77|fake-remote-pw-88/);
	assert.match(seen, /^OTHER_SETTING=kept$/m, 'the rest of the file still reaches the pass');
});

test('a pass whose session ran with fast mode on says so in the log', () => {
	const on = passFixture({ ...RESULT, fast_mode_state: 'on' });
	on.tick();
	assert.match(logOf(on), /fast mode was on in session 1/, 'the person has to be able to see it drew from credits');

	const off = passFixture({ ...RESULT, fast_mode_state: 'off' });
	off.tick();
	assert.doesNotMatch(logOf(off), /fast mode/, 'the usual case stays quiet');
});

// ---- a pass is a loop of sessions ----
// One session per pass meant one context that grew across every ticket it handled: it started near 94k tokens and reached 230k to
// 366k, and every turn re-read all of it. A pass is now a sequence of sessions, each starting at the same base.

const streamsOf = (f) => fs.readdirSync(path.join(f.state, 'passes')).sort();
const recordsOf = (f) => {
	const file = path.join(f.env.DF_STATE_DIR ?? f.state, 'runs', 'runs.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
};

test('a pass whose session reports no work left runs once and records what it always did', () => {
	const f = passFixture({ ...RESULT, total_cost_usd: 1.5, num_turns: 12 });
	const r = f.tick();
	assert.equal(r.status, 0, `${r.stderr}${logOf(f)}`);
	assert.equal(f.sessions(), 1);
	assert.equal(streamsOf(f).length, 1, 'one session, one stream');
	assert.equal(fs.existsSync(f.committed), true, 'and the frontier it looked at is remembered');
	const passes = recordsOf(f).filter((x) => x.type === 'pass');
	assert.equal(passes.length, 1, 'one pass record, whatever the number of sessions');
	assert.equal(passes[0].costUsd, 1.5);
	assert.equal(passes[0].turns, 12);
});

test('a session that says work is left starts another, each with its own stream, and the pass is still one record', () => {
	const f = passFixture(
		{
			result: 'tick: claimed=1 resumed=0 shipped=1 blocked=0 merged=0 skipped=0 left=2',
			is_error: false,
			subtype: 'success',
			total_cost_usd: 2,
			num_turns: 10,
		},
		{
			results: [
				{
					result: 'tick: claimed=1 resumed=0 shipped=1 blocked=0 merged=0 skipped=0 left=0',
					is_error: false,
					subtype: 'success',
					total_cost_usd: 3,
					num_turns: 20,
				},
			],
		},
	);
	const r = f.tick();
	assert.equal(r.status, 0, `${r.stderr}${logOf(f)}`);
	assert.equal(f.sessions(), 2, logOf(f));
	assert.deepEqual(streamsOf(f).length, 2, 'the second session does not overwrite the first session’s stream');
	const passes = recordsOf(f).filter((x) => x.type === 'pass');
	assert.equal(passes.length, 1);
	assert.equal(passes[0].costUsd, 5, 'the pass cost what its sessions cost together');
	assert.equal(passes[0].turns, 30);
	assert.equal(fs.existsSync(f.committed), true);
});

test('a session that ends without a result line stops the loop and the next pass reads the same queue', () => {
	const f = passFixture({ result: 'tick: claimed=0 left=3', is_error: false, subtype: 'success' }, { stream: '{"type":"system"}\n' });
	f.tick();
	assert.equal(f.sessions(), 1, 'no second session is paid for after a session that said nothing');
	assert.equal(fs.existsSync(f.committed), false, 'and the frontier is discarded');
	assert.match(logOf(f), /no result in the stream/);
});

test('a session that ended in an error or aborted stops the loop, however much work it says is left', () => {
	for (const bad of [
		{ result: 'tick: claimed=0 left=4', is_error: true, subtype: 'error_during_execution' },
		{ result: 'could not reach the task source\ntick: aborted task source unreachable\nleft=4', is_error: false, subtype: 'success' },
	]) {
		const f = passFixture(bad);
		f.tick();
		assert.equal(f.sessions(), 1, JSON.stringify(bad));
		assert.equal(fs.existsSync(f.committed), false, JSON.stringify(bad));
	}
});

test('each session is given the budget the pass has left, and a spent budget ends it', () => {
	const f = passFixture(
		{ result: 'tick: claimed=1 left=2', is_error: false, subtype: 'success', total_cost_usd: 30 },
		{
			config: { caps: { maxBudgetUsd: 40, maxConcurrent: 1 } },
			results: [{ result: 'tick: claimed=1 left=2', is_error: false, subtype: 'success', total_cost_usd: 9.5 }],
		},
	);
	f.tick();
	assert.equal(f.argOf(1, '--max-budget-usd'), '40', 'the first session may spend the whole pass budget');
	assert.equal(f.argOf(2, '--max-budget-usd'), '10', 'the second gets what is left of it');
	assert.equal(f.sessions(), 2, 'and a third is not started: under a dollar is not enough to finish a ticket');
	assert.match(logOf(f), /budget/);
});

test('the usage gate is asked again between sessions, and a gate that defers ends the pass without a second session', () => {
	const f = passFixture({ result: 'tick: claimed=1 left=2', is_error: false, subtype: 'success', total_cost_usd: 1 });
	// the first session pushes the account past the factory's share, as a long build would. Dropping the snapshot makes the gate
	// between the sessions read the account again instead of reusing one taken seconds earlier (usage.pollMinutes).
	fs.writeFileSync(path.join(f.home, 'before-session-1'), 'echo 99 > "$HOME/usage-5h"\nrm -f "$DF_STATE_DIR/usage.json"\n');
	f.tick();
	assert.equal(f.sessions(), 1, logOf(f));
	assert.match(logOf(f), /usage: deferred/, 'the pass says why it stopped');
	assert.equal(fs.existsSync(f.committed), true, 'the session itself ended cleanly, so what it looked at is remembered');
});

test('a pass stops at its session ceiling rather than loop on a session that always says there is work', () => {
	const f = passFixture({ result: 'tick: claimed=1 left=9', is_error: false, subtype: 'success', total_cost_usd: 0.01 });
	f.tick();
	assert.equal(f.sessions(), 10, logOf(f));
	assert.match(logOf(f), /session ceiling/);
});

test('the pass tells each session how many new tasks it may claim', () => {
	const f = passFixture(RESULT, { config: { scheduler: { ticketsPerSession: 3 } } });
	f.tick();
	assert.equal(fs.readFileSync(path.join(f.home, 'session-env'), 'utf8').match(/^DF_TICK_TICKETS=(.*)$/m)[1], '3');
});

test('a session is given one ticket by default, so its context ends with the ticket', () => {
	const f = passFixture(RESULT);
	f.tick();
	assert.equal(fs.readFileSync(path.join(f.home, 'session-env'), 'utf8').match(/^DF_TICK_TICKETS=(.*)$/m)[1], '1');
});

test('a pass that starts no session records its own nothing, never the previous pass’s result', () => {
	// the budget floor stops the loop before the first session: with no budget there is nothing a session could finish
	const f = passFixture(RESULT, { config: { caps: { maxBudgetUsd: 0.5, maxConcurrent: 1 } } });
	// a result file left by an earlier pass, as one always is
	fs.mkdirSync(f.state, { recursive: true });
	fs.writeFileSync(
		path.join(f.state, 'last-pass.json'),
		JSON.stringify({ type: 'result', result: 'tick: claimed=9', total_cost_usd: 99, num_turns: 999 }),
	);
	f.tick();
	assert.equal(fs.existsSync(path.join(f.home, 'session-count')), false, 'no session was started');
	const passes = recordsOf(f).filter((x) => x.type === 'pass');
	assert.equal(passes.length, 1);
	assert.notEqual(passes[0].costUsd, 99, 'a pass that spent nothing must not record what the last one spent');
	assert.equal(passes[0].costUsd, null);
	assert.equal(passes[0].turns, null);
	assert.equal(passes[0].sessions, undefined, 'and it ran no session');
});

test('the session count is what ran, not what was tried', () => {
	const f = passFixture(
		{ result: 'tick: claimed=1 left=2', is_error: false, subtype: 'success', total_cost_usd: 39.6 },
		{ config: { caps: { maxBudgetUsd: 40, maxConcurrent: 1 } } },
	);
	f.tick();
	assert.equal(f.sessions(), 1);
	const passes = recordsOf(f).filter((x) => x.type === 'pass');
	assert.equal(passes[0].sessions, 1, 'the session the floor refused to start is not one of them');
	assert.match(logOf(f), /sessions=1/);
});
