// The factory's status for this repository on one screen, from scripts only: the tasks in progress, the ones waiting for a person,
// the ready ones, the last pass, the open factory PRs, one usage line (the tables are /dev-factory:usage) and the environments. Nothing here needs a model, so
// /dev-factory:status is one command and its output, not a dozen turns of a session reading script output back to the person.
//
//   status-report.mjs [--json]      the report as text, or as the object statusReport() builds
//
// Every section reads what it can and says what it cannot: a machine with no gh login, no docker or no tracker token still gets
// the rest of the report. A tracker read that needs credentials this machine lacks is unavailable, never an empty queue.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { countOpen } from './open-prs.mjs';
import { PLUGIN_ROOT } from './plugin-root.mjs';
import { machineDir } from './state-env.mjs';
import { loadTrackerEnv } from './state-env.mjs';
import { makeSource, missingCredentials } from './sources/index.mjs';
import { phaseHistory } from './status-lib.mjs';
import { worktreePath } from './worktree.mjs';
import { report, unknownReason } from './usage.mjs';
import { effectivePct } from './usage-lib.mjs';
import { minutesSince } from './sources/common.mjs';

// The environment kinds that run something a person may want to see the state of.
const WITH_ENVIRONMENT = ['compose', 'idf', 'pio', 'qemu', 'wokwi', 'hil'];

// One command, its output as text. Injected in tests so none of them reaches the machine's docker, gh or boards.
export const runCommand = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, ...opts });

const fail = (e) => ({
	error: String(e?.message ?? e)
		.split('\n')[0]
		.trim(),
});

// Reads one section; a section that throws becomes { error } and the report goes on.
async function section(fn) {
	try {
		return await fn();
	} catch (e) {
		return fail(e);
	}
}

// The tick log the scheduler writes, by the same rule as df_log_file in scripts/runtime.sh.
export function tickLogFile(env = process.env) {
	if (env.DF_LOG) return env.DF_LOG;
	if (os.platform() === 'darwin') return path.join(env.HOME || os.homedir(), 'Library', 'Logs', 'dev-factory-tick.log');
	return path.join(machineDir(env), 'logs', 'tick.log');
}

// Whether the person's own Claude settings turn fast mode on. A scheduled pass states `fastMode: false` itself
// (scripts/factory-settings.mjs), so this is about their interactive sessions, where it spends credits the plan does not cover.
export function fastModeOn(env = process.env) {
	const home = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
	try {
		return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).fastMode === true;
	} catch {
		return false;
	}
}

// The whole report. `source` and `run` are injected by the tests; by default the report reads the configured task source and
// this machine.
export async function statusReport({ now = new Date(), env = process.env, config, run = runCommand, source, worktreeFor } = {}) {
	const cfg = config ?? load();
	const g = (key) => get(key, { config: cfg, env });
	const type = g('environment.type');
	const blockedLabel = g('tasks.blockedLabel');
	const stallMinutes = g('caps.stallMinutes');
	const missing = missingCredentials(cfg, env);
	const src = source ?? (missing ? null : makeSource(cfg, { env }));
	// where a task's worktree is on this machine; `worktreeFor` is injected by the tests
	const wtOf = worktreeFor ?? ((key) => worktreePath(env.CLAUDE_PROJECT_DIR || process.cwd(), key, g('git.worktreeRoot')));
	const list = async (states, extra = {}) => {
		if (missing) throw new Error(missing);
		return src.list({ states, ...extra });
	};

	const out = {
		usage: await section(() => usageSummary(report({ now, env, config: cfg }), now)),
		fastMode: fastModeOn(env) ? { user: true } : { user: false },
		frontier: await section(async () => (await list(['ready'])).map((t) => ({ key: t.key, title: t.title ?? '', blockers: t.blockedBy ?? [] }))),
		// the ready tasks of this repository without tasks.label: no pass picks them up, so they would otherwise sit unseen
		untagged: await section(async () => (await list(['ready'], { unlabelled: true })).map((t) => t.key)),
		inFlight: await section(async () => {
			const rows = [];
			for (const state of ['inProgress', 'inReview', 'reviewed'])
				for (const t of await list([state])) {
					const blocked = (t.labels ?? []).includes(blockedLabel);
					const idle = state === 'inProgress' ? minutesSince(t.updated, now.getTime()) : null;
					const stray = state === 'inProgress' && stallMinutes != null && Number.isFinite(idle) && idle >= stallMinutes;
					rows.push({
						key: t.key,
						title: t.title ?? '',
						state,
						stray,
						stalledMinutes: stray ? Math.round(idle) : null,
						blocked,
						lastComment: blocked ? await lastComment(src, t.key) : null,
						// one line on what the task is doing now, printed under its row
						tldr: state === 'inProgress' ? await taskTldr(src, t.key, wtOf, now) : null,
					});
				}
			return rows;
		}),
		prs: await section(async () => {
			const all = JSON.parse(run('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', PR_FIELDS]));
			// the scheduler's own count, so this report and the cap it is judged against can never drift apart; `keys` and
			// `stackedKeys` are the PR numbers it counted, which is what tells the factory's PRs from everyone else's open work
			const counted = await countOpen({ cfg, list: ({ states }) => list(states), prs: async () => all });
			const mine = new Set([...counted.keys, ...counted.stackedKeys]);
			return {
				...counted,
				cap: g('caps.maxOpenPrs'),
				list: all.filter((p) => mine.has(p.number)),
				others: all.filter((p) => !mine.has(p.number)).length,
			};
		}),
		environments: WITH_ENVIRONMENT.includes(type) ? await section(() => environments(type, run, env)) : null,
		lastTick: await section(() => tail(tickLogFile(env), 8)),
		lastPass: await section(() => lastPass(env)),
		note: 'Scheduled passes only; interactive builds are not counted.',
	};
	return out;
}

const PR_FIELDS = 'number,title,headRefName,baseRefName,isDraft,body';

// The newest comment of a blocked task, which is what says why it is waiting. A source that cannot be read leaves it out.
async function lastComment(src, key) {
	try {
		const all = (await src.comments(key)) ?? [];
		const body = all.length ? all[all.length - 1].body ?? '' : '';
		return body.split('\n').find((l) => l.trim()) ?? null;
	} catch {
		return null;
	}
}

// The TL;DR of one task in progress, from what the factory already records: its worktree's run.json, QA manifests and review records
// when the worktree is on this machine, else the newest phase comment on the task. Never throws; what cannot be read falls back.
export async function taskTldr(src, key, wtOf, now = new Date()) {
	let state = null;
	try {
		state = readWorktreeState(wtOf(key));
	} catch {
		// no worktree here, or a broken file in it: the task's comments say what they can
	}
	let history = null;
	if (!state?.run) {
		try {
			history = phaseHistory((await src.comments(key)) ?? []);
		} catch {
			history = null;
		}
	}
	try {
		return tldrFor({ ...state, history, now });
	} catch {
		return NO_PHASE;
	}
}

const NO_PHASE = 'claimed, no phase recorded yet';
export const TLDR_MAX = 120;
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const time = (v) => (typeof v === 'string' ? Date.parse(v) : Number.isFinite(v) ? v : NaN);

// What a worktree records about its run: { run, runMtime, qa, review, hil } (each null when absent). Throws on a broken run.json.
export function readWorktreeState(wt) {
	const dir = path.join(wt, '.dev-factory');
	const runFile = path.join(dir, 'run.json');
	if (!fs.existsSync(runFile)) return { run: null };
	const run = readJson(runFile);
	const runMtime = fs.statSync(runFile).mtimeMs;
	const newest = (sub, pick) => {
		let best = null;
		for (const name of dirEntries(path.join(dir, sub))) {
			try {
				const rec = pick(name, path.join(dir, sub, name));
				if (rec && (!best || rec.order > best.order)) best = rec;
			} catch {
				// one broken record is skipped
			}
		}
		return best?.value ?? null;
	};
	const qa = newest('qa', (name, f) => {
		const n = /^run-(\d+)\.json$/.exec(name);
		return n ? { order: Number(n[1]), value: readJson(f) } : null;
	});
	let maxRound = 0;
	const review = newest('review', (name, f) => {
		if (!name.endsWith('.json')) return null;
		const r = readJson(f);
		if (Number.isInteger(r.round)) maxRound = Math.max(maxRound, r.round);
		const at = time(r.at);
		return Number.isFinite(at) ? { order: at, value: r } : null;
	});
	return { run, runMtime, qa, review, maxRound, hil: fs.existsSync(path.join(dir, 'hil', 'cases.json')) };
}

// One line, at most TLDR_MAX characters, of where a task is: the phase in plain words, what is known about it, and for how long.
// Pure: `run` is run.json, `qa` the newest QA manifest, `review` the newest review record, `history` phaseHistory()'s output for a
// task with no worktree on this machine.
export function tldrFor({ run = null, runMtime = null, qa = null, review = null, maxRound = 0, hil = false, history = null, now = new Date() } = {}) {
	const nowMs = now instanceof Date ? now.getTime() : Number(now);
	if (!run || typeof run !== 'object') {
		const last = history?.length ? history[history.length - 1].text : null;
		return clip(last ? fromPhaseComment(last) : NO_PHASE, TLDR_MAX - 1);
	}
	const parts = [];
	const since = [time(run.passStartedAt), Number(runMtime)];
	const role = run.role;
	const qaOpen = qa && typeof qa === 'object' && !qa.verdict && Array.isArray(qa.cases);
	if (role === 'researcher') parts.push('research');
	else if (role === 'debugger') parts.push('triage');
	else if (role === 'flasher' || (run.hilMode && role !== 'reviewer') || (hil && role !== 'builder' && role !== 'reviewer'))
		parts.push('board test', 'walk on the bench');
	else if (role === 'reviewer') {
		const axis = run.axis ? `${run.axis}${run.axis === 'peer' && run.stage ? `/${run.stage}` : ''} axis` : null;
		const round = Number.isInteger(review?.round) ? review.round : maxRound || null;
		parts.push('review', [axis, round ? `round ${round}` : null].filter(Boolean).join(', '));
		since.push(time(review?.at));
	} else if (run.until === 'ship') parts.push('shipping');
	else if (qaOpen) {
		const passed = qa.cases.filter((c) => c?.status === 'pass').length;
		parts.push('QA', `${Number.isInteger(qa.run) ? `run ${qa.run}, ` : ''}${passed} of ${qa.cases.length} cases passed`);
		since.push(time(qa.startedAt));
	} else if (run.dispatch === 'fix') parts.push('fixing', maxRound ? `fix round ${maxRound} after review` : 'fix after review');
	else parts.push('building');
	const start = Math.max(...since.filter(Number.isFinite));
	// a file time a moment past `now` (sub-millisecond mtimes, a clock a little ahead) is 0 min, not unknown
	if (Number.isFinite(start) && nowMs >= start - 60000) parts.push(`${Math.max(0, Math.round((nowMs - start) / 60000))} min`);
	return clip(parts.filter(Boolean).join(' · '), TLDR_MAX - 1);
}

const PHASE_WORDS = {
	claim: 'claimed',
	resume: 'resumed',
	build: 'building',
	qa: 'QA',
	hil: 'board test',
	walk: 'board test',
	flash: 'board test',
	review: 'review',
	fix: 'fixing',
	ci: 'fixing',
	bugbot: 'fixing',
	ship: 'shipping',
	research: 'research',
	triage: 'triage',
};

// A phase comment's text (`fix started reason=conflict run=17`) as the TL;DR's words (`fixing · conflict`).
function fromPhaseComment(text) {
	const words = String(text).trim().split(/\s+/);
	const name = words[0] ?? '';
	const reason = words.find((w) => w.startsWith('reason='))?.slice('reason='.length);
	const rest = words.slice(1).filter((w) => !w.includes('='));
	const detail = reason || rest.join(' ');
	return [PHASE_WORDS[name.toLowerCase()] ?? name, detail].filter(Boolean).join(' · ') || NO_PHASE;
}

function environments(type, run, env) {
	const stacks = run('docker', ['compose', 'ls', '-a'])
		.split('\n')
		.filter((l) => l.startsWith('df-'));
	const live = dirEntries(path.join(machineDir(env), 'live'));
	const portsLock = fs.existsSync(path.join(machineDir(env), 'ports.lock'));
	const out = { stacks, live, portsLock, wokwi: null, boards: null };
	if (type === 'wokwi')
		out.wokwi = run('node', [path.join(PLUGIN_ROOT, 'scripts/wokwi-run.mjs'), 'minutes'])
			.split('\n')
			.filter(Boolean);
	if (type === 'hil')
		out.boards = run('node', [path.join(PLUGIN_ROOT, 'scripts/boards.mjs'), 'list'])
			.split('\n')
			.filter(Boolean);
	return out;
}

const dirEntries = (dir) => {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
};

const tail = (file, n) => {
	const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
	return lines.slice(-n);
};

// The usage figures the report keeps: one line, the full tables are /dev-factory:usage.
function usageSummary(rep, now) {
	const why = unknownReason(rep, now);
	if (why) return { fiveHourPct: null, weekPct: null, unknown: why };
	const round = (n) => Number(Number(n).toFixed(1));
	return { fiveHourPct: round(effectivePct(rep.snapshot.fiveHour, now)), weekPct: round(effectivePct(rep.snapshot.week, now)), unknown: null };
}

const runsFileOf = (env) => path.join(env.DF_STATE_DIR || path.join(env.HOME || os.homedir(), '.dev-factory'), 'runs', 'runs.jsonl');

// The tick log lines that say why a pass did not finish well, newest last.
const FAILURE_LINE = /\b(pass end: .+|refused to start.*|preflight failed.*)$/;

// The newest pass record of runs.jsonl, summarised: when, how long, whether it ended well and what it did. A failed pass carries the
// reason from the tick log's newest failure line, and the log's path. null when no pass has been recorded.
export function lastPass(env = process.env) {
	let lines;
	try {
		lines = fs.readFileSync(runsFileOf(env), 'utf8').split('\n').filter(Boolean);
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
	let rec = null;
	for (let i = lines.length - 1; i >= 0 && !rec; i--) {
		try {
			const r = JSON.parse(lines[i]);
			if (r?.type === 'pass') rec = r;
		} catch {
			// a torn line is skipped
		}
	}
	if (!rec) return null;
	const counts = {};
	for (const [, k, v] of String(rec.result ?? '').matchAll(/(\w+)=(\d+)/g)) counts[k] = Number(v);
	const ok = rec.exit === 0 || rec.exit == null ? rec.outcome !== 'failed' : false;
	const ms = rec.durationMs ?? rec.wallMs ?? null;
	const out = {
		at: rec.at ?? null,
		durationMinutes: ms == null ? null : Math.round(ms / 60000),
		ok,
		outcome: rec.outcome ?? null,
		counts,
		reason: null,
		log: null,
	};
	if (!ok) {
		const log = tickLogFile(env);
		out.log = log;
		try {
			const failures = fs
				.readFileSync(log, 'utf8')
				.split('\n')
				.map((l) => l.match(FAILURE_LINE)?.[1])
				.filter(Boolean);
			out.reason = failures.length ? failures[failures.length - 1].replace(/^pass end: /, '') : null;
		} catch {
			out.reason = null;
		}
	}
	return out;
}

const unavailable = (name, s) => `${name}: unavailable (${s.error})`;

const TITLE_MAX = 60;
const LINE_MAX = 110;

// Shortens text to at most `max` characters, at a word boundary, with an ellipsis; one line, never JSON-looking noise.
export function clip(text, max = TITLE_MAX) {
	const one = String(text ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	if (one.length <= max) return one;
	const cut = one.slice(0, max);
	const space = cut.lastIndexOf(' ');
	return `${(space > max / 3 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, '')}…`;
}

const two = (n) => String(n).padStart(2, '0');
const hhmm = (iso) => {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? '?' : `${two(d.getHours())}:${two(d.getMinutes())}`;
};

const blockerKey = (b) => (typeof b === 'string' ? b : b?.key);

// The PR of a task: the factory PR whose title or branch carries the task's key.
const prOf = (prs, key) => {
	if (!Array.isArray(prs?.list)) return null;
	const re = new RegExp(`(^|[^A-Za-z0-9])${key.replace(/[^A-Za-z0-9]/g, '\\$&')}($|[^A-Za-z0-9])`);
	return prs.list.find((p) => re.test(p.title ?? '') || re.test(p.headRefName ?? '')) ?? null;
};

const usageText = (u) => {
	if (u.error) return `usage: unavailable (${u.error}) · details in /dev-factory:usage`;
	if (u.unknown) return `usage: unknown (${u.unknown}) · details in /dev-factory:usage`;
	return `usage: 5h ${u.fiveHourPct}% · 7d ${u.weekPct}% · details in /dev-factory:usage`;
};

const COUNT_ORDER = ['claimed', 'resumed', 'shipped', 'blocked', 'merged'];

// The report as text: what the factory is doing now, what waits for the person, what comes next, the last pass, then the PRs,
// the usage line and the environments. A task in flight is listed once, under Now or Waiting for you.
export function statusText(rep) {
	const lines = [];
	if (rep.fastMode.user)
		lines.push(
			'Fast mode: on in your Claude settings. It draws from credits even while your plan still has usage left, so an interactive',
			'session can spend them; scheduled passes turn it off themselves.',
			'',
		);

	const flight = rep.inFlight.error ? [] : rep.inFlight;
	lines.push('Now');
	if (rep.inFlight.error) lines[lines.length - 1] = unavailable('Now', rep.inFlight);
	else {
		const now = flight.filter((t) => t.state === 'inProgress');
		if (!now.length) lines.push('nothing in progress');
		for (const t of now) {
			const head = `${t.key}  ${clip(t.title)}`;
			// the reason gets what is left of the line, and never less than 50 characters
			const reason = t.lastComment ? `: ${clip(t.lastComment, Math.max(50, LINE_MAX - head.length - 11))}` : '';
			const note = t.blocked ? `  blocked${reason}` : t.stray ? `  looks stalled for ${t.stalledMinutes ?? '?'} min` : '';
			lines.push(`${head}${note}`);
			if (t.tldr) lines.push(`    ${clip(t.tldr, TLDR_MAX)}`);
		}
	}

	if (!rep.inFlight.error) {
		const waiting = flight.filter((t) => t.state === 'inReview' || t.state === 'reviewed');
		if (waiting.length) {
			lines.push('', 'Waiting for you');
			for (const t of waiting) {
				const pr = prOf(rep.prs, t.key);
				const what = t.state === 'reviewed' ? 'reviewed' : 'in review';
				const prText = pr ? `  #${pr.number}${pr.isDraft ? ' (draft)' : ''}` : '';
				lines.push(`${t.key}  ${what}${prText}  ${clip(t.title)}${t.blocked ? '  blocked' : ''}`);
			}
		}
	}

	lines.push('', 'Up next');
	if (rep.frontier.error) lines[lines.length - 1] = unavailable('Up next', rep.frontier);
	else if (!rep.frontier.length) lines.push('nothing ready');
	else {
		// a blocker still open is one the source still lists as not done; a key it no longer lists has been closed
		const open = new Set([...rep.frontier.map((t) => t.key), ...flight.map((t) => t.key)]);
		for (const t of rep.frontier) {
			const waitingOn = (t.blockers ?? []).filter((b) => !(typeof b === 'object' && b?.done) && open.has(blockerKey(b))).map(blockerKey);
			lines.push(`${t.key}  ${clip(t.title)}${waitingOn.length ? `  waits for ${waitingOn.join(', ')}` : ''}`);
		}
	}
	const untagged = 'Ready, not tagged (no pass picks these up)';
	if (rep.untagged?.error) lines.push(unavailable(untagged, rep.untagged));
	else if (rep.untagged?.length) lines.push(`${untagged}: ${rep.untagged.join(', ')}`);

	lines.push('');
	const lp = rep.lastPass;
	if (!lp || lp.error) lines.push(lp?.error ? unavailable('Last pass', lp) : 'Last pass  none recorded');
	else {
		const counts = COUNT_ORDER.map((k) => `${lp.counts[k] ?? 0} ${k}`).join(', ');
		const head = `Last pass  ${hhmm(lp.at)}, ${lp.durationMinutes ?? '?'} min, ${lp.ok ? 'ok' : 'failed'}`;
		const deferred = lp.outcome === 'deferred' ? ' (deferred)' : '';
		lines.push(`${head}${deferred}: ${counts}`);
		if (!lp.ok) lines.push(`  ${lp.reason ? clip(lp.reason, LINE_MAX - 2) : 'no reason in the log'}  (log: ${lp.log})`);
	}

	if (rep.prs.error) lines.push(unavailable('PRs', rep.prs));
	else
		lines.push(
			`PRs  ${rep.prs.open} of ${rep.prs.cap}${rep.prs.others ? `  (${rep.prs.others} other open PR${rep.prs.others === 1 ? '' : 's'}, not the factory's)` : ''}`,
		);
	lines.push(usageText(rep.usage));

	if (rep.environments) {
		if (rep.environments.error) lines.push(unavailable('Environments', rep.environments));
		else {
			const e = rep.environments;
			const stacks = e.stacks.map((l) => l.split(/\s+/)[0]);
			lines.push(
				`Environments  ${stacks.length ? stacks.join(', ') : 'no factory stack running'} · live: ${e.live.length ? e.live.join(', ') : 'none'} · ports lock ${e.portsLock ? 'held' : 'free'}`,
			);
			for (const l of [...(e.wokwi ?? []), ...(e.boards ?? [])]) lines.push(`  ${clip(l, LINE_MAX - 2)}`);
		}
	}
	return lines.join('\n');
}

if (isMain(import.meta.url)) {
	// nothing has loaded .env.local when a person runs this by hand: without it a Notion or Jira read fails on a missing token
	loadTrackerEnv();
	statusReport()
		.then((rep) => {
			process.stdout.write(process.argv.includes('--json') ? `${JSON.stringify(rep)}\n` : `${statusText(rep)}\n`);
		})
		.catch((e) => {
			process.stderr.write(`status: ${e.message}\n`);
			process.exit(1);
		});
}
