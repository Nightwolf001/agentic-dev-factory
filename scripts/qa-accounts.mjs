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
//
// Inside a worktree that holds a run the settings are read as the owner keeps them: DF_CONFIG is ignored, and DF_STATE_DIR is
// kept only when it is the machine folder (~/.dev-factory) or a repository's own folder in it (install --isolate). Both are the
// caller's to set, and a file the run wrote could otherwise declare an account over another account's variables, or a seed
// command of its own.
//
// Accounts of the older form, `environments.<ENV>.remote.accounts` with the variables DF_REMOTE_<ENV>_<ACCOUNT>_USER and
// _PASSWORD, are read for one release as accounts named <ENV>-<ACCOUNT>.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from './config.mjs';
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
		for (const k of Object.keys(a))
			if (!['name', 'env', 'role', 'userVar', 'passwordVar', 'maestroSignInFlow'].includes(k))
				problems.push(`${at}.${k} is not a field (a value never goes in the settings)`);
	});
	return problems;
}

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

// The environment the settings are read with: inside a run, without the caller's DF_CONFIG, and with the machine folder as the
// state folder unless DF_STATE_DIR is that folder or one of its own. The machine folder is found from HOME, as everywhere else
// (a test points HOME at a folder of its own); a run cannot move HOME for these scripts, because the shell guard refuses setting it
// in a command that reaches one.
export function trustedEnv(env = process.env, cwd = process.cwd()) {
	if (!inRunTree(cwd)) return env;
	const machine = path.join(env.HOME || os.homedir(), '.dev-factory');
	const given = env.DF_STATE_DIR ? path.resolve(env.DF_STATE_DIR) : null;
	const kept = given && (given === machine || path.dirname(given) === machine) ? given : machine;
	const { DF_CONFIG, ...rest } = env;
	return { ...rest, DF_STATE_DIR: kept };
}

export const ciAllowed = (env = process.env, cwd = process.cwd()) =>
	!!env.CI && !['0', 'false'].includes(String(env.CI).toLowerCase()) && env.DF_ACTIVE !== '1' && !inRunTree(cwd);

export function offered(config, env = process.env, cwd = process.cwd()) {
	return allAccounts(config).filter((a) => a.env !== 'ci' || ciAllowed(env, cwd));
}

export class AccountError extends Error {
	constructor(message, code = 1) {
		super(message);
		this.code = code;
	}
}

export function account(config, name, env = process.env, cwd = process.cwd()) {
	const a = allAccounts(config).find((x) => x.name === name);
	if (!a) throw new AccountError(`no QA account called ${name} (qa.accounts; list them with qa-env.sh list)`);
	if (a.env === 'ci' && !ciAllowed(env, cwd))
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

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

// The account's own sign-in flow, as a file no run can have changed, or null for the plugin's login flow. A flow under
// .devfactory/ is the owner's folder beside the main checkout, never in git and never written by a run. Any other is a file the
// repository tracks, and the flow, the files beside it and the folders under it must be as HEAD has them and as the default branch
// has them: Maestro runs it with the account's values, so a flow a run had written could send them anywhere. A flow that names a
// file outside its folder (a ../ or an absolute path) is refused for the same reason.
export function signInFlow(a, worktree) {
	const rel = a?.maestroSignInFlow;
	if (!rel) return null;
	if (!flowPathOk(rel)) throw new AccountError(`${a.name}: maestroSignInFlow is not a path inside the repository`, 2);
	const top = git(worktree, 'rev-parse', '--show-toplevel');
	if (top.status !== 0) throw new AccountError(`${a.name}: the sign-in flow ${rel} needs a git worktree`, 3);
	const root = fs.realpathSync(top.stdout.trim());
	const refuse = (why) => {
		throw new AccountError(`${a.name}: the sign-in flow ${rel} ${why}; it is not run`, 3);
	};
	let base = root;
	if (rel.split('/')[0] === '.devfactory') {
		const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
		base = path.dirname(common);
	} else {
		if (git(root, 'ls-files', '--error-unmatch', '--', rel).status !== 0) refuse('is not tracked by the repository');
		const dir = path.posix.dirname(rel);
		if (git(root, 'status', '--porcelain', '--ignored', '--untracked-files=all', '--', dir).stdout.trim())
			refuse(`or a file in its folder (${dir}) is changed in the worktree`);
		const ref = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master'].find(
			(r) => git(root, 'rev-parse', '--verify', '-q', r).status === 0,
		);
		if (!ref) refuse('cannot be compared with the default branch (no origin/HEAD, origin/main or origin/master)');
		if (git(root, 'diff', '--quiet', ref, 'HEAD', '--', dir).status !== 0)
			refuse(`or a file in its folder (${dir}) is not as the default branch has it`);
	}
	const file = path.join(base, rel);
	let real;
	try {
		real = fs.realpathSync(file);
	} catch {
		throw new AccountError(`${a.name}: the sign-in flow ${rel} is not there`, 2);
	}
	if (!real.startsWith(`${fs.realpathSync(base)}/`)) refuse('leads outside the repository');
	const text = fs.readFileSync(real, 'utf8');
	if (/(^|[\s'"])\.\.[\\/]/.test(text) || /^\s*-?\s*(runFlow|runScript|file)\s*:\s*['"]?\//m.test(text)) refuse('names a file outside its folder');
	return real;
}

// Every variable name an account uses, ci accounts included: what a factory run may not name in a command.
export const accountVars = (config) => [...new Set(allAccounts(config).flatMap((a) => [a.userVar, a.passwordVar]))];

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	try {
		const config = load(undefined, { env: trustedEnv(), from: process.cwd() });
		if (cmd === 'list') {
			const list = offered(config);
			if (rest.includes('--json')) console.log(JSON.stringify(list.map(({ remote, ...a }) => a)));
			else for (const a of list) console.log([a.name, a.env, a.role ?? '-', a.legacy ? '(older form)' : ''].join('\t').trimEnd());
		} else if (cmd === 'get' && rest[0]) {
			const { remote, ...a } = account(config, rest[0]);
			console.log(JSON.stringify(a));
		} else if (cmd === 'remote-vars' && rest[0]) {
			const r = remoteVars(config, rest[0], rest[1] ?? '');
			if (r) console.log(`${r.userVar} ${r.passwordVar} ${r.account}`);
		} else if (cmd === 'vars') {
			for (const v of accountVars(config)) console.log(v);
		} else if (cmd === 'setting' && rest[0]) {
			const v = rest[0].split('.').reduce((o, k) => (o == null ? undefined : o[k]), config);
			if (typeof v === 'string' || typeof v === 'number') console.log(String(v));
		} else if (cmd === 'flow' && rest[0]) {
			const f = signInFlow(account(config, rest[0]), process.cwd());
			if (f) console.log(f);
		} else {
			console.error('usage: qa-accounts.mjs list [--json] | get NAME | remote-vars ENV [NAME] | vars | setting KEY | flow NAME');
			process.exit(2);
		}
	} catch (e) {
		console.error(`qa-accounts: ${e.message}`);
		process.exit(e instanceof AccountError ? e.code : 1);
	}
}
