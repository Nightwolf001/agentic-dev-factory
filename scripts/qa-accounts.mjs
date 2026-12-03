// The QA accounts model: one declaration, `qa.accounts`, of the accounts a walk signs in with, for a local stack, a staging or
// production deployment, or CI. Each names the variables that hold its user and password (`userVar`, `passwordVar`); the values
// live only in the state folder's .env.local or the CI secrets and never appear in arguments, output or evidence. This module
// handles names only.
//
//   qa-accounts.mjs list [--json]          the accounts offered here: name, env and role (and the variable names with --json)
//   qa-accounts.mjs get NAME               one account as JSON {name, env, role, userVar, passwordVar, legacy}; exit 1 unknown,
//                                          exit 3 refused (a ci account outside CI or inside a factory run)
//   qa-accounts.mjs remote-vars ENV [NAME] "<userVar> <passwordVar> <account>" for `e2e-env.sh up --remote ENV --account NAME`
//   qa-accounts.mjs vars                   every variable name an account uses, one per line (what the guard refuses to name)
//   qa-accounts.mjs setting KEY            one setting (a string or number), read as the scripts of the accounts read them
//   qa-accounts.mjs flow NAME              the absolute path of the account's own sign-in flow after its checks (exit 3 when it
//                                          may not run), or nothing when the account uses the plugin's login flow
//   qa-accounts.mjs webscript NAME         the absolute path of the account's own web sign-in script after the same checks as a
//                                          flow, or nothing for the plugin's (qa/playwright/sign-in.mjs)
//   qa-accounts.mjs web NAME               the account's web sign-in settings as JSON {url, userSelector, passwordSelector,
//                                          submitSelector, successSelector}, the defaults filled in
//   qa-accounts.mjs playwright             the Playwright entry file (index.mjs of the package qa.playwrightPath names, else the
//                                          plugin's or the global one); in a run never one a run could have written
//   qa-accounts.mjs context                {trusted, home, envFile, envFallback}: whether the caller is trusted less (below), and
//                                          the state files the values are read from (names of files only; nothing is read)
// Every command takes --caller DIR, the folder the script that runs it was called from.
//
// Whom to trust is decided from the disk, never from the caller, because an agent runs code as this same user and can set any
// variable or folder: the scripts are "in a run" when DF_ACTIVE is 1, when the folder they work in or were called from holds a run
// (.dev-factory/run.json at it or above), or when any worktree of that repository holds a run of an agent (a registered worktree or
// one under its worktree root, whatever role but the scheduler's). Then the settings are the shipped defaults and the repository's
// own .devfactory/config.json only (no DF_CONFIG, no user layer), the home is the one the password database gives (not HOME), the
// state folder is the machine folder or a folder in it, no ci account is offered, and git runs without the caller's GIT_*.
//
// Accounts of the older form, `environments.<ENV>.remote.accounts` with the variables DF_REMOTE_<ENV>_<ACCOUNT>_USER and
// _PASSWORD, are read for one release as accounts named <ENV>-<ACCOUNT>.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { layers, load, merge } from './config.mjs';
import { isMain } from './is-main.mjs';

export const ACCOUNT_ENVS = ['local', 'staging', 'production', 'ci'];
export const NAME = /^[A-Za-z0-9_-]+$/;
export const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The problems of a qa.accounts value, as config.mjs validate reports them.
export function accountProblems(list) {
	if (list === undefined) return [];
	if (!Array.isArray(list)) return ['qa.accounts must be a list of {name, env, role?, userVar, passwordVar}'];
	const problems = [];
	const seen = new Set();
	list.forEach((a, i) => {
		const at = `qa.accounts[${i}]`;
		if (!a || typeof a !== 'object' || Array.isArray(a)) return problems.push(`${at} must be an object {name, env, role?, userVar, passwordVar}`);
		if (typeof a.name !== 'string' || !NAME.test(a.name)) problems.push(`${at}.name must be letters, digits, - and _`);
		else if (seen.has(a.name)) problems.push(`${at}.name ${a.name} is used twice`);
		else seen.add(a.name);
		if (!ACCOUNT_ENVS.includes(a.env)) problems.push(`${at}.env must be one of ${ACCOUNT_ENVS.join(', ')}`);
		if (a.role !== undefined && a.role !== null && !(typeof a.role === 'string' && NAME.test(a.role)))
			problems.push(`${at}.role must be a name (letters, digits, - and _) or left out`);
		for (const k of ['userVar', 'passwordVar'])
			if (typeof a[k] !== 'string' || !VAR.test(a[k]))
				problems.push(`${at}.${k} must name an environment variable (the value lives in .env.local)`);
			// Maestro hands every MAESTRO_ variable of its environment to every flow it runs, the agent's own included
			else if (/^MAESTRO_/i.test(a[k]))
				problems.push(`${at}.${k} must not start with MAESTRO_: Maestro gives those to every flow; the sign-in hands the values on itself`);
		if (a.userVar && a.userVar === a.passwordVar) problems.push(`${at}: userVar and passwordVar must differ`);
		if (a.maestroSignInFlow !== undefined && a.maestroSignInFlow !== null && !flowPathOk(a.maestroSignInFlow))
			problems.push(`${at}.maestroSignInFlow must be a .yaml or .yml file inside the repository, as a relative path without ..`);
		if (a.webSignInScript !== undefined && a.webSignInScript !== null && !scriptPathOk(a.webSignInScript))
			problems.push(`${at}.webSignInScript must be a .mjs, .js or .cjs file inside the repository, as a relative path without ..`);
		if (a.web !== undefined && a.web !== null) {
			if (typeof a.web !== 'object' || Array.isArray(a.web))
				problems.push(`${at}.web must be an object {url, userSelector, passwordSelector, submitSelector, successSelector}`);
			else
				for (const [k, v] of Object.entries(a.web)) {
					if (!WEB_KEYS.includes(k)) problems.push(`${at}.web.${k} is not a field (a value never goes in the settings)`);
					else if (typeof v !== 'string' || !v.trim()) problems.push(`${at}.web.${k} must be a non-empty string`);
					else if (k === 'url' && !webUrlOk(v))
						problems.push(`${at}.web.url must be an http(s) address with no user or password, or a path starting with /`);
				}
		}
		for (const k of Object.keys(a))
			if (!['name', 'env', 'role', 'userVar', 'passwordVar', 'maestroSignInFlow', 'webSignInScript', 'web'].includes(k))
				problems.push(`${at}.${k} is not a field (a value never goes in the settings)`);
	});
	return problems;
}

export const WEB_KEYS = ['url', 'userSelector', 'passwordSelector', 'submitSelector', 'successSelector'];
export const WEB_DEFAULTS = {
	url: '/login',
	userSelector: 'input[type=email], input[name=email], input[name=username], input[autocomplete=username]',
	passwordSelector: 'input[type=password]',
	submitSelector: 'button[type=submit], input[type=submit]',
	successSelector: null,
};
function webUrlOk(v) {
	if (/^\/(?!\/)/.test(v)) return true;
	try {
		const u = new URL(v);
		return /^https?:$/.test(u.protocol) && !u.username && !u.password;
	} catch {
		return false;
	}
}
const relPathOk = (p) => typeof p === 'string' && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\\');
const scriptPathOk = (p) => relPathOk(p) && /\.(mjs|cjs|js)$/.test(p);

const flowPathOk = (p) => typeof p === 'string' && /\.ya?ml$/.test(p) && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\\');

const legacyVar = (env, account, kind) => `DF_REMOTE_${env}_${account}_${kind}`.toUpperCase().replace(/-/g, '_');

// Every account the settings declare: qa.accounts first, then the older remote accounts (legacy: true) that no new one shadows.
export function allAccounts(config) {
	const own = (Array.isArray(config?.qa?.accounts) ? config.qa.accounts : [])
		.filter((a) => a && NAME.test(a.name ?? '') && ACCOUNT_ENVS.includes(a.env) && VAR.test(a.userVar ?? '') && VAR.test(a.passwordVar ?? ''))
		.map((a) => ({
			name: a.name,
			env: a.env,
			role: a.role ?? null,
			userVar: a.userVar,
			passwordVar: a.passwordVar,
			maestroSignInFlow: flowPathOk(a.maestroSignInFlow) ? a.maestroSignInFlow : null,
			webSignInScript: scriptPathOk(a.webSignInScript) ? a.webSignInScript : null,
			web: a.web && typeof a.web === 'object' && !Array.isArray(a.web) ? a.web : null,
			legacy: false,
		}));
	const names = new Set(own.map((a) => a.name));
	const legacy = [];
	for (const [envName, e] of Object.entries(config?.environments ?? {})) {
		const accounts = e?.remote?.accounts;
		if (!NAME.test(envName) || !Array.isArray(accounts)) continue;
		for (const acct of accounts) {
			if (typeof acct !== 'string' || !NAME.test(acct)) continue;
			const name = `${envName}-${acct}`;
			if (names.has(name)) continue;
			names.add(name);
			legacy.push({
				name,
				env: envName === 'production' ? 'production' : 'staging',
				role: acct,
				userVar: legacyVar(envName, acct, 'USER'),
				passwordVar: legacyVar(envName, acct, 'PASSWORD'),
				legacy: true,
				remote: { env: envName, account: acct },
			});
		}
	}
	return [...own, ...legacy];
}

// A ci account is for the CI server's own jobs: it is offered only where CI is set and never inside a factory run, so an agent
// never sees one.
// DF_ACTIVE and CI are the caller's to set, so a worktree that holds a run (a .dev-factory/run.json at `cwd` or above) refuses too,
// whatever they say: an agent works inside one.
export function inRunTree(cwd = process.cwd()) {
	for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, '.dev-factory', 'run.json'))) return true;
		if (path.dirname(dir) === dir) return false;
	}
}

// git as these scripts run it: none of the caller's GIT_* (GIT_DIR, GIT_INDEX_FILE, GIT_CEILING_DIRECTORIES...) can point it elsewhere
const cleanGitEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: cleanGitEnv() });

// The user's home from the password database: HOME is the caller's to set.
export const realHome = () => os.userInfo().homedir;

// The settings in a run: the shipped defaults and the nearest .devfactory/config.json (or the older file) at or above `from`. The
// user layer is left out (its folder would be the caller's to choose), and so is DF_CONFIG.
export function ownerConfig(from) {
	const none = path.join(path.sep, 'nonexistent', 'df-no-user-layer');
	return layers({ from, env: { HOME: none, DF_STATE_DIR: none } })
		.filter((l) => l.name !== 'user')
		.reduce((acc, l) => merge(acc, l.data), {});
}

const runOfAgent = (dir) => {
	try {
		const run = JSON.parse(fs.readFileSync(path.join(dir, '.dev-factory', 'run.json'), 'utf8'));
		return !!run && run.role !== 'scheduler';
	} catch {
		return false;
	}
};

// Whether any worktree of the repository `dir` is in holds an agent's run: the worktrees git has registered and the folders under
// the repository's worktree root.
export function repoHasRuns(dir) {
	const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
	if (common.status !== 0) return false;
	const main = path.dirname(common.stdout.trim());
	const dirs = new Set(
		git(main, 'worktree', 'list', '--porcelain')
			.stdout.split('\n')
			.filter((l) => l.startsWith('worktree '))
			.map((l) => l.slice(9)),
	);
	const configured = String(ownerConfig(main)?.git?.worktreeRoot || '../.worktrees/{repo}');
	const root = path.resolve(main, configured.replaceAll('{repo}', path.basename(main)));
	try {
		for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) dirs.add(path.join(root, e.name));
	} catch {
		// no worktree root yet
	}
	return [...dirs].some(runOfAgent);
}

// -> {trusted, home, stateDir, envFile, envFallback} for a script working in `cwd`, called from `caller`
export function trustContext({ env = process.env, cwd = process.cwd(), caller = cwd } = {}) {
	const dirs = [...new Set([cwd, caller].filter(Boolean).map((d) => path.resolve(d)))];
	const trusted = env.DF_ACTIVE === '1' || dirs.some((d) => inRunTree(d) || repoHasRuns(d));
	const home = trusted ? realHome() : env.HOME || os.homedir();
	const machine = path.join(home, '.dev-factory');
	const given = env.DF_STATE_DIR ? path.resolve(env.DF_STATE_DIR) : null;
	const state = trusted ? (given && (given === machine || path.dirname(given) === machine) ? given : machine) : given || machine;
	return { trusted, home, stateDir: state, envFile: path.join(state, '.env.local'), envFallback: path.join(machine, '.env.local') };
}

export const ciAllowed = (env = process.env, cwd = process.cwd(), trusted = false) =>
	!trusted && !!env.CI && !['0', 'false'].includes(String(env.CI).toLowerCase()) && env.DF_ACTIVE !== '1' && !inRunTree(cwd);

export function offered(config, env = process.env, cwd = process.cwd(), trusted = false) {
	return allAccounts(config).filter((a) => a.env !== 'ci' || ciAllowed(env, cwd, trusted));
}

export class AccountError extends Error {
	constructor(message, code = 1) {
		super(message);
		this.code = code;
	}
}

export function account(config, name, env = process.env, cwd = process.cwd(), trusted = false) {
	const a = allAccounts(config).find((x) => x.name === name);
	if (!a) throw new AccountError(`no QA account called ${name} (qa.accounts; list them with qa-env.sh list)`);
	if (a.env === 'ci' && !ciAllowed(env, cwd, trusted))
		throw new AccountError(
			`${name} is a ci account: it is used only by the CI server's own jobs (CI set, outside a factory run and its worktree)`,
			3,
		);
	return a;
}

// The account `e2e-env.sh up --remote ENV --account NAME` records: a qa.accounts entry of that name for a deployed environment, else
// the older DF_REMOTE_<ENV>_<NAME>_* pair, as before. Without a name, the remote's default account, else its first.
export function remoteVars(config, envName, name = '') {
	const remote = config?.environments?.[envName]?.remote ?? {};
	const own = name ? allAccounts(config).find((a) => !a.legacy && a.name === name) : null;
	if (own) {
		// a production remote takes a production account and any other remote a staging one: an account is never used on an
		// environment it was not declared for
		const want = envName === 'production' ? 'production' : 'staging';
		if (own.env !== want)
			throw new AccountError(`${name} is a ${own.env} account; the remote environment ${envName} signs in with a ${want} one`);
		return { userVar: own.userVar, passwordVar: own.passwordVar, account: name };
	}
	const accounts = Array.isArray(remote.accounts) ? remote.accounts : [];
	const acct = name || remote.defaultAccount || accounts[0] || '';
	if (!acct) return null;
	if (!accounts.includes(acct)) throw new AccountError(`${acct} is not one of environments.${envName}.remote.accounts, nor a qa.accounts entry`);
	return { userVar: legacyVar(envName, acct, 'USER'), passwordVar: legacyVar(envName, acct, 'PASSWORD'), account: acct };
}

// The account's own sign-in flow, as a file no run can have changed, or null for the plugin's login flow. A flow under
// .devfactory/ is the owner's folder beside the main checkout, never in git and never written by a run. Any other must be, with every
// file in its folder and the folders under it, exactly the blobs the default branch has on the remote now: the default branch is
// asked of the remote (ls-remote) and fetched into a private ref, and each working file is hashed (git hash-object), so no local ref,
// index flag (skip-worktree, assume-unchanged) or commit of the run counts. Maestro runs it with the account's values, so a flow a
// run had written could send them anywhere; for the same reason a flow that names a file outside its folder (a path that climbs out
// however it is written, or an absolute one) is refused.
export function signInFlow(a, worktree) {
	const rel = a?.maestroSignInFlow;
	if (!rel) return null;
	if (!flowPathOk(rel)) throw new AccountError(`${a.name}: maestroSignInFlow is not a path inside the repository`, 2);
	const { real, dir, refuse } = ownerFile(a, worktree, rel, 'the sign-in flow');
	const text = fs.readFileSync(real, 'utf8');
	for (const m of text.matchAll(/(?:^|[\s{,-])(?:runFlow|runScript|file)\s*:\s*['"]?([^'"\s#{},]+)/gm)) {
		const target = m[1];
		const resolved = path.posix.normalize(path.posix.join(dir, target));
		const inside = dir === '.' ? resolved !== '..' && !resolved.startsWith('../') : resolved.startsWith(`${dir}/`);
		if (target.startsWith('/') || target.startsWith('~') || !inside) refuse(`names a file outside its folder (${target})`);
	}
	return real;
}

// The account's own web sign-in script under the same rule as a flow (it runs with the account's values), or null for the plugin's.
export function webSignInScript(a, worktree) {
	const rel = a?.webSignInScript;
	if (!rel) return null;
	if (!scriptPathOk(rel)) throw new AccountError(`${a.name}: webSignInScript is not a path inside the repository`, 2);
	return ownerFile(a, worktree, rel, 'the web sign-in script').real;
}

// The account's web sign-in settings, the defaults filled in.
export function webSettings(a) {
	return {
		...WEB_DEFAULTS,
		...Object.fromEntries(Object.entries(a?.web ?? {}).filter(([k, v]) => WEB_KEYS.includes(k) && typeof v === 'string' && v)),
	};
}

// -> {real, dir, refuse}: a file under .devfactory/ of the main checkout, or a repository file that, with its folder, is blob for
// blob the default branch as the remote has it now.
function ownerFile(a, worktree, rel, what) {
	const top = git(worktree, 'rev-parse', '--show-toplevel');
	if (top.status !== 0) throw new AccountError(`${a.name}: ${what} ${rel} needs a git worktree`, 3);
	const root = fs.realpathSync(top.stdout.trim());
	const refuse = (why) => {
		throw new AccountError(`${a.name}: ${what} ${rel} ${why}; it is not run`, 3);
	};
	const dir = path.posix.dirname(rel);
	let base = root;
	if (rel.split('/')[0] === '.devfactory') {
		base = path.dirname(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim());
	} else {
		const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(git(root, 'ls-remote', '--symref', 'origin', 'HEAD').stdout)?.[1];
		if (!head) refuse('cannot be compared with the default branch: the remote origin does not answer with one');
		const ref = 'refs/dev-factory/sign-in-check';
		if (git(root, 'fetch', '-q', '--no-tags', 'origin', `+refs/heads/${head}:${ref}`).status !== 0)
			refuse(`cannot be compared with the default branch: ${head} could not be fetched from origin`);
		const blobs = new Map();
		for (const line of git(root, 'ls-tree', '-r', ref, '--', dir).stdout.split('\n')) {
			const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
			if (m) blobs.set(m[2], m[1]);
		}
		if (!blobs.has(rel)) refuse(`is not on the default branch (${head}) of the remote`);
		const working = [];
		const walk = (d) => {
			for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
				const p = path.posix.join(d, e.name);
				if (e.isDirectory()) walk(p);
				else working.push(p);
			}
		};
		walk(dir);
		const differs = working.length !== blobs.size || working.some((p) => blobs.get(p) !== git(root, 'hash-object', '--', p).stdout.trim());
		if (differs) refuse(`or a file in its folder (${dir}) is not as the default branch (${head}) has it on the remote`);
	}
	const file = path.join(base, rel);
	let real;
	try {
		real = fs.realpathSync(file);
	} catch {
		throw new AccountError(`${a.name}: ${what} ${rel} is not there`, 2);
	}
	if (!real.startsWith(`${fs.realpathSync(base)}/`)) refuse('leads outside the repository');
	return { real, dir, refuse };
}

// The Playwright the web sign-in loads: index.mjs of the package qa.playwrightPath names, else of playwright or playwright-core in
// the plugin's node_modules or the global npm folder. Inside a run it must lie where no run can write (not the repository, its
// worktrees, the state folder or a temporary folder), because it runs with the account's values.
export function playwrightEntry(config, { trusted = false, cwd = process.cwd(), stateDir = null } = {}) {
	const candidates = [];
	const set = config?.qa?.playwrightPath;
	if (typeof set === 'string' && set) candidates.push(set);
	else {
		const plugin = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
		for (const n of ['playwright', 'playwright-core']) candidates.push(path.join(plugin, 'node_modules', n));
		const npm = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', env: { PATH: SAFE_PATH, HOME: realHome() } });
		if (npm.status === 0 && npm.stdout.trim())
			for (const n of ['playwright', 'playwright-core']) candidates.push(path.join(npm.stdout.trim(), n));
	}
	for (const c of candidates) {
		const entry = path.join(c, 'index.mjs');
		if (!fs.existsSync(entry)) continue;
		const real = fs.realpathSync(entry);
		if (trusted) {
			const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
			const main = common.status === 0 ? path.dirname(common.stdout.trim()) : null;
			const top = git(cwd, 'rev-parse', '--show-toplevel').stdout.trim();
			const configured = String(ownerConfig(main ?? cwd)?.git?.worktreeRoot || '../.worktrees/{repo}');
			const roots = [
				main,
				top,
				main && path.resolve(main, configured.replaceAll('{repo}', path.basename(main))),
				stateDir,
				os.tmpdir(),
				'/tmp',
				'/private/tmp',
				'/var/folders',
				'/private/var/folders',
			]
				.filter(Boolean)
				.map((d) => {
					try {
						return fs.realpathSync(d);
					} catch {
						return path.resolve(d);
					}
				});
			if (roots.some((d) => real === d || real.startsWith(`${d}/`)))
				throw new AccountError(`the Playwright at ${c} is in a folder a run can write; set qa.playwrightPath to one outside it`, 3);
		}
		return real;
	}
	throw new AccountError('no Playwright found: set qa.playwrightPath to the folder of the playwright package (it holds index.mjs)', 2);
}
const SAFE_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';

// Every variable name an account uses, ci accounts included: what a factory run may not name in a command.
export const accountVars = (config) => [...new Set(allAccounts(config).flatMap((a) => [a.userVar, a.passwordVar]))];

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const at = argv.indexOf('--caller');
	const caller = at > -1 ? argv[at + 1] : process.cwd();
	if (at > -1) argv.splice(at, 2);
	const [cmd, ...rest] = argv;
	try {
		const ctx = trustContext({ caller });
		const config = ctx.trusted ? ownerConfig(process.cwd()) : load(undefined, { from: process.cwd() });
		if (cmd === 'list') {
			const list = offered(config, process.env, process.cwd(), ctx.trusted);
			if (rest.includes('--json')) console.log(JSON.stringify(list.map(({ remote, ...a }) => a)));
			else for (const a of list) console.log([a.name, a.env, a.role ?? '-', a.legacy ? '(older form)' : ''].join('\t').trimEnd());
		} else if (cmd === 'get' && rest[0]) {
			const { remote, ...a } = account(config, rest[0], process.env, process.cwd(), ctx.trusted);
			console.log(JSON.stringify(a));
		} else if (cmd === 'remote-vars' && rest[0]) {
			const r = remoteVars(config, rest[0], rest[1] ?? '');
			if (r) console.log(`${r.userVar} ${r.passwordVar} ${r.account}`);
		} else if (cmd === 'vars') {
			// what the pass drops from its environment: the accounts as a run reads them and as the person's own settings declare them
			const all = new Set([...accountVars(ownerConfig(process.cwd())), ...accountVars(load(undefined, { from: process.cwd() }))]);
			for (const v of all) console.log(v);
		} else if (cmd === 'setting' && rest[0]) {
			const v = rest[0].split('.').reduce((o, k) => (o == null ? undefined : o[k]), config);
			if (typeof v === 'string' || typeof v === 'number') console.log(String(v));
		} else if (cmd === 'flow' && rest[0]) {
			const f = signInFlow(account(config, rest[0], process.env, process.cwd(), ctx.trusted), process.cwd());
			if (f) console.log(f);
		} else if (cmd === 'webscript' && rest[0]) {
			const f = webSignInScript(account(config, rest[0], process.env, process.cwd(), ctx.trusted), process.cwd());
			if (f) console.log(f);
		} else if (cmd === 'web' && rest[0]) {
			console.log(JSON.stringify(webSettings(account(config, rest[0], process.env, process.cwd(), ctx.trusted))));
		} else if (cmd === 'playwright') {
			console.log(playwrightEntry(config, { trusted: ctx.trusted, cwd: process.cwd(), stateDir: ctx.stateDir }));
		} else if (cmd === 'context') {
			console.log(JSON.stringify({ trusted: ctx.trusted, home: ctx.home, envFile: ctx.envFile, envFallback: ctx.envFallback }));
		} else {
			console.error(
				'usage: qa-accounts.mjs [--caller DIR] list [--json] | get NAME | remote-vars ENV [NAME] | vars | setting KEY | flow NAME | webscript NAME | web NAME | playwright | context',
			);
			process.exit(2);
		}
	} catch (e) {
		console.error(`qa-accounts: ${e.message}`);
		process.exit(e instanceof AccountError ? e.code : 1);
	}
}
