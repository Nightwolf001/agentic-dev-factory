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
