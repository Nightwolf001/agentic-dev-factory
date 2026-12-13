// The settings file the scheduled pass runs with: settings.factory.json plus what this repository chose. Network
// access for the task tracker and for each enabled MCP server, their permission rules, and any extra domains the
// repository lists in sandbox.extraDomains. Nothing is allowed that is not in use.
//
//   factory-settings.mjs [OUT_FILE]     write the effective settings (default: stdout)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_PRESETS, get, layers, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { takeoverOn } from './takeover.mjs';
import { allowRules, catalog, claudeListing, desired, externalServers, inPasses, mainCheckout, readProject } from './mcp.mjs';
import { desiredPlugins, pluginCatalog } from './plugins.mjs';
import { accountVars } from './qa-accounts.mjs';
import { writableWorktreeFolders } from './worktree.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(SCRIPTS, '..', 'settings.factory.json');
const MANIFEST = path.join(SCRIPTS, '..', '.claude-plugin', 'plugin.json');

// The settings files whose enabledPlugins Claude reads for a session in `root`: the person's own (CLAUDE_CONFIG_DIR, else
// ~/.claude) and the repository's shared and local ones. Read only, never written.
export function claudeSettingsFiles({ env = process.env, root } = {}) {
	const home = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
	const files = [path.join(home, 'settings.json')];
	if (root) files.push(path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json'));
	return files;
}

// The plugins those files turn on that a pass has no use for: every one that is not the factory itself (by its manifest name, at
// any marketplace), not in plugins.json and not in `keep` (plugins.keepInPasses). A person's other plugins would otherwise load
// into every pass and every agent it dispatches: their skills, hooks and MCP servers cost tokens on every turn and can stall a
// pass on a login no one is there to give. A file that is missing or not JSON names none.
export function strayPlugins({ files = [], keep = [], cat = pluginCatalog(), name = factoryName() } = {}) {
	const ours = new Set([...cat.plugins.map((p) => p.id), ...keep]);
	const out = new Set();
	for (const file of files) {
		let doc;
		try {
			doc = JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch {
			continue;
		}
		const map = doc?.enabledPlugins;
		const on = Array.isArray(map) ? map : map && typeof map === 'object' ? Object.keys(map).filter((id) => map[id] === true) : [];
		for (const id of on) if (typeof id === 'string' && !ours.has(id) && id.split('@')[0] !== name) out.add(id);
	}
	return [...out].sort();
}

// The companion plugins a pass turns on: the ones the settings want, by the same rule `plugins.mjs sync` installs them by (the
// required one; one a layer turns on; an optional one no layer names unless it is install-by-default off or DF_INSTALL_OPTIONAL=0),
// less any this project's layer turns off. What the settings page shows as on is then on in the pass too.
export function passPlugins(ls = layers(), cat = pluginCatalog(), env = process.env) {
	return desiredPlugins(ls, cat, env)
		.filter((p) => p.off !== 'project')
		.map((p) => p.id);
}

function factoryName() {
	try {
		return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).name;
	} catch {
		return null;
	}
}

// The scripts that read the QA account values (from the state folder's .env.local, which the sandbox denies) run outside it, and
// only as the plugin's own file: a pattern with a wildcard for the folder would let out any script of that name the agent wrote.
// The path as the commands write it (CLAUDE_PLUGIN_ROOT) and as the disk resolves it, each bare and quoted.
export function accountScriptExclusions(dir = SCRIPTS) {
	const dirs = new Set([path.resolve(dir)]);
	try {
		dirs.add(fs.realpathSync(dir));
	} catch {
		// the folder as given
	}
	const out = [];
	for (const d of dirs) for (const s of ['qa-env.sh', 'e2e-env.sh']) out.push(`bash ${d}/${s} *`, `bash "${d}/${s}" *`);
	// the Wokwi runner reads the token from the state folder's .env.local and appends to the minutes ledger there
	for (const d of dirs) out.push(`node ${d}/wokwi-run.mjs *`, `node "${d}/wokwi-run.mjs" *`);
	// the device telemetry reader reads its source's token there and reaches the source's API, which the sandbox does not list
	for (const d of dirs) out.push(`node ${d}/device-telemetry.mjs *`, `node "${d}/device-telemetry.mjs" *`);
	return out;
}

// The files that hold secrets, which no sandboxed command may read (sandbox.filesystem.denyRead, and sandbox.credentials.files for
// the same files) and the Read tool may not open (a permissions deny rule: the sandbox does not cover Claude's own file tools): the
// state folder's .env.local and the machine folder's, the repository's .env.local, and Maestro's own folder, where its logs keep
// what a flow typed.
export function secretFiles({ state, root }) {
	const files = [path.join(state, '.env.local')];
	if (path.basename(path.dirname(state)) === '.dev-factory') files.push(path.join(path.dirname(state), '.env.local'));
	if (root) files.push(path.join(root, '.env.local'));
	return [...new Set(files)];
}

// what the cleanup script and an agent under takeover run to see and stop host processes
export const TAKEOVER_EXCLUDED = ['kill *', 'pkill *', 'killall *', 'lsof *', 'ps *', 'pgrep *', 'node *cleanup.mjs*', 'dev-factory cleanup*'];

// `want` is desired(): the servers the settings turn on, whose hosts and tools the pass gets. The ids in a legacy .mcp.json and the
// `external` ones (catalog servers Claude has from elsewhere: user scope, a claude.ai connector) are added to them.
// `root` is the folder both `cfg` and `want` are read from (the main checkout), so they never come from two places.
export function build({
	env = process.env,
	root = mainCheckout() ?? process.cwd(),
	cfg = load(undefined, { from: root, env }),
	mcpFile = path.resolve('.mcp.json'),
	base = JSON.parse(fs.readFileSync(BASE, 'utf8')),
	cat = catalog(),
	want = desired(layers({ from: root, env }), cat),
	external = [],
	state = env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory'),
	worktreeFolders = null,
	settingsFiles = claudeSettingsFiles({ env, root }),
	ls = layers({ from: root, env }),
} = {}) {
	const out = JSON.parse(JSON.stringify(base));
	// Fast mode draws from credits even while the plan still has usage left, and an unattended pass must never spend them. The person's
	// own ~/.claude/settings.json is still a layer under this file, so a key left out here is their answer: it is stated, not assumed.
	out.fastMode = false;
	// the person's other plugins stay off in the pass (the pass settings outrank theirs); what the base file sets is kept as it is
	const keep = get('plugins.keepInPasses', { config: cfg }) ?? [];
	for (const id of strayPlugins({ files: settingsFiles, keep: Array.isArray(keep) ? keep : [] }))
		if (!(id in (out.enabledPlugins ?? {}))) (out.enabledPlugins ??= {})[id] = false;
	// and the companion plugins the settings turn on are on in the pass, even when the person's own settings have them off; what the
	// base file turns off stays off
	const pluginCat = pluginCatalog();
	for (const id of passPlugins(ls, pluginCat, env)) {
		if (out.enabledPlugins?.[id] === false) continue;
		(out.enabledPlugins ??= {})[id] = true;
		// and the session knows where it comes from, a marketplace of its own included
		const market = id.split('@')[1];
		const m = pluginCat.marketplaces[market];
		if (m && !(market in (out.extraKnownMarketplaces ?? {})))
			(out.extraKnownMarketplaces ??= {})[market] = { source: { source: m.source, repo: m.repo } };
	}
	const domains = new Set(out.sandbox?.network?.allowedDomains ?? []);
	// a server for a person's own sessions only (catalog `passes: false`) gets neither hosts nor tools in a pass
	const wanted = want.map((w) => w.id).filter((id) => inPasses(id, cat));
	external = external.filter((id) => inPasses(id, cat));
	for (const id of new Set([...wanted, ...Object.keys(readProject(mcpFile).mcpServers ?? {}), ...external]))
		for (const d of cat[id]?.domains ?? []) domains.add(d);
	const source = get('tasks.source', { config: cfg });
	if (source === 'jira') {
		const site = get('sources.jira.site', { config: cfg });
		if (site) domains.add(site);
	}
	for (const name of get('sandbox.presets', { config: cfg }) ?? []) for (const d of SANDBOX_PRESETS[name] ?? []) domains.add(d);
	for (const d of get('sandbox.extraDomains', { config: cfg }) ?? []) domains.add(d);
	// a direct stack is reached at its own address ({service}.{project}.orb.local by default): QA probes and tests call it from the sandbox
	const directHost = String(get('environment.directHost', { config: cfg }) ?? '');
	const suffix = /\.([a-z0-9-]+(\.[a-z0-9-]+)*)$/i.exec(directHost.replace(/\{[^}]*\}/g, 'x'))?.[1];
	if (get('environment.type', { config: cfg }) === 'compose' && suffix && suffix.includes('.'))
		domains.add(`*.${suffix.split('.').slice(-2).join('.')}`);
	// null leaves the base file's choice; a cloud environment that supplies its own sandbox can switch ours off
	const sandboxOn = get('sandbox.enabled', { config: cfg });
	if (typeof sandboxOn === 'boolean') out.sandbox.enabled = sandboxOn;
	out.sandbox.network.allowedDomains = [...domains];
	// the repository's tests start servers on this machine's loopback (node --test, jest with supertest): a reviewer runs them here
	out.sandbox.network.allowLocalBinding = true;
	// the pass keeps its locks, live-stack records and agent bindings (`agents/`) in the state folder, and e2e-env.sh (run outside the sandbox) writes there too
	// and every agent writes in its task's worktree, which lives outside the repository (git.worktreeRoot): without it a builder's
	// test file or a hand-off written from the shell failed, and the agent's retry with the sandbox off was refused
	const worktrees = worktreeFolders ?? writableWorktreeFolders(root, get('git.worktreeRoot', { config: cfg }));
	const secrets = secretFiles({ state, root });
	out.sandbox.filesystem = {
		...out.sandbox.filesystem,
		allowWrite: [...new Set([...(out.sandbox.filesystem?.allowWrite ?? []), state, ...worktrees])],
		denyRead: [...new Set([...(out.sandbox.filesystem?.denyRead ?? []), ...secrets, '~/.maestro'])],
	};
	// and the QA account variables are unset in every sandboxed command, should one reach the session some other way (the pass drops
	// them before Claude starts: scripts/runtime.sh)
	let names = [];
	try {
		names = accountVars(cfg);
	} catch {
		// a broken qa.accounts is reported by the settings check, not here
	}
	out.sandbox.credentials = {
		...out.sandbox.credentials,
		files: [...(out.sandbox.credentials?.files ?? []), ...secrets.map((p) => ({ path: p, mode: 'deny' }))],
		envVars: [
			...(out.sandbox.credentials?.envVars ?? []),
			...[...names, 'WOKWI_CLI_TOKEN', 'MEMFAULT_ORG_TOKEN'].map((name) => ({ name, mode: 'deny' })),
		],
	};
	// and the session treats them as its own working directories, so a command that writes there is not a prompt (a pass has no one
	// to answer one: it would be refused)
	out.permissions = {
		...out.permissions,
		deny: [...new Set([...(out.permissions?.deny ?? []), ...secrets.map((p) => `Read(/${p})`)])],
		additionalDirectories: [...new Set([...(out.permissions?.additionalDirectories ?? []), ...worktrees])],
	};
	// takeover: stopping a process or a session outside the sandbox needs those commands to run outside it (the guard still refuses the protected targets)
	if (takeoverOn({ env })) out.sandbox.excludedCommands = [...new Set([...(out.sandbox.excludedCommands ?? []), ...TAKEOVER_EXCLUDED])];
	out.sandbox.excludedCommands = [...new Set([...anchorScripts(out.sandbox.excludedCommands ?? []), ...accountScriptExclusions()])];
	out.permissions.allow = [...new Set([...out.permissions.allow, ...allowRules(mcpFile, [...wanted, ...external])])];
	return out;
}

// A `<program> *<script>*` entry declares one of the plugin's scripts that runs outside the sandbox (it reaches the tracker or GitHub).
// The sandbox matches the whole call text, a `*` standing for anything, so the entry as written would let out any command that
// merely names the script (`node ./open-prs.mjs`, `node /tmp/x.js open-prs.mjs`). Each is replaced by the plugin's own path, as the
// commands write it (`node "${CLAUDE_PLUGIN_ROOT}/scripts/open-prs.mjs"`, the variable substituted) and as the disk resolves it,
// bare and quoted, with or without arguments. Any other entry is kept as it is.
export function anchorScripts(patterns, dir = SCRIPTS) {
	const dirs = new Set([path.resolve(dir)]);
	try {
		dirs.add(fs.realpathSync(dir));
	} catch {
		// the folder as given
	}
	const out = [];
	for (const p of patterns) {
		const m = /^(\S+) \*([^*\s"/]+)\*$/.exec(p);
		if (!m) {
			out.push(p);
			continue;
		}
		for (const d of dirs) out.push(`${m[1]} ${d}/${m[2]}`, `${m[1]} ${d}/${m[2]} *`, `${m[1]} "${d}/${m[2]}"`, `${m[1]} "${d}/${m[2]}" *`);
	}
	return [...new Set(out)];
}

if (isMain(import.meta.url)) {
	// the main checkout's settings and legacy file, also when the pass runs from a linked worktree
	const root = mainCheckout() ?? process.cwd();
	const mcpFile = path.resolve(process.env.DF_MCP_FILE || path.join(root, '.mcp.json'));
	const want = desired(layers({ from: root }), catalog());
	const external = externalServers(
		mcpFile,
		claudeListing(),
		catalog(),
		want.map((w) => w.id),
	).map((s) => s.id);
	const text = JSON.stringify(build({ root, mcpFile, want, external }), null, '\t') + '\n';
	if (process.argv[2]) fs.writeFileSync(process.argv[2], text);
	else process.stdout.write(text);
}
