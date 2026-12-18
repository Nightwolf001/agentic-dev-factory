// The flasher's one way to a board of the bench (environment.type hil). It flashes the build the builder made and walks a fw case on
// the board this worktree holds, with pytest-embedded on this machine, and answers with a short verdict, never the raw stream: the
// serial output goes to a log file under .dev-factory/fw/ and the verdict names it.
//
//   flasher.mjs case --worktree W --case SLUG --test PATH [--app DIR] [--build-dir DIR] [-k EXPR] [--seconds N]
//                    one .fw.md case of the run's task: the pytest-embedded test PATH (in the worktree) on the board, judged against
//                    the case's Expect and Fail lines. Prints {verdict, log, junit, exitCode, summary}
//   flasher.mjs flash --worktree W [--app DIR] [--build-dir DIR] [--seconds N]
//                    flash the build and check that it boots to app_main (scripts/fw/test_boot.py). Prints the same
//   flasher.mjs verdict --worktree W   close the walk: {verdict, log, summary}, appended to .dev-factory/hil/verdicts.json
//   flasher.mjs status --worktree W    {verdicts, last, infraErrors, maxInfraErrors, board}: what the scheduler reads after a walk
//   flasher.mjs judge --worktree W --case SLUG --log FILE [--exit-code N] [--key KEY]   read-only: the verdict of a capture made
//                    elsewhere (a qemu or Wokwi run of /dev-factory:sim-verify) against the case, {verdict, summary}; writes nothing
//   flasher.mjs block --worktree W --reason TEXT [--decision TEXT]   write .dev-factory/blocked.json for the flasher, which has no editor
//
// Capture mode (run.json hilMode "capture", which only the scheduler writes): the debugger asked for a capture of some fw cases with
// qa.mjs debug request-capture (.dev-factory/debug/capture.json), because the bug shows only on the device. case walks only the cases the
// request names, its logs go to .dev-factory/fw/capture-<id>-<slug>.log so the task's own walk logs stay, --app defaults to the request's,
// flash is refused, and verdict closes the walk once every requested case ran, with the request's id in the verdict (capture). The
// verdicts, the lock and the recovery ladder are the same, and an infra_error counts toward caps.maxInfraErrors, but a capture is
// evidence for the debugger, not QA of the task: qa.mjs start refuses in a capture walk, so it spends nothing of caps.maxQaFixAttempts.
//
// Why on this machine and not in the toolchain container: Docker Desktop and OrbStack on macOS cannot pass a USB serial device into a
// Linux container. The other way, esptool's RFC2217 server on this machine with the container connecting to it, keeps a server open
// on a TCP port of every interface for as long as the walk lasts, reachable by any container and by the network unless a firewall
// stops it, and an unattended agent would have to start and stop it. Here each run is one bounded process: the port comes from the
// lock folder (never from the agent, a file the run wrote or a project setting), the run is killed at its time limit, and nothing is
// left listening. The host needs Python with esptool, pytest-embedded-serial-esp and pytest-embedded-idf (environment.hil.python);
// flashing a finished build needs no ESP-IDF toolchain. ESP-IDF builds only: a PlatformIO build has no flasher_args.json to flash from.
//
// A bench problem a reset can cure (esptool could not connect, the chip stopped answering, the board's port went away) first climbs the
// recovery ladder (scripts/recovery.mjs) for the held board, once per case. When the board answers again the case is run once more,
// and that retry is part of the same attempt: one case result, one walk, one infra_error at most. When the ladder fails, the board is
// taken offline and its lock released, and the case is infra_error. The ladder's rungs are in .dev-factory/fw/<slug>.recovery.log and
// the verdict's recovery field; the case log keeps only the capture the verdict was judged on, so qa.mjs judges the same stream.
//
// Every command but status refuses in a worktree whose run.json names another role than flasher, and the shell guard refuses it to
// every factory role but the flasher. Flashing is refused for a build that enables Secure Boot or Flash Encryption, as the guard does.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseScope, fwCaseLines, listCaseFiles, casesDirFor, serialVerdict } from '../bin/qa.mjs';
import { heldBoard, identifyBoard } from './boards.mjs';
import { firmwareProject, get, load, projectConfig } from './config.mjs';
import { SECURE_WHY, enablesSecurity } from './firmware-guard.mjs';
import { pendingCapture } from './debug-lib.mjs';
import { benchProblem, hilDir, infraErrors, readCases, readVerdicts, stageVerdict } from './flash-verdict.mjs';
import { isMain } from './is-main.mjs';
import { notifyOn, recoverBoard, recoverable } from './recovery.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BOOT_TEST = path.join(HERE, 'fw', 'test_boot.py');
export const DEFAULT_SECONDS = 600;
export const MAX_SECONDS = 3600;
const MAX_LOG_BYTES = 16 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

export class FlasherError extends Error {}

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};
const writeJson = (f, v) => {
	fs.mkdirSync(path.dirname(f), { recursive: true });
	const tmp = `${f}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
	fs.renameSync(tmp, f);
};
const headOf = (root) => {
	const r = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : null;
};
const summarise = (reasons) => {
	const t = reasons.join('; ');
	return t.length > 300 ? `${t.slice(0, 297)}...` : t;
};

// The run in the worktree, which must be the flasher's when there is one: a person's own worktree with no run.json may use it too.
function ownRun(root) {
	if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) throw new FlasherError('needs --worktree, an absolute path to a worktree');
	const run = readJson(path.join(root, '.dev-factory', 'run.json'));
	if (run?.role && run.role !== 'flasher')
		throw new FlasherError(`the run in ${root} is for the ${run.role} role: the board is run only in a flasher's run`);
	return run ?? {};
}

// A path the caller gives, kept inside the worktree.
function inside(root, rel, what) {
	if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) throw new FlasherError(`${what} is a path relative to the worktree`);
	const abs = path.resolve(root, rel);
	if (abs !== root && !abs.startsWith(root + path.sep)) throw new FlasherError(`${what} must stay inside the worktree`);
	return abs;
}

// The verdict of one capture: infra_error when the bench failed before the firmware ran, else the serial verdict (pass, fail or
// timeout) against the case's lines, with the exit status.
export function classifyCapture(text, { exitCode = null, expect = [], fail = [], heapMinFree = null, heapOff = null } = {}) {
	const bench = benchProblem(text, { exitCode });
	if (bench) return { verdict: 'infra_error', reasons: [`bench problem (${bench.signature}): ${bench.line}`] };
	const v = serialVerdict(text, { expect, fail, exitCode, heapMinFree, heapOff });
	return { verdict: v.verdict, reasons: v.reasons };
}

// Records one case's result in the walk in progress, starting a new walk when the head moved.
function remember(root, head, slug, result) {
	const file = path.join(hilDir(root), 'cases.json');
	const cur = readCases(root);
	const walk = cur && cur.head === head ? cur : { head, cases: {} };
	walk.cases[slug] = { ...result, at: new Date().toISOString() };
	writeJson(file, walk);
}

// The settings of the firmware project --app names in a mixed repository (environment.firmware), whose heap limit is its own; the
// repository's settings for any other app folder
const projectSettings = (cfg, app) => {
	const p = app ? firmwareProject(cfg, app) : null;
	return p ? projectConfig(cfg, p) : cfg;
};

// Flashes and runs one pytest-embedded test on the held board. run: injectable spawnSync for tests.
export function walk({
	root,
	slug,
	logName = slug,
	test,
	app = '.',
	buildDir = 'build',
	k = null,
	seconds = DEFAULT_SECONDS,
	expect = [],
	fail = [],
	heapOff = null,
	board,
	cfg = load(undefined, { from: root }),
	run = spawnSync,
	portExists = fs.existsSync,
	recover = recoverBoard,
}) {
	const head = headOf(root);
	if (!head) throw new FlasherError(`${root} is not a git worktree`);
	const fwDir = path.join(root, '.dev-factory', 'fw');
	fs.mkdirSync(fwDir, { recursive: true });
	const log = path.join(fwDir, `${logName}.log`);
	const junit = path.join(fwDir, `${logName}.xml`);
	const rel = (p) => path.relative(root, p);
	const recoveryLog = path.join(fwDir, `${logName}.recovery.log`);
	fs.rmSync(recoveryLog, { force: true });
	let recovery = null;
	const finish = (verdict, reasons, exitCode = null) => {
		const out = { verdict, log: rel(log), junit: fs.existsSync(junit) ? rel(junit) : null, exitCode, summary: summarise(reasons) };
		if (recovery) out.recovery = recovery;
		remember(root, head, slug, out);
		return out;
	};
	// the bench first: a board this worktree holds, on a port that is there
	if (!board) {
		fs.writeFileSync(log, 'flasher: this worktree holds no board of the bench (the lock was lost or never taken)\n');
		return finish('infra_error', ['bench problem (lock lost): this worktree holds no board; e2e-env.sh verify, then up, takes one']);
	}
	const appDir = inside(root, app, '--app');
	const buildAbs = path.resolve(appDir, buildDir);
	if (!buildAbs.startsWith(root + path.sep)) throw new FlasherError('--build-dir must stay inside the worktree');
	if (!fs.existsSync(path.join(buildAbs, 'flasher_args.json')))
		throw new FlasherError(`no ESP-IDF build at ${rel(buildAbs)} (flasher_args.json): the builder builds first, in the toolchain container`);
	for (const f of [path.join(appDir, 'sdkconfig'), path.join(buildAbs, 'config', 'sdkconfig.json')]) {
		let text = null;
		try {
			text = fs.readFileSync(f, 'utf8');
		} catch {
			/* not there */
		}
		if (enablesSecurity(text)) throw new FlasherError(SECURE_WHY);
	}
	const setting = get('environment.hil.python', { config: cfg }) || 'python3';
	const python = setting.startsWith('~/') ? path.join(os.homedir(), setting.slice(2)) : setting;
	const limit = Math.min(Math.max(Number(seconds) || DEFAULT_SECONDS, 10), MAX_SECONDS);
	// the ladder, at most once per case: -> the port to retry on, or null
	const tryRecover = (problem, seen) => {
		if (recovery || !recover) return null;
		const r = recover({
			worktree: root,
			problem,
			exec: (cmd, args, opts) => run(cmd, args, { encoding: 'utf8', killSignal: 'SIGKILL', ...opts }),
			python,
			notifyEnabled: notifyOn(cfg),
		});
		if (!r?.attempted) return null;
		recovery = {
			recovered: r.recovered,
			by: r.by ?? null,
			rungs: r.rungs ?? [],
			log: r.log,
			...(r.offline ? { offline: true, alerted: !!r.alerted } : {}),
		};
		const lines = r.rungs.map((x) => `${x.rung}: ${x.result}${x.probe ? `, probe ${x.probe}` : ''}`);
		fs.writeFileSync(
			recoveryLog,
			`${seen}\n[flasher: bench problem (${problem}); recovery ladder for ${board.id}]\n${lines.join('\n')}\n${r.recovered ? `recovered by ${r.by}: the case runs once more\n` : `not recovered: ${board.id} is offline and its lock released; ${r.alert ?? ''}\n`}[full log: ${r.log}]\n`,
		);
		recovery.evidence = rel(recoveryLog);
		return r.recovered ? r.port ?? board.port : null;
	};
	const failedRecovery = () =>
		recovery?.offline
			? `; recovery failed (${recovery.rungs.map((x) => `${x.rung} ${x.result}`).join(', ')}): ${board.id} is offline, see ${recovery.evidence}`
			: '';
	let port = board.port;
	if (!port || !portExists(port)) {
		const text = `flasher: board ${board.id} is not on ${port ?? 'any port'}\n`;
		const again = tryRecover('board missing', text);
		if (!again || !portExists(again)) {
			fs.writeFileSync(log, text);
			return finish('infra_error', [
				`bench problem (board missing): ${board.id} is not plugged in at ${port ?? 'a known port'}${failedRecovery()}`,
			]);
		}
		port = again;
	}
	const heapMinFree = get('qa.firmware.heapMinFreeBytes', { config: projectSettings(cfg, app) }) ?? null;
	const lines = { expect, fail, heapOff, heapMinFree: Number.isInteger(heapMinFree) ? heapMinFree : null };
	let { text, exitCode, notIt } = capture(port);
	const judge = () => (notIt ? { verdict: 'infra_error', reasons: [`bench problem ${notIt}`] } : classifyCapture(text, { exitCode, ...lines }));
	let c = judge();
	if (c.verdict === 'infra_error') {
		const bench = benchProblem(text, { exitCode });
		const again = recoverable(bench) ? tryRecover(bench.signature, text) : null;
		if (again) {
			({ text, exitCode, notIt } = capture(again));
			c = judge();
		}
	}
	fs.writeFileSync(log, text);
	const reasons = [...c.reasons];
	if (recovery?.recovered) reasons.push(`after recovery by ${recovery.by} (retried once, ${recovery.evidence})`);
	else if (c.verdict === 'infra_error' && reasons.length) reasons[reasons.length - 1] += failedRecovery();
	return finish(c.verdict, reasons, exitCode);

	// one pytest-embedded run on the board's port -> { text, exitCode, notIt }. A board registered by its USB location is known by its
	// MAC address, read first: the run flashes whatever is on the port, and the socket may hold another board by now (notIt says why
	// nothing was run).
	function capture(onPort) {
		if (board.mac) {
			const id = identifyBoard(board, onPort, { python, exec: run });
			if (id.state !== 'ok')
				return {
					text: id.output,
					exitCode: id.exitCode,
					notIt:
						id.state === 'wrong'
							? `(wrong board): the chip at ${onPort} has MAC address ${id.mac}, not ${board.mac} of ${board.id}`
							: `(board not identified): the MAC address of ${board.id} could not be read at ${onPort}`,
				};
		}
		const argv = [
			'-m',
			'pytest',
			test,
			'--target',
			board.chip,
			'--port',
			onPort,
			'--embedded-services',
			'esp,idf',
			'--app-path',
			appDir,
			'--build-dir',
			buildDir,
			'-s',
			'--junitxml',
			junit,
			...(k ? ['-k', k] : []),
		];
		fs.rmSync(junit, { force: true });
		const r = run(python, argv, { cwd: root, encoding: 'utf8', timeout: limit * 1000, killSignal: 'SIGKILL', maxBuffer: MAX_LOG_BYTES });
		let text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
		let exitCode = r.status;
		if (r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal)) {
			exitCode = 124;
			text += `\n[flasher: stopped after ${limit} s]\n`;
		} else if (r.error?.code === 'ENOENT') {
			exitCode = 127;
			text += `\n[flasher: ${python} could not be started: set environment.hil.python to a Python with pytest-embedded]\n`;
		}
		return { text, exitCode };
	}
}

// The cases a walk on the board covers: in a repository with a hil project, only that project's fw cases with a board target (the
// builder's container run covers host cases and the other firmware projects); with no split, every fw case of the task.
function walkScope(root, key) {
	const scope = caseScope({ root, key, lane: 'hil' });
	return (
		scope ??
		listCaseFiles(root, key)
			.filter((c) => c.kind === 'fw')
			.map((c) => c.slug)
	);
}

// The fw case of the run's task: its Expect and Fail lines. scoped: refuse a case outside the walk's scope (a capture walk and
// judge name their cases themselves).
function caseLines(root, key, slug, { scoped = false } = {}) {
	if (!key) throw new FlasherError('the worktree has no run.json key: the task whose cases these are');
	const kinds = listCaseFiles(root, key);
	const c = kinds.find((x) => x.slug === slug);
	if (!c || c.kind !== 'fw')
		throw new FlasherError(
			`${slug} is not a .fw.md case of ${key} (${
				kinds
					.filter((x) => x.kind === 'fw')
					.map((x) => x.slug)
					.join(', ') || 'none'
			})`,
		);
	if (scoped) {
		const scope = walkScope(root, key);
		if (!scope.includes(slug))
			throw new FlasherError(
				`${slug} is not walked on the board: the walk covers the board cases of the hil project (${scope.join(', ') || 'none'}); the builder's run covers the rest`,
			);
	}
	const text = fs.readFileSync(path.join(root, casesDirFor(root, key), key, `${slug}.md`), 'utf8');
	const lines = fwCaseLines(text);
	if (!lines.expect.length) throw new FlasherError(`case ${slug} names no line under "## Expect"`);
	return lines;
}

// Closes the walk in progress. Every fw case of the walk's scope (walkScope) must have been walked, unless the bench failed (the rest would not run). A
// capture walk (capture: the request) needs only the cases the request names, and its verdict carries the request's id.
export function closeWalk(root, { key = null, capture = null, at = new Date().toISOString() } = {}) {
	const head = headOf(root);
	const cur = readCases(root);
	if (!cur || !Object.keys(cur.cases).length) throw new FlasherError('nothing walked yet: run flasher.mjs case (or flash) first');
	if (cur.head !== head)
		throw new FlasherError(`the walk was made at ${String(cur.head).slice(0, 9)} and HEAD is ${String(head).slice(0, 9)}: walk again`);
	const results = Object.entries(cur.cases);
	const verdict = stageVerdict(results.map(([, r]) => r.verdict));
	if (capture) {
		const extra = results.map(([slug]) => slug).filter((slug) => !capture.cases.includes(slug));
		if (extra.length) throw new FlasherError(`capture ${capture.id} asked only for ${capture.cases.join(', ')}, not ${extra.join(', ')}`);
	}
	if (verdict !== 'infra_error' && (key || capture)) {
		const wanted = capture ? capture.cases : walkScope(root, key);
		const missing = wanted.filter((slug) => !cur.cases[slug]);
		if (missing.length)
			throw new FlasherError(`walk every ${capture ? `case of capture ${capture.id}` : `fw case of ${key}`} first: ${missing.join(', ')}`);
	}
	const [slug, deciding] = results.find(([, r]) => r.verdict === verdict) ?? results[0];
	const out = { verdict, log: deciding.log, summary: deciding.summary || `${results.length} case(s) ${verdict}` };
	if (verdict !== 'pass') out.summary = `${slug}: ${out.summary}`;
	if (capture) out.capture = capture.id;
	const all = readVerdicts(root);
	all.push({ head, ...out, cases: cur.cases, at });
	writeJson(path.join(hilDir(root), 'verdicts.json'), all);
	fs.rmSync(path.join(hilDir(root), 'cases.json'), { force: true });
	return out;
}

export function status(root, { cfg = load(undefined, { from: root }), board = heldBoard({ worktree: root }) } = {}) {
	const run = readJson(path.join(root, '.dev-factory', 'run.json')) ?? {};
	const all = readVerdicts(root);
	return {
		verdicts: all.length,
		last: all.length
			? {
					head: all.at(-1).head,
					verdict: all.at(-1).verdict,
					log: all.at(-1).log,
					summary: all.at(-1).summary,
					...(all.at(-1).capture ? { capture: all.at(-1).capture } : {}),
				}
			: null,
		infraErrors: infraErrors(root, run.qaSince ?? null),
		maxInfraErrors: get('caps.maxInfraErrors', { config: cfg }) ?? 3,
		board: board ? { id: board.id, chip: board.chip, port: board.port } : null,
	};
}

// The debugger's capture request this walk is for, when the scheduler dispatched the flasher in capture mode (run.json hilMode).
function captureOf(root, run, sub) {
	if (run.hilMode !== 'capture' || !['case', 'flash', 'verdict'].includes(sub)) return null;
	const c = pendingCapture(root);
	if (!c) throw new FlasherError('run.json says capture mode, but no capture request is waiting (.dev-factory/debug/capture.json)');
	return c;
}

function parse(argv) {
	const o = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '-k') o.k = argv[++i];
		else if (a.startsWith('--')) o[a.slice(2)] = argv[++i];
		else o._.push(a);
	}
	return o;
}

function main(argv) {
	const o = parse(argv);
	const sub = o._[0];
	const root = o.worktree ? path.resolve(o.worktree) : null;
	if (sub === 'status') {
		if (!root) throw new FlasherError('status needs --worktree');
		return status(root);
	}
	if (sub === 'judge') {
		if (!root) throw new FlasherError('judge needs --worktree');
		const key = o.key ?? readJson(path.join(root, '.dev-factory', 'run.json'))?.key ?? null;
		if (!o.case || !SLUG.test(o.case)) throw new FlasherError('judge needs --case SLUG (a .fw.md case of the task)');
		const lines = caseLines(root, key, o.case);
		const log = path.resolve(root, o.log ?? '');
		if (!o.log || !fs.existsSync(log)) throw new FlasherError('judge needs --log, the capture to judge');
		const cfg = load(undefined, { from: root });
		const heapMinFree = get('qa.firmware.heapMinFreeBytes', { config: cfg });
		const exitCode = o['exit-code'] == null ? null : Number(o['exit-code']);
		const c = classifyCapture(fs.readFileSync(log, 'utf8'), {
			exitCode,
			...lines,
			heapMinFree: Number.isInteger(heapMinFree) ? heapMinFree : null,
		});
		return { verdict: c.verdict, log: path.relative(root, log), summary: summarise(c.reasons) };
	}
	const run = ownRun(root);
	const capture = captureOf(root, run, sub);
	if (sub === 'case' || sub === 'flash') {
		const board = heldBoard({ worktree: root });
		if (sub === 'flash') {
			if (capture) throw new FlasherError(`this is a capture walk for the debugger: walk the cases of capture ${capture.id} with case`);
			return walk({ root, slug: 'flash', test: BOOT_TEST, app: o.app, buildDir: o['build-dir'], seconds: o.seconds, board });
		}
		if (!o.case || !SLUG.test(o.case)) throw new FlasherError('case needs --case SLUG (a .fw.md case of the task)');
		if (capture && !capture.cases.includes(o.case))
			throw new FlasherError(`capture ${capture.id} asked for ${capture.cases.join(', ')}, not ${o.case}`);
		const lines = caseLines(root, run.key, o.case, { scoped: !capture });
		const test = inside(root, o.test, '--test');
		if (!fs.existsSync(test)) throw new FlasherError(`no test at ${o.test}`);
		return walk({
			root,
			slug: o.case,
			logName: capture ? `capture-${capture.id}-${o.case}` : o.case,
			test,
			app: o.app ?? (capture ? capture.app : undefined),
			buildDir: o['build-dir'],
			k: o.k,
			seconds: o.seconds,
			board,
			...lines,
		});
	}
	if (sub === 'verdict') return closeWalk(root, { key: run.key ?? null, capture });
	if (sub === 'block') {
		if (!o.reason) throw new FlasherError('block needs --reason');
		const out = { reason: o.reason, decision: o.decision ?? 'A person checks the bench or the build and resumes the task.' };
		writeJson(path.join(root, '.dev-factory', 'blocked.json'), out);
		return out;
	}
	throw new FlasherError('usage: flasher.mjs case|flash|verdict|status|block --worktree W ...');
}

if (isMain(import.meta.url)) {
	try {
		process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n');
	} catch (e) {
		if (!(e instanceof FlasherError)) throw e;
		process.stderr.write(`flasher: ${e.message}\n`);
		process.exit(1);
	}
}
