// PreToolUse hook entry. Active only inside a factory run: DF_ACTIVE=1 or .dev-factory/run.json
// in the session's cwd. Elsewhere it allows everything, so interactive sessions are unaffected.
//
// A dispatched factory agent (its event carries agent_type and agent_id) is judged by the run it bound itself to. Its bind command,
// `node "<this plugin>/scripts/run-context.mjs" bind --worktree DIR` exactly, is checked and recorded here, before anything else;
// until it has bound, every other command is refused with the command to run. Where this hook fails on a factory agent's event it
// refuses (exit 2) rather than crash into allowing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardLockFor, readRegistry } from './boards.mjs';
import { FIRMWARE_TYPES, firmwareProjects, get, load } from './config.mjs';
import { accountVars as qaAccountVars } from './qa-accounts.mjs';
import { signingKeyNames } from './firmware-guard.mjs';
import { evaluate } from './guard-lib.mjs';
import { takeoverOn } from './takeover.mjs';
import { FACTORY_AGENT, bindAgent, judgedRole, parseBindCommand, resolveRun, unboundReason } from './run-context.mjs';

// The run-context.mjs beside this hook. The bind command runs once this hook allows it, so the script it names must be this file:
// any other file of that name would run unchecked.
const OWN_RUN_CONTEXT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-context.mjs');
const realOrNull = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
};
const isOwnRunContext = (script) => {
	if (typeof script !== 'string' || !path.isAbsolute(script)) return false;
	const mine = realOrNull(OWN_RUN_CONTEXT);
	return mine !== null && realOrNull(script) === mine;
};

const refuse = (reason) => {
	process.stderr.write(reason + '\n');
	process.exit(2);
};

function judge(evt, factory) {
	const cwd = evt.cwd || process.cwd();
	const command = evt.tool_input?.command;
	if (factory && typeof command === 'string') {
		const bind = parseBindCommand(command);
		if (bind) {
			const { script } = bind;
			if (!isOwnRunContext(script))
				refuse(
					`dev-factory guard: the bind names ${JSON.stringify(script)}, which is not this plugin's own run-context.mjs (${OWN_RUN_CONTEXT}); bind with that file, by its absolute path.`,
				);
			const r = bindAgent({ agentId: evt.agent_id, agentType: evt.agent_type, worktree: bind.worktree });
			if (!r.ok) refuse(`dev-factory guard: the bind was refused: ${r.reason}`);
			process.exit(0);
		}
	}
	const resolved = resolveRun({ cwd, agentType: evt.agent_type, agentId: evt.agent_id });
	if (factory && resolved.unbound) refuse(unboundReason());
	const { run } = resolved;
	if (process.env.DF_ACTIVE !== '1' && !run) process.exit(0);
	if (typeof command !== 'string') process.exit(0);
	let environment = {};
	try {
		environment = get('environment') ?? {};
	} catch {
		/* no readable config: fall back to the strictest reading below */
	}
	// a compose stack, or a firmware toolchain container (idf, pio, qemu, wokwi) whose one service is fw: builds and tests run there
	const firmware = FIRMWARE_TYPES.includes(environment.type);
	const containerOnly = environment.type === 'compose' || firmware;
	// a mixed repository's firmware projects (environment.firmware): their builds and tests go to their own toolchain services, the
	// rest of the repository's tests run where its environment.type says
	const projects = firmware ? [] : firmwareProjects({ environment }).map(({ dir, service }) => ({ dir, service }));
	// the mobile app has no container: the device lane installs its dependencies on this machine (mobile.install), so its tests run here
	let hostDirs = [];
	try {
		const appDir = get('mobile.appDir');
		if (typeof appDir === 'string' && appDir && resolved.root) hostDirs = [path.resolve(resolved.root, appDir)];
	} catch {
		/* no readable config: no folder is exempt */
	}
	let noAttribution = true;
	try {
		noAttribution = get('git.agentAttribution') !== true;
	} catch {
		/* no readable config: keep the strict reading */
	}
	// hosts of the task tracker beyond the built-in ones: the Jira site, and whatever the repository lists
	let trackerHosts = [];
	try {
		trackerHosts = [get('sources.jira.site'), ...(get('guard.trackerHosts') ?? [])].filter((h) => typeof h === 'string' && h);
	} catch {
		/* no readable config: the built-in hosts still apply */
	}
	// the variables of the QA accounts (qa.accounts and the older remote accounts): a run never names them in a command
	let accountVars = [];
	try {
		accountVars = qaAccountVars(load());
	} catch {
		/* no readable config: the DF_REMOTE_* rule still applies */
	}
	const role = factory && run ? judgedRole(run) : run?.role;
	// the board lock firmware-guard.mjs lets a flash through with: the flasher's alone, and only while the lock folder (in the machine
	// folder, which no run writes) says this worktree holds a board. env.json's boardLock is the run's own record, so it is not read.
	let boardLock = null;
	try {
		boardLock = boardLockFor({ role, worktree: resolved.root });
	} catch {
		/* an unreadable lock folder holds no board */
	}
	// the relay commands of the bench's boards: the guard refuses them to every factory role, as it refuses uhubctl
	let relayCommands = [];
	try {
		relayCommands = readRegistry()
			.boards.map((b) => b.relay)
			.filter((r) => typeof r === 'string' && r);
	} catch {
		/* no readable registry: no relay command to refuse */
	}
	// the signing key the project's sdkconfig names (CONFIG_SECURE_BOOT_SIGNING_KEY), which no run reads, and the label that approves a
	// secure-version bump, which no run adds
	let signingKeys = [];
	try {
		if (resolved.root) signingKeys = signingKeyNames(resolved.root);
	} catch {
		/* an unreadable tree: the key names the guard knows by pattern still hold */
	}
	let approvalLabels = ['secure-version-approved'];
	try {
		const l = get('release.secureVersionLabel');
		if (typeof l === 'string' && l) approvalLabels = [l, 'secure-version-approved'];
	} catch {
		/* no readable config: the default label is refused */
	}
	const verdict = evaluate(command, {
		approvalLabels,
		signingKeys,
		accountVars,
		cwd,
		trackerHosts,
		branch: run?.branch,
		key: run?.key,
		root: resolved.root,
		role,
		...(boardLock ? { boardLock } : {}),
		relayCommands,
		containerOnly,
		...(projects.length ? { firmwareProjects: projects } : {}),
		hostDirs,
		service: firmware ? 'fw' : environment.service,
		noAttribution,
		takeover: takeoverOn(),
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
		const factory = typeof evt?.agent_type === 'string' && FACTORY_AGENT.test(evt.agent_type);
		try {
			judge(evt, factory);
		} catch (e) {
			if (!factory) throw e;
			refuse(`dev-factory guard: the guard could not judge this command (${e?.message ?? e}), so it is refused.`);
		}
	});
