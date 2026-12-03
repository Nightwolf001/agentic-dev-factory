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

test('title reads the summary from a file, so the task title never passes through a shell', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-partial-title-'));
	const f = path.join(dir, 'summary.txt');
	fs.writeFileSync(f, 'Fix `$(whoami)` "quotes"\n');
	const r = spawnSync(process.execPath, [SCRIPT, 'title', '--key', 'APP-1', '--summary-file', f], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, '[WIP] Fix `$(whoami)` "quotes" [APP-1]\n');
});

test('openPartial runs one gh pr create --draft with the title and body from files, and retries without a missing label', async () => {
	const { openPartial } = await import('../scripts/partial-pr.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-partial-open-'));
	const title = path.join(dir, 't.txt');
	const body = path.join(dir, 'b.md');
	fs.writeFileSync(title, '[WIP] Add export [APP-1]\n');
	fs.writeFileSync(body, 'body');
	const calls = [];
	const ok = (argv) => (calls.push(argv), 'https://github.com/o/r/pull/9\n');
	const r = openPartial({ base: 'main', head: 'feat/APP-1-x', titleFile: title, bodyFile: body, label: 'factory-wip' }, { gh: ok });
	assert.deepEqual(r, { url: 'https://github.com/o/r/pull/9', labelled: true });
	assert.deepEqual(calls[0], [
		'pr',
		'create',
		'--draft',
		'--base',
		'main',
		'--head',
		'feat/APP-1-x',
		'--title',
		'[WIP] Add export [APP-1]',
		'--body-file',
		body,
		'--label',
		'factory-wip',
	]);
	// a label that does not exist: opened again without it, and said so
	const tries = [];
	const noLabel = (argv) => {
		tries.push(argv);
		if (argv.includes('--label')) throw Object.assign(new Error('failed'), { stderr: "could not add label: 'factory-wip' not found" });
		return 'https://github.com/o/r/pull/10\n';
	};
	assert.deepEqual(openPartial({ base: 'main', head: 'b', titleFile: title, bodyFile: body, label: 'factory-wip' }, { gh: noLabel }), {
		url: 'https://github.com/o/r/pull/10',
		labelled: false,
	});
	assert.equal(tries.length, 2);
	// any other failure is reported, not swallowed
	const broken = () => {
		throw Object.assign(new Error('failed'), { stderr: 'a pull request already exists' });
	};
	assert.throws(() => openPartial({ base: 'main', head: 'b', titleFile: title, bodyFile: body, label: 'x' }, { gh: broken }), /already exists/);
	// a title that is not a WIP title is refused before gh runs
	fs.writeFileSync(title, 'Add export [APP-1]');
	assert.throws(() => openPartial({ base: 'main', head: 'b', titleFile: title, bodyFile: body }, { gh: ok }), /\[WIP\]/);
});

test('the open CLI reports a failure with exit 1 and a message', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-partial-cli-'));
	const r = spawnSync(
		process.execPath,
		[SCRIPT, 'open', '--base', 'main', '--head', 'b', '--title-file', path.join(dir, 'none'), '--body-file', path.join(dir, 'none')],
		{
			encoding: 'utf8',
			env: { ...process.env, PATH: '/nonexistent' },
		},
	);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /^partial-pr: /);
	assert.equal(spawnSync(process.execPath, [SCRIPT, 'open', '--base', 'main'], { encoding: 'utf8' }).status, 3);
});
