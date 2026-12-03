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
//
// Accounts of the older form, `environments.<ENV>.remote.accounts` with the variables DF_REMOTE_<ENV>_<ACCOUNT>_USER and
// _PASSWORD, are read for one release as accounts named <ENV>-<ACCOUNT>.
import fs from 'node:fs';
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
		if (a.userVar && a.userVar === a.passwordVar) problems.push(`${at}: userVar and passwordVar must differ`);
		for (const k of Object.keys(a))
			if (!['name', 'env', 'role', 'userVar', 'passwordVar'].includes(k))
				problems.push(`${at}.${k} is not a field (a value never goes in the settings)`);
	});
	return problems;
}

const legacyVar = (env, account, kind) => `DF_REMOTE_${env}_${account}_${kind}`.toUpperCase().replace(/-/g, '_');

// Every account the settings declare: qa.accounts first, then the older remote accounts (legacy: true) that no new one shadows.
export function allAccounts(config) {
	const own = (Array.isArray(config?.qa?.accounts) ? config.qa.accounts : [])
		.filter((a) => a && NAME.test(a.name ?? '') && ACCOUNT_ENVS.includes(a.env) && VAR.test(a.userVar ?? '') && VAR.test(a.passwordVar ?? ''))
		.map((a) => ({ name: a.name, env: a.env, role: a.role ?? null, userVar: a.userVar, passwordVar: a.passwordVar, legacy: false }));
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

// The MAESTRO_ variables of the accounts a factory walk may use (not ci): what the Maestro server is started with, by reference.
export const maestroVars = (config) =>
	[
		...new Set(
			allAccounts(config)
				.filter((a) => a.env !== 'ci')
				.flatMap((a) => [a.userVar, a.passwordVar]),
		),
	].filter((v) => /^MAESTRO_[A-Z0-9_]+$/.test(v));

// Every variable name an account uses, ci accounts included: what a factory run may not name in a command.
export const accountVars = (config) => [...new Set(allAccounts(config).flatMap((a) => [a.userVar, a.passwordVar]))];

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	try {
		const config = load();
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
		} else {
			console.error('usage: qa-accounts.mjs list [--json] | get NAME | remote-vars ENV [NAME] | vars');
			process.exit(2);
		}
	} catch (e) {
		console.error(`qa-accounts: ${e.message}`);
		process.exit(e instanceof AccountError ? e.code : 1);
	}
}
