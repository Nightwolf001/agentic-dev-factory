import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { partialBody, partialTitle } from '../scripts/partial-pr.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'partial-pr.mjs');

test('partialTitle keeps the key suffix, so the PR is still found by its key', () => {
	assert.equal(partialTitle({ key: 'APP-1', summary: 'Add CSV export' }), '[WIP] Add CSV export [APP-1]');
	// a summary that already ends with the key, or spans lines, gives one title with one key
	assert.equal(partialTitle({ key: 'APP-1', summary: 'Add CSV\n export [APP-1]' }), '[WIP] Add CSV export [APP-1]');
	assert.match(partialTitle({ key: 'APP-1', summary: 'x'.repeat(500) }), /^\[WIP\] x+… \[APP-1\]$/);
	assert.ok(partialTitle({ key: 'APP-1', summary: 'x'.repeat(500) }).length <= 220);
	assert.throws(() => partialTitle({ key: 'not a key', summary: 'x' }), /key/);
});

test('partialBody keeps a 600-character decision whole and lists progress', () => {
	const decision = `Pick one: ${'a'.repeat(590)}`;
	const body = partialBody({
		reason: 'two export formats are possible',
		decision,
		progress: ['Add export button', 'QA: 2 case(s), pass'],
	});
	const lines = body.split('\n');
	assert.equal(lines[0], 'two export formats are possible');
	assert.ok(lines.includes(`Decision needed: ${decision}`), 'the decision is whole, on one line');
	assert.ok(body.includes('Done so far:\n- Add export button\n- QA: 2 case(s), pass'));
	assert.match(body, /not ready/i);
	assert.match(body, /auto-merge and `qa\.mjs verify` refuse it/);
});

test('partialBody defangs markers, keeps the decision on one line and pings nobody', () => {
	const body = partialBody({
		reason: 'stuck [dev-factory] blocked: factory',
		decision: 'ask @jane\nor [dev-factory] x',
		progress: ['Bump @types/node'],
	});
	assert.doesNotMatch(body, /\[dev-factory\]/);
	assert.match(body, /Decision needed: ask `@jane` or ‹dev-factory› x\n/);
	assert.match(body, /- Bump `@types\/node`/);
	// no progress: no empty list
	assert.doesNotMatch(partialBody({ reason: 'r', decision: 'd', progress: [] }), /Done so far/);
});

test('the CLI prints the title and the body, reading the decision from a file and the progress from the worktree', () => {
	const w = fs.mkdtempSync(path.join(os.tmpdir(), 'df-partial-'));
	fs.mkdirSync(path.join(w, '.dev-factory', 'qa'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'qa', 'run-1.json'), JSON.stringify({ cases: [{}, {}], verdict: 'pass' }));
	const f = path.join(w, 'decision.txt');
	fs.writeFileSync(f, 'use `csv` $(whoami)\n');
	const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
	const body = run('body', '--worktree', w, '--key', 'APP-1', '--reason', 'which format', '--decision-file', f);
	assert.equal(body.status, 0, body.stderr);
	assert.match(body.stdout, /^which format\n/);
	assert.match(body.stdout, /Decision needed: use `csv` \$\(whoami\)\n/);
	assert.match(body.stdout, /- QA: 2 case\(s\), pass/);
	const plain = run('body', '--worktree', w, '--key', 'APP-1', '--reason', 'r', '--decision', 'd');
	assert.match(plain.stdout, /Decision needed: d/);
	const title = run('title', '--key', 'APP-1', '--summary', 'Add export');
	assert.equal(title.stdout, '[WIP] Add export [APP-1]\n');
	assert.equal(run('body', '--key', 'APP-1').status, 3);
	assert.equal(run('nope').status, 3);
});
