// The verdicts of the flasher's walks on a board, and what tells a bench problem from a firmware one. Pure functions and the reads of
// the files flasher.mjs keeps; no import of qa.mjs, which imports this file.
//
// A walk on a board ends in one of four verdicts: pass, fail, timeout or infra_error. infra_error is the bench failing, not the
// firmware: no board on the port, the port busy or gone, the lock lost, esptool unable to reach the chip, the host tools missing. The
// firmware never ran, so the walk says nothing about the change: it is never recorded as a failed QA case, so it spends none of the
// ticket's fix budget (caps.maxQaFixAttempts counts failed QA runs), and after caps.maxInfraErrors of them the task is blocked for a
// person as a bench problem rather than handed back to the builder as a code problem.
//
// Files, in <worktree>/.dev-factory/hil/ (run state: only flasher.mjs writes them):
//   cases.json      the walk in progress: { head, cases: { <slug>: { verdict, log, exitCode, reasons, at } } }
//   verdicts.json   every finished walk, oldest first: [{ head, verdict, log, summary, cases, at }]
import fs from 'node:fs';
import path from 'node:path';

export const VERDICTS = ['pass', 'fail', 'timeout', 'infra_error'];

// What esptool, pyserial and pytest-embedded print when the bench, not the firmware, failed. Matched only before the firmware ran:
// once it has booted, a lost port can be the firmware resetting the chip, and the serial verdict judges that.
export const BENCH_SIGNATURES = [
	['esptool could not connect', /Failed to connect to (ESP|Espressif)/i],
	['no serial data', /No serial data received/i],
	['chip stopped responding', /chip stopped responding/i],
	['wrong boot mode', /Wrong boot mode detected/i],
	['esptool lost the link', /Timed out waiting for packet (header|content)|Invalid head of packet|Packet content transfer stopped/i],
	['port could not be opened', /could not open port|Could not exclusively lock port/i],
	['port busy', /\[Errno 16\]|Resource busy/i],
	['port missing', /No such file or directory: '\/dev\/|(serial )?port [^\n]* (not found|does not exist)|No serial ports? (were )?found/i],
	['port went away', /device reports readiness to read but returned no data|device disconnected or multiple access on port/i],
	['host tools missing', /No module named '?(pytest|esptool|pytest_embedded)|unrecognized arguments: [^\n]*--(target|port|embedded-services)/i],
];
// The firmware has run once esptool hands the chip back (it resets it into the app) or an ESP-IDF log line appears: `I (312) boot: ...`.
const FIRMWARE_RAN = [/Hard resetting via RTS pin|Leaving\.\.\.\s*$/m, /\b[IWE] \(\d+\) [\w-]+:/];

// -> { signature, line } when the capture shows the bench failing before the firmware ran, else null. exitCode 127 (the program could
// not be started) is a missing host tool too.
export function benchProblem(text, { exitCode = null } = {}) {
	const lines = String(text ?? '').split(/\r?\n/);
	const ran = lines.findIndex((l) => FIRMWARE_RAN.some((re) => re.test(l)));
	const before = ran < 0 ? lines : lines.slice(0, ran);
	for (const l of before) for (const [signature, re] of BENCH_SIGNATURES) if (re.test(l)) return { signature, line: l.trim().slice(0, 200) };
	if (Number(exitCode) === 127 && ran < 0) return { signature: 'host tools missing', line: `exit ${exitCode}: the program could not be started` };
	return null;
}

// The verdict of one walk from its cases' verdicts: a bench problem in any case makes the walk infra_error (the cases after it never
// ran, so the walk proves nothing either way); then a failure, then a timeout; pass only when every case passed and there was one.
export function stageVerdict(verdicts) {
	const list = [...verdicts];
	if (!list.length) return 'infra_error';
	for (const v of ['infra_error', 'fail', 'timeout']) if (list.includes(v)) return v;
	return list.every((v) => v === 'pass') ? 'pass' : 'fail';
}

export const hilDir = (root) => path.join(root, '.dev-factory', 'hil');
const readJson = (f, fallback) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return fallback;
	}
};
export const readVerdicts = (root) => {
	const v = readJson(path.join(hilDir(root), 'verdicts.json'), []);
	return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && VERDICTS.includes(x.verdict)) : [];
};
export const readCases = (root) => {
	const c = readJson(path.join(hilDir(root), 'cases.json'), null);
	return c && typeof c === 'object' && c.cases && typeof c.cases === 'object' ? c : null;
};
// How many walks have finished: the stop gate and the scheduler's wait compare it with run.json hilBefore, as debugBefore is for the
// debugger's rounds.
export const verdictCount = (root) => readVerdicts(root).length;

// The infra_error walks that count against caps.maxInfraErrors: those after `since` (run.json qaSince, written when the scheduler takes
// the run up again after a person cleared a block, so a fixed bench starts a fresh count).
export function infraErrors(root, since = null) {
	const from = Date.parse(since);
	return readVerdicts(root).filter((v) => v.verdict === 'infra_error' && (!Number.isFinite(from) || Date.parse(v.at) >= from)).length;
}
