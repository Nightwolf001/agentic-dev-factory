import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge } from '../scripts/config.mjs';
import { build, claudeSettingsFiles, strayPlugins } from '../scripts/factory-settings.mjs';
import { allowRules, catalog, connectReport, disable, enable, recommend, status, trackerIds } from '../scripts/mcp.mjs';
import { evaluateMcp } from '../scripts/mcp-guard-lib.mjs';
import { writeStub } from './stub.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-')), '.mcp.json');

test('the plugin itself registers no MCP server: every one is opt-in', () => {
	const shipped = JSON.parse(fs.readFileSync(new URL('../.mcp.json', import.meta.url), 'utf8'));
	assert.deepEqual(shipped.mcpServers, {});
});

test('every catalog entry says what it is for and what is lost without it', () => {
	for (const [id, s] of Object.entries(catalog())) {
		assert.ok(s.purpose && s.without && s.config && s.category, id);
		assert.ok(Array.isArray(s.domains), `${id}: domains`);
	}
});

test('enable merges into an existing .mcp.json without touching other servers, and is idempotent', () => {
	const file = tmp();
	fs.writeFileSync(file, JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
	assert.deepEqual(enable(['playwright', 'context7'], file), ['playwright', 'context7']);
	assert.deepEqual(enable(['playwright'], file), []);
	const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.deepEqual(Object.keys(doc.mcpServers), ['mine', 'playwright', 'context7']);
	assert.deepEqual(disable(['playwright', 'ghost'], file), ['playwright']);
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers), ['mine', 'context7']);
	assert.throws(() => enable(['nope'], file), /unknown MCP server/);
});

test('status lists the whole catalog with what is enabled; allow rules cover both spellings of a server name', () => {
	const file = tmp();
	enable(['sentry'], file);
	const sentry = status(file).find((s) => s.id === 'sentry');
	assert.equal(sentry.enabled, true);
	assert.equal(status(file).filter((s) => s.enabled).length, 1);
	assert.deepEqual(allowRules(file), ['mcp__sentry', 'mcp__plugin_dev-factory_sentry']);
});

test('the tracker server follows the chosen task source, and nothing else is recommended beyond the basics', () => {
	const none = { env: {}, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'df-rec-')) };
	const rec = (source) => recommend(merge(load(), { tasks: { source } }), catalog(), none);
	assert.ok(rec('jira').includes('atlassian') && !rec('jira').includes('notion'));
	// notion is driven by scripts/sources/notion.mjs, so its server is no longer part of the setup a task source needs
	assert.ok(!rec('notion').includes('notion') && !rec('notion').includes('atlassian'));
	for (const s of ['local', 'github']) assert.ok(!rec(s).includes('atlassian') && !rec(s).includes('notion'), s);
	assert.ok(!rec('local').includes('sentry'), 'telemetry is never recommended unasked');
});

test('for tasks.source = jira exactly one Jira server is recommended: the enabled one, else jira on credentials, else atlassian', () => {
	const cfg = merge(load(), { tasks: { source: 'jira' } });
	const empty = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-rec-'));
	const jiraOf = (ids) => ids.filter((id) => ['jira', 'atlassian'].includes(id));
	const creds = { JIRA_EMAIL: 'a@example.com', JIRA_API_TOKEN: 'tok' };
	// no credentials anywhere: the OAuth server
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { env: {}, dir: empty() })), ['atlassian']);
	assert.deepEqual(
		jiraOf(recommend(cfg, catalog(), { env: { JIRA_EMAIL: 'a@example.com' }, dir: empty() })),
		['atlassian'],
		'a token is needed too',
	);
	// credentials in the environment
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { env: { ...creds }, dir: empty() })), ['jira']);
	// credentials in the state folder's .env.local, which the call does not copy into the environment
	const dir = empty();
	fs.writeFileSync(path.join(dir, '.env.local'), 'JIRA_EMAIL=a@example.com\nJIRA_API_TOKEN=tok\n');
	const env = {};
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { env, dir })), ['jira']);
	assert.deepEqual(env, {}, 'the caller’s environment is left alone');
	// a repository that already has one keeps it, whatever the credentials say
	const file = tmp();
	enable(['atlassian'], file);
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { file, env: { ...creds }, dir })), ['atlassian']);
	const file2 = tmp();
	enable(['jira'], file2);
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { file: file2, env: {}, dir: empty() })), ['jira']);
	// the rest of the recommendation is unchanged, and other sources never recommend either
	assert.ok(recommend(cfg, catalog(), { env: {}, dir: empty() }).includes('playwright'));
	for (const source of ['local', 'github', 'notion']) assert.deepEqual(jiraOf(recommend(merge(load(), { tasks: { source } }))), [], source);
});

test('the scheduled settings open only the hosts of enabled servers and of the chosen tracker', () => {
	const file = tmp();
	const base = build({ cfg: load(), mcpFile: file, want: [] }).sandbox.network.allowedDomains;
	assert.equal(
		base.some((d) => /sentry|axiom|notion|atlassian|context7/.test(d)),
		false,
	);
	enable(['sentry', 'context7'], file);
	const on = build({ cfg: load(), mcpFile: file, want: [] });
	assert.ok(on.sandbox.network.allowedDomains.includes('mcp.sentry.dev'));
	assert.ok(on.sandbox.network.allowedDomains.includes('context7.com'));
	assert.ok(on.permissions.allow.includes('mcp__sentry'));
	const jira = build({
		cfg: merge(load(), { tasks: { source: 'jira' }, sources: { jira: { site: 'example.atlassian.net' } } }),
		mcpFile: file,
		want: [],
	});
	assert.ok(jira.sandbox.network.allowedDomains.includes('example.atlassian.net'));
	const extra = build({ cfg: merge(load(), { sandbox: { extraDomains: ['registry.example.com'] } }), mcpFile: file, want: [] });
	assert.ok(extra.sandbox.network.allowedDomains.includes('registry.example.com'));
	// a named preset adds its whole set of hosts: the firmware toolchains' registries reach the pass's sandbox
	const esp = build({ cfg: merge(load(), { sandbox: { presets: ['esp'] } }), mcpFile: file, want: [] });
	for (const d of ['dl.espressif.com', 'components.espressif.com', 'registry.platformio.org', 'api.registry.platformio.org', 'dl.platformio.org'])
		assert.ok(esp.sandbox.network.allowedDomains.includes(d), d);
	assert.ok(!extra.sandbox.network.allowedDomains.includes('dl.espressif.com'), 'no preset, no Espressif hosts');
	// wokwi-cli's simulation server and the GitHub release hosts its download comes from
	const wokwi = build({ cfg: merge(load(), { sandbox: { presets: ['wokwi'] } }), mcpFile: file, want: [] });
	for (const d of ['wokwi.com', 'github.com', 'objects.githubusercontent.com']) assert.ok(wokwi.sandbox.network.allowedDomains.includes(d), d);
});

test('the read-only telemetry guard covers a server started by the plugin and one from the repository .mcp.json', () => {
	for (const prefix of ['mcp__plugin_dev-factory_sentry__', 'mcp__sentry__']) {
		assert.equal(evaluateMcp({ toolName: `${prefix}update_issue`, toolInput: {}, config: load() }).deny, true, prefix);
		assert.equal(evaluateMcp({ toolName: `${prefix}search_issues`, toolInput: { limit: 10 }, config: load() }).deny, false, prefix);
	}
});

test('connect reports which enabled servers are connected, need a login, or have not started', () => {
	const file = tmp();
	enable(['playwright', 'sentry', 'notion', 'context7'], file);
	const listing = [
		'playwright: npx -y @playwright/mcp - ✓ Connected',
		'sentry: https://mcp.sentry.dev/mcp (HTTP) - ! Needs authentication',
		'plugin:dev-factory:notion: https://x (HTTP) - ✗ Failed to connect',
	].join('\n');
	const byId = Object.fromEntries(connectReport(file, listing).map((r) => [r.id, r]));
	assert.equal(byId.playwright.state, 'connected');
	assert.deepEqual([byId.sentry.state, byId.sentry.login], ['needs login', true]);
	assert.equal(byId.notion.state, 'failed');
	assert.deepEqual([byId.context7.state, byId.context7.login], ['not started', false]);
	assert.ok(
		connectReport(file, '').every((r) => r.state === 'not started'),
		'no answer from claude is not a claim of success',
	);
});

// ---- servers Claude already has ----

import { doctorLines, externalServers, findServer, parseListing, planEnable, secretLines, stateOf } from '../scripts/mcp.mjs';

const LISTING = [
	'Checking MCP server health…',
	'context7: npx -y @upstash/context7-mcp --api-key abc - ✔ Connected',
	'playwright: npx -y @playwright/mcp@latest - ✔ Connected',
	'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected',
	'plugin:productivity:notion: https://mcp.notion.com/mcp - ! Needs authentication',
	'plugin:dev-factory:sentry: https://mcp.sentry.dev/mcp - ! Needs authentication',
	'atlassian: https://mcp.atlassian.com/v1/mcp (HTTP) - ⏸ Pending approval (run `claude` to approve)',
].join('\n');

test('the listing is read by name, and a name may contain colons', () => {
	const e = parseListing(LISTING);
	assert.ok(e.some((x) => x.name === 'plugin:dev-factory:sentry'));
	assert.equal(e.find((x) => x.name === 'context7').rest.includes('--api-key'), true);
	assert.equal(stateOf('x - ✔ Connected'), 'connected');
	assert.equal(stateOf('x - ! Needs authentication'), 'needs login');
	assert.equal(stateOf('x - ⏸ Pending approval (run `claude`)'), 'pending approval');
	assert.equal(stateOf('npx -y failed-tests-mcp --connected - ✔ Connected'), 'connected', 'a word in the command is not the status');
	assert.equal(stateOf('node needs-auth-proxy.js - ✗ Failed to connect'), 'failed');
	assert.equal(stateOf('not started'), 'not started');
});

test("a server is found as itself, as the plugin's own, or as a claude.ai connector, never as another plugin's server of that name", () => {
	const e = parseListing(LISTING);
	assert.equal(findServer('context7', e).name, 'context7');
	assert.equal(findServer('sentry', e).name, 'plugin:dev-factory:sentry');
	assert.equal(findServer('notion', e).name, 'claude.ai Notion', "plugin:productivity:notion is somebody else's server");
	assert.equal(findServer('maestro', e), undefined);
});

test('enable and connect leave out what Claude already has, unless forced', () => {
	const file = tmp();
	const plan = planEnable(['context7', 'playwright', 'maestro', 'notion'], file, LISTING);
	assert.deepEqual(plan.write, ['maestro']);
	assert.deepEqual(plan.skipped.map((s) => s.id).sort(), ['context7', 'notion', 'playwright']);
	assert.deepEqual(planEnable(['context7'], file, LISTING, { force: true }), { write: ['context7'], skipped: [] });
	enable(['maestro'], file);
	assert.deepEqual(
		externalServers(file, LISTING)
			.map((s) => s.id)
			.sort(),
		['atlassian', 'context7', 'notion', 'playwright', 'sentry'],
	);
});

test('the doctor reports each server where it comes from, waiting approvals, logins, and a Playwright without --isolated', () => {
	const file = tmp();
	enable(['atlassian', 'sentry'], file);
	const lines = doctorLines(file, LISTING);
	const text = lines.map((l) => `${l.level}: ${l.text}`).join('\n');
	assert.match(text, /warn: MCP atlassian is waiting for your approval: run claude in this repository/);
	assert.match(text, /warn: MCP sentry needs a login/);
	assert.match(text, /ok: MCP context7 comes from "context7"/);
	assert.match(text, /ok: MCP notion comes from "claude\.ai Notion"/);
	assert.match(text, /warn: playwright \("playwright"\) runs without --isolated/);
	assert.match(text, /claude mcp add playwright -s user -- npx -y @playwright\/mcp@0\.0\.82 --isolated/);
	const isolated = doctorLines(file, LISTING.replace('@playwright/mcp@latest', '@playwright/mcp@0.0.82 --isolated'));
	assert.equal(
		isolated.some((l) => /--isolated/.test(l.text) && l.level === 'warn'),
		false,
	);
	assert.match(
		doctorLines(tmp(), '')
			.map((l) => l.text)
			.join(),
		/no MCP servers in use/,
	);
});

test('the scheduled pass may use servers Claude has from elsewhere, and their hosts are opened', () => {
	const file = tmp();
	assert.deepEqual(allowRules(file, ['context7']), ['mcp__context7', 'mcp__plugin_dev-factory_context7']);
	const s = build({ cfg: load(), mcpFile: file, want: [], external: ['sentry', 'context7'] });
	assert.ok(s.permissions.allow.includes('mcp__sentry') && s.permissions.allow.includes('mcp__context7'));
	assert.ok(s.sandbox.network.allowedDomains.includes('mcp.sentry.dev'));
	assert.equal(build({ cfg: load(), mcpFile: file, want: [] }).permissions.allow.includes('mcp__sentry'), false);
});

test('the CLI leaves what Claude already has alone and says so, and the doctor still reports it', () => {
	const { run, env, fake, repo } = sandbox();
	fs.writeFileSync(env.DF_MCP_LISTING, LISTING);
	const out = run('enable', 'context7', 'maestro');
	assert.equal(out.status, 0, out.stderr);
	assert.match(out.stdout, /skip\s+context7\s+already available as "context7"/);
	const added = fake
		.calls()
		.filter((c) => c.args[1] === 'add-json')
		.map((c) => c.args[4]);
	assert.deepEqual(added, ['maestro'], 'context7 and playwright are used as they are');
	assert.match(run('connect').stdout, /skip\s+playwright\s+already available as "playwright"/);
	assert.match(run('doctor').stdout, /playwright .* without --isolated/);
	assert.equal(fs.existsSync(path.join(repo, '.mcp.json')), false, 'nothing is written to .mcp.json');
});

test('takeover lets the sandbox run the commands that stop host processes, and only then', async () => {
	const { load, merge } = await import('../scripts/config.mjs');
	const { TAKEOVER_EXCLUDED } = await import('../scripts/factory-settings.mjs');
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-takeover-')), '.mcp.json');
	const off = build({ cfg: load(), mcpFile: file, want: [], env: {} }).sandbox.excludedCommands;
	const fromFile = build({ cfg: merge(load(), { cleanup: { takeover: true } }), mcpFile: file, want: [], env: {} }).sandbox.excludedCommands;
	const on = build({ cfg: load(), mcpFile: file, want: [], env: { DF_TAKEOVER: '1' } }).sandbox.excludedCommands;
	const { anchorScripts } = await import('../scripts/factory-settings.mjs');
	// a script entry is let out by the plugin's own path only (node *cleanup.mjs* would match any command naming the file)
	const forms = anchorScripts(TAKEOVER_EXCLUDED);
	assert.ok(!forms.includes('node *cleanup.mjs*'));
	for (const c of forms) assert.ok(!fromFile.includes(c), `${c}: a config value does not grant takeover`);
	for (const c of forms) {
		assert.ok(!off.includes(c), `${c} is not excluded by default`);
		assert.ok(on.includes(c), `${c} is excluded with takeover`);
	}
	assert.ok(on.includes('docker *'), 'the base list is kept');
});

test('the scheduled pass may write the state folder and runs e2e-env.sh outside the sandbox', async () => {
	const { load } = await import('../scripts/config.mjs');
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-state-')), '.mcp.json');
	const out = build({
		cfg: load(),
		mcpFile: file,
		want: [],
		env: {},
		state: '/Users/dev/.dev-factory',
		worktreeFolders: ['/Users/dev/.worktrees/app'],
	});
	assert.deepEqual(
		out.sandbox.filesystem.allowWrite,
		['~/Library/Caches/Yarn', '~/.cache/yarn', '~/.yarn/berry/cache', '/Users/dev/.dev-factory', '/Users/dev/.worktrees/app'],
		"yarn's caches (an install runs inside the sandbox), the state folder and the worktrees",
	);
	assert.ok(out.sandbox.filesystem.denyRead.includes('~/.ssh'), 'the base denials stay');
	const e2e = `bash ${path.resolve(import.meta.dirname, '../scripts')}/e2e-env.sh *`;
	const openPrs = `node "${path.resolve(import.meta.dirname, '../scripts')}/open-prs.mjs" *`;
	for (const c of [e2e, 'dev-factory env*', openPrs]) assert.ok(out.sandbox.excludedCommands.includes(c), c);
	// open-prs.mjs runs gh and reads the task source: inside the sandbox gh cannot read its token and the count would always be unknown
	assert.match(fs.readFileSync(new URL('../commands/tick.md', import.meta.url), 'utf8'), /scripts\/open-prs\.mjs/);
	const env = build({ cfg: load(), mcpFile: file, want: [], env: { DF_STATE_DIR: '/custom/state' }, worktreeFolders: [] });
	assert.ok(env.sandbox.filesystem.allowWrite.includes('/custom/state'), 'DF_STATE_DIR is where it is');
});

// ---- required servers ----

const REQ_CAT = {
	alpha: { title: 'Alpha', purpose: 'p', category: 'qa', recommended: false, required: true, config: { command: 'a' }, without: 'w', domains: [] },
	beta: { title: 'Beta', purpose: 'p', category: 'docs', recommended: false, config: { command: 'b' }, without: 'w', domains: [] },
};
const mcpFile = (servers) => {
	const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-req-')), '.mcp.json');
	fs.writeFileSync(f, JSON.stringify({ mcpServers: servers }));
	return f;
};

test('a server the catalog flags required is always recommended, and the doctor fails while it is missing or down', async () => {
	const { load, merge } = await import('../scripts/config.mjs');
	assert.deepEqual(recommend(merge(load(), {}), REQ_CAT), ['alpha'], 'required without being recommended');
	assert.ok(!recommend(merge(load(), {}), REQ_CAT).includes('beta'));
	const none = doctorLines(mcpFile({}), '', REQ_CAT);
	assert.deepEqual(
		none.find((l) => /alpha/.test(l.text)),
		{ level: 'fail', text: 'required MCP alpha is not enabled: dev-factory mcp enable alpha' },
	);
	const down = doctorLines(mcpFile({ alpha: {} }), 'alpha: a - ✗ Failed to connect', REQ_CAT);
	assert.equal(down.find((l) => /alpha/.test(l.text)).level, 'fail');
	assert.match(down.find((l) => /alpha/.test(l.text)).text, /required MCP alpha is .*must be connected/);
	const login = doctorLines(mcpFile({ alpha: {} }), 'alpha: a - ⚠ Needs authentication', REQ_CAT);
	assert.equal(login.find((l) => /alpha/.test(l.text)).level, 'fail');
	const up = doctorLines(mcpFile({ alpha: {} }), 'alpha: a - ✓ Connected', REQ_CAT);
	assert.deepEqual(
		up.filter((l) => /alpha/.test(l.text)),
		[{ level: 'ok', text: 'required MCP alpha connected' }],
		'reported once, not again as an ordinary server',
	);
	// from somewhere else (a user-scope server) it counts too
	const external = doctorLines(mcpFile({}), 'alpha: a - ✓ Connected', REQ_CAT);
	assert.equal(external.find((l) => /alpha/.test(l.text)).level, 'ok');
	assert.equal(external.filter((l) => /alpha/.test(l.text)).length, 1);
});

test('--lenient and --ci turn the failure into a warning, and an ordinary server never fails the doctor', () => {
	const lenient = doctorLines(mcpFile({}), '', REQ_CAT, { lenient: true });
	assert.equal(lenient.find((l) => /alpha/.test(l.text)).level, 'warn');
	const ordinary = doctorLines(mcpFile({ beta: {} }), '', REQ_CAT);
	assert.equal(ordinary.find((l) => /MCP beta/.test(l.text)).level, 'warn');
	assert.ok(ordinary.every((l) => l.level !== 'fail' || /required MCP alpha/.test(l.text)));
	const doctor = fs.readFileSync(new URL('../scripts/doctor.sh', import.meta.url), 'utf8');
	assert.match(doctor, /--lenient/);
	assert.match(doctor, /FAIL\*\) bad/);
	assert.match(doctor, /\[ "\$CI" = 1 \] && LENIENT=1/);
});

// Every UI change needs a browser walk, so playwright is the one server the catalog flags required. maestro is required only once
// mobile.appDir is set, which the catalog cannot say: requiredServers(config) in scripts/config.mjs adds it.
test('the shipped catalog flags exactly playwright required, and a required flag has to be a boolean', async () => {
	const { catalog } = await import('../scripts/mcp.mjs');
	for (const [id, s] of Object.entries(catalog())) assert.ok(s.required === undefined || typeof s.required === 'boolean', `${id}.required`);
	assert.deepEqual(
		Object.entries(catalog())
			.filter(([, s]) => s.required === true)
			.map(([id]) => id),
		['playwright'],
	);
});

test('every catalog server names a defaultScope of user or project', () => {
	const scopes = Object.fromEntries(Object.entries(catalog()).map(([id, s]) => [id, s.defaultScope]));
	for (const [id, scope] of Object.entries(scopes)) assert.ok(['user', 'project'].includes(scope), `${id}: ${scope}`);
	for (const id of ['playwright', 'maestro', 'jira', 'atlassian', 'notion', 'context7', 'github', 'sequential-thinking'])
		assert.equal(scopes[id], 'user', id);
	for (const id of ['21st', 'sentry', 'axiom']) assert.equal(scopes[id], 'project', id);
});

test('jira and github are in the catalog and their configs hold variable references, no values', () => {
	const cat = catalog();
	assert.ok(cat.jira && cat.github);
	assert.equal(cat.jira.recommended, false);
	assert.equal(cat.jira.tracker, 'jira', 'recommended only when tasks.source = jira, like atlassian');
	assert.deepEqual(cat.jira.config.args, ['jira-mcp']);
	assert.deepEqual(Object.keys(cat.jira.config.env), ['JIRA_EMAIL', 'JIRA_API_TOKEN']);
	assert.deepEqual(cat.jira.secrets, ['JIRA_EMAIL', 'JIRA_API_TOKEN']);
	assert.ok(cat.jira.requires.some((r) => /dev-factory install --apply/.test(r)));
	assert.equal(cat.github.config.url, 'https://api.githubcopilot.com/mcp/');
	assert.deepEqual(cat.github.secrets, ['GITHUB_PERSONAL_ACCESS_TOKEN']);
	assert.deepEqual(cat.github.domains, ['api.githubcopilot.com']);
	assert.deepEqual(cat.context7.secrets, ['CONTEXT7_API_KEY']);
	assert.equal(cat.context7.secretsOptional, true);
	for (const id of ['jira', 'github', 'context7']) {
		const text = JSON.stringify(cat[id].config);
		assert.doesNotMatch(text, id === 'context7' ? /ghp_|github_pat_/ : /ghp_|github_pat_|@/, id);
		for (const v of [...Object.values(cat[id].config.env ?? {}), ...Object.values(cat[id].config.headers ?? {})])
			if (typeof v === 'string') assert.match(v, /\$\{[A-Z0-9_]+:-/, `${id}: a reference, not a value`);
	}
	const creds = { env: { JIRA_EMAIL: 'a@example.com', JIRA_API_TOKEN: 'tok' }, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'df-rec-')) };
	const rec = (source) => recommend(merge(load(), { tasks: { source } }), catalog(), creds);
	assert.ok(rec('jira').includes('jira'));
	for (const s of ['local', 'github', 'notion']) assert.ok(!rec(s).includes('jira') && !rec(s).includes('github'), s);
});

// ---- servers at user or project scope, with ownership ----

import { execFileSync, spawnSync } from 'node:child_process';
import {
	applySync,
	canStandIn,
	claudeBin,
	desired,
	launcherPath,
	mainCheckout,
	managedFile,
	planLegacyMigration,
	planSync,
	readManaged,
	secretsReport,
	serverConfig,
	userEnabled,
	writeManaged,
	writePassConfig,
} from '../scripts/mcp.mjs';

const DEFAULTS = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const L = (user = {}, project = {}) => [
	{ name: 'defaults', file: 'config.json', data: DEFAULTS },
	{ name: 'user', file: 'u.json', data: user },
	{ name: 'project', file: 'p.json', data: project },
];
const servers = (map) => ({ mcp: { servers: map } });
const brief = (list) => list.map((w) => `${w.id}@${w.scope}`).sort();
const state = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-state-'));
const noManaged = () => ({ mcp: { user: [], local: {}, records: { user: {}, local: {} } }, plugins: { user: [], local: {} } });

// A stand-in for `claude`: logs its arguments (and where it ran), and exits 1 for a server named in DF_FAKE_FAIL.
function fakeClaude() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fake-claude-'));
	const bin = path.join(dir, 'claude');
	writeStub(
		bin,
		`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.DF_FAKE_LOG) fs.appendFileSync(process.env.DF_FAKE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if ((process.env.DF_FAKE_FAIL || '').split(',').includes(args[4])) { console.error('boom ' + args[4]); process.exit(1); }
// with DF_FAKE_STORE, keep the servers in $CLAUDE_CONFIG_DIR/.claude.json as Claude does (type and an empty env filled in)
if (process.env.DF_FAKE_STORE && args[0] === 'mcp' && (args[1] === 'add-json' || args[1] === 'remove')) {
	const file = require('node:path').join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
	let doc = {};
	try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
	const where = args[3] === 'user' ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[process.cwd()] ??= {}).mcpServers ??= {});
	if (args[1] === 'remove') delete where[args[4]];
	else { const c = JSON.parse(args[5]); where[args[4]] = c.url ? { type: 'http', ...c } : { type: 'stdio', env: {}, ...c }; }
	fs.writeFileSync(file, JSON.stringify(doc));
}
`,
	);
	const log = path.join(dir, 'log.jsonl');
	const calls = () =>
		fs.existsSync(log)
			? fs
					.readFileSync(log, 'utf8')
					.trim()
					.split('\n')
					.filter(Boolean)
					.map((l) => JSON.parse(l))
			: [];
	return { bin, log, calls, env: { DF_CLAUDE_BIN: bin, DF_FAKE_LOG: log } };
}

test('claudeBin is DF_CLAUDE_BIN, else claude', () => {
	assert.equal(claudeBin({ DF_CLAUDE_BIN: '/x/claude' }), '/x/claude');
	assert.equal(claudeBin({}), 'claude');
});

test('desired: user wins over project, project false drops a user-level server, required servers always present at defaultScope', () => {
	const w = desired(L(servers({ context7: true, sentry: true }), servers({ sentry: true, '21st': true, context7: false })));
	assert.deepEqual(brief(w), ['21st@project', 'playwright@user', 'sentry@user']);
	assert.equal(w.suppressed, undefined, 'no hidden property: a copy of the array behaves like the array');
	assert.equal(w.find((x) => x.id === 'playwright').required, true);
	assert.equal(w.find((x) => x.id === 'sentry').required, false);
	// a required server is at the layer that names it
	assert.equal(desired(L({}, servers({ playwright: true }))).find((x) => x.id === 'playwright').scope, 'project');
	assert.equal(desired(L()).find((x) => x.id === 'playwright').scope, 'user');
});

test('desired: maestro is present when mobile.appDir is set (requiredServers), otherwise only when a layer turns it on', () => {
	assert.ok(!desired(L()).some((x) => x.id === 'maestro'));
	// required only by this repository's settings: this project, unless a layer puts it elsewhere
	const mobile = desired(L({}, { mobile: { appDir: 'app' } })).find((x) => x.id === 'maestro');
	assert.deepEqual([mobile.scope, mobile.required], ['project', true]);
	const everywhere = desired(L(servers({ maestro: true }), { mobile: { appDir: 'app' } })).find((x) => x.id === 'maestro');
	assert.deepEqual([everywhere.scope, everywhere.required], ['user', true]);
	const asked = desired(L({}, servers({ maestro: true }))).find((x) => x.id === 'maestro');
	assert.deepEqual([asked.scope, asked.required], ['project', false]);
});

test('a server one repository requires is never added or removed at user scope by a sync in another repository', () => {
	const repoA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-a-')));
	const repoB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-b-')));
	const managed = noManaged();
	const userScope = (plan) => [...plan.add, ...plan.remove].filter((s) => s.id === 'maestro' && s.scope === 'user');
	// repository A has a mobile app
	const lsA = L({}, { mobile: { appDir: 'apps/mobile' } });
	const planA = planSync({ want: desired(lsA), managed, listing: '', repo: repoA, userIds: userEnabled(lsA) });
	assert.deepEqual(userScope(planA), []);
	assert.deepEqual(
		planA.add.filter((s) => s.id === 'maestro'),
		[{ id: 'maestro', scope: 'project' }],
	);
	// what applySync would record
	managed.mcp.local[repoA] = ['maestro'];
	managed.mcp.user = ['playwright'];
	// repository B has none, on the same machine
	const lsB = L();
	const planB = planSync({ want: desired(lsB), managed, listing: '', repo: repoB, userIds: userEnabled(lsB) });
	assert.deepEqual(userScope(planB), []);
	assert.deepEqual(planB.remove, [], 'nothing of repository A is removed from B');
	// and A again is settled
	const again = planSync({ want: desired(lsA), managed, listing: '', repo: repoA, userIds: userEnabled(lsA) });
	assert.deepEqual([again.add, again.remove], [[], []]);
});

test('planSync adds a wanted server at its scope and moves a scope as remove plus add', () => {
	const want = [
		{ id: 'sentry', scope: 'project', required: false },
		{ id: 'context7', scope: 'user', required: false },
	];
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-'));
	assert.deepEqual(planSync({ want, managed: noManaged(), listing: '', repo }), {
		add: [
			{ id: 'sentry', scope: 'project' },
			{ id: 'context7', scope: 'user' },
		],
		remove: [],
		skip: [],
	});
	const managed = noManaged();
	managed.mcp.user = ['sentry', 'context7'];
	const moved = planSync({ want, managed, listing: '', repo, userIds: ['context7'] });
	assert.deepEqual(moved.add, [{ id: 'sentry', scope: 'project' }]);
	assert.deepEqual(moved.remove, [{ id: 'sentry', scope: 'user' }]);
	assert.deepEqual(moved.skip, []);
});

test('planSync never removes a server the factory does not manage, and skips one Claude already has', () => {
	const listing = 'playwright: npx -y @playwright/mcp@latest - ✔ Connected';
	const plan = planSync({ want: [], managed: noManaged(), listing, repo: os.tmpdir(), userIds: [] });
	assert.deepEqual(plan.remove, []);
	const wanted = planSync({ want: [{ id: 'playwright', scope: 'user', required: true }], managed: noManaged(), listing, repo: os.tmpdir() });
	assert.deepEqual(wanted.add, []);
	assert.deepEqual(wanted.skip, [{ id: 'playwright', name: 'playwright', reason: 'already available as "playwright"' }]);
	// one it manages is not a skip, and once nothing wants it, it is removed
	const managed = noManaged();
	managed.mcp.user = ['playwright'];
	assert.deepEqual(planSync({ want: [{ id: 'playwright', scope: 'user', required: true }], managed, listing, repo: os.tmpdir() }).skip, []);
	assert.deepEqual(planSync({ want: [], managed, listing, repo: os.tmpdir(), userIds: [] }).remove, [{ id: 'playwright', scope: 'user' }]);
});

test('planSync never removes a user-scope server for one project: a project false, a copied or filtered want, or no userIds', () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-'));
	const managed = noManaged();
	managed.mcp.user = ['context7'];
	managed.mcp.local[fs.realpathSync(repo)] = ['sentry'];
	managed.mcp.local['/somewhere/else'] = ['axiom'];
	const ls = L(servers({ context7: true }), servers({ context7: false }));
	const want = desired(ls);
	assert.ok(!want.some((w) => w.id === 'context7'), 'the pass config drops it');
	const userIds = userEnabled(ls);
	assert.deepEqual(userIds, ['context7']);
	const removes = (w, extra = {}) => planSync({ want: w, managed, listing: '', repo, ...extra }).remove;
	assert.deepEqual(removes(want, { userIds }), [{ id: 'sentry', scope: 'project' }], 'context7 stays; axiom belongs to another repository');
	for (const copy of [[...want], want.filter(Boolean), structuredClone(want), want.slice(), Array.from(want)])
		assert.deepEqual(removes(copy, { userIds }), [{ id: 'sentry', scope: 'project' }], 'a copy of the array changes nothing');
	assert.deepEqual(
		removes(want).map((r) => r.scope),
		['project'],
		'without userIds no user-scope server is removed at all',
	);
	// turning it off in the user layer is what removes it
	const off = L({}, servers({ context7: false }));
	assert.deepEqual(removes(desired(off), { userIds: userEnabled(off) }), [
		{ id: 'context7', scope: 'user' },
		{ id: 'sentry', scope: 'project' },
	]);
});

test('applySync records only commands that succeeded, runs local-scope commands in the repository, and writes managed.json atomically', () => {
	const fake = fakeClaude();
	const stateDirectory = state();
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-')));
	const env = { ...fake.env, DF_STATE_DIR: stateDirectory, DF_FAKE_FAIL: 'sentry' };
	const plan = {
		add: [
			{ id: 'sentry', scope: 'user' },
			{ id: 'context7', scope: 'user' },
			{ id: '21st', scope: 'project' },
		],
		remove: [],
		skip: [],
	};
	const result = applySync(plan, { repo, env });
	assert.deepEqual(
		result.done.map((d) => `${d.action} ${d.id}@${d.scope}`),
		['add context7@user', 'add 21st@project'],
	);
	assert.equal(result.failed[0].id, 'sentry');
	assert.match(result.failed[0].error, /boom sentry/);
	const managed = readManaged({ DF_STATE_DIR: stateDirectory });
	assert.deepEqual(managed.mcp.user, ['context7']);
	assert.deepEqual(managed.mcp.local[repo], ['21st']);
	assert.deepEqual(
		fs.readdirSync(stateDirectory).filter((f) => f.endsWith('.tmp')),
		[],
		'no temporary file is left behind',
	);
	const calls = fake.calls();
	assert.deepEqual(calls.at(-1).args.slice(0, 5), ['mcp', 'add-json', '-s', 'local', '21st']);
	assert.equal(fs.realpathSync(calls.at(-1).cwd), repo);
	assert.deepEqual(JSON.parse(calls.at(-1).args[5]), catalog()['21st'].config);
	// a failed removal stays recorded; a successful one does not (Claude holds the entry as it was written)
	const holds = { CLAUDE_CONFIG_DIR: claudeConfig({ user: { context7: asClaudeHolds(catalog().context7.config) } }) };
	const removal = applySync(
		{ add: [], remove: [{ id: 'context7', scope: 'user' }], skip: [] },
		{ repo, env: { ...env, ...holds, DF_FAKE_FAIL: 'context7' } },
	);
	assert.equal(removal.failed.length, 1);
	assert.deepEqual(readManaged({ DF_STATE_DIR: stateDirectory }).mcp.user, ['context7']);
	applySync({ add: [], remove: [{ id: 'context7', scope: 'user' }], skip: [] }, { repo, env: { ...env, ...holds } });
	assert.deepEqual(readManaged({ DF_STATE_DIR: stateDirectory }).mcp.user, []);
	assert.equal(managedFile({ DF_STATE_DIR: stateDirectory }), path.join(stateDirectory, 'managed.json'));
});

// ---- managed.json keeps each added server's entry, as a record and a hash ----

// A Claude config folder of the test's own: user-scope servers in .mcpServers, local ones under .projects[<repo>].mcpServers.
function claudeConfig({ user = {}, local = {} } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-claude-config-'));
	const projects = Object.fromEntries(Object.entries(local).map(([repo, mcpServers]) => [repo, { mcpServers }]));
	fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: user, projects }));
	return dir;
}
// What Claude holds after `claude mcp add-json`: the entry with its type and an empty env filled in.
const asClaudeHolds = (config) => (config.url ? { type: 'http', ...config } : { type: 'stdio', env: {}, ...config });

test('applySync records each server it adds as id, scope, command, args, variable names and a hash, never a value', () => {
	const fake = fakeClaude();
	const env = { ...fake.env, DF_STATE_DIR: state(), CLAUDE_CONFIG_DIR: claudeConfig() };
	applySync({ add: [{ id: 'context7', scope: 'user' }], remove: [], skip: [] }, { repo: os.tmpdir(), env });
	const disk = JSON.parse(fs.readFileSync(managedFile(env), 'utf8'));
	const rec = disk.mcp.user[0];
	assert.deepEqual(Object.keys(rec).sort(), ['args', 'command', 'envNames', 'hash', 'id', 'scope']);
	assert.equal(rec.id, 'context7');
	assert.equal(rec.scope, 'user');
	assert.equal(rec.command, 'npx');
	assert.deepEqual(rec.args, catalog().context7.config.args);
	assert.deepEqual(rec.envNames, ['CONTEXT7_API_KEY']);
	assert.match(rec.hash, /^[0-9a-f]{64}$/);
	assert.doesNotMatch(JSON.stringify(disk), /\$\{/, 'no variable value or reference is copied into the record');
	assert.deepEqual(readManaged(env).mcp.user, ['context7'], 'readers still see the ids');
});

test('applySync removes an added server only while its entry is as the factory wrote it', () => {
	const fake = fakeClaude();
	const cfg = catalog().context7.config;
	const stateDirectory = state();
	const remove = { add: [], remove: [{ id: 'context7', scope: 'user' }], skip: [] };
	const add = { add: [{ id: 'context7', scope: 'user' }], remove: [], skip: [] };
	// unchanged (Claude's own type and empty env do not count as a change): removed
	let env = { ...fake.env, DF_STATE_DIR: stateDirectory, CLAUDE_CONFIG_DIR: claudeConfig({ user: { context7: asClaudeHolds(cfg) } }) };
	applySync(add, { repo: os.tmpdir(), env });
	let r = applySync(remove, { repo: os.tmpdir(), env });
	assert.deepEqual(r.done, [{ id: 'context7', scope: 'user', action: 'remove' }]);
	assert.deepEqual(fake.calls().at(-1).args, ['mcp', 'remove', '-s', 'user', 'context7']);
	// a person changed its arguments: not removed, what changed is named (never a value), and how to remove it by hand
	applySync(add, { repo: os.tmpdir(), env });
	env = {
		...env,
		CLAUDE_CONFIG_DIR: claudeConfig({ user: { context7: asClaudeHolds({ ...cfg, args: [...cfg.args, '--port', '9'], env: { X: 'secret' } }) } }),
	};
	const before = fake.calls().length;
	r = applySync(remove, { repo: os.tmpdir(), env });
	assert.equal(fake.calls().length, before, 'claude mcp remove was not run');
	assert.deepEqual(r.done, []);
	assert.equal(r.kept.length, 1);
	assert.deepEqual(r.kept[0].changed, ['args', 'env']);
	assert.equal(r.kept[0].how, 'claude mcp remove -s user context7');
	assert.doesNotMatch(JSON.stringify(r), /secret/);
	assert.deepEqual(readManaged(env).mcp.user, [], 'a server a person changed is theirs from now on');
	// Claude's config cannot be read: nothing is removed, the record stays for the next sync, and the reason is given
	applySync(add, { repo: os.tmpdir(), env });
	const unreadable = fs.mkdtempSync(path.join(os.tmpdir(), 'df-claude-config-'));
	fs.writeFileSync(path.join(unreadable, '.claude.json'), '{ not json');
	let calls = fake.calls().length;
	r = applySync(remove, { repo: os.tmpdir(), env: { ...env, CLAUDE_CONFIG_DIR: unreadable } });
	assert.equal(fake.calls().length, calls, 'claude mcp remove was not run');
	assert.deepEqual(r.done, []);
	assert.match(r.kept[0].why, /could not read Claude's config/);
	assert.deepEqual(readManaged(env).mcp.user, ['context7']);
	// Claude no longer holds it at that scope (gone, or kept under another path): the record is dropped, nothing is run
	env = { ...env, CLAUDE_CONFIG_DIR: claudeConfig() };
	calls = fake.calls().length;
	r = applySync(remove, { repo: os.tmpdir(), env });
	assert.equal(fake.calls().length, calls, 'claude mcp remove was not run');
	assert.deepEqual(r.forgotten, [{ id: 'context7', scope: 'user', why: 'Claude no longer holds it at this scope' }]);
	assert.deepEqual(readManaged(env).mcp.user, []);
	// a missing config file is Claude holding nothing
	applySync(add, { repo: os.tmpdir(), env });
	r = applySync(remove, { repo: os.tmpdir(), env: { ...env, CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-none-')) } });
	assert.equal(r.forgotten.length, 1);
});

test('an id list from an older managed.json is read as records with no hash, removed only while it matches the catalog', () => {
	const fake = fakeClaude();
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-')));
	const stateDirectory = state();
	fs.writeFileSync(
		path.join(stateDirectory, 'managed.json'),
		JSON.stringify({ mcp: { user: ['context7', 'playwright'], local: { [repo]: ['21st'] } }, plugins: { user: [], local: {} } }),
	);
	const cat = catalog();
	const env = {
		...fake.env,
		DF_STATE_DIR: stateDirectory,
		CLAUDE_CONFIG_DIR: claudeConfig({
			user: { context7: asClaudeHolds(cat.context7.config), playwright: asClaudeHolds({ ...cat.playwright.config, args: ['-y', 'my-own'] }) },
			local: { [repo]: { '21st': asClaudeHolds(cat['21st'].config) } },
		}),
	};
	const m = readManaged(env);
	assert.deepEqual(m.mcp.user, ['context7', 'playwright']);
	assert.deepEqual(m.mcp.local[repo], ['21st']);
	const r = applySync(
		{
			add: [],
			remove: [
				{ id: 'context7', scope: 'user' },
				{ id: 'playwright', scope: 'user' },
				{ id: '21st', scope: 'project' },
			],
			skip: [],
		},
		{ repo, env },
	);
	assert.deepEqual(
		r.done.map((d) => d.id),
		['context7', '21st'],
	);
	assert.deepEqual(
		r.kept.map((k) => [k.id, k.changed]),
		[['playwright', ['args']]],
	);
	assert.match(r.kept[0].why, /not the catalog's entry/);
	// the next write is in the new shape
	const disk = JSON.parse(fs.readFileSync(managedFile(env), 'utf8'));
	assert.deepEqual(disk.mcp, { user: [], local: { [repo]: [] } });
	applySync({ add: [{ id: 'context7', scope: 'user' }], remove: [], skip: [] }, { repo, env });
	assert.equal(typeof JSON.parse(fs.readFileSync(managedFile(env), 'utf8')).mcp.user[0], 'object');
});

test('applySync refuses the jira server until the launcher exists, and gives Claude the absolute launcher path', () => {
	const fake = fakeClaude();
	const env = { ...fake.env, DF_STATE_DIR: state() };
	const plan = { add: [{ id: 'jira', scope: 'user' }], remove: [], skip: [] };
	const refused = applySync(plan, { repo: os.tmpdir(), env });
	assert.deepEqual(refused.done, []);
	assert.equal(refused.failed[0].error, 'dev-factory install --apply first: the jira server runs through the launcher');
	assert.deepEqual(fake.calls(), [], 'claude was not run');
	fs.mkdirSync(path.dirname(launcherPath(env)), { recursive: true });
	fs.writeFileSync(launcherPath(env), '#!/bin/sh\n');
	const ok = applySync(plan, { repo: os.tmpdir(), env });
	assert.equal(ok.done.length, 1);
	const json = JSON.parse(fake.calls().at(-1).args[5]);
	assert.equal(json.command, path.join(env.DF_STATE_DIR, 'bin', 'dev-factory'));
	assert.deepEqual(json.args, ['jira-mcp']);
	assert.deepEqual(json.env, { JIRA_EMAIL: '${JIRA_EMAIL:-}', JIRA_API_TOKEN: '${JIRA_API_TOKEN:-}' });
});

test('serverConfig keeps variable references and only turns the launcher reference into an absolute path', () => {
	const env = { DF_STATE_DIR: '/state/dir' };
	assert.equal(serverConfig('jira', catalog(), env).command, '/state/dir/bin/dev-factory');
	assert.doesNotMatch(JSON.stringify(serverConfig('jira', catalog(), env)), /~|DF_LAUNCHER/);
	assert.deepEqual(serverConfig('context7', catalog(), env), catalog().context7.config);
	assert.equal(serverConfig('github', catalog(), env).headers.Authorization, 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN:-}');
	assert.throws(() => serverConfig('nope', catalog(), env), /unknown MCP server/);
	serverConfig('context7', catalog(), env).args.push('x');
	assert.equal(catalog().context7.config.args.includes('x'), false, 'the catalog is not changed');
});

test('the legacy .mcp.json writer starts a jira entry through the absolute launcher too', () => {
	const file = tmp();
	enable(['jira'], file, catalog(), { DF_STATE_DIR: '/state/dir' });
	assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.jira.command, '/state/dir/bin/dev-factory');
});

test('writePassConfig writes every wanted server with variable references intact, tab-indented, and copies nothing from a legacy file', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'sub', 'mcp.json');
	const legacyFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(legacyFile, JSON.stringify({ mcpServers: { context7: { command: 'old' } } }));
	const env = { DF_STATE_DIR: '/state/dir' };
	const want = [
		{ id: 'context7', scope: 'user', required: false },
		{ id: 'github', scope: 'user', required: false },
		{ id: 'jira', scope: 'user', required: false },
	];
	const out = writePassConfig({ want, cat: catalog(), env, file, legacyFile, listing: '', managed: noManaged() });
	assert.equal(out.file, file);
	assert.equal(out.strict, true, 'a legacy file holding only what the wanted set writes leaves the pass strict');
	assert.equal(out.reason, '');
	const text = fs.readFileSync(file, 'utf8');
	assert.match(text, /^\{\n\t"mcpServers": \{\n\t\t"context7"/);
	const doc = JSON.parse(text);
	assert.deepEqual(Object.keys(doc.mcpServers).sort(), ['context7', 'github', 'jira']);
	assert.deepEqual(doc.mcpServers.context7, catalog().context7.config, 'the wanted config wins a name clash');
	assert.equal(doc.mcpServers.github.headers.Authorization, 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN:-}');
	assert.equal(doc.mcpServers.jira.command, '/state/dir/bin/dev-factory');
});

test('writePassConfig is not strict when a wanted server is available only from outside the file, and says which', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const listing = ['claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected', 'context7: npx -y @upstash/context7-mcp - ✔ Connected'].join(
		'\n',
	);
	const want = [
		{ id: 'notion', scope: 'user', required: false },
		{ id: 'context7', scope: 'user', required: false },
		{ id: 'sentry', scope: 'project', required: false },
	];
	const managed = noManaged();
	managed.mcp.user = ['context7'];
	const out = writePassConfig({ want, cat: catalog(), env: {}, file, listing, managed });
	assert.equal(out.strict, false);
	assert.match(out.reason, /^notion is available only from outside the generated file/);
	assert.doesNotMatch(out.reason, /context7|sentry/);
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers), ['context7', 'sentry']);
	// a hand-made entry of that name in the legacy file is written to the file, so it is not outside it
	const legacyFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(legacyFile, JSON.stringify({ mcpServers: { notion: { command: 'mine' } } }));
	const again = writePassConfig({ want, cat: catalog(), env: {}, file, listing, legacyFile, managed });
	assert.equal(again.strict, true);
});

test('writePassConfig keeps the tracker server of tasks.source that Claude has outside the settings, and needs none for a scripted source', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const want = [{ id: 'playwright', scope: 'user', required: true }];
	const managed = noManaged();
	managed.mcp.user = ['playwright'];
	const pass = (source, listing) => writePassConfig({ want, cat: catalog(), env: {}, file, listing, managed, source });
	// notion is driven by scripts/sources/notion.mjs, so a connected Notion server is no longer dragged into the pass: the pass
	// stays strict and loads neither its tools nor a login prompt
	assert.equal(pass('notion', 'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected').strict, true);
	// a claude.ai connector, or the person's own user-scope entry, that no layer names
	const jira = pass('jira', 'atlassian: https://mcp.atlassian.com/v1/mcp (HTTP) - ✔ Connected');
	assert.equal(jira.strict, false);
	assert.match(jira.reason, /^atlassian is available only/);
	// the person's own command server of the catalog's name is written from the catalog, so the pass stays strict
	assert.equal(pass('jira', 'jira: /x/bin/dev-factory jira-mcp - ✔ Connected').strict, true);
	// not the source's tracker, or not there at all: strict as before
	assert.equal(pass('github', 'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected').strict, true);
	assert.equal(pass('notion', '').strict, true);
	assert.equal(pass(undefined, 'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected').strict, true);
	// one the factory added itself is written to the file only when a layer wants it: a tracker server the source no longer needs
	// is left out even when the factory added it
	const ours = noManaged();
	ours.mcp.user = ['playwright', 'notion'];
	const out = writePassConfig({
		want,
		cat: catalog(),
		env: {},
		file,
		listing: 'notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected',
		managed: ours,
		source: 'notion',
	});
	assert.equal(out.strict, true);
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers).sort(), ['playwright']);
});

test("writePassConfig writes the catalog entry in place of the person's own command servers, copying nothing of theirs, so the pass is strict", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const listing = [
		'playwright: npx -y @playwright/mcp@latest - ✔ Connected',
		'context7: npx -y @upstash/context7-mcp --api-key ctx7-literal-key - ✔ Connected',
		'chrome-devtools: npx chrome-devtools-mcp@latest - ✔ Connected',
	].join('\n');
	const want = [
		{ id: 'playwright', scope: 'user', required: true },
		{ id: 'context7', scope: 'user', required: false },
	];
	const out = writePassConfig({ want, cat: catalog(), env: {}, file, listing, managed: noManaged() });
	assert.equal(out.strict, true, out.reason);
	assert.equal(out.reason, '');
	const text = fs.readFileSync(file, 'utf8');
	const doc = JSON.parse(text);
	assert.deepEqual(Object.keys(doc.mcpServers), ['playwright', 'context7'], 'only the wanted servers, never another one the person has');
	assert.deepEqual(doc.mcpServers.playwright, catalog().playwright.config);
	assert.equal(doc.mcpServers.context7.env.CONTEXT7_API_KEY, '${CONTEXT7_API_KEY:-}', 'a reference, never a value');
	assert.doesNotMatch(text, /ctx7-literal-key|@latest/);
});

test("writePassConfig writes a remote server of the person's own only when its type, address and headers are the catalog's, so its login carries over", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-')));
	const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-claude-'));
	const env = { CLAUDE_CONFIG_DIR: claudeDir };
	const claudeJson = (doc) => fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify(doc));
	const listing = 'notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected';
	const want = [{ id: 'notion', scope: 'user', required: false }];
	const pass = () => writePassConfig({ want, cat: catalog(), env, file, listing, managed: noManaged(), repo });
	// the same entry at user scope (Claude fills in the type when it is left out)
	claudeJson({ mcpServers: { notion: { url: 'https://mcp.notion.com/mcp' } } });
	const same = pass();
	assert.equal(same.strict, true, same.reason);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.notion, catalog().notion.config);
	// at the repository's local scope
	claudeJson({ projects: { [repo]: { mcpServers: { notion: { type: 'http', url: 'https://mcp.notion.com/mcp' } } } } });
	assert.equal(pass().strict, true);
	// another address or a header of its own: kept as it is, and the pass is not strict
	claudeJson({ mcpServers: { notion: { type: 'sse', url: 'https://mcp.notion.com/sse' } } });
	const other = pass();
	assert.equal(other.strict, false);
	assert.match(other.reason, /^notion is available only from outside the generated file/);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers, {});
	claudeJson({ mcpServers: { notion: { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer x' } } } });
	assert.equal(pass().strict, false);
	// no entry Claude holds (or a file that cannot be read): kept as it is
	claudeJson({});
	assert.equal(pass().strict, false);
	fs.writeFileSync(path.join(claudeDir, '.claude.json'), '{ not json');
	assert.equal(pass().strict, false);
});

test("canStandIn: only an entry of the catalog name, never a claude.ai connector or another plugin's server", () => {
	const cmd = (name) => ({ name, rest: 'npx x - ✔ Connected' });
	assert.equal(canStandIn('playwright', cmd('playwright')), true);
	assert.equal(canStandIn('playwright', cmd('plugin:dev-factory:playwright')), false);
	assert.equal(
		canStandIn('notion', cmd('claude.ai Notion'), { env: { CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-c-')) } }),
		false,
	);
	assert.equal(canStandIn('playwright', undefined), false);
	assert.equal(canStandIn('not-in-catalog', cmd('not-in-catalog')), false);
});

test('the doctor warns when tasks.source needs a tracker server that is neither on nor available', () => {
	const file = tmp();
	const tracker = (source, listing = '', want = []) =>
		doctorLines(file, listing, catalog(), { want, source }).filter((l) => /tracker/.test(l.text));
	assert.match(tracker('jira')[0].text, /atlassian or jira\): .*enable jira$/);
	assert.deepEqual(tracker('jira', '', [{ id: 'jira', scope: 'user', required: false }]), []);
	// jira is the only source left whose writes need a server; the others are driven from scripts/sources/
	for (const s of ['local', 'github', 'notion', undefined]) assert.deepEqual(tracker(s), [], String(s));
});

test('the doctor fails on a server this repository requires: maestro once mobile.appDir is set', () => {
	const file = tmp();
	const cfg = merge(load(), { mobile: { appDir: 'apps/mobile' } });
	const lines = doctorLines(file, '', catalog(), { config: cfg });
	assert.ok(
		lines.some((l) => l.level === 'fail' && /required MCP maestro is not enabled/.test(l.text)),
		JSON.stringify(lines),
	);
	assert.ok(!doctorLines(file, '', catalog(), { config: merge(load(), { mobile: { appDir: null } }) }).some((l) => /maestro/.test(l.text)));
	// and recommend names it
	const none = { env: {}, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'df-rec-')) };
	assert.ok(recommend(cfg, catalog(), none).includes('maestro'));
	assert.ok(!recommend(merge(load(), { mobile: { appDir: null } }), catalog(), none).includes('maestro'));
});

test('writePassConfig never copies a legacy .mcp.json entry; they make the pass non-strict and are named', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const legacyFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(
		legacyFile,
		JSON.stringify({
			mcpServers: {
				'with-token': { command: 'x', env: { API_TOKEN: 'sk-literal-secret' } },
				'with-default': { command: 'y', env: { API_TOKEN: '${API_TOKEN:-sk-live-default}' } },
				'in-url': { type: 'http', url: 'https://x.example/mcp?key=url-secret-key' },
				'in-args': { command: 'z', args: ['--api-key', 'args-secret-key'] },
				'by-reference': { command: 'w', env: { API_TOKEN: '${API_TOKEN}' } },
				context7: { command: 'old', env: { CONTEXT7_API_KEY: 'literal-but-replaced' } },
			},
		}),
	);
	const want = [{ id: 'context7', scope: 'user', required: false }];
	const out = writePassConfig({ want, cat: catalog(), env: {}, file, legacyFile, listing: '', managed: noManaged() });
	const text = fs.readFileSync(file, 'utf8');
	assert.doesNotMatch(
		text,
		/sk-literal-secret|sk-live-default|url-secret-key|args-secret-key|literal-but-replaced/,
		'no legacy value reaches the file',
	);
	assert.deepEqual(Object.keys(JSON.parse(text).mcpServers), ['context7']);
	assert.equal(out.strict, false);
	assert.equal(
		out.reason,
		'with-token, with-default, in-url, in-args, by-reference come from .mcp.json; Claude loads them itself (run dev-factory mcp migrate)',
	);
	// one entry reads in the singular
	fs.writeFileSync(legacyFile, JSON.stringify({ mcpServers: { 'my-tool': { command: 'mine' } } }));
	assert.match(
		writePassConfig({ want, cat: catalog(), env: {}, file, legacyFile, listing: '', managed: noManaged() }).reason,
		/^my-tool comes from \.mcp\.json;/,
	);
});

test('secretsReport names what each wanted server needs without values', () => {
	const stateDirectory = state();
	fs.writeFileSync(path.join(stateDirectory, '.env.local'), 'JIRA_EMAIL=a@example.com\n');
	const env = { DF_STATE_DIR: stateDirectory, GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_secretvalue' };
	const want = ['jira', 'github', 'context7', 'playwright'].map((id) => ({ id, scope: 'user', required: false }));
	const report = secretsReport({ want, cat: catalog(), env });
	const by = Object.fromEntries(report.map((r) => [r.name, r]));
	assert.deepEqual(by.JIRA_EMAIL, { name: 'JIRA_EMAIL', state: 'set', neededBy: ['jira'], optional: false });
	assert.deepEqual(by.JIRA_API_TOKEN, { name: 'JIRA_API_TOKEN', state: 'empty', neededBy: ['jira'], optional: false });
	assert.deepEqual(by.GITHUB_PERSONAL_ACCESS_TOKEN, { name: 'GITHUB_PERSONAL_ACCESS_TOKEN', state: 'set', neededBy: ['github'], optional: false });
	assert.deepEqual(by.CONTEXT7_API_KEY, { name: 'CONTEXT7_API_KEY', state: 'empty', neededBy: ['context7'], optional: true });
	assert.deepEqual(by.CLAUDE_CODE_OAUTH_TOKEN, { name: 'CLAUDE_CODE_OAUTH_TOKEN', state: 'empty', neededBy: ['unattended runs'], optional: true });
	assert.equal(report.length, 5);
	assert.doesNotMatch(JSON.stringify(report), /ghp_secretvalue|a@example/);
});

test('recommend counts a Jira server Claude already has, from a connector or a user entry, and one the settings turned on', () => {
	const cfg = merge(load(), { tasks: { source: 'jira' } });
	const empty = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-rec-'));
	const jiraOf = (ids) => ids.filter((id) => ['jira', 'atlassian'].includes(id));
	const creds = { JIRA_EMAIL: 'a@example.com', JIRA_API_TOKEN: 'tok' };
	const connector = 'claude.ai Atlassian: https://mcp.atlassian.com/v1/mcp - ✔ Connected';
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { env: { ...creds }, dir: empty(), listing: connector })), ['atlassian']);
	assert.deepEqual(jiraOf(recommend(cfg, catalog(), { env: {}, dir: empty(), listing: 'jira: x - ✔ Connected' })), ['jira']);
	const turnedOn = merge(cfg, servers({ atlassian: true }));
	assert.deepEqual(jiraOf(recommend(turnedOn, catalog(), { env: { ...creds }, dir: empty() })), ['atlassian']);
});

test('planLegacyMigration adopts an entry equal to the catalog’s (ignoring a variable’s default) and keeps the person’s own', () => {
	const file = tmp();
	fs.writeFileSync(
		file,
		JSON.stringify({
			mcpServers: {
				sentry: catalog().sentry.config,
				context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { CONTEXT7_API_KEY: '${CONTEXT7_API_KEY}' } },
				'my-tool': { command: 'mine' },
				playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
			},
		}),
	);
	assert.deepEqual(planLegacyMigration(file, catalog()), [
		{ id: 'sentry', action: 'adopt' },
		{ id: 'context7', action: 'adopt' },
		{ id: 'my-tool', action: 'keep' },
		{ id: 'playwright', action: 'keep' },
	]);
});

test('managed.json is read tolerantly and written whole; a corrupt one is warned about and kept as managed.json.bad', () => {
	const env = { DF_STATE_DIR: state() };
	assert.deepEqual(readManaged(env), noManaged());
	assert.equal(fs.existsSync(`${managedFile(env)}.bad`), false, 'a missing file is not a corrupt one');
	fs.writeFileSync(managedFile(env), '{ not json');
	const write = process.stderr.write;
	let warned = '';
	process.stderr.write = (chunk) => ((warned += chunk), true);
	try {
		assert.deepEqual(readManaged(env), noManaged());
	} finally {
		process.stderr.write = write;
	}
	assert.match(warned, /managed\.json is not valid JSON.*managed\.json\.bad/);
	assert.equal(fs.readFileSync(`${managedFile(env)}.bad`, 'utf8'), '{ not json');
	writeManaged(env, noManaged());
	assert.equal(fs.readFileSync(`${managedFile(env)}.bad`, 'utf8'), '{ not json', 'the next write leaves the copy alone');
	writeManaged(env, { ...noManaged(), plugins: { user: ['a'], local: { '/r': ['b'] } } });
	assert.deepEqual(readManaged(env).plugins, { user: ['a'], local: { '/r': ['b'] } });
});

test('the doctor counts servers the settings turn on like those in .mcp.json', () => {
	const file = tmp();
	const want = [
		{ id: 'context7', scope: 'user', required: false },
		{ id: 'sentry', scope: 'project', required: false },
	];
	const listing = ['context7: npx x - ✔ Connected', 'sentry: https://mcp.sentry.dev/mcp - ! Needs authentication'].join('\n');
	const text = doctorLines(file, listing, catalog(), { want })
		.map((l) => `${l.level}: ${l.text}`)
		.join('\n');
	assert.match(text, /ok: MCP context7 connected \(all projects\)/);
	assert.match(text, /warn: MCP sentry needs a login/);
	assert.doesNotMatch(text, /comes from/, 'what the factory added is not reported as coming from elsewhere');
	assert.doesNotMatch(text, /no MCP servers in use/);
	const missing = doctorLines(file, '', catalog(), { want: [{ id: 'sentry', scope: 'project', required: false }] });
	assert.match(missing.find((l) => /sentry/.test(l.text)).text, /on \(this project\) but not started \(run dev-factory mcp sync/);
});

test('planLegacyMigration adopts the factory’s own jira entry: the one the legacy enable wrote and the one jira-mcp-config wrote', async () => {
	const { entry } = await import('../scripts/jira-mcp-config.mjs');
	const env = { DF_STATE_DIR: '/state/dir' };
	const written = tmp();
	enable(['jira'], written, catalog(), env);
	assert.deepEqual(planLegacyMigration(written, catalog(), env), [{ id: 'jira', action: 'adopt' }]);
	assert.deepEqual(
		planLegacyMigration(written, catalog(), { DF_STATE_DIR: '/another' }),
		[{ id: 'jira', action: 'keep' }],
		'another launcher path is not this one',
	);
	for (const site of [undefined, 'example.atlassian.net']) {
		const old = tmp();
		fs.writeFileSync(old, JSON.stringify({ mcpServers: { jira: entry({ site }) } }));
		assert.deepEqual(planLegacyMigration(old, catalog(), env), [{ id: 'jira', action: 'adopt' }], String(site));
	}
	const own = tmp();
	fs.writeFileSync(own, JSON.stringify({ mcpServers: { jira: { ...entry(), env: { JIRA_API_TOKEN: 'abc' } } } }));
	assert.deepEqual(planLegacyMigration(own, catalog(), env), [{ id: 'jira', action: 'keep' }], 'a token in it makes it the person’s own');
});

// ---- the command line ----

const MCP = new URL('../scripts/mcp.mjs', import.meta.url).pathname;
function sandbox() {
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-repo-')));
	execFileSync('git', ['init', '-q', repo]);
	const fake = fakeClaude();
	const stateDirectory = state();
	const env = {
		...process.env,
		...fake.env,
		DF_STATE_DIR: stateDirectory,
		CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-claude-config-')),
		DF_FAKE_STORE: '1',
		DF_MCP_LISTING: path.join(stateDirectory, 'listing.txt'),
		DF_MCP_FILE: path.join(repo, '.mcp.json'),
	};
	delete env.DF_CONFIG;
	fs.writeFileSync(env.DF_MCP_LISTING, '');
	const run = (...args) => spawnSync('node', [MCP, ...args], { cwd: repo, env, encoding: 'utf8' });
	const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
	return { repo, fake, env, stateDirectory, run, read };
}

test('CLI: disable playwright exits 1 and says it is required', () => {
	const { run } = sandbox();
	const r = run('disable', 'playwright');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /mcp: playwright is required; change its scope with enable --user or --project/);
});

test('CLI: enable records the server in the layer of its scope, removes it from the other, and applies it through claude', () => {
	const { run, read, repo, fake, stateDirectory } = sandbox();
	const r = run('enable', 'sentry', 'context7');
	assert.equal(r.status, 0, r.stderr);
	// defaults: sentry is project scope, context7 user scope
	assert.deepEqual(read(path.join(repo, '.devfactory', 'config.json')).mcp.servers, { sentry: true });
	assert.deepEqual(read(path.join(stateDirectory, 'config.json')).mcp.servers, { context7: true });
	const added = fake
		.calls()
		.filter((c) => c.args[1] === 'add-json')
		.map((c) => c.args.slice(2, 5).join(' '));
	assert.ok(added.includes('-s local sentry') && added.includes('-s user context7'), added.join('|'));
	assert.ok(added.includes('-s user playwright'), 'the required server is applied too');
	assert.deepEqual(readManaged({ DF_STATE_DIR: stateDirectory }).mcp.user.sort(), ['context7', 'playwright']);
	// moving a server changes layers: the other layer loses the key
	assert.equal(run('enable', 'sentry', '--user').status, 0);
	assert.deepEqual(read(path.join(stateDirectory, 'config.json')).mcp.servers, { context7: true, sentry: true });
	assert.equal(read(path.join(repo, '.devfactory', 'config.json')).mcp?.servers?.sentry, undefined);
	const managed = readManaged({ DF_STATE_DIR: stateDirectory }).mcp;
	assert.ok(managed.user.includes('sentry') && !(managed.local[repo] ?? []).includes('sentry'));
	// disabling turns it off in Claude too, but only what the factory added
	assert.equal(run('disable', 'sentry').status, 0);
	assert.ok(!readManaged({ DF_STATE_DIR: stateDirectory }).mcp.user.includes('sentry'));
	assert.ok(
		fake.calls().some((c) => c.args.join(' ') === 'mcp remove -s user sentry'),
		'removed from Claude',
	);
});

test('CLI: enable with no flag leaves an already-on server where it is, and clears a project-level off', () => {
	const { run, read, repo, stateDirectory } = sandbox();
	const userFile = path.join(stateDirectory, 'config.json');
	const projectFile = path.join(repo, '.devfactory', 'config.json');
	const project = () => (fs.existsSync(projectFile) ? read(projectFile) : {});
	// sentry's defaultScope is project: on for all projects, it is not narrowed to this one
	assert.equal(run('enable', 'sentry', '--user').status, 0);
	const r = run('enable', 'sentry');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /sentry\s+already on \(all projects\)/);
	assert.equal(read(userFile).mcp.servers.sentry, true);
	assert.equal(project().mcp?.servers?.sentry, undefined);
	// on for all projects but off here: the project's off goes, the user layer stays
	fs.mkdirSync(path.dirname(projectFile), { recursive: true });
	fs.writeFileSync(projectFile, JSON.stringify({ mcp: { servers: { sentry: false } } }));
	assert.equal(run('enable', 'sentry').status, 0);
	assert.equal(read(userFile).mcp.servers.sentry, true);
	assert.equal(project().mcp?.servers?.sentry, undefined);
	// a flag still moves it
	assert.equal(run('enable', 'sentry', '--project').status, 0);
	assert.equal(read(projectFile).mcp.servers.sentry, true);
	assert.equal(read(userFile).mcp?.servers?.sentry, undefined);
});

test('CLI: sync --dry-run changes nothing, and write-config prints the Claude arguments for the pass', () => {
	const { run, read, repo, fake, env, stateDirectory } = sandbox();
	const dry = run('sync', '--dry-run');
	assert.equal(dry.status, 0, dry.stderr);
	assert.match(dry.stdout, /add\s+playwright\s+\(all projects\)/);
	assert.deepEqual(fake.calls(), []);
	assert.equal(fs.existsSync(path.join(stateDirectory, 'managed.json')), false);
	// nothing wanted is outside the file: strict
	const strict = run('write-config');
	assert.equal(strict.status, 0, strict.stderr);
	assert.deepEqual(strict.stdout.trim().split('\n'), ['--strict-mcp-config', '--mcp-config', path.join(repo, '.devfactory', 'mcp.json')]);
	assert.deepEqual(Object.keys(read(path.join(repo, '.devfactory', 'mcp.json')).mcpServers), ['playwright']);
	// playwright is a user entry the person made: the catalog's entry stands in for it, so the pass stays strict
	fs.writeFileSync(env.DF_MCP_LISTING, 'playwright: npx -y @playwright/mcp@latest - ✔ Connected\n');
	const own = run('write-config');
	assert.deepEqual(own.stdout.trim().split('\n'), ['--strict-mcp-config', '--mcp-config', path.join(repo, '.devfactory', 'mcp.json')]);
	assert.deepEqual(read(path.join(repo, '.devfactory', 'mcp.json')).mcpServers.playwright, catalog().playwright.config);
	// a claude.ai connector cannot be written: the pass is not strict and the reason is printed
	const projectFile = path.join(repo, '.devfactory', 'config.json');
	const project = fs.existsSync(projectFile) ? read(projectFile) : {};
	fs.writeFileSync(projectFile, JSON.stringify({ ...project, mcp: { servers: { ...project.mcp?.servers, notion: true } } }));
	fs.writeFileSync(env.DF_MCP_LISTING, 'claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected\n');
	const loose = run('write-config');
	assert.deepEqual(loose.stdout.trim().split('\n'), ['--mcp-config', path.join(repo, '.devfactory', 'mcp.json')]);
	assert.match(loose.stderr, /^note: notion is available only from outside the generated file/);
});

test('CLI: list shows where each server is on: user, proj, repo, ext or off', () => {
	const { run, repo, env } = sandbox();
	run('enable', 'sentry', 'context7');
	fs.writeFileSync(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { axiom: catalog().axiom.config } }));
	fs.writeFileSync(env.DF_MCP_LISTING, 'sequential-thinking: npx x - ✔ Connected\n');
	const rows = Object.fromEntries(
		run('list')
			.stdout.split('\n')
			.map((l) => /^(\S+)\s+(\S+)\s/.exec(l))
			.filter(Boolean)
			.map((m) => [m[2], m[1]]),
	);
	assert.equal(rows.context7, 'user');
	assert.equal(rows.sentry, 'proj');
	assert.equal(rows.playwright, 'user', 'required: on at its default scope');
	assert.equal(rows.axiom, 'repo');
	assert.equal(rows['sequential-thinking'], 'ext');
	assert.equal(rows.notion, 'off');
});

test('CLI: connect enables the recommended servers at their default scope and reports them; secrets prints names and states only', () => {
	const { run, read, stateDirectory } = sandbox();
	const r = run('connect');
	assert.equal(r.status, 0, r.stderr);
	assert.ok(read(path.join(stateDirectory, 'config.json')).mcp.servers.context7 === true);
	assert.match(r.stdout, /playwright\s+not started/);
	const secrets = run('secrets');
	assert.equal(secrets.status, 0, secrets.stderr);
	assert.match(secrets.stdout, /CONTEXT7_API_KEY\s+empty\s+context7\s+\(optional\)/);
	assert.match(secrets.stdout, /CLAUDE_CODE_OAUTH_TOKEN\s+empty\s+unattended runs\s+\(optional\)/);
});

test('CLI: migrate adopts a legacy .mcp.json entry that matches the catalog and keeps one that does not', () => {
	const { run, read, repo } = sandbox();
	const legacy = path.join(repo, '.mcp.json');
	fs.writeFileSync(legacy, JSON.stringify({ mcpServers: { sentry: catalog().sentry.config, 'my-tool': { command: 'mine' } } }));
	const plan = run('migrate');
	assert.equal(plan.status, 0, plan.stderr);
	assert.match(plan.stdout, /adopt\s+sentry/);
	assert.match(plan.stdout, /keep\s+my-tool/);
	assert.deepEqual(Object.keys(read(legacy).mcpServers), ['sentry', 'my-tool'], 'without --apply nothing changes');
	const done = run('migrate', '--apply');
	assert.equal(done.status, 0, done.stderr);
	assert.equal(read(path.join(repo, '.devfactory', 'config.json')).mcp.servers.sentry, true);
	assert.deepEqual(read(legacy).mcpServers, { 'my-tool': { command: 'mine' } });
	// the last entry gone: the file goes too
	fs.writeFileSync(legacy, JSON.stringify({ mcpServers: { axiom: catalog().axiom.config } }));
	run('migrate', '--apply');
	assert.equal(fs.existsSync(legacy), false);
	assert.equal(read(path.join(repo, '.devfactory', 'config.json')).mcp.servers.axiom, true);
});

// `cloud init --routine` writes catalog entries into the committed .mcp.json and approves them in .claude/settings.json; a routine has
// no ~/.claude.json, so that file is its only source. Moving them into the settings would delete what the routine reads.
test('planLegacyMigration leaves the entries a routine approved, and says so', () => {
	const { run, read, repo } = sandbox();
	const legacy = path.join(repo, '.mcp.json');
	fs.writeFileSync(legacy, JSON.stringify({ mcpServers: { sentry: catalog().sentry.config, axiom: catalog().axiom.config } }));
	fs.mkdirSync(path.join(repo, '.claude'));
	fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ enabledMcpjsonServers: ['sentry'], permissions: {} }));
	assert.deepEqual(planLegacyMigration(legacy, catalog()), [
		{ id: 'sentry', action: 'routine' },
		{ id: 'axiom', action: 'adopt' },
	]);
	const plan = run('migrate');
	assert.match(plan.stdout, /keep\s+sentry\s+\(used by the routine: enabledMcpjsonServers\)/);
	assert.match(plan.stdout, /adopt\s+axiom/);
	assert.equal(run('migrate', '--apply').status, 0);
	assert.deepEqual(Object.keys(read(legacy).mcpServers), ['sentry'], 'the routine entry stays in the file');
	assert.equal(read(path.join(repo, '.devfactory', 'config.json')).mcp.servers.axiom, true);
	assert.equal(read(path.join(repo, '.devfactory', 'config.json')).mcp.servers.sentry, undefined, 'and is not turned on here by the migration');
	// only the approved ids: a settings file that cannot be read, or has no list, keeps today's behaviour
	fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{ not json');
	assert.deepEqual(planLegacyMigration(legacy, catalog()), [{ id: 'sentry', action: 'adopt' }]);
});

test('CLI: disable does not nag about a legacy entry a routine approved', () => {
	const { run, repo } = sandbox();
	fs.writeFileSync(
		path.join(repo, '.mcp.json'),
		JSON.stringify({ mcpServers: { sentry: catalog().sentry.config, axiom: catalog().axiom.config } }),
	);
	fs.mkdirSync(path.join(repo, '.claude'));
	fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ enabledMcpjsonServers: ['sentry'] }));
	const r = run('disable', 'sentry', 'axiom');
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stdout, /sentry is still in the legacy/);
	assert.match(r.stdout, /axiom is still in the legacy .mcp.json/);
});

test('CLI: from a linked worktree the local scope is the main checkout’s', () => {
	const { repo, run, fake, env, stateDirectory, read } = sandbox();
	execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
	const worktree = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-wt-'))), 'wt');
	execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', worktree]);
	assert.equal(fs.realpathSync(mainCheckout(worktree)), repo);
	assert.equal(fs.realpathSync(mainCheckout(repo)), repo);
	assert.equal(mainCheckout(os.tmpdir()), null);
	fs.mkdirSync(path.join(repo, '.devfactory'));
	fs.writeFileSync(path.join(repo, '.devfactory', 'config.json'), JSON.stringify({ mcp: { servers: { sentry: true } } }));
	const r = spawnSync('node', [MCP, 'sync'], {
		cwd: worktree,
		env: { ...env, DF_CONFIG: path.join(repo, '.devfactory', 'config.json') },
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	const local = fake.calls().find((c) => c.args.join(' ').startsWith('mcp add-json -s local sentry'));
	assert.ok(local, 'sentry was added at local scope');
	assert.equal(fs.realpathSync(local.cwd), repo, 'claude ran in the main checkout');
	assert.deepEqual(readManaged({ DF_STATE_DIR: stateDirectory }).mcp.local[repo], ['sentry']);
	assert.equal(run('sync', '--dry-run').status, 0);
});

test('CLI: enable checks every id before it writes anything', () => {
	const { run, repo, stateDirectory, fake } = sandbox();
	const r = run('enable', 'context7', 'nope');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /unknown MCP server 'nope'/);
	assert.equal(fs.existsSync(path.join(stateDirectory, 'config.json')), false, 'context7 was not written');
	assert.equal(fs.existsSync(path.join(repo, '.devfactory', 'config.json')), false);
	assert.deepEqual(fake.calls(), []);
});

test('CLI: from a linked worktree the settings are read from the main checkout, so sync removes nothing it should keep (no DF_CONFIG)', () => {
	const { repo, fake, env, stateDirectory, read } = sandbox();
	execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
	const worktree = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-wt-'))), 'wt');
	execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', worktree]);
	assert.equal(fs.existsSync(path.join(worktree, '.devfactory')), false, 'the worktree has no settings of its own');
	fs.mkdirSync(path.join(repo, '.devfactory'));
	fs.writeFileSync(path.join(repo, '.devfactory', 'config.json'), JSON.stringify({ mcp: { servers: { sentry: true } } }));
	fs.writeFileSync(path.join(stateDirectory, 'managed.json'), JSON.stringify({ mcp: { user: ['playwright'], local: { [repo]: ['sentry'] } } }));
	const fromWorktree = (...args) => spawnSync('node', [MCP, ...args], { cwd: worktree, env, encoding: 'utf8' });
	const dry = fromWorktree('sync', '--dry-run');
	assert.equal(dry.status, 0, dry.stderr);
	assert.doesNotMatch(dry.stdout, /remove/);
	const r = fromWorktree('sync');
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(
		fake.calls().filter((c) => c.args[1] === 'remove'),
		[],
		'nothing was removed',
	);
	assert.deepEqual(readManaged({ DF_STATE_DIR: stateDirectory }).mcp.local[repo], ['sentry']);
	// the pass config is wanted from the same settings
	const out = fromWorktree('write-config');
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(Object.keys(read(path.join(repo, '.devfactory', 'mcp.json')).mcpServers).sort(), ['playwright', 'sentry']);
});

test('CLI: enable, disable and connect from a linked worktree write the main checkout’s settings, and write-config reads its .mcp.json', () => {
	const { repo, env, read, run } = sandbox();
	execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
	const worktree = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-wt-'))), 'wt');
	execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', worktree]);
	const own = { ...env };
	delete own.DF_MCP_FILE;
	const fromWorktree = (...args) => spawnSync('node', [MCP, ...args], { cwd: worktree, env: own, encoding: 'utf8' });
	const mine = path.join(repo, '.devfactory', 'config.json');
	const enabled = fromWorktree('enable', 'sentry', '--project');
	assert.equal(enabled.status, 0, enabled.stderr);
	assert.equal(read(mine).mcp.servers.sentry, true, 'the main checkout holds the setting');
	assert.equal(fs.existsSync(path.join(worktree, '.devfactory', 'config.json')), false, 'the worktree gets none of its own');
	assert.match(run('list').stdout, /^proj\s+sentry/m, 'and a run from the main checkout sees it');
	// moving it to the user layer takes the key out of the main checkout's project layer
	assert.equal(fromWorktree('enable', 'sentry', '--user').status, 0);
	assert.equal(read(mine).mcp?.servers?.sentry, undefined);
	assert.equal(fromWorktree('enable', 'axiom', '--project').status, 0);
	assert.equal(read(mine).mcp.servers.axiom, true);
	assert.equal(fromWorktree('disable', 'axiom', '--project').status, 0);
	assert.equal(read(mine).mcp?.servers?.axiom, undefined, 'disable acts on the same file');
	assert.equal(fromWorktree('connect').status, 0);
	assert.equal(fs.existsSync(path.join(worktree, '.devfactory', 'config.json')), false, 'connect writes there too');
	// a legacy .mcp.json in the main checkout keeps the pass from being strict, whichever folder it starts from
	fs.writeFileSync(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
	const loose = fromWorktree('write-config');
	assert.equal(loose.status, 0, loose.stderr);
	assert.doesNotMatch(loose.stdout, /--strict-mcp-config/);
	assert.match(loose.stderr, /mine comes from \.mcp\.json/);
});

test('factory-settings opens the hosts and allows the tools of the servers the settings turn on', () => {
	const file = tmp();
	const want = [
		{ id: 'sentry', scope: 'project', required: false },
		{ id: 'context7', scope: 'user', required: false },
	];
	const s = build({ cfg: load(), mcpFile: file, want });
	assert.ok(s.sandbox.network.allowedDomains.includes('mcp.sentry.dev'));
	assert.ok(s.sandbox.network.allowedDomains.includes('context7.com'));
	assert.ok(s.permissions.allow.includes('mcp__sentry') && s.permissions.allow.includes('mcp__plugin_dev-factory_context7'));
	const none = build({ cfg: load(), mcpFile: file, want: [] });
	assert.equal(none.sandbox.network.allowedDomains.includes('mcp.sentry.dev'), false);
	assert.equal(none.permissions.allow.includes('mcp__sentry'), false);
	// the legacy file and servers from elsewhere still count
	enable(['axiom'], file);
	const both = build({ cfg: load(), mcpFile: file, want, external: ['notion'] });
	for (const rule of ['mcp__axiom', 'mcp__sentry', 'mcp__notion']) assert.ok(both.permissions.allow.includes(rule), rule);
});

test('the factory-settings command line includes the servers the settings turn on', () => {
	const { run, repo, read, env } = sandbox();
	assert.equal(run('enable', 'sentry', '--project').status, 0);
	const out = path.join(repo, 'settings.json');
	const r = spawnSync('node', [new URL('../scripts/factory-settings.mjs', import.meta.url).pathname, out], { cwd: repo, env, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const settings = read(out);
	assert.ok(settings.sandbox.network.allowedDomains.includes('mcp.sentry.dev'));
	assert.ok(settings.permissions.allow.includes('mcp__sentry'));
});

test('secretLines: ok when set, FAIL only for a required server’s non-optional secret, a warning for any other that is empty', () => {
	const cat = {
		core: { secrets: ['CORE_TOKEN'], config: { type: 'http', headers: { Authorization: 'Bearer ${CORE_TOKEN:-}' } } },
		extra: { secrets: ['EXTRA_KEY'], secretsOptional: true, config: { command: 'x' } },
		other: { secrets: ['OTHER_TOKEN'], config: { command: 'x' } },
	};
	const want = [
		{ id: 'core', scope: 'user', required: true },
		{ id: 'extra', scope: 'user', required: true },
		{ id: 'other', scope: 'user', required: false },
	];
	const rows = [
		{ name: 'CORE_TOKEN', state: 'empty', neededBy: ['core'], optional: false },
		{ name: 'EXTRA_KEY', state: 'empty', neededBy: ['extra'], optional: true },
		{ name: 'OTHER_TOKEN', state: 'empty', neededBy: ['other'], optional: false },
	];
	const lines = secretLines({ rows, want, cat });
	assert.deepEqual(
		lines.map((l) => l.level),
		['fail', 'warn', 'warn'],
	);
	assert.equal(lines[0].text, 'CORE_TOKEN empty: needed by core');
	assert.equal(lines[1].text, 'EXTRA_KEY empty: needed by extra (optional)');
	assert.equal(secretLines({ rows, want, cat, lenient: true })[0].level, 'warn', '--lenient turns the failure into a warning');
	const set = rows.map((r) => ({ ...r, state: 'set' }));
	assert.deepEqual(secretLines({ rows: set, want, cat })[2], { level: 'ok', text: 'OTHER_TOKEN set (other)' });
});

test('secretLines warns when a token read by Claude itself is kept only in .env.local, and not for one a launcher reads', () => {
	const cat = {
		direct: { secrets: ['DIRECT_TOKEN'], config: { type: 'http', headers: { Authorization: 'Bearer ${DIRECT_TOKEN:-}' } } },
		launched: { secrets: ['LAUNCHED_TOKEN'], config: { type: 'stdio', command: '${DF_LAUNCHER:-~/.dev-factory/bin/dev-factory}', args: ['x'] } },
	};
	const want = [
		{ id: 'direct', scope: 'user', required: false },
		{ id: 'launched', scope: 'user', required: false },
	];
	const rows = [
		{ name: 'DIRECT_TOKEN', state: 'set', neededBy: ['direct'], optional: false },
		{ name: 'LAUNCHED_TOKEN', state: 'set', neededBy: ['launched'], optional: false },
	];
	const only = secretLines({ rows, want, cat, shell: new Set() });
	assert.equal(only[0].level, 'warn');
	assert.match(only[0].text, /DIRECT_TOKEN is set only in .*\.env\.local.*export it in the shell that starts claude/);
	assert.equal(only[1].level, 'ok');
	assert.equal(secretLines({ rows, want, cat, shell: new Set(['DIRECT_TOKEN']) })[0].level, 'ok');
	assert.equal(secretLines({ rows, want, cat })[0].level, 'ok', 'no record of the shell: nothing to compare');
});

test('CLI: secrets --lines prints doctor lines for the wanted servers and never a value', () => {
	const { run, repo, env } = sandbox();
	delete env.GITHUB_PERSONAL_ACCESS_TOKEN;
	assert.equal(run('enable', 'github', '--user').status, 0);
	const empty = run('secrets', '--lines');
	assert.equal(empty.status, 0, empty.stderr);
	assert.match(empty.stdout, /^warn +GITHUB_PERSONAL_ACCESS_TOKEN empty: needed by github$/m);
	fs.writeFileSync(path.join(env.DF_STATE_DIR, '.env.local'), 'GITHUB_PERSONAL_ACCESS_TOKEN=abc123\n');
	const set = spawnSync('node', [MCP, 'secrets', '--lines'], { cwd: repo, env: { ...env, DF_SHELL_ENV_NAMES: 'PATH HOME' }, encoding: 'utf8' });
	assert.match(set.stdout, /GITHUB_PERSONAL_ACCESS_TOKEN is set only in/);
	assert.doesNotMatch(set.stdout, /abc123/);
});

test('CLI: secrets --lines leaves out the login for unattended runs, which the plain listing keeps', () => {
	const { run, env } = sandbox();
	delete env.CLAUDE_CODE_OAUTH_TOKEN;
	assert.match(run('secrets').stdout, /CLAUDE_CODE_OAUTH_TOKEN\s+empty\s+unattended runs/);
	const lines = run('secrets', '--lines');
	assert.equal(lines.status, 0, lines.stderr);
	assert.doesNotMatch(lines.stdout, /CLAUDE_CODE_OAUTH_TOKEN|unattended runs/);
});

test('build reads its settings and its servers from one root, not from the checkout the tests run in', () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-root-')));
	execFileSync('git', ['init', '-q', root]);
	fs.mkdirSync(path.join(root, '.devfactory'));
	fs.writeFileSync(
		path.join(root, '.devfactory', 'config.json'),
		JSON.stringify({ sandbox: { extraDomains: ['from-root.example.test'] }, mcp: { servers: { sentry: true } } }),
	);
	const env = { ...process.env };
	delete env.DF_CONFIG;
	const s = build({ root, env, mcpFile: tmp() });
	assert.ok(s.sandbox.network.allowedDomains.includes('from-root.example.test'), 'cfg from the root');
	assert.ok(s.sandbox.network.allowedDomains.includes('mcp.sentry.dev'), 'want from the root');
});

test('the pass settings turn off the plugins the person turned on that the factory does not use, and read their files only', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-plugins-'));
	const user = path.join(dir, 'user.json');
	const shared = path.join(dir, 'shared.json');
	const local = path.join(dir, 'local.json');
	const userText = JSON.stringify({
		enabledPlugins: {
			'other@market': true,
			'superpowers@claude-plugins-official': true,
			'dev-factory@dev-factory': true,
			'dev-factory@another-copy': true,
			'kept@market': true,
			'already-off@market': false,
			'playwright@claude-plugins-official': true,
		},
	});
	fs.writeFileSync(user, userText);
	fs.writeFileSync(shared, JSON.stringify({ enabledPlugins: { 'repo-plugin@market': true } }));
	fs.writeFileSync(local, '{ not json');
	const cfg = merge(load(), { plugins: { keepInPasses: ['kept@market'] } });
	const s = build({ cfg, mcpFile: tmp(), want: [], settingsFiles: [user, shared, local, path.join(dir, 'missing.json')] });
	assert.deepEqual(s.enabledPlugins, {
		'superpowers@claude-plugins-official': true,
		'frontend-design@claude-plugins-official': true,
		'code-simplifier@claude-plugins-official': true,
		'playwright@claude-plugins-official': false,
		'other@market': false,
		'repo-plugin@market': false,
	});
	assert.equal(fs.readFileSync(user, 'utf8'), userText, "the person's file is not written");
	// nothing turned on elsewhere: the base file's plugins and the companion plugins the settings want (code-simplifier by default)
	const none = build({ mcpFile: tmp(), want: [], settingsFiles: [] });
	assert.deepEqual(Object.keys(none.enabledPlugins).sort(), [
		'code-simplifier@claude-plugins-official',
		'frontend-design@claude-plugins-official',
		'playwright@claude-plugins-official',
		'superpowers@claude-plugins-official',
	]);
});

test("the files the pass settings read for plugins: the person's own (CLAUDE_CONFIG_DIR first) and the repository's shared and local ones", () => {
	assert.deepEqual(claudeSettingsFiles({ env: { CLAUDE_CONFIG_DIR: '/c' }, root: '/r' }), [
		'/c/settings.json',
		'/r/.claude/settings.json',
		'/r/.claude/settings.local.json',
	]);
	assert.deepEqual(claudeSettingsFiles({ env: { HOME: '/h' } }), ['/h/.claude/settings.json']);
	// a list in place of the map is read as the ids it names
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-plugins-'));
	fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ enabledPlugins: ['a@m', 'superpowers@claude-plugins-official'] }));
	assert.deepEqual(strayPlugins({ files: [path.join(dir, 's.json')] }), ['a@m']);
});

test('in a pass, a server on in the settings that Claude does not list is started from the generated file, so it is not a warning', () => {
	const file = tmp();
	const want = [{ id: 'notion', scope: 'project', required: false }];
	// an unattended pass lists no claude.ai connectors: write-config then puts notion into .devfactory/mcp.json
	const pass = doctorLines(file, '', catalog(), { want, pass: true }).filter((l) => /notion/.test(l.text));
	assert.deepEqual(pass, [{ level: 'ok', text: 'MCP notion is on (this project); the pass starts it from .devfactory/mcp.json' }]);
	// one Claude lists but cannot use is still a warning in a pass
	const failed = doctorLines(file, 'notion: https://mcp.notion.com/mcp (HTTP) - ✗ Failed to connect', catalog(), { want, pass: true });
	assert.equal(failed.find((l) => /notion/.test(l.text)).level, 'warn');
	// a server only in the legacy .mcp.json is not in the generated file: still a warning
	const legacy = doctorLines(mcpFile({ notion: {} }), '', catalog(), { pass: true });
	assert.equal(legacy.find((l) => /MCP notion/.test(l.text)).level, 'warn');
	const doctor = fs.readFileSync(new URL('../scripts/doctor.sh', import.meta.url), 'utf8');
	assert.match(doctor, /\[ "\$CI" = 1 \] && MCP_ARGS\+=\(--pass\)/);
});

test('the doctor lists servers as the person, not as the unattended login the secrets file holds; a pass keeps that login', async () => {
	const { claudeListing } = await import('../scripts/mcp.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-listing-'));
	const fake = path.join(dir, 'claude');
	writeStub(fake, '#!/bin/sh\nif [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo "as token"; else echo "as person"; fi\n');
	const base = { PATH: process.env.PATH, DF_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: 'from-env-local' };
	// doctor.sh read the token from .env.local: the shell had not exported it (DF_SHELL_ENV_NAMES lacks it)
	assert.equal(claudeListing({ ...base, DF_SHELL_ENV_NAMES: 'PATH HOME' }).trim(), 'as person');
	// before a pass the listing is what the pass sees
	assert.equal(claudeListing({ ...base, DF_SHELL_ENV_NAMES: 'PATH HOME' }, { pass: true }).trim(), 'as token');
	// a token the person's own shell exports is theirs: kept
	assert.equal(claudeListing({ ...base, DF_SHELL_ENV_NAMES: 'PATH CLAUDE_CODE_OAUTH_TOKEN' }).trim(), 'as token');
	// outside the doctor (no DF_SHELL_ENV_NAMES) nothing changes
	assert.equal(claudeListing(base).trim(), 'as token');
});

test('the generated pass config gives the Maestro server no QA account: a flow the agent writes runs where it could read one', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-'));
	const file = path.join(dir, 'mcp.json');
	const want = [{ id: 'maestro', scope: 'user', required: false }];
	writePassConfig({
		want,
		cat: catalog(),
		env: { MAESTRO_QA_PASSWORD: 'fake-pw-value', QA_LOCAL_PASSWORD: 'fake-pw-2' },
		file,
		listing: '',
		managed: noManaged(),
	});
	const text = fs.readFileSync(file, 'utf8');
	const doc = JSON.parse(text);
	assert.equal(doc.mcpServers.maestro.env, undefined);
	assert.doesNotMatch(text, /fake-pw|MAESTRO_QA|QA_LOCAL/);
	assert.deepEqual(doc.mcpServers.maestro.args, catalog().maestro.config.args);
	const src = fs.readFileSync(path.resolve(import.meta.dirname, '../scripts/mcp.mjs'), 'utf8');
	assert.doesNotMatch(src, /maestroVars/, 'write-config hands it no account variable');
});

test('a setup whose tasks.source is notion needs no tracker MCP server, and jira still does', () => {
	assert.deepEqual(trackerIds('notion', catalog()), [], 'its reads and writes are both in scripts/sources/notion.mjs');
	assert.deepEqual(trackerIds('jira', catalog()).sort(), ['atlassian', 'jira']);
	for (const s of ['local', 'github', null, undefined]) assert.deepEqual(trackerIds(s, catalog()), [], String(s));
});
