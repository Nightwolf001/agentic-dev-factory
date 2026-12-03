import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, validate } from '../scripts/config.mjs';
import { marketplaceRepo, mergeSettings, renderWorkflow } from '../scripts/cloud.mjs';

const ROOT = new URL('../', import.meta.url).pathname.replace(/\/$/, '');

test('the marketplace repository comes from the argument, else the plugin repository URL', () => {
	assert.equal(marketplaceRepo('acme/tools'), 'acme/tools');
	assert.equal(
		marketplaceRepo(undefined, { repository: 'https://github.com/Nightwolf001/agentic-dev-factory' }),
		'Nightwolf001/agentic-dev-factory',
	);
	assert.equal(marketplaceRepo(undefined, { repository: 'git@github.com:o/r.git' }), 'o/r');
	assert.throws(() => marketplaceRepo(undefined, {}), /--marketplace OWNER\/REPO/);
	assert.equal(marketplaceRepo(undefined, { repository: 'https://github.com/acme/tools.v2' }), 'acme/tools.v2', 'a dot in the name is part of it');
	assert.equal(marketplaceRepo(undefined, { repository: 'https://github.com/acme/tools.v2.git' }), 'acme/tools.v2');
	assert.equal(marketplaceRepo(undefined, { repository: 'https://github.com/acme/tools/' }), 'acme/tools');
});

test('project settings gain the marketplace and the enabled plugins without losing anything else', () => {
	const before = {
		permissions: { allow: ['Bash(ls)'] },
		enabledPlugins: { 'other@x': true },
		extraKnownMarketplaces: { x: { source: { source: 'github', repo: 'a/b' } } },
	};
	const after = mergeSettings(before, 'o/r');
	assert.deepEqual(after.permissions, before.permissions);
	assert.equal(after.enabledPlugins['other@x'], true);
	assert.equal(after.enabledPlugins['dev-factory@dev-factory'], true);
	assert.equal(after.enabledPlugins['superpowers@claude-plugins-official'], true);
	assert.deepEqual(after.extraKnownMarketplaces['dev-factory'], { source: { source: 'github', repo: 'o/r' } });
	assert.equal(after.extraKnownMarketplaces.x.source.repo, 'a/b');
	assert.ok(after.extraKnownMarketplaces['claude-plugins-official']);
	assert.deepEqual(mergeSettings(after, 'o/r'), after, 'idempotent');
});

test('cloud init writes the settings and the workflow, and the workflow carries the right plumbing', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cloud-'));
	const r = spawnSync('node', [path.join(ROOT, 'scripts/cloud.mjs'), 'init', '--marketplace', 'o/r', '--github-actions', '--routine'], {
		cwd: dir,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /\/schedule/);
	const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
	assert.equal(settings.enabledPlugins['dev-factory@dev-factory'], true);
	const wf = fs.readFileSync(path.join(dir, '.github/workflows/dev-factory-tick.yml'), 'utf8');
	assert.match(wf, /claude plugin marketplace add o\/r/);
	assert.doesNotMatch(wf, /__MARKETPLACE__/);
	for (const needle of [
		'DF_RUNTIME: cloud',
		'concurrency:',
		'cancel-in-progress: false',
		'DF_GH_TOKEN',
		'CLAUDE_CODE_OAUTH_TOKEN',
		'DF_GIT_NAME',
		'actions/cache',
		'timeout-minutes',
	])
		assert.ok(wf.includes(needle), needle);
	assert.doesNotMatch(wf, /Co-Authored-By|generated with/i, 'the person is the author');
});

// A routine or web session has no ~/.claude.json, so it reads the committed files: the servers the project wants go into .mcp.json
// (as variable references: a value committed there would leak) and are approved in .claude/settings.json.
function routineRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-routine-'));
	spawnSync('git', ['init', '-q'], { cwd: dir });
	fs.mkdirSync(path.join(dir, '.devfactory'));
	fs.writeFileSync(
		path.join(dir, '.devfactory/config.json'),
		JSON.stringify({ mcp: { servers: { context7: true, github: true, jira: true, notion: true } } }),
	);
	return dir;
}
const settings_ = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
const runCloud = (dir, args, extra = {}) =>
	spawnSync('node', [path.join(ROOT, 'scripts/cloud.mjs'), 'init', '--marketplace', 'o/r', ...args], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, DF_CONFIG: '', DF_PROJECT_CONFIG: '', DF_PROJECT_QA: '', ...extra },
	});

test('init --routine writes .mcp.json with variable references only and enabledMcpjsonServers', () => {
	const dir = routineRepo();
	const r = runCloud(dir, ['--routine'], { CONTEXT7_API_KEY: 'sk-live-should-never-appear', JIRA_API_TOKEN: 'tok-should-never-appear' });
	assert.equal(r.status, 0, r.stderr);
	const raw = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8');
	const mcp = JSON.parse(raw);
	for (const id of ['playwright', 'context7', 'github', 'notion']) assert.ok(mcp.mcpServers[id], id);
	// the jira server starts through the launcher on this machine, which a routine does not have: it is neither written nor approved
	assert.equal(mcp.mcpServers.jira, undefined, 'no jira entry in a routine');
	assert.ok(!settings_(dir).enabledMcpjsonServers.includes('jira'), 'and it is not pre-approved');
	assert.match(r.stderr, /^note: jira needs the dev-factory launcher, which a routine does not have/m);
	assert.match(r.stderr, /claude\.ai Atlassian connector/);
	assert.ok(!raw.includes('DF_LAUNCHER'), 'no launcher reference in a committed file');
	assert.equal(mcp.mcpServers.context7.env.CONTEXT7_API_KEY, '${CONTEXT7_API_KEY:-}');
	assert.equal(mcp.mcpServers.github.headers.Authorization, 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN:-}');
	assert.doesNotMatch(raw, /should-never-appear/, 'no value from the environment');
	assert.ok(!raw.includes(os.homedir()), 'no path of this machine in a committed file');
	assert.ok(!raw.includes(process.env.DF_STATE_DIR), 'no state folder path either');
	const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
	assert.deepEqual([...settings.enabledMcpjsonServers].sort(), Object.keys(mcp.mcpServers).sort());
	assert.equal(settings.enabledPlugins['dev-factory@dev-factory'], true);
	assert.match(r.stdout, /DF_PROJECT_CONFIG/);
	assert.match(r.stdout, /DF_PROJECT_QA/);
	assert.match(r.stdout, /wrote .*\.mcp\.json/);
});

test('init --routine keeps a server the person added by hand and everything else in both files', () => {
	const dir = routineRepo();
	fs.writeFileSync(
		path.join(dir, '.mcp.json'),
		JSON.stringify({ mcpServers: { mine: { command: 'my-server', args: ['--x'] }, context7: { command: 'old', args: [] } }, other: 1 }),
	);
	fs.mkdirSync(path.join(dir, '.claude'));
	fs.writeFileSync(
		path.join(dir, '.claude/settings.json'),
		JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, enabledMcpjsonServers: ['mine'] }),
	);
	const r = runCloud(dir, ['--routine']);
	assert.equal(r.status, 0, r.stderr);
	const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
	assert.deepEqual(mcp.mcpServers.mine, { command: 'my-server', args: ['--x'] }, 'the hand-made entry is untouched');
	assert.equal(mcp.other, 1);
	assert.equal(mcp.mcpServers.context7.command, 'npx', 'an entry the factory writes replaces only its own id');
	const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
	assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] });
	assert.ok(settings.enabledMcpjsonServers.includes('mine') && settings.enabledMcpjsonServers.includes('playwright'));
	assert.equal(new Set(settings.enabledMcpjsonServers).size, settings.enabledMcpjsonServers.length, 'no duplicates');
	const again = runCloud(dir, ['--routine']);
	assert.equal(again.status, 0, again.stderr);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')), mcp, 'idempotent');
});

test('init --routine changes nothing when .mcp.json cannot be read', () => {
	const dir = routineRepo();
	fs.writeFileSync(path.join(dir, '.mcp.json'), '{ // not json');
	const r = runCloud(dir, ['--routine']);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /\.mcp\.json exists but cannot be read/);
	assert.equal(fs.existsSync(path.join(dir, '.claude/settings.json')), false, 'nothing was written');
});

test('without --routine no .mcp.json is written, and the Actions guidance names the repository variables', () => {
	const dir = routineRepo();
	const r = runCloud(dir, ['--github-actions']);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.existsSync(path.join(dir, '.mcp.json')), false);
	assert.match(r.stdout, /DF_PROJECT_CONFIG/);
	assert.match(r.stdout, /DF_PROJECT_QA/);
	const wf = fs.readFileSync(path.join(dir, '.github/workflows/dev-factory-tick.yml'), 'utf8');
	assert.match(wf, /config write-from-env --if-set/);
	assert.match(wf, /DF_PROJECT_CONFIG: \$\{\{ vars\.DF_PROJECT_CONFIG \}\}/);
	assert.match(wf, /DF_PROJECT_QA: \$\{\{ vars\.DF_PROJECT_QA \}\}/);
	assert.doesNotMatch(wf, /\.mcp\.json/, 'the pass generates its own MCP config');
});

test('runtime settings validate: mode, scheduler, sandbox switch and worktree folder', () => {
	const c = load();
	assert.deepEqual(validate(c), []);
	assert.deepEqual([c.runtime.mode, c.runtime.scheduler, c.sandbox.enabled, c.git.worktreeRoot], ['auto', 'auto', null, '../.worktrees/{repo}']);
	for (const [patch, expect] of [
		[(x) => (x.runtime.mode = 'moon'), /runtime\.mode must be auto, local or cloud/],
		[(x) => (x.runtime.scheduler = 'cron'), /runtime\.scheduler must be one of/],
		[(x) => (x.sandbox.enabled = 'yes'), /sandbox\.enabled must be true, false or null/],
		[(x) => (x.git.worktreeRoot = ''), /git\.worktreeRoot must be a folder path/],
	]) {
		const x = structuredClone(c);
		patch(x);
		assert.ok(
			validate(x).some((p) => expect.test(p)),
			String(expect),
		);
	}
});

// ---- runtime.sh ----

const sh = (script, env = {}) => {
	const r = spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; ${script}`], {
		encoding: 'utf8',
		env: { PATH: process.env.PATH, HOME: '/home/u', ...env },
	});
	return { ...r, stdout: r.stdout.trim() };
};

test('the runtime is detected from the environment and can be forced', () => {
	assert.equal(sh('df_runtime').stdout, 'local');
	assert.equal(sh('df_runtime', { CLAUDE_CODE_REMOTE: 'true' }).stdout, 'cloud');
	assert.equal(sh('df_runtime', { GITHUB_ACTIONS: 'true' }).stdout, 'cloud');
	assert.equal(sh('df_runtime', { GITHUB_ACTIONS: 'true', DF_RUNTIME: 'local' }).stdout, 'local');
});

test('state, log and repository locations follow the runtime and the overrides', () => {
	// run from inside a repository (this one): its own folder under the machine folder
	assert.match(sh('df_state_dir').stdout, /^\/home\/u\/\.dev-factory\/[A-Za-z0-9-]+-\d+$/);
	assert.equal(sh('df_state_dir', { DF_STATE_DIR: '/s' }).stdout, '/s');
	assert.equal(sh('df_log_file tick', { DF_LOG: '/l.log' }).stdout, '/l.log');
	assert.equal(sh('df_log_file tick', { DF_RUNTIME: 'cloud', DF_STATE_DIR: '/s' }).stdout, '/s/logs/tick.log', 'no macOS log folder in the cloud');
	assert.equal(sh('df_repo', { DF_REPO: '/r' }).stdout, '/r');
});

test('secrets are read from the machine state folder', () => {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-env-'));
	fs.writeFileSync(path.join(state, '.env.local'), 'NOTION_TOKEN=abc\n');
	assert.equal(sh('df_load_env; printf %s "$NOTION_TOKEN"', { DF_STATE_DIR: state }).stdout, 'abc');
});

test('tick.sh and improve.sh refuse to run outside a repository, and use no path above the plugin', () => {
	const out = spawnSync('bash', [path.join(ROOT, 'scripts/tick.sh')], {
		cwd: os.tmpdir(),
		encoding: 'utf8',
		env: { PATH: process.env.PATH, HOME: os.tmpdir(), DF_STATE_DIR: path.join(os.tmpdir(), 'df-none') },
	});
	assert.notEqual(out.status, 0);
	for (const f of ['tick.sh', 'improve.sh'])
		assert.doesNotMatch(
			fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'),
			/\$DIR\/\.\./.source === '' ? /^$/ : /REPO="\$\(cd "\$DIR\/\.\."/,
			f,
		);
});

test('the sandbox can be switched off for a cloud environment that supplies its own', async () => {
	const { build } = await import('../scripts/factory-settings.mjs');
	const { merge } = await import('../scripts/config.mjs');
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-sb-')), '.mcp.json');
	assert.equal(build({ cfg: load(), mcpFile: file, want: [] }).sandbox.enabled, true);
	assert.equal(build({ cfg: merge(load(), { sandbox: { enabled: false } }), mcpFile: file, want: [] }).sandbox.enabled, false);
});

test('the worktree folder is configurable and resolves beside the repository, in a folder of its own, by default', () => {
	const r = spawnSync('node', [path.join(ROOT, 'scripts/worktree.mjs'), 'root', '--repo', ROOT], { encoding: 'utf8', cwd: ROOT });
	assert.equal(r.stdout.trim(), path.resolve(ROOT, '../.worktrees', path.basename(ROOT)));
});

test('cloud init refuses a settings file it cannot read instead of overwriting it', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cloud-bad-'));
	fs.mkdirSync(path.join(dir, '.claude'));
	const file = path.join(dir, '.claude/settings.json');
	fs.writeFileSync(file, '{\n  // a comment makes this invalid JSON\n  "permissions": {}\n}\n');
	const r = spawnSync(process.execPath, [new URL('../scripts/cloud.mjs', import.meta.url).pathname, 'init', '--marketplace', 'o/r'], {
		cwd: dir,
		encoding: 'utf8',
	});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /cannot be read as JSON/);
	assert.match(fs.readFileSync(file, 'utf8'), /a comment makes this invalid JSON/, 'the file is as it was');
});

test('every repository uses a state folder of its own, unless DF_STATE_DIR says otherwise', () => {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-own-')));
	const repo = path.join(home, 'repo');
	fs.mkdirSync(repo);
	const slug = sh(`df_slug "${repo}"`).stdout;
	const env = { HOME: home, DF_REPO: repo };
	assert.equal(sh('df_state_dir', env).stdout, `${home}/.dev-factory/${slug}`, 'whether or not the folder exists yet');
	assert.equal(sh('df_machine_dir', env).stdout, `${home}/.dev-factory`, 'the machine folder does not move');
	assert.equal(
		sh('df_machine_dir', { ...env, DF_STATE_DIR: `${home}/.dev-factory/${slug}` }).stdout,
		`${home}/.dev-factory`,
		'nor when a pass exports its folder',
	);
	assert.equal(sh('df_state_dir', { ...env, DF_STATE_DIR: '/s' }).stdout, '/s', 'an explicit folder wins');
	const other = sh('df_state_dir', { HOME: home, DF_REPO: path.join(home, 'other') }).stdout;
	assert.notEqual(other, `${home}/.dev-factory/${slug}`, 'another repository has another folder');
	assert.equal(path.dirname(other), `${home}/.dev-factory`);
});

// ---- scheduler.wake: GitHub events start the workflow too ----
const tickTemplate = () => fs.readFileSync(path.join(ROOT, 'templates/dev-factory-tick.yml'), 'utf8');
const onTrigger = (wf) => wf.slice(wf.indexOf('\non:\n'), wf.indexOf('\nconcurrency:'));

test('cloud init with scheduler.wake renders the event triggers on the default branch and keeps the dev-factory concurrency group', () => {
	const wf = renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true });
	for (const e of ['issue_comment', 'check_suite', 'issues']) assert.match(wf, new RegExp(`^  ${e}:\\n    types: \\[`, 'm'), e);
	assert.match(wf, /check_suite:\n {4}types: \[completed\]/);
	assert.match(wf, /concurrency:\n {2}group: dev-factory\n {2}cancel-in-progress: false/);
	assert.match(wf, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
	assert.doesNotMatch(wf, /__WAKE_/);
	// the written file follows the setting
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cloud-'));
	const r = spawnSync('node', [path.join(ROOT, 'scripts/cloud.mjs'), 'init', '--marketplace', 'o/r', '--github-actions'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, DF_SCHEDULER_WAKE: 'true' },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(fs.readFileSync(path.join(dir, '.github/workflows/dev-factory-tick.yml'), 'utf8'), /issue_comment:/);
	assert.match(r.stdout, /scheduler\.wake is on/);
});

test('no pull_request or pull_request_review trigger: those run on the PR merge ref, where the cached state would go backwards', () => {
	const on = onTrigger(renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true, workflows: ['CI'] }));
	assert.doesNotMatch(on, /^ {2}pull_request(_review)?:/m);
	assert.doesNotMatch(on, /pull_request_target/);
});

test('with wake on, the commit identity falls back to the repository owner, never the actor who triggered the event', () => {
	const wf = renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true });
	const step = wf.slice(wf.indexOf('- name: Commit identity'), wf.indexOf('- name: Install Claude Code'));
	assert.doesNotMatch(step, /github\.actor/);
	assert.match(step, /vars\.DF_GIT_NAME \|\| github\.repository_owner \}\}/);
	assert.match(step, /format\('\{0\}\+\{1\}@users\.noreply\.github\.com', github\.repository_owner_id, github\.repository_owner\)/);
});

test('workflow_run wakes on another workflow’s failure only for the workflows named, never the tick’s own', () => {
	const none = renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true });
	assert.doesNotMatch(onTrigger(none), /workflow_run/, 'no workflow named: no trigger');
	const wf = renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true, workflows: ['CI', 'E2E "nightly"'] });
	assert.match(onTrigger(wf), /^ {2}workflow_run:\n {4}workflows: \["CI", "E2E \\"nightly\\""\]\n {4}types: \[completed\]$/m);
	const cond = /^ {4}if: >-\n([\s\S]*?\}\})/m.exec(wf)[1];
	assert.match(cond, /github\.event\.workflow_run\.name != 'dev-factory tick'/);
	for (const c of ['success', 'neutral', 'skipped']) assert.match(cond, new RegExp(`github\\.event\\.workflow_run\\.conclusion != '${c}'`));
	assert.throws(() => renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true, workflows: ['dev-factory tick'] }), /own workflow/);
});

test('actions: read is granted only with wake or review.fixFailedChecks (the failing logs are read with gh run view)', () => {
	assert.match(renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true }), /^permissions:\n(?: {2}\S.*\n)* {2}actions: read$/m);
	assert.match(renderWorkflow(tickTemplate(), 'o/r', 5, { readActions: true }), /^ {2}actions: read$/m);
	assert.doesNotMatch(renderWorkflow(tickTemplate(), 'o/r', 5), /actions: read/);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cloud-'));
	const r = spawnSync('node', [path.join(ROOT, 'scripts/cloud.mjs'), 'init', '--marketplace', 'o/r', '--github-actions'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, DF_FIX_FAILED_CHECKS: 'true' },
	});
	assert.equal(r.status, 0, r.stderr);
	const written = fs.readFileSync(path.join(dir, '.github/workflows/dev-factory-tick.yml'), 'utf8');
	assert.match(written, /actions: read/);
	assert.doesNotMatch(written, /issue_comment/, 'fixFailedChecks alone adds no trigger');
});

test('without scheduler.wake the workflow is the interval alone: the placeholder lines are removed and nothing else changes', () => {
	const t = tickTemplate();
	const off = renderWorkflow(t, 'o/r', 5);
	assert.equal(off, renderWorkflow(t, 'o/r', 5, { wake: false }));
	const today = t
		.split('\n')
		.filter((l) => !/^\s*#\s*__WAKE_[A-Z]+__\s*$/.test(l))
		.join('\n')
		.replaceAll('__MARKETPLACE__', 'o/r')
		.replaceAll('__CRON__', '*/5 * * * *');
	assert.equal(off, today);
	assert.equal(off.split('\n').length, t.split('\n').length - 4, 'exactly the four placeholder lines go');
	for (const word of ['pull_request', 'issue_comment', 'check_suite', 'workflow_run', '    if:', 'default_branch', 'actions: read', '__WAKE_'])
		assert.ok(!off.includes(word), word);
	assert.match(off, /vars\.DF_GIT_NAME \|\| github\.actor \}\}/, 'off, the identity step is as before');
	assert.doesNotMatch(off, /^ {2}issues:$/m, 'no issues trigger (the permissions keep issues: write)');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cloud-'));
	const r = spawnSync('node', [path.join(ROOT, 'scripts/cloud.mjs'), 'init', '--marketplace', 'o/r', '--github-actions'], {
		cwd: dir,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.readFileSync(path.join(dir, '.github/workflows/dev-factory-tick.yml'), 'utf8'), off);
});

test('the rendered job if skips a marker comment, a comment by someone without a role, and a passing check suite', () => {
	const wf = renderWorkflow(tickTemplate(), 'o/r', 5, { wake: true });
	const cond = /^ {4}if: >-\n([\s\S]*?\}\})/m.exec(wf)?.[1];
	assert.ok(cond, 'the tick job has an if');
	assert.match(cond, /!contains\(github\.event\.comment\.body, '\[dev-factory\]'\)/);
	assert.match(cond, /contains\(fromJSON\('\["OWNER","MEMBER","COLLABORATOR"\]'\), github\.event\.comment\.author_association\)/);
	for (const c of ['success', 'neutral', 'skipped']) assert.match(cond, new RegExp(`github\\.event\\.check_suite\\.conclusion != '${c}'`));
	assert.ok(wf.indexOf('    if: >-') > wf.indexOf('  tick:') && wf.indexOf('    if: >-') < wf.indexOf('    steps:'), 'on the tick job');
});
