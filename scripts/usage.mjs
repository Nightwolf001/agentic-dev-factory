// The subscription usage the factory schedules by. One snapshot per machine, ~/.dev-factory/usage.json, shared by every repository.
//   usage.mjs refresh [--force]            read the usage from claude (get_usage) unless the snapshot is younger than usage.pollMinutes
//   usage.mjs read                         the snapshot and its state: fresh, stale or unknown
//   usage.mjs gate [--improve] [--repo D]  how many new tasks this pass may start now: {start, slots, state, reason, nextCheckAt}
//   usage.mjs report [--json | --doctor]   the snapshot, the caps, mode, share and slots, the per-task estimate, what each repository consumed,
//                                          the tasks in flight, the top tasks and the spend by phase of the week: text, or one JSON object with --json;
//                                          --doctor prints the lines doctor.sh shows (ok/warn <text>)
//   usage.mjs throttle --status rejected --resets-at T   record that the account refused work until T (ISO, or epoch seconds)
// Each prints one line of JSON (report prints text unless --json). Exit 0 on success (gate too when `start` is false: the caller reads the JSON), 2 on a usage error.
// `refresh` runs claude and `throttle` writes the snapshot, so both belong to the scheduler (and refresh to the doctor), outside the agent
// sandbox; an agent runs read, gate and report
// (scripts/guard-lib.mjs). The only way usage comes in is the official `claude` binary: no endpoint of the account, no stored token.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { benchCount, locksDir, registryFile } from './boards.mjs';
import { ROLES, SESSION_ROLES, agentSettings, get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { liveWorktrees } from './run-context.mjs';
import { readRuns } from './run-record.mjs';
import { machineDir as stateMachineDir } from './state-env.mjs';
import { UsageShapeError, effectivePct, estimatePerTask, factoryCaps, gateDecision, parseGetUsage, snapshotState } from './usage-lib.mjs';

export const PROBE_TIMEOUT_MS = 20000;
export const LOCK_STALE_MS = 60000;
const LOCK_WAIT_MS = 45000;
// hooks off: the probe must not run the user's session hooks (verified in docs/investigations/2026-12-02-stream-json-spike.md)
export const PROBE_ARGS = [
	'-p',
	'--input-format',
	'stream-json',
	'--output-format',
	'stream-json',
	'--verbose',
	'--no-session-persistence',
	'--settings',
	'{"disableAllHooks":true}',
];
export const PROBE_LINE = JSON.stringify({ type: 'control_request', request_id: 'u1', request: { subtype: 'get_usage', skip_behaviors: true } });
const DEFAULTS = { enabled: true, factoryShare: 85, mode: 'standard', pollMinutes: 3, taskEstimatePct: 8, taskEstimateWeekPct: 1.5 };

// The machine folder: the one place for what belongs to the person and not to a repository. As machineDir in scripts/state-env.mjs.
export const machineDir = (env = process.env) => stateMachineDir(env);
export const snapshotPath = (env = process.env) => path.join(machineDir(env), 'usage.json');
export const lockPath = (env = process.env) => path.join(machineDir(env), 'usage.lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The snapshot on disk, or null when there is none or it cannot be read.
export function readSnapshot(env = process.env) {
	try {
		const snap = JSON.parse(fs.readFileSync(snapshotPath(env), 'utf8'));
		return isObject(snap) ? snap : null;
	} catch {
		return null;
	}
}

function writeSnapshot(snap, env) {
	const file = snapshotPath(env);
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(snap)}\n`);
		fs.renameSync(tmp, file);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}

// A lock is a folder made with mkdir, which only one caller can do, holding a file `owner` with the token of the process that made it.
// One older than LOCK_STALE_MS was left by a process that died. Taking it over is itself one process at a time, under a second folder
// made the same way (`usage.lock.reclaim`): the reclaimer looks at the lock again once it holds that folder, so a lock another waiter
// made a moment ago is fresh and stays. A holder removes the lock on release only while the token in it is its own, so a lock that
// was taken over from it is left to its new owner. The lock covers a probe, so it is held for 20 seconds at most.
const RECLAIM_STALE_MS = 30000;
const ownerToken = () => crypto.randomBytes(8).toString('hex');
const ageOf = (f) => Date.now() - fs.statSync(f).mtimeMs;

// -> whether it removed the stale lock
function reclaim(lock) {
	const mutex = `${lock}.reclaim`;
	try {
		fs.mkdirSync(mutex);
	} catch (e) {
		// a reclaim folder older than a few milliseconds' work was left by a process that died
		try {
			if (e.code === 'EEXIST' && ageOf(mutex) > RECLAIM_STALE_MS) fs.rmSync(mutex, { recursive: true, force: true });
		} catch {
			// gone already
		}
		return false;
	}
	try {
		if (ageOf(lock) <= LOCK_STALE_MS) return false;
		fs.rmSync(lock, { recursive: true, force: true });
		return true;
	} catch {
		return false; // the lock is gone
	} finally {
		fs.rmSync(mutex, { recursive: true, force: true });
	}
}

async function withLock(fn, { env = process.env, waitMs = LOCK_WAIT_MS, onStale } = {}) {
	const lock = lockPath(env);
	fs.mkdirSync(machineDir(env), { recursive: true });
	const deadline = Date.now() + waitMs;
	const token = ownerToken();
	for (;;) {
		try {
			fs.mkdirSync(lock);
			fs.writeFileSync(path.join(lock, 'owner'), token);
			break;
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
		}
		let stale = false;
		try {
			stale = ageOf(lock) > LOCK_STALE_MS;
		} catch {
			continue; // gone: try again
		}
		if (stale) {
			await onStale?.();
			if (reclaim(lock)) continue;
		}
		if (Date.now() > deadline) throw new Error('the usage lock is held by another process');
		await sleep(stale ? 10 : 25);
	}
	try {
		return await fn();
	} finally {
		try {
			if (fs.readFileSync(path.join(lock, 'owner'), 'utf8') === token) fs.rmSync(lock, { recursive: true, force: true });
		} catch {
			// the lock is gone or no longer ours
		}
	}
}

// The one way to write the snapshot, for the probe and for whatever records a throttle or a newer percentage: under the machine lock,
// the mutator gets the snapshot on disk (null when there is none) and returns the one to keep (it may be async). Returning what it was
// given, or undefined, writes nothing. The write is atomic (a temp file, then a rename). -> the snapshot now on record
export async function updateSnapshot(mutator, opts = {}) {
	const env = opts.env ?? process.env;
	return withLock(async () => {
		const cur = readSnapshot(env);
		const next = await mutator(cur);
		if (next === undefined || next === cur) return cur;
		writeSnapshot(next, env);
		return next;
	}, opts);
}

// Runs claude with the get_usage request and collects its stream-json output until the answer to the request (id u1) arrives, then ends
// its input and stops it. -> { lines: object[], timedOut } ; rejects when claude cannot be started. `opts.command` and `opts.args`
// stand in for claude and its arguments (tests); `opts.env` is the environment it runs in (its folder is that environment's machine folder).
// The file a bare command name stands for on the PATH of `env`: the spawn call looks a name up on this process's own PATH, not the
// environment it is given, so a caller's PATH would be ignored. A name with a slash, or one that is not found, is left as it is.
function resolveCommand(command, env) {
	if (command.includes('/')) return command;
	for (const dir of String(env.PATH ?? '')
		.split(path.delimiter)
		.filter(Boolean)) {
		const file = path.join(dir, command);
		try {
			fs.accessSync(file, fs.constants.X_OK);
			if (fs.statSync(file).isFile()) return file;
		} catch {
			// not here
		}
	}
	return command;
}

export function runProbe(args, stdinLine, timeoutMs, opts = {}) {
	return new Promise((resolve, reject) => {
		const lines = [];
		let buf = '';
		let done = false;
		let child;
		const finish = (timedOut) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				child?.stdin.end();
			} catch {
				// already closed
			}
			child?.kill();
			// a probe that ignores the stop signal is killed outright; the timer does not keep this process alive
			const hard = setTimeout(() => {
				if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
			}, 2000);
			hard.unref();
			child?.stdout.destroy();
			resolve({ lines, timedOut });
		};
		const take = (text) => {
			let obj;
			try {
				obj = JSON.parse(text);
			} catch {
				return;
			}
			lines.push(obj);
			if (obj?.type === 'control_response' && obj.response?.request_id === 'u1') finish(false);
		};
		const timer = setTimeout(() => finish(true), timeoutMs);
		try {
			const env = opts.env ?? process.env;
			fs.mkdirSync(machineDir(env), { recursive: true });
			child = spawn(resolveCommand(opts.command ?? 'claude', env), opts.args ?? args, {
				cwd: machineDir(env),
				env,
				stdio: ['pipe', 'pipe', 'ignore'],
			});
		} catch (e) {
			clearTimeout(timer);
			return reject(e);
		}
		child.on('error', (e) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			reject(e);
		});
		child.stdin.on('error', () => {});
		child.stdout.on('data', (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf('\n')) >= 0) {
				const text = buf.slice(0, i);
				buf = buf.slice(i + 1);
				if (text.trim()) take(text);
			}
		});
		child.on('close', () => {
			if (buf.trim()) take(buf);
			finish(false);
		});
		child.stdin.write(`${stdinLine}\n`);
	});
}

// The promise, or a timed-out result when it has not settled after `ms`: a runner that never answers must not hold the lock.
function withDeadline(promise, ms) {
	let timer;
	const late = new Promise((resolve) => {
		timer = setTimeout(() => resolve({ lines: [], timedOut: true }), ms);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The get_usage payload out of a probe's output, or an Error that says why there is none.
function payloadOf(result, timeoutMs) {
	const msg = (result?.lines ?? []).find((l) => l?.type === 'control_response' && l.response?.request_id === 'u1');
	if (!msg) throw new Error(result?.timedOut ? `get_usage timeout after ${timeoutMs / 1000}s` : 'no get_usage response');
	if (msg.response.subtype === 'error') throw new Error(`get_usage refused: ${String(msg.response.error ?? 'unknown error').slice(0, 200)}`);
	return msg.response.response;
}

const settingOf = (key, config, env) => {
	const v = get(`usage.${key}`, { config, env });
	return v === undefined ? DEFAULTS[key] : v;
};

// The usage.* settings and the two caps the gate also needs, read through config.mjs (layers and DF_* overrides included).
export function usageSettings({ config = load(), env = process.env } = {}) {
	const out = {};
	for (const k of Object.keys(DEFAULTS)) out[k] = settingOf(k, config, env);
	out.maxConcurrent = get('caps.maxConcurrent', { config, env });
	out.stallMinutes = get('caps.stallMinutes', { config, env });
	return out;
}

const recent = (iso, now, minutes) => {
	const t = Date.parse(iso);
	return Number.isFinite(t) && now.getTime() - t < minutes * 60000;
};

// Reads the usage from claude unless the snapshot (or the last failed attempt) is younger than pollMinutes, or --force. At most one probe
// runs at a time on the machine: the others wait for the lock and then find the snapshot fresh. A failure (no answer in 20 s, claude
// missing, a changed shape) keeps the old figures and records `error` and `errorAt`; it never throws. -> the snapshot
export async function refresh({ run, now = new Date(), force = false, pollMinutes, timeoutMs = PROBE_TIMEOUT_MS, env = process.env } = {}) {
	const poll = Number.isFinite(pollMinutes) ? pollMinutes : Number(settingOf('pollMinutes', load(), env)) || DEFAULTS.pollMinutes;
	const fresh = (s) => !force && s && (recent(s.fetchedAt, now, poll) || recent(s.errorAt, now, poll));
	const quick = readSnapshot(env);
	if (fresh(quick)) return quick;
	try {
		return await updateSnapshot(
			async (cur) => {
				if (fresh(cur)) return cur;
				try {
					const result = await withDeadline(
						run ? run(PROBE_ARGS, PROBE_LINE, timeoutMs) : runProbe(PROBE_ARGS, PROBE_LINE, timeoutMs, { env }),
						timeoutMs + 1000,
					);
					const payload = payloadOf(result, timeoutMs);
					return { ...parseGetUsage(payload, now), throttle: cur?.throttle ?? null };
				} catch (e) {
					const why = e instanceof UsageShapeError ? `get_usage shape changed: ${e.message}` : e?.message || String(e);
					const base = cur ?? {
						fetchedAt: null,
						source: 'get_usage',
						subscription: null,
						fiveHour: null,
						week: null,
						scoped: [],
						activeLimit: null,
						throttle: null,
					};
					return { ...base, error: why, errorAt: now.toISOString() };
				}
			},
			{ env },
		);
	} catch {
		return readSnapshot(env); // the lock stayed busy: whoever holds it is probing, and its result is what is on disk
	}
}

const isDir = (f) => {
	try {
		return fs.statSync(f).isDirectory();
	} catch {
		return false;
	}
};

// The state folders of the machine: every repository's own folder (a direct child of the machine folder) and the machine folder itself,
// which is a repository's state folder when a pass runs outside any. [{ key, dir }]
function stateFolders(machine) {
	const out = [{ key: '.', dir: machine }];
	let names = [];
	try {
		names = fs.readdirSync(machine, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const e of names) if (e.isDirectory() && !e.name.startsWith('.')) out.push({ key: e.name, dir: path.join(machine, e.name) });
	return out;
}

// The tasks with an agent running now, on the whole machine: { machine, byRepo: { <folder name>: n } }. A task is a worktree with a live
// agent binding in a state folder's agents/ (`liveWorktrees` in scripts/run-context.mjs: the binding is not past its 12 hours and its
// worktree still holds a run for the binding's role, the reading the hooks use, and the stop gate removes a binding when its agent
// stops), counted once however many agents are bound to it. A task waiting for review, for QA or for the next pass has no live binding.
export function countInFlight({ machineDir: machine = machineDir(), now = new Date(), stallMinutes = usageSettings().stallMinutes } = {}) {
	const byRepo = {};
	const all = new Set();
	for (const { key, roots } of liveRoots(machine, now, stallMinutes)) {
		byRepo[key] = roots.length;
		for (const r of roots) all.add(r);
	}
	return { machine: all.size, byRepo };
}

// The live worktrees of every state folder that has any: [{ key: folder name, roots: [worktree path] }].
function liveRoots(machine, now, stallMinutes) {
	const activeMs = stallMinutes > 0 ? stallMinutes * 60000 : undefined;
	const out = [];
	for (const { key, dir } of stateFolders(machine)) {
		const roots = liveWorktrees({ ...process.env, DF_STATE_DIR: dir }, now.getTime(), { activeMs });
		if (roots.length) out.push({ key, roots });
	}
	return out;
}

// The pass records (oldest first by `at`) and the usage records (each with its repository's folder name as `repo`, so the same key in two
// repositories is two tasks) of every repository's runs/runs.jsonl on the machine.
function readAllRuns(machine) {
	const passes = [];
	const usageRecs = [];
	for (const { key, dir } of stateFolders(machine))
		for (const r of readRuns(path.join(dir, 'runs', 'runs.jsonl'))) {
			if (r?.type === 'pass') passes.push(r);
			else if (r?.type === 'usage') usageRecs.push({ ...r, repo: key });
		}
	return { passes: passes.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''))), usage: usageRecs };
}

// What one task costs the 5-hour window and the week: learned from the ledger of every repository, else the settings' starting estimates.
export function perTaskEstimate({ machine = machineDir(), settings = usageSettings() } = {}) {
	const { passes, usage: records } = readAllRuns(machine);
	return estimatePerTask(passes, records, {
		pct5h: settings.taskEstimatePct,
		pctWeek: settings.taskEstimateWeekPct,
		share: settings.factoryShare,
	});
}

const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];
const familyOf = (text) =>
	FAMILIES.find((f) =>
		String(text ?? '')
			.toLowerCase()
			.includes(f),
	) ?? null;

// The model families the factory runs on: every role's model and the two session models, as config.mjs resolves them (a model that is
// not set or not valid gives nothing).
export function factoryFamilies({ config, env = process.env } = {}) {
	const out = new Set();
	for (const role of [...ROLES, ...SESSION_ROLES]) {
		try {
			const fam = familyOf(agentSettings(role, { config, env }).model);
			if (fam) out.add(fam);
		} catch {
			// an invalid setting: the doctor reports it
		}
	}
	return out;
}

// The snapshot's model-scoped weekly limits split into the ones the gate applies (a row whose label or model names a family the factory
// runs, case-insensitively) and the others, which are some other model's and only shown in the report.
export function splitScoped(snap, families) {
	const applied = [];
	const ignored = [];
	for (const row of Array.isArray(snap?.scoped) ? snap.scoped : []) {
		const fam = familyOf(`${row?.label ?? ''} ${row?.model ?? ''}`);
		(fam && families.has(fam) ? applied : ignored).push(row);
	}
	return { applied, ignored };
}

// A hil repository (environment.type hil) runs each task on a board of the bench, so caps.maxConcurrent counts boards, not worktrees:
// no more new tasks than the matching boards no live run holds. A task that started anyway would only be refused by e2e-env.sh up
// (exit 75) after its claim. `repo` is the repository whose boards count (a board lent to some projects only names their folders).
// `start` is left as it is: with no board free the pass still runs, to finish and review the tasks it has, and only claims nothing.
// -> the decision, its slots lowered to the free boards when they are fewer
export function boardCap(decision, { config, env = process.env, repo, count = benchCount } = {}) {
	if (get('environment.type', { config, env }) !== 'hil') return decision;
	const { free } = count({
		chip: get('environment.hil.chip', { config, env }) ?? undefined,
		board: get('environment.hil.board', { config, env }) ?? undefined,
		project: path.basename(repo ?? env.DF_REPO ?? process.cwd()),
		file: registryFile(env),
		dir: locksDir(env),
	});
	if (decision.slots <= free) return { ...decision, boards: free };
	return {
		...decision,
		slots: free,
		reason: free
			? `${decision.reason}; ${free} free board(s) of the bench`
			: 'no free board of the bench for environment.hil (hil: caps.maxConcurrent counts boards)',
		boards: free,
	};
}

// How many new tasks this pass may start now. `improve` is the improvement scan: it needs twice a task's headroom and takes one slot at
// most. With usage.enabled false the gate always allows caps.maxConcurrent, as before this existed. In a hil repository the slots
// never exceed the free boards (boardCap); the improvement scan takes no board.
export function gate(args = {}) {
	const { config, env = process.env, repo, improve } = args;
	const decision = usageGate(args);
	return improve ? decision : boardCap(decision, { config, env, repo });
}

function usageGate({ improve = false, now = new Date(), env = process.env, config, repoState } = {}) {
	const settings = usageSettings({ config, env });
	const machine = machineDir(env);
	const inFlight = countInFlight({ machineDir: machine, now, stallMinutes: settings.stallMinutes });
	const own = path.resolve(repoState ?? env.DF_STATE_DIR ?? machine);
	const key = own === path.resolve(machine) ? '.' : path.basename(own);
	const flight = { machine: inFlight.machine, repo: inFlight.byRepo[key] ?? 0 };
	if (!settings.enabled)
		return {
			start: true,
			slots: settings.maxConcurrent,
			state: 'disabled',
			reason: 'usage scheduling is off',
			nextCheckAt: null,
			inFlight: flight,
		};
	const raw = readSnapshot(env);
	const snap = raw && { ...raw, scoped: splitScoped(raw, factoryFamilies({ config, env })).applied };
	const state = snapshotState(snap, now, settings.pollMinutes);
	const perTask = perTaskEstimate({ machine, settings });
	const caps = factoryCaps({ share: settings.factoryShare, mode: settings.mode, week: snap?.week ?? null, now });
	const factor = improve ? 2 : 1;
	const decision = gateDecision({
		snap,
		state,
		caps,
		perTask: { perTask5h: perTask.perTask5h * factor, perTaskWeek: perTask.perTaskWeek * factor },
		inFlightMachine: flight.machine,
		inFlightRepo: flight.repo,
		maxConcurrent: settings.maxConcurrent,
		now,
		trickle: !improve,
	});
	if (improve && decision.slots > 1) Object.assign(decision, { slots: 1, reason: 'room for 1 new task' });
	return { ...decision, perTask, inFlight: flight };
}

class UsageArgError extends Error {}

// The throttle a pass that hit the usage limit leaves in the snapshot (tick.sh, from its stream), through updateSnapshot. Only `rejected`
// is a throttle: `allowed_warning` and the other statuses never stop new work, so they are refused here. `resetsAt` is an ISO date or
// epoch seconds (what a rate_limit_event carries) and is stored as ISO. The same throttle already on record is left as it is, so the
// pass's own watcher and this call never write it twice. -> the snapshot now on record
export async function setThrottle({ status, resetsAt, now = new Date(), env = process.env } = {}) {
	if (status !== 'rejected') throw new UsageArgError(`throttle takes only --status rejected (got ${status})`);
	const raw = String(resetsAt ?? '');
	const ms = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
	if (!Number.isFinite(ms)) throw new UsageArgError(`--resets-at is not a date: ${raw}`);
	const iso = new Date(ms).toISOString();
	return updateSnapshot(
		(cur) => {
			if (cur?.throttle?.status === status && cur.throttle.resetsAt === iso) return cur;
			const base = cur ?? {
				fetchedAt: null,
				source: 'get_usage',
				subscription: null,
				fiveHour: null,
				week: null,
				scoped: [],
				activeLimit: null,
				error: null,
				errorAt: null,
			};
			return { ...base, throttle: { status, resetsAt: iso, at: now.toISOString() } };
		},
		{ env },
	);
}

const NOTE = 'Scheduled passes only; interactive builds are not counted.';
const HOUR_MS = 3600000;
const WINDOWS = [
	['last5h', 5 * HOUR_MS],
	['last24h', 24 * HOUR_MS],
	['last7d', 7 * 24 * HOUR_MS],
];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (isNum(v) ? v : 0);
const round6 = (n) => Math.round(n * 1e6) / 1e6;

// What a usage record's tokens add up to: the four kinds, or `total` for a record that has no split (approx).
function tokensOf(r) {
	const t = r?.tokens;
	if (!t || typeof t !== 'object') return 0;
	const split = num(t.input) + num(t.output) + num(t.cacheRead) + num(t.cacheWrite);
	return split > 0 ? split : num(t.total);
}

// Every state folder's usage and ticket records: [{ repo: folder name, usage: [...], tickets: [...] }], folders with no records left out.
// The folder name is the repository's slug; the machine folder itself (a pass outside any repository) is '.'.
function readRepoRecords(machine) {
	const out = [];
	for (const { key, dir } of stateFolders(machine)) {
		const records = readRuns(path.join(dir, 'runs', 'runs.jsonl'));
		const usageRecs = records.filter((r) => r?.type === 'usage' && Number.isFinite(Date.parse(r.at)));
		const tickets = records.filter((r) => r?.type === 'ticket');
		if (usageRecs.length || tickets.length) out.push({ repo: key, usage: usageRecs, tickets });
	}
	return out.sort((a, b) => a.repo.localeCompare(b.repo));
}

// Cost, tokens and tasks per repository for the last 5 hours, 24 hours and 7 days. Unattributed records (the signed difference that makes
// a pass add up to its real spend) count in the cost and tokens, but are no task.
function consumptionOf(repos, now) {
	return repos.map(({ repo, usage: recs }) => {
		const row = { repo };
		for (const [name, ms] of WINDOWS) {
			const inWin = recs.filter((r) => {
				const age = now.getTime() - Date.parse(r.at);
				return age >= 0 && age < ms;
			});
			row[name] = {
				costEquivUsd: round6(inWin.reduce((n, r) => n + num(r.costEquivUsd), 0)),
				tokens: inWin.reduce((n, r) => n + tokensOf(r), 0),
				tasks: new Set(inWin.filter((r) => r.key).map((r) => r.key)).size,
			};
		}
		return row;
	});
}

// The 10 tasks that cost most in the last 7 days, summed per repository and key. Rounds come from the task's latest ticket record.
function topTasks(repos, now) {
	const rows = [];
	for (const { repo, usage: recs, tickets } of repos) {
		const by = new Map();
		for (const r of recs) {
			const age = now.getTime() - Date.parse(r.at);
			if (!r.key || r.role === 'unattributed' || age < 0 || age >= 7 * 24 * HOUR_MS) continue;
			const t = by.get(r.key) ?? { costEquivUsd: 0, turns: 0, durationMs: 0 };
			t.costEquivUsd += num(r.costEquivUsd);
			t.turns += num(r.turns);
			t.durationMs += num(r.durationMs);
			by.set(r.key, t);
		}
		for (const [key, t] of by) {
			const ticket = tickets
				.filter((x) => x.key === key)
				.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
				.pop();
			rows.push({
				repo,
				key,
				costEquivUsd: round6(t.costEquivUsd),
				turns: t.turns,
				durationS: round6(t.durationMs / 1000),
				reviewRounds: isNum(ticket?.reviewRounds) ? ticket.reviewRounds : null,
				qaAttempts: isNum(ticket?.qaAttempts) ? ticket.qaAttempts : null,
			});
		}
	}
	return rows.sort((a, b) => b.costEquivUsd - a.costEquivUsd || a.repo.localeCompare(b.repo) || a.key.localeCompare(b.key)).slice(0, 10);
}

// The stage a usage record was spent in, as one label: `builder build`, `builder fix` or `builder ship`, `reviewer <axis>` (with
// `/<stage>` on the peer axis), or the role alone (debugger, researcher, orchestrator; `builder` for a record from before stages were
// recorded). The fields are the ones the usage ledger copies from the agent's stage record (scripts/run-context.mjs phaseOf).
export function phaseLabel(r) {
	const role = r?.role ?? 'unknown';
	if (role === 'builder') return r.until === 'ship' ? 'builder ship' : r.dispatch ? `builder ${r.dispatch}` : 'builder';
	if (role === 'reviewer' && r.axis) return `reviewer ${r.axis}${r.axis === 'peer' && r.stage ? `/${r.stage}` : ''}`;
	return role;
}

// Spend per stage over the last 7 days, every repository together: cost, tokens and agents per phaseLabel, highest cost first, and the
// builders' implement and QA halves (only the records that carry a `split`, and how many did). Unattributed records belong to no stage.
function phaseSpend(repos, now) {
	const by = new Map();
	const qa = { records: 0, implement: { costEquivUsd: 0, tokens: 0 }, qa: { costEquivUsd: 0, tokens: 0 } };
	for (const { usage: recs } of repos)
		for (const r of recs) {
			const age = now.getTime() - Date.parse(r.at);
			if (r.role === 'unattributed' || age < 0 || age >= 7 * 24 * HOUR_MS) continue;
			const label = phaseLabel(r);
			const row = by.get(label) ?? { phase: label, costEquivUsd: 0, tokens: 0, agents: 0 };
			row.costEquivUsd += num(r.costEquivUsd);
			row.tokens += tokensOf(r);
			row.agents += 1;
			by.set(label, row);
			if (r.split && typeof r.split === 'object') {
				qa.records += 1;
				for (const side of ['implement', 'qa']) {
					qa[side].costEquivUsd += num(r.split[side]?.costEquivUsd);
					qa[side].tokens += num(r.split[side]?.tokens?.total);
				}
			}
		}
	for (const side of ['implement', 'qa']) qa[side].costEquivUsd = round6(qa[side].costEquivUsd);
	const phases = [...by.values()]
		.map((row) => ({ ...row, costEquivUsd: round6(row.costEquivUsd) }))
		.sort((a, b) => b.costEquivUsd - a.costEquivUsd || a.phase.localeCompare(b.phase));
	return { phases, builderSplit: qa };
}

// The tasks with an agent running now, each with what it has used so far per role (all of its usage records, unattributed left out).
function inFlightTasks(repos, machine, now, stallMinutes) {
	const out = [];
	for (const { key: repo, roots } of liveRoots(machine, now, stallMinutes)) {
		const recs = repos.find((r) => r.repo === repo)?.usage ?? [];
		for (const key of new Set(roots.map((r) => path.basename(r)))) {
			const roles = {};
			for (const r of recs) {
				if (r.key !== key || r.role === 'unattributed') continue;
				const role = (roles[r.role ?? 'unknown'] ??= { costEquivUsd: 0, turns: 0 });
				role.costEquivUsd = round6(role.costEquivUsd + num(r.costEquivUsd));
				role.turns += num(r.turns);
			}
			out.push({ repo, key, roles });
		}
	}
	return out.sort((a, b) => a.repo.localeCompare(b.repo) || a.key.localeCompare(b.key));
}

// The whole report: the snapshot and its state, the caps, the mode, the share and the slots now, the per-task estimate, what each repository
// consumed, the tasks in flight, the 10 costliest tasks of the week and a note on what is not counted. `settings` and `gate` carry the rest.
export function report({ now = new Date(), env = process.env, config, repoState } = {}) {
	const settings = usageSettings({ config, env });
	const machine = machineDir(env);
	const snap = readSnapshot(env);
	const caps = factoryCaps({ share: settings.factoryShare, mode: settings.mode, week: snap?.week ?? null, now });
	const decision = gate({ now, env, config, repoState });
	const repos = readRepoRecords(machine);
	return {
		snapshot: snap,
		ignoredScoped: splitScoped(snap, factoryFamilies({ config, env })).ignored,
		state: snapshotState(snap, now, settings.pollMinutes),
		caps,
		mode: settings.mode,
		share: settings.factoryShare,
		slots: decision.slots,
		perTask: perTaskEstimate({ machine, settings }),
		byRepo: consumptionOf(repos, now),
		inFlight: inFlightTasks(repos, machine, now, settings.stallMinutes),
		top: topTasks(repos, now),
		byPhase: phaseSpend(repos, now),
		note: NOTE,
		settings,
		gate: decision,
	};
}

const two = (n) => String(n).padStart(2, '0');
const clock = (iso) => `${two(new Date(iso).getHours())}:${two(new Date(iso).getMinutes())}`;
const dayClock = (iso) => `${new Date(iso).toLocaleDateString('en-GB', { weekday: 'short' })} ${clock(iso)}`;
const pctText = (n) => `${Number(n.toFixed(1))}%`;

// Why there is no usable figure: the last probe's error, no rate limits in the account, or an old snapshot. null when the snapshot is usable.
export function unknownReason(rep, now = new Date()) {
	const snap = rep.snapshot;
	if (rep.state === 'fresh') return null;
	if (!snap) return 'no usage snapshot yet';
	if (snap.error) return snap.error;
	if (snap.fetchedAt && !snap.fiveHour) return 'no rate limits reported';
	const at = Date.parse(snap.fetchedAt);
	return Number.isFinite(at) ? `snapshot ${Math.round((now.getTime() - at) / 60000)} minutes old` : 'no usage snapshot yet';
}

// The one line doctor and the text report print.
export function usageLine(rep, now = new Date()) {
	const why = unknownReason(rep, now);
	if (why) return `usage: unknown (${why})`;
	const { fiveHour: f, week: w } = rep.snapshot;
	return `usage: 5h ${pctText(effectivePct(f, now))} (resets ${clock(f.resetsAt)}) · week ${pctText(effectivePct(w, now))} (resets ${dayClock(w.resetsAt)}) · factory share ${rep.share}% · mode ${rep.mode} · slots ${rep.slots}`;
}

// The checks doctor prints for the snapshot as it stands (the probe has run): [{ level: 'ok' | 'warn', text }]. Never a failure: a machine that
// cannot read its usage still runs one task at a time.
export function doctorLines(rep, now = new Date(), pollMinutes = rep.settings.pollMinutes) {
	if (rep.settings.enabled === false) return [{ level: 'ok', text: 'usage: scheduling is off (usage.enabled is false)' }];
	const snap = rep.snapshot;
	const out = [];
	const reachable = Boolean(snap?.fetchedAt) && !snap.error;
	if (!reachable)
		out.push({
			level: 'warn',
			text: `usage: get_usage unreachable (${snap?.error ?? 'no usage snapshot yet'}): one task at a time until it answers`,
		});
	else {
		out.push({ level: 'ok', text: 'usage: hooks-off probe works' });
		if (!snap.fiveHour)
			out.push({ level: 'warn', text: 'usage: get_usage reports no rate limits (rate_limits_available is false): one task at a time' });
		else out.push({ level: 'ok', text: 'usage: get_usage reachable, rate limits available' });
	}
	const at = Date.parse(snap?.fetchedAt);
	if (snap?.fiveHour && Number.isFinite(at) && now.getTime() - at > 3 * pollMinutes * 60000)
		out.push({
			level: 'warn',
			text: `usage: snapshot is ${Math.round((now.getTime() - at) / 60000)} minutes old (older than 3 x usage.pollMinutes)`,
		});
	out.push({ level: rep.state === 'fresh' ? 'ok' : 'warn', text: usageLine(rep, now) });
	return out;
}

const table = (rows) => {
	const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => String(r[c]).length)));
	return rows.map((r) =>
		r
			.map((cell, c) => String(cell).padEnd(widths[c]))
			.join('  ')
			.trimEnd(),
	);
};
const usd = (n) => `$${n.toFixed(2)}`;
const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

// The report as text: the windows, the pacing, what each repository consumed, the tasks in flight, the costliest tasks and the note.
export function formatReport(rep, now = new Date()) {
	const snap = rep.snapshot;
	const lines = [];
	const age = Number.isFinite(Date.parse(snap?.fetchedAt)) ? `, ${Math.round((now.getTime() - Date.parse(snap.fetchedAt)) / 60000)} min old` : '';
	lines.push(`Usage: snapshot ${rep.state} (${snap?.source ?? 'none'}${age})${snap?.error ? `, last probe failed: ${snap.error}` : ''}`);
	if (snap?.fiveHour && snap?.week) {
		const row = (name, win, cap) => [
			name,
			pctText(effectivePct(win, now)),
			pctText(cap),
			`${Number(Math.max(0, cap - effectivePct(win, now)).toFixed(1))} pts`,
			name === 'week' ? dayClock(win.resetsAt) : clock(win.resetsAt),
		];
		lines.push(
			...table([
				['window', 'used', 'factory cap', 'headroom', 'resets'],
				row('5h', snap.fiveHour, rep.caps.cap5h),
				row('week', snap.week, rep.caps.capWeek),
			]),
		);
	}
	for (const s of rep.ignoredScoped ?? [])
		lines.push(`ignored: scoped limit ${s.label ?? s.model ?? 'unnamed'} ${pctText(s.pct)} (not a model the factory runs)`);
	if (snap?.throttle?.status === 'rejected' && Date.parse(snap.throttle.resetsAt) > now.getTime())
		lines.push(`Throttled until ${dayClock(snap.throttle.resetsAt)} (usage limit reached)`);
	const per = rep.perTask;
	lines.push(
		`mode ${rep.mode} · factory share ${rep.share}% · slots ${rep.slots} · a task is about ${Number(per.perTask5h.toFixed(1))}% of 5h and ${Number(per.perTaskWeek.toFixed(1))}% of the week (${per.learned ? 'learned estimate' : 'starting estimate'})`,
	);
	lines.push('', 'Factory consumption (cost-equivalent, tokens, tasks)');
	if (!rep.byRepo.length) lines.push('none recorded');
	else {
		const cell = (w) => `${usd(w.costEquivUsd)} / ${tok(w.tokens)} / ${w.tasks}`;
		lines.push(...table([['repo', '5h', '24h', '7d'], ...rep.byRepo.map((r) => [r.repo, cell(r.last5h), cell(r.last24h), cell(r.last7d)])]));
	}
	lines.push('', 'In flight');
	if (!rep.inFlight.length) lines.push('none');
	else
		for (const t of rep.inFlight) {
			const roles = Object.entries(t.roles).map(([r, v]) => `${r} ${usd(v.costEquivUsd)} (${v.turns} turns)`);
			lines.push(`${t.repo}  ${t.key}  ${roles.join(', ') || 'no usage yet'}`);
		}
	lines.push('', 'Top tasks, last 7 days');
	if (!rep.top.length) lines.push('none');
	else {
		const n = (v) => (v === null ? '-' : v);
		lines.push(
			...table([
				['repo', 'task', 'cost', 'turns', 'duration', 'review', 'qa'],
				...rep.top
					.slice(0, 5)
					.map((t) => [
						t.repo,
						t.key,
						usd(t.costEquivUsd),
						t.turns,
						`${Math.round(t.durationS / 60)} min`,
						n(t.reviewRounds),
						n(t.qaAttempts),
					]),
			]),
		);
	}
	lines.push('', 'Spend by phase, last 7 days');
	const bp = rep.byPhase;
	if (!bp?.phases.length) lines.push('none');
	else {
		lines.push(
			...table([['phase', 'cost', 'tokens', 'agents'], ...bp.phases.map((p) => [p.phase, usd(p.costEquivUsd), tok(p.tokens), p.agents])]),
		);
		const s = bp.builderSplit;
		if (s.records)
			lines.push(
				`builder build and fix: implement ${usd(s.implement.costEquivUsd)} / ${tok(s.implement.tokens)}, qa ${usd(s.qa.costEquivUsd)} / ${tok(s.qa.tokens)} (${s.records} record${s.records === 1 ? '' : 's'} with a QA start)`,
			);
	}
	lines.push('', rep.note);
	return lines.join('\n');
}

const USAGE =
	'usage: usage.mjs [report] [--json | --doctor] | refresh [--force] | read | gate [--improve] [--repo <state dir>] | throttle --status rejected --resets-at <ISO or epoch s>';
const VALUED = ['--repo', '--status', '--resets-at'];

// -> { cmd, flags } or null when the command line is not one of the forms above
// A bare command line, or one that starts with a flag, is `report`: what a person typing `dev-factory usage` wants to see.
function parseArgs(argv) {
	const [cmd, ...rest] = !argv.length || argv[0].startsWith('--') ? ['report', ...argv] : argv;
	const allowed = {
		refresh: ['--force'],
		read: [],
		gate: ['--improve', '--repo'],
		report: ['--json', '--doctor'],
		throttle: ['--status', '--resets-at'],
	}[cmd];
	if (!allowed) return null;
	const flags = {};
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (!allowed.includes(a)) return null;
		if (VALUED.includes(a)) {
			if (!rest[i + 1] || rest[i + 1].startsWith('--')) return null;
			flags[a.slice(2)] = rest[++i];
		} else flags[a.slice(2)] = true;
	}
	if (cmd === 'throttle' && (!flags.status || !flags['resets-at'])) return null;
	return { cmd, flags };
}

async function main(argv) {
	const parsed = parseArgs(argv);
	if (!parsed) {
		console.error(USAGE);
		process.exit(2);
	}
	const { cmd, flags } = parsed;
	const now = new Date();
	let out;
	if (cmd === 'refresh') out = await refresh({ now, force: Boolean(flags.force) });
	else if (cmd === 'read') {
		const snap = readSnapshot();
		out = { ...(snap ?? {}), state: snapshotState(snap, now, usageSettings().pollMinutes) };
	} else if (cmd === 'gate') out = gate({ now, improve: Boolean(flags.improve), repoState: flags.repo });
	else if (cmd === 'throttle') {
		try {
			out = await setThrottle({ status: flags.status, resetsAt: flags['resets-at'], now });
		} catch (e) {
			if (!(e instanceof UsageArgError)) throw e;
			console.error(`usage.mjs: ${e.message}`);
			process.exit(2);
		}
	} else {
		const rep = report({ now });
		if (flags.doctor) {
			for (const l of doctorLines(rep, now)) console.log(`${l.level} ${l.text}`);
			return;
		}
		if (!flags.json) {
			console.log(formatReport(rep, now));
			return;
		}
		out = rep;
	}
	console.log(JSON.stringify(out));
}

if (isMain(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(`usage.mjs: ${e?.message || e}`);
		process.exit(1);
	});
}
