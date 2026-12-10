// Debug records and budgets for one ticket worktree. No database: records live in
// .dev-factory/debug/NNN.json and are written only through qa.mjs debug. Pure of process state
// except for the explicit `runLoop`, which executes one command under the debugger's shell rules.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readVerdicts } from './flash-verdict.mjs';
import { evaluate } from './guard-lib.mjs';
import { scrubFindings } from './scrub-lib.mjs';

export const TRIGGERS = ['triage', 'unstick', 'validate'];
// device: the aggregates device-telemetry.mjs read from a device source (crash and reboot rates of a fleet)
export const EVIDENCE_KINDS = ['sentry', 'axiom', 'device', 'log', 'test'];
export const MIN_ROOT_CAUSE_CHARS = 40;
export const DEFAULT_MAX_CAPTURE_REQUESTS = 2;

export class DebugError extends Error {}

const dirOf = (root) => path.join(root, '.dev-factory', 'debug');
const fileOf = (root, id) => path.join(dirOf(root), `${String(id).padStart(3, '0')}.json`);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
// The debugger's one request for a capture from the board: .dev-factory/debug/capture.json, written only by qa.mjs debug request-capture
// (the shell guard refuses every write under .dev-factory/debug/). It never holds "status": "recorded", which the scheduler's wait counts.
export const captureFile = (root) => path.join(dirOf(root), 'capture.json');

export function listRecords(root) {
	const d = dirOf(root);
	if (!fs.existsSync(d)) return [];
	return fs
		.readdirSync(d)
		.filter((f) => /^\d+\.json$/.test(f))
		.sort()
		.map((f) => read(path.join(d, f)));
}

// First lines that look like errors, with numbers, hex and quoted values normalised so the same
// failure fingerprints the same across runs.
export function fingerprint(command, output) {
	const lines = output
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => /error|fail|exception|timeout|refused|cannot|not found|denied|expected/i.test(l))
		.slice(0, 5)
		.map((l) =>
			l
				.toLowerCase()
				.replace(/0x[0-9a-f]+|\b[0-9a-f]{8,}\b/g, 'H')
				.replace(/\d+/g, 'N')
				.replace(/(["'`]).*?\1/g, 'Q')
				.replace(/\s+/g, ' '),
		);
	return createHash('sha1')
		.update(command.trim() + '\n' + lines.join('\n'))
		.digest('hex');
}

export function status(root, { maxDebugRounds = 2 } = {}) {
	const recs = listRecords(root).filter((r) => r.trigger !== 'validate');
	const open = recs.filter((r) => r.status === 'open');
	return {
		rounds: recs.length,
		budgetLeft: Math.max(0, maxDebugRounds - recs.length),
		open: open.map((r) => r.id),
		recorded: recs.filter((r) => r.status === 'recorded').length,
		recordedAll: listRecords(root).filter((r) => r.status === 'recorded').length,
		openAll: listRecords(root)
			.filter((r) => r.status === 'open')
			.map((r) => r.id),
		hasRootCause: recs.some((r) => r.status === 'recorded' && r.trigger !== 'validate'),
		fingerprints: recs.map((r) => r.fingerprint),
		capture: captureState(root),
		capturePending: !!pendingCapture(root),
	};
}

// ---- a capture from the board ----
//
// The debugger never opens a serial port or touches a board: only the flasher, holding the board's lock, does. For a bug that shows only on
// the device, with no stored log and no simulator that reproduces it, the debugger asks for a capture instead: it names existing .fw.md
// cases of the task, the scheduler dispatches the flasher in capture mode to walk just those cases on the board (run.json hilMode
// "capture"), and the debugger is dispatched again into the same round with the logs. A capture is evidence for the round, not QA of the
// task: no QA run is started for it, so it spends nothing of caps.maxQaFixAttempts, and the minutes it waited on the board are not
// charged to the round's debug.debugMinutes. An infra_error capture counts toward caps.maxInfraErrors like any walk on the board.

const readJsonOr = (f, fallback) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return fallback;
	}
};

// The verdict flasher.mjs closed for a capture, or null while it has not.
const verdictFor = (root, id) => readVerdicts(root).find((v) => v.capture === id) ?? null;

// The capture request still waiting for the board, or null.
export function pendingCapture(root) {
	const c = readJsonOr(captureFile(root), null);
	if (!c || typeof c !== 'object' || !c.id || c.withdrawn) return null;
	return verdictFor(root, c.id) ? null : c;
}

// The last capture request and, once the board was walked, its verdict and the log of each case: what the debugger is given again.
export function captureState(root) {
	const c = readJsonOr(captureFile(root), null);
	if (!c || typeof c !== 'object' || !c.id) return null;
	const v = verdictFor(root, c.id);
	const out = { id: c.id, round: c.round, cases: c.cases, app: c.app, reason: c.reason, pending: !v && !c.withdrawn };
	if (c.withdrawn) out.withdrawn = true;
	if (v)
		Object.assign(out, {
			verdict: v.verdict,
			summary: v.summary,
			logs: Object.fromEntries(Object.entries(v.cases ?? {}).map(([slug, r]) => [slug, r.log])),
			capturedAt: v.at,
		});
	return out;
}

// Minutes the round waited on the board, which its debug.debugMinutes does not count.
function waitedMs(root, rec) {
	let ms = 0;
	for (const c of rec.captures ?? []) {
		const v = verdictFor(root, c.id);
		const from = Date.parse(c.requestedAt);
		const to = Date.parse(v?.at);
		if (Number.isFinite(from) && Number.isFinite(to) && to > from) ms += to - from;
	}
	return ms;
}

//   cases        the slugs asked for (link.fw), each an existing .fw.md case of the task
//   fwCases      the task's .fw.md case slugs, from qa.mjs listCaseFiles
//   envType      environment.type of the settings: only a hil project has a board to capture on
//   app          the firmware folder holding build/, relative to the worktree (the flasher flashes that build)
export function requestCapture({ root, id, cases, reason, app = '.', fwCases = [], envType = null, caps = {}, now = Date.now() }) {
	if (envType !== 'hil')
		throw new DebugError(
			`no board to capture on: environment.type is ${envType ?? 'unset'}, not hil, so the flasher has no board for this project; block the round with "needs a board: <what the capture would show>" for a person to run /dev-factory:hil-test`,
		);
	const rec = load(root, id);
	if (rec.status !== 'open') throw new DebugError(`round ${id} is already ${rec.status}`);
	if (rec.trigger === 'validate') throw new DebugError('a validate round reads telemetry after a merge; it has no board to capture on');
	const pending = pendingCapture(root);
	if (pending) throw new DebugError(`capture ${pending.id} is still waiting for the board: stop and let the scheduler walk it`);
	const max = caps.maxCaptureRequests ?? DEFAULT_MAX_CAPTURE_REQUESTS;
	const made = (rec.captures ?? []).length;
	if (made >= max)
		throw new DebugError(
			`capture budget spent: ${made} of ${max} captures asked for in round ${id} (debug.maxCaptureRequests); conclude with qa.mjs debug record or block`,
		);
	const list = [...new Set((Array.isArray(cases) ? cases : [cases]).filter(Boolean))];
	if (!list.length) throw new DebugError('request-capture needs --case SLUG, an existing .fw.md case of the task (repeat it for more)');
	const unknown = list.filter((s) => !fwCases.includes(s));
	if (unknown.length)
		throw new DebugError(
			`not a .fw.md case of the task: ${unknown.join(', ')} (there are: ${fwCases.join(', ') || 'none'}); a capture walks only cases already written, which the debugger cannot write`,
		);
	if (!reason || !reason.trim()) throw new DebugError('request-capture needs --reason: what the capture should show');
	if (typeof app !== 'string' || !app || path.isAbsolute(app) || path.normalize(app).startsWith('..'))
		throw new DebugError('--app is the firmware folder relative to the worktree');
	if (!fs.existsSync(path.join(root, app, 'build', 'flasher_args.json')))
		throw new DebugError(
			`no ESP-IDF build to flash at ${path.join(app, 'build')} (flasher_args.json): build it first in the toolchain container through qa.mjs debug run, then ask again`,
		);
	const c = { id: `${id}-${made + 1}`, round: id, cases: list, app, reason: reason.trim(), requestedAt: new Date(now).toISOString() };
	rec.captures = [...(rec.captures ?? []), c];
	fs.writeFileSync(fileOf(root, id), JSON.stringify(rec, null, 2) + '\n');
	fs.writeFileSync(captureFile(root), JSON.stringify({ ...c, status: 'requested' }, null, 2) + '\n');
	return { ...c, left: max - made - 1 };
}

// A round recorded while its capture was still waiting has no use for it: the request is withdrawn, so the scheduler does not walk it.
function withdrawCapture(root, id) {
	const c = pendingCapture(root);
	if (c && c.round === id) fs.writeFileSync(captureFile(root), JSON.stringify({ ...c, status: 'withdrawn', withdrawn: true }, null, 2) + '\n');
}

export function open({ root, trigger, command, output = '', caps = {}, now = Date.now() }) {
	if (!TRIGGERS.includes(trigger)) throw new DebugError(`--trigger must be one of ${TRIGGERS.join(', ')}`);
	if (!command || !command.trim()) throw new DebugError('open needs --command, the command that fails');
	const max = caps.maxDebugRounds ?? 2;
	const all = listRecords(root);
	const counted = all.filter((r) => r.trigger !== 'validate');
	if (trigger !== 'validate' && counted.length >= max)
		throw new DebugError(`debug budget spent: ${counted.length} of ${max} rounds used; block the ticket for a person`);
	const fp = fingerprint(command, output);
	const same = all.find((r) => r.fingerprint === fp && r.trigger !== 'validate');
	if (same && trigger !== 'validate')
		throw new DebugError(
			`the same failure was already investigated in round ${same.id} (fingerprint ${fp.slice(0, 12)}); block the ticket for a person`,
		);
	const id = all.length + 1;
	const rec = { id, trigger, command: command.trim(), fingerprint: fp, status: 'open', openedAt: new Date(now).toISOString(), loops: [] };
	fs.mkdirSync(dirOf(root), { recursive: true });
	fs.writeFileSync(fileOf(root, id), JSON.stringify(rec, null, 2) + '\n');
	return rec;
}

// Runs one command under the debugger's own shell rules and stores the command and exit code it observed.
export function runLoop({ root, id, command, branch }) {
	const rec = load(root, id);
	if (rec.status !== 'open') throw new DebugError(`round ${id} is already ${rec.status}`);
	const verdict = evaluate(command, { role: 'debugger', branch });
	if (verdict.deny) throw new DebugError(verdict.reason);
	const r = spawnSync('bash', ['-c', command], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
	const exitCode = r.status ?? (r.signal ? 124 : 1);
	rec.loops.push({ command, exitCode, at: new Date().toISOString() });
	fs.writeFileSync(fileOf(root, id), JSON.stringify(rec, null, 2) + '\n');
	return { exitCode, stdout: (r.stdout || '').slice(-4000), stderr: (r.stderr || '').slice(-2000) };
}

function load(root, id) {
	const f = fileOf(root, id);
	if (!fs.existsSync(f)) throw new DebugError(`no debug round ${id}`);
	return read(f);
}

export function record({ root, id, loop, rootCause, evidence, fixPlan, validationPlan, caps = {}, scrubPatterns = [], now = Date.now() }) {
	const rec = load(root, id);
	if (rec.status !== 'open') throw new DebugError(`round ${id} is already ${rec.status}`);
	const minutes = caps.debugMinutes ?? 20;
	if (now - Date.parse(rec.openedAt) - waitedMs(root, rec) > minutes * 60000)
		throw new DebugError(`round ${id} is past its ${minutes} minute budget; block the ticket for a person`);
	const ran = rec.loops.find((l) => l.command === loop);
	if (!loop || !ran) throw new DebugError('--loop must be a command run through qa.mjs debug run in this round');
	if (!rootCause || rootCause.trim().length < MIN_ROOT_CAUSE_CHARS)
		throw new DebugError(`root cause needs at least ${MIN_ROOT_CAUSE_CHARS} characters`);
	if (!fixPlan || !fixPlan.trim()) throw new DebugError('--fix-plan is required');
	let ev;
	try {
		ev = typeof evidence === 'string' ? JSON.parse(evidence) : evidence;
	} catch {
		throw new DebugError('--evidence must be a JSON array');
	}
	if (!Array.isArray(ev) || !ev.length) throw new DebugError('at least one evidence item is required');
	for (const e of ev) {
		if (!EVIDENCE_KINDS.includes(e?.kind) || !e.ref || !e.summary)
			throw new DebugError(`evidence needs kind (${EVIDENCE_KINDS.join('|')}), ref and summary`);
	}
	const text = JSON.stringify({ rootCause, fixPlan, validationPlan, ev });
	const leaks = scrubFindings(text.replace(/\\n/g, '\n'), scrubPatterns);
	if (leaks.length) throw new DebugError(`record holds raw data (${leaks[0].rule}); store ids and aggregate counts only`);
	Object.assign(rec, {
		status: 'recorded',
		loop: { command: ran.command, exitCode: ran.exitCode },
		rootCause: rootCause.trim(),
		evidence: ev,
		fixPlan: fixPlan.trim(),
		validationPlan: validationPlan?.trim() || null,
		recordedAt: new Date(now).toISOString(),
	});
	fs.writeFileSync(fileOf(root, id), JSON.stringify(rec, null, 2) + '\n');
	withdrawCapture(root, id);
	return rec;
}

// The debugger's way to give up: blocked.json is what the scheduler and the stop gate read.
export function block({ root, reason }) {
	if (!reason || !reason.trim()) throw new DebugError('block needs --reason');
	const f = path.join(root, '.dev-factory', 'blocked.json');
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(
		f,
		JSON.stringify(
			{ reason: reason.trim(), decision: 'a person must reproduce or decide; the debugger could not establish a root cause' },
			null,
			2,
		) + '\n',
	);
	return { blocked: true };
}
