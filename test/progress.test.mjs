import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { progressLines } from '../scripts/progress-lib.mjs';

// No person's git settings (hooks, signing) can change a result here.
Object.assign(process.env, {
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 't',
	GIT_AUTHOR_EMAIL: 't@example.com',
	GIT_COMMITTER_NAME: 't',
	GIT_COMMITTER_EMAIL: 't@example.com',
});

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'progress-lib.mjs');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

function repo(commits = []) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-progress-'));
	g(root, 'init', '-q', '-b', 'develop');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	commits.forEach((subject, i) => {
		fs.writeFileSync(path.join(root, `f${i}.txt`), subject);
		g(root, 'add', '-A');
		g(root, 'commit', '-qm', subject);
	});
	return root;
}

const write = (root, rel, obj) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), JSON.stringify(obj));
};

test('progressLines reads commits and the QA verdict from a temp repo', () => {
	const root = repo(['Add the export button [APP-1]', 'Cover the empty list [APP-1]']);
	write(root, '.dev-factory/qa/run-1.json', { run: 1, key: 'APP-1', cases: [{ status: 'fail' }], verdict: 'fail' });
	write(root, '.dev-factory/qa/run-2.json', { run: 2, key: 'APP-1', cases: [{ status: 'pass' }, { status: 'pass' }], verdict: 'pass' });
	write(root, '.dev-factory/qa/run-10.json', {
		run: 10,
		key: 'APP-1',
		cases: [{ status: 'pass' }, { status: null }, { status: null }],
		verdict: null,
	});
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), [
		'Cover the empty list [APP-1]',
		'Add the export button [APP-1]',
		'QA: 3 case(s), open',
	]);
});

test('at most five commit subjects, newest first', () => {
	const root = repo(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), ['c7', 'c6', 'c5', 'c4', 'c3']);
});

test('the review states come from the newest record of each axis', () => {
	const root = repo(['c1']);
	const counts = (critical, high) => ({ critical, high, medium: 0, low: 0 });
	write(root, '.dev-factory/review/aaa-spec.json', { axis: 'spec', counts: counts(1, 0), at: '2026-01-01T00:00:00Z' });
	write(root, '.dev-factory/review/bbb-spec.json', { axis: 'spec', counts: counts(0, 0), at: '2026-01-02T00:00:00Z' });
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), ['c1', 'Review: spec clean, standards not recorded']);
	write(root, '.dev-factory/review/bbb-standards.json', { axis: 'standards', counts: counts(0, 2), at: '2026-01-02T01:00:00Z' });
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), ['c1', 'Review: spec clean, standards 2 Critical or High open']);
});

test('an empty list when nothing exists, and when the worktree or base cannot be read', () => {
	assert.deepEqual(progressLines({ worktree: repo(), base: 'origin/develop' }), []);
	assert.deepEqual(progressLines({ worktree: repo(['c1']), base: 'origin/no-such-branch' }), []);
	assert.deepEqual(progressLines({ worktree: path.join(os.tmpdir(), 'df-progress-missing'), base: 'origin/develop' }), []);
	const root = repo();
	fs.mkdirSync(path.join(root, '.dev-factory', 'qa'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory', 'qa', 'run-1.json'), '{ not json');
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), [], 'a broken run record is skipped');
});

// A verdict from an older head says nothing about what the branch holds now.
test('the QA verdict is reported only for a run at HEAD; a run record without a head is taken as it is', () => {
	const root = repo(['c1']);
	const head = g(root, 'rev-parse', 'HEAD');
	write(root, '.dev-factory/qa/run-1.json', { run: 1, head, cases: [{ status: 'pass' }], verdict: 'pass' });
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), ['c1', 'QA: 1 case(s), pass']);
	write(root, '.dev-factory/qa/run-2.json', { run: 2, head: 'f'.repeat(40), cases: [{ status: 'pass' }], verdict: 'pass' });
	assert.deepEqual(progressLines({ worktree: root, base: 'origin/develop' }), ['c1', 'QA: not run at this head']);
});

test('a base that looks like an option is a revision to git log, never an option', () => {
	const root = repo(['c1']);
	const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-progress-out-')), 'written');
	assert.deepEqual(progressLines({ worktree: root, base: `--output=${out}` }), []);
	assert.equal(fs.existsSync(`${out}..HEAD`), false, 'git log did not take --output');
});

test('the CLI prints one line each, ready for --progress-file', () => {
	const root = repo(['c1']);
	const r = spawnSync(process.execPath, [SCRIPT, '--worktree', root, '--base', 'origin/develop'], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, 'c1\n');
	assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 3);
});
