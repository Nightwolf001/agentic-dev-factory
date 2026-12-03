// PreToolUse hook entry for the Sentry and Axiom MCP tools, for GitHub's inside a run, and for the Maestro run tools.
// A dispatched factory agent is judged by the run it bound itself to, and refused every call until it has bound (it binds with
// Bash; this hook has no bind command). Where this hook fails on a factory agent's event it refuses rather than crash into allowing.
import fs from 'node:fs';
import path from 'node:path';
import { load } from './config.mjs';
import { evaluateMcp, redactMaestroOutput } from './mcp-guard-lib.mjs';
import { accountVars as qaAccountVars, trustContext } from './qa-accounts.mjs';
import { parseEnvText } from './state-env.mjs';
import { FACTORY_AGENT, judgedRole, resolveRun, unboundReason } from './run-context.mjs';

const refuse = (reason) => {
	process.stderr.write(reason + '\n');
	process.exit(2);
};

function judge(evt, factory) {
	let config = {};
	try {
		config = load();
	} catch {
		/* a missing config falls back to the defaults in the library */
	}
	// a claude.ai connector is guarded only inside a factory run, never in the person's own sessions (resolveRun never throws)
	const resolved = resolveRun({ cwd: evt.cwd || process.cwd(), agentType: evt.agent_type, agentId: evt.agent_id });
	// after a tool ran there is nothing to refuse, only output to redact, which an unbound agent's needs as much as any
	if (factory && resolved.unbound && evt.hook_event_name !== 'PostToolUse') refuse(unboundReason('Bind first with the Bash tool'));
	const { run } = resolved;
	const inRun = process.env.DF_ACTIVE === '1' || !!run;
	const role = factory && run ? judgedRole(run) : run?.role;
	// the QA accounts' variables and their values, from this process's environment and from the state folder's .env.local (a scheduled
	// pass keeps them out of the session's environment): what a Maestro run tool may not carry. The values only ever reach the
	// comparison, never a message.
	let accountVars = [];
	try {
		accountVars = qaAccountVars(config);
	} catch {
		/* no account model readable: the scrub rules still apply */
	}
	let secretEnv = [];
	try {
		const envJson = JSON.parse(fs.readFileSync(path.join(resolved.root ?? evt.cwd ?? process.cwd(), '.dev-factory', 'env.json'), 'utf8'));
		if (Array.isArray(envJson.secretEnv)) secretEnv = envJson.secretEnv.filter((n) => typeof n === 'string');
	} catch {
		/* no environment recorded */
	}
	let fromFile = {};
	try {
		const ctx = trustContext({ cwd: resolved.root ?? evt.cwd ?? process.cwd() });
		for (const f of [ctx.envFallback, ctx.envFile])
			if (fs.existsSync(f)) for (const [k, v] of parseEnvText(fs.readFileSync(f, 'utf8'))) fromFile[k] = v;
	} catch {
		/* no state file readable: the environment's values only */
	}
	const names = [...accountVars, ...secretEnv];
	const secrets = [...new Set([...names.map((n) => process.env[n]), ...names.map((n) => fromFile[n])])].filter(
		(v) => typeof v === 'string' && v.length >= 3,
	);
	// after a Maestro tool ran: what Claude sees of its output is redacted of the account values (PostToolUse, updatedMCPToolOutput)
	if (evt.hook_event_name === 'PostToolUse') {
		const out = /^mcp__(?:plugin_dev-factory_)?maestro__/i.test(evt.tool_name ?? '') ? redactMaestroOutput(evt.tool_response, secrets) : null;
		if (out) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: out } }) + '\n');
		process.exit(0);
	}
	const verdict = evaluateMcp({
		toolName: evt.tool_name,
		toolInput: evt.tool_input,
		config,
		inRun,
		role,
		secrets,
		accountVars,
		cwd: evt.cwd || process.cwd(),
	});
	if (verdict.deny) refuse(verdict.reason);
	process.exit(0);
}

let input = '';
process.stdin
	.on('data', (d) => (input += d))
	.on('end', () => {
		let evt = {};
		try {
			evt = JSON.parse(input);
		} catch {
			// nothing to judge, and no way to tell whose event it was
			process.exit(0);
		}
		// null, a list or a bare value is no event either
		if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) process.exit(0);
		const factory = typeof evt.agent_type === 'string' && FACTORY_AGENT.test(evt.agent_type);
		try {
			judge(evt, factory);
		} catch (e) {
			if (!factory) throw e;
			refuse(`dev-factory guard: the guard could not judge this call (${e?.message ?? e}), so it is refused.`);
		}
	});
