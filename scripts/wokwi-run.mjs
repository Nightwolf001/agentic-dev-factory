// One Wokwi simulation of a wokwi environment (environment.type wokwi), and the minutes ledger that makes the plan's budget visible.
// Wokwi bills CI minutes against the token (the free plan has 50 every 30 days), so every run that can spend them goes through here:
// it passes WOKWI_CLI_TOKEN to that one command in the fw container (never into a file, never on a command line, never into the
// container for good), times it, and appends one line to the ledger in the machine folder, which the edit tools and the shell may not
// write (guard-lib.mjs USAGE_FILES). A scheduled pass drops the token from its environment before Claude starts (runtime.sh), so an
// agent's processes never hold it; this script reads it from the state folder's .env.local, and runs outside the pass sandbox for that.
//
//   wokwi-run.mjs run --worktree DIR -- wokwi-cli [ARG...]     in fw, from environment.wokwi.projectDir (wokwi.toml, diagram.json)
//   wokwi-run.mjs run --worktree DIR -- pytest [ARG...]        pytest-embedded with --embedded-services ...wokwi, in fw from /project
//   wokwi-run.mjs run --worktree DIR --project DIR -- ...      a mixed repository (environment.firmware): in that wokwi project's own
//                                                              service, with its settings (--project may be left out when it has one)
//   wokwi-run.mjs token [--worktree DIR]                       exit 0 when the token is there to pass, 1 when not (never prints it)
//   wokwi-run.mjs minutes [--json | --lines]                   the minutes the ledger holds for the last 30 days against the budget
//
// With qa.firmware.heapMinFreeBytes set, a wokwi-cli run gets `--heap-min-free <n>` (wokwi-cli 0.29 or later), so the simulator
// watches the free heap and fails the run below it.
// `run` exits with the command's own status, so wokwi-cli's 42 (its timeout) reaches `qa.mjs record --exit-code 42`, a timeout
// and never a pass; a signal is 128 plus its number. The ledger line: {key, run, role, project, tool, seconds, exit, at}.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firmwareProject, firmwareProjects, get, load, projectConfig } from './config.mjs';
import { isMain } from './is-main.mjs';
import { machineDir, parseEnvText, stateDir } from './state-env.mjs';

export const TOKEN = 'WOKWI_CLI_TOKEN';
// The plan counts its minutes over 30 days, so the report does too (a calendar month would reset before the plan does).
export const WINDOW_DAYS = 30;
// The share of environment.wokwi.monthlyMinutes at which the report warns.
export const NEAR = 0.8;
export const ledgerFile = (env = process.env) => path.join(machineDir(env), 'wokwi-minutes.jsonl');

const readJson = (f) => {
	try {
		return JSON.parse(fs.readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
};

// The token: the environment of a person at the keyboard first, else the state folder's .env.local, else the machine folder's. The
// value goes only into the environment of the docker process that starts the run.
export function readToken(env = process.env) {
	if (env[TOKEN]) return env[TOKEN];
	for (const dir of new Set([stateDir(env), machineDir(env)])) {
		try {
			const v = parseEnvText(fs.readFileSync(path.join(dir, '.env.local'), 'utf8')).get(TOKEN);
			if (v) return v;
		} catch {
			// no file there
		}
	}
	return null;
}

export class WokwiError extends Error {}

// What `run` would start -> { argv, project, key, run, role, tool }. The compose file is the one e2e-env.sh writes at a fixed place in
// the worktree, and the project must be one it makes (df-<key>): env.json is the run's to write, so nothing else is taken from it.
// Only wokwi-cli and pytest run here: they are what spends minutes, and the token is passed to nothing else.
export function plan({ worktree, command, project: projectName = null, cfg = load(undefined, { from: worktree }) }) {
	// a mixed repository: the wokwi project named (or its one wokwi project) is run in its own service with its own settings
	let service = 'fw';
	const wokwiProjects = firmwareProjects(cfg).filter((p) => p.type === 'wokwi');
	if (projectName != null || (get('environment.type', { config: cfg }) !== 'wokwi' && wokwiProjects.length)) {
		const p = projectName != null ? firmwareProject(cfg, projectName) : wokwiProjects.length === 1 ? wokwiProjects[0] : null;
		if (!p)
			throw new WokwiError(
				projectName != null
					? `${projectName} is not a firmware project of environment.firmware`
					: `name the wokwi project with --project (${wokwiProjects.map((x) => x.dir).join(', ')})`,
			);
		if (p.type !== 'wokwi')
			throw new WokwiError(`the firmware project ${p.dir} is not a wokwi project (its type is ${p.type}): there is no Wokwi simulator to run`);
		cfg = projectConfig(cfg, p);
		service = p.service;
	}
	if (get('environment.type', { config: cfg }) !== 'wokwi')
		throw new WokwiError('environment.type is not wokwi: there is no Wokwi simulator to run');
	if (!command.length) throw new WokwiError('give the command after --: wokwi-cli [ARG...] or pytest [ARG...]');
	const rec = readJson(path.join(worktree, '.dev-factory', 'env.json'));
	const project = rec?.project;
	if (typeof project !== 'string' || !/^df-[a-z0-9_-]+$/.test(project))
		throw new WokwiError('no wokwi environment is up in this worktree (e2e-env.sh up first)');
	const file = path.join(worktree, '.dev-factory', 'compose.fw.yml');
	if (!fs.existsSync(file)) throw new WokwiError(`no ${file}: start the environment with e2e-env.sh up`);
	const runRec = readJson(path.join(worktree, '.dev-factory', 'run.json')) ?? {};
	const [first, ...rest] = command;
	let tool;
	if (first === 'wokwi-cli') tool = 'wokwi-cli';
	else if (first === 'pytest' || ((first === 'python' || first === 'python3') && rest[0] === '-m' && rest[1] === 'pytest')) tool = 'pytest';
	else
		throw new WokwiError(
			`only wokwi-cli and pytest run through wokwi-run.mjs (got ${String(first).slice(0, 40)}): the token is passed to nothing else`,
		);
	// 42 is how a run that ran out of time is told from one that failed or passed: another code would hide it
	if (command.some((a) => /^--timeout-exit-code(=|$)/.test(a)))
		throw new WokwiError('--timeout-exit-code is not changed: exit 42 is what marks a Wokwi run that ran out of time (a timeout, never a pass)');
	// qa.firmware.heapMinFreeBytes: wokwi-cli's heap monitor fails the run (exit 1, `free heap N dropped below M bytes`) under it, and
	// its samples land in the transcript, where qa.mjs judges them. A limit given by hand may be stricter, never looser.
	const heapMin = get('qa.firmware.heapMinFreeBytes', { config: cfg });
	let cmd = command;
	if (tool === 'wokwi-cli' && Number.isInteger(heapMin)) {
		const i = command.findIndex((a) => /^--heap-min-free(=|$)/.test(a));
		if (i < 0) cmd = [first, '--heap-min-free', String(heapMin), ...rest];
		else {
			const v = command[i].includes('=') ? command[i].split('=')[1] : command[i + 1];
			if (!/^\d+$/.test(String(v)) || Number(v) < heapMin)
				throw new WokwiError(
					`--heap-min-free ${v} is looser than qa.firmware.heapMinFreeBytes ${heapMin}; leave it out and the runner passes the setting`,
				);
		}
	}
	const projectDir = get('environment.wokwi.projectDir', { config: cfg }) || '.';
	const workdir = tool === 'wokwi-cli' ? path.posix.join('/project', projectDir.split(path.sep).join('/')) : '/project';
	const user = get('environment.user', { config: cfg });
	const entry = (get('environment.wokwi.toolchain', { config: cfg }) ?? 'idf') === 'idf' && tool === 'pytest' ? ['/opt/esp/entrypoint.sh'] : [];
	const argv = [
		'compose',
		'-f',
		file,
		'-p',
		project,
		'exec',
		'-T',
		'-e',
		TOKEN,
		...(user ? ['-u', user] : []),
		'-w',
		workdir,
		service,
		...entry,
		...cmd,
	];
	return {
		argv,
		project,
		key: typeof rec.key === 'string' ? rec.key : runRec.key ?? null,
		run: runRec.runId ?? null,
		role: runRec.role ?? null,
		tool,
	};
}

// Appends one ledger line. The folder is the machine's: the minutes are the token's, whichever repository spent them.
export function record(entry, env = process.env) {
	const file = ledgerFile(env);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, JSON.stringify(entry) + '\n');
	return file;
}

// The ledger's minutes for the last WINDOW_DAYS days -> { minutes, runs, budget, windowDays, level, text }. level: ok, warn (at
// NEAR of the budget or more) or over (past it). A budget of 0 is no budget: always ok.
export function minutesReport({ env = process.env, now = new Date(), budget = 50 } = {}) {
	let lines = [];
	try {
		lines = fs.readFileSync(ledgerFile(env), 'utf8').split('\n');
	} catch {
		// no ledger yet: no run so far
	}
	const since = now.getTime() - WINDOW_DAYS * 86400_000;
	let seconds = 0;
	let runs = 0;
	for (const l of lines) {
		let e;
		try {
			e = JSON.parse(l);
		} catch {
			continue;
		}
		const at = Date.parse(e?.at);
		if (!Number.isFinite(at) || at < since || at > now.getTime() + 60_000 || !(typeof e.seconds === 'number' && e.seconds >= 0)) continue;
		seconds += e.seconds;
		runs++;
	}
	const minutes = Math.round((seconds / 60) * 10) / 10;
	const level = budget > 0 && minutes > budget ? 'over' : budget > 0 && minutes >= budget * NEAR ? 'warn' : 'ok';
	const of = budget > 0 ? ` of ${budget}` : '';
	const text =
		`Wokwi: ${minutes}${of} minutes in the last ${WINDOW_DAYS} days (${runs} run${runs === 1 ? '' : 's'}, wall-clock time of each run)` +
		(level === 'over'
			? ': past environment.wokwi.monthlyMinutes, so runs may be refused until older ones age out (or raise the plan)'
			: level === 'warn'
				? ': near environment.wokwi.monthlyMinutes'
				: '');
	return { minutes, runs, budget, windowDays: WINDOW_DAYS, level, text };
}

// Runs the plan with the token in the docker process's environment, forwards a stop signal to it, and records the run however it
// ended (a stopped run spent its minutes too). -> the exit status.
export async function runOnce({
	worktree,
	command,
	project = null,
	cfg = load(undefined, { from: worktree }),
	env = process.env,
	docker = 'docker',
	now = () => Date.now(),
	log = (s) => process.stderr.write(s),
}) {
	const p = plan({ worktree, command, project, cfg });
	const token = readToken(env);
	if (!token) throw new WokwiError(`${TOKEN} is not set: store it with dev-factory settings set secret:${TOKEN} (a Wokwi CI token)`);
	const started = now();
	return new Promise((resolve) => {
		const child = spawn(docker, p.argv, { stdio: 'inherit', env: { ...env, [TOKEN]: token } });
		const forward = (sig) => () => child.kill(sig);
		const handlers = ['SIGTERM', 'SIGINT', 'SIGHUP'].map((s) => [s, forward(s)]);
		for (const [s, h] of handlers) process.on(s, h);
		const done = (code) => {
			for (const [s, h] of handlers) process.off(s, h);
			const seconds = Math.round((now() - started) / 100) / 10;
			const entry = {
				key: p.key,
				run: p.run,
				role: p.role,
				project: p.project,
				tool: p.tool,
				seconds,
				exit: code,
				at: new Date(started).toISOString(),
			};
			try {
				record(entry, env);
			} catch (e) {
				log(`wokwi-run: could not write the minutes ledger (${e.message})\n`);
			}
			const budget = get('environment.wokwi.monthlyMinutes', { config: cfg }) ?? 50;
			const why = code === 42 ? ' (42: wokwi-cli ran out of time; record it with --exit-code 42, a timeout, not a pass)' : '';
			log(`wokwi-run: ${p.tool} took ${seconds}s, exit ${code}${why}\nwokwi-run: ${minutesReport({ env, budget }).text}\n`);
			resolve(code);
		};
		child.on('error', (e) => {
			log(`wokwi-run: could not start ${docker}: ${e.message}\n`);
			done(127);
		});
		child.on('exit', (code, signal) => done(code ?? 128 + (os.constants.signals[signal] ?? 15)));
	});
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const cmd = argv[0];
	const dash = argv.indexOf('--');
	const opts = dash >= 0 ? argv.slice(1, dash) : argv.slice(1);
	const val = (n) => (opts.includes(`--${n}`) ? opts[opts.indexOf(`--${n}`) + 1] : undefined);
	const worktree = path.resolve(val('worktree') ?? process.cwd());
	try {
		if (cmd === 'run') {
			process.exitCode = await runOnce({ worktree, project: val('project') ?? null, command: dash >= 0 ? argv.slice(dash + 1) : [] });
		} else if (cmd === 'token') {
			const has = Boolean(readToken());
			console.log(has ? `${TOKEN} is set` : `${TOKEN} is not set`);
			process.exitCode = has ? 0 : 1;
		} else if (cmd === 'minutes') {
			let budget = 50;
			try {
				budget = get('environment.wokwi.monthlyMinutes', { config: load(undefined, { from: worktree }) }) ?? 50;
			} catch {
				// unreadable settings: the free plan's budget
			}
			const r = minutesReport({ budget });
			if (opts.includes('--json')) console.log(JSON.stringify(r));
			else if (opts.includes('--lines')) console.log(`${r.level === 'ok' ? 'ok' : 'warn'} ${r.text}`);
			else console.log(r.text);
		} else {
			console.error('usage: wokwi-run.mjs run --worktree DIR -- wokwi-cli|pytest [ARG...] | token [--worktree DIR] | minutes [--json|--lines]');
			process.exitCode = 3;
		}
	} catch (e) {
		console.error(`wokwi-run: ${e.message}`);
		process.exitCode = e instanceof WokwiError ? 2 : 1;
	}
}
