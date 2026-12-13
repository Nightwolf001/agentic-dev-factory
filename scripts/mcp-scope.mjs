// Which MCP servers are on, at which scope, and what the factory has added to Claude Code. The pure planning behind
// scripts/mcp.mjs (that file is the command line), plus the small reads it shares: the catalog, the text of `claude mcp list`
// and the legacy .mcp.json.
//
//   desired(layers)         the servers the settings layers turn on: { id, scope: 'user' | 'project', required }
//   planSync(...)           what to add to and remove from Claude's user and local scopes to match it
//   applySync(plan, ...)    runs `claude mcp add-json` / `claude mcp remove`, and records in <machine folder>/managed.json what it did
//   writePassConfig(...)    the generated .devfactory/mcp.json a scheduled pass is started with
//   secretsReport(...)      which variables the wanted servers read, set or empty (never a value)
//   planLegacyMigration     which entries of an old .mcp.json are the catalog's own
//
// Ownership: managed.json records the servers the factory added, per scope (and per repository for the local scope). Only
// those are ever removed, and only while Claude still holds them as the factory wrote them (the record's hash). A server Claude has from elsewhere (a hand-made user entry, a claude.ai connector) is used as it is.
import { execFileSync } from 'node:child_process';
import { SCRIPTED } from './sources/common.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { layers, merge, requiredServers } from './config.mjs';
import { entry as legacyJiraEntry } from './jira-mcp-config.mjs';
import { ensureProjectDir, PROJECT_FILES, projectRoot } from './project-dir.mjs';
import { machineDir, parseEnvText } from './state-env.mjs';

const CATALOG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'catalog.json');

export const catalog = () => JSON.parse(fs.readFileSync(CATALOG, 'utf8')).servers;
// A server flagged `"passes": false` is for a person's own sessions only and a scheduled pass never starts it, opens its hosts or
// allows its tools: the firmware servers drive a board or a paid simulator from the host (flash, monitor, Wokwi minutes), outside
// the toolchain container and outside the shell guard that limits those to the flasher and the Wokwi runner.
export const inPasses = (id, cat = catalog()) => cat[id]?.passes !== false;
// The secrets the factory itself reads, not a server: each with its purpose and the settings that make it needed ({path: value}).
export const secretCatalog = () => JSON.parse(fs.readFileSync(CATALOG, 'utf8')).secrets ?? {};

export function readProject(file) {
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { mcpServers: {} };
}

// Every `claude` this plugin runs goes through here, so a test can put a fake in its place.
export const claudeBin = (env = process.env) => env.DF_CLAUDE_BIN || 'claude';

// ---- what Claude already knows about: the text of `claude mcp list` ----

// "name: target - status" lines. A name may contain colons (plugin:dev-factory:notion), never a colon and a space.
export function parseListing(text) {
	return String(text ?? '')
		.split('\n')
		.map((line) => {
			const m = /^(.+?): (.*)$/.exec(line.trim());
			return m ? { name: m[1], rest: m[2] } : null;
		})
		.filter(Boolean);
}

// The entry that is this catalog server, however it was added: by its own name (user, project or local scope), as the
// plugin's own server, or as a claude.ai connector of that name. Other plugins' servers with a similar name are not it.
export function findServer(id, entries) {
	const lower = (e) => e.name.toLowerCase();
	return (
		entries.find((e) => e.name === id) ??
		entries.find((e) => e.name === `plugin:dev-factory:${id}`) ??
		entries.find((e) => lower(e).startsWith(`claude.ai ${id}`))
	);
}

export function stateOf(rest) {
	// the line is "<command and arguments> - <status>": the status is what follows the last " - ", never a word in the command
	const text = String(rest ?? '');
	const status = text.includes(' - ') ? text.slice(text.lastIndexOf(' - ') + 3) : text;
	if (/pending approval/i.test(status)) return 'pending approval';
	if (/needs auth/i.test(status)) return 'needs login';
	if (/failed/i.test(status)) return 'failed';
	if (/connected/i.test(status)) return 'connected';
	return 'not started';
}

// ---- what the settings say ----

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const toggles = (layer) => (isObject(layer?.data?.mcp?.servers) ? layer.data.mcp.servers : {});

// The servers to have on. A user-layer `true` is every project, else a project-layer `true` is this one. A project-layer `false`
// takes a user-level server out of this result, which the generated pass config honours; Claude's own scopes cannot (a user-scope
// server is there for every project), which is why planSync is also told which ids the user layer has on. A required server (requiredServers(config): playwright, and maestro once a mobile app is set) is
// always present, at the layer that names it, else at its defaultScope when the catalog requires it and at project scope when only
// this repository's settings do.
export function desired(ls = layers(), cat = catalog()) {
	const user = toggles(ls.find((l) => l.name === 'user'));
	const project = toggles(ls.find((l) => l.name === 'project'));
	const required = requiredServers(
		ls.reduce((acc, l) => merge(acc, l.data), {}),
		cat,
	);
	const out = [];
	for (const [id, s] of Object.entries(cat)) {
		const must = required.includes(id);
		let scope = user[id] === true ? 'user' : project[id] === true ? 'project' : null;
		if (project[id] === false && !must) continue;
		// a server the catalog requires is wanted everywhere, at its defaultScope; one this repository's settings make required
		// (maestro for a mobile app) is this project's: at user scope the next sync in another repository would remove it again
		if (!scope && must) scope = s.required === true && s.defaultScope !== 'project' ? 'user' : 'project';
		if (scope) out.push({ id, scope, required: must });
	}
	return out;
}

// The ids the user layer turns on: what stays in Claude's user scope whatever one project says.
export function userEnabled(ls = layers()) {
	const user = toggles(ls.find((l) => l.name === 'user'));
	return Object.keys(user).filter((id) => user[id] === true);
}

// ---- what the factory added to Claude, kept in <machine folder>/managed.json ----

export const managedFile = (env = process.env) => path.join(machineDir(env), 'managed.json');

const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

// ---- the record of an added MCP server: { id, scope, command, args, envNames, hash } (url in place of command for a remote one) ----
// The record keeps what the factory wrote, never a value: variable names only. The hash is a sha256 of the canonical entry, so a
// later change by a person is seen before a removal. An older managed.json listed ids only: such an entry is read as { id, scope }.

// The entry as Claude holds it, with the defaults Claude fills in (type, an empty env or headers), keys sorted, so the entry the
// factory wrote and the one Claude stored compare equal.
export function canonicalEntry(config) {
	if (!isObject(config)) return null;
	const out = { ...config };
	out.type ??= out.url ? 'http' : 'stdio';
	if (out.command !== undefined) {
		out.args ??= [];
		out.env ??= {};
	}
	if (out.url !== undefined) out.headers ??= {};
	const sort = (v) =>
		Array.isArray(v)
			? v.map(sort)
			: isObject(v)
				? Object.fromEntries(
						Object.keys(v)
							.sort()
							.map((k) => [k, sort(v[k])]),
					)
				: v;
	return sort(out);
}

export const entryHash = (config) =>
	createHash('sha256')
		.update(JSON.stringify(canonicalEntry(config)))
		.digest('hex');

export function serverRecord(id, scope, config) {
	const rec = { id, scope };
	if (config.url !== undefined) rec.url = config.url;
	if (config.command !== undefined) {
		rec.command = config.command;
		rec.args = Array.isArray(config.args) ? [...config.args] : [];
	}
	rec.envNames = Object.keys(isObject(config.env) ? config.env : {});
	rec.hash = entryHash(config);
	return rec;
}

// The top-level fields in which two entries differ, by name only: a value can be a secret.
export function changedFields(a, b) {
	const x = canonicalEntry(a) ?? {};
	const y = canonicalEntry(b) ?? {};
	return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !isDeepStrictEqual(x[k], y[k])).sort();
}

// Claude's own config file (read, never written): $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json.
export const claudeConfigFile = (env = process.env) =>
	env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(env.HOME || os.homedir(), '.claude.json');

// The entry Claude holds for `id` at `scope` ('user', or 'project' for the local scope of `repo`): the object, null when Claude has
// none there, undefined when the file cannot be read.
export function claudeEntry(id, scope, repo, env = process.env) {
	let text;
	try {
		text = fs.readFileSync(claudeConfigFile(env), 'utf8');
	} catch (e) {
		// no config file at all: Claude holds no server
		return e?.code === 'ENOENT' ? null : undefined;
	}
	let doc;
	try {
		doc = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (scope === 'user') return doc?.mcpServers?.[id] ?? null;
	// the local scope is keyed by a path Claude chose: match it by its real path, so /tmp and /private/tmp are one folder
	const want = repoKey(repo);
	for (const [key, project] of Object.entries(isObject(doc?.projects) ? doc.projects : {}))
		if (want && repoKey(key) === want && project?.mcpServers?.[id]) return project.mcpServers[id];
	return null;
}

const recordOf = (item, scope) => {
	if (typeof item === 'string') return { id: item, scope };
	if (!isObject(item) || typeof item.id !== 'string') return null;
	const rec = { ...item, scope };
	if (typeof rec.hash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.hash)) delete rec.hash;
	return rec;
};

// A missing file claims nothing. One that is not JSON claims nothing either, but it is kept as managed.json.bad and said so,
// because the next write would replace the record of what the factory added.
export function readManaged(env = process.env) {
	const file = managedFile(env);
	let raw = {};
	let text = null;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch {
		// no file yet
	}
	if (text !== null) {
		try {
			raw = JSON.parse(text);
		} catch {
			try {
				fs.copyFileSync(file, `${file}.bad`);
			} catch {
				// the warning below still says it
			}
			process.stderr.write(
				`warning: ${file} is not valid JSON, so no server in it is treated as added by dev-factory; a copy is kept as ${file}.bad\n`,
			);
		}
	}
	const out = {};
	for (const kind of ['mcp', 'plugins']) {
		const part = isObject(raw?.[kind]) ? raw[kind] : {};
		const local = isObject(part.local) ? part.local : {};
		if (kind === 'plugins') {
			out[kind] = { user: names(part.user), local: Object.fromEntries(Object.entries(local).map(([repo, ids]) => [repo, names(ids)])) };
			continue;
		}
		// the ids, as every reader uses them, and beside them the records (an id from an older file is a record with no hash)
		const recs = (list, scope) => (Array.isArray(list) ? list.map((x) => recordOf(x, scope)).filter(Boolean) : []);
		const user = recs(part.user, 'user');
		const locals = Object.entries(local).map(([repo, list]) => [repo, recs(list, 'project')]);
		out.mcp = {
			user: user.map((r) => r.id),
			local: Object.fromEntries(locals.map(([repo, list]) => [repo, list.map((r) => r.id)])),
			records: {
				user: Object.fromEntries(user.map((r) => [r.id, r])),
				local: Object.fromEntries(locals.map(([repo, list]) => [repo, Object.fromEntries(list.map((r) => [r.id, r]))])),
			},
		};
	}
	// plugins the factory disabled at a repository's local scope: { [repoRealPath]: [ids] }. Present only when something is recorded.
	const disabled = isObject(raw?.plugins?.disabled) ? raw.plugins.disabled : {};
	const kept = Object.entries(disabled)
		.map(([repo, ids]) => [repo, names(ids)])
		.filter(([, ids]) => ids.length);
	if (kept.length) out.plugins.disabled = Object.fromEntries(kept);
	return out;
}

// Written beside the file and renamed over it, so a reader never sees half of it.
// The MCP part is written as records: each id in the lists with its record, or { id, scope } when it has none.
export function writeManaged(env, data) {
	const file = managedFile(env);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	const mcp = data?.mcp ?? { user: [], local: {} };
	const records = mcp.records ?? { user: {}, local: {} };
	const asRecords = (ids, scope, known = {}) => names(ids).map((id) => recordOf(known[id] ?? id, scope));
	const out = {
		...data,
		mcp: {
			user: asRecords(mcp.user, 'user', records.user),
			local: Object.fromEntries(Object.entries(mcp.local ?? {}).map(([repo, ids]) => [repo, asRecords(ids, 'project', records.local?.[repo])])),
		},
	};
	fs.writeFileSync(tmp, `${JSON.stringify(out, null, '\t')}\n`);
	fs.renameSync(tmp, file);
}

// The checkout the git folder belongs to: from a linked worktree, the main checkout. Claude's local scope is keyed by a path, and
// every session starts in the main checkout, so that is the path to use. Falls back to the folder that holds .git.
export function mainCheckout(from = process.cwd()) {
	const root = projectRoot(from);
	if (!root) return null;
	try {
		// no --path-format=absolute (git 2.31): the answer is relative to the folder asked from
		const common = path.resolve(
			root,
			execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
		);
		if (path.basename(common) === '.git') return path.dirname(common);
	} catch {
		// not a git folder git can read: the folder with .git is the best answer
	}
	return root;
}

// The local scope is keyed by the repository's real path.
export function repoKey(repo) {
	if (!repo) return null;
	try {
		return fs.realpathSync(repo);
	} catch {
		return path.resolve(repo);
	}
}

// What to do to Claude's user and local scopes so they match `want`. `scope: 'project'` here is Claude's `local`.
//   add     wanted, and not recorded as ours at that scope (a scope change is one remove plus one add)
//   remove  recorded as ours at a scope where it is no longer wanted. A user-scope server is there for every project, so it is
//           removed only when `userIds` (userEnabled(layers)) is given and no longer holds it: a project's `false` never removes it,
//           and without `userIds` no user-scope server is removed at all
//   skip    wanted, not ours, and Claude has it from somewhere else: it is used as it is
export function planSync({ want, managed = readManaged(), listing = '', repo, userIds }) {
	const key = repoKey(repo);
	const ours = { user: new Set(managed.mcp.user), project: new Set(key ? managed.mcp.local[key] ?? [] : []) };
	const wanted = { user: new Set(), project: new Set() };
	for (const w of want) wanted[w.scope].add(w.id);
	const userOn = userIds ? new Set(userIds) : null;
	const entries = parseListing(listing);
	const plan = { add: [], remove: [], skip: [] };
	for (const { id, scope } of want) {
		if (ours[scope].has(id)) continue;
		const found = ours.user.has(id) || ours.project.has(id) ? null : findServer(id, entries);
		if (found) plan.skip.push({ id, name: found.name, reason: `already available as "${found.name}"` });
		else plan.add.push({ id, scope });
	}
	for (const scope of ['user', 'project'])
		for (const id of ours[scope]) {
			if (wanted[scope].has(id)) continue;
			if (scope === 'user' && (!userOn || userOn.has(id))) continue;
			plan.remove.push({ id, scope });
		}
	return plan;
}

// The launcher `dev-factory install` writes: it always runs the newest installed copy, so a user-scope entry survives updates.
export const launcherPath = (env = process.env) => path.join(machineDir(env), 'bin', 'dev-factory');

const LAUNCHER_REF = /^\$\{DF_LAUNCHER:-[^}]*\}$/;

// The catalog's config as Claude should hold it: variable references intact, except that a launcher reference becomes the
// absolute launcher path, because Claude does not expand `~` in a command.
export function serverConfig(id, cat = catalog(), env = process.env) {
	if (!cat[id]) throw new Error(`unknown MCP server '${id}' (see: mcp.mjs list)`);
	const config = structuredClone(cat[id].config);
	if (typeof config.command === 'string' && LAUNCHER_REF.test(config.command)) config.command = launcherPath(env);
	return config;
}

const claudeScope = (scope) => (scope === 'user' ? 'user' : 'local');
const failureText = (e) => String(e?.stderr || e?.stdout || e?.message || e).trim() || 'failed';

// Runs the plan. managed.json gains and loses only what a command really did.
export function applySync(plan, { repo, env = process.env, cat = catalog() } = {}) {
	const bin = claudeBin(env);
	const key = repoKey(repo);
	const managed = readManaged(env);
	const childEnv = { ...process.env, ...env };
	const done = [];
	const failed = [];
	const kept = [];
	const forgotten = [];
	const listOf = (scope) => (scope === 'user' ? managed.mcp.user : (managed.mcp.local[key] ??= []));
	managed.mcp.records ??= { user: {}, local: {} };
	const recordsOf = (scope) => (scope === 'user' ? managed.mcp.records.user : (managed.mcp.records.local[key] ??= {}));
	const forget = (id, scope) => {
		const list = listOf(scope);
		list.splice(0, list.length, ...list.filter((x) => x !== id));
		delete recordsOf(scope)[id];
	};
	const steps = [...plan.remove.map((s) => ({ ...s, action: 'remove' })), ...plan.add.map((s) => ({ ...s, action: 'add' }))];
	for (const step of steps) {
		const { id, scope, action } = step;
		const fail = (error) => failed.push({ id, scope, action, error });
		if (scope === 'project' && !key) {
			fail('the project scope needs a repository');
			continue;
		}
		if (action === 'remove') {
			// only an entry still as the factory wrote it is removed: one a person changed is theirs from now on, and is left with a
			// note. The comparison is with the recorded hash, or, for a record from an older file with none, with the catalog's entry.
			// A config file that cannot be read removes nothing and keeps the record for the next sync; an entry Claude no longer holds
			// at that scope only drops the record, since `claude mcp remove` there would act on something the factory cannot see.
			const current = claudeEntry(id, scope, repo, childEnv);
			const rec = recordsOf(scope)[id];
			const how = `claude mcp remove -s ${claudeScope(scope)} ${id}`;
			if (current === undefined) {
				kept.push({ id, scope, why: `could not read Claude's config (${claudeConfigFile(childEnv)}) to check the entry`, changed: [], how });
				continue;
			}
			if (current === null) {
				forget(id, scope);
				forgotten.push({ id, scope, why: 'Claude no longer holds it at this scope' });
				continue;
			}
			let why = null;
			let changed = [];
			if (rec?.hash) {
				if (entryHash(current) !== rec.hash) {
					why = 'it was changed after dev-factory added it';
					changed = cat[id]?.config ? changedFields(serverConfig(id, cat, env), current) : [];
				}
			} else {
				const expected = cat[id]?.config ? serverConfig(id, cat, env) : null;
				changed = expected ? changedFields(expected, current) : ['command'];
				if (changed.length) why = "it is not the catalog's entry (recorded by an older dev-factory, without a hash)";
			}
			if (why) {
				forget(id, scope);
				kept.push({ id, scope, why, changed, how });
				continue;
			}
		}
		if (action === 'add' && cat[id]?.config && LAUNCHER_REF.test(String(cat[id].config.command)) && !fs.existsSync(launcherPath(env))) {
			fail(`dev-factory install --apply first: the ${id} server runs through the launcher`);
			continue;
		}
		try {
			const args =
				action === 'add'
					? ['mcp', 'add-json', '-s', claudeScope(scope), id, JSON.stringify(serverConfig(id, cat, env))]
					: ['mcp', 'remove', '-s', claudeScope(scope), id];
			execFileSync(bin, args, {
				cwd: scope === 'project' ? repo : undefined,
				env: childEnv,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 60000,
			});
		} catch (e) {
			// removing what is already gone is the state we wanted
			if (!(action === 'remove' && /no mcp server found/i.test(failureText(e)))) {
				fail(failureText(e));
				continue;
			}
		}
		const list = listOf(scope);
		if (action === 'add') {
			if (!list.includes(id)) list.push(id);
			recordsOf(scope)[id] = serverRecord(id, scope, serverConfig(id, cat, env));
		}
		if (action === 'remove') forget(id, scope);
		done.push({ id, scope, action });
	}
	if (done.length || kept.length || forgotten.length) writeManaged(env, managed);
	return { done, failed, kept, forgotten };
}

// ---- the scheduled pass ----

// The catalog servers a task source needs to be driven: the ones that serve its tracker (the `tracker` field). None for a source
// whose reads and writes are both in scripts/sources/ (SCRIPTED), which is every one but jira: a pass that needs no server for its
// tracker neither loads its tools nor waits on a login no one is there to give.
export const trackerIds = (source, cat = catalog()) =>
	source && !SCRIPTED.includes(source) ? Object.keys(cat).filter((id) => cat[id].tracker === source) : [];

// Whether the catalog's entry for `id` can take the place of `found`, the listing entry of a server the person has from elsewhere,
// in the generated pass config. Only an entry of the plain name (the person's own, at user or local scope) can be: a claude.ai
// connector or another plugin's server lives outside Claude's server list and is kept as it is. A command server is started fresh,
// reading its secrets from the environment the pass loads (.env.local), so the catalog's form always serves. A remote one may hold
// a login, which Claude keeps by the server's name and its type, address and headers: the catalog's form stands in only when the
// person's entry has the same three, so the login carries over; any other is kept as it is. Nothing of the person's entry is copied.
export function canStandIn(id, found, { cat = catalog(), env = process.env, claudeEnv = env, repo } = {}) {
	if (!cat[id]?.config || !found || found.name !== id) return false;
	const ours = serverConfig(id, cat, env);
	if (ours.url === undefined) return true;
	const same = (theirs) => {
		if (!isObject(theirs)) return false;
		const a = canonicalEntry(ours);
		const b = canonicalEntry(theirs);
		return ['type', 'url', 'headers'].every((k) => isDeepStrictEqual(a[k], b[k]));
	};
	return same(claudeEntry(id, 'user', repo, claudeEnv)) || same(claudeEntry(id, 'project', repo, claudeEnv));
}

// Writes { mcpServers } for the wanted servers, variable references intact. The entries of a legacy .mcp.json are never copied:
// without --strict-mcp-config Claude loads that file's servers itself, and a copy is a second place for a literal secret to land.
// So a legacy entry the wanted set does not write makes the pass non-strict, and the reason names it. A wanted server Claude has
// from elsewhere (listed, not ours, not in the legacy file) is written from the catalog when the catalog's entry can stand in for
// it (canStandIn), so the pass stays strict and loads only what the factory turned on, not every other server the person has.
// One it cannot (a claude.ai connector, a remote server whose login would not carry over) is not written, so it is used as it is;
// the pass then cannot be strict, or it would lose it.
// The tracker server of `source` (tasks.source: notion, or jira and atlassian for jira) is counted as wanted when the listing has it,
// even when no layer names it: the pass moves and comments tasks through it, and an upgraded repository may have it only as the
// person's own entry or a claude.ai connector.
// Returns { file, strict, reason }: strict says whether `--strict-mcp-config` is safe to pass.
export function writePassConfig({
	want,
	cat = catalog(),
	env = process.env,
	file,
	listing = '',
	legacyFile,
	managed = readManaged(env),
	repo,
	source,
} = {}) {
	const root = repo ?? projectRoot();
	if (!file) {
		if (!root) throw new Error('not inside a git repository: the pass config lives in <repository>/.devfactory/mcp.json');
		ensureProjectDir(root);
		file = path.join(root, PROJECT_FILES.mcp);
	}
	const key = repoKey(root);
	const legacy = Object.keys(legacyFile ? readProject(legacyFile).mcpServers ?? {} : {});
	const mine = new Set([...managed.mcp.user, ...(key ? managed.mcp.local[key] ?? [] : [])]);
	const entries = parseListing(listing);
	const mcpServers = {};
	const external = [];
	const claudeEnv = { ...process.env, ...env };
	const standsIn = (id) => canStandIn(id, findServer(id, entries), { cat, env, claudeEnv, repo: root });
	for (const { id } of want) {
		if (!inPasses(id, cat)) continue;
		if (!mine.has(id) && !legacy.includes(id) && findServer(id, entries) && !standsIn(id)) {
			external.push(id);
			continue;
		}
		mcpServers[id] = serverConfig(id, cat, env);
	}
	for (const id of trackerIds(source, cat)) {
		if (want.some((w) => w.id === id) || legacy.includes(id) || !findServer(id, entries)) continue;
		if (mine.has(id) || standsIn(id)) mcpServers[id] = serverConfig(id, cat, env);
		else external.push(id);
	}
	const fromLegacy = legacy.filter((id) => !(id in mcpServers));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify({ mcpServers }, null, '\t')}\n`);
	const reasons = [
		...(external.length
			? [
					`${external.join(', ')} ${external.length > 1 ? 'are' : 'is'} available only from outside the generated file (a claude.ai connector, or a remote entry of your own the catalog's cannot stand in for), so the pass also loads Claude's other servers`,
				]
			: []),
		...(fromLegacy.length
			? [
					`${fromLegacy.join(', ')} ${fromLegacy.length > 1 ? 'come' : 'comes'} from .mcp.json; Claude loads them itself (run dev-factory mcp migrate)`,
				]
			: []),
	];
	return { file, strict: reasons.length === 0, reason: reasons.join('; ') };
}

// Every variable the wanted servers read, plus the one an unattended run needs. A variable counts as set when the environment
// or the state folder's .env.local (read as text, never run) holds a value. No value is returned.
// `config` (the settings in effect) adds the secrets of secretCatalog whose neededWhen it matches, such as WOKWI_CLI_TOKEN for a wokwi
// environment.
export function secretsReport({ want, cat = catalog(), env = process.env, config = null, own = secretCatalog() } = {}) {
	let stored = new Map();
	try {
		stored = parseEnvText(fs.readFileSync(path.join(machineDir(env), '.env.local'), 'utf8'));
	} catch {
		// no store yet
	}
	const rows = new Map();
	const note = (name, by, optional) => {
		const row = rows.get(name) ?? { name, state: env[name] || stored.get(name) ? 'set' : 'empty', neededBy: [], optional: true };
		if (!row.neededBy.includes(by)) row.neededBy.push(by);
		row.optional = row.optional && optional;
		rows.set(name, row);
	};
	for (const { id } of want) for (const name of cat[id]?.secrets ?? []) note(name, id, cat[id].secretsOptional === true);
	const dig = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
	if (config)
		for (const [name, s] of Object.entries(own))
			if (Object.entries(s.neededWhen ?? {}).every(([p, v]) => dig(config, p) === v)) note(name, s.neededBy ?? 'the settings', false);
	note('CLAUDE_CODE_OAUTH_TOKEN', 'unattended runs', true);
	return [...rows.values()];
}

// ---- the legacy .mcp.json ----

// `${NAME:-default}` and `${NAME}` are the same reference; only the default differs between a file and the catalog.
const normalise = (v) =>
	typeof v === 'string'
		? v.replace(/\$\{([A-Za-z0-9_]+)(?::-[^}]*)?\}/g, '${$1}')
		: Array.isArray(v)
			? v.map(normalise)
			: isObject(v)
				? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(x)]))
				: v;

// The entry scripts/jira-mcp-config.mjs wrote: a shell that runs the server, with at most the Jira host in its environment.
const isLegacyJiraEntry = (id, config) =>
	id === 'jira' &&
	config?.command === 'bash' &&
	isDeepStrictEqual(config.args, legacyJiraEntry().args) &&
	Object.keys(config.env ?? {}).every((k) => k === 'JIRA_SITE');

// An entry the factory wrote moves to the settings (`adopt`): one equal to the catalog's (ignoring a variable's default), to what
// serverConfig writes (the jira server with its absolute launcher path), or jira-mcp-config.mjs's own. Anything else is the person's own (`keep`).
// An entry listed in .claude/settings.json's enabledMcpjsonServers (next to the .mcp.json) is a routine's: `cloud init --routine` wrote it
// there because a routine has no ~/.claude.json, so it is left alone (`routine`) rather than moved into settings the routine cannot read.
export function planLegacyMigration(file, cat = catalog(), env = process.env) {
	const routine = new Set(routineIds(file));
	return Object.entries(readProject(file).mcpServers ?? {}).map(([id, config]) => ({
		id,
		action: routine.has(id)
			? 'routine'
			: cat[id] &&
				  (isDeepStrictEqual(normalise(config), normalise(cat[id].config)) ||
						isDeepStrictEqual(config, serverConfig(id, cat, env)) ||
						isLegacyJiraEntry(id, config))
				? 'adopt'
				: 'keep',
	}));
}

// The ids the project's committed .claude/settings.json approves for its .mcp.json; none when it is missing or cannot be read.
export function routineIds(mcpFile) {
	try {
		const list = JSON.parse(fs.readFileSync(path.join(path.dirname(mcpFile), '.claude', 'settings.json'), 'utf8')).enabledMcpjsonServers;
		return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
	} catch {
		return [];
	}
}
