import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load } from '../scripts/config.mjs';
import { build } from '../scripts/factory-settings.mjs';

// What the settings file a scheduled pass runs with guarantees, whatever the person's own Claude settings hold. The pass passes
// that file as --settings, and Claude merges it over the user layer, so a key the file leaves out is the user's answer.
const L = (user = {}, project = {}) => [
	{ name: 'defaults', file: 'config.json', data: {} },
	{ name: 'user', file: 'u.json', data: user },
	{ name: 'project', file: 'p.json', data: project },
];

const generated = ({ settingsFiles = [] } = {}) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pass-settings-'));
	const mcpFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(mcpFile, '{"mcpServers":{}}');
	return build({ cfg: load(), mcpFile, want: [], settingsFiles, ls: L() });
};

const userSettings = (doc) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-claude-settings-'));
	const file = path.join(dir, 'settings.json');
	fs.writeFileSync(file, JSON.stringify(doc));
	return file;
};

test('the generated pass settings turn fast mode off', () => {
	assert.equal(generated().fastMode, false);
});

test('fast mode stays off even when the user settings turn it on', () => {
	assert.equal(generated({ settingsFiles: [userSettings({ fastMode: true, enabledPlugins: {} })] }).fastMode, false);
});
