import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load } from '../scripts/config.mjs';
import { build, passPlugins } from '../scripts/factory-settings.mjs';
import { desiredPlugins, pluginCatalog } from '../scripts/plugins.mjs';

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

test('passPlugins: the required plugin always, and the others only when a layer turns them on', () => {
	const cat = pluginCatalog();
	assert.deepEqual(passPlugins(L(), cat), [SP]);
	assert.deepEqual(passPlugins(L(enabled({ [MP]: true })), cat).sort(), [MP, SP].sort());
	assert.deepEqual(passPlugins(L({}, enabled({ [MP]: true })), cat).sort(), [MP, SP].sort());
	assert.deepEqual(passPlugins(L(enabled({ [MP]: true }), enabled({ [MP]: false })), cat), [SP]);
	assert.deepEqual(passPlugins(L(enabled({ 'not-listed@nowhere': true })), cat), [SP]);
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
