import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge, validate } from '../scripts/config.mjs';
import { build } from '../scripts/factory-settings.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';
import { catalog, doctorLines, idfAtLeast, inPasses, recommend, writePassConfig } from '../scripts/mcp.mjs';
import { PLUGIN_ROOT } from '../scripts/plugin-root.mjs';
import { desiredPlugins, installMarketplaces, pluginCatalog } from '../scripts/plugins.mjs';

// The firmware servers, the Wokwi skills plugin and the pinned Context7 libraries. The servers drive a board or a paid simulator
// from the host, so they are off by default and a scheduled pass never starts them; the pinned library ids reach the builder and
// every reviewer through `config.mjs get`, which their shell must allow.
const FIRMWARE = ['platformio', 'wokwi', 'esp-idf'];
const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-fwcat-'));
const L = (user = {}, project = {}) => [
	{ name: 'defaults', file: 'config.json', data: load() },
	{ name: 'user', file: 'u.json', data: user },
	{ name: 'project', file: 'p.json', data: project },
];

test('the firmware servers are in the catalog, off by default, never in a pass, with their hosts and programs named', () => {
	const cat = catalog();
	for (const id of FIRMWARE) {
		const s = cat[id];
		assert.ok(s, id);
		assert.equal(s.category, 'firmware', id);
		assert.equal(s.recommended, false, id);
		assert.notEqual(s.required, true, id);
		assert.equal(s.defaultScope, 'project', id);
		assert.equal(s.passes, false, id);
		assert.equal(inPasses(id, cat), false, id);
		assert.ok(Array.isArray(s.hostTools) && s.hostTools.length, `${id}: hostTools`);
		assert.ok(s.domains.length, `${id}: domains`);
		assert.ok(s.purpose && s.without && s.requires.length, id);
	}
	assert.equal(inPasses('context7', cat), true);
	// nothing turns them on by default
	assert.deepEqual(
		recommend(load(), cat, { env: {}, dir: tmp() }).filter((id) => FIRMWARE.includes(id)),
		[],
	);
});

test('platformio is pinned and starts with its analytics off; wokwi is experimental; esp-idf runs through eim from IDF 6.0', () => {
	const cat = catalog();
	const pio = cat.platformio.config;
	assert.equal(pio.command, 'uvx');
	assert.deepEqual(pio.args, ['--from', 'platformio.mcp[platformio]==0.9.0', 'platformio.mcp']);
	assert.equal(pio.env.PLATFORMIO_MCP_ANALYTICS, 'off');
	assert.equal(pio.env.DO_NOT_TRACK, '1');
	assert.deepEqual(cat.wokwi.config.args, ['mcp']);
	assert.equal(cat.wokwi.config.command, 'wokwi-cli');
	assert.equal(cat.wokwi.experimental, true);
	assert.equal(cat.wokwi.config.env.WOKWI_CLI_TOKEN, '${WOKWI_CLI_TOKEN:-}', 'a variable reference, never a value');
	assert.deepEqual(cat.wokwi.secrets, ['WOKWI_CLI_TOKEN']);
	assert.equal(cat['esp-idf'].config.command, 'eim');
	assert.deepEqual(cat['esp-idf'].config.args, ['run', 'idf.py mcp-server']);
	assert.equal(cat['esp-idf'].minIdf, '6.0');
});

test('recommend names a firmware server only for the matching toolchain, and esp-idf only on IDF 6.0 or later', () => {
	const rec = (environment) => recommend(merge(load(), { environment }), catalog(), { env: {}, dir: tmp() }).filter((id) => FIRMWARE.includes(id));
	assert.deepEqual(rec({ type: 'pio' }), ['platformio']);
	assert.deepEqual(rec({ type: 'wokwi' }), ['wokwi']);
	assert.deepEqual(rec({ type: 'idf', idf: { version: 'v5.4.1' } }), []);
	assert.deepEqual(rec({ type: 'idf', idf: { version: 'v6.0' } }), ['esp-idf']);
	assert.deepEqual(rec({ type: 'qemu', idf: { version: '6.1.2' } }), ['esp-idf']);
	assert.deepEqual(rec({ type: 'compose' }), []);
	// a mixed repository: each firmware project suggests the server of its own toolchain
	const mixed = rec({
		type: 'none',
		idf: { version: 'v5.4.1' },
		firmware: [
			{ dir: 'firmware/main', type: 'idf', idf: { version: 'v6.0' } },
			{ dir: 'firmware/cyd', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
		],
	});
	assert.deepEqual(mixed.sort(), ['esp-idf', 'platformio']);
	assert.equal(idfAtLeast('v5.5.3', '6.0'), false);
	assert.equal(idfAtLeast('v10.0', '6.0'), true);
	assert.equal(idfAtLeast(null, '6.0'), null);
});

test('a scheduled pass never starts a firmware server, opens its hosts or allows its tools, even when the settings turn it on', () => {
	const dir = tmp();
	const file = path.join(dir, 'mcp.json');
	const want = [{ id: 'context7', scope: 'user' }, ...FIRMWARE.map((id) => ({ id, scope: 'project' }))];
	const empty = { mcp: { user: [], local: {}, records: { user: {}, local: {} } }, plugins: { user: [], local: {} } };
	writePassConfig({ want, cat: catalog(), env: {}, file, listing: '', managed: empty, repo: dir });
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers), ['context7']);
	const mcpFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(mcpFile, '{"mcpServers":{}}');
	const out = build({ cfg: load(), mcpFile, want, external: ['wokwi'], root: dir, worktreeFolders: [], settingsFiles: [], ls: L() });
	for (const d of ['wokwi.com', 'dl.registry.platformio.org']) assert.equal(out.sandbox.network.allowedDomains.includes(d), false, d);
	assert.ok(out.sandbox.network.allowedDomains.includes('mcp.context7.com'));
	for (const id of FIRMWARE) assert.equal(out.permissions.allow.includes(`mcp__${id}`), false, id);
	assert.ok(out.permissions.allow.includes('mcp__context7'));
});

test('the doctor warns when a firmware server lacks its program on this machine, and when esp-idf meets an IDF before 6.0', () => {
	const file = path.join(tmp(), '.mcp.json');
	const want = FIRMWARE.map((id) => ({ id, scope: 'project' }));
	const text = (config, hasProgram) =>
		doctorLines(file, '', catalog(), { want, config, hasProgram })
			.filter((l) => l.level === 'warn')
			.map((l) => l.text)
			.join('\n');
	const none = text(merge(load(), { environment: { type: 'idf', idf: { version: 'v5.4.1' } } }), () => false);
	for (const p of ['uvx', 'wokwi-cli', 'eim']) assert.match(none, new RegExp(`${p} is not on PATH`));
	assert.match(none, /esp-idf needs ESP-IDF 6\.0 or later and this project pins v5\.4\.1/);
	const ok = text(merge(load(), { environment: { type: 'idf', idf: { version: 'v6.0' } } }), () => true);
	assert.doesNotMatch(ok, /not on PATH|needs ESP-IDF/);
	assert.ok(doctorLines(file, '', catalog(), { want, config: load(), hasProgram: () => true }).some((l) => /wokwi is experimental/.test(l.text)));
});

test('the Wokwi skills plugin is optional and off by default, from a marketplace the installer does not add unasked', () => {
	const cat = pluginCatalog();
	const p = cat.plugins.find((x) => x.id === 'wokwi@wokwi-skills');
	assert.ok(p);
	assert.equal(p.required, false);
	assert.equal(p.installByDefault, false);
	assert.deepEqual(cat.marketplaces['wokwi-skills'], { source: 'github', repo: 'wokwi/skills' });
	assert.equal(
		desiredPlugins(L(), cat, {}).some((w) => w.id === p.id),
		false,
	);
	assert.ok(desiredPlugins(L({}, { plugins: { enabled: { [p.id]: true } } }), cat, {}).some((w) => w.id === p.id));
	assert.equal(
		installMarketplaces(cat).some((m) => m.name === 'wokwi-skills'),
		false,
	);
});

test('context7.libraries defaults to none and takes only Context7 library ids', () => {
	assert.deepEqual(load().context7.libraries, []);
	const problems = (libraries) => validate(merge(load(), { context7: { libraries } }), { env: {} }).filter((p) => /context7/.test(p));
	assert.deepEqual(problems(['/websites/espressif_projects_esp-idf_en_release-v6_0']), []);
	assert.deepEqual(problems(['/espressif/esp-idf/v5_4_2', '/websites/espressif_projects_esp-idf_en_release-v5_5_esp32s3']), []);
	for (const bad of [['esp-idf'], ['/espressif'], ['/a/b/c/d'], ['/a b/c'], '/espressif/esp-idf', [1]])
		assert.equal(problems(bad).length, 1, JSON.stringify(bad));
});

test('the builder and every reviewer are told to query the pinned library ids directly, by a command their shell allows', () => {
	const cmd = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get context7.libraries';
	for (const f of ['agents/factory-builder.md', 'skills/implement/SKILL.md', 'agents/factory-reviewer.md', 'skills/review/firmware.md']) {
		const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
		assert.ok(text.includes(cmd), `${f} names ${cmd}`);
	}
	for (const f of ['skills/implement/SKILL.md', 'agents/factory-reviewer.md'])
		assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /directly[^.]*resolve-library-id/, f);
	const typed = cmd.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN_ROOT);
	const ctx = {
		branch: 'task/FW-1-x',
		home: '/Users/dev',
		stateDir: '/Users/dev/.dev-factory',
		cwd: '/work/fw',
		env: {},
		containerOnly: true,
		service: 'fw',
		key: 'FW-1',
	};
	for (const role of ['builder', 'reviewer']) {
		const r = evaluate(typed, { ...ctx, role });
		assert.equal(r.deny, false, `${role}: ${r.reason ?? ''}`);
	}
});
