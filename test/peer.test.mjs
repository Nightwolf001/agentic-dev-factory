import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PEER_STAGES, peerPrompts } from '../scripts/peer-lib.mjs';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(PLUGIN, 'scripts', 'peer-lib.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const withPeer = (peer) => ({ review: { peer } });
function promptsIn(dir, names = PEER_STAGES) {
	fs.mkdirSync(dir, { recursive: true });
	for (const n of names) fs.writeFileSync(path.join(dir, `${n}.md`), `# ${n}\n`);
}

test('the peer stages are find, verify and recheck, in that order', () => {
	assert.deepEqual(PEER_STAGES, ['find', 'verify', 'recheck']);
});

test("with promptsFrom null the plugin's three prompts are used", () => {
	const root = tmp('df-peer-');
	for (const config of [withPeer({ enabled: true, promptsFrom: null }), withPeer({ enabled: true }), {}]) {
		const r = peerPrompts({ config, root, pluginRoot: PLUGIN });
		assert.equal(r.ok, true, r.reason);
		assert.equal(r.dir, path.join(PLUGIN, 'skills', 'review', 'peer'));
		for (const s of PEER_STAGES) {
			assert.equal(r.files[s], path.join(r.dir, `${s}.md`));
			assert.ok(fs.readFileSync(r.files[s], 'utf8').length > 200, `${s}.md is a real prompt`);
		}
	}
});

test('a repository folder with all three files is used', () => {
	const root = tmp('df-peer-');
	promptsIn(path.join(root, 'review', 'peer'));
	const r = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: 'review/peer' }), root, pluginRoot: PLUGIN });
	assert.equal(r.ok, true, r.reason);
	assert.equal(r.dir, path.join(fs.realpathSync(root), 'review', 'peer'));
	assert.equal(r.files.verify, path.join(r.dir, 'verify.md'));
});

test('a missing verify.md gives ok:false naming verify.md', () => {
	const root = tmp('df-peer-');
	promptsIn(path.join(root, 'prompts'), ['find', 'recheck']);
	const r = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: 'prompts' }), root, pluginRoot: PLUGIN });
	assert.equal(r.ok, false);
	assert.match(r.reason, /verify\.md/);
	const none = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: 'nowhere' }), root, pluginRoot: PLUGIN });
	assert.equal(none.ok, false);
	assert.match(none.reason, /nowhere/);
});

test('promptsFrom with .. or an absolute path gives ok:false and reads nothing outside the repository', () => {
	const parent = tmp('df-peer-parent-');
	const root = path.join(parent, 'repo');
	fs.mkdirSync(root);
	promptsIn(path.join(parent, 'outside'));
	for (const bad of ['../outside', 'a/../../outside', path.join(parent, 'outside'), '', 3, ['x']]) {
		const r = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: bad }), root, pluginRoot: PLUGIN });
		assert.equal(r.ok, false, JSON.stringify(bad));
		assert.match(r.reason, /review\.peer\.promptsFrom/, JSON.stringify(bad));
		assert.equal(r.files, undefined);
	}
	// a link inside the repository that leads out of it is outside too
	fs.symlinkSync(path.join(parent, 'outside'), path.join(root, 'linked'));
	const linked = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: 'linked' }), root, pluginRoot: PLUGIN });
	assert.equal(linked.ok, false);
	assert.match(linked.reason, /outside the repository/);
	// so is one stage file linked out of an inside folder
	promptsIn(path.join(root, 'p'), ['find', 'recheck']);
	fs.symlinkSync(path.join(parent, 'outside', 'verify.md'), path.join(root, 'p', 'verify.md'));
	const file = peerPrompts({ config: withPeer({ enabled: true, promptsFrom: 'p' }), root, pluginRoot: PLUGIN });
	assert.equal(file.ok, false);
	assert.match(file.reason, /verify\.md/);
});

test('the CLI prints the object and exits 0 when ok, 1 otherwise', () => {
	const root = tmp('df-peer-');
	fs.mkdirSync(path.join(root, '.devfactory'));
	const run = () => spawnSync('node', [LIB, 'prompts', '--worktree', root], { encoding: 'utf8', cwd: root });
	let r = run();
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(r.stdout).ok, true);
	fs.writeFileSync(path.join(root, '.devfactory', 'config.json'), JSON.stringify(withPeer({ enabled: true, promptsFrom: '../x' })));
	r = run();
	assert.equal(r.status, 1);
	assert.equal(JSON.parse(r.stdout).ok, false);
	assert.equal(spawnSync('node', [LIB, 'nope'], { encoding: 'utf8' }).status, 3);
});
