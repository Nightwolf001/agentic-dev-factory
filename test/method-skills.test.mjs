import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load } from '../scripts/config.mjs';
import { build, passPlugins } from '../scripts/factory-settings.mjs';
import { desiredPlugins, pluginCatalog } from '../scripts/plugins.mjs';
import { writeStub } from './stub.mjs';

const SP = 'superpowers@claude-plugins-official';
const MP = 'mattpocock-skills@claude-plugins-official';
const AD = 'apple-design@apple-design-skill';
const PW = 'playwright@claude-plugins-official';

const L = (user = {}, project = {}) => [
	{ name: 'defaults', file: 'config.json', data: {} },
	{ name: 'user', file: 'u.json', data: user },
	{ name: 'project', file: 'p.json', data: project },
];
const enabled = (map) => ({ plugins: { enabled: map } });

// ---- Task 1: companion plugins on in the pass ----

test('plugins.json lists the method plugins and the marketplace apple-design comes from', () => {
	const cat = pluginCatalog();
	const ids = cat.plugins.map((p) => p.id);
	for (const id of [SP, MP, AD, 'code-simplifier@claude-plugins-official', 'frontend-design@claude-plugins-official'])
		assert.ok(ids.includes(id), id);
	assert.equal(cat.marketplaces['apple-design-skill']?.source, 'github');
});

test('mattpocock-skills and apple-design are installed only when a layer names them', () => {
	const cat = pluginCatalog();
	const ids = (w) => w.map((x) => x.id);
	for (const id of [AD, MP]) {
		assert.equal(ids(desiredPlugins(L(), cat, {})).includes(id), false, id);
		assert.ok(ids(desiredPlugins(L(enabled({ [id]: true })), cat, {})).includes(id), id);
	}
});

test('passPlugins: what the settings page shows as on, the defaults included, and a project-layer off wins', () => {
	const cat = pluginCatalog();
	const FD = 'frontend-design@claude-plugins-official';
	const CS = 'code-simplifier@claude-plugins-official';
	const sorted = (xs) => [...xs].sort();
	assert.deepEqual(sorted(passPlugins(L(), cat, {})), sorted([SP, FD, CS]));
	assert.deepEqual(sorted(passPlugins(L(), cat, { DF_INSTALL_OPTIONAL: '0' })), [SP]);
	assert.deepEqual(sorted(passPlugins(L(enabled({ [MP]: true })), cat, {})), sorted([SP, FD, CS, MP]));
	assert.deepEqual(sorted(passPlugins(L({}, enabled({ [MP]: true })), cat, {})), sorted([SP, FD, CS, MP]));
	assert.deepEqual(sorted(passPlugins(L(enabled({ [MP]: true }), enabled({ [MP]: false })), cat, {})), sorted([SP, FD, CS]));
	assert.deepEqual(sorted(passPlugins(L(enabled({ [CS]: false })), cat, {})), sorted([SP, FD]));
	assert.equal(passPlugins(L(enabled({ 'not-listed@nowhere': true })), cat, {}).includes('not-listed@nowhere'), false);
});

test('the pass settings turn on what a layer wants, even when the person has it off, and keep what the base file turns off', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ms-'));
	const mcpFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(mcpFile, '{"mcpServers":{}}');
	const own = path.join(dir, 'settings.json');
	fs.writeFileSync(own, JSON.stringify({ enabledPlugins: { [AD]: false, [MP]: false } }));
	const s = build({
		cfg: load(),
		mcpFile,
		want: [],
		settingsFiles: [own],
		ls: L(enabled({ [AD]: true, [MP]: true, [PW]: true })),
	});
	assert.equal(s.enabledPlugins[AD], true);
	assert.equal(s.enabledPlugins[MP], true);
	assert.equal(s.enabledPlugins[SP], true);
	assert.equal(s.enabledPlugins[PW], false);
});

// ---- Task 2: an installed plugin's own file ----

test('pluginFile finds a file of an installed plugin, and null for anything it cannot find', async () => {
	const { pluginFile } = await import('../scripts/plugins.mjs');
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cfg-'));
	const install = path.join(home, 'plugins', 'cache', 'mkt', 'code-simplifier', '1.0.0');
	fs.mkdirSync(path.join(install, 'agents'), { recursive: true });
	fs.writeFileSync(path.join(install, 'agents', 'code-simplifier.md'), '# simplify\n');
	const listing = (plugins) => fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
	listing({
		'code-simplifier@claude-plugins-official': [
			{ scope: 'project', installPath: '/nowhere' },
			{ scope: 'user', installPath: install },
		],
	});
	const env = { CLAUDE_CONFIG_DIR: home };
	assert.equal(
		pluginFile('code-simplifier@claude-plugins-official', 'agents/code-simplifier.md', { env }),
		path.join(install, 'agents', 'code-simplifier.md'),
	);
	assert.equal(pluginFile('code-simplifier@claude-plugins-official', 'agents/missing.md', { env }), null);
	assert.equal(pluginFile('not-installed@nowhere', 'agents/code-simplifier.md', { env }), null);
	fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), 'not json');
	assert.equal(pluginFile('code-simplifier@claude-plugins-official', 'agents/code-simplifier.md', { env }), null);
});

test('plugins.mjs file prints the path and exits 0, or prints nothing and exits 1', async () => {
	const { spawnSync } = await import('node:child_process');
	const script = new URL('../scripts/plugins.mjs', import.meta.url).pathname;
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cfg-'));
	fs.mkdirSync(path.join(home, 'plugins'), { recursive: true });
	fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
	const r = spawnSync(process.execPath, [script, 'file', 'x@y', 'a.md'], { env: { ...process.env, CLAUDE_CONFIG_DIR: home }, encoding: 'utf8' });
	assert.equal(r.status, 1);
	assert.equal(r.stdout, '');
});

// ---- Task 3: what a pass used ----

const use = (name, input, parent = 'toolu_1', id = undefined) =>
	JSON.stringify({
		type: 'assistant',
		parent_tool_use_id: parent,
		message: { content: [{ type: 'tool_use', name, input, ...(id ? { id } : {}) }] },
	});
const CACHE = '/home/u/.claude/plugins/cache';
const builder = (id, prompt = 'build') => use('Agent', { subagent_type: 'dev-factory:factory-builder', prompt }, null, id);
const done = (parent = 'toolu_1') => use('Write', { file_path: '/wt/.dev-factory/build.done', content: 'abc123' }, parent);
const STREAM = [
	builder('toolu_1'),
	use('Skill', { skill: 'dev-factory:implement' }),
	use('Skill', { skill: 'superpowers:test-driven-development' }),
	use('Read', { file_path: `${CACHE}/claude-plugins-official/superpowers/7.0.2/skills/verification-before-completion/SKILL.md` }),
	use('Read', { file_path: `${CACHE}/claude-plugins-official/code-simplifier/1.0.0/agents/code-simplifier.md` }),
	use('mcp__plugin_dev-factory_playwright__browser_click', {}),
	done(),
	use('mcp__notion__notion-fetch', {}, null),
	'{not json',
	'',
];

test('methodUse counts skills loaded by the Skill tool or read from a plugin, MCP calls by server, and builder dispatches', async () => {
	const { methodUse } = await import('../scripts/run-record.mjs');
	const u = methodUse(STREAM);
	assert.deepEqual(u.skills, {
		'dev-factory:implement': 1,
		'superpowers:test-driven-development': 1,
		'superpowers:verification-before-completion': 1,
		'code-simplifier:code-simplifier': 1,
	});
	assert.deepEqual(u.mcp, { playwright: 1, notion: 1 });
	assert.equal(u.builders, 1);
	assert.equal(u.builds, 1);
	assert.equal(u.implemented, true);
	assert.deepEqual(methodUse([]), { skills: {}, mcp: {}, builders: 0, builds: 0, implemented: false, missing: [] });
});

test('the factory implement skill read from its file counts as implemented', async () => {
	const { methodUse } = await import('../scripts/run-record.mjs');
	const u = methodUse([use('Read', { file_path: `${CACHE}/dev-factory/dev-factory/0.47.0/skills/implement/SKILL.md` })]);
	assert.equal(u.skills['dev-factory:implement'], 1);
	assert.equal(u.implemented, true);
});

test('skippedMethods checks each build: a dispatch that wrote build.done, unless its prompt says the base moved', async () => {
	const { methodUse, skippedMethods, EXPECTED_METHODS } = await import('../scripts/run-record.mjs');
	const TDD = 'superpowers:test-driven-development';
	const VBC = 'superpowers:verification-before-completion';
	assert.deepEqual(EXPECTED_METHODS, [TDD, VBC]);
	assert.deepEqual(skippedMethods(methodUse(STREAM)), []);
	assert.deepEqual(skippedMethods(methodUse(STREAM.filter((l) => !l.includes('verification-before-completion')))), [VBC]);
	// a build that blocked (no build.done) never claimed completion
	assert.deepEqual(skippedMethods(methodUse(STREAM.filter((l) => !l.includes('superpowers') && !l.includes('build.done')))), []);
	// a conflict-only fix pass writes no test
	const moved = [
		builder('toolu_9', 'The base moved: merge origin/develop into the branch'),
		use('Skill', { skill: 'dev-factory:implement' }, 'toolu_9'),
		done('toolu_9'),
	];
	assert.deepEqual(skippedMethods(methodUse(moved)), []);
	// one build that used the skills does not hide another that did not, even one that never loaded implement
	const second = [builder('toolu_2'), use('Skill', { skill: 'dev-factory:qa' }, 'toolu_2'), done('toolu_2')];
	assert.deepEqual(skippedMethods(methodUse([...STREAM, ...second])), [TDD, VBC]);
	assert.equal(methodUse([...STREAM, ...second]).builds, 2);
	// a build.done written through the shell counts too
	const shell = [builder('toolu_3'), use('Bash', { command: 'cd /wt && printf abc > .dev-factory/build.done' }, 'toolu_3')];
	assert.deepEqual(skippedMethods(methodUse(shell)), [TDD, VBC]);
});

test('passRecord carries skills, mcp and skipped when given what the pass used', async () => {
	const { methodUse, passRecord } = await import('../scripts/run-record.mjs');
	const r = passRecord({}, { use: methodUse(STREAM.filter((l) => !l.includes('test-driven'))) });
	assert.deepEqual(r.skipped, ['superpowers:test-driven-development']);
	assert.equal(r.mcp.playwright, 1);
	assert.equal(r.skills['code-simplifier:code-simplifier'], 1);
	assert.equal('skipped' in passRecord({}, {}), false);
});

test('clusters reports a skill skipped by different passes, counted by pass', async () => {
	const { clusters } = await import('../scripts/run-record.mjs');
	const pass = (startedAt) => ({ type: 'pass', startedAt, skipped: ['superpowers:test-driven-development'] });
	const three = clusters([pass('2026-12-01T00:00:00Z'), pass('2026-12-02T00:00:00Z'), pass('2026-12-03T00:00:00Z')], 2);
	const c = three.find((x) => x.kind === 'skill-skipped');
	assert.equal(c.key, 'superpowers:test-driven-development');
	assert.equal(c.count, 3);
	const same = clusters([pass('2026-12-01T00:00:00Z'), pass('2026-12-01T00:00:00Z')], 2);
	assert.equal(
		same.some((x) => x.kind === 'skill-skipped'),
		false,
	);
});

test('run-record.mjs pass --stream records what the stream shows', async () => {
	const { spawnSync } = await import('node:child_process');
	const script = new URL('../scripts/run-record.mjs', import.meta.url).pathname;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-rr-'));
	const stream = path.join(dir, 'pass.jsonl');
	fs.writeFileSync(stream, STREAM.filter((l) => !l.includes('test-driven')).join('\n'));
	const run = (args) =>
		spawnSync(process.execPath, [script, 'pass', '--started', '2026-12-07T00:00:00Z', '--in-flight', '0', ...args], {
			env: { ...process.env, DF_STATE_DIR: dir },
			encoding: 'utf8',
		});
	const r = run(['--stream', stream]);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout).skipped, ['superpowers:test-driven-development']);
	const missing = run(['--stream', path.join(dir, 'none.jsonl')]);
	assert.equal(missing.status, 0, missing.stderr);
	assert.equal('skipped' in JSON.parse(missing.stdout), false);
});

// ---- Task 4: the method steps are written as Skill tool calls ----

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('implement names every method as a Skill tool call at its step, and never the duplicate methods', () => {
	const t = read('skills/implement/SKILL.md');
	for (const s of [
		'superpowers:test-driven-development',
		'superpowers:systematic-debugging',
		'superpowers:verification-before-completion',
		'mattpocock-skills:codebase-design',
		'plugins.mjs" file code-simplifier@claude-plugins-official agents/code-simplifier.md',
		'frontend-design:frontend-design',
		'apple-design:apple-design',
		'mattpocock-skills:prototype',
		'sequential-thinking',
		'with the Skill tool',
	])
		assert.ok(t.includes(s), s);
	for (const s of ['mattpocock-skills:tdd', 'mattpocock-skills:diagnosing-bugs', 'mattpocock-skills:code-review'])
		assert.equal(t.includes(s), false, s);
});

test('diagnose invokes systematic-debugging, review invokes codebase-design, and the debugger has sequential-thinking', () => {
	assert.ok(read('skills/diagnose/SKILL.md').includes('Invoke `superpowers:systematic-debugging`'));
	assert.ok(read('skills/review/SKILL.md').includes('mattpocock-skills:codebase-design'));
	const tools = /^tools: (.*)$/m.exec(read('agents/factory-debugger.md'))[1];
	assert.ok(tools.includes('mcp__sequential-thinking'));
	assert.ok(tools.includes('mcp__plugin_dev-factory_sequential-thinking'));
	assert.ok(read('agents/factory-builder.md').includes('design lane'));
	assert.ok(read('skills/improve/SKILL.md').includes('skill-skipped'));
});

test('a builder may run plugins.mjs file, a read, and still not change plugins', async () => {
	const { evaluate } = await import('../scripts/guard-lib.mjs');
	const { PLUGIN_ROOT } = await import('../scripts/plugin-root.mjs');
	const ctx = { role: 'builder', branch: 'task/A-1-x', key: 'A-1', cwd: '/w' };
	const cmd = `node "${PLUGIN_ROOT}/scripts/plugins.mjs" file code-simplifier@claude-plugins-official agents/code-simplifier.md`;
	assert.equal(evaluate(cmd, ctx).deny, false, evaluate(cmd, ctx).reason ?? '');
	assert.equal(evaluate(`node "${PLUGIN_ROOT}/scripts/plugins.mjs" sync`, ctx).deny, true);
});

// ---- final review fixes ----

test('the settings page shows a plugin as on exactly when sync would install it (installByDefault included)', async () => {
	const { buildRows } = await import('../scripts/settings-lib.mjs');
	const cat = pluginCatalog();
	for (const [ls, env] of [
		[L(), {}],
		[L(), { DF_INSTALL_OPTIONAL: '0' }],
		[L(enabled({ [MP]: true })), {}],
		[L({}, enabled({ [AD]: true })), {}],
	]) {
		const rows = buildRows({ layers: ls, pluginCat: cat, env }).filter((r) => r.kind === 'plugin');
		const shownOn = rows
			.filter((r) => r.value === 'user' || r.value === 'project')
			.map((r) => r.id)
			.sort();
		const wanted = desiredPlugins(ls, cat, env)
			.map((w) => w.id)
			.sort();
		assert.deepEqual(shownOn, wanted, JSON.stringify(env));
	}
});

function fakeClaudeBin(script = '') {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fake-claude-'));
	const bin = path.join(dir, 'claude');
	const log = path.join(dir, 'log.jsonl');
	writeStub(
		bin,
		`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
${script}
`,
	);
	const calls = () =>
		fs.existsSync(log)
			? fs
					.readFileSync(log, 'utf8')
					.trim()
					.split('\n')
					.filter(Boolean)
					.map((l) => JSON.parse(l).join(' '))
			: [];
	return { calls, env: { DF_CLAUDE_BIN: bin, DF_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-state-')) } };
}

test('installMarketplaces leaves out a marketplace only off-by-default plugins come from', async () => {
	const { installMarketplaces } = await import('../scripts/plugins.mjs');
	const m = installMarketplaces(pluginCatalog());
	assert.ok(m.some((x) => x.name === 'claude-plugins-official'));
	assert.equal(
		m.some((x) => x.name === 'apple-design-skill'),
		false,
	);
});

test('sync adds the marketplace of an off-by-default plugin right before installing it', async () => {
	const { applyPlugins } = await import('../scripts/plugins.mjs');
	const f = fakeClaudeBin();
	const r = applyPlugins(
		{
			install: [
				{ id: AD, scope: 'user' },
				{ id: MP, scope: 'user' },
			],
			disable: [],
			uninstall: [],
		},
		{ env: f.env },
	);
	assert.deepEqual(r.failed, []);
	assert.deepEqual(f.calls(), [
		'plugin marketplace add dickwu/apple-design-skill',
		`plugin install ${AD} --scope user`,
		`plugin install ${MP} --scope user`,
	]);
});

test('a marketplace that is already there does not stop the install, any other failure does', async () => {
	const { applyPlugins } = await import('../scripts/plugins.mjs');
	const plan = { install: [{ id: AD, scope: 'user' }], disable: [], uninstall: [] };
	const there = fakeClaudeBin(
		`if (args[1] === 'marketplace') { console.error("Marketplace 'apple-design-skill' is already installed"); process.exit(1); }`,
	);
	assert.deepEqual(applyPlugins(plan, { env: there.env }).done, [{ id: AD, scope: 'user', action: 'install' }]);
	const down = fakeClaudeBin(`if (args[1] === 'marketplace') { console.error('network down'); process.exit(1); }`);
	const r = applyPlugins(plan, { env: down.env });
	assert.equal(r.done.length, 0);
	assert.equal(r.failed[0].id, AD);
	assert.equal(
		down.calls().some((c) => c.startsWith('plugin install')),
		false,
	);
});

test('the pass settings know the marketplace of every plugin they turn on', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ms-'));
	const mcpFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(mcpFile, '{"mcpServers":{}}');
	const s = build({ cfg: load(), mcpFile, want: [], settingsFiles: [], ls: L(enabled({ [AD]: true })) });
	assert.deepEqual(s.extraKnownMarketplaces['apple-design-skill'], { source: { source: 'github', repo: 'dickwu/apple-design-skill' } });
	assert.ok(s.extraKnownMarketplaces['claude-plugins-official']);
	const off = build({ cfg: load(), mcpFile, want: [], settingsFiles: [], ls: L() });
	assert.equal('apple-design-skill' in off.extraKnownMarketplaces, false);
});

test('plugins.mjs marketplaces prints the ones the installer adds, one name and repo per line', async () => {
	const { spawnSync } = await import('node:child_process');
	const script = new URL('../scripts/plugins.mjs', import.meta.url).pathname;
	const r = spawnSync(process.execPath, [script, 'marketplaces'], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(r.stdout.includes('claude-plugins-official anthropics/claude-plugins-official'));
	assert.equal(r.stdout.includes('apple-design-skill'), false);
});

test('simplify is a step of its own for every ticket, the design lane loads at step 2, and verification comes before build.done', () => {
	const t = read('skills/implement/SKILL.md');
	const step = (n) => t.split('\n').find((l) => l.startsWith(`${n}. `)) ?? '';
	assert.ok(step(2).includes('apple-design:apple-design') && step(2).includes('mattpocock-skills:prototype'), 'design lane at step 2');
	assert.ok(step(10).startsWith('10. Simplify'), 'simplify is step 10');
	assert.ok(step(10).includes('origin/<base>...HEAD'), 'simplify diffs against the remote base');
	assert.ok(step(11).includes('qa-brief.md'), 'the QA brief is step 11');
	const b = read('agents/factory-builder.md');
	assert.ok(b.includes('`skills/implement` step 11'));
	assert.equal(/9a|9b|qa-brief\.md` \(`skills\/implement` step 10\)/.test(b), false, 'no stale step references in the builder');
	const handOff = b.split('\n').find((l) => l.startsWith('4. Hand-off')) ?? '';
	assert.ok(handOff.includes('superpowers:verification-before-completion'), 'verification right before build.done');
});
