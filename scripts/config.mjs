// Reads the factory's settings in layers, later layers winning (objects merge key by key; arrays and scalars replace):
//   1. defaults  config.json inside the plugin, shared and free of any organisation
//   2. user      <the machine folder: DF_STATE_DIR or ~/.dev-factory>/config.json, one person's choices for every project
//   3. project   <repo>/.devfactory/config.json (the old <repo>/dev-factory.config.json is still read, with a notice,
//                when the new file is absent), or the file named by DF_CONFIG, which replaces this layer
//   4. env       the DF_* variables of ENV_OVERRIDES, applied by get()
// The plugin carries no organisation: a team's tracker, branches and environments live in its repository.
//   config.mjs get <dotted.path>        print one value (JSON for objects and arrays)
//   config.mjs vars <dotted.path>...    many values as shell assignments, for scripts/settings-once.sh
//   config.mjs agent <role>             print the model and effort a role runs with (also orchestrator, the scheduled pass,
//                                       and improve-scan, the improvement scan); exit 1 naming the role on an invalid value
//   config.mjs models [--doctor]        print the model and effort of every operation and where each comes from; --doctor
//                                       prints doctor lines (ok, warn, FAIL); exit 1 when any value is invalid
//   config.mjs validate                 exit 1 and list problems; each notice is printed as `note: ...` on stderr
//   config.mjs write-from-env [--if-set] [--force]
//                                       write .devfactory/config.json from DF_PROJECT_CONFIG and .devfactory/qa.yaml from
//                                       DF_PROJECT_QA (raw or base64), for a checkout that has neither; an existing file is
//                                       kept unless --force, and --if-set skips a variable that is not set. --if-set is the
//                                       session-start form: every problem is a `note:` on stderr, nothing on stdout, exit 0
// A path that starts with `source.` reads from the active task source: `source.states.inProgress` is
// `sources.<tasks.source>.states.inProgress`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHIPS as BOARD_CHIPS } from './boards.mjs';
import { isMain } from './is-main.mjs';
import { PROJECT_FILES, ensureProjectDir, projectRoot } from './project-dir.mjs';
import { isPrivateAddress } from './probe-lib.mjs';
import { accountProblems } from './qa-accounts.mjs';
import { machineDir } from './state-env.mjs';

const PLUGIN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(PLUGIN_ROOT, 'config.json');
export const REPO_CONFIG = 'dev-factory.config.json';
export const SOURCES = ['local', 'github', 'notion', 'jira'];
export const SCHEDULERS = ['auto', 'launchd', 'github-actions', 'routine', 'none'];
// Where the coverage report's test counts come from: lcov (the counts the builder reports, beside the lcov line data) or junit
// (read from the JUnit XML files the test runner wrote).
export const COVERAGE_RESULTS = ['lcov', 'junit'];
export const REPO_SKILL_PHASES = ['implement', 'qa', 'review', 'ship', 'diagnose'];
// Named sets of hosts a kind of project needs in the scheduled pass's sandbox (sandbox.presets), so a repository keeps the sandbox on
// instead of switching it off when its toolchain is out of reach. esp: the ESP-IDF tools and component registry, the Espressif tool
// releases on GitHub, the Python packages idf_tools installs, and the PlatformIO registry.
export const SANDBOX_PRESETS = {
	esp: [
		'dl.espressif.com',
		'components.espressif.com',
		'components-file.espressif.com',
		'github.com',
		'objects.githubusercontent.com',
		'release-assets.githubusercontent.com',
		'pypi.org',
		'files.pythonhosted.org',
		'registry.platformio.org',
		'api.registry.platformio.org',
		'dl.registry.platformio.org',
		'dl.platformio.org',
	],
	// the Wokwi simulator: wokwi-cli talks to wss://wokwi.com/api/ws/beta (its DEFAULT_SERVER), and its releases are GitHub assets
	wokwi: ['wokwi.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
};
// A Context7 library id: /org/project, or /org/project/version.
export const CONTEXT7_ID = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/;
// The device telemetry sources post-merge validation reads (one file each under scripts/telemetry/).
export const DEVICE_TELEMETRY_SOURCES = ['memfault'];
export const ROLES = ['builder', 'reviewer', 'debugger', 'researcher', 'improver', 'promoter', 'flasher'];

// The models and efforts Claude Code accepts, read from Claude Code 2.1.334 (`claude --help` and the Agent tool's input schema).
// The two paths differ: the Agent tool takes only the four aliases, while `claude -p --model` (the scheduled pass and the
// improvement scan) also takes best, opusplan, the long-context [1m] forms and a full model id. A value outside these is
// refused before any session starts: `claude -p` ignores an unknown effort with a warning and fails at the first API call on
// an unknown model, and the Agent tool refuses either, after the orchestrating session has been paid for.
export const AGENT_MODELS = ['sonnet', 'opus', 'haiku', 'fable'];
export const SESSION_ALIASES = [...AGENT_MODELS, 'best', 'opusplan'];
export const LONG_CONTEXT_ALIASES = ['sonnet', 'opus', 'fable'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// A full id in any provider's form: claude-opus-5-5, a Bedrock profile or ARN (us.anthropic.claude-...-v1:0, arn:aws:...),
// a Vertex id (claude-opus-4-1@20250805) or a gateway name (anthropic/claude-...). Only its shape is checked, so a new model
// or provider needs no release.
const FULL_ID = /^[A-Za-z0-9._:/@[\]-]+$/;
const isFullId = (v) => v.includes('claude') && FULL_ID.test(v);
export const isAgentModel = (v) => AGENT_MODELS.includes(v);
export const isSessionModel = (v) =>
	typeof v === 'string' && (SESSION_ALIASES.includes(v) || LONG_CONTEXT_ALIASES.some((a) => v === `${a}[1m]`) || isFullId(v));
// Full ids Claude Code lowers effort for without a message (its built-in fallback list; for an alias Claude Code decides).
const NO_XHIGH = /^claude-(3-|opus-4-[0156]\b|sonnet-4-[056]\b|haiku-4-5\b)/;
const NO_MAX = /^claude-(3-|opus-4-[015]\b|sonnet-4-[05]\b|haiku-4-5\b)/;

// The two sessions the factory starts itself, beside the agent roles. The improvement scan shares the improver's keys.
export const SESSION_ROLES = ['orchestrator', 'improve-scan'];
const MODEL_KEYS = [...ROLES, 'orchestrator'];
const EFFORT_ROLES = [...ROLES, 'orchestrator'];
const modelKeyOf = (role) => (role === 'improve-scan' ? 'improver' : role);
// The session key takes what `claude --model` takes; every other model key is passed to the Agent tool.
const modelKind = (key) => (key === 'models.orchestrator' ? 'session' : 'agent');

const show = (v) => (v === undefined ? 'unset' : JSON.stringify(v));
// Why a value is refused for `kind`, or null when it is fine.
function refusal(kind, v) {
	if (kind === 'effort') return EFFORTS.includes(v) ? null : `not an effort level (${EFFORTS.join(', ')})`;
	if (kind === 'session')
		return isSessionModel(v)
			? null
			: `not a model claude --model takes (${SESSION_ALIASES.join(', ')}, ${LONG_CONTEXT_ALIASES.map((a) => `${a}[1m]`).join(', ')} or a full model id that contains claude)`;
	if (isAgentModel(v)) return null;
	return isSessionModel(v)
		? 'the Agent tool takes only sonnet, opus, haiku or fable (a full id, best, opusplan or a [1m] form works only for models.orchestrator)'
		: `not a model the Agent tool takes (${AGENT_MODELS.join(', ')})`;
}

export const ENV_OVERRIDES = {
	'caps.maxOpenPrs': 'DF_MAX_OPEN_PRS',
	'caps.maxStackedPrs': 'DF_MAX_STACKED_PRS',
	'caps.maxConcurrent': 'DF_MAX_CONCURRENT',
	'caps.maxBudgetUsd': 'DF_MAX_BUDGET_USD',
	'tasks.source': 'DF_TASK_SOURCE',
	'tasks.label': 'DF_TASK_LABEL',
	'sources.github.repo': 'DF_GITHUB_REPO',
	'sources.notion.databaseId': 'DF_NOTION_DATABASE_ID',
	'sources.notion.project': 'DF_NOTION_PROJECT',
	'sources.jira.cloudId': 'DF_JIRA_CLOUD_ID',
	'sources.jira.projects': 'DF_JIRA_PROJECTS',
	'models.orchestrator': 'DF_MODEL',
	'models.builder': 'DF_BUILDER_MODEL',
	'models.reviewer': 'DF_REVIEWER_MODEL',
	'models.effort': 'DF_EFFORT',
	'mobile.metroPort': 'DF_METRO_PORT',
	'models.debugger': 'DF_DEBUGGER_MODEL',
	'caps.maxResumes': 'DF_MAX_RESUMES',
	'caps.frontierRepeatHours': 'DF_FRONTIER_REPEAT_HOURS',
	'improvement.factoryRepo': 'DF_FACTORY_REPO',
	'runtime.scheduler': 'DF_SCHEDULER',
	'blocked.agentDecides': 'DF_AGENT_DECIDES',
	'tasks.missingCriteria': 'DF_MISSING_CRITERIA',
	'tasks.stackOnAnyPr': 'DF_STACK_ON_ANY_PR',
	'caps.maxAssumed': 'DF_MAX_ASSUMED',
	'caps.maxCiFixRounds': 'DF_MAX_CI_FIX_ROUNDS',
	'review.fixFailedChecks': 'DF_FIX_FAILED_CHECKS',
	'scheduler.intervalMinutes': 'DF_SCHEDULER_INTERVAL_MINUTES',
	'scheduler.ticketsPerSession': 'DF_TICK_TICKETS',
	'scheduler.wake': 'DF_SCHEDULER_WAKE',
	'usage.enabled': 'DF_USAGE_ENABLED',
	'usage.factoryShare': 'DF_USAGE_SHARE',
	'usage.mode': 'DF_USAGE_MODE',
};

// Keys every source needs; the active source's own keys are added by requiredFor().
const REQUIRED = [
	'tasks.source',
	'tasks.label',
	'tasks.blockedLabel',
	'tasks.placeholderKey',
	'tasks.bugTypes',
	'git.branchTypes',
	'pr.sizeLabels',
	'pr.areaLabels',
	'caps.maxOpenPrs',
	'caps.maxConcurrent',
	'caps.maxFixRounds',
	'caps.maxBudgetUsd',
	'models.orchestrator',
	'models.builder',
	'models.reviewer',
	'models.debugger',
	'models.researcher',
	'models.improver',
	'models.promoter',
	'models.flasher',
	'caps.maxResumes',
	'caps.frontierRepeatHours',
	'caps.stallMinutes',
	'models.effort',
	'models.efforts.improver',
	'environment.type',
	'environments.dev',
	'telemetry.maxRows',
	'telemetry.maxWindowDays',
	'debug.maxDebugRounds',
	'debug.debugMinutes',
	'debug.maxCaptureRequests',
	'validation.minHoursAfterMerge',
	'improvement.label',
	'improvement.maxTicketsPerScan',
	'improvement.maxPrsPerScan',
	'improvement.minEvidence',
	'improvement.maxPromotionsPerScan',
	'improvement.agentsRuleCap',
	'review.specialistAxes',
];

// What a source needs before it can run, beyond the states every source maps.
const SOURCE_NEEDS = {
	local: ['dir'],
	github: [],
	notion: ['databaseId', 'properties.title', 'properties.status'],
	jira: ['site', 'cloudId', 'projects'],
};
const STATE_KEYS = ['ready', 'inProgress', 'inReview', 'reviewed', 'done'];

const AXES = ['data', 'infra', 'security', 'firmware', 'hardware'];
const NUMERIC = [
	'caps.maxBugbotRounds',
	'caps.maxQaFixAttempts',
	'caps.maxInfraErrors',
	'caps.maxResumes',
	'caps.maxDecisions',
	'caps.maxAssumed',
	'caps.stallMinutes',
	'caps.frontierRepeatHours',
	'telemetry.maxRows',
	'telemetry.maxWindowDays',
	'debug.maxDebugRounds',
	'debug.debugMinutes',
	'debug.maxCaptureRequests',
	'validation.minHoursAfterMerge',
	'environment.readyTimeout',
	'improvement.maxTicketsPerScan',
	'improvement.maxPrsPerScan',
	'improvement.minEvidence',
	'improvement.maxPromotionsPerScan',
	'improvement.agentsRuleCap',
];

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

// Objects merge key by key; arrays and scalars in the override replace the default.
export function merge(base, over) {
	if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
	const out = { ...base };
	for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
	return out;
}

// DF_CONFIG names the file; otherwise the nearest folder at or above `from` that holds .devfactory/config.json or the old
// dev-factory.config.json, the new one winning when a folder holds both.
export function findRepoConfig(from = process.cwd(), env = process.env) {
	if (env.DF_CONFIG) return fs.existsSync(env.DF_CONFIG) ? env.DF_CONFIG : null;
	for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
		for (const candidate of [path.join(dir, PROJECT_FILES.config), path.join(dir, REPO_CONFIG)]) if (fs.existsSync(candidate)) return candidate;
		if (path.dirname(dir) === dir) return null;
	}
}

export const isLegacyConfig = (file) => path.basename(file) === REPO_CONFIG;

// In the machine folder, not a repository's own state folder (install --isolate): one person's choices hold for every repository.
export const userConfigFile = (env = process.env) => path.join(machineDir(env), 'config.json');

// A layer is merged over the defaults, so null, an array or a scalar would silently replace them: it must be an object.
function readLayer(file) {
	let data;
	try {
		data = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		throw new Error(`${file}: ${e.message}`);
	}
	if (!isObject(data)) throw new Error(`${file}: a settings file must be a JSON object`);
	return data;
}

// The three file layers, always in this order. A layer whose file is missing has file null and no data.
export function layers({ from = process.cwd(), env = process.env } = {}) {
	const user = userConfigFile(env);
	const project = findRepoConfig(from, env);
	const read = (file) => (file && fs.existsSync(file) ? { file, data: readLayer(file) } : { file: null, data: {} });
	return [
		{ name: 'defaults', file: FILE, data: readLayer(FILE) },
		{ name: 'user', ...read(user) },
		{ name: 'project', ...read(project) },
	];
}

// An explicit file is read as it is (tests, tools); no argument gives the defaults, the user's file and the project's.
export function load(file, opts) {
	if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
	return layers(opts).reduce((acc, l) => merge(acc, l.data), {});
}

// What a person should know about the project file in use: the old location, or two files where one is ignored.
export function notices({ from = process.cwd(), env = process.env } = {}) {
	if (env.DF_CONFIG) return [];
	for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
		const fresh = path.join(dir, PROJECT_FILES.config);
		const old = path.join(dir, REPO_CONFIG);
		if (fs.existsSync(fresh)) return fs.existsSync(old) ? [`${old} is ignored: ${fresh} is used`] : [];
		if (fs.existsSync(old)) return [`${old} is the old location: run dev-factory migrate`];
		if (path.dirname(dir) === dir) return [];
	}
}

const dig = (obj, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

// `source.x` is shorthand for the active source's `sources.<name>.x`.
export function resolvePath(dotted, config, env = process.env) {
	if (!dotted.startsWith('source.')) return dotted;
	return `sources.${env.DF_TASK_SOURCE || dig(config, 'tasks.source')}.${dotted.slice('source.'.length)}`;
}

export function get(dotted, { config = load(), env = process.env } = {}) {
	dotted = resolvePath(dotted, config, env);
	const name = ENV_OVERRIDES[dotted];
	if (name && env[name] !== undefined && env[name] !== '') {
		const raw = env[name];
		const base = dig(config, dotted);
		if (Array.isArray(base))
			return raw
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
		if (typeof base === 'boolean') return /^(1|true|yes|on)$/i.test(raw);
		return typeof base === 'number' ? Number(raw) : raw;
	}
	return dig(config, dotted);
}

// Where the value of `dotted` comes from: the DF_* variable that overrides it, else the last layer that sets it
// ('project', or 'file' when DF_CONFIG replaces the project layer), else 'default'.
export function sourceOf(dotted, { from = process.cwd(), env = process.env } = {}) {
	return sourceFrom(layers({ from, env }), dotted, env);
}

// sourceOf over layers already read (the settings page reads them once).
export function sourceFrom(ls, dotted, env = process.env) {
	dotted = resolvePath(
		dotted,
		ls.reduce((acc, l) => merge(acc, l.data), {}),
		env,
	);
	const name = ENV_OVERRIDES[dotted];
	if (name && env[name] !== undefined && env[name] !== '') return name;
	for (const l of [...ls].reverse()) {
		if (l.name === 'defaults' || dig(l.data, dotted) === undefined) continue;
		return l.name === 'project' && env.DF_CONFIG ? 'file' : l.name;
	}
	return 'default';
}

const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'];

// Sets (or, for undefined, removes and prunes the objects it leaves empty) one dotted key in the user's file or in the
// project's .devfactory/config.json, and returns the file. The project layer is never the old dev-factory.config.json;
// the first write into a repository that only has the old file starts from its content, which the new file then replaces.
export function setIn(layer, dotted, value, { from = process.cwd(), env = process.env } = {}) {
	if (layer !== 'user' && layer !== 'project') throw new Error(`layer must be user or project, not ${layer}`);
	const keys = String(dotted).split('.');
	if (keys.some((k) => !k || UNSAFE_KEYS.includes(k))) throw new Error(`${dotted} is not a valid setting path`);
	let file;
	let seed = null;
	if (layer === 'user') file = userConfigFile(env);
	else {
		const root = projectRoot(from);
		if (!root) throw new Error('not inside a git repository: the project layer lives in <repository>/.devfactory/config.json');
		ensureProjectDir(root);
		file = path.join(root, PROJECT_FILES.config);
		if (!fs.existsSync(file) && fs.existsSync(path.join(root, REPO_CONFIG))) seed = path.join(root, REPO_CONFIG);
	}
	const data = fs.existsSync(file) ? readLayer(file) : seed ? readLayer(seed) : {};
	const trail = [data];
	let at = data;
	for (const k of keys.slice(0, -1)) {
		if (!isObject(at[k])) {
			if (value === undefined) break;
			at[k] = {};
		}
		at = at[k];
		trail.push(at);
	}
	if (trail.length === keys.length) {
		const last = keys.at(-1);
		if (value === undefined) delete at[last];
		else at[last] = value;
		for (let i = trail.length - 1; i > 0 && value === undefined && Object.keys(trail[i]).length === 0; i--) delete trail[i - 1][keys[i - 1]];
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// written beside it and renamed into place, so a reader (qa.mjs verify refuses a file it cannot parse) never sees half of it
	let mode;
	try {
		mode = fs.statSync(file).mode & 0o777;
	} catch {
		mode = undefined;
	}
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(data, null, '\t')}\n`, mode === undefined ? undefined : { mode });
		if (mode !== undefined) fs.chmodSync(tmp, mode);
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
	return file;
}

// One operation's model and effort: the value, the key it was read from and where that key's value comes from (the DF_*
// variable, a layer, or 'config' for a configuration handed in without its layers). The effort is models.efforts.<role>,
// else models.effort. `problem` names the first invalid value, null when both are fine.
function resolve(role, { config, env, ls }) {
	const key = modelKeyOf(role);
	const from = (dotted) => {
		const name = ENV_OVERRIDES[dotted];
		if (name && env[name] !== undefined && env[name] !== '') return name;
		return ls ? sourceFrom(ls, dotted, env) : 'config';
	};
	const modelKey = `models.${key}`;
	const ownEffort = get(`models.efforts.${key}`, { config, env });
	const effortKey = ownEffort != null ? `models.efforts.${key}` : 'models.effort';
	const model = get(modelKey, { config, env });
	const effort = get(effortKey, { config, env });
	const out = { role, model, modelKey, modelSource: from(modelKey), effort, effortKey, effortSource: from(effortKey) };
	const describe = (dotted, source, v) =>
		ENV_OVERRIDES[dotted] === source ? `${source}=${v} (${dotted})` : `${dotted} is ${show(v)}${source === 'config' ? '' : ` (${source})`}`;
	const kind = role === 'orchestrator' ? 'session' : 'agent';
	out.problem =
		model == null
			? `${modelKey} is not set`
			: (refusal(kind, model) && `${describe(modelKey, out.modelSource, model)}: ${refusal(kind, model)}`) ||
				(refusal('effort', effort) && `${describe(effortKey, out.effortSource, effort)}: ${refusal('effort', effort)}`) ||
				null;
	return out;
}

// The model and effort an agent of `role` runs with: models.<role>, and models.efforts.<role> over models.effort. Commands
// pass these to every Agent dispatch, so the settings reach the agents; an agent's own frontmatter is only the fallback.
// `orchestrator` is the scheduled pass and `improve-scan` the improvement scan (the improver's keys). An invalid value, or a
// model that is not set, throws an error that names the role: a command stops there instead of dispatching without it.
export function agentSettings(role, { config, env = process.env, ls } = {}) {
	if (!ROLES.includes(role) && !SESSION_ROLES.includes(role))
		throw new Error(`no such agent role: ${role} (one of ${[...ROLES, ...SESSION_ROLES].join(', ')})`);
	if (!config) {
		ls ??= layers({ env });
		config = ls.reduce((acc, l) => merge(acc, l.data), {});
	}
	const r = resolve(role, { config, env, ls });
	if (r.problem) throw new Error(`${role}: ${r.problem}`);
	return { model: r.model, effort: r.effort };
}

// A warning, never a failure: Claude Code lowers xhigh and max to high, without a message, on a model that does not support
// them. Which model an alias is and what it supports is Claude Code's to decide, so only a full id is known to be lowered.
function effortWarning(model, effort) {
	if (effort !== 'xhigh' && effort !== 'max') return null;
	const lowered = typeof model === 'string' && (effort === 'max' ? NO_MAX : NO_XHIGH).test(model);
	return lowered
		? `effort ${effort} on ${model}: Claude Code lowers it to high without a message, since this model does not support ${effort}`
		: `effort ${effort} on ${model}: Claude Code lowers it to high without a message on a model that does not support ${effort}`;
}

// Every operation that runs on a model the settings choose, in the order a pass meets them. The blocked-task decision
// (blocked.agentDecides) is the researcher agent run on the builder's model with the researcher's effort.
export const OPERATIONS = [
	{ operation: 'scheduled pass', role: 'orchestrator' },
	{ operation: 'improve scan', role: 'improve-scan' },
	{ operation: 'builder', role: 'builder' },
	{ operation: 'reviewer', role: 'reviewer' },
	{ operation: 'debugger', role: 'debugger' },
	{ operation: 'researcher', role: 'researcher' },
	{ operation: 'blocked-task decision', role: 'researcher', modelRole: 'builder' },
	{ operation: 'improver', role: 'improver' },
	{ operation: 'promoter', role: 'promoter' },
	{ operation: 'flasher', role: 'flasher' },
];

// One row per operation: model, effort, the source of each, the problem (null when fine) and a warning (null when none).
export function modelRows({ from = process.cwd(), env = process.env } = {}) {
	const ls = layers({ from, env });
	const config = ls.reduce((acc, l) => merge(acc, l.data), {});
	return OPERATIONS.map(({ operation, role, modelRole }) => {
		const r = resolve(role, { config, env, ls });
		const m = modelRole ? resolve(modelRole, { config, env, ls }) : r;
		const row = {
			operation,
			role: modelRole ? `${role} (${modelRole} model)` : role,
			model: m.model,
			modelSource: m.modelSource,
			effort: r.effort,
			effortSource: r.effortSource,
			problem: modelRole ? m.problem || r.problem : r.problem,
		};
		row.warning = row.problem ? null : effortWarning(row.model, row.effort);
		return row;
	});
}

// Problems with the model and effort keys of `config`, and with the DF_* variables that override them.
function modelProblems(config, env, ls) {
	const problems = [];
	const models = dig(config, 'models');
	if (!isObject(models)) return problems;
	const where = (dotted) => {
		if (!ls) return '';
		const source = sourceFrom(ls, dotted, { DF_CONFIG: env.DF_CONFIG });
		return source === 'default' ? ' (default)' : ` (${source})`;
	};
	const known = [...MODEL_KEYS, 'effort', 'efforts', 'builderContextWindow'];
	for (const k of Object.keys(models)) if (!known.includes(k)) problems.push(`models.${k} is not a setting (models takes ${known.join(', ')})`);
	// the auto-compact window the pass session starts with (claude --autocompact); Claude Code takes 100000 tokens or more
	const win = models.builderContextWindow;
	if (win != null && !(Number.isInteger(win) && win >= 100000))
		problems.push(`models.builderContextWindow must be null or a whole number of tokens, 100000 or more (it is ${show(win)})`);
	for (const k of MODEL_KEYS) {
		const v = models[k];
		if (v == null) continue; // a missing key is reported by the required list
		const why = refusal(modelKind(`models.${k}`), v);
		if (why) problems.push(`models.${k} is ${show(v)}${where(`models.${k}`)}: ${why}`);
	}
	if (models.effort != null && refusal('effort', models.effort))
		problems.push(`models.effort is ${show(models.effort)}${where('models.effort')}: ${refusal('effort', models.effort)}`);
	if (models.efforts !== undefined && !isObject(models.efforts)) problems.push('models.efforts must map roles to effort levels');
	else
		for (const [role, v] of Object.entries(models.efforts ?? {})) {
			if (!EFFORT_ROLES.includes(role)) problems.push(`models.efforts.${role} is not a role (one of ${EFFORT_ROLES.join(', ')})`);
			else if (v != null && refusal('effort', v))
				problems.push(`models.efforts.${role} is ${show(v)}${where(`models.efforts.${role}`)}: ${refusal('effort', v)}`);
		}
	for (const [dotted, name] of Object.entries(ENV_OVERRIDES)) {
		if (!dotted.startsWith('models.') || env[name] === undefined || env[name] === '') continue;
		const why = refusal(dotted === 'models.effort' ? 'effort' : modelKind(dotted), env[name]);
		if (why) problems.push(`${name}=${env[name]} (${dotted}): ${why}`);
	}
	return problems;
}

export const USAGE_MODES = ['standard', 'even'];
const USAGE_KEYS = ['enabled', 'factoryShare', 'mode', 'pollMinutes', 'taskEstimatePct', 'taskEstimateWeekPct'];
const BOOLEAN_TEXT = /^(1|true|yes|on|0|false|no|off)$/i;
const isShare = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
// Why a value is refused for a usage.* key, or null. `kind` is the key's check: a boolean, a share (0 to 100), a positive number or a mode.
const USAGE_CHECKS = {
	enabled: [(v) => typeof v === 'boolean', 'not true or false'],
	factoryShare: [isShare, 'not a number from 0 to 100 (the percent of each limit the factory may use)'],
	mode: [(v) => USAGE_MODES.includes(v), `not a pacing mode (${USAGE_MODES.join(' or ')})`],
	pollMinutes: [isPositive, 'not a number above 0 (minutes between get_usage calls)'],
	taskEstimatePct: [isPositive, 'not a number above 0 (percent of the 5-hour window one task uses)'],
	taskEstimateWeekPct: [isPositive, 'not a number above 0 (percent of the weekly limit one task uses)'],
};

// Problems with the usage.* keys of `config`, and with the DF_USAGE_* variables that override them; each names the layer or the variable.
function usageProblems(config, env, ls) {
	const problems = [];
	const usage = dig(config, 'usage');
	if (usage === undefined) return problems;
	if (!isObject(usage)) return ['usage must map the usage settings to values'];
	const where = (dotted) => {
		if (!ls) return '';
		const source = sourceFrom(ls, dotted, { DF_CONFIG: env.DF_CONFIG });
		return source === 'default' ? ' (default)' : ` (${source})`;
	};
	for (const k of Object.keys(usage))
		if (!USAGE_KEYS.includes(k)) problems.push(`usage.${k} is not a setting (usage takes ${USAGE_KEYS.join(', ')})`);
	for (const k of USAGE_KEYS) {
		const v = usage[k];
		if (v === undefined) continue;
		const [ok, why] = USAGE_CHECKS[k];
		if (!ok(v)) problems.push(`usage.${k} is ${show(v)}${where(`usage.${k}`)}: ${why}`);
	}
	for (const [dotted, name] of Object.entries(ENV_OVERRIDES)) {
		if (!dotted.startsWith('usage.') || env[name] === undefined || env[name] === '') continue;
		const key = dotted.slice('usage.'.length);
		const [ok, why] = USAGE_CHECKS[key];
		const raw = env[name];
		const value = key === 'enabled' ? (BOOLEAN_TEXT.test(raw) ? /^(1|true|yes|on)$/i.test(raw) : raw) : key === 'mode' ? raw : Number(raw);
		if (!ok(value)) problems.push(`${name}=${raw} (${dotted}): ${why}`);
	}
	return problems;
}

export function requiredFor(config) {
	const source = dig(config, 'tasks.source');
	if (!SOURCES.includes(source)) return REQUIRED;
	return [...REQUIRED, ...SOURCE_NEEDS[source].map((k) => `sources.${source}.${k}`), ...STATE_KEYS.map((k) => `sources.${source}.states.${k}`)];
}

const readPluginFile = (rel) => JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8'));

// The MCP servers a configuration cannot do without: those the catalog flags `required` (the browser for web QA), and the device
// runner once a mobile app is set, which the catalog cannot say because it depends on the configuration.
export function requiredServers(config, servers = readPluginFile('mcp/catalog.json').servers ?? {}) {
	const ids = Object.entries(servers)
		.filter(([, s]) => s?.required === true)
		.map(([id]) => id);
	return dig(config, 'mobile.appDir') != null && !ids.includes('maestro') ? [...ids, 'maestro'] : ids;
}

const catalogIds = () => Object.keys(readPluginFile('mcp/catalog.json').servers ?? {});
const pluginList = () => readPluginFile('plugins.json').plugins ?? [];

// Problems with the on/off maps of one layer's data, read against `config` (the merged settings) for what is required.
function togglesProblems(data, config) {
	const problems = [];
	const check = (key, noun, known, required) => {
		const map = dig(data, key);
		if (map === undefined) return;
		if (!isObject(map)) return problems.push(`${key} must be an object of ${noun} ids to true or false`);
		for (const [id, v] of Object.entries(map)) {
			if (!known.includes(id)) problems.push(`${key}.${id} is not ${noun === 'server' ? 'a catalog server' : 'a known plugin'}`);
			if (typeof v !== 'boolean') problems.push(`${key}.${id} must be true or false`);
			else if (v === false && required.includes(id)) problems.push(`${key}.${id} is required and cannot be false`);
		}
	};
	check('mcp.servers', 'server', catalogIds(), requiredServers(config));
	check(
		'plugins.enabled',
		'plugin',
		pluginList().map((p) => p.id),
		pluginList()
			.filter((p) => p.required)
			.map((p) => p.id),
	);
	return problems;
}

const nonEmptyNames = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x);

// The environment types whose one service is a pinned toolchain container (e2e-env.sh writes its compose file): builds and host
// tests run there, so they never depend on a tool install or an export script of the person whose machine runs the pass. qemu and
// wokwi are toolchain containers too, with an emulator (Espressif's QEMU) or the Wokwi simulator's CLI added: the firmware is built
// in the same container it is then run in. hil is the toolchain container plus a dev board of the bench (scripts/boards.mjs), claimed
// under its machine-wide lock for the task.
export const FIRMWARE_TYPES = ['idf', 'pio', 'qemu', 'wokwi', 'hil'];
// The chips Espressif's QEMU emulates, and the QEMU each runs on (the C3 is a RISC-V core, the others Xtensa).
export const QEMU_TARGETS = { esp32: 'xtensa', esp32s3: 'xtensa', esp32c3: 'riscv32' };
// A wokwi-cli release as its GitHub tags name them (v0.29.1 or 0.29.1): the CLI is downloaded at that version, never the latest.
export const WOKWI_CLI_VERSION = /^v?\d+\.\d+\.\d+$/;
// The toolchain a firmware environment builds with: idf or pio. qemu runs ESP-IDF's own QEMU support, so it is always idf; wokwi
// simulates whatever was built and hil runs it on a board, so each is environment.<type>.toolchain (idf by default).
export function firmwareToolchain(config) {
	const type = dig(config, 'environment.type');
	if (type === 'idf' || type === 'qemu') return 'idf';
	if (type === 'pio') return 'pio';
	if (type === 'wokwi' || type === 'hil') return dig(config, `environment.${type}.toolchain`) ?? 'idf';
	return null;
}
// An ESP-IDF release as Espressif tags its images: v5.4.1, 5.4.1 or v6.0. A branch name or `latest` would move under the build.
export const IDF_VERSION = /^v?\d+\.\d+(\.\d+)?$/;
// An image is pinned by a digest, or by a tag that is not `latest`; the tag is what follows the last : after the last / (a
// registry port such as host:5000/name is not a tag).
export function pinnedImage(ref) {
	if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(ref) || ref.length > 255) return false;
	const at = ref.indexOf('@');
	if (at !== -1) return /^sha256:[a-f0-9]{64}$/.test(ref.slice(at + 1));
	const name = ref.slice(ref.lastIndexOf('/') + 1);
	const colon = name.lastIndexOf(':');
	if (colon <= 0) return false;
	const tag = name.slice(colon + 1);
	return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag) && tag !== 'latest';
}
// The toolchain image of a firmware environment -> { image } or { problem }. idf: environment.idf.image when set, else
// espressif/idf at environment.idf.version (with the v its tags carry); pio: environment.pio.image, as there is no official one.
export function firmwareImage(config) {
	const type = firmwareToolchain(config);
	const own = dig(config, `environment.${type}.image`);
	if (type === 'idf') {
		const version = dig(config, 'environment.idf.version');
		if (!(typeof version === 'string' && IDF_VERSION.test(version)))
			return {
				problem:
					'environment.idf.version must be an ESP-IDF release such as v5.4.1, 5.4.1 or v6.0 (never latest or a branch): it pins the espressif/idf image the builds run in',
			};
		if (own != null) {
			if (!pinnedImage(own))
				return {
					problem: 'environment.idf.image must be an image with a tag that is not latest (or a digest), such as espressif/idf:v5.4.1',
				};
			return { image: own };
		}
		return { image: `espressif/idf:v${version.replace(/^v/, '')}` };
	}
	if (type === 'pio') {
		if (!pinnedImage(own))
			return {
				problem:
					'environment.pio.image must name a PlatformIO image with a tag that is not latest (or a digest), such as your-registry/platformio:6.1.16: there is no official image, so the factory does not pick one',
			};
		return { image: own };
	}
	if (type != null) return { problem: `environment.${dig(config, 'environment.type')}.toolchain must be idf or pio` };
	return { problem: `environment.type ${dig(config, 'environment.type') ?? 'none'} has no toolchain image` };
}

// ---- Firmware projects of a mixed repository ----
// A repository whose environment.type is none or compose (a server, an app) can also hold firmware, one project per folder, each
// with its own toolchain: environment.firmware lists them as {dir, type, paths?, idf?, pio?, qemu?, wokwi?, hil?, qa?}. A task gets
// the toolchain container of a project only when it touches that project's folder (scripts/lane.mjs records which, e2e-env.sh starts
// them), so a server-only task runs as it always did and a firmware task is built in the pinned toolchain of its own project.
// Each project reads its toolchain settings as a firmware environment.type of that type would, with its own blocks over the
// repository's environment.idf, .pio, .qemu, .wokwi and .hil, and its `qa` block over qa.firmware (two chips have two heaps).
export const FIRMWARE_PROJECT_KEYS = ['dir', 'type', 'paths', 'idf', 'pio', 'qemu', 'wokwi', 'hil', 'qa'];
const TOOL_BLOCKS = ['idf', 'pio', 'qemu', 'wokwi', 'hil'];
// a folder as the settings name it, without ./ in front or / at the end
export const cleanDir = (dir) =>
	String(dir ?? '')
		.replace(/^(\.\/)+/, '')
		.replace(/\/+$/, '');
// The compose service of a project: fw-<its folder, lower case, every other character a ->, so each project has its own and a
// container name compose makes of it (df-<key>-fw-<slug>-1) is a valid one
export const firmwareSlug = (dir) =>
	cleanDir(dir)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
export const firmwareService = (dir) => `fw-${firmwareSlug(dir)}`;
// The declared projects, each with its folder cleaned and its service -> [{dir, type, service, paths, ...blocks}]. What is not an
// object with a dir is left out here; validate says so.
export function firmwareProjects(config) {
	const list = dig(config, 'environment.firmware');
	if (!Array.isArray(list)) return [];
	return list
		.filter((p) => p && typeof p === 'object' && !Array.isArray(p) && typeof p.dir === 'string' && cleanDir(p.dir))
		.map((p) => ({ ...p, dir: cleanDir(p.dir), service: firmwareService(p.dir), paths: Array.isArray(p.paths) ? p.paths : [] }));
}
export const firmwareProject = (config, dir) => firmwareProjects(config).find((p) => p.dir === cleanDir(dir)) ?? null;
// The settings as one project sees them: environment.type is the project's type, its toolchain blocks lie over the repository's,
// a wokwi project's simulator files are in its own folder unless it names another, and its qa block lies over qa.firmware. Every
// helper of a firmware environment (firmwareToolchain, firmwareImage, the doctor's release check) then reads it unchanged.
export function projectConfig(config, project) {
	const environment = { ...(config?.environment ?? {}), type: project.type };
	delete environment.firmware;
	for (const k of TOOL_BLOCKS) if (project[k] && typeof project[k] === 'object') environment[k] = { ...(environment[k] ?? {}), ...project[k] };
	if (project.type === 'wokwi' && !(project.wokwi && Object.hasOwn(project.wokwi, 'projectDir')))
		environment.wokwi = { ...(environment.wokwi ?? {}), projectDir: project.dir };
	const qa = { ...(config?.qa ?? {}) };
	if (project.qa && typeof project.qa === 'object') qa.firmware = { ...(qa.firmware ?? {}), ...project.qa };
	return { ...config, environment, qa };
}
const insideDir = (file, dir) => file === dir || file.startsWith(`${dir}/`);
// The problems with environment.firmware, each naming the project. Folders are checked as text here (relative, inside the
// repository, no two overlapping); whether each is in the checkout is the doctor's and e2e-env.sh's to say, as a setting may be
// written before the folder is.
export function firmwareProjectProblems(config) {
	const list = dig(config, 'environment.firmware');
	if (list === undefined || list === null) return [];
	if (!Array.isArray(list))
		return ['environment.firmware must be a list of firmware projects, each {"dir": "<folder>", "type": "idf|pio|qemu|wokwi|hil"}'];
	if (!list.length) return [];
	const problems = [];
	const type = dig(config, 'environment.type');
	if (FIRMWARE_TYPES.includes(type))
		problems.push(
			`environment.firmware is for a repository whose environment.type is none or compose; with environment.type ${type} the whole repository is one firmware project already`,
		);
	const seen = [];
	let hil = 0;
	list.forEach((p, i) => {
		const at = `environment.firmware[${i}]`;
		if (!p || typeof p !== 'object' || Array.isArray(p))
			return problems.push(`${at} must be an object such as {"dir": "firmware/app", "type": "idf"}`);
		const name = typeof p.dir === 'string' && p.dir ? `${at} (${cleanDir(p.dir)})` : at;
		for (const k of Object.keys(p))
			if (!FIRMWARE_PROJECT_KEYS.includes(k)) problems.push(`${name}: ${k} is not a project setting (${FIRMWARE_PROJECT_KEYS.join(', ')})`);
		const dir = typeof p.dir === 'string' ? cleanDir(p.dir) : '';
		if (!dir || dir === '.' || path.isAbsolute(p.dir) || dir.split('/').includes('..') || /[\0-\x1f\x7f\\*?[\]{}]/.test(dir))
			problems.push(
				`${name}: dir must be a folder inside the repository (relative, not the root, no .. or glob characters), such as firmware/app`,
			);
		else {
			for (const o of seen)
				if (insideDir(dir, o.dir) || insideDir(o.dir, dir))
					problems.push(`${name}: its folder overlaps ${o.dir}: a file must belong to one project`);
				else if (firmwareService(dir) === firmwareService(o.dir))
					problems.push(`${name}: its folder and ${o.dir} make the same service name ${firmwareService(dir)}: rename one folder`);
			seen.push({ dir });
		}
		if (!FIRMWARE_TYPES.includes(p.type)) return problems.push(`${name}: type must be one of ${FIRMWARE_TYPES.join(', ')}`);
		if (p.type === 'hil') hil++;
		if (
			p.paths !== undefined &&
			!(Array.isArray(p.paths) && p.paths.every((g) => typeof g === 'string' && g && !path.isAbsolute(g) && !g.split('/').includes('..')))
		)
			problems.push(
				`${name}: paths must be a list of globs inside the repository (files outside the folder that belong to the project, such as a shared header)`,
			);
		for (const k of [...TOOL_BLOCKS, 'qa'])
			if (p[k] !== undefined && (p[k] === null || typeof p[k] !== 'object' || Array.isArray(p[k])))
				problems.push(`${name}: ${k} must be an object`);
		// the project's own settings, checked by the same rules a firmware environment.type of its type is
		const own = projectConfig(config, p);
		const fw = firmwareImage(own);
		if (fw.problem) problems.push(`${name}: ${fw.problem}`);
		if (p.type === 'qemu' && !Object.hasOwn(QEMU_TARGETS, dig(own, 'environment.qemu.target') ?? ''))
			problems.push(`${name}: qemu.target must be one of ${Object.keys(QEMU_TARGETS).join(', ')}: it is required for a qemu project`);
		if (
			p.type === 'wokwi' &&
			!(typeof dig(own, 'environment.wokwi.cliVersion') === 'string' && WOKWI_CLI_VERSION.test(dig(own, 'environment.wokwi.cliVersion')))
		)
			problems.push(`${name}: wokwi.cliVersion must be a wokwi-cli release such as 0.29.1 (never latest)`);
		if (p.type === 'hil' && !BOARD_CHIPS.includes(dig(own, 'environment.hil.chip')))
			problems.push(`${name}: hil.chip must be one of ${BOARD_CHIPS.join(', ')}: it is required for a hil project`);
		const hilBoard = dig(own, 'environment.hil.board');
		if (p.type === 'hil' && hilBoard != null && !(typeof hilBoard === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(hilBoard)))
			problems.push(`${name}: hil.board must be the label (role) or id of a registered board, or null for any board of the chip`);
		if (p.qa && typeof p.qa === 'object') {
			for (const k of Object.keys(p.qa))
				if (!['sizeBudget', 'heapMinFreeBytes'].includes(k))
					problems.push(`${name}: qa.${k} is not a project setting (sizeBudget, heapMinFreeBytes)`);
			const sb = p.qa.sizeBudget;
			if (
				sb !== undefined &&
				sb !== null &&
				(typeof sb !== 'object' ||
					Array.isArray(sb) ||
					!Object.entries(sb).every(
						([k, v]) => ['flashBytes', 'dramBytes', 'iramBytes'].includes(k) && (v === null || (Number.isInteger(v) && v >= 0)),
					))
			)
				problems.push(
					`${name}: qa.sizeBudget must be an object of flashBytes, dramBytes and iramBytes, each a whole number of bytes or null`,
				);
			const hm = p.qa.heapMinFreeBytes;
			if (hm !== undefined && hm !== null && !(Number.isInteger(hm) && hm >= 0))
				problems.push(`${name}: qa.heapMinFreeBytes must be a whole number of bytes, 0 or more, or null`);
		}
	});
	// one board per task: env.json's boardLock, the bench lock and the flasher's walk each hold one board, so one project is a hil one
	if (hil > 1) problems.push('environment.firmware may hold one hil project: a task claims one board of the bench');
	return problems;
}
// The projects whose files are in a list of changed (or named) files -> { projects: [dir...], outside: [file...] }. A file is a
// project's when it is under its folder or matches one of its paths; `firmware` (a matcher of the firmware globs) says which of the
// other files are firmware all the same, and those are `outside`: a firmware change no declared project builds.
export function touchedFirmwareProjects(config, files, { isFirmware = () => false, toRegExp } = {}) {
	const projects = firmwareProjects(config);
	const hit = new Set();
	const outside = [];
	for (const raw of Array.isArray(files) ? files : []) {
		const f = cleanDir(raw);
		if (!f) continue;
		const p = projects.find((x) => insideDir(f, x.dir) || (toRegExp && x.paths.some((g) => toRegExp(g).test(f))));
		if (p) hit.add(p.dir);
		else if (isFirmware(f)) outside.push(f);
	}
	return { projects: projects.filter((p) => hit.has(p.dir)).map((p) => p.dir), outside };
}

// With no argument the configuration in effect is checked, and so is each layer on its own: a required server turned off
// in the user's file is a mistake even where the project's file turns it back on.
// The DF_* model and effort variables in `env` are checked too, and in the layered form each bad model or effort names its layer.
export function validate(config, { env = process.env } = {}) {
	const layered = config === undefined;
	const ls = layered ? layers({ env }) : null;
	if (layered) config = ls.reduce((acc, l) => merge(acc, l.data), {});
	const source = dig(config, 'tasks.source');
	const problems = [];
	const offered = layered ? ls.map((l) => l.data) : [config];
	for (const p of offered.flatMap((data) => togglesProblems(data, config))) if (!problems.includes(p)) problems.push(p);
	if (!SOURCES.includes(source)) problems.push(`tasks.source must be one of ${SOURCES.join(', ')}`);
	for (const k of requiredFor(config)) {
		const v = dig(config, k);
		if (v === undefined || v === null || (Array.isArray(v) && v.length === 0 && k.endsWith('.projects'))) problems.push(`missing ${k}`);
	}
	if (SOURCES.includes(source)) {
		const states = dig(config, `sources.${source}.states`) ?? {};
		for (const k of ['ready', 'done']) {
			if (states[k] !== undefined && !nonEmptyNames(states[k]))
				problems.push(`sources.${source}.states.${k} must be a non-empty list of names`);
		}
	}
	const projects = dig(config, 'sources.jira.projects');
	if (source === 'jira' && Array.isArray(projects) && !projects.every((p) => /^[A-Z][A-Z0-9]+$/.test(p)))
		problems.push('sources.jira.projects must be upper-case keys');
	const repo = dig(config, 'sources.github.repo');
	if (repo != null && !/^[\w.-]+\/[\w.-]+$/.test(repo)) problems.push('sources.github.repo must look like owner/name');
	for (const k of NUMERIC) {
		const v = dig(config, k);
		if (v !== undefined && !(Number.isInteger(v) && v >= 0)) problems.push(`${k} must be a non-negative integer`);
	}
	if (dig(config, 'tasks.bugTypes') !== undefined && !nonEmptyNames(dig(config, 'tasks.bugTypes')))
		problems.push('tasks.bugTypes must be a non-empty list of names');
	if (!/^[A-Za-z][A-Za-z0-9]*-[0-9]+$/.test(dig(config, 'tasks.placeholderKey') ?? ''))
		problems.push('tasks.placeholderKey must look like TASK-000');
	if (!['auto', 'local', 'cloud'].includes(dig(config, 'runtime.mode') ?? 'auto')) problems.push('runtime.mode must be auto, local or cloud');
	if (!SCHEDULERS.includes(dig(config, 'runtime.scheduler') ?? 'auto')) problems.push(`runtime.scheduler must be one of ${SCHEDULERS.join(', ')}`);
	const keepInPasses = dig(config, 'plugins.keepInPasses');
	if (
		keepInPasses !== undefined &&
		!(Array.isArray(keepInPasses) && keepInPasses.every((id) => typeof id === 'string' && /^[^@\s]+@[^@\s]+$/.test(id)))
	)
		problems.push('plugins.keepInPasses must be a list of plugin ids (name@marketplace)');
	const sandbox = dig(config, 'sandbox.enabled');
	if (sandbox != null && typeof sandbox !== 'boolean') problems.push('sandbox.enabled must be true, false or null');
	const presets = dig(config, 'sandbox.presets');
	if (presets !== undefined && !(Array.isArray(presets) && presets.every((p) => Object.hasOwn(SANDBOX_PRESETS, p))))
		problems.push(`sandbox.presets must be a list of preset names (${Object.keys(SANDBOX_PRESETS).join(', ')})`);
	const wt = dig(config, 'git.worktreeRoot');
	if (wt !== undefined && (typeof wt !== 'string' || !wt)) problems.push('git.worktreeRoot must be a folder path');
	const factoryRepo = dig(config, 'improvement.factoryRepo');
	if (factoryRepo != null && (typeof factoryRepo !== 'string' || !factoryRepo))
		problems.push('improvement.factoryRepo must be a folder path or null');
	const attribution = dig(config, 'git.agentAttribution');
	if (attribution !== undefined && typeof attribution !== 'boolean') problems.push('git.agentAttribution must be true or false');
	for (const k of ['pr.reviewedOnMergeInto', 'pr.doneOnMergeInto', 'sources.notion.project']) {
		const v = dig(config, k);
		if (v != null && (typeof v !== 'string' || !v)) problems.push(`${k} must be a name or null`);
	}
	const keepUpToDate = dig(config, 'pr.keepUpToDate');
	if (keepUpToDate !== undefined && typeof keepUpToDate !== 'boolean') problems.push('pr.keepUpToDate must be true or false');
	const shared = dig(config, 'pr.sharedBranches');
	if (shared !== undefined && !(Array.isArray(shared) && shared.every((b) => typeof b === 'string' && /^[A-Za-z0-9._/-]+$/.test(b))))
		problems.push('pr.sharedBranches must be a list of branch names');
	const autoMergeOn = dig(config, 'autoMerge.enabled');
	if (autoMergeOn !== undefined && typeof autoMergeOn !== 'boolean') problems.push('autoMerge.enabled must be true or false');
	const allowDecisions = dig(config, 'autoMerge.allowDecisions');
	if (allowDecisions !== undefined && typeof allowDecisions !== 'boolean') problems.push('autoMerge.allowDecisions must be true or false');
	const autoMergeLabel = dig(config, 'autoMerge.label');
	if (autoMergeLabel !== undefined && (typeof autoMergeLabel !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(autoMergeLabel)))
		problems.push('autoMerge.label must be a label name (letters, digits, . _ : -)');
	if (
		autoMergeLabel !== undefined &&
		['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel'].some(
			(k) => String(autoMergeLabel).toLowerCase() === String(dig(config, k)).toLowerCase(),
		)
	)
		problems.push('autoMerge.label must be a label name that differs from tasks.label, tasks.blockedLabel and tasks.questionLabel');
	const autoMergeMethod = dig(config, 'autoMerge.method');
	if (autoMergeMethod !== undefined && !['squash', 'merge', 'rebase'].includes(autoMergeMethod))
		problems.push('autoMerge.method must be one of squash, merge, rebase');
	const autoMergeSize = dig(config, 'autoMerge.maxSize');
	if (autoMergeSize !== undefined) {
		const buckets = dig(config, 'pr.sizeLabels') ?? {};
		if (typeof autoMergeSize !== 'string' || !Object.hasOwn(buckets, autoMergeSize))
			problems.push('autoMerge.maxSize must name a pr.sizeLabels bucket');
		else if (typeof buckets[autoMergeSize] !== 'number') problems.push(`autoMerge.maxSize ${autoMergeSize} needs a line bound in pr.sizeLabels`);
	}
	// where the QA report goes (scripts/report.mjs): a PR comment needs nothing more; an attachment and a page need the tracker that
	// has them; a command needs the command
	const reportPublish = dig(config, 'report.publish');
	const REPORT_PUBLISH = ['pr-comment', 'attachment', 'notion-page', 'command'];
	if (reportPublish !== undefined && !REPORT_PUBLISH.includes(reportPublish))
		problems.push(`report.publish must be one of ${REPORT_PUBLISH.join(', ')}`);
	if (reportPublish === 'attachment' && source !== 'jira') problems.push('report.publish attachment needs tasks.source jira');
	if (reportPublish === 'notion-page' && source !== 'notion') problems.push('report.publish notion-page needs tasks.source notion');
	const reportCommand = dig(config, 'report.command');
	if (reportCommand != null && (typeof reportCommand !== 'string' || !reportCommand.trim()))
		problems.push('report.command must be a command or null');
	else if (reportPublish === 'command' && reportCommand == null) problems.push('report.command is required when report.publish is command');
	// the command runs with PATH and HOME only, plus these: the scheduler's own tokens are never passed by default
	const reportEnv = dig(config, 'report.commandEnv');
	if (reportEnv !== undefined && !(Array.isArray(reportEnv) && reportEnv.every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))))
		problems.push('report.commandEnv must be a list of environment variable names');
	const bugbot = dig(config, 'review.bugbot');
	if (bugbot !== undefined && typeof bugbot !== 'boolean') problems.push('review.bugbot must be true or false');
	if (bugbot === true)
		for (const k of ['review.bugbotComment', 'review.bugbotAuthor'])
			if (typeof dig(config, k) !== 'string' || !dig(config, k)) problems.push(`${k} is required when review.bugbot is true`);
	const unblock = dig(config, 'tasks.unblockOnPr');
	if (unblock !== undefined && typeof unblock !== 'boolean') problems.push('tasks.unblockOnPr must be true or false');
	const anyPr = dig(config, 'tasks.stackOnAnyPr');
	if (anyPr !== undefined && typeof anyPr !== 'boolean') problems.push('tasks.stackOnAnyPr must be true or false');
	else if (anyPr === true && unblock !== true)
		problems.push("tasks.stackOnAnyPr needs tasks.unblockOnPr on: stacking on any PR is a kind of building on a blocker's PR");
	const depth = dig(config, 'caps.maxStackDepth');
	if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1)) problems.push('caps.maxStackDepth must be a positive integer');
	const checkTimeout = dig(config, 'environment.checkTimeout');
	if (checkTimeout !== undefined && !(Number.isInteger(checkTimeout) && checkTimeout >= 1))
		problems.push('environment.checkTimeout must be a positive integer');
	const stackedCap = dig(config, 'caps.maxStackedPrs');
	if (stackedCap !== undefined && !(Number.isInteger(stackedCap) && stackedCap >= 1))
		problems.push('caps.maxStackedPrs must be a positive integer');
	if (dig(config, 'cleanup.takeover') !== undefined)
		problems.push(
			'cleanup.takeover is not a setting: a repository file cannot grant takeover. The machine owner sets DF_TAKEOVER=1 in <state>/.env.local (or the shell that starts a run)',
		);
	const agentDecides = dig(config, 'blocked.agentDecides');
	if (agentDecides !== undefined && typeof agentDecides !== 'boolean') problems.push('blocked.agentDecides must be true or false');
	const cports = dig(config, 'cleanup.ports');
	if (cports !== undefined && !(Array.isArray(cports) && cports.every((p) => Number.isInteger(p) && p > 0 && p < 65536)))
		problems.push('cleanup.ports must be a list of port numbers');
	const minFree = dig(config, 'cleanup.minFreeGb');
	if (minFree !== undefined && !(typeof minFree === 'number' && Number.isFinite(minFree) && minFree >= 0))
		problems.push('cleanup.minFreeGb must be a number of GB, 0 or more (0 turns the disk check off)');
	const mergedWt = dig(config, 'cleanup.mergedWorktrees');
	if (mergedWt !== undefined && typeof mergedWt !== 'boolean') problems.push('cleanup.mergedWorktrees must be true or false');
	const preCommit = dig(config, 'environment.preCommit');
	if (preCommit != null && (typeof preCommit !== 'string' || !preCommit)) problems.push('environment.preCommit must be a command or null');
	const type = dig(config, 'environment.type');
	if (type !== undefined && !['none', 'compose', ...FIRMWARE_TYPES].includes(type))
		problems.push('environment.type must be none, compose, idf, pio, qemu, wokwi or hil');
	if (FIRMWARE_TYPES.includes(type)) {
		const fw = firmwareImage(config);
		if (fw.problem) problems.push(fw.problem);
	}
	problems.push(...firmwareProjectProblems(config));
	// set but not used is fine; set and malformed is a mistake waiting for the day the type changes
	const qemuTarget = dig(config, 'environment.qemu.target');
	if ((type === 'qemu' || qemuTarget != null) && !Object.hasOwn(QEMU_TARGETS, qemuTarget ?? ''))
		problems.push(
			`environment.qemu.target must be one of ${Object.keys(QEMU_TARGETS).join(', ')} (the chips Espressif's QEMU emulates)${type === 'qemu' ? ': it is required when environment.type is qemu' : ''}`,
		);
	const wokwiTool = dig(config, 'environment.wokwi.toolchain');
	// with type wokwi, firmwareImage above has said so already
	if (type !== 'wokwi' && wokwiTool != null && !['idf', 'pio'].includes(wokwiTool)) problems.push('environment.wokwi.toolchain must be idf or pio');
	const hilTool = dig(config, 'environment.hil.toolchain');
	if (type !== 'hil' && hilTool != null && !['idf', 'pio'].includes(hilTool)) problems.push('environment.hil.toolchain must be idf or pio');
	const hilChip = dig(config, 'environment.hil.chip');
	if ((type === 'hil' || hilChip != null) && !BOARD_CHIPS.includes(hilChip))
		problems.push(
			`environment.hil.chip must be one of ${BOARD_CHIPS.join(', ')} (the chip the firmware is built for, so no board of another chip is claimed)${type === 'hil' ? ': it is required when environment.type is hil' : ''}`,
		);
	const hilBoard = dig(config, 'environment.hil.board');
	if (hilBoard != null && !(typeof hilBoard === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(hilBoard)))
		problems.push(
			'environment.hil.board must be the label (role) or id of a registered board: lower-case letters, digits, - and _, or null for any board of the chip',
		);
	const hilPython = dig(config, 'environment.hil.python');
	if (hilPython != null && !(typeof hilPython === 'string' && /^[\w./~+-]+$/.test(hilPython)))
		problems.push(
			'environment.hil.python must be a Python program name or path (python3, or the python of a virtual environment with esptool and pytest-embedded)',
		);
	const cliVersion = dig(config, 'environment.wokwi.cliVersion');
	if ((type === 'wokwi' || cliVersion != null) && !(typeof cliVersion === 'string' && WOKWI_CLI_VERSION.test(cliVersion)))
		problems.push(
			'environment.wokwi.cliVersion must be a wokwi-cli release such as 0.29.1 (never latest): the CLI is downloaded at that version',
		);
	const wokwiDir = dig(config, 'environment.wokwi.projectDir');
	if (
		wokwiDir !== undefined &&
		!(
			typeof wokwiDir === 'string' &&
			wokwiDir &&
			!path.isAbsolute(wokwiDir) &&
			!wokwiDir.split(/[\\/]/).includes('..') &&
			!/[\0-\x1f\x7f]/.test(wokwiDir)
		)
	)
		problems.push('environment.wokwi.projectDir must be a folder inside the repository (relative, no ..), where wokwi.toml and diagram.json are');
	const minutes = dig(config, 'environment.wokwi.monthlyMinutes');
	if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 0))
		problems.push('environment.wokwi.monthlyMinutes must be a whole number of minutes, 0 or more (0 turns the budget warning off)');
	const idfVersion = dig(config, 'environment.idf.version');
	if (firmwareToolchain(config) !== 'idf' && idfVersion != null && !(typeof idfVersion === 'string' && IDF_VERSION.test(idfVersion)))
		problems.push('environment.idf.version must be an ESP-IDF release such as v5.4.1, 5.4.1 or v6.0 (never latest or a branch)');
	for (const t of ['idf', 'pio']) {
		const image = dig(config, `environment.${t}.image`);
		if (firmwareToolchain(config) !== t && image != null && !pinnedImage(image))
			problems.push(`environment.${t}.image must be an image with a tag that is not latest (or a digest)`);
	}
	if (type === 'compose') {
		for (const k of ['composeFile', 'service'])
			if (!dig(config, `environment.${k}`)) problems.push(`environment.${k} is required when environment.type is compose`);
	}
	if (type === 'compose' || FIRMWARE_TYPES.includes(type)) {
		const setup = dig(config, 'environment.setup');
		const step = (c) =>
			(typeof c === 'string' && c) ||
			(c && typeof c === 'object' && typeof c.run === 'string' && c.run && (c.user === undefined || (typeof c.user === 'string' && c.user)));
		if (setup !== undefined && !(Array.isArray(setup) && setup.every(step)))
			problems.push('environment.setup must be a list of commands, each a string or {"run": "...", "user": "..."}');
	}
	const directHost = dig(config, 'environment.directHost');
	if (directHost !== undefined) {
		const sample = typeof directHost === 'string' ? directHost.replaceAll('{service}', 'a').replaceAll('{project}', 'a') : '';
		if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(sample))
			problems.push("environment.directHost must be a host name, with {service} and {project} where the stack's own names go");
	}
	const directEnv = dig(config, 'environment.directEnv');
	if (directEnv !== undefined) {
		const text = (v) => typeof v === 'string' && v.length <= 2000 && !/[\0-\x1f\x7f]/.test(v) && !/\{(?!host\}|origin\})[^}]*\}/.test(v);
		if (
			!(
				directEnv &&
				typeof directEnv === 'object' &&
				!Array.isArray(directEnv) &&
				Object.entries(directEnv).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && text(v))
			)
		)
			problems.push(
				"environment.directEnv must map variable names (letters, digits and _) to text of at most 2000 characters, with {host} and {origin} where the stack's own address goes",
			);
	}
	const hosts = dig(config, 'environment.hosts');
	if (hosts !== undefined) {
		if (!isObject(hosts)) problems.push('environment.hosts must map host names to addresses, such as {"api.local": "127.0.0.1"}');
		else
			for (const [name, addr] of Object.entries(hosts)) {
				if (!HOST_NAME.test(name) || /^[\d.]+$/.test(name))
					problems.push(`environment.hosts: ${JSON.stringify(name)} is not a host name (letters, digits, - and . only)`);
				if (!isPrivateAddress(addr))
					problems.push(
						`environment.hosts.${name} is ${JSON.stringify(addr)}: the address must be a loopback or private one (127.0.0.0/8, ::1, 10/8, 172.16/12, 192.168/16), so a host entry never points a probe at the internet`,
					);
			}
	}
	const seed = dig(config, 'environment.seedCommand');
	if (seed != null && (typeof seed !== 'string' || !seed)) problems.push('environment.seedCommand must be a command or null');
	problems.push(...accountProblems(dig(config, 'qa.accounts')));
	const playwrightPath = dig(config, 'qa.playwrightPath');
	if (playwrightPath != null && !(typeof playwrightPath === 'string' && path.isAbsolute(playwrightPath)))
		problems.push('qa.playwrightPath must be the absolute path of the playwright package folder, or null');
	const benchOn = dig(config, 'qa.bench');
	if (benchOn !== undefined && typeof benchOn !== 'boolean') problems.push('qa.bench must be true or false');
	const benchThreshold = dig(config, 'qa.benchThreshold');
	if (benchThreshold !== undefined && !(typeof benchThreshold === 'number' && Number.isFinite(benchThreshold) && benchThreshold >= 1))
		problems.push('qa.benchThreshold must be a number of at least 1 (1.25: a step 25% slower than at the merge base is a regression)');
	// the firmware quality gates: a byte count each, or null for no limit (a negative growth budget would refuse every build)
	for (const k of ['flashBytes', 'dramBytes', 'iramBytes']) {
		const v = dig(config, `qa.firmware.sizeBudget.${k}`);
		if (v != null && !(Number.isInteger(v) && v >= 0))
			problems.push(
				`qa.firmware.sizeBudget.${k} must be a whole number of bytes, 0 or more (how much the region may grow), or null for no limit`,
			);
	}
	const sizeBudget = dig(config, 'qa.firmware.sizeBudget');
	if (sizeBudget !== undefined && sizeBudget !== null && (typeof sizeBudget !== 'object' || Array.isArray(sizeBudget)))
		problems.push('qa.firmware.sizeBudget must be an object of flashBytes, dramBytes and iramBytes');
	const heapMin = dig(config, 'qa.firmware.heapMinFreeBytes');
	if (heapMin != null && !(Number.isInteger(heapMin) && heapMin >= 0))
		problems.push('qa.firmware.heapMinFreeBytes must be a whole number of bytes, 0 or more, or null to leave the heap unchecked');
	const buildFiles = dig(config, 'environment.buildFiles');
	if (buildFiles !== undefined && !(Array.isArray(buildFiles) && buildFiles.every((g) => typeof g === 'string' && g)))
		problems.push('environment.buildFiles must be a list of globs');
	const axes = dig(config, 'review.specialistAxes');
	if (axes && typeof axes === 'object') {
		for (const [name, globs] of Object.entries(axes)) {
			if (!AXES.includes(name)) problems.push(`review.specialistAxes.${name} is not one of ${AXES.join(', ')}`);
			if (!Array.isArray(globs) || !globs.every((g) => typeof g === 'string' && g))
				problems.push(`review.specialistAxes.${name} must be a list of globs`);
		}
	}
	const envs = dig(config, 'environments');
	if (envs && typeof envs === 'object') {
		for (const [name, e] of Object.entries(envs)) {
			if (e && e.axiomDatasets !== undefined && !Array.isArray(e.axiomDatasets))
				problems.push(`environments.${name}.axiomDatasets must be a list`);
			const remote = e?.remote;
			if (remote != null) {
				if (typeof remote !== 'object' || Array.isArray(remote)) problems.push(`environments.${name}.remote must be an object with a url`);
				else {
					if (!/^https?:\/\/[^\s/@]+(:\d+)?(\/\S*)?$/.test(remote.url ?? ''))
						problems.push(`environments.${name}.remote.url must be an http(s) address without credentials`);
					const accounts = remote.accounts ?? [];
					if (!(Array.isArray(accounts) && accounts.every((a) => typeof a === 'string' && /^[A-Za-z0-9_-]+$/.test(a))))
						problems.push(`environments.${name}.remote.accounts must be a list of account names (letters, digits, - and _)`);
					if (remote.defaultAccount != null && !accounts.includes(remote.defaultAccount))
						problems.push(`environments.${name}.remote.defaultAccount must be one of its accounts`);
					if (!/^[A-Za-z0-9_-]+$/.test(name)) problems.push(`environments.${name}: a remote environment name is letters, digits, - and _`);
				}
			}
		}
	}
	const skipHooks = dig(config, 'git.skipCommitHooks');
	if (skipHooks !== undefined && typeof skipHooks !== 'boolean') problems.push('git.skipCommitHooks must be true or false');
	const repoSkills = dig(config, 'repoSkills');
	if (repoSkills !== undefined) {
		if (!repoSkills || typeof repoSkills !== 'object' || Array.isArray(repoSkills))
			problems.push('repoSkills must map phases to lists of skill names');
		else
			for (const [phase, list] of Object.entries(repoSkills)) {
				if (!REPO_SKILL_PHASES.includes(phase)) problems.push(`repoSkills.${phase} is not a phase (${REPO_SKILL_PHASES.join(', ')})`);
				else if (!(Array.isArray(list) && list.every((n) => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(n))))
					problems.push(`repoSkills.${phase} must be a list of skill names such as repo-rules or plugin:skill`);
			}
	}
	const readFirst = dig(config, 'review.readFirst');
	if (
		readFirst !== undefined &&
		!(Array.isArray(readFirst) && readFirst.every((f) => typeof f === 'string' && f && !path.isAbsolute(f) && !f.split('/').includes('..')))
	)
		problems.push('review.readFirst must be a list of file paths inside the repository (no absolute path, no ..)');
	// Context7 ids such as /websites/espressif_projects_esp-idf_en_release-v6_0 or /espressif/esp-idf/v5.5.3: the agents query them
	// as they are, so a pinned project reads the docs of its own release instead of whatever a name search ranks first
	const c7 = dig(config, 'context7.libraries');
	if (c7 !== undefined && !(Array.isArray(c7) && c7.every((id) => typeof id === 'string' && CONTEXT7_ID.test(id))))
		problems.push('context7.libraries must be a list of Context7 library ids such as /org/project or /org/project/version');
	const questionLabel = dig(config, 'tasks.questionLabel');
	if (questionLabel !== undefined && (typeof questionLabel !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(questionLabel)))
		problems.push('tasks.questionLabel must be a label name (letters, digits, . _ : -)');
	if (questionLabel !== undefined && questionLabel === dig(config, 'tasks.blockedLabel'))
		problems.push('tasks.questionLabel must differ from tasks.blockedLabel');
	const missingCriteria = dig(config, 'tasks.missingCriteria');
	if (missingCriteria !== undefined && !['block', 'propose', 'assume'].includes(missingCriteria))
		problems.push('tasks.missingCriteria must be block, propose or assume');
	const confirmLabel = dig(config, 'tasks.confirmLabel');
	if (confirmLabel !== undefined && (typeof confirmLabel !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(confirmLabel)))
		problems.push('tasks.confirmLabel must be a label name (letters, digits, . _ : -)');
	else if (
		confirmLabel !== undefined &&
		['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel', 'autoMerge.label'].some(
			(k) => confirmLabel.toLowerCase() === String(dig(config, k)).toLowerCase(),
		)
	)
		problems.push('tasks.confirmLabel must differ from tasks.label, tasks.blockedLabel, tasks.questionLabel and autoMerge.label');
	const fixFailedChecks = dig(config, 'review.fixFailedChecks');
	if (fixFailedChecks !== undefined && typeof fixFailedChecks !== 'boolean') problems.push('review.fixFailedChecks must be true or false');
	const ruleKeys = dig(config, 'improvement.ruleKeys');
	if (ruleKeys !== undefined && typeof ruleKeys !== 'boolean') problems.push('improvement.ruleKeys must be true or false');
	// a command the promote check runs in the worktree: one line, like report.command
	const docsCheck = dig(config, 'improvement.docsCheck');
	if (docsCheck != null && !(typeof docsCheck === 'string' && docsCheck.trim() && docsCheck.length <= 500 && !/[\r\n\0]/.test(docsCheck)))
		problems.push('improvement.docsCheck must be null (use the package.json "docs:check" script), "off" or a one-line command');
	const peerOn = dig(config, 'review.peer.enabled');
	if (peerOn !== undefined && typeof peerOn !== 'boolean') problems.push('review.peer.enabled must be true or false');
	// the peer prompts are read from the repository under review: a path that leaves it would let a setting point a reviewer at any file
	const peerFrom = dig(config, 'review.peer.promptsFrom');
	if (
		peerFrom !== undefined &&
		peerFrom !== null &&
		!(typeof peerFrom === 'string' && peerFrom && !path.isAbsolute(peerFrom) && !peerFrom.split(/[\\/]/).includes('..'))
	)
		problems.push('review.peer.promptsFrom must be null or a folder inside the repository (a relative path, no ..)');
	const ciRounds = dig(config, 'caps.maxCiFixRounds');
	if (ciRounds !== undefined && !(Number.isInteger(ciRounds) && ciRounds >= 1)) problems.push('caps.maxCiFixRounds must be a positive integer');
	const wakeWorkflows = dig(config, 'scheduler.wakeWorkflows');
	if (
		wakeWorkflows !== undefined &&
		!(Array.isArray(wakeWorkflows) && wakeWorkflows.every((w) => typeof w === 'string' && w.trim() && w.length <= 200 && !/[\r\n]/.test(w)))
	)
		problems.push('scheduler.wakeWorkflows must be a list of workflow names (one line each, at most 200 characters)');
	else if (Array.isArray(wakeWorkflows) && wakeWorkflows.includes('dev-factory tick'))
		problems.push("scheduler.wakeWorkflows must not name the factory's own workflow (dev-factory tick): its failures would wake it again");
	const wake = dig(config, 'scheduler.wake');
	if (wake !== undefined && typeof wake !== 'boolean') problems.push('scheduler.wake must be true or false');
	const publishPartial = dig(config, 'blocked.publishPartial');
	if (publishPartial !== undefined && typeof publishPartial !== 'boolean') problems.push('blocked.publishPartial must be true or false');
	const partialLabel = dig(config, 'blocked.partialLabel');
	if (partialLabel !== undefined && (typeof partialLabel !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(partialLabel)))
		problems.push('blocked.partialLabel must be a label name (letters, digits, . _ : -)');
	else if (
		partialLabel !== undefined &&
		['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel', 'tasks.confirmLabel', 'autoMerge.label'].some(
			(k) => partialLabel.toLowerCase() === String(dig(config, k)).toLowerCase(),
		)
	)
		problems.push(
			'blocked.partialLabel must differ from tasks.label, tasks.blockedLabel, tasks.questionLabel, tasks.confirmLabel and autoMerge.label',
		);
	// a plan PR waiting for a person's sign-off: equal to a label the factory sets or acts on, it would park every task or authorise
	// the merge it exists to stop
	const signOffLabel = dig(config, 'plan.signOffLabel');
	if (signOffLabel !== undefined && (typeof signOffLabel !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(signOffLabel)))
		problems.push('plan.signOffLabel must be a label name (letters, digits, . _ : -)');
	else if (
		signOffLabel !== undefined &&
		['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel', 'tasks.confirmLabel', 'autoMerge.label', 'blocked.partialLabel'].some(
			(k) => signOffLabel.toLowerCase() === String(dig(config, k)).toLowerCase(),
		)
	)
		problems.push(
			'plan.signOffLabel must differ from tasks.label, tasks.blockedLabel, tasks.questionLabel, tasks.confirmLabel, autoMerge.label and blocked.partialLabel',
		);
	// release gates: the label that makes a PR a release (its lint and SBOM check are required), and the label only a person adds to
	// approve a secure-version bump (it burns an eFuse bit on every device). The two must differ from each other and from every label
	// the factory sets itself, or the factory would approve its own bump.
	const factoryLabels = [
		'tasks.label',
		'tasks.blockedLabel',
		'tasks.questionLabel',
		'tasks.confirmLabel',
		'autoMerge.label',
		'blocked.partialLabel',
		'plan.signOffLabel',
	];
	for (const k of ['release.label', 'release.secureVersionLabel']) {
		const v = dig(config, k);
		if (v === undefined) continue;
		if (typeof v !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(v)) problems.push(`${k} must be a label name (letters, digits, . _ : -)`);
		else if (factoryLabels.some((o) => v.toLowerCase() === String(dig(config, o)).toLowerCase()))
			problems.push(`${k} must differ from ${factoryLabels.join(', ')}`);
	}
	const releaseLabel = dig(config, 'release.label');
	if (typeof releaseLabel === 'string' && releaseLabel.toLowerCase() === String(dig(config, 'release.secureVersionLabel')).toLowerCase())
		problems.push('release.label and release.secureVersionLabel must differ');
	const releaseConfig = dig(config, 'release.sdkconfig');
	if (
		releaseConfig != null &&
		!(
			Array.isArray(releaseConfig) &&
			releaseConfig.length > 0 &&
			releaseConfig.every((f) => typeof f === 'string' && f && !path.isAbsolute(f) && !f.split(/[\\/]/).includes('..'))
		)
	)
		problems.push('release.sdkconfig must be null or a list of sdkconfig files relative to the repository, in the order ESP-IDF merges them');
	const ignoreAuthors = dig(config, 'tasks.ignoreCommentAuthors');
	if (ignoreAuthors !== undefined && !(Array.isArray(ignoreAuthors) && ignoreAuthors.every((a) => typeof a === 'string' && a.trim())))
		problems.push('tasks.ignoreCommentAuthors must be a list of comment author ids or names');
	const portsSetting = dig(config, 'environment.ports');
	if (portsSetting !== undefined && !['auto', 'canonical', 'direct', 'none'].includes(portsSetting))
		problems.push('environment.ports must be auto, canonical, direct or none');
	const lane = dig(config, 'mobile.lane');
	if (lane !== undefined && !['hints', 'classify'].includes(lane)) problems.push('mobile.lane must be hints or classify');
	const platform = dig(config, 'mobile.platform');
	if (platform !== undefined && !['ios', 'android'].includes(platform))
		problems.push('mobile.platform must be ios or android (leave it unset to infer it from the ticket)');
	for (const k of [
		'mobile.androidAvd',
		'mobile.iosAutofillOff',
		'mobile.androidBuild',
		'mobile.appId',
		'mobile.androidAppId',
		'mobile.deviceSetup',
		'mobile.androidDeviceSetup',
		'mobile.open',
		'mobile.androidOpen',
	]) {
		const v = dig(config, k);
		if (v != null && (typeof v !== 'string' || !v)) problems.push(`${k} must be a non-empty string or null`);
	}
	if (dig(config, 'mobile.clientLogs') !== undefined && typeof dig(config, 'mobile.clientLogs') !== 'boolean')
		problems.push('mobile.clientLogs must be true or false');
	const rev = dig(config, 'mobile.androidReversePorts');
	if (rev !== undefined && !(Array.isArray(rev) && rev.every((p) => Number.isInteger(p) && p > 0 && p < 65536)))
		problems.push('mobile.androidReversePorts must be a list of port numbers');
	const javaHome = dig(config, 'mobile.javaHome');
	if (javaHome != null && !(typeof javaHome === 'string' && path.isAbsolute(javaHome)))
		problems.push('mobile.javaHome must be an absolute path or null');
	const login = dig(config, 'mobile.login');
	if (login !== undefined && !(login && typeof login === 'object' && Object.values(login).every((v) => typeof v === 'string' && v)))
		problems.push('mobile.login must map userField, passwordField, submit and success to element ids');
	const maxMb = dig(config, 'evidence.maxAttachmentMb');
	if (maxMb !== undefined && !(typeof maxMb === 'number' && maxMb > 0 && maxMb <= 1024))
		problems.push('evidence.maxAttachmentMb must be a number of megabytes above 0');
	const cmd = dig(config, 'coverage.command');
	if (cmd != null && (typeof cmd !== 'string' || !cmd)) problems.push('coverage.command must be a command or null');
	const lcov = dig(config, 'coverage.lcovPath');
	// a path or glob, or a list of them; a single string is what older settings hold, so it stays valid
	const pathLike = (v) => typeof v === 'string' && v !== '';
	if (lcov !== undefined && !(pathLike(lcov) || (Array.isArray(lcov) && lcov.length && lcov.every(pathLike))))
		problems.push('coverage.lcovPath must be a path or a list of paths (globs allowed)');
	for (const k of ['coverage.unitGlobs', 'coverage.functionalGlobs', 'coverage.testGlobs']) {
		const v = dig(config, k);
		if (v !== undefined && !(Array.isArray(v) && v.every((g) => typeof g === 'string' && g))) problems.push(`${k} must be a list of globs`);
	}
	const results = dig(config, 'coverage.results');
	if (results !== undefined && !COVERAGE_RESULTS.includes(results)) problems.push(`coverage.results must be one of ${COVERAGE_RESULTS.join(', ')}`);
	const junit = dig(config, 'coverage.junitPath');
	if (junit !== undefined && !(Array.isArray(junit) && junit.every(pathLike)))
		problems.push('coverage.junitPath must be a list of paths (globs allowed)');
	// junit with nowhere to read the results from would report "no results" on every run, so it is refused here instead
	else if (results === 'junit' && !junit?.length)
		problems.push('coverage.results junit needs coverage.junitPath: the JUnit XML files the tests write');
	const interval = dig(config, 'scheduler.intervalMinutes');
	if (interval !== undefined && !(Number.isInteger(interval) && interval >= 1 && interval <= 1440))
		problems.push('scheduler.intervalMinutes must be a whole number of minutes from 1 to 1440');
	// A session's context grows with every ticket it takes, so the few that are worth sharing one are the bound here.
	const perSession = dig(config, 'scheduler.ticketsPerSession');
	if (perSession !== undefined && !(Number.isInteger(perSession) && perSession >= 1 && perSession <= 10))
		problems.push('scheduler.ticketsPerSession must be a whole number of tickets from 1 to 10');
	const notify = dig(config, 'alerts.notify');
	if (notify !== undefined && typeof notify !== 'boolean') problems.push('alerts.notify must be true or false');
	const trackerHosts = dig(config, 'guard.trackerHosts');
	if (
		trackerHosts !== undefined &&
		!(Array.isArray(trackerHosts) && trackerHosts.every((h) => typeof h === 'string' && /^[A-Za-z0-9.-]+$/.test(h)))
	)
		problems.push('guard.trackerHosts must be a list of host names, such as jira.internal.example');
	const roles = dig(config, 'telemetry.allowedRoles');
	if (roles !== undefined && !(Array.isArray(roles) && roles.every((r) => ROLES.includes(r))))
		problems.push(`telemetry.allowedRoles must be a list of roles from ${ROLES.join(', ')} (empty allows every role)`);
	const patterns = dig(config, 'telemetry.scrubPatterns') ?? [];
	for (const pat of patterns) {
		try {
			new RegExp(pat);
		} catch {
			problems.push(`telemetry.scrubPatterns has an invalid pattern: ${pat}`);
		}
	}
	problems.push(...deviceTelemetryProblems(config));
	problems.push(...modelProblems(config, env, ls));
	problems.push(...usageProblems(config, env, ls));
	return problems;
}

// telemetry.device: the source post-merge validation of firmware reads, and the limits of its verdict.
function deviceTelemetryProblems(config) {
	const problems = [];
	const d = (k) => dig(config, `telemetry.device.${k}`);
	const source = d('source');
	if (source != null && !DEVICE_TELEMETRY_SOURCES.includes(source))
		problems.push(`telemetry.device.source must be one of ${DEVICE_TELEMETRY_SOURCES.join(', ')}, or null for none`);
	const project = d('project');
	if (project != null && !(typeof project === 'string' && /^[\w-]+\/[\w-]+$/.test(project)))
		problems.push('telemetry.device.project must be <organization>/<project>, the two slugs of the device project');
	if (source != null && project == null)
		problems.push('telemetry.device.source is set but telemetry.device.project is not: the device project to read');
	const cohort = d('cohort');
	if (cohort != null && !(typeof cohort === 'string' && /^[\w-]+$/.test(cohort)))
		problems.push('telemetry.device.cohort must be a cohort slug, or null for every device of the project');
	const threshold = d('crashRateThreshold');
	if (threshold !== undefined && !(typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0))
		problems.push('telemetry.device.crashRateThreshold must be a number, 0 or more (0.25 fails a rise of more than 25%)');
	const floor = d('crashRateFloor');
	if (floor !== undefined && !(typeof floor === 'number' && Number.isFinite(floor) && floor >= 0))
		problems.push('telemetry.device.crashRateFloor must be a number of crashes per 1000 device-hours, 0 or more');
	for (const k of ['minDevices', 'minHours'])
		if (d(k) !== undefined && !(Number.isInteger(d(k)) && d(k) >= 1)) problems.push(`telemetry.device.${k} must be a whole number, 1 or more`);
	const days = d('windowDays');
	if (days !== undefined && !(Number.isInteger(days) && days >= 1))
		problems.push('telemetry.device.windowDays must be a whole number of days, 1 or more');
	const max = d('maxEvents');
	if (max !== undefined && !(Number.isInteger(max) && max >= 100 && max <= 1000000))
		problems.push('telemetry.device.maxEvents must be a whole number from 100 to 1000000');
	return problems;
}

// A value from the environment: JSON is raw when it starts with {, and base64 otherwise. YAML is raw when it holds any
// character a base64 text cannot (a colon, a quote, a dash line, a comment), and base64 otherwise.
const looksRaw = { config: (s) => s.trimStart().startsWith('{'), qa: (s) => /[^A-Za-z0-9+/=\s]/.test(s) };
const decode = (kind, value) => (looksRaw[kind](value) ? value : Buffer.from(value.replace(/\s+/g, ''), 'base64').toString('utf8'));

const FROM_ENV = [
	{ kind: 'config', variable: 'DF_PROJECT_CONFIG', file: PROJECT_FILES.config },
	{ kind: 'qa', variable: 'DF_PROJECT_QA', file: PROJECT_FILES.qa },
];

// Writes .devfactory/config.json and .devfactory/qa.yaml from DF_PROJECT_CONFIG and DF_PROJECT_QA, for a checkout that does
// not have them (they are never committed). Returns { code, messages }: code 1 when a value is invalid, a variable is unset
// without ifSet, or a file exists without force or ifSet (with ifSet an existing file is kept and named in `notes`).
// Nothing is written when a value is invalid. `wrote` lists the files written.
export function writeFromEnv({ from = process.cwd(), env = process.env, ifSet = false, force = false } = {}) {
	const messages = [];
	const notes = [];
	const wrote = [];
	let code = 0;
	const todo = [];
	for (const item of FROM_ENV) {
		const raw = env[item.variable];
		if (raw === undefined || raw === '') {
			if (!ifSet) {
				messages.push(`${item.variable} is not set`);
				code = 1;
			}
			continue;
		}
		const text = decode(item.kind, raw);
		if (item.kind === 'config') {
			let parsed;
			try {
				parsed = JSON.parse(text);
			} catch (e) {
				return { code: 1, messages: [`${item.variable} is not valid JSON: ${e.message}`], notes, wrote };
			}
			if (!isObject(parsed)) return { code: 1, messages: [`${item.variable} must be a JSON object`], notes, wrote };
		}
		todo.push({ ...item, text });
	}
	if (todo.length === 0) return { code, messages, notes, wrote };
	const root = projectRoot(from);
	if (!root) return { code: 1, messages: [...messages, 'not inside a git repository: nowhere to write .devfactory/'], notes, wrote };
	ensureProjectDir(root);
	for (const item of todo) {
		const file = path.join(root, item.file);
		if (fs.existsSync(file) && !force) {
			// A session start runs this with ifSet on every start, so a configured checkout is not a failure there.
			if (ifSet) notes.push(`${file} exists, kept (use --force to replace it)`);
			else {
				messages.push(`${file} exists: kept (use --force to replace it)`);
				code = 1;
			}
			continue;
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, item.text);
		wrote.push(file);
	}
	return { code, messages, notes, wrote };
}

// The settings a firmware command of the CLI reads: the repository's, or with --project DIR the settings as that project of
// environment.firmware sees them (an unknown folder is refused)
function forProject(cfg) {
	const at = process.argv.indexOf('--project');
	if (at < 0) return cfg;
	const p = firmwareProject(cfg, process.argv[at + 1] ?? '');
	if (!p) {
		console.error(`config: not a firmware project of environment.firmware: ${process.argv[at + 1] ?? ''}`);
		process.exit(1);
	}
	return projectConfig(cfg, p);
}

if (isMain(import.meta.url)) {
	const [cmd, arg] = process.argv.slice(2);
	const flag = (name) => process.argv.slice(3).includes(name);
	const shown = (v) => (typeof v === 'object' ? JSON.stringify(v) : String(v));
	if (cmd === 'get') {
		const v = get(arg);
		if (v === undefined || v === null) {
			console.error(`config: no value for ${arg}`);
			process.exit(1);
		}
		console.log(shown(v));
	} else if (cmd === 'vars') {
		// many settings in one start, as shell assignments scripts/settings-once.sh evaluates: in single quotes nothing in a value is
		// special to the shell but the quote itself. A path becomes part of a variable name, so it is letters, digits and dots only.
		const paths = process.argv.slice(3);
		const odd = paths.filter((p) => !/^[A-Za-z0-9]+(\.[A-Za-z0-9]+)*$/.test(p));
		if (!paths.length || odd.length) {
			console.error(`config: vars takes dotted paths of letters and digits${odd.length ? `, not ${odd.join(', ')}` : ''}`);
			process.exit(3);
		}
		const config = load();
		for (const p of paths) console.log(`SETTING_${p.replaceAll('.', '_')}='${shown(get(p, { config }) ?? '').replaceAll("'", `'\\''`)}'`);
	} else if (cmd === 'agent') {
		if (!ROLES.includes(arg) && !SESSION_ROLES.includes(arg)) {
			console.error(`config: no such agent role: ${arg} (one of ${[...ROLES, ...SESSION_ROLES].join(', ')})`);
			process.exit(3);
		}
		try {
			console.log(JSON.stringify(agentSettings(arg)));
		} catch (e) {
			// an invalid value: nothing on stdout, so a command or a pass script has nothing to pass on
			console.error(`config: ${e.message}`);
			process.exit(1);
		}
	} else if (cmd === 'models') {
		const rows = modelRows();
		if (flag('--doctor')) {
			for (const r of rows) {
				if (r.problem) console.log(`FAIL ${r.operation}: ${r.problem}`);
				else console.log(`ok   ${r.operation}: model ${r.model} (${r.modelSource}), effort ${r.effort} (${r.effortSource})`);
				if (r.warning) console.log(`warn ${r.operation}: ${r.warning}`);
			}
		} else {
			const head = ['operation', 'role', 'model', 'source', 'effort', 'source', 'status'];
			const cells = rows.map((r) => [
				r.operation,
				r.role,
				String(r.model),
				r.modelSource,
				String(r.effort),
				r.effortSource,
				r.problem ? 'FAIL' : 'ok',
			]);
			const widths = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
			for (const line of [head, ...cells])
				console.log(
					line
						.map((c, i) => c.padEnd(widths[i]))
						.join('  ')
						.trimEnd(),
				);
			for (const r of rows) {
				if (r.problem) console.log(`FAIL ${r.operation}: ${r.problem}`);
				if (r.warning) console.log(`warn ${r.operation}: ${r.warning}`);
			}
			console.log(
				"interactive commands (/build, /quick, /improve, /validate, /plan run by a person) and Claude Code routines run on the person's or the routine's own session model; the agents they dispatch use the rows above",
			);
		}
		if (rows.some((r) => r.problem)) process.exit(1);
	} else if (cmd === 'firmware-toolchain') {
		// idf or pio: what a firmware environment builds with (qemu is idf; wokwi is environment.wokwi.toolchain); empty for any other type
		console.log(firmwareToolchain(forProject(load())) ?? '');
	} else if (cmd === 'firmware-image') {
		// the pinned toolchain image of an idf or pio environment, for e2e-env.sh and the doctor; the reason on stderr otherwise
		const fw = firmwareImage(forProject(load()));
		if (fw.problem) {
			console.error(`config: ${fw.problem}`);
			process.exit(1);
		}
		console.log(fw.image);
	} else if (cmd === 'firmware-projects') {
		// the firmware projects of a mixed repository, one JSON line each, as e2e-env.sh and the doctor read them: with --dirs a,b only
		// those (each must be declared), else all. A project whose image cannot be made carries its problem instead of an image.
		const cfg = load();
		const all = firmwareProjects(cfg);
		const at = process.argv.indexOf('--dirs');
		const wanted =
			at > 0
				? String(process.argv[at + 1] ?? '')
						.split(',')
						.map(cleanDir)
						.filter(Boolean)
				: all.map((p) => p.dir);
		const unknown = wanted.filter((d) => !all.some((p) => p.dir === d));
		if (unknown.length) {
			console.error(`config: not a firmware project of environment.firmware: ${unknown.join(', ')}`);
			process.exit(1);
		}
		for (const p of all.filter((x) => wanted.includes(x.dir))) {
			const own = projectConfig(cfg, p);
			const fw = firmwareImage(own);
			const e = own.environment;
			console.log(
				JSON.stringify({
					dir: p.dir,
					service: p.service,
					type: p.type,
					toolchain: firmwareToolchain(own),
					...(fw.problem ? { problem: fw.problem } : { image: fw.image }),
					idfVersion: e.idf?.version ?? null,
					qemuTarget: p.type === 'qemu' ? e.qemu?.target ?? null : null,
					wokwiCli: p.type === 'wokwi' ? String(e.wokwi?.cliVersion ?? '').replace(/^v/, '') : null,
					hilChip: p.type === 'hil' ? e.hil?.chip ?? null : null,
					hilBoard: p.type === 'hil' ? e.hil?.board ?? null : null,
				}),
			);
		}
	} else if (cmd === 'validate') {
		for (const n of notices()) console.error(`note: ${n}`);
		const problems = validate();
		if (problems.length) {
			console.error(problems.join('\n'));
			process.exit(1);
		}
		console.log('config: ok');
	} else if (cmd === 'write-from-env') {
		const ifSet = flag('--if-set');
		let result;
		try {
			result = writeFromEnv({ ifSet, force: flag('--force') });
		} catch (e) {
			// an unwritable folder: said in a line, not as a stack trace
			result = { code: 1, messages: [e.message], notes: [], wrote: [] };
		}
		const { code, messages, notes, wrote } = result;
		if (ifSet) {
			// the session-start form: it never fails a session, and what a start hook prints on stdout is added to the model's context
			for (const f of wrote) console.error(`config: wrote ${f}`);
			for (const n of [...notes, ...messages]) console.error(`note: ${n}`);
			process.exit(0);
		}
		for (const f of wrote) console.log(`config: wrote ${f}`);
		for (const n of notes) console.error(`note: ${n}`);
		for (const m of messages) console.error(`config: ${m}`);
		process.exit(code);
	} else {
		console.error(
			'usage: config.mjs get <path> | vars <path>... | agent <role> | models [--doctor] | firmware-toolchain [--project DIR] | firmware-image [--project DIR] | firmware-projects [--dirs A,B] | validate | write-from-env [--if-set] [--force]',
		);
		process.exit(3);
	}
}
