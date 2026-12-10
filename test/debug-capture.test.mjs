// A capture from the board for the debugger: the debugger asks (qa.mjs debug request-capture), the scheduler has the flasher walk the
// requested cases in capture mode, and the debugger resumes its round with the logs. The debugger itself never touches a board.
import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QaError, qaRetries, start } from '../bin/qa.mjs';
import { DebugError, listRecords, open, pendingCapture, record, requestCapture, runLoop, status } from '../scripts/debug-lib.mjs';
import { infraErrors, readVerdicts, verdictCount } from '../scripts/flash-verdict.mjs';
import { closeWalk, status as flasherStatus, walk } from '../scripts/flasher.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';
import { handedOff, parseFor } from '../scripts/handoff.mjs';
import { PLUGIN_ROOT } from '../scripts/plugin-root.mjs';
import { decide } from '../scripts/stop-gate-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QA = path.join(HERE, '..', 'bin', 'qa.mjs');
const FLASHER = path.join(HERE, '..', 'scripts', 'flasher.mjs');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof DebugError && re.test(e.message), String(re));

const FLASHED = 'Connecting....\nWrote 301234 bytes at 0x00010000\nLeaving...\nHard resetting via RTS pin...\n';
const BOOT = 'rst:0x1 (POWERON_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)\nI (31) boot: ESP-IDF v5.4.1 2nd stage bootloader\n';
const PANIC = `${FLASHED}${BOOT}I (320) app: ready\nGuru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.\n`;
const NO_CONNECT = 'Connecting......\nA fatal error occurred: Failed to connect to ESP32-S3: No serial data received.\n';
const BOARD = { id: 's3-1', chip: 'esp32s3', port: '/dev/cu.usbmodem1101', usbSerial: 'ABC' };
const cfg = { environment: { type: 'hil', hil: { python: 'python3' } }, caps: { maxInfraErrors: 3 }, qa: { firmware: {} } };
const cause = 'The link task reads the UART ring buffer after the ISR freed it, so the decoder dereferences a stale pointer.';
const ev = [{ kind: 'log', ref: '.dev-factory/fw/capture-1-1-link.fw.log', summary: 'LoadProhibited in link_decode after app: ready' }];

// A hil project's worktree on a ticket branch: an ESP-IDF build, two fw cases and a web case for FW-2, a debugger's run.
function tree({ envType = 'hil' } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-capture-')));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\nbuild/\n');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory', 'config.json'), JSON.stringify({ environment: { type: envType } }));
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-2-x');
	fs.mkdirSync(path.join(root, 'test'), { recursive: true });
	fs.writeFileSync(path.join(root, 'test', 'pytest_link.py'), 'def test_link(dut):\n    dut.expect_exact("app: ready")\n');
	const cases = path.join(root, '.factory/qa/cases/FW-2');
	fs.mkdirSync(cases, { recursive: true });
	fs.writeFileSync(path.join(cases, 'link.fw.md'), '# The link comes up\n\nRun test/pytest_link.py.\n\n## Expect\n\n-   `app: ready`\n');
	fs.writeFileSync(path.join(cases, 'boot.fw.md'), '# Boots\n\nRun test/pytest_link.py.\n\n## Expect\n\n-   `app: ready`\n');
	fs.writeFileSync(path.join(cases, 'page.spec.ts'), "test('x', async () => {});\n");
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	fs.mkdirSync(path.join(root, 'build'), { recursive: true });
	fs.writeFileSync(path.join(root, 'build', 'flasher_args.json'), '{}');
	setRun(root, { role: 'debugger', debugBefore: 0 });
	return root;
}
const setRun = (root, run) => {
	fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-2', branch: 'task/FW-2-x', ...run }));
};
const FW = ['boot.fw', 'link.fw'];
const ask = (root, over = {}) =>
	requestCapture({ root, id: 1, cases: ['link.fw'], reason: 'what link prints before it resets', fwCases: FW, envType: 'hil', ...over });
const qa = (root, ...a) => spawnSync(process.execPath, [QA, ...a, '--worktree', root], { cwd: root, encoding: 'utf8' });
const flasherCli = (root, ...a) => spawnSync(process.execPath, [FLASHER, ...a, '--worktree', root], { encoding: 'utf8' });
const ran = (stdout, status = 0) => ({
	run: () => ({ stdout, stderr: '', status, signal: null }),
});
// the flasher's capture of one case, as flasher.mjs case runs it in capture mode
const captureCase = (root, c, slug, out, code) =>
	walk({
		root,
		slug,
		logName: `capture-${c.id}-${slug}`,
		test: path.join(root, 'test/pytest_link.py'),
		board: BOARD,
		cfg,
		portExists: () => true,
		expect: ['app: ready'],
		fail: [],
		run: ran(out, code).run,
	});

test('a capture request is accepted for existing fw cases of a hil project and refused otherwise, with a message to act on', () => {
	const root = tree();
	open({ root, trigger: 'triage', command: 'pytest --target qemu test/pytest_link.py', output: 'no crash in qemu' });
	refused(() => ask(root, { envType: 'qemu' }), /no board to capture on: environment\.type is qemu.*needs a board/);
	refused(() => ask(root, { envType: null }), /environment\.type is unset/);
	refused(() => ask(root, { cases: ['page.spec'] }), /not a \.fw\.md case of the task: page\.spec \(there are: boot\.fw, link\.fw\)/);
	refused(() => ask(root, { cases: ['new.fw'] }), /not a \.fw\.md case/);
	refused(() => ask(root, { cases: [] }), /needs --case/);
	refused(() => ask(root, { reason: ' ' }), /needs --reason/);
	refused(() => ask(root, { app: '../elsewhere' }), /relative to the worktree/);
	refused(() => ask(root, { app: 'firmware' }), /no ESP-IDF build to flash at firmware\/build.*qa\.mjs debug run/);
	refused(() => ask(root, { id: 2 }), /no debug round 2/);
	assert.equal(pendingCapture(root), null, 'nothing refused was written');
	const c = ask(root, { cases: ['link.fw', 'link.fw', 'boot.fw'] });
	assert.deepEqual(c.cases, ['link.fw', 'boot.fw']);
	assert.equal(c.id, '1-1');
	assert.equal(c.left, 1);
	assert.equal(pendingCapture(root).id, '1-1');
	assert.equal(listRecords(root)[0].captures.length, 1, 'the round keeps its requests');
	assert.equal(listRecords(root)[0].status, 'open', 'the round stays open: the debugger resumes it');
	// one at a time, and never for a validate round
	refused(() => ask(root), /capture 1-1 is still waiting for the board/);
	const v = open({ root, trigger: 'validate', command: 'axiom query', output: '' });
	refused(() => ask(root, { id: v.id }), /validate round/);
});

test('debug.maxCaptureRequests bounds the captures of one round; then the debugger must record or block', () => {
	const root = tree();
	open({ root, trigger: 'unstick', command: 'pytest --target qemu', output: 'nothing' });
	for (const n of [1, 2]) {
		const c = ask(root, { caps: { maxCaptureRequests: 2 } });
		closeAs(root, c, PANIC, 1);
		assert.equal(c.id, `1-${n}`);
	}
	refused(() => ask(root, { caps: { maxCaptureRequests: 2 } }), /capture budget spent: 2 of 2 .*debug\.maxCaptureRequests.*record or block/);
	const root0 = tree();
	open({ root: root0, trigger: 'triage', command: 'x', output: '' });
	refused(() => ask(root0, { caps: { maxCaptureRequests: 0 } }), /capture budget spent: 0 of 0/);
	// the default is 2
	const root2 = tree();
	open({ root: root2, trigger: 'triage', command: 'x', output: '' });
	closeAs(root2, ask(root2), PANIC, 1);
	closeAs(root2, ask(root2), PANIC, 1);
	refused(() => ask(root2), /2 of 2/);
});

// the flasher in capture mode: walk the requested case(s) and close the walk with the request
function closeAs(root, c, out, code) {
	for (const slug of c.cases) captureCase(root, c, slug, out, code);
	return closeWalk(root, { key: 'FW-2', capture: c });
}

test('qa.mjs debug request-capture: only the debugger, the project settings decide whether there is a board', () => {
	const root = tree();
	assert.equal(qa(root, 'debug', 'open', '--trigger', 'triage', '--command', 'pytest --target qemu').status, 0);
	const args = ['debug', 'request-capture', '--id', '1', '--case', 'link.fw', '--case', 'boot.fw', '--reason', 'the reset after app: ready'];
	setRun(root, { role: 'builder' });
	const b = qa(root, ...args);
	assert.notEqual(b.status, 0);
	assert.match(b.stderr, /only the debugger/);
	setRun(root, { role: 'debugger', debugBefore: 0 });
	const ok = qa(root, ...args);
	assert.equal(ok.status, 0, ok.stderr);
	assert.deepEqual(JSON.parse(ok.stdout).cases, ['link.fw', 'boot.fw']);
	const s = JSON.parse(qa(root, 'debug', 'status').stdout);
	assert.equal(s.capturePending, true);
	assert.deepEqual(s.capture.cases, ['link.fw', 'boot.fw']);
	// a project with no board refuses at once, so the debugger blocks with "needs a board" instead of waiting
	const web = tree({ envType: 'qemu' });
	qa(web, 'debug', 'open', '--trigger', 'triage', '--command', 'pytest --target qemu');
	const r = qa(web, 'debug', 'request-capture', '--id', '1', '--case', 'link.fw', '--reason', 'x');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no board to capture on: environment\.type is qemu/);
	assert.equal(pendingCapture(web), null);
});

test('the stop gate lets the debugger stop after a capture request, and the scheduler wait answers capture', () => {
	const root = tree();
	open({ root, trigger: 'triage', command: 'pytest --target qemu', output: 'no crash' });
	const run = { key: 'FW-2', role: 'debugger', debugBefore: 0 };
	const gate = () => decide({ run, has: () => false, debug: status(root), root });
	assert.equal(gate().finished, false, 'an open round with nothing asked for holds the debugger');
	assert.match(gate().next, /qa\.mjs" debug request-capture --worktree ".+" --id N --case <slug>/);
	assert.equal(handedOff({ worktree: root, phase: 'debug:0' }), null);
	const c = ask(root);
	assert.equal(gate().finished, true, 'a request is a hand-off');
	assert.deepEqual(parseFor(`${root}=debug:0`), { worktree: root, phase: 'debug:0' });
	assert.equal(handedOff({ worktree: root, phase: 'debug:0' }), 'capture');
	// a block still wins
	fs.writeFileSync(path.join(root, '.dev-factory', 'blocked.json'), '{}');
	assert.equal(handedOff({ worktree: root, phase: 'debug:0' }), 'blocked');
	fs.rmSync(path.join(root, '.dev-factory', 'blocked.json'));
	// once the board was walked the request is no longer a hand-off: the debugger, dispatched again, holds to its finish line
	setRun(root, { role: 'flasher', hilBefore: 0, hilMode: 'capture' });
	closeAs(root, c, PANIC, 1);
	assert.equal(handedOff({ worktree: root, phase: 'debug:0' }), null);
	assert.equal(gate().finished, false);
	// recording the round ends it
	setRun(root, { role: 'debugger', debugBefore: 0 });
	runLoop({ root, id: 1, command: 'echo hi', branch: 'task/FW-2-x' });
	record({ root, id: 1, loop: 'echo hi', rootCause: cause, evidence: ev, fixPlan: 'free the buffer after the task drains it' });
	assert.equal(handedOff({ worktree: root, phase: 'debug:0' }), 'done');
	assert.equal(gate().finished, true);
});

test('a capture walk spends no QA or fix budget, records its verdict and logs, and an infra_error counts toward maxInfraErrors', () => {
	const root = tree();
	open({ root, trigger: 'unstick', command: 'pytest --target qemu', output: 'no crash' });
	const c = ask(root, { cases: ['link.fw'] });
	setRun(root, { role: 'flasher', hilBefore: 0, hilMode: 'capture' });
	// no QA run in a capture walk: qa.mjs start refuses, so caps.maxQaFixAttempts is not touched
	assert.throws(
		() => start({ root, key: 'FW-2', profile: 'firmware', lane: 'hil', maxFixAttempts: 5 }),
		(e) => e instanceof QaError && /capture walk for the debugger.*spends no fix budget/.test(e.message),
	);
	const bench = captureCase(root, c, 'link.fw', NO_CONNECT, 2);
	assert.equal(bench.verdict, 'infra_error');
	assert.equal(bench.log, '.dev-factory/fw/capture-1-1-link.fw.log', 'the task walk logs are left alone');
	const v1 = closeWalk(root, { key: 'FW-2', capture: c });
	assert.equal(v1.verdict, 'infra_error');
	assert.equal(v1.capture, '1-1');
	assert.equal(infraErrors(root), 1, 'the bench counts as for any walk');
	assert.equal(flasherStatus(root, { cfg, board: BOARD }).last.capture, '1-1');
	assert.equal(handedOff({ worktree: root, phase: 'hil:0' }), 'done', 'the scheduler sees the walk closed');
	// an infra_error closes the capture; the debugger asks again (a new request) when the bench is back
	assert.equal(pendingCapture(root), null);
	setRun(root, { role: 'debugger', debugBefore: 0 });
	const c2 = ask(root, { cases: ['link.fw', 'boot.fw'] });
	setRun(root, { role: 'flasher', hilBefore: 1, hilMode: 'capture' });
	captureCase(root, c2, 'link.fw', PANIC, 1);
	assert.throws(() => closeWalk(root, { key: 'FW-2', capture: c2 }), /walk every case of capture 1-2 first: boot\.fw/);
	captureCase(root, c2, 'boot.fw', `${FLASHED}${BOOT}I (320) app: ready\n`, 0);
	const v2 = closeWalk(root, { key: 'FW-2', capture: c2 });
	assert.equal(v2.verdict, 'fail');
	assert.equal(verdictCount(root), 2);
	assert.equal(qaRetries({ root, key: 'FW-2' }).total, 0, 'no QA run was recorded: the fix budget is untouched');
	assert.equal(fs.existsSync(path.join(root, '.dev-factory', 'qa')), false);
	assert.deepEqual(
		readVerdicts(root).map((v) => v.capture),
		['1-1', '1-2'],
	);
	// what the debugger is dispatched again with: the verdict and the log path of each case
	const s = status(root).capture;
	assert.equal(s.id, '1-2');
	assert.equal(s.pending, false);
	assert.equal(s.verdict, 'fail');
	assert.deepEqual(s.logs, { 'link.fw': '.dev-factory/fw/capture-1-2-link.fw.log', 'boot.fw': '.dev-factory/fw/capture-1-2-boot.fw.log' });
	assert.match(fs.readFileSync(path.join(root, s.logs['link.fw']), 'utf8'), /Guru Meditation/);
});

test('the time a round waited on the board is not charged to debug.debugMinutes; recording withdraws a request still waiting', () => {
	const root = tree();
	const t0 = Date.parse('2026-12-10T10:00:00Z');
	open({ root, trigger: 'triage', command: 'pytest --target qemu', output: '', now: t0 });
	const c = ask(root, { now: t0 + 5 * 60000 });
	for (const slug of c.cases) captureCase(root, c, slug, PANIC, 1);
	closeWalk(root, { key: 'FW-2', capture: c, at: new Date(t0 + 45 * 60000).toISOString() });
	runLoop({ root, id: 1, command: 'echo hi', branch: 'task/FW-2-x' });
	// 50 minutes after the round opened, 40 of them waiting for the board: 10 minutes of the 20 spent
	const r = record({
		root,
		id: 1,
		loop: 'echo hi',
		rootCause: cause,
		evidence: ev,
		fixPlan: 'fix',
		caps: { debugMinutes: 20 },
		now: t0 + 50 * 60000,
	});
	assert.equal(r.status, 'recorded');
	// a round recorded while its request still waits withdraws it, so the scheduler does not walk it
	const root2 = tree();
	open({ root: root2, trigger: 'triage', command: 'x', output: '' });
	ask(root2);
	runLoop({ root: root2, id: 1, command: 'echo hi', branch: 'task/FW-2-x' });
	record({ root: root2, id: 1, loop: 'echo hi', rootCause: cause, evidence: ev, fixPlan: 'fix' });
	assert.equal(pendingCapture(root2), null);
	assert.equal(status(root2).capture.withdrawn, true);
	assert.equal(handedOff({ worktree: root2, phase: 'debug:0' }), 'done');
});

test('flasher.mjs in capture mode walks only the requested cases, flashes nothing else, and needs a request', () => {
	const root = tree();
	open({ root, trigger: 'triage', command: 'x', output: '' });
	setRun(root, { role: 'flasher', hilBefore: 0, hilMode: 'capture' });
	const none = flasherCli(root, 'verdict');
	assert.equal(none.status, 1);
	assert.match(none.stderr, /capture mode, but no capture request is waiting/);
	setRun(root, { role: 'debugger', debugBefore: 0 });
	ask(root, { cases: ['link.fw'] });
	setRun(root, { role: 'flasher', hilBefore: 0, hilMode: 'capture' });
	const other = flasherCli(root, 'case', '--case', 'boot.fw', '--test', 'test/pytest_link.py');
	assert.equal(other.status, 1);
	assert.match(other.stderr, /capture 1-1 asked for link\.fw, not boot\.fw/);
	const flash = flasherCli(root, 'flash');
	assert.equal(flash.status, 1);
	assert.match(flash.stderr, /capture walk for the debugger/);
	const qaStart = qa(root, 'start', '--key', 'FW-2', '--profile', 'firmware', '--lane', 'hil');
	assert.notEqual(qaStart.status, 0);
	assert.match(qaStart.stderr, /capture walk for the debugger/);
	// the stop gate holds the flasher to closing the capture, with no QA run in its instruction
	const run = { key: 'FW-2', role: 'flasher', hilBefore: 0, hilMode: 'capture' };
	const d = decide({ run, has: () => false, hil: { verdicts: 0 }, root });
	assert.equal(d.finished, false);
	assert.match(d.next, /capture for the debugger.*no qa\.mjs run/);
	assert.equal(decide({ run, has: () => false, hil: { verdicts: 1 }, root }).finished, true);
});

// Every command the debugger's docs tell it to type must pass the guard for the debugger in a firmware environment, and the board stays
// out of its reach: flasher.mjs and every serial port are refused to it as before.
test('the documented request-capture command passes the guard for the debugger; flasher.mjs and the port stay refused to it', () => {
	const w = '/work/fw';
	const dbg = { role: 'debugger', branch: 'task/FW-2-x', key: 'FW-2', containerOnly: true, service: 'fw', cwd: '/sched' };
	const fill = (c) =>
		c
			.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, PLUGIN_ROOT)
			.replace(/<worktree>/g, w)
			.replace(/--id N/g, '--id 1')
			.replace(/<slug>/g, 'link')
			.replace(/ \[--case <slug>\.fw\]| \[--case link\.fw\]/g, ' --case boot.fw')
			.replace(/ \[--app <firmware folder>\]/g, ' --app firmware')
			.replace(/<what the log should show>/g, 'the reset after app: ready');
	let seen = 0;
	for (const file of ['../agents/factory-debugger.md', '../skills/diagnose/SKILL.md']) {
		const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
		for (const m of text.matchAll(/`(node "\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/qa\.mjs" debug request-capture [^`]+)`/g)) {
			const c = fill(m[1]);
			assert.equal(evaluate(c, dbg).deny, false, `${file}: ${c} (${evaluate(c, dbg).reason ?? ''})`);
			seen++;
		}
	}
	assert.ok(seen >= 2, 'the agent file and the skill both name the command');
	const fl = `node "${PLUGIN_ROOT}/scripts/flasher.mjs"`;
	for (const c of [
		`${fl} case --worktree ${w} --case link.fw --test test/pytest_link.py`,
		`${fl} verdict --worktree ${w}`,
		`${fl} flash --worktree ${w}`,
		'cat /dev/cu.usbmodem1101',
		'python -m serial.tools.miniterm /dev/cu.usbmodem1101 115200',
		'esptool.py --port /dev/cu.usbmodem1101 chip_id',
		'idf.py -p /dev/cu.usbmodem1101 monitor',
		`echo '{"id":"1-9","cases":["x.fw"]}' > ${w}/.dev-factory/debug/capture.json`,
	])
		assert.equal(evaluate(c, dbg).deny, true, `should be refused to the debugger: ${c}`);
});
