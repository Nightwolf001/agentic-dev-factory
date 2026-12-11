// What the doctor*.test.mjs files share. They are one subject in several files because the tests of one file run one after another.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeStub } from './stub.mjs';

export const PLUGIN = path.resolve(import.meta.dirname, '..');
export const DOCTOR = path.join(PLUGIN, 'scripts/doctor.sh');

// A machine for doctor.sh to look at: a repository, a home, and stand-ins for `claude` and `gh` that answer from files.
export function machine({ installed = [], ghFailures = 0, usage = null, help = '' } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-doctor-')));
	const repo = path.join(root, 'repo');
	const home = path.join(root, 'home');
	const bin = path.join(root, 'bin');
	for (const d of [repo, home, bin, path.join(home, 'Library/LaunchAgents')]) fs.mkdirSync(d, { recursive: true });
	for (const a of [
		['init', '-q'],
		['config', 'user.name', 'Dev Person'],
		['config', 'user.email', 'dev@example.test'],
	])
		execFileSync('git', ['-C', repo, ...a]);
	const stub = (name, body) => writeStub(path.join(bin, name), `#!/bin/bash\n${body}\n`);
	const plugins = path.join(root, 'plugins.txt');
	fs.writeFileSync(plugins, installed.join('\n') + '\n');
	// the usage probe speaks stream-json: it answers the get_usage request with the payload given, or not at all
	const usageFile = path.join(root, 'usage-payload.json');
	if (usage)
		fs.writeFileSync(
			usageFile,
			JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'u1', response: usage } }) + '\n',
		);
	const probe = usage ? `read -r _; cat "${usageFile}"` : 'exit 0';
	stub(
		'claude',
		`case "$*" in "--version") echo "2.1.0 (Claude Code)" ;; "--help") printf "%s\\n" ${JSON.stringify(help)} ;; "plugin list") cat "${plugins}" ;; *stream-json*) ${probe} ;; *) exit 0 ;; esac`,
	);
	const ghCalls = path.join(root, 'gh-calls');
	stub('gh', `n=$(cat "${ghCalls}" 2>/dev/null || echo 0); echo $((n+1)) > "${ghCalls}"; [ "$n" -ge ${ghFailures} ]`);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		HOME: home,
		DF_STATE_DIR: path.join(home, '.dev-factory'),
		DF_GH_RETRY_SECONDS: '0',
		DF_REPO: repo,
		TZ: 'UTC',
	};
	delete env.DF_TAKEOVER;
	const slug = execFileSync('bash', ['-c', `DIR="${PLUGIN}"; . "${PLUGIN}/scripts/runtime.sh"; df_slug "${repo}"`], { encoding: 'utf8' });
	const run = (...a) => spawnSync('bash', [DOCTOR, ...a], { encoding: 'utf8', env, cwd: repo });
	return { root, repo, home, slug, run, env, ghCalls: () => Number(fs.readFileSync(ghCalls, 'utf8')) };
}

// ---- the secrets the enabled servers need ----

export const SECRETS = ['GITHUB_PERSONAL_ACCESS_TOKEN', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'CONTEXT7_API_KEY'];

export function withServers(m, servers) {
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ mcp: { servers } }));
	for (const k of SECRETS) delete m.env[k];
}
