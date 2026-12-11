import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serialVerdict } from '../bin/qa.mjs';
import { load, merge } from '../scripts/config.mjs';
import { secretsReport } from '../scripts/mcp-scope.mjs';
import { ledgerFile, minutesReport, plan, readToken, runOnce } from '../scripts/wokwi-run.mjs';
import { writeStub } from './stub.mjs';

const SCRIPT = new URL('../scripts/wokwi-run.mjs', import.meta.url).pathname;
const TOKEN = 'wok_' + 'k'.repeat(40);

// A worktree with a wokwi stack up (what e2e-env.sh records), a state folder of its own, and a fake docker that writes the arguments
// it got and whether the token reached its environment, then exits with FAKE_EXIT.
function setup({ token = TOKEN, wokwi = {} } = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-wokwi-'));
	const worktree = path.join(base, 'wt');
	const state = path.join(base, 'state');
	fs.mkdirSync(path.join(worktree, '.dev-factory'), { recursive: true });
	fs.mkdirSync(state, { recursive: true });
	fs.writeFileSync(path.join(worktree, '.dev-factory/compose.fw.yml'), 'services: {}\n');
	fs.writeFileSync(path.join(worktree, '.dev-factory/env.json'), JSON.stringify({ project: 'df-fw-20', key: 'FW-20', type: 'wokwi' }));
	fs.writeFileSync(path.join(worktree, '.dev-factory/run.json'), JSON.stringify({ key: 'FW-20', runId: '1765400000', role: 'builder' }));
	if (token) fs.writeFileSync(path.join(state, '.env.local'), `WOKWI_CLI_TOKEN="${token}"\n`);
	const docker = path.join(base, 'docker');
	writeStub(
		docker,
		`#!/bin/bash
printf '%s\\n' "$@" > "${base}/args"
[ "$WOKWI_CLI_TOKEN" = "${TOKEN}" ] && echo yes > "${base}/token"
exit "\${FAKE_EXIT:-0}"
`,
	);
	const cfg = merge(load(), { environment: { type: 'wokwi', idf: { version: 'v5.4.1' }, wokwi } });
	const env = { ...process.env, DF_STATE_DIR: state, HOME: base };
	return { base, worktree, state, docker, cfg, env, args: () => fs.readFileSync(path.join(base, 'args'), 'utf8').trim().split('\n') };
}

test('a run passes the token to the one docker exec in fw, by name, runs wokwi-cli from the project folder and logs its minutes', async () => {
	const f = setup({ wokwi: { projectDir: 'firmware/cyd' } });
	const told = [];
	const code = await runOnce({
		worktree: f.worktree,
		command: ['wokwi-cli', '--timeout', '30000', '--serial-log-file', '/project/.dev-factory/fw/boot.log'],
		cfg: f.cfg,
		env: { ...f.env, FAKE_EXIT: '0' },
		docker: f.docker,
		log: (s) => told.push(s),
	});
	assert.equal(code, 0);
	const args = f.args();
	assert.deepEqual(args.slice(0, 9), [
		'compose',
		'-f',
		path.join(f.worktree, '.dev-factory/compose.fw.yml'),
		'-p',
		'df-fw-20',
		'exec',
		'-T',
		'-e',
		'WOKWI_CLI_TOKEN',
	]);
	assert.deepEqual(args.slice(9, 12), ['-w', '/project/firmware/cyd', 'fw']);
	assert.equal(args[12], 'wokwi-cli');
	assert.ok(!args.join(' ').includes(TOKEN), 'the value is never an argument');
	assert.equal(fs.readFileSync(path.join(f.base, 'token'), 'utf8').trim(), 'yes', 'it is in the environment of that process');
	assert.ok(!told.join('').includes(TOKEN));
	const lines = fs
		.readFileSync(ledgerFile(f.env), 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));
	assert.equal(lines.length, 1);
	assert.deepEqual(
		{ ...lines[0], seconds: typeof lines[0].seconds, at: typeof lines[0].at },
		{ key: 'FW-20', run: '1765400000', role: 'builder', project: 'df-fw-20', tool: 'wokwi-cli', seconds: 'number', exit: 0, at: 'string' },
	);
	assert.equal(path.dirname(ledgerFile(f.env)), f.state, 'the ledger is in the machine folder');
});

test('exit 42 (wokwi-cli out of time) is passed on, logged, and judged a timeout by the serial evidence, never a pass', async () => {
	const f = setup();
	const told = [];
	const code = await runOnce({
		worktree: f.worktree,
		command: ['wokwi-cli', '--expect-text', 'app ready'],
		cfg: f.cfg,
		env: { ...f.env, FAKE_EXIT: '42' },
		docker: f.docker,
		log: (s) => told.push(s),
	});
	assert.equal(code, 42);
	assert.match(told.join(''), /exit 42 \(42: wokwi-cli ran out of time; record it with --exit-code 42, a timeout, not a pass\)/);
	assert.equal(JSON.parse(fs.readFileSync(ledgerFile(f.env), 'utf8').trim()).exit, 42, 'the minutes were spent all the same');
	// the capture with every expected line in it is still a timeout on 42
	const v = serialVerdict('I (312) app: app ready\n', { expect: ['app ready'], exitCode: 42 });
	assert.equal(v.verdict, 'timeout');
	assert.match(v.reasons.join(' '), /exit 42, wokwi-cli/);

	// and through the command line: the exit status is the command's
	const r = spawnSync(process.execPath, [SCRIPT, 'run', '--worktree', f.worktree, '--', 'wokwi-cli'], {
		encoding: 'utf8',
		env: { ...f.env, FAKE_EXIT: '42', PATH: `${f.base}:${process.env.PATH}`, DF_CONFIG: writeConfig(f) },
	});
	assert.equal(r.status, 42, r.stderr);
	assert.equal(fs.readFileSync(ledgerFile(f.env), 'utf8').trim().split('\n').length, 2);
});

function writeConfig(f) {
	const file = path.join(f.base, 'config.json');
	fs.writeFileSync(file, JSON.stringify({ environment: { type: 'wokwi', idf: { version: 'v5.4.1' } } }));
	return file;
}

test('only wokwi-cli and pytest run, the timeout exit code is not changed, and nothing runs without a wokwi stack or a token', async () => {
	const f = setup();
	for (const command of [['env'], ['bash', '-c', 'echo $WOKWI_CLI_TOKEN'], ['python3', '-c', 'print(1)'], []])
		assert.throws(() => plan({ worktree: f.worktree, command, cfg: f.cfg }), /wokwi-cli|pytest|command after --/, command.join(' '));
	assert.throws(
		() => plan({ worktree: f.worktree, command: ['wokwi-cli', '--timeout-exit-code', '0'], cfg: f.cfg }),
		/--timeout-exit-code is not changed/,
	);
	assert.throws(() => plan({ worktree: f.worktree, command: ['wokwi-cli', '--timeout-exit-code=0'], cfg: f.cfg }), /timeout-exit-code/);
	// pytest-embedded runs from the repository root, through the idf entrypoint
	const p = plan({
		worktree: f.worktree,
		command: ['python3', '-m', 'pytest', 'test/pytest_boot.py', '--embedded-services', 'idf,wokwi'],
		cfg: f.cfg,
	});
	assert.equal(p.tool, 'pytest');
	assert.deepEqual(p.argv.slice(9, 13), ['-w', '/project', 'fw', '/opt/esp/entrypoint.sh']);
	assert.throws(() => plan({ worktree: f.worktree, command: ['wokwi-cli'], cfg: merge(f.cfg, { environment: { type: 'qemu' } }) }), /not wokwi/);
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/env.json'), JSON.stringify({ project: '../../etc' }));
	assert.throws(() => plan({ worktree: f.worktree, command: ['wokwi-cli'], cfg: f.cfg }), /no wokwi environment is up/);

	const g = setup({ token: null });
	assert.equal(readToken(g.env), null);
	await assert.rejects(
		runOnce({ worktree: g.worktree, command: ['wokwi-cli'], cfg: g.cfg, env: g.env, docker: g.docker }),
		/WOKWI_CLI_TOKEN is not set/,
	);
	assert.ok(!fs.existsSync(path.join(g.base, 'args')), 'docker is never started');
	const t = spawnSync(process.execPath, [SCRIPT, 'token'], { encoding: 'utf8', env: g.env });
	assert.equal(t.status, 1);
	assert.equal(spawnSync(process.execPath, [SCRIPT, 'token'], { encoding: 'utf8', env: f.env }).status, 0);
	assert.ok(!spawnSync(process.execPath, [SCRIPT, 'token'], { encoding: 'utf8', env: f.env }).stdout.includes(TOKEN));
});

test('the minutes report sums the last 30 days against the budget and warns from 80%', () => {
	const f = setup();
	const now = new Date('2026-12-10T12:00:00Z');
	const day = 86400_000;
	const entries = [
		{ seconds: 1800, at: new Date(now - 2 * day).toISOString() },
		{ seconds: 600, at: new Date(now - 29 * day).toISOString() },
		{ seconds: 6000, at: new Date(now - 31 * day).toISOString() },
		{ seconds: 'x', at: new Date(now - day).toISOString() },
	];
	fs.writeFileSync(ledgerFile(f.env), entries.map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n');
	const r = minutesReport({ env: f.env, now, budget: 50 });
	assert.equal(r.minutes, 40);
	assert.equal(r.runs, 2);
	assert.equal(r.level, 'warn');
	assert.match(r.text, /40 of 50 minutes in the last 30 days \(2 runs/);
	assert.equal(minutesReport({ env: f.env, now, budget: 500 }).level, 'ok');
	assert.equal(minutesReport({ env: f.env, now, budget: 30 }).level, 'over');
	assert.equal(minutesReport({ env: f.env, now, budget: 0 }).level, 'ok', '0 is no budget');
	assert.equal(minutesReport({ env: { ...f.env, DF_STATE_DIR: path.join(f.base, 'empty') }, now }).minutes, 0);
});

test('WOKWI_CLI_TOKEN is a catalog secret, listed once a wokwi environment is in effect', () => {
	const config = (type) => merge(load(), { environment: { type } });
	const names = (type) => secretsReport({ want: [], config: config(type), env: {} }).map((r) => r.name);
	assert.ok(names('wokwi').includes('WOKWI_CLI_TOKEN'));
	assert.ok(!names('idf').includes('WOKWI_CLI_TOKEN'));
	const row = secretsReport({ want: [], config: config('wokwi'), env: { WOKWI_CLI_TOKEN: TOKEN } }).find((r) => r.name === 'WOKWI_CLI_TOKEN');
	assert.deepEqual({ ...row }, { name: 'WOKWI_CLI_TOKEN', state: 'set', neededBy: ['environment.type wokwi'], optional: false });
	const cat = JSON.parse(fs.readFileSync(new URL('../mcp/catalog.json', import.meta.url), 'utf8'));
	assert.match(cat.secrets.WOKWI_CLI_TOKEN.purpose, /Wokwi/);
});
