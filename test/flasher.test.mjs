import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QaError, qaRetries, record, runForKey, start, done } from '../bin/qa.mjs';
import { benchProblem, infraErrors, readVerdicts, stageVerdict, verdictCount } from '../scripts/flash-verdict.mjs';
import { FlasherError, classifyCapture, closeWalk, status, walk } from '../scripts/flasher.mjs';
import { claim, heldBoard } from '../scripts/boards.mjs';
import { recoverBoard } from '../scripts/recovery.mjs';
import { decide } from '../scripts/stop-gate-lib.mjs';
import { handedOff, parseFor } from '../scripts/handoff.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

// ---- what esptool, pyserial and the firmware print ----
const BOOT = 'rst:0x1 (POWERON_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)\nI (31) boot: ESP-IDF v5.4.1 2nd stage bootloader\n';
const FLASHED =
	'Connecting....\nChip is ESP32-S3 (QFN56) (revision v0.2)\nWrote 301234 bytes at 0x00010000\nLeaving...\nHard resetting via RTS pin...\n';
const GOOD = `${FLASHED}${BOOT}I (320) app: ready\n`;
const PANIC = `${FLASHED}${BOOT}I (320) app: ready\nGuru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.\n`;
const NO_CONNECT =
	'Serial port /dev/cu.usbmodem1101\nConnecting......................................\nA fatal error occurred: Failed to connect to ESP32-S3: No serial data received.\n';
const STOPPED = 'Connecting....\nWriting at 0x00010000... (3 %)\nA fatal error occurred: The chip stopped responding.\n';
const BUSY =
	"serial.serialutil.SerialException: [Errno 16] could not open port /dev/cu.usbmodem1101: [Errno 16] Resource busy: '/dev/cu.usbmodem1101'\n";
const MISSING = "could not open port /dev/cu.usbmodem1101: [Errno 2] No such file or directory: '/dev/cu.usbmodem1101'\n";
const NO_PLUGIN =
	'ERROR: usage: python3 -m pytest [options] [file_or_dir] [file_or_dir] [...]\npytest: error: unrecognized arguments: --target esp32s3 --port /dev/cu.usbmodem1101\n';
const lines = { expect: ['app: ready'], fail: ['link: decode mismatch'] };

test('a capture is pass, fail, timeout or infra_error, and a bench problem counts only before the firmware ran', () => {
	assert.equal(classifyCapture(GOOD, { exitCode: 0, ...lines }).verdict, 'pass');
	// firmware problems: a crash, a missing Expect line, a Fail line, a failed test
	assert.equal(classifyCapture(PANIC, { exitCode: 1, ...lines }).verdict, 'fail');
	assert.equal(classifyCapture(`${FLASHED}${BOOT}`, { exitCode: 0, ...lines }).verdict, 'fail');
	assert.equal(classifyCapture(`${GOOD}link: decode mismatch\n`, { exitCode: 0, ...lines }).verdict, 'fail');
	assert.equal(classifyCapture(GOOD, { exitCode: 1, ...lines }).verdict, 'fail');
	// out of time: timeout(1)'s 124 and wokwi-cli's 42, with no crash
	assert.equal(classifyCapture(`${FLASHED}${BOOT}`, { exitCode: 124, ...lines }).verdict, 'timeout');
	assert.equal(classifyCapture(`${FLASHED}${BOOT}`, { exitCode: 42, ...lines }).verdict, 'timeout');
	// the bench: esptool could not reach the chip, it stopped answering mid-flash, the port busy or gone, the host tools missing
	for (const [text, signature] of [
		[NO_CONNECT, 'esptool could not connect'],
		[STOPPED, 'chip stopped responding'],
		[BUSY, 'port could not be opened'],
		[MISSING, 'port could not be opened'],
		[NO_PLUGIN, 'host tools missing'],
		['Wrong boot mode detected (0x13)! The chip needs to be in download mode.\n', 'wrong boot mode'],
	]) {
		const c = classifyCapture(text, { exitCode: 2, ...lines });
		assert.equal(c.verdict, 'infra_error', text);
		assert.match(c.reasons[0], new RegExp(`bench problem \\(${signature}\\)`), text);
	}
	assert.equal(classifyCapture('', { exitCode: 127, ...lines }).verdict, 'infra_error', 'a program that could not start');
	// after the firmware ran, a port that went away is the firmware's to answer for (a reset takes USB-CDC down): judged by the log
	const late = `${GOOD}serial.serialutil.SerialException: device reports readiness to read but returned no data\n`;
	assert.equal(benchProblem(late), null);
	assert.equal(classifyCapture(late, { exitCode: 1, ...lines }).verdict, 'fail');
	// a crash after a bench line that came later than the boot is still a crash
	assert.equal(classifyCapture(`${PANIC}A fatal error occurred: The chip stopped responding.\n`, { exitCode: 1, ...lines }).verdict, 'fail');
});

test('a walk is infra_error when any case met the bench, then fail, then timeout, and pass only when every case passed', () => {
	assert.equal(stageVerdict(['pass', 'pass']), 'pass');
	assert.equal(stageVerdict(['pass', 'timeout']), 'timeout');
	assert.equal(stageVerdict(['timeout', 'fail']), 'fail');
	assert.equal(stageVerdict(['fail', 'infra_error']), 'infra_error');
	assert.equal(stageVerdict([]), 'infra_error', 'nothing ran');
});

// A worktree on a ticket branch with an ESP-IDF build and one fw case for FW-2.
function fwTree(caseText = '# The link comes up\n\nRun test/pytest_link.py.\n\n## Expect\n\n-   `app: ready`\n') {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-flasher-')));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\nbuild/\n');
	fs.writeFileSync(path.join(root, 'README.md'), '# device\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-2-x');
	fs.mkdirSync(path.join(root, 'test'), { recursive: true });
	fs.writeFileSync(path.join(root, 'test', 'pytest_link.py'), 'def test_link(dut):\n    dut.expect_exact("app: ready")\n');
	fs.mkdirSync(path.join(root, '.factory/qa/cases/FW-2'), { recursive: true });
	fs.writeFileSync(path.join(root, '.factory/qa/cases/FW-2/link.fw.md'), caseText);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	fs.mkdirSync(path.join(root, 'build'), { recursive: true });
	fs.writeFileSync(path.join(root, 'build', 'flasher_args.json'), '{}');
	fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-2', role: 'flasher', hilBefore: 0 }));
	return root;
}
const BOARD = { id: 's3-1', chip: 'esp32s3', port: '/dev/cu.usbmodem1101', usbSerial: 'ABC' };
const cfg = { environment: { hil: { python: 'python3' } }, caps: { maxInfraErrors: 3 }, qa: { firmware: {} } };
const ran = (stdout, status = 0, extra = {}) => {
	const calls = [];
	const run = (cmd, argv, opts) => {
		calls.push({ cmd, argv, opts });
		return { stdout, stderr: '', status, signal: null, ...extra };
	};
	return { run, calls };
};
const walkIn = (root, over = {}) =>
	walk({ root, slug: 'link.fw', test: path.join(root, 'test/pytest_link.py'), board: BOARD, cfg, portExists: () => true, ...lines, ...over });

test('a walk runs pytest-embedded on the held board, with its port and chip, and keeps the stream in a log', () => {
	const root = fwTree();
	const { run, calls } = ran(GOOD);
	const out = walkIn(root, { run });
	assert.equal(out.verdict, 'pass');
	assert.equal(out.log, '.dev-factory/fw/link.fw.log');
	assert.equal(fs.readFileSync(path.join(root, out.log), 'utf8'), GOOD, 'the stream goes to the log, not to the verdict');
	assert.ok(!JSON.stringify(out).includes('Hard resetting'), 'the verdict carries no raw stream');
	const { cmd, argv, opts } = calls[0];
	assert.equal(cmd, 'python3');
	assert.deepEqual(argv.slice(0, 2), ['-m', 'pytest']);
	for (const [k, v] of [
		['--target', 'esp32s3'],
		['--port', '/dev/cu.usbmodem1101'],
		['--embedded-services', 'esp,idf'],
	])
		assert.equal(argv[argv.indexOf(k) + 1], v, k);
	assert.equal(opts.timeout, 600 * 1000, 'bounded in time');
});

test('a walk with no board held, or a board not on its port, is infra_error and runs nothing', () => {
	const root = fwTree();
	const { run, calls } = ran(GOOD);
	assert.equal(walkIn(root, { run, board: null }).verdict, 'infra_error');
	assert.match(walkIn(root, { run, board: null }).summary, /lock lost/);
	const gone = walkIn(root, { run, portExists: () => false });
	assert.equal(gone.verdict, 'infra_error');
	assert.match(gone.summary, /board missing/);
	assert.equal(calls.length, 0, 'pytest never started');
});

test('a board known by its MAC address is checked before every flash: another chip is never flashed nor recovered', () => {
	const MAC = '02:00:00:aa:bb:01';
	const board = { ...BOARD, usbSerial: null, mac: MAC };
	const bench = (id) => {
		const calls = [];
		const run = (cmd, argv) => {
			calls.push(argv[1]);
			return argv[1] === 'esptool' ? { stderr: '', signal: null, ...id } : { status: 0, stdout: GOOD, stderr: '', signal: null };
		};
		return { run, calls };
	};
	const root = fwTree();
	const ok = bench({ status: 0, stdout: `MAC: ${MAC}\n` });
	const out = walkIn(root, { run: ok.run, board });
	assert.equal(out.verdict, 'pass', out.summary);
	assert.deepEqual(ok.calls, ['esptool', 'pytest']);
	assert.equal(fs.readFileSync(path.join(root, out.log), 'utf8'), GOOD, 'the log stays the capture the verdict was judged on');

	const recover = () => assert.fail('the ladder is not climbed on another chip');
	const wrong = bench({ status: 0, stdout: 'MAC: 02:00:00:aa:bb:02\n' });
	const no = walkIn(root, { run: wrong.run, board, recover });
	assert.equal(no.verdict, 'infra_error');
	assert.match(no.summary, /wrong board/);
	assert.deepEqual(wrong.calls, ['esptool'], 'pytest never started, so nothing was flashed');

	const mute = bench({ status: 0, stdout: 'nothing to read\n' });
	const unread = walkIn(root, { run: mute.run, board, recover });
	assert.equal(unread.verdict, 'infra_error');
	assert.match(unread.summary, /could not be read/);
	assert.deepEqual(mute.calls, ['esptool']);

	let climbed = null;
	const stuck = bench({ status: 2, stdout: NO_CONNECT });
	const s = walkIn(root, { run: stuck.run, board, recover: (o) => ((climbed = o.problem), { attempted: false }) });
	assert.equal(s.verdict, 'infra_error');
	assert.equal(climbed, 'esptool could not connect', 'a board that does not answer gets the ladder, as any other');
});

// ---- the recovery ladder inside a walk ----

// The held board on a bench of its own, and a recover() that climbs the real ladder against it with no real command run.
function benchFor(root, over = {}) {
	const machine = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-flasher-bench-')));
	const file = path.join(machine, 'boards.json');
	const dir = path.join(machine, 'boards');
	fs.writeFileSync(
		file,
		JSON.stringify({ boards: [{ id: 's3-1', chip: 'esp32s3', usbSerial: 'ABC', neverProvisioned: true, hub: '1-1', hubPort: 2, ...over }] }),
	);
	const lockOpts = { alive: () => true, startOf: () => null };
	assert.equal(claim({ worktree: root, key: 'FW-2', pid: process.pid, file, dir, resolve: () => BOARD.port, ...lockOpts }).ok, true);
	const alerts = [];
	const recover = (o) =>
		recoverBoard({
			...o,
			file,
			dir,
			resolve: () => BOARD.port,
			sleep: () => {},
			...lockOpts,
			notifyEnabled: true,
			notify: (t) => alerts.push(t),
		});
	return { file, dir, recover, alerts, lockOpts };
}
// pytest fails to connect until uhubctl has cycled the port (or never, with heal false); esptool's chip_id answers likewise
function stuckBoard(heal = true) {
	const calls = [];
	let healed = false;
	const run = (cmd, argv, opts) => {
		calls.push({ cmd, argv, opts });
		if (cmd === 'uhubctl') {
			if (heal) healed = true;
			return { status: 0, stdout: '', stderr: '' };
		}
		if (argv[1] === 'esptool')
			return healed ? { status: 0, stdout: 'Chip is ESP32-S3\n', stderr: '' } : { status: 2, stdout: NO_CONNECT, stderr: '' };
		return healed ? { status: 0, stdout: GOOD, stderr: '', signal: null } : { status: 2, stdout: NO_CONNECT, stderr: '', signal: null };
	};
	return { run, calls };
}

test('a bench problem climbs the recovery ladder once; a board that answers again gets the case once more, in the same attempt', () => {
	const root = fwTree();
	const b = benchFor(root);
	const s = stuckBoard(true);
	const out = walkIn(root, { run: s.run, recover: b.recover });
	assert.equal(out.verdict, 'pass', out.summary);
	assert.equal(out.recovery.recovered, true);
	assert.equal(out.recovery.by, 'power_cycle');
	assert.match(out.summary, /after recovery by power_cycle \(retried once, \.dev-factory\/fw\/link\.fw\.recovery\.log\)/);
	assert.equal(s.calls.filter((c) => c.argv[1] === 'pytest').length, 2, 'the case ran twice: before and after the ladder');
	assert.equal(fs.readFileSync(path.join(root, out.log), 'utf8'), GOOD, 'the case log is the capture the verdict was judged on');
	const rec = fs.readFileSync(path.join(root, out.recovery.evidence), 'utf8');
	assert.match(rec, /Failed to connect/);
	assert.match(rec, /soft_reset: failed, probe failed\npower_cycle: ok, probe ok/);
	// one case result, one walk: the retry is not a second infra attempt
	const v = closeWalk(root, { key: 'FW-2' });
	assert.equal(v.verdict, 'pass');
	assert.equal(infraErrors(root), 0);
	assert.equal(heldBoard({ worktree: root, dir: b.dir, ...b.lockOpts }).id, 's3-1', 'the board is still held');
});

test('when the ladder fails the case is infra_error, the board is offline and released, and the case is not run again', () => {
	const root = fwTree();
	const b = benchFor(root);
	const s = stuckBoard(false);
	const out = walkIn(root, { run: s.run, recover: b.recover });
	assert.equal(out.verdict, 'infra_error');
	assert.equal(out.recovery.offline, true);
	assert.equal(out.recovery.alerted, true);
	assert.match(
		out.summary,
		/bench problem \(esptool could not connect\).*recovery failed \(soft_reset failed, power_cycle ok, force_download skipped, erase_golden skipped\): s3-1 is offline/,
	);
	assert.equal(s.calls.filter((c) => c.argv[1] === 'pytest').length, 1);
	assert.equal(b.alerts.length, 1);
	assert.match(b.alerts[0], /Board s3-1 is offline/);
	assert.ok(JSON.parse(fs.readFileSync(b.file, 'utf8')).boards[0].offline);
	assert.equal(heldBoard({ worktree: root, dir: b.dir, ...b.lockOpts }), null);
	assert.equal(closeWalk(root, { key: 'FW-2' }).verdict, 'infra_error');
	assert.equal(infraErrors(root), 1, 'one infra attempt');
});

test('a board missing from its port is climbed for too; a busy port and missing host tools are not', () => {
	const root = fwTree();
	const b = benchFor(root);
	const s = stuckBoard(true);
	let there = false;
	const healing = (cmd, argv, opts) => {
		if (cmd === 'uhubctl') there = true;
		return s.run(cmd, argv, opts);
	};
	const out = walkIn(root, { run: healing, recover: b.recover, portExists: () => there });
	assert.equal(out.verdict, 'pass', out.summary);
	assert.equal(out.recovery.by, 'power_cycle');
	for (const [text, extra] of [
		[BUSY, {}],
		['', { error: Object.assign(new Error('nope'), { code: 'ENOENT' }) }],
	]) {
		let climbed = 0;
		const r = walkIn(root, { run: ran(text, 2, extra).run, recover: () => (climbed++, { attempted: true }) });
		assert.equal(r.verdict, 'infra_error');
		assert.equal(climbed, 0, text || 'no python');
	}
});

test('a walk that runs out of time is a timeout; a host with no Python is infra_error', () => {
	const root = fwTree();
	const timedOut = ran(`${FLASHED}${BOOT}`, null, { signal: 'SIGKILL', error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
	const t = walkIn(root, { run: timedOut.run, seconds: 20 });
	assert.equal(t.verdict, 'timeout');
	assert.equal(t.exitCode, 124);
	assert.equal(timedOut.calls[0].opts.timeout, 20 * 1000);
	const none = ran('', null, { error: Object.assign(new Error('nope'), { code: 'ENOENT' }) });
	assert.equal(walkIn(root, { run: none.run }).verdict, 'infra_error');
});

test('a walk refuses a build that enables Secure Boot or Flash Encryption, and a build that is not there', () => {
	const root = fwTree();
	fs.writeFileSync(path.join(root, 'sdkconfig'), 'CONFIG_SECURE_BOOT=y\n');
	assert.throws(
		() => walkIn(root, { run: ran(GOOD).run }),
		(e) => e instanceof FlasherError && /Secure Boot/.test(e.message),
	);
	fs.rmSync(path.join(root, 'sdkconfig'));
	fs.rmSync(path.join(root, 'build'), { recursive: true });
	assert.throws(
		() => walkIn(root, { run: ran(GOOD).run }),
		(e) => e instanceof FlasherError && /no ESP-IDF build/.test(e.message),
	);
});

test('closing a walk records its verdict once; the stop gate and the wait count walks against hilBefore', () => {
	const root = fwTree();
	assert.throws(() => closeWalk(root, { key: 'FW-2' }), /nothing walked/);
	walkIn(root, { run: ran(PANIC, 1).run });
	const v = closeWalk(root, { key: 'FW-2' });
	assert.equal(v.verdict, 'fail');
	assert.equal(v.log, '.dev-factory/fw/link.fw.log');
	assert.match(v.summary, /^link\.fw: crash signature/);
	assert.deepEqual(Object.keys(v).sort(), ['log', 'summary', 'verdict']);
	assert.equal(verdictCount(root), 1);
	const run = { key: 'FW-2', role: 'flasher', hilBefore: 0 };
	assert.equal(decide({ run, has: () => false, hil: { verdicts: 0 } }).finished, false);
	assert.match(decide({ run, has: () => false, hil: { verdicts: 0 }, root }).next, /flasher\.mjs" verdict --worktree/);
	assert.equal(decide({ run, has: () => false, hil: { verdicts: 1 } }).finished, true);
	assert.equal(decide({ run, has: (f) => f === 'blocked.json', hil: { verdicts: 0 } }).finished, true);
	assert.deepEqual(parseFor(`${root}=hil:0`), { worktree: root, phase: 'hil:0' });
	assert.equal(handedOff({ worktree: root, phase: 'hil:0' }), 'done');
	assert.equal(handedOff({ worktree: root, phase: 'hil:1' }), null);
});

test('a walk is closed only when every fw case of the task was walked, unless the bench failed', () => {
	const root = fwTree();
	fs.writeFileSync(path.join(root, '.factory/qa/cases/FW-2/boot.fw.md'), '# Boots\n\n## Expect\n\n-   `app: ready`\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'second case');
	walkIn(root, { run: ran(GOOD).run });
	assert.throws(() => closeWalk(root, { key: 'FW-2' }), /walk every fw case of FW-2 first: boot\.fw/);
	walkIn(root, { run: ran(NO_CONNECT, 2).run });
	assert.equal(closeWalk(root, { key: 'FW-2' }).verdict, 'infra_error');
});

test('infra_error walks are counted for caps.maxInfraErrors from the last take-up, and status says so', () => {
	const root = fwTree();
	for (const out of [NO_CONNECT, BUSY]) {
		walkIn(root, { run: ran(out, 2).run });
		closeWalk(root, { key: 'FW-2', at: '2026-12-01T10:00:00Z' });
	}
	walkIn(root, { run: ran(GOOD).run });
	closeWalk(root, { key: 'FW-2', at: '2026-12-02T10:00:00Z' });
	assert.deepEqual(
		readVerdicts(root).map((v) => v.verdict),
		['infra_error', 'infra_error', 'pass'],
	);
	assert.equal(infraErrors(root), 2);
	assert.equal(infraErrors(root, '2026-12-01T12:00:00Z'), 0, 'a person cleared the block: a fresh count');
	const s = status(root, { cfg, board: BOARD });
	assert.equal(s.verdicts, 3);
	assert.equal(s.infraErrors, 2);
	assert.equal(s.maxInfraErrors, 3);
	assert.equal(s.last.verdict, 'pass');
	assert.deepEqual(s.board, { id: 's3-1', chip: 'esp32s3', port: '/dev/cu.usbmodem1101' });
});

// The fix budget (caps.maxQaFixAttempts) counts failed QA runs. A bench problem must spend none of it: the flasher records nothing for
// it, and qa.mjs refuses to record such a log even when asked.
test('infra_error spends no fix budget; a firmware fail on the board does, and the hil run is never the one a PR is verified on', () => {
	const root = fwTree();
	const m = start({ root, key: 'FW-2', profile: 'firmware', lane: 'hil', maxFixAttempts: 5 });
	assert.equal(m.lane, 'hil');
	const infra = walkIn(root, { run: ran(NO_CONNECT, 2).run });
	assert.equal(infra.verdict, 'infra_error');
	assert.throws(
		() =>
			record({
				root,
				run: m.run,
				caseSlug: 'link.fw',
				status: 'fail',
				assertion: 'esptool could not connect to the board',
				serial: path.join(root, infra.log),
				exitCode: 2,
				base: 'origin/develop',
			}),
		(e) => e instanceof QaError && /bench problem/.test(e.message) && /spends no fix budget/.test(e.message),
	);
	closeWalk(root, { key: 'FW-2' });
	assert.equal(qaRetries({ root, key: 'FW-2' }).total, 0, 'the bench spent nothing');
	// the firmware crashing on the board is a failed run, which the budget counts
	const m2 = start({ root, key: 'FW-2', profile: 'firmware', lane: 'hil', maxFixAttempts: 5 });
	const crash = walkIn(root, { run: ran(PANIC, 1).run });
	record({
		root,
		run: m2.run,
		caseSlug: 'link.fw',
		status: 'fail',
		assertion: 'the board panicked with LoadProhibited after app: ready',
		serial: path.join(root, crash.log),
		exitCode: 1,
		base: 'origin/develop',
	});
	done({ root, run: m2.run });
	assert.equal(qaRetries({ root, key: 'FW-2' }).total, 1);
	assert.equal(runForKey(root, 'FW-2', g(root, 'rev-parse', 'HEAD')), null, 'a hil run is not the QA a PR is verified on');
	assert.throws(() => start({ root, key: 'FW-2', profile: 'web', lane: 'hil' }), /--profile firmware/);
	assert.throws(() => start({ root, key: 'FW-2', profile: 'firmware', lane: 'sim' }), /--lane is hil/);
});

test('flasher.mjs refuses to run the board in a run of another role, and judge reads a capture without writing', () => {
	const root = fwTree();
	const cli = (...a) => spawnSync(process.execPath, [new URL('../scripts/flasher.mjs', import.meta.url).pathname, ...a], { encoding: 'utf8' });
	fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-2', role: 'builder' }));
	for (const sub of [['case', '--case', 'link.fw', '--test', 'test/pytest_link.py'], ['flash'], ['verdict'], ['block', '--reason', 'x']]) {
		const r = cli(...sub, '--worktree', root);
		assert.equal(r.status, 1, sub[0]);
		assert.match(r.stderr, /for the builder role: the board is run only in a flasher's run/, sub[0]);
	}
	fs.mkdirSync(path.join(root, '.dev-factory', 'fw'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory', 'fw', 'link.fw.log'), `${FLASHED}${BOOT}`);
	const j = cli('judge', '--worktree', root, '--case', 'link.fw', '--log', '.dev-factory/fw/link.fw.log', '--exit-code', '124');
	assert.equal(j.status, 0, j.stderr);
	assert.equal(JSON.parse(j.stdout).verdict, 'timeout');
	assert.equal(fs.existsSync(path.join(root, '.dev-factory', 'hil')), false, 'judge writes nothing');
	const s = cli('status', '--worktree', root);
	assert.equal(s.status, 0, s.stderr);
	assert.equal(JSON.parse(s.stdout).verdicts, 0);
});

test('qa.mjs size judges a size report against qa.firmware.sizeBudget and reads no tree', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-size-'));
	fs.mkdirSync(path.join(root, '.devfactory'));
	fs.writeFileSync(path.join(root, '.devfactory', 'config.json'), JSON.stringify({ qa: { firmware: { sizeBudget: { flashBytes: 1000 } } } }));
	const report = path.join(root, 'size.json');
	fs.writeFileSync(
		report,
		JSON.stringify({
			version: '1.1',
			memory_types: { 'Flash Code': { size: 3342304, size_diff: 0, used: 180666, used_diff: 1200, sections: {} } },
		}),
	);
	const r = spawnSync(process.execPath, [new URL('../bin/qa.mjs', import.meta.url).pathname, 'size', '--file', report], {
		cwd: root,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.equal(out.ok, false);
	assert.equal(out.deltas.flash, 1200);
	assert.match(out.reasons.join(), /flash grew by 1200 bytes, over qa\.firmware\.sizeBudget\.flashBytes 1000/);
});

// A repository with a hil project and a PlatformIO screen project: the board walk covers only the hil project's board cases.
function mixedTree() {
	const root = fwTree('---\nproject: firmware/main\n---\n# The link comes up\n\nRun test/pytest_link.py.\n\n## Expect\n\n-   `app: ready`\n');
	const dir = path.join(root, '.factory/qa/cases/FW-2');
	fs.writeFileSync(
		path.join(dir, 'host.fw.md'),
		'---\nproject: firmware/main\n---\n# The parser on the host\n\nRun `pytest firmware/main/test_apps --target linux`.\n\n## Expect\n\n-   `parser: ok`\n',
	);
	fs.writeFileSync(
		path.join(dir, 'screen.fw.md'),
		'---\nproject: firmware/screen-cyd\n---\n# The screen draws\n\n## Expect\n\n-   `screen: ready`\n',
	);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'mixed cases');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory', '.gitignore'), '*\n');
	fs.writeFileSync(
		path.join(root, '.devfactory', 'config.json'),
		JSON.stringify({
			environment: {
				type: 'none',
				firmware: [
					{ dir: 'firmware/main', type: 'hil', hil: { chip: 'esp32s3' } },
					{ dir: 'firmware/screen-cyd', type: 'pio' },
				],
			},
		}),
	);
	return root;
}

test('in a mixed repository the walk closes after the hil project board cases alone; host and other-project cases are never required', () => {
	const root = mixedTree();
	walkIn(root, { run: ran(GOOD).run });
	const v = closeWalk(root, { key: 'FW-2' });
	assert.equal(v.verdict, 'pass');
	assert.deepEqual(Object.keys(readVerdicts(root).at(-1).cases), ['link.fw']);
});

test('flasher.mjs case refuses a case outside the hil scope and names the scope', () => {
	const root = mixedTree();
	const cli = (...a) => spawnSync(process.execPath, [new URL('../scripts/flasher.mjs', import.meta.url).pathname, ...a], { encoding: 'utf8' });
	for (const slug of ['screen.fw', 'host.fw']) {
		const r = cli('case', '--case', slug, '--test', 'test/pytest_link.py', '--worktree', root);
		assert.equal(r.status, 1, slug);
		assert.match(r.stderr, new RegExp(`${slug.replace('.', '\\.')} is not walked on the board: .*\\(link\\.fw\\)`), slug);
	}
});

test('a repository with no hil split still needs every fw case walked, host target included', () => {
	const root = fwTree();
	fs.writeFileSync(
		path.join(root, '.factory/qa/cases/FW-2/host.fw.md'),
		'# Host\n\nRun `pytest x --target linux`.\n\n## Expect\n\n-   `app: ready`\n',
	);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'host case');
	walkIn(root, { run: ran(GOOD).run });
	assert.throws(() => closeWalk(root, { key: 'FW-2' }), /walk every fw case of FW-2 first: host\.fw/);
});
