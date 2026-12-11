import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMANDS, resolve } from '../scripts/cli.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every CLI usage line ends in exit 3 and an error on stderr, so "main() ran" is observable without side effects.
const CLIS = ['bin/qa.mjs', 'scripts/run-context.mjs', 'scripts/run-record.mjs', 'scripts/frontier.mjs', 'scripts/config.mjs'];
const ran = (file) => spawnSync('node', [file], { encoding: 'utf8', env: { ...process.env, DF_STATE_DIR: os.tmpdir() } });

function layouts() {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-entry-'));
	const spaced = path.join(base, 'with space', 'dev-factory');
	fs.mkdirSync(path.dirname(spaced), { recursive: true });
	fs.cpSync(ROOT, spaced, { recursive: true, filter: (p) => !/\/(test|node_modules)(\/|$)/.test(p) });
	const link = path.join(base, 'link');
	fs.symlinkSync(ROOT, link);
	const spacedLink = path.join(base, 'with space', 'link');
	fs.symlinkSync(ROOT, spacedLink);
	return { plain: ROOT, spaced, link, spacedLink };
}

test('every CLI runs its main() from a plain, symlinked or space-containing path, and from a relative one', () => {
	for (const [name, dir] of Object.entries(layouts())) {
		for (const cli of CLIS) {
			const r = ran(path.join(dir, cli));
			assert.notEqual(r.status, 0, `${name} ${cli}: main() did not run (exit 0, no usage)`);
			assert.match(r.stderr, /usage|no value|qa:/i, `${name} ${cli}`);
		}
	}
	for (const cli of CLIS) {
		const r = spawnSync('node', [path.join('dev-factory', cli)], {
			cwd: path.join(ROOT, '..'),
			encoding: 'utf8',
			env: { ...process.env, DF_STATE_DIR: os.tmpdir() },
		});
		assert.notEqual(r.status, 0, `relative ${cli}`);
	}
});

test('importing a CLI module does not run its main()', async () => {
	const r = spawnSync('node', ['-e', `import('${path.join(ROOT, 'scripts/config.mjs')}').then(() => console.log('imported'))`], {
		encoding: 'utf8',
	});
	assert.equal(r.stdout.trim(), 'imported');
	assert.equal(r.stderr, '');
});

test('dev-factory jira-mcp resolves to the Jira token server, passing its arguments on', () => {
	const r = resolve(['jira-mcp', '--x']);
	assert.equal(r.cmd, 'node');
	assert.equal(r.args[0], path.join(ROOT, 'scripts/jira-mcp.mjs'));
	assert.deepEqual(r.args.slice(1), ['--x']);
});

test('dev-factory plugins resolves to the companion plugin sync, passing its arguments on', () => {
	const r = resolve(['plugins', 'sync', '--dry-run']);
	assert.equal(r.cmd, 'node');
	assert.equal(r.args[0], path.join(ROOT, 'scripts/plugins.mjs'));
	assert.deepEqual(r.args.slice(1), ['sync', '--dry-run']);
});

test('dev-factory settings resolves to the settings page, passing its arguments on', () => {
	const r = resolve(['settings', 'set', 'sentry', 'on']);
	assert.equal(r.cmd, 'node');
	assert.equal(r.args[0], path.join(ROOT, 'scripts/settings.mjs'));
	assert.deepEqual(r.args.slice(1), ['set', 'sentry', 'on']);
});

test('dev-factory migrate resolves to the project-folder migration, with its fixed argument first', () => {
	const r = resolve(['migrate', '--apply']);
	assert.equal(r.cmd, 'node');
	assert.equal(r.args[0], path.join(ROOT, 'scripts/project-dir.mjs'));
	assert.deepEqual(r.args.slice(1), ['migrate', '--apply']);
	assert.deepEqual(resolve(['migrate']).args.slice(1), ['migrate']);
});

// `update --help` used to update, because the script ignored a word it did not know.
test('--help after a command prints its line and runs nothing', () => {
	for (const name of Object.keys(COMMANDS))
		for (const flag of ['--help', '-h']) {
			const r = resolve([name, flag]);
			assert.equal(r.cmd, undefined, `${name} ${flag} runs something`);
			assert.match(r.print, new RegExp(`dev-factory .*${name}`), `${name} ${flag}`);
		}
	assert.match(resolve(['update', '--help']).print, /update \[--check\]/);
	assert.ok(resolve(['update', '--check']).cmd, 'another option still runs the command');

	const r = spawnSync('node', [path.join(ROOT, 'scripts/cli.mjs'), 'update', '--help'], { encoding: 'utf8' });
	assert.equal(r.status, 0);
	assert.match(r.stdout, /^ *dev-factory update/);
});

test('update refuses an argument it does not know, before it changes anything', () => {
	for (const arg of ['--help', '--chekc']) {
		const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/update.mjs'), arg], {
			encoding: 'utf8',
			env: { ...process.env, PATH: '/nonexistent' },
		});
		assert.equal(r.status, 3, `${arg}: ${r.stderr || r.error}`);
		assert.match(r.stderr, /usage: update\.mjs \[--check\]/);
	}
});
