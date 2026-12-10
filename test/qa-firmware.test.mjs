import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listEvidence, summaryText } from '../scripts/evidence-lib.mjs';
import {
	CASE_KINDS,
	FIRMWARE_GLOBS,
	QaError,
	done,
	firmwareChanges,
	firmwareGlobsFor,
	fwCaseLines,
	knownProfiles,
	listCaseFiles,
	markNa,
	noBehaviourGlobsFor,
	record,
	serialVerdict,
	start,
	verify,
} from '../bin/qa.mjs';

const QA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'qa.mjs');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof QaError && re.test(e.message), `expected ${re}`);

const FW_CASE = `# The screen link answers a ping

Run pytest-embedded in the fw container on the linux target.

## Expect

-   \`screen_link: ready\`
-   pong 1

## Fail

-   \`decode mismatch\`
`;

const BOOT = 'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\nI (31) boot: ESP-IDF v5.4.1 2nd stage bootloader\n';
const GOOD = `${BOOT}I (320) screen_link: ready\nI (330) app: pong 1\n`;

// A repository on a ticket branch whose diff changes `changed` (path -> text), with one fw case and one worker case for FW-1.
function fwRepo(changed = { 'firmware/main/app.c': 'int main(void) { return 0; }\n' }, { qaYaml = null } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-fw-'));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	fs.writeFileSync(path.join(root, 'README.md'), '# device\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-1-x');
	for (const [f, text] of Object.entries(changed)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	if (qaYaml) {
		fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
		fs.writeFileSync(path.join(root, '.devfactory/qa.yaml'), qaYaml);
	}
	const dir = path.join(root, '.factory/qa/cases/FW-1');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'ping.fw.md'), FW_CASE);
	fs.writeFileSync(path.join(dir, 'link-job.worker.md'), '# the link job writes its counters\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	return root;
}
const file = (root, name, text) => {
	const f = path.join(`${root}-out`, name);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, text);
	return f;
};
const junitXml = ({ failures = 0, errors = 0, tests = 2 } = {}) => {
	const cases = [];
	for (let i = 0; i < tests; i++) {
		const body = i < failures ? '<failure message="assert">AssertionError</failure>' : i < failures + errors ? '<error message="boom"/>' : '';
		cases.push(`<testcase classname="pytest_screen_link" name="test_${i}" time="0.1">${body}</testcase>`);
	}
	return `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="${tests}" failures="${failures}" errors="${errors}">${cases.join('')}</testsuite></testsuites>\n`;
};
const base = { base: 'origin/develop' };
const pass = (root, run, extra) =>
	record({ root, run, caseSlug: 'ping.fw', status: 'pass', assertion: 'the screen link answered the ping', ...base, ...extra });

test('a .fw.md case is a fw case, and fw is a case kind', () => {
	const root = fwRepo();
	assert.ok(CASE_KINDS.includes('fw'));
	assert.deepEqual(listCaseFiles(root, 'FW-1'), [
		{ slug: 'link-job.worker', kind: 'worker' },
		{ slug: 'ping.fw', kind: 'fw' },
	]);
	assert.deepEqual(fwCaseLines(FW_CASE), { expect: ['screen_link: ready', 'pong 1'], fail: ['decode mismatch'], heapOff: null });
});

test('the firmware profile is shipped, and a repository qa.yaml may declare it with its own globs', () => {
	const shipped = fwRepo({ 'firmware/main/app.c': 'x\n' });
	assert.ok(knownProfiles(shipped).includes('firmware'));
	assert.deepEqual(firmwareGlobsFor(shipped, 'web'), FIRMWARE_GLOBS, 'the rule holds whichever profile is active');
	assert.deepEqual(firmwareGlobsFor(shipped, 'firmware'), FIRMWARE_GLOBS, 'the shipped profile lists the default globs');
	assert.ok(noBehaviourGlobsFor(shipped, 'firmware').includes('**/pytest_*.py'));
	const m = start({ root: shipped, key: 'FW-1', profile: 'firmware' });
	assert.equal(m.profile, 'firmware');
	refused(() => start({ root: shipped, key: 'FW-1', profile: 'no-such' }), /not in the QA profiles.*firmware/);

	const yaml = 'firmware:\n  runner: pytest-embedded\n  firmwareGlobs:\n    - "boards/**"\n  noBehaviourGlobs:\n    - "**/*.md"\n';
	const own = fwRepo({ 'boards/cyd/main.c': 'x\n', 'notes.md': 'n\n' }, { qaYaml: yaml });
	assert.ok(knownProfiles(own).includes('firmware'));
	assert.ok(knownProfiles(own).includes('web'), 'the shipped profiles stay usable beside the repository ones');
	assert.deepEqual(firmwareGlobsFor(own, 'web'), ['boards/**']);
	assert.deepEqual(firmwareChanges(own, 'firmware', 'origin/develop'), ['boards/cyd/main.c']);
	assert.equal(start({ root: own, key: 'FW-1', profile: 'firmware' }).profile, 'firmware');
	// a firmware change is not documentation: mark-na is refused under the firmware profile
	refused(
		() => markNa({ root: own, key: 'FW-1', profile: 'firmware', reason: 'only a board file', base: 'origin/develop' }),
		/can alter behaviour/,
	);
});

test('a qa.yaml without the firmware profile still treats the default firmware globs as firmware', () => {
	const root = fwRepo(
		{ 'main/sdkconfig.defaults': 'CONFIG_X=y\n' },
		{ qaYaml: 'service:\n  runner: probe\n  noBehaviourGlobs:\n    - "**/*.md"\n' },
	);
	assert.deepEqual(firmwareGlobsFor(root, 'service'), FIRMWARE_GLOBS);
	assert.deepEqual(firmwareChanges(root, 'service', 'origin/develop'), ['main/sdkconfig.defaults']);
	// a base that cannot be read takes every tracked file as changed, so a firmware repository stays one
	assert.ok(firmwareChanges(root, 'service', 'origin/no-such').includes('main/sdkconfig.defaults'));
});

test('serial verdict: pass, missing and forbidden lines, every crash signature, resets and timeouts', () => {
	const lines = fwCaseLines(FW_CASE);
	assert.equal(serialVerdict(GOOD, lines).verdict, 'pass');
	assert.equal(serialVerdict(GOOD, { ...lines, exitCode: 0 }).verdict, 'pass');
	assert.equal(serialVerdict(GOOD, lines).resets, 1, 'one boot line is the normal first boot');

	const missing = serialVerdict(`${BOOT}I (320) screen_link: ready\n`, lines);
	assert.equal(missing.verdict, 'fail');
	assert.deepEqual(missing.missing, ['pong 1']);
	assert.match(missing.reasons.join(), /expected line missing: pong 1/);

	const forbidden = serialVerdict(`${GOOD}E (400) screen_link: decode mismatch at 3\n`, lines);
	assert.equal(forbidden.verdict, 'fail');
	assert.deepEqual(forbidden.forbidden, ['decode mismatch']);

	for (const [name, line] of [
		['Guru Meditation', "Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled."],
		['abort()', 'abort() was called at PC 0x40081234 on core 0'],
		['Backtrace', 'Backtrace: 0x400d1234:0x3ffb1230 0x400d5678:0x3ffb1250'],
		['CPU halted', 'CPU halted.'],
	]) {
		const v = serialVerdict(`${GOOD}${line}\n`, lines);
		assert.equal(v.verdict, 'fail', name);
		assert.deepEqual(
			v.crashes.map((c) => c.signature),
			[name],
			name,
		);
	}
	const loop = serialVerdict(`${GOOD}rst:0xc (SW_CPU_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\n${GOOD}`, lines);
	assert.equal(loop.verdict, 'fail');
	assert.equal(loop.resets, 3);
	assert.match(loop.reasons.join(), /repeated rst:/);

	for (const code of [124, 42]) {
		const t = serialVerdict(`${BOOT}I (320) screen_link: ready\n`, { ...lines, exitCode: code });
		assert.equal(t.verdict, 'timeout', `exit ${code}`);
		assert.match(t.reasons.join(), new RegExp(`exit ${code}`));
	}
	assert.equal(serialVerdict(`${GOOD}pexpect.exceptions.TIMEOUT: Not found "pong 2"\n`, lines).verdict, 'timeout');
	assert.equal(serialVerdict(`${GOOD}Guru Meditation Error\n`, { ...lines, exitCode: 124 }).verdict, 'fail', 'a crash beats a timeout');
	assert.equal(serialVerdict(GOOD, { ...lines, exitCode: 1 }).verdict, 'fail', 'a capture that exited non-zero did not pass');
});

test('a fw case passes on a serial log whose verdict is pass, and the run verifies', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	const r = pass(root, m.run, { serial: file(root, 'ping.log', GOOD), exitCode: '0' });
	assert.equal(r.evidence.type, 'serial');
	assert.equal(r.evidence.verdict, 'pass');
	assert.equal(r.evidence.ok, true);
	assert.match(fs.readFileSync(path.join(root, r.evidence.file), 'utf8'), /screen_link: ready/);
	record({ root, run: m.run, caseSlug: 'link-job.worker', status: 'fail', assertion: 'not walked: the firmware case covers it', ...base });
	const d = done({ root, run: m.run });
	assert.equal(d.verdict, 'fail');
	assert.deepEqual(d.caseSummary.fw, { total: 1, passed: 1, failed: 0 });
});

test('a fw case does not pass on a failed, crashed or timed-out serial log, and records it as a fail', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	refused(
		() => pass(root, m.run, { serial: file(root, 'a.log', `${GOOD}Guru Meditation Error: Core 0 panic'ed\n`) }),
		/all its serial, JUnit and size evidence passed.*fail, crash signature Guru Meditation/,
	);
	refused(
		() => pass(root, m.run, { serial: file(root, 'b.log', `${BOOT}I (320) screen_link: ready\n`), exitCode: '124', step: 2 }),
		/timeout, the capture ran out of time/,
	);
	// the crashed capture stays on record for this run: a later clean log does not pass the case
	refused(
		() => pass(root, m.run, { serial: file(root, 'c.log', `${GOOD}I (900) app: idle\n`), step: 3 }),
		/all its serial, JUnit and size evidence passed/,
	);
	const f = record({
		root,
		run: m.run,
		caseSlug: 'ping.fw',
		status: 'fail',
		assertion: 'the firmware panicked after the ping',
		serial: file(root, 'd.log', `${GOOD}abort() was called at PC 0x400d1\n`),
		step: 4,
		...base,
	});
	assert.equal(f.case.status, 'fail');
	assert.equal(f.evidence.verdict, 'fail');
});

test('serial evidence: only for a fw case, fresh, not empty, and the case must name what it expects', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	refused(() => pass(root, m.run, {}), /at least one serial log \(--serial\) or JUnit report \(--junit\)/);
	refused(() => pass(root, m.run, { serial: file(root, 'e.log', '  \n') }), /serial log is empty/);
	refused(() => pass(root, m.run, { serial: file(root, 'n.log', GOOD), exitCode: 'x' }), /--exit-code is a whole number/);
	refused(() => pass(root, m.run, { exitCode: '0' }), /--exit-code is the exit status/);
	const old = file(root, 'old.log', GOOD);
	fs.utimesSync(old, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
	refused(() => pass(root, m.run, { serial: old }), /predates this run/);
	refused(
		() =>
			record({
				root,
				run: m.run,
				caseSlug: 'link-job.worker',
				status: 'fail',
				assertion: 'serial on a worker case',
				serial: file(root, 'w.log', GOOD),
				...base,
			}),
		/serial and JUnit evidence belong to a \.fw\.md case/,
	);

	const bare = fwRepo();
	fs.writeFileSync(path.join(bare, '.factory/qa/cases/FW-1/ping.fw.md'), '# ping\n\nRun the tests.\n');
	g(bare, 'commit', '-qam', 'no expect lines');
	const m2 = start({ root: bare, key: 'FW-1', profile: 'firmware' });
	refused(() => pass(bare, m2.run, { serial: file(bare, 'p.log', GOOD) }), /names no line under "## Expect"/);
});

test('junit evidence: passing tests pass a fw case, failures fail it, an empty or cut report is not evidence', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	refused(() => pass(root, m.run, { junit: file(root, 'empty.xml', '') }), /JUnit report is not evidence/);
	refused(() => pass(root, m.run, { junit: file(root, 'cut.xml', junitXml().slice(0, 120)) }), /JUnit report is not evidence/);
	refused(
		() => pass(root, m.run, { junit: file(root, 'none.xml', '<testsuites><testsuite name="p" tests="0"></testsuite></testsuites>') }),
		/no test cases/,
	);
	refused(
		() => pass(root, m.run, { junit: file(root, 'f.xml', junitXml({ failures: 1 })) }),
		/all its serial, JUnit and size evidence passed.*1 failed/,
	);

	const ok = fwRepo();
	const m2 = start({ root: ok, key: 'FW-1', profile: 'firmware' });
	const r = pass(ok, m2.run, { junit: file(ok, 'ok.xml', junitXml()), serial: file(ok, 'ok.log', GOOD) });
	assert.deepEqual(
		r.evidenceAdded.map((e) => e.type),
		['serial', 'junit'],
	);
	const j = JSON.parse(fs.readFileSync(path.join(ok, '.dev-factory/qa', `run-${m2.run}.json`), 'utf8')).evidence.find((e) => e.type === 'junit');
	assert.equal(j.ok, true);
	assert.equal(j.totals.tests, 2);

	const err = fwRepo();
	const m3 = start({ root: err, key: 'FW-1', profile: 'firmware' });
	refused(() => pass(err, m3.run, { junit: file(err, 'e.xml', junitXml({ errors: 1 })) }), /1 errors/);
});

test('worker evidence is refused while the diff touches firmware, and still accepted when it does not', () => {
	const worker = { caseSlug: 'link-job.worker', status: 'pass', assertion: 'the link job wrote its counters', kind: 'worker', ...base };
	const buildLog = 'idf.py build: Project build complete. To flash, run idf.py flash\n'.repeat(3);
	for (const changed of ['firmware/main/app.c', 'main/sdkconfig', 'platformio.ini', 'boards/a/partitions.csv']) {
		const root = fwRepo({ [changed]: 'x\n' });
		const m = start({ root, key: 'FW-1', profile: 'service' });
		refused(
			() => record({ root, run: m.run, ...worker, evidenceFile: file(root, 'build.log', buildLog) }),
			new RegExp(`diff changes firmware \\(${changed.replace(/\./g, '\\.')}\\).*worker evidence does not count.*--serial.*--junit`),
		);
		// nor does a worker case pass on anything else, such as a picture of a terminal
		refused(() => record({ root, run: m.run, ...worker, kind: undefined }), /worker evidence does not count/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.dev-factory/qa', `run-${m.run}.json`), 'utf8')).evidence.length, 0);
	}
	const root = fwRepo({ 'services/api/job.js': 'module.exports = 1;\n' });
	const m = start({ root, key: 'FW-1', profile: 'service' });
	const r = record({ root, run: m.run, ...worker, evidenceFile: file(root, 'out.txt', 'counters written: frames=6 dropped=1 crc_errors=1\n') });
	assert.equal(r.evidence.type, 'worker');
});

test('the CLI records serial and junit evidence with --serial, --exit-code and --junit', () => {
	const root = fwRepo();
	const env = { ...process.env, DF_BASE_REF: 'origin/develop' };
	const run = (...a) => spawnSync(process.execPath, [QA, ...a, '--worktree', root], { encoding: 'utf8', env });
	const s = run('start', '--key', 'FW-1', '--profile', 'firmware');
	assert.equal(s.status, 0, s.stderr);
	const n = String(JSON.parse(s.stdout).run);
	const r = run(
		'record',
		'--run',
		n,
		'--case',
		'ping.fw',
		'--status',
		'pass',
		'--assertion',
		'the link answered the ping',
		'--serial',
		file(root, 's.log', `${BOOT}I (320) screen_link: ready\n`),
		'--exit-code',
		'42',
	);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /timeout/);
	const ok = run(
		'record',
		'--run',
		n,
		'--case',
		'ping.fw',
		'--status',
		'pass',
		'--assertion',
		'the link answered the ping',
		'--junit',
		file(root, 'j.xml', junitXml()),
		'--step',
		'2',
	);
	assert.equal(ok.status, 1, 'the timed-out capture of this run still counts against the case');
	assert.match(ok.stderr, /all its serial, JUnit and size evidence passed/);
});

test('a firmware run verifies only with intact evidence', () => {
	const root = fwRepo();
	fs.rmSync(path.join(root, '.factory/qa/cases/FW-1/link-job.worker.md'));
	g(root, 'commit', '-qam', 'one case');
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	const r = pass(root, m.run, { serial: file(root, 'v.log', GOOD), junit: file(root, 'v.xml', junitXml()) });
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
	const head = g(root, 'rev-parse', 'HEAD');
	assert.equal(verify({ root, head, run: m.run }).ok, true);
	// the ticket summary attaches both and quotes them, as it does a worker's output
	const listing = listEvidence({ root, run: m.run });
	assert.deepEqual(listing.attach.map((a) => a.type).sort(), ['junit', 'serial']);
	const text = summaryText({ root, run: m.run, listing, digest: null });
	assert.match(text, /ping\.fw-1\.serial\.txt:\n[\s\S]*screen_link: ready/);
	assert.match(text, /ping\.fw-1\.junit\.xml:\n<\?xml/);
	fs.appendFileSync(path.join(root, r.evidence.file), 'I (999) app: pong 1\n');
	refused(() => verify({ root, head, run: m.run }), /changed since recorded/);
});
