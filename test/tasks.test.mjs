import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge } from '../scripts/config.mjs';
import { NOT_MINE } from '../scripts/sources/notion.mjs';
import { statusBody } from '../scripts/status-lib.mjs';
import { run } from '../scripts/tasks.mjs';

const SCRIPT = new URL('../scripts/tasks.mjs', import.meta.url).pathname;

function repo(config = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-tasks-'));
	fs.writeFileSync(path.join(root, 'dev-factory.config.json'), JSON.stringify(config));
	const cli = (...args) => spawnSync('node', [SCRIPT, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, DF_STATE_DIR: root } });
	const file = (name, text) => (fs.writeFileSync(path.join(root, name), text), path.join(root, name));
	return { root, cli, file };
}

test('the CLI drives a local plan end to end: init, create with blockers, list, claim, comment, block, finish', () => {
	const { cli, file, root } = repo();
	assert.equal(cli('init').status, 0);
	const body = file('b.md', '## Summary\nx\n\n## Acceptance criteria\n- works\n');
	const one = JSON.parse(cli('create', '--title', 'First slice', '--file', body, '--type', 'story').stdout);
	assert.equal(one.key, 'TASK-1');
	const two = JSON.parse(cli('create', '--title', 'Second slice', '--file', body, '--blocked-by', 'TASK-1', '--parent', 'TASK-1').stdout);
	assert.equal(two.key, 'TASK-2');
	assert.ok(fs.existsSync(path.join(root, '.factory/tasks')));

	const ready = JSON.parse(cli('list', '--state', 'ready').stdout);
	assert.deepEqual(
		ready.map((t) => t.key),
		['TASK-1', 'TASK-2'],
	);
	assert.equal(ready[1].blockedBy[0].done, false);

	assert.equal(cli('set-state', 'TASK-1', 'inProgress').status, 0);
	const note = file('c.txt', '[dev-factory] phase: claim started run=1');
	assert.equal(cli('comment', 'TASK-1', '--file', note).status, 0);
	assert.match(JSON.parse(cli('get', 'TASK-1').stdout).comments[0], /phase: claim started/);

	assert.equal(cli('block', 'TASK-1', '--reason', 'needs acceptance criteria', '--decision', 'add some').status, 0);
	const blocked = JSON.parse(cli('get', 'TASK-1').stdout);
	assert.equal(blocked.state, 'ready');
	assert.ok(blocked.labels.includes('factory-blocked'));
	assert.match(blocked.comments.at(-1), /needs acceptance criteria\nDecision needed: add some/);
	assert.match(blocked.comments.at(-1), /\[dev-factory\] blocked: question$/, 'a question: the marker line is last');
	assert.ok(blocked.labels.includes('factory-question'));
	assert.deepEqual(
		JSON.parse(cli('list', '--state', 'ready').stdout).map((t) => t.key),
		['TASK-2'],
		'a blocked task leaves the queue',
	);
	assert.deepEqual(
		JSON.parse(cli('list', '--label', 'factory-blocked', '--updated-within-minutes', '60').stdout).map((t) => t.key),
		['TASK-1'],
	);

	assert.equal(cli('label', 'TASK-1', '--remove', 'factory-blocked').status, 0);
	cli('set-state', 'TASK-1', 'done');
	assert.equal(JSON.parse(cli('get', 'TASK-2').stdout).blockedBy[0].done, true);
});

test('the CLI refuses states it does not know and tells a Jira or Notion user where writes go', () => {
	const { cli } = repo();
	const bad = cli('set-state', 'TASK-1', 'finished');
	assert.equal(bad.status, 3);
	const jira = repo({ tasks: { source: 'jira' }, sources: { jira: { site: 's', cloudId: 'c', projects: ['APP'] } } });
	const r = jira.cli('set-state', 'APP-1', 'inProgress');
	assert.equal(r.status, 4);
	assert.match(r.stderr, /skills\/task-source\/jira\.md/);
});

test('run() takes an injected source, so any adapter can be exercised without a tracker', async () => {
	const cfg = merge(load(), { tasks: { source: 'jira' } });
	const calls = [];
	const source = { list: async (f) => (calls.push(f), []), setState: async (k, s) => calls.push([k, s]) };
	assert.deepEqual(await run(['list', '--state', 'ready'], { cfg, source }), []);
	await run(['set-state', 'APP-1', 'inReview'], { cfg, source });
	assert.deepEqual(calls[1], ['APP-1', 'inReview']);
});

// ---- LINK: where the work is ----

import { branchUrl } from '../scripts/tasks.mjs';

test('a branch given by name becomes its GitHub URL; a URL is kept', async () => {
	const resolve = async () => 'https://github.com/o/r/';
	assert.equal(await branchUrl('feature/TASK-1-x', resolve), 'https://github.com/o/r/tree/feature/TASK-1-x');
	assert.equal(await branchUrl('https://github.com/o/r/tree/b', resolve), 'https://github.com/o/r/tree/b');
});

test('local: link records the branch, PR and verdict in the task file and keeps a copy of the screenshots beside the tasks', () => {
	const { cli, file, root } = repo();
	cli('init');
	const body = file('b.md', '## Acceptance criteria\n- works\n');
	cli('create', '--title', 'Slice', '--file', body);
	const a = file('login.png', 'png-a');
	const b = file('arm.png', 'png-b');
	const r = cli(
		'link',
		'TASK-1',
		'--branch',
		'https://github.com/o/r/tree/feature/TASK-1-slice',
		'--pr',
		'https://github.com/o/r/pull/7',
		'--qa-verdict',
		'pass',
		'--evidence',
		`${a},${b}`,
	);
	assert.equal(r.status, 0, r.stderr);
	const text = fs.readFileSync(
		path.join(
			root,
			'.factory/tasks',
			fs.readdirSync(path.join(root, '.factory/tasks')).find((f) => f.endsWith('.md')),
		),
		'utf8',
	);
	assert.match(text, /^branch: https:\/\/github\.com\/o\/r\/tree\/feature\/TASK-1-slice$/m);
	assert.match(text, /^pr: https:\/\/github\.com\/o\/r\/pull\/7$/m);
	assert.match(text, /^qaVerdict: pass$/m);
	assert.match(text, /^evidence: \[evidence\/TASK-1\/login\.png, evidence\/TASK-1\/arm\.png\]$/m);
	assert.equal(fs.readFileSync(path.join(root, '.factory/tasks/evidence/TASK-1/arm.png'), 'utf8'), 'png-b');
	// the file still reads as a task
	assert.deepEqual(
		JSON.parse(cli('list', '--state', 'ready').stdout).map((t) => t.key),
		['TASK-1'],
	);
});

test('github: link is one comment that points at the branch and the PR; nothing when there is nothing to say', async () => {
	const calls = [];
	const gh = (args, input) => (calls.push({ args, input }), '');
	const { githubSource } = await import('../scripts/sources/github.mjs');
	const { merge, load } = await import('../scripts/config.mjs');
	const src = githubSource(merge(load(), { tasks: { source: 'github' } }), { env: {}, gh });
	await src.link('GH-12', { branch: 'https://github.com/o/r/tree/b', pr: 'https://github.com/o/r/pull/7', qaVerdict: 'pass' });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].args.slice(0, 3), ['issue', 'comment', '12']);
	assert.equal(calls[0].input, '[dev-factory] links: branch https://github.com/o/r/tree/b, PR https://github.com/o/r/pull/7, QA pass');
	await src.link('GH-12', {});
	assert.equal(calls.length, 1);
});

test('link is a tracker write: refused to factory agents, and Jira sends the caller to its MCP server', () => {
	const jira = repo({ tasks: { source: 'jira' }, sources: { jira: { site: 's', cloudId: 'c', projects: ['APP'] } } });
	const r = jira.cli('link', 'APP-1', '--pr', 'https://x/pull/1');
	assert.equal(r.status, 4);
	assert.match(r.stderr, /skills\/task-source\/jira\.md/);
});

// ---- credentials, questions, labels ----

test('listing a source that needs credentials fails with 21 instead of answering an empty queue', () => {
	for (const [source, extra] of [
		['jira', { jira: { site: 's', cloudId: 'c', projects: ['APP'] } }],
		['notion', { notion: { databaseId: 'd' } }],
	]) {
		const r = repo({ tasks: { source }, sources: extra });
		const env = { ...process.env, DF_STATE_DIR: r.root, JIRA_EMAIL: '', JIRA_API_TOKEN: '', NOTION_TOKEN: '' };
		const out = spawnSync('node', [SCRIPT, 'list', '--state', 'ready'], { cwd: r.root, encoding: 'utf8', env });
		assert.equal(out.status, 21, source);
		assert.match(out.stderr, /cannot list .* tasks: no .* (token|Token)/i);
		assert.equal(out.stdout, '', 'no empty list on stdout for a script to take as "no work"');
	}
	// an injected source (a test, an adapter) is not asked for credentials, and local and github need none
	assert.doesNotMatch(repo().cli('list', '--state', 'ready').stderr, /cannot list/);
});

test('a question block carries the question label, a factory block does not, and unblock removes both', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	cli('create', '--title', 'B', '--file', file('b2.md', '## Acceptance criteria\n- works\n'));
	assert.equal(
		cli('block', 'TASK-1', '--reason', 'two formats', '--decision', 'which one', '--assignee', '@jane', '--reporter', '@omar').status,
		0,
	);
	const q = JSON.parse(cli('get', 'TASK-1').stdout);
	assert.ok(q.labels.includes('factory-blocked') && q.labels.includes('factory-question'));
	assert.match(q.comments.at(-1), /@jane @omar/);
	assert.match(q.comments.at(-1), /\[dev-factory\] blocked: question$/);
	assert.equal(cli('block', 'TASK-2', '--reason', 'environment would not start', '--decision', 'fix the stack', '--kind', 'factory').status, 0);
	const f = JSON.parse(cli('get', 'TASK-2').stdout);
	assert.ok(f.labels.includes('factory-blocked'));
	assert.ok(!f.labels.includes('factory-question'), 'a failure is not a question');
	assert.match(f.comments.at(-1), /\[dev-factory\] blocked: factory$/);
	// the breaker counts the failures, not the questions
	const breaker = JSON.parse(cli('list', '--label', 'factory-blocked', '--not-label', 'factory-question', '--updated-within-minutes', '60').stdout);
	assert.deepEqual(
		breaker.map((t) => t.key),
		['TASK-2'],
	);
	// done tasks with a leftover label are found and cleared
	cli('set-state', 'TASK-1', 'done');
	assert.deepEqual(
		JSON.parse(cli('list', '--label', 'factory-blocked', '--not-state', 'inReview').stdout)
			.map((t) => t.key)
			.sort(),
		['TASK-1', 'TASK-2'],
	);
	assert.deepEqual(
		JSON.parse(cli('list', '--label', 'factory-blocked', '--not-state', 'done').stdout).map((t) => t.key),
		['TASK-2'],
		'the breaker leaves Done tickets out',
	);
	const un = JSON.parse(cli('unblock', 'TASK-1').stdout);
	assert.deepEqual(un.removed.sort(), ['factory-blocked', 'factory-question']);
	assert.deepEqual(
		JSON.parse(cli('get', 'TASK-1').stdout).labels.filter((l) => l.startsWith('factory-')),
		[],
	);
});

test('unblock leaves the confirm label: only a person removes it', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('a.md', '## Summary\nno criteria\n'));
	assert.equal(cli('label', 'TASK-1', '--add', 'factory-confirm').status, 0);
	assert.equal(cli('block', 'TASK-1', '--reason', 'which format', '--decision', 'csv or tsv').status, 0);
	const un = JSON.parse(cli('unblock', 'TASK-1').stdout);
	assert.ok(!un.removed.includes('factory-confirm'));
	assert.deepEqual(
		JSON.parse(cli('get', 'TASK-1').stdout).labels.filter((l) => l.startsWith('factory-')),
		['factory-confirm'],
	);
});

test('tasks block passes reason and decision as headline and ask, and adds the progress file under Done so far', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const decision = `Edit the description: ${'add a measurable acceptance criterion '.repeat(12).trim()}, then reply here.`;
	assert.ok(decision.length > 280);
	const progress = file('progress.txt', 'Add the export button [TASK-1]\nQA: 1 case(s), pass\n');
	const r = cli('block', 'TASK-1', '--reason', 'needs acceptance criteria', '--decision', decision, '--progress-file', progress);
	assert.equal(r.status, 0, r.stderr);
	const c = JSON.parse(cli('get', 'TASK-1').stdout).comments.at(-1);
	assert.ok(c.includes(`needs acceptance criteria\nDecision needed: ${decision}\n`), c);
	assert.match(c, /\n\nDone so far:\n- Add the export button \[TASK-1\]\n- QA: 1 case\(s\), pass\n\n\[dev-factory\] blocked: question$/);
});

// A decision that quotes an agent can hold backticks and $(...), which a shell would run: a file carries it as it is.
test('tasks block reads the decision from --decision-file, verbatim', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const decision = 'pick `a` or $(b), "c"';
	const r = cli('block', 'TASK-1', '--reason', 'two ways', '--decision-file', file('d.txt', `${decision}\n`));
	assert.equal(r.status, 0, r.stderr);
	assert.ok(JSON.parse(cli('get', 'TASK-1').stdout).comments.at(-1).includes(`two ways\nDecision needed: ${decision}\n`));
	const both = cli('block', 'TASK-1', '--reason', 'r', '--decision', 'x', '--decision-file', file('d2.txt', 'y'));
	assert.equal(both.status, 3, both.stderr);
});

// A label without its comment tells the person nothing: everything that can fail is read before the first label goes on.
test('tasks block changes nothing when the progress or decision file cannot be read', () => {
	const { cli, file, root } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	cli('set-state', 'TASK-1', 'inProgress');
	const before = JSON.parse(cli('get', 'TASK-1').stdout);
	const r = cli('block', 'TASK-1', '--reason', 'stuck', '--decision', 'x', '--progress-file', path.join(root, 'missing.txt'));
	assert.notEqual(r.status, 0);
	const after = JSON.parse(cli('get', 'TASK-1').stdout);
	assert.deepEqual(after.labels, before.labels, 'no label was added');
	assert.equal(after.state, 'inProgress');
	assert.deepEqual(after.comments, before.comments);
	const d = cli('block', 'TASK-1', '--reason', 'stuck', '--decision-file', path.join(root, 'missing.txt'));
	assert.notEqual(d.status, 0);
	assert.deepEqual(JSON.parse(cli('get', 'TASK-1').stdout).labels, before.labels);
});

test('tasks block without --reason still blocks, with the headline "blocked"', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const r = cli('block', 'TASK-1', '--decision', 'which one');
	assert.equal(r.status, 0, r.stderr);
	const t = JSON.parse(cli('get', 'TASK-1').stdout);
	assert.ok(t.labels.includes('factory-blocked'));
	assert.match(t.comments.at(-1), /(^| )blocked\nDecision needed: which one\n/m);
});

test('comments reads the activity of a task through the CLI, and a source without them says where to look', async () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	cli('comment', 'TASK-1', '--file', file('c.txt', 'first'));
	const c = JSON.parse(cli('comments', 'TASK-1').stdout);
	assert.equal(c.at(-1).body, 'first');
	// jira is the one source left whose writes go through an MCP server, so it is the one that sends the caller there
	const cfg = merge(load(), { tasks: { source: 'jira' } });
	await assert.rejects(run(['comments', 'APP-1'], { cfg, source: {} }), /through its MCP server/);
});

test('an error carrying a system code such as ENOENT exits 1 instead of crashing the exit', () => {
	const { cli } = repo();
	const r = cli('get', 'TASK-404');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no task TASK-404/);
	assert.doesNotMatch(r.stderr, /ERR_INVALID_ARG_TYPE/);
});

test('tasks status creates the first status comment and edits it on the next phase', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const one = cli('status', 'TASK-1', '--run', '17', '--phase', 'claim started');
	assert.equal(one.status, 0, one.stderr);
	assert.deepEqual(JSON.parse(one.stdout), { action: 'create', id: 'TASK-1#0' });
	const two = cli('status', 'TASK-1', '--run', '17', '--phase', 'build done head=abc1234', '--summary-file', file('s.md', 'Built it.'));
	assert.deepEqual(JSON.parse(two.stdout), { action: 'edit', id: 'TASK-1#0' });
	const c = JSON.parse(cli('comments', 'TASK-1').stdout);
	assert.equal(c.length, 1);
	assert.match(c[0].body, /^\*\*dev-factory run 17\*\* TASK-1/);
	assert.match(c[0].body, /- phase: claim started\n- phase: build done head=abc1234/);
	assert.match(c[0].body, /### Summary\nBuilt it\./);
	assert.match(c[0].body, /\[dev-factory\] phase: build done run=17 head=abc1234$/);
});

test('tasks status creates a new comment after a person’s activity line', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	cli('status', 'TASK-1', '--run', '17', '--phase', 'claim started');
	cli('comment', 'TASK-1', '--file', file('p.txt', 'dev-factory fix rename it'));
	const r = cli('status', 'TASK-1', '--run', '17', '--phase', 'build done');
	assert.deepEqual(JSON.parse(r.stdout), { action: 'create', id: 'TASK-1#2' });
	const c = JSON.parse(cli('comments', 'TASK-1').stdout);
	assert.equal(c.length, 3);
	assert.match(c[2].body, /- phase: claim started\n- phase: build done/);
	assert.equal(cli('status', 'TASK-1', '--phase', 'x').status, 3, 'a status needs --run');
});

test('tasks status creates every time on a source with no editComment', async () => {
	const cfg = merge(load(), { tasks: { source: 'notion' } });
	const posted = [];
	const source = {
		comments: async () => [],
		comment: async (key, body) => (posted.push({ key, body }), { id: 'n1' }),
	};
	assert.deepEqual(await run(['status', 'N-1', '--run', '3', '--phase', 'claim started'], { cfg, source }), { action: 'create', id: 'n1' });
	assert.match(posted[0].body, /\[dev-factory\] phase: claim started run=3$/);
});

test('tasks status applies the scrub rule to the section files and writes nothing when one is refused', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const r = cli('status', 'TASK-1', '--run', '17', '--phase', 'qa done', '--coverage-file', file('c.md', 'token Bearer abcdefghijklmnopqrstuv'));
	assert.equal(r.status, 1);
	assert.match(r.stderr, /coverage.*bearer token/);
	assert.deepEqual(JSON.parse(cli('comments', 'TASK-1').stdout), []);
});

test('tasks status passes the source’s own account, so a person’s look-alike status comment is not edited', async () => {
	const { statusBody } = await import('../scripts/status-lib.mjs');
	const cfg = merge(load(), { tasks: { source: 'github' } });
	const body = statusBody({ key: 'GH-1', runId: '3', phases: [{ text: 'claim started' }] });
	const calls = [];
	const source = {
		self: async () => 'factory-bot',
		comments: async () => [{ id: 'IC', editId: '9', author: 'jane', created: 't', body }],
		comment: async (key, b) => (calls.push(['comment', b]), { id: '10' }),
		editComment: async (...a) => calls.push(['edit', ...a]),
	};
	assert.deepEqual(await run(['status', 'GH-1', '--run', '3', '--phase', 'build done'], { cfg, source }), { action: 'create', id: '10' });
	assert.equal(calls[0][0], 'comment');
});

test('tasks comments works for notion with a token and exits 21 without one', async () => {
	const cfg = merge(load(), { tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });
	const page = {
		id: 'p3',
		created_by: { id: 'u-c' },
		properties: { ID: { unique_id: { prefix: 'TASK', number: 3 } }, Assignee: { people: [{ id: 'u-a', name: 'Ann' }] } },
	};
	const fetchImpl = async (url) => {
		const u = new URL(url);
		const respond = (j) => ({ ok: true, status: 200, json: async () => j });
		if (u.pathname === '/v1/databases/db1/query') return respond({ results: [page] });
		if (u.pathname === '/v1/comments')
			return respond({
				results: [{ id: 'c1', created_time: '2026-10-15T10:00:00Z', created_by: { id: 'u-a' }, rich_text: [{ plain_text: 'hi' }] }],
				has_more: false,
			});
		if (u.pathname === '/v1/databases/db1') return respond({ properties: { Status: { type: 'status' } } });
		if (u.pathname === '/v1/pages/p3') return respond(page);
		throw new Error(url);
	};
	const env = { NOTION_TOKEN: 's' };
	assert.deepEqual(await run(['comments', 'TASK-3'], { cfg, env, fetchImpl }), [
		{ id: 'c1', editId: 'c1', author: 'u-a', created: '2026-10-15T10:00:00Z', body: 'hi' },
	]);
	assert.deepEqual(await run(['people', 'TASK-3'], { cfg, env, fetchImpl }), {
		assignee: { id: 'u-a', name: 'Ann' },
		reporter: { id: 'u-c', name: null },
	});
	await assert.rejects(run(['comments', 'TASK-3'], { cfg, env: {}, fetchImpl }), (e) => e.code === 21 && /no Notion token/.test(e.message));
	// a write is the adapter's own now: it patches the page instead of sending the caller to an MCP server
	assert.deepEqual(await run(['set-state', 'TASK-3', 'done'], { cfg, env, fetchImpl }), { ok: true });
	// and from the command line, without a token
	const r = repo({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'd' } } });
	const out = spawnSync('node', [SCRIPT, 'comments', 'TASK-3'], {
		cwd: r.root,
		encoding: 'utf8',
		env: { ...process.env, DF_STATE_DIR: r.root, NOTION_TOKEN: '' },
	});
	assert.equal(out.status, 21, out.stderr);
	assert.match(out.stderr, /cannot read notion comments: no Notion token/);
	assert.equal(out.stdout, '');
});

test('people on a source that cannot name them says so, not that an MCP server reads them', () => {
	const { cli, file } = repo();
	cli('init');
	cli('create', '--title', 'A', '--file', file('b.md', '## Acceptance criteria\n- works\n'));
	const r = cli('people', 'TASK-1');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /people is not supported by the local source/);
	assert.doesNotMatch(r.stderr, /MCP server/);
});

test('tasks.mjs assumed counts the open tasks carrying the confirm label against caps.maxAssumed, leaving one task and this pass aside', () => {
	const { cli, file } = repo({ tasks: { confirmLabel: 'factory-confirm' }, caps: { maxAssumed: 2 } });
	cli('init');
	for (const t of ['A', 'B', 'C']) cli('create', '--title', t, '--file', file(`${t}.md`, '## Summary\nx\n'));
	cli('label', 'TASK-1', '--add', 'factory-confirm');
	cli('label', 'TASK-2', '--add', 'factory-confirm');
	cli('label', 'TASK-3', '--add', 'factory-confirm');
	cli('set-state', 'TASK-3', 'done');
	const all = JSON.parse(cli('assumed').stdout);
	assert.deepEqual(all, { count: 2, keys: ['TASK-1', 'TASK-2'], pass: 0, cap: 2, atCap: true });
	// the task being claimed again is not counted against itself
	const again = JSON.parse(cli('assumed', '--except', 'TASK-2').stdout);
	assert.equal(again.count, 1);
	assert.equal(again.atCap, false);
	// tasks assumed or proposed earlier in this pass count too
	assert.equal(JSON.parse(cli('assumed', '--except', 'TASK-2', '--pass', '1').stdout).atCap, true);
	assert.equal(cli('assumed', '--pass', 'x').status, 3);
});

// The adopt task is filed for a person to queue: with --labels it carries only the labels given, so no pass picks it up.
test('create --labels replaces the factory label, and an empty list files a task no pass picks up', () => {
	const { cli, file } = repo();
	cli('init');
	const body = file('b.md', '## Acceptance criteria\n- works\n');
	const adopt = JSON.parse(cli('create', '--title', 'Adopt the project-architecture standard', '--file', body, '--labels', 'factory-adopt').stdout);
	const bare = JSON.parse(cli('create', '--title', 'Bare', '--file', body, '--labels', '').stdout);
	const queued = JSON.parse(cli('create', '--title', 'Queued', '--file', body).stdout);
	const ready = JSON.parse(cli('list', '--state', 'ready').stdout).map((t) => t.key);
	assert.deepEqual(ready, [queued.key], 'only the task with the factory label is in the queue');
	const found = JSON.parse(cli('list', '--only-label', 'factory-adopt').stdout);
	assert.deepEqual(
		found.map((t) => [t.key, t.labels]),
		[[adopt.key, ['factory-adopt']]],
	);
	assert.ok(bare.key);
});

test('tasks.mjs never adds the secure-version approval label: label --add and create --labels refuse it, in any case', async () => {
	// approving a secure-version bump burns an eFuse bit on every device: a person adds the label in the tracker, never the factory
	const cfg = merge(load(), { tasks: { source: 'local' } });
	const added = [];
	const source = { addLabel: async (k, l) => added.push([k, l]), removeLabel: async () => {}, create: async () => ({ key: 'X-1' }) };
	await assert.rejects(
		run(['label', 'FW-1', '--add', 'Secure-Version-Approved'], { cfg, source }),
		(e) => e.code === 3 && /only a person adds it/.test(e.message),
	);
	const custom = merge(cfg, { release: { secureVersionLabel: 'efuse-ok' } });
	await assert.rejects(run(['label', 'FW-1', '--add', 'efuse-ok'], { cfg: custom, source }), /only a person adds it/);
	assert.deepEqual(added, []);
	// removing it, and adding any other label, are untouched
	await run(['label', 'FW-1', '--remove', 'secure-version-approved'], { cfg, source });
	await run(['label', 'FW-1', '--add', 'release'], { cfg, source });
	assert.deepEqual(added, [['FW-1', 'release']]);
	const { cli, file } = repo();
	cli('init');
	const body = file('b.md', '## Acceptance criteria\n- works\n');
	const r = cli('create', '--title', 'Bump', '--file', body, '--labels', 'dev-factory,secure-version-approved');
	assert.equal(r.status, 3, r.stderr);
	assert.match(r.stderr, /only a person adds it/);
});

// ---- notion writes are the adapter's, so a pass needs no Notion MCP server ----

const notionWriteCfg = () => merge(load(), { tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });

// The status comment of run 17 as the factory itself writes it, so the test exercises the real parse-and-merge path.
const priorStatus = () => ({
	id: 'c1',
	editId: 'c1',
	author: 'u-bot',
	created: '2026-10-15T10:00:00Z',
	body: statusBody({ key: 'TASK-1', runId: '17', phases: [{ text: 'claim started head=abc1234' }] }),
});

// A source that answers the few calls `status` makes, recording what it was asked to do.
const statusSource = ({ comments = [], self = 'u-bot', editFails = null } = {}) => {
	const did = [];
	return {
		did,
		name: 'notion',
		async self() {
			return self;
		},
		async comments() {
			return comments;
		},
		async comment(key, text) {
			did.push({ what: 'comment', text });
			return { id: 'made-1' };
		},
		async editComment(key, editId, text) {
			did.push({ what: 'edit', editId, text });
			if (editFails) throw Object.assign(new Error('not mine'), { code: editFails });
		},
	};
};

test('notion: a phase edits the run status comment the integration itself wrote', async () => {
	const src = statusSource({ comments: [priorStatus()] });
	const out = await run(['status', 'TASK-1', '--run', '17', '--phase', 'build done head=abc1234'], { cfg: notionWriteCfg(), source: src });
	assert.equal(out.action, 'edit');
	assert.deepEqual(
		src.did.map((d) => d.what),
		['edit'],
		'one comment per run, not one per phase',
	);
	assert.match(src.did[0].text, /build done/);
	assert.match(src.did[0].text, /claim started/, 'the phases already recorded stay');
});

test('notion: a status comment the integration cannot edit is replaced by a new one, so the phase is never lost', async () => {
	const src = statusSource({ comments: [priorStatus()], editFails: NOT_MINE });
	const out = await run(['status', 'TASK-1', '--run', '17', '--phase', 'build done head=abc1234'], { cfg: notionWriteCfg(), source: src });
	assert.equal(out.action, 'create');
	assert.deepEqual(
		src.did.map((d) => d.what),
		['edit', 'comment'],
		'it tries the edit, then writes instead of failing the phase',
	);
	assert.match(src.did[1].text, /build done/);
});

test('notion: a write other than a comment is the adapter’s now, not the MCP server’s', () => {
	const r = repo({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'd' } } });
	const out = r.cli('link', 'TASK-1', '--pr', 'https://x/pull/1');
	assert.notEqual(out.status, 4, out.stderr);
	assert.doesNotMatch(out.stderr, /MCP server/);
});

test('link reports back what it could not write, so the run can say where those facts went instead', async () => {
	const did = [];
	const src = {
		name: 'notion',
		async link(key, fields) {
			did.push(fields);
			return { key, written: ['Branch'], skipped: ['Evidence', 'Pull request'] };
		},
	};
	const out = await run(['link', 'TASK-1', '--branch', 'https://example.test/tree/x', '--evidence', 'a.png'], {
		cfg: notionWriteCfg(),
		source: src,
	});
	assert.deepEqual(out.skipped, ['Evidence', 'Pull request'], 'the caller is told, as skills/task-source/notion.md says it is');
	assert.deepEqual(out.written, ['Branch']);
	assert.deepEqual(did[0].evidence, ['a.png']);
});

test('list --unlabelled asks the source for the ready tasks without tasks.label, and refuses --only-label beside it', async () => {
	const cfg = merge(load(), { tasks: { source: 'jira' } });
	const calls = [];
	const source = { list: async (f) => (calls.push(f), [{ key: 'APP-9', labels: [], state: 'ready', updated: new Date().toISOString() }]) };
	assert.deepEqual(
		(await run(['list', '--unlabelled'], { cfg, source })).map((t) => t.key),
		['APP-9'],
	);
	assert.deepEqual(calls[0].states, ['ready']);
	assert.equal(calls[0].unlabelled, true);
	await assert.rejects(run(['list', '--unlabelled', '--only-label', 'x'], { cfg, source }), (e) => e.code === 3);
});

test('create --auto-merge adds autoMerge.label beside tasks.label, a plain create never does, and a blank label is refused', () => {
	const { cli, file } = repo();
	cli('init');
	const body = file('b.md', '## Acceptance criteria\n- works\n');
	assert.equal(cli('create', '--title', 'Large slice', '--file', body, '--auto-merge').status, 0);
	assert.equal(cli('create', '--title', 'Other slice', '--file', body).status, 0);
	assert.deepEqual(
		JSON.parse(cli('list', '--state', 'ready').stdout).map((t) => t.key),
		['TASK-1', 'TASK-2'],
	);
	assert.deepEqual(
		JSON.parse(cli('list', '--label', 'auto-merge').stdout).map((t) => t.key),
		['TASK-1'],
	);
	const blank = repo({ autoMerge: { label: '' } });
	blank.cli('init');
	const r = blank.cli('create', '--title', 'X', '--file', blank.file('b.md', '## Acceptance criteria\n- works\n'), '--auto-merge');
	assert.equal(r.status, 3);
	assert.match(r.stderr, /autoMerge\.label/);
});
