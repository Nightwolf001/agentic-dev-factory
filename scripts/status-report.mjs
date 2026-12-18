// The factory's status for this repository, from scripts only: the usage snapshot and what it paid for, fast mode, the frontier,
// the tasks in flight, the open factory PRs, the environments and the last pass's log. Nothing here needs a model, so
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
import { formatReport, report } from './usage.mjs';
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
export async function statusReport({ now = new Date(), env = process.env, config, run = runCommand, source } = {}) {
	const cfg = config ?? load();
	const g = (key) => get(key, { config: cfg, env });
	const type = g('environment.type');
	const blockedLabel = g('tasks.blockedLabel');
	const stallMinutes = g('caps.stallMinutes');
	const missing = missingCredentials(cfg, env);
	const src = source ?? (missing ? null : makeSource(cfg, { env }));
	const list = async (states, extra = {}) => {
		if (missing) throw new Error(missing);
		return src.list({ states, ...extra });
	};

	const out = {
		usage: await section(() => ({ text: formatReport(report({ now, env, config: cfg }), now) })),
		fastMode: fastModeOn(env) ? { user: true } : { user: false },
		frontier: await section(async () => (await list(['ready'])).map((t) => ({ key: t.key, title: t.title ?? '', blockers: t.blockedBy ?? [] }))),
		// the ready tasks of this repository without tasks.label: no pass picks them up, so they would otherwise sit unseen
		untagged: await section(async () => (await list(['ready'], { unlabelled: true })).map((t) => t.key)),
		inFlight: await section(async () => {
			const rows = [];
			for (const state of ['inProgress', 'inReview', 'reviewed'])
				for (const t of await list([state])) {
					const blocked = (t.labels ?? []).includes(blockedLabel);
					rows.push({
						key: t.key,
						title: t.title ?? '',
						state,
						stray: state === 'inProgress' && stallMinutes != null && minutesSince(t.updated, now.getTime()) >= stallMinutes,
						blocked,
						lastComment: blocked ? await lastComment(src, t.key) : null,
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

const unavailable = (name, s) => `${name}: unavailable (${s.error})`;

// The report as text, one compact block per section.
export function statusText(rep) {
	const lines = [];
	lines.push(rep.usage.error ? unavailable('Usage', rep.usage) : rep.usage.text);
	if (rep.fastMode.user)
		lines.push(
			'',
			'Fast mode: on in your Claude settings. It draws from credits even while your plan still has usage left, so an interactive session can spend them; scheduled passes turn it off themselves.',
		);

	lines.push('', 'Frontier (ready)');
	if (rep.frontier.error) lines[lines.length - 1] = unavailable('Frontier', rep.frontier);
	else if (!rep.frontier.length) lines.push('none');
	else
		for (const t of rep.frontier) {
			const open = t.blockers.filter((b) => !b.done).map((b) => b.key);
			const done = t.blockers.filter((b) => b.done).map((b) => b.key);
			const note = t.blockers.length
				? `  blocked by ${open.length ? `${open.join(', ')} (open)` : ''}${open.length && done.length ? ', ' : ''}${done.length ? `${done.join(', ')} (done)` : ''}`
				: '';
			lines.push(`${t.key}  ${t.title}${note}${t.blockers.length && !open.length ? '  startable' : ''}`);
		}
	const untagged = 'Ready, not tagged (no pass picks these up)';
	if (rep.untagged?.error) lines.push(unavailable(untagged, rep.untagged));
	else if (rep.untagged?.length) lines.push(`${untagged}: ${rep.untagged.join(', ')}`);

	lines.push('', 'Tasks in flight');
	if (rep.inFlight.error) lines[lines.length - 1] = unavailable('Tasks in flight', rep.inFlight);
	else if (!rep.inFlight.length) lines.push('none');
	else
		for (const t of rep.inFlight) {
			const flags = [t.stray ? 'stray' : null, t.blocked ? 'blocked' : null].filter(Boolean);
			lines.push(`${t.key}  ${t.state}${flags.length ? `  ${flags.join(', ')}` : ''}  ${t.title}`);
			if (t.lastComment) lines.push(`    last comment: ${t.lastComment}`);
		}

	lines.push('', 'Open PRs');
	if (rep.prs.error) lines[lines.length - 1] = unavailable('Open PRs', rep.prs);
	else {
		lines.push(`${rep.prs.open} of ${rep.prs.cap} (stacked ${rep.prs.stacked}, tasks in flight ${rep.prs.inFlight})`);
		if (!rep.prs.list.length) lines.push('none');
		for (const pr of rep.prs.list) lines.push(`#${pr.number}  ${pr.isDraft ? 'draft  ' : ''}${pr.headRefName}  ${pr.title}`);
		if (rep.prs.others) lines.push(`${rep.prs.others} other open PR${rep.prs.others === 1 ? '' : 's'}, not the factory's`);
	}

	if (rep.environments) {
		lines.push('', 'Environments');
		if (rep.environments.error) lines[lines.length - 1] = unavailable('Environments', rep.environments);
		else {
			const e = rep.environments;
			lines.push(e.stacks.length ? e.stacks.join('\n') : 'no factory stack running');
			lines.push(`live: ${e.live.length ? e.live.join(', ') : 'none'}  ports lock: ${e.portsLock ? 'held' : 'free'}`);
			for (const l of e.wokwi ?? []) lines.push(l);
			for (const l of e.boards ?? []) lines.push(l);
		}
	}

	lines.push('', 'Last tick');
	if (rep.lastTick.error) lines[lines.length - 1] = unavailable('Last tick', rep.lastTick);
	else for (const l of rep.lastTick) lines.push(l);

	lines.push('', rep.note);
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
