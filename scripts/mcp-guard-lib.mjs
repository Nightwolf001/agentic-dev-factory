import fs from 'node:fs';
import path from 'node:path';
import { redactText, scrubFindings } from './scrub-lib.mjs';

// Rules for the read-only Sentry and Axiom MCP tools, for the GitHub MCP server inside a run, and for what the Maestro run tools
// may carry. Enforced by hook, not by instruction.
// Pure function so it is unit-tested; mcp-guard.mjs feeds it the PreToolUse input.
//
// Three kinds of server carry these tools: the plugin's own (`plugin_dev-factory_sentry`), one from the repository's .mcp.json
// (`sentry`), and a claude.ai connector (`claude_ai_Sentry`). The first two are for the factory and are guarded wherever they
// are used. A connector belongs to the person and is also used in their own sessions, so it is guarded only inside a factory
// run (`inRun`).
const VERBS =
	'update|resolve|assign|merge|create|delete|mute|ingest|write|edit|set|add|remove|archive|ignore|unresolve|post|send|upload|import|trigger|manage|replace|push|fork|close|submit|cancel';
// snake_case, kebab-case and camelCase tool names alike.
const SNAKE = new RegExp(`(^|[_-])(${VERBS})([_-]|$)`, 'i');
const CAMEL = new RegExp(`(^(${VERBS})|[a-z](${VERBS.replace(/\b[a-z]/g, (c) => c.toUpperCase())}))([A-Z]|$)`);
const isWrite = (tool) => SNAKE.test(tool) || CAMEL.test(tool);
// The server is named plugin_dev-factory_<id> when the plugin starts it, <id> when the repository's .mcp.json does, and
// claude_ai_<Id> for a claude.ai connector.
const PREFIX = /^mcp__(plugin_dev-factory_|claude_ai_)?(sentry|axiom)__(.+)$/i;

// GitHub is the person's own server, so it is judged inside a factory run only. There it may read (get, list, search, and the
// `<thing>_read` tools) and only when the name holds no write verb, so `get_or_create_x` or `search_and_replace_x` is refused;
// every change goes through the guarded gh CLI, whose pushes and merges the shell guard already limits.
const GITHUB = /^mcp__(?:plugin_dev-factory_|claude_ai_)?github__(.+)$/i;
const GITHUB_READ = /^(get|list|search)_|_read$/i;

// Sentry's connector runs its other tools through one tool, `execute_sentry_tool`, which names the tool it runs. That name,
// not the wrapper's, decides whether the call writes. The input key and the key holding its arguments are not fixed, so the
// usual spellings are read, and a call that names no tool cannot be judged and is refused.
const WRAPPER = /^execute[_-]?(sentry|axiom)?[_-]?tool$/i;
const INNER_NAME = ['tool_name', 'toolName', 'tool', 'name', 'command', 'action'];
const INNER_ARGS = ['arguments', 'args', 'params', 'parameters', 'input', 'tool_input', 'toolInput'];
const innerCall = (input) => {
	const key = INNER_NAME.find((k) => typeof input?.[k] === 'string' && input[k]);
	if (!key) return null;
	const argKey = INNER_ARGS.find((k) => input[k] && typeof input[k] === 'object' && !Array.isArray(input[k]));
	return { name: input[key], args: { ...input, ...(argKey ? input[argKey] : {}) } };
};

const daysOf = (v) => {
	const m = /^(\d+)\s*([hdw])$/i.exec(String(v).trim());
	if (!m) return null;
	return Number(m[1]) * { h: 1 / 24, d: 1, w: 7 }[m[2].toLowerCase()];
};

export function datasetsIn(input) {
	const out = new Set();
	for (const k of ['dataset', 'datasetName', 'dataset_name']) if (typeof input?.[k] === 'string') out.add(input[k]);
	for (const k of ['datasets']) if (Array.isArray(input?.[k])) input[k].forEach((d) => out.add(String(d)));
	for (const k of ['apl', 'query', 'aplQuery']) {
		if (typeof input?.[k] !== 'string') continue;
		for (const m of input[k].matchAll(/\['([^']+)'\]|\["([^"]+)"\]/g)) out.add(m[1] ?? m[2]);
	}
	return [...out];
}

// Maestro, whoever started it. A flow signs in with `${MAESTRO_QA_PASSWORD}`: the value reaches the server's own environment from
// .env.local when the factory starts it (Maestro reads MAESTRO_-prefixed variables from its environment), never through the run
// tool's `env`, which the agent writes and the transcript keeps. So a run (or a cloud run) is refused when an `env` entry holds a
// known secret (a QA account's value, `secrets`), names an account's variable at all (`accountVars`), or is something the scrub
// rules find (a password under a password key, a token), and when an inline flow holds a known secret written out.
const MAESTRO_RUN = /^mcp__(?:plugin_dev-factory_)?maestro__(run|run_on_cloud)$/i;

// What a flow may do with an account's MAESTRO_ variable: type it into a field, `- inputText: ${MAESTRO_QA_PASSWORD}` and nothing more.
// Anywhere else (a script, a link, an assertion, part of a longer text, an expression) the value could be printed, sent or shown, so
// the flow is refused. A script a flow runs can read the variable without naming it in the flow, so every script is read too and
// refused when it names a MAESTRO_ variable or reaches the globals by another way. Bounded: at most 200 files of 256 KB.
const MAX_FLOW_FILES = 200;
const MAX_FLOW_BYTES = 256 * 1024;
const SNEAKY = /MAESTRO|globalThis|\bthis\s*\[|\beval\b|\bFunction\s*\(|\bimport\s*\(|\brequire\s*\(/;
const defaultRead = (file) => {
	if (fs.statSync(file).size > MAX_FLOW_BYTES) throw new Error('too big');
	return fs.readFileSync(file, 'utf8');
};
const defaultList = (dir) => {
	const out = [];
	const walk = (d, depth) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			if (out.length > MAX_FLOW_FILES) throw new Error('too many files');
			const f = path.join(d, e.name);
			if (e.isDirectory() && depth < 3) walk(f, depth + 1);
			else if (e.isFile() && /\.(ya?ml|js)$/i.test(e.name)) out.push(f);
		}
	};
	walk(dir, 0);
	return out;
};

// -> [{ text, base }] for every flow the call names: inline (scripts relative to `cwd`), its files, the files under its folder
function flowsOf(input, { cwd, readText, listDir }) {
	const out = [];
	for (const k of ['yaml', 'flow']) if (typeof input?.[k] === 'string') out.push({ text: input[k], base: cwd, name: 'the inline flow' });
	const files = [].concat(input?.files ?? [], input?.file ?? []).filter((f) => typeof f === 'string');
	for (const d of [].concat(input?.dir ?? []).filter((x) => typeof x === 'string')) files.push(...listDir(path.resolve(cwd, d)));
	if (files.length > MAX_FLOW_FILES) throw new Error(`more than ${MAX_FLOW_FILES} flow files`);
	for (const f of files) {
		const abs = path.resolve(cwd, f);
		out.push({ text: readText(abs), base: path.dirname(abs), name: path.basename(abs), script: /\.js$/i.test(abs) });
	}
	return out;
}

// -> the reason a flow misuses an account variable, or null. `names` are the accounts' MAESTRO_ variables.
function flowMisuse(flow, names, read) {
	const nameRe = new RegExp(`\\b(${names.join('|')})\\b`);
	if (flow.script) return SNEAKY.test(flow.text) || nameRe.test(flow.text) ? `${flow.name} is a script that can read a QA account variable` : null;
	for (const line of flow.text.split('\n')) {
		const typed = /^\s*-?\s*inputText:\s*(["']?)\$\{([A-Z0-9_]+)\}\1\s*$/.exec(line);
		if (!(typed && names.includes(typed[2])) && nameRe.test(line))
			return `${flow.name} uses a QA account variable outside "- inputText: \${NAME}"`;
		for (const m of line.matchAll(/\$\{([^}]*)\}/g))
			if (!(typed && names.includes(m[1])) && SNEAKY.test(m[1])) return `${flow.name} has an expression that can reach a QA account variable`;
		// a script the flow runs, by file: read it, relative to the flow
		const script = /^\s*-?\s*(?:runScript|file):\s*["']?([^"'\s]+\.js)["']?\s*$/.exec(line);
		if (script) {
			let text;
			try {
				text = read(path.resolve(flow.base ?? '.', script[1]));
			} catch {
				return `${flow.name} runs ${script[1]}, which cannot be read here, so it cannot be judged`;
			}
			const why = flowMisuse({ text, name: script[1], script: true }, names, read);
			if (why) return why;
		}
	}
	return null;
}

function maestroRun(tool, input, secrets, accountVars, { cwd = process.cwd(), readText = defaultRead, listDir = defaultList } = {}) {
	const deny = (why) => ({ deny: true, reason: `dev-factory guard: maestro ${tool}: ${why}` });
	const known = secrets.filter((s) => typeof s === 'string' && s.length >= 3);
	const env = input?.env;
	if (env != null && (typeof env !== 'object' || Array.isArray(env))) return deny('env must be an object of names to values');
	for (const [name, raw] of Object.entries(env ?? {})) {
		const value = String(raw ?? '');
		const account = accountVars.includes(name);
		if (account || known.some((s) => value.includes(s)) || scrubFindings(`${name}=${value}`).length)
			return deny(
				`env ${name} ${account ? 'is a QA account variable' : 'holds a secret'}; a flow reads the account as \${MAESTRO_...} from the server's own environment, never from the run tool's env`,
			);
	}
	for (const k of ['yaml', 'flow', 'flows'])
		if (typeof input?.[k] === 'string' && known.some((s) => input[k].includes(s)))
			return deny(`the inline flow holds a secret; reference the account's MAESTRO_ variable instead`);
	const names = accountVars.filter((v) => /^MAESTRO_[A-Z0-9_]+$/.test(v));
	if (!names.length) return { deny: false };
	let flows;
	try {
		flows = flowsOf(input, { cwd, readText, listDir });
	} catch (e) {
		return deny(`the flows it names cannot be read here (${e?.code ?? e?.message ?? 'error'}), so they cannot be judged`);
	}
	const nameRe = new RegExp(`\\b(${names.join('|')})\\b`);
	// a cloud run uploads the flow and runs it elsewhere: the server's environment is not shown to stay on this machine
	if (tool === 'run_on_cloud' && flows.some((f) => nameRe.test(f.text)))
		return deny('a cloud run cannot use a QA account variable: it would leave this machine; sign in on a local device');
	for (const f of flows) {
		const why = flowMisuse(f, names, readText);
		if (why) return deny(`${why}; a flow only types the account into a field, as - inputText: \${${names[0]}}`);
	}
	return { deny: false };
}

// The output of a Maestro tool with the known secrets replaced, each as written, URL-encoded and JSON-escaped (a field the flow typed
// the password into can show up in inspect_screen). -> the replacement for updatedMCPToolOutput, or null when nothing changed.
export function redactMaestroOutput(response, secrets) {
	const known = [
		...new Set(
			secrets.filter((s) => typeof s === 'string' && s.length >= 3).flatMap((s) => [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)]),
		),
	];
	if (!known.length || response == null) return null;
	let changed = false;
	const red = (t) => {
		const r = redactText(String(t), { secrets: known });
		if (r.text !== String(t)) changed = true;
		return r.text;
	};
	const blocks = (list) => list.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? { ...b, text: red(b.text) } : b));
	let out;
	if (typeof response === 'string') out = red(response);
	else if (Array.isArray(response)) out = blocks(response);
	else if (Array.isArray(response.content)) out = blocks(response.content);
	else out = [{ type: 'text', text: red(JSON.stringify(response)) }];
	return changed ? out : null;
}

// inRun: the event belongs to a factory run. role: that run's role, when known. secrets: the values of the QA account variables in
// this process's environment; accountVars: their names.
export function evaluateMcp({ toolName, toolInput = {}, config, inRun, role, secrets = [], accountVars = [], cwd, readText, listDir }) {
	const mr = MAESTRO_RUN.exec(toolName || '');
	if (mr)
		return maestroRun(mr[1], toolInput, secrets, accountVars, {
			...(cwd ? { cwd } : {}),
			...(readText ? { readText } : {}),
			...(listDir ? { listDir } : {}),
		});
	const gh = GITHUB.exec(toolName || '');
	if (gh) {
		if (inRun !== true || (GITHUB_READ.test(gh[1]) && !isWrite(gh[1]))) return { deny: false };
		return {
			deny: true,
			reason: `dev-factory guard: github ${gh[1]}: a run reaches GitHub through the guarded gh CLI; the GitHub MCP server is read-only here`,
		};
	}
	const m = PREFIX.exec(toolName || '');
	if (!m) return { deny: false };
	const connector = m[1] === 'claude_ai_';
	const server = m[2].toLowerCase();
	let tool = m[3];
	if (connector && inRun !== true) return { deny: false };
	const deny = (why) => ({ deny: true, reason: `dev-factory guard: ${server} ${tool}: ${why}` });
	// telemetry.allowedRoles narrows who may read: inside a run, only the roles listed. Empty or unset lists no restriction.
	const roles = config?.telemetry?.allowedRoles;
	if (inRun === true && Array.isArray(roles) && roles.length && !roles.includes(role))
		return deny(`${role ? `the ${role} role` : 'a role that is not known'} may not read telemetry (telemetry.allowedRoles: ${roles.join(', ')})`);
	if (WRAPPER.test(tool)) {
		const inner = innerCall(toolInput);
		if (!inner) return deny('this call does not say which tool it runs, so it cannot be judged');
		if (WRAPPER.test(inner.name)) return deny('a tool that runs a tool cannot be nested');
		tool = `${tool} → ${inner.name}`;
		if (isWrite(inner.name)) return deny('write operations are not allowed, telemetry is read-only');
		toolInput = inner.args;
	}
	if (isWrite(tool)) return deny('write operations are not allowed, telemetry is read-only');
	const maxRows = config?.telemetry?.maxRows ?? 200;
	const maxDays = config?.telemetry?.maxWindowDays ?? 14;
	for (const k of ['limit', 'maxRows', 'max_rows', 'per_page', 'perPage']) {
		if (toolInput[k] != null && Number(toolInput[k]) > maxRows) return deny(`${k} ${toolInput[k]} exceeds telemetry.maxRows ${maxRows}`);
	}
	for (const k of ['apl', 'query', 'aplQuery']) {
		const t = typeof toolInput[k] === 'string' ? /\|\s*(take|limit)\s+(\d+)/i.exec(toolInput[k]) : null;
		if (t && Number(t[2]) > maxRows) return deny(`${t[1]} ${t[2]} exceeds telemetry.maxRows ${maxRows}`);
	}
	for (const k of ['statsPeriod', 'window', 'period', 'timeRange']) {
		const d = toolInput[k] == null ? null : daysOf(toolInput[k]);
		if (d != null && d > maxDays) return deny(`${k} ${toolInput[k]} exceeds telemetry.maxWindowDays ${maxDays}`);
	}
	if (toolInput.startTime && toolInput.endTime) {
		const span = (Date.parse(toolInput.endTime) - Date.parse(toolInput.startTime)) / 86400000;
		if (Number.isFinite(span) && span > maxDays) return deny(`time range of ${Math.ceil(span)} days exceeds telemetry.maxWindowDays ${maxDays}`);
	}
	if (server === 'axiom') {
		const allowed = new Set(Object.values(config?.environments ?? {}).flatMap((e) => e?.axiomDatasets ?? []));
		for (const d of datasetsIn(toolInput)) {
			if (!allowed.has(d)) return deny(`dataset '${d}' is not listed in environments.*.axiomDatasets`);
		}
	}
	return { deny: false };
}
