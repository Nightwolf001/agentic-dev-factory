import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge } from '../scripts/config.mjs';
import { normaliseRef, parseBlockedBy, stateOf } from '../scripts/sources/common.mjs';
import { githubSource } from '../scripts/sources/github.mjs';
import { jiraSource, jql, normalise as jiraNormalise } from '../scripts/sources/jira.mjs';
import { localSource } from '../scripts/sources/local.mjs';
import { NOT_MINE, notionSource } from '../scripts/sources/notion.mjs';
import { SCRIPTED, makeSource, missingCredentials } from '../scripts/sources/index.mjs';

const cfgFor = (over) => merge(load(), over);

// ---- blockers written in a description, the same in every tracker ----

test('Blocked by is read from a line, a list under a heading, #n and issue URLs', () => {
	assert.deepEqual(parseBlockedBy('Summary\n\nBlocked by: TASK-2, TASK-3\n\n## Out of scope\n- x'), ['TASK-2', 'TASK-3']);
	assert.deepEqual(parseBlockedBy('## Blocked by\n- #12\n- https://github.com/o/r/issues/13\n\n## Next\n- GH-99'), [
		'#12',
		'https://github.com/o/r/issues/13',
	]);
	assert.deepEqual(parseBlockedBy('**Blocked by:** APP-4'), ['APP-4']);
	assert.deepEqual(parseBlockedBy('Blocked by: none'), []);
	assert.deepEqual(parseBlockedBy('no dependencies here, see TASK-9'), []);
});

test('references normalise to task keys', () => {
	assert.equal(normaliseRef('#12'), 'GH-12');
	assert.equal(normaliseRef('https://github.com/o/r/issues/13'), 'GH-13');
	assert.equal(normaliseRef('https://github.com/o/r/issues/13', 'GH', 'o/r'), 'GH-13');
	assert.equal(normaliseRef('https://github.com/O/R/issues/13', 'GH', 'o/r'), 'GH-13', 'owner and name are compared without regard to case');
	assert.equal(normaliseRef('https://github.com/other/repo/issues/13', 'GH', 'o/r'), null, 'another repository’s issue is not this one’s blocker');
	assert.equal(normaliseRef('#13', 'GH', 'o/r'), 'GH-13');
	assert.equal(normaliseRef('app-4'), 'APP-4');
	assert.equal(normaliseRef('nonsense'), null);
});

test('a native status name maps to a logical state, case-insensitively, or to other', () => {
	const states = load().sources.jira.states;
	assert.equal(stateOf('peer review', states), 'inReview');
	assert.equal(stateOf('To Do', states), 'ready');
	assert.equal(stateOf('UAT', states), 'other');
});

// ---- local ----

function localFixture(over = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-local-'));
	let t = Date.parse('2026-10-15T10:00:00Z');
	const now = () => new Date((t += 60_000));
	const src = localSource(cfgFor(over), { root, env: {}, now });
	const at = (ms) => localSource(cfgFor(over), { root, env: {}, now: () => new Date(ms) });
	return { root, src, now, at };
}

test('local: create, list, claim, comment and finish a task through the files', async () => {
	const { root, src } = localFixture();
	const a = await src.create({ title: 'Add CSV export', body: '## Acceptance criteria\n- exports a csv', type: 'story' });
	assert.equal(a.key, 'TASK-1');
	assert.ok(fs.existsSync(a.file) && a.file.startsWith(path.join(root, '.factory/tasks')));
	const b = await src.create({ title: 'Download button', body: 'Blocked by: TASK-1', blockedBy: ['TASK-1'] });
	assert.equal(b.key, 'TASK-2');

	const ready = await src.list({ states: ['ready'] });
	assert.deepEqual(
		ready.map((x) => x.key),
		['TASK-1', 'TASK-2'],
	);
	assert.deepEqual(ready[1].blockedBy, [{ key: 'TASK-1', done: false }]);

	await src.setState('TASK-1', 'inProgress');
	await src.comment('TASK-1', '[dev-factory] phase: claim started run=1');
	const got = await src.get('TASK-1');
	assert.equal(got.state, 'inProgress');
	assert.deepEqual(
		got.comments.map((c) => c.replace(/^\S+ /, '')),
		['[dev-factory] phase: claim started run=1'],
	);
	assert.match(got.body, /exports a csv/);

	await src.setState('TASK-1', 'done');
	assert.deepEqual(
		(await src.list({ states: ['ready'] })).map((x) => x.key),
		['TASK-2'],
	);
	assert.deepEqual((await src.get('TASK-2')).blockedBy, [{ key: 'TASK-1', done: true }], 'finishing a blocker unblocks the dependent');
});

test('local: a blocked label keeps a task out of the ready queue until removed; stale in-progress tasks are strays', async () => {
	const { src, at } = localFixture();
	await src.create({ title: 'One', body: 'x' });
	await src.addLabel('TASK-1', 'factory-blocked');
	assert.deepEqual(await src.list({ states: ['ready'] }), []);
	await src.removeLabel('TASK-1', 'factory-blocked');
	assert.equal((await src.list({ states: ['ready'] })).length, 1);
	await src.setState('TASK-1', 'inProgress');
	assert.equal((await src.list({ states: ['inProgress'], staleMinutes: 90 })).length, 0);
	assert.equal(
		(await at(Date.parse('2026-10-15T14:00:00Z')).list({ states: ['inProgress'], staleMinutes: 90 })).length,
		1,
		'three hours later it is a stray',
	);
});

test('local: a task file written by hand is understood, including blockers in the body', async () => {
	const { root, src } = localFixture();
	const dir = path.join(root, '.factory/tasks');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, 'TASK-7-hand.md'),
		'---\nkey: TASK-7\ntitle: By hand\nstate: Ready\nlabels: [dev-factory, urgent]\nupdated: 2026-10-01T00:00:00Z\n---\nDo it\n\nBlocked by: TASK-8\n',
	);
	const [t] = await src.list({ states: ['ready'] });
	assert.equal(t.key, 'TASK-7');
	assert.deepEqual(t.labels, ['dev-factory', 'urgent']);
	assert.deepEqual(t.blockedBy, [{ key: 'TASK-8', done: false }]);
});

// ---- github ----

function fakeGh(issues) {
	const calls = [];
	const gh = (args, input) => {
		calls.push({ args, input });
		const a = args.join(' ');
		if (a.startsWith('issue list')) return JSON.stringify(issues.filter((i) => (a.includes('--state all') ? true : i.state === 'OPEN')));
		if (a.startsWith('issue view')) {
			const n = Number(args[2]);
			const i = issues.find((x) => x.number === n);
			if (!i) throw new Error('not found');
			return JSON.stringify(i);
		}
		if (a.startsWith('issue create')) return 'https://github.com/o/r/issues/42\n';
		return '';
	};
	return { gh, calls };
}
const issue = (number, extra = {}) => ({
	number,
	title: `T${number}`,
	state: 'OPEN',
	labels: [{ name: 'dev-factory' }],
	updatedAt: '2026-10-15T10:00:00Z',
	body: '',
	...extra,
});

test('github: state comes from labels, closed means done, and blockers are read from the body', async () => {
	const { gh } = fakeGh([
		issue(1),
		issue(2, { labels: [{ name: 'dev-factory' }, { name: 'df:in-review' }] }),
		issue(3, { body: 'Blocked by: #4, #5' }),
		issue(4, { state: 'CLOSED' }),
		issue(5),
		issue(6, { labels: [{ name: 'dev-factory' }, { name: 'factory-blocked' }] }),
	]);
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	const ready = await src.list({ states: ['ready'] });
	assert.deepEqual(
		ready.map((t) => t.key),
		['GH-1', 'GH-3', 'GH-5'],
		'a blocked label keeps GH-6 out of the queue',
	);
	assert.deepEqual(ready.find((t) => t.key === 'GH-3').blockedBy, [
		{ key: 'GH-4', done: true },
		{ key: 'GH-5', done: false },
	]);
	assert.deepEqual(
		(await src.list({ states: ['inReview'] })).map((t) => t.key),
		['GH-2'],
	);
});

test('github: moving state swaps labels, closing finishes a task, and the repo and assignee filters are passed to gh', async () => {
	const { gh, calls } = fakeGh([issue(1)]);
	const src = githubSource(cfgFor({ tasks: { source: 'github' }, sources: { github: { repo: 'o/r', assignee: '@me' } } }), { env: {}, gh });
	await src.list({ states: ['ready'] });
	assert.match(calls[0].args.join(' '), /--repo o\/r/);
	assert.match(calls[0].args.join(' '), /--assignee @me/);
	calls.length = 0;
	await src.setState('GH-1', 'inProgress');
	const edit = calls.find((c) => c.args[1] === 'edit').args.join(' ');
	assert.match(edit, /--add-label df:in-progress/);
	assert.match(edit, /--remove-label df:in-review/);
	calls.length = 0;
	await src.setState('GH-1', 'done');
	assert.ok(calls.some((c) => c.args.slice(0, 2).join(' ') === 'issue close'));
});

test('github: create makes the labels, writes blockers into the body and returns the key', async () => {
	const { gh, calls } = fakeGh([]);
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	const out = await src.create({ title: 'Slice', body: 'Body', type: 'story', blockedBy: ['GH-3'], parent: 'GH-1' });
	assert.equal(out.key, 'GH-42');
	const create = calls.find((c) => c.args[1] === 'create' && c.args[0] === 'issue');
	assert.match(create.input, /Blocked by: GH-3/);
	assert.match(create.input, /Parent: GH-1/);
	assert.ok(calls.some((c) => c.args.join(' ').startsWith('label create dev-factory')));
});

// ---- jira ----

test('jira: queries carry the configured projects, label, stale window and blocked label, with keys quoted', () => {
	const cfg = cfgFor({ tasks: { source: 'jira' }, sources: { jira: { site: 's', cloudId: 'c', projects: ['APP', 'MAX'], requireSprint: true } } });
	const ready = jql(cfg, { states: ['ready'] }, {});
	assert.match(ready, /project in \("APP", "MAX"\)/);
	assert.match(ready, /status in \("Ready for Dev", "To Do"\)/);
	assert.match(ready, /labels != "factory-blocked"/);
	assert.match(ready, /sprint in openSprints\(\)/);
	assert.match(ready, /ORDER BY Rank ASC$/);
	assert.match(jql(cfg, { states: ['inProgress'], staleMinutes: 90 }, {}), /status in \("In Progress"\) AND updated <= -90m/);
	assert.doesNotMatch(jql(cfgFor({ tasks: { source: 'jira' }, sources: { jira: { projects: ['APP'] } } }), { states: ['ready'] }, {}), /sprint/);
});

test('jira: the blocker is the inwardIssue of an "is blocked by" link, as Jira returns it on the blocked issue', () => {
	const cfg = cfgFor({
		tasks: { source: 'jira' },
		sources: { jira: { site: 's', cloudId: 'c', projects: ['APP'], states: { done: ['Done', 'UAT'] } } },
	});
	const type = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
	const status = (name, key) => ({ name, statusCategory: { key } });
	const mk = (links) => ({ key: 'APP-2', fields: { summary: 'x', status: status('To Do', 'new'), updated: 'u', labels: [], issuelinks: links } });
	const blocked = jiraNormalise(mk([{ type, inwardIssue: { key: 'APP-1', fields: { status: status('In Progress', 'indeterminate') } } }]), cfg, {});
	assert.deepEqual(blocked.blockedBy, [{ key: 'APP-1', done: false }]);
	const byName = jiraNormalise(mk([{ type, inwardIssue: { key: 'APP-1', fields: { status: status('UAT', 'indeterminate') } } }]), cfg, {});
	assert.deepEqual(byName.blockedBy, [{ key: 'APP-1', done: true }], 'a configured done status unblocks even in an in-progress category');
	const blocker = jiraNormalise(mk([{ type, outwardIssue: { key: 'APP-3', fields: { status: status('To Do', 'new') } } }]), cfg, {});
	assert.deepEqual(blocker.blockedBy, [], 'the issue that blocks others is itself claimable');
});

test('jira: list sends the JQL with basic auth and normalises the answer', async () => {
	const cfg = cfgFor({ tasks: { source: 'jira' }, sources: { jira: { site: 'example.atlassian.net', cloudId: 'c', projects: ['APP'] } } });
	let seen;
	const fetchImpl = async (url, init) => {
		seen = { url, init };
		return {
			ok: true,
			json: async () => ({
				issues: [
					{ key: 'APP-1', fields: { summary: 's', status: { name: 'To Do' }, updated: 'u', labels: ['dev-factory'], issuelinks: [] } },
				],
			}),
		};
	};
	const src = jiraSource(cfg, { env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' }, fetchImpl });
	const [t] = await src.list({ states: ['ready'] });
	assert.equal(t.key, 'APP-1');
	assert.equal(t.state, 'ready');
	assert.match(seen.url, /^https:\/\/example\.atlassian\.net\/rest\/api\/3\/search\/jql\?jql=/);
	assert.match(seen.init.headers.Authorization, /^Basic /);
});

// ---- notion ----

test('notion: list filters on the tag and status, derives keys from the unique ID and resolves relation blockers', async () => {
	const cfg = cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });
	const page = (id, n, status, extra = {}) => ({
		id,
		last_edited_time: '2026-10-15T10:00:00Z',
		properties: {
			Name: { title: [{ plain_text: `Task ${n}` }] },
			Status: { status: { name: status } },
			Tags: { multi_select: [{ name: 'dev-factory' }] },
			ID: { unique_id: { prefix: 'TASK', number: n } },
			...extra,
		},
	});
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, body: init.body && JSON.parse(init.body) });
		const respond = (j) => ({ ok: true, json: async () => j });
		if (url.endsWith('/databases/db1')) return respond({ properties: { Status: { type: 'status' } } });
		if (url.endsWith('/databases/db1/query'))
			return respond({ results: [page('p1', 1, 'Ready'), page('p2', 2, 'Ready', { 'Blocked by': { relation: [{ id: 'p9' }] } })] });
		if (url.endsWith('/pages/p9')) return respond(page('p9', 9, 'Done'));
		throw new Error(url);
	};
	const src = notionSource(cfg, { env: { NOTION_TOKEN: 'secret' }, fetchImpl });
	const tasks = await src.list({ states: ['ready'] });
	assert.deepEqual(
		tasks.map((t) => t.key),
		['TASK-1', 'TASK-2'],
	);
	assert.deepEqual(tasks[1].blockedBy, [{ key: 'TASK-9', done: true }], 'a blocker is named by its task key, not its page id');
	const query = calls.find((c) => c.url.endsWith('/query')).body.filter;
	assert.deepEqual(query.and[0], { property: 'Tags', multi_select: { contains: 'dev-factory' } });
	assert.deepEqual(query.and[1], { or: [{ property: 'Status', status: { equals: 'Ready' } }] });
});

test("notion: with a project set, only that repository's tasks are listed, whatever type the Project property has", async () => {
	for (const type of ['select', 'rich_text']) {
		const cfg = cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1', project: 'acme/sa-weddings' } } });
		let filter;
		const fetchImpl = async (url, init) => ({
			ok: true,
			json: async () =>
				url.endsWith('/databases/db1')
					? { properties: { Status: { type: 'status' }, Project: { type } } }
					: ((filter = JSON.parse(init.body).filter), { results: [] }),
		});
		await notionSource(cfg, { env: { NOTION_TOKEN: 's' }, fetchImpl }).list({ states: ['ready'] });
		assert.deepEqual(filter.and[2], { property: 'Project', [type]: { equals: 'acme/sa-weddings' } }, type);
	}
});

test('notion: without a project the query has no Project clause, so a database without the property still works', async () => {
	const cfg = cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });
	let filter;
	const fetchImpl = async (url, init) => ({
		ok: true,
		json: async () => (url.endsWith('/databases/db1') ? { properties: {} } : ((filter = JSON.parse(init.body).filter), { results: [] })),
	});
	await notionSource(cfg, { env: { NOTION_TOKEN: 's' }, fetchImpl }).list({ states: ['ready'] });
	assert.equal(JSON.stringify(filter).includes('Project'), false);
});

// a fake Notion API for one database: the pages it holds, each page's comments in pages of `per`, and a status per path to fail
const NOTION_SCHEMA = { Name: { type: 'title' }, Status: { type: 'status' }, Tags: { type: 'multi_select' }, ID: { type: 'unique_id' } };

function notionApi({ pages = [], comments = {}, per = 2, fail = {}, users = {}, schema = NOTION_SCHEMA, blocks = {} } = {}) {
	const calls = [];
	let made = 100;
	let wrote = 0;
	let uploaded = 0;
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		// a file upload sends FormData, not JSON
		const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
		calls.push({ method: init.method, path: u.pathname, search: u.search, body, form: init.body instanceof FormData ? init.body : undefined });
		const respond = (j, status = 200) => ({ ok: status < 400, status, json: async () => j, text: async () => JSON.stringify(j) });
		if (init.method === 'POST' && u.pathname === '/v1/file_uploads') {
			const id = `${'a'.repeat(31)}${++uploaded}`;
			return respond({ id, upload_url: `https://api.notion.com/v1/file_uploads/${id}/send` });
		}
		if (/^\/v1\/file_uploads\/[^/]+\/send$/.test(u.pathname)) {
			const id = u.pathname.split('/')[3];
			return fail.send ? respond({ message: 'too big' }, fail.send) : respond({ id, status: 'uploaded' });
		}
		// a failure is keyed by the path, or by "METHOD path" when only one method of it must fail
		if (fail[`${init.method} ${u.pathname}`]) return respond({}, fail[`${init.method} ${u.pathname}`]);
		if (fail[u.pathname]) return respond({}, fail[u.pathname]);
		if (u.pathname === '/v1/databases/db1') return respond({ properties: schema });
		if (init.method === 'POST' && u.pathname === '/v1/comments') {
			const made = {
				id: `made-${++wrote}`,
				created_time: '2026-10-15T13:00:00.000Z',
				created_by: { id: 'u-bot' },
				rich_text: body?.rich_text ?? [],
			};
			(comments[body?.parent?.page_id ?? body?.discussion_id] ??= []).push(made);
			return respond(made);
		}
		if (init.method === 'PATCH' && /^\/v1\/comments\/[^/]+$/.test(u.pathname)) {
			const id = u.pathname.split('/').pop();
			for (const list of Object.values(comments)) {
				const found = list.find((c) => c.id === id);
				if (found) {
					found.rich_text = body?.rich_text ?? [];
					return respond(found);
				}
			}
			return respond({}, 404);
		}
		if (init.method === 'POST' && u.pathname === '/v1/pages') {
			const n = ++made;
			const page = {
				id: `new-p${n}`,
				last_edited_time: '2026-10-15T10:00:00Z',
				created_by: { object: 'user', id: 'u-bot' },
				properties: { ...(body?.properties ?? {}), ID: { unique_id: { prefix: 'TASK', number: n } } },
			};
			pages.push(page);
			return respond(page);
		}
		if (init.method === 'PATCH' && /^\/v1\/pages\/[^/]+$/.test(u.pathname)) {
			const page = pages.find((p) => p.id === u.pathname.split('/').pop());
			if (!page) return respond({}, 404);
			Object.assign(page.properties, body?.properties ?? {});
			return respond(page);
		}
		if (/^\/v1\/pages\/[^/]+$/.test(u.pathname)) {
			const page = pages.find((p) => p.id === u.pathname.split('/').pop());
			return page ? respond(page) : respond({}, 404);
		}
		if (/^\/v1\/blocks\/[^/]+\/children$/.test(u.pathname)) {
			const id = u.pathname.split('/')[3];
			return respond({ results: blocks[id] ?? [], has_more: false, next_cursor: null });
		}
		if (u.pathname === '/v1/databases/db1/query') {
			const n = body?.filter?.unique_id?.equals;
			return respond({ results: n === undefined ? pages : pages.filter((p) => p.properties.ID.unique_id.number === n) });
		}
		if (u.pathname.startsWith('/v1/users/')) {
			const who = users[u.pathname.slice('/v1/users/'.length)];
			return who ? respond(who) : respond({}, 404);
		}
		if (u.pathname === '/v1/comments') {
			const all = comments[u.searchParams.get('block_id')] ?? [];
			const start = Number(u.searchParams.get('start_cursor') ?? 0);
			const next = start + per < all.length ? String(start + per) : null;
			return respond({ results: all.slice(start, start + per), has_more: next !== null, next_cursor: next });
		}
		throw new Error(`unexpected ${url}`);
	};
	return { fetchImpl, calls };
}
const notionPage = (id, n, extra = {}) => ({
	id,
	last_edited_time: '2026-10-15T10:00:00Z',
	created_by: { object: 'user', id: 'u-creator' },
	properties: {
		Name: { title: [{ plain_text: `Task ${n}` }] },
		Status: { status: { name: 'Ready' } },
		Tags: { multi_select: [{ name: 'dev-factory' }] },
		ID: { unique_id: { prefix: 'TASK', number: n } },
		...extra,
	},
});
const notionComment = (id, at, text, author = 'u-person') => ({
	id,
	created_time: at,
	created_by: { object: 'user', id: author },
	rich_text: [{ plain_text: text.slice(0, 3) }, { plain_text: text.slice(3) }],
});
const notionCfg = () => cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });

test('notion comments are read oldest first across pages', async () => {
	const { fetchImpl, calls } = notionApi({
		pages: [notionPage('p1', 1), notionPage('p7', 7)],
		comments: {
			p7: [
				notionComment('c1', '2026-10-15T10:00:00.000Z', '[dev-factory] phase: claim started', 'u-bot'),
				notionComment('c3', '2026-10-15T12:00:00.000Z', 'Use CSV'),
				notionComment('c2', '2026-10-15T11:00:00.000Z', 'Which format?'),
			],
		},
	});
	const src = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl });
	const got = await src.comments('TASK-7');
	assert.deepEqual(got, [
		{ id: 'c1', editId: 'c1', author: 'u-bot', created: '2026-10-15T10:00:00.000Z', body: '[dev-factory] phase: claim started' },
		{ id: 'c2', editId: 'c2', author: 'u-person', created: '2026-10-15T11:00:00.000Z', body: 'Which format?' },
		{ id: 'c3', editId: 'c3', author: 'u-person', created: '2026-10-15T12:00:00.000Z', body: 'Use CSV' },
	]);
	const query = calls.find((c) => c.path === '/v1/databases/db1/query');
	assert.deepEqual(query.body.filter, { property: 'ID', unique_id: { equals: 7 } });
	const reads = calls.filter((c) => c.path === '/v1/comments');
	assert.equal(reads.length, 2, 'the second page is read through start_cursor');
	assert.match(reads[0].search, /block_id=p7/);
	assert.match(reads[1].search, /start_cursor=2/);
});

test("notion people returns the assignee and the page's creator", async () => {
	const assigned = notionPage('p1', 1, {
		Assignee: {
			people: [
				{ id: 'u-jane', name: 'Jane' },
				{ id: 'u-omar', name: 'Omar' },
			],
		},
	});
	// a page's created_by carries an id only: the name is looked up, and kept null when the lookup fails
	const api = notionApi({ pages: [assigned, notionPage('p2', 2)], users: { 'u-creator': { object: 'user', id: 'u-creator', name: 'Cora' } } });
	const src = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl: api.fetchImpl });
	assert.deepEqual(await src.people('TASK-1'), { assignee: { id: 'u-jane', name: 'Jane' }, reporter: { id: 'u-creator', name: 'Cora' } });
	assert.equal(api.calls.filter((c) => c.path.startsWith('/v1/users/')).length, 1, 'a person whose name the page gives is not looked up');
	assert.deepEqual(await src.people('TASK-2'), { assignee: null, reporter: { id: 'u-creator', name: 'Cora' } }, 'no Assignee property');
	const { fetchImpl } = notionApi({ pages: [notionPage('p2', 2)] });
	const blind = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl });
	assert.deepEqual(await blind.people('TASK-2'), { assignee: null, reporter: { id: 'u-creator', name: null } }, 'a lookup refused keeps the id');
	assert.equal(load().sources.notion.properties.assignee, 'Assignee');
});

test('a key with no page throws', async () => {
	const { fetchImpl } = notionApi({ pages: [notionPage('p1', 1)] });
	const src = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl });
	await assert.rejects(src.comments('TASK-9'), /no Notion page for TASK-9/);
	await assert.rejects(src.people('TASK-9'), /no Notion page for TASK-9/);
	await assert.rejects(src.comments('not a key'), /no Notion page for not a key/);
	await assert.rejects(src.comments('APP-1'), /no Notion page for APP-1/, 'the number matches but the ID prefix does not');
	const bare = notionPage('p4', 4, { ID: { unique_id: { prefix: null, number: 4 } } });
	const plain = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl: notionApi({ pages: [bare] }).fetchImpl });
	assert.deepEqual(await plain.comments('TASK-4'), [], 'a unique ID without a prefix matches any key prefix');
});

test('a 403 on comments throws, which the frontier reads as no evidence', async () => {
	const { fetchImpl } = notionApi({ pages: [notionPage('p1', 1)], fail: { '/v1/comments': 403 } });
	const src = notionSource(notionCfg(), { env: { NOTION_TOKEN: 's' }, fetchImpl });
	await assert.rejects(src.comments('TASK-1'), /notion GET \/comments.* 403/);
});

// ---- choosing a source ----

test('makeSource picks the configured source; tokens are required only where a script must call an API', () => {
	for (const [name, expect] of [
		['local', 'local'],
		['github', 'github'],
		['jira', 'jira'],
		['notion', 'notion'],
	]) {
		const cfg = cfgFor({
			tasks: { source: name },
			sources: { jira: { site: 's', cloudId: 'c', projects: ['APP'] }, notion: { databaseId: 'd' } },
		});
		assert.equal(makeSource(cfg, { env: { JIRA_EMAIL: 'e', JIRA_API_TOKEN: 't', NOTION_TOKEN: 'n' } }).name, expect);
	}
	assert.equal(missingCredentials(cfgFor({}), {}), null);
	assert.equal(missingCredentials(cfgFor({ tasks: { source: 'github' } }), {}), null);
	assert.match(missingCredentials(cfgFor({ tasks: { source: 'jira' } }), {}), /JIRA_API_TOKEN/);
	assert.match(missingCredentials(cfgFor({ tasks: { source: 'notion' } }), {}), /NOTION_TOKEN/);
	assert.equal(missingCredentials(cfgFor({ tasks: { source: 'jira' } }), { JIRA_EMAIL: 'e', JIRA_API_TOKEN: 't' }), null);
});

// ---- comments, label filters, query safety ----
import { adfToText, textToAdf } from '../scripts/adf.mjs';
import { matches } from '../scripts/sources/common.mjs';

const jiraCfg = (jira = {}) =>
	cfgFor({ tasks: { source: 'jira' }, sources: { jira: { site: 'example.atlassian.net', cloudId: 'c', projects: ['APP'], ...jira } } });

test('a list filter can ask for a label, without one, and without a state', () => {
	const t = { state: 'ready', updated: '2026-01-01T00:00:00Z', labels: ['dev-factory', 'factory-question'] };
	assert.equal(matches(t, { label: 'factory-question' }), true);
	assert.equal(matches(t, { label: 'other' }), false);
	assert.equal(matches(t, { notLabel: 'factory-question' }), false);
	assert.equal(matches(t, { notLabel: 'other' }), true);
	assert.equal(matches(t, { notStates: ['done'] }), true);
	assert.equal(matches({ ...t, state: 'done' }, { notStates: ['done'] }), false);
});

test('jira: a label and an excluded state reach the query, and nothing with a quote in it can', () => {
	const q = jql(jiraCfg(), { label: 'factory-question', notStates: ['done'] }, {});
	assert.match(q, /labels = "factory-question"/);
	assert.match(q, /status not in \("Done"/);
	for (const bad of [{ projects: ['APP") OR project = ("X'] }, { projects: ['app'] }, { projects: ['A B'] }])
		assert.throws(() => jql(jiraCfg(bad), { states: ['ready'] }, {}), /project key is not usable/, JSON.stringify(bad));
	assert.throws(
		() => jql(cfgFor({ tasks: { source: 'jira', label: 'x" OR labels = "y' }, sources: { jira: { projects: ['APP'] } } }), {}, {}),
		/tasks\.label is not usable/,
	);
	assert.throws(
		() => jql(cfgFor({ tasks: { source: 'jira', blockedLabel: 'a b' }, sources: { jira: { projects: ['APP'] } } }), { states: ['ready'] }, {}),
		/blockedLabel is not usable/,
	);
	assert.throws(() => jql(jiraCfg(), { label: 'x" OR 1=1 OR labels = "' }, {}), /a label is not usable/);
	assert.throws(
		() => jql(jiraCfg({ states: { ready: ['Ready" OR 1=1 OR status = "x'] } }), { states: ['ready'] }, {}),
		/status name is not usable/,
	);
	assert.match(jql(jiraCfg({ projects: ['MAX', 'AP_P2'] }), { staleMinutes: '45' }, {}), /project in \("MAX", "AP_P2"\).*updated <= -45m/);
	assert.throws(() => jql(jiraCfg(), { staleMinutes: '45m OR 1=1' }, {}), /stale window is not usable/);
});

test('jira: comments come back oldest first as text, with mentions read as @name', async () => {
	let url;
	const fetchImpl = async (u) => {
		url = String(u);
		return new Response(
			JSON.stringify({
				comments: [
					{
						id: '10',
						author: { accountId: 'acc-1', displayName: 'Jane' },
						created: '2026-10-01T10:00:00.000+0000',
						body: textToAdf('Which format?\n\n[dev-factory] blocked: question'),
					},
					{ id: '11', author: { accountId: 'acc-2' }, created: '2026-10-01T11:00:00.000+0000', body: 'a plain string body' },
				],
			}),
			{ status: 200 },
		);
	};
	const src = jiraSource(jiraCfg(), { env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' }, fetchImpl });
	const c = await src.comments('APP-12');
	assert.match(url, /\/rest\/api\/3\/issue\/APP-12\/comment\?orderBy=created/);
	assert.deepEqual(
		c.map((x) => [x.id, x.editId, x.author]),
		[
			['10', '10', 'acc-1'],
			['11', '11', 'acc-2'],
		],
	);
	assert.match(c[0].body, /\[dev-factory\] blocked: question$/);
	assert.equal(c[1].body, 'a plain string body');
	await assert.rejects(src.comments('APP-12/../../x'), /not a Jira issue key/);
	await assert.rejects(
		jiraSource(jiraCfg(), { env: { JIRA_EMAIL: 'a', JIRA_API_TOKEN: 't' }, fetchImpl: async () => new Response('', { status: 403 }) }).comments(
			'APP-1',
		),
		/jira comments 403/,
	);
});

test('adf: text out of a document, and a document out of text with real mentions', () => {
	const doc = {
		type: 'doc',
		content: [
			{
				type: 'paragraph',
				content: [
					{ type: 'mention', attrs: { id: 'a1', text: '@Jane' } },
					{ type: 'text', text: ' please look' },
					{ type: 'hardBreak' },
					{ type: 'text', text: 'at https://x.test' },
				],
			},
			{
				type: 'bulletList',
				content: [
					{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
					{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
				],
			},
			{ type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }] },
			{ type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] },
		],
	};
	assert.equal(adfToText(doc), '@Jane please look\nat https://x.test\n\n- one\n- two\n\n> quoted\n\n```\nx = 1\n```');
	assert.equal(adfToText(null), '');
	const back = textToAdf('[~accountid:abc123] and @[def456|Omar] check\nthis\n\nsecond paragraph');
	assert.deepEqual(back.content[0].content[0], { type: 'mention', attrs: { id: 'abc123', text: '@abc123' } });
	assert.deepEqual(back.content[0].content[2], { type: 'mention', attrs: { id: 'def456', text: '@Omar' } });
	assert.ok(back.content[0].content.some((n) => n.type === 'hardBreak'));
	assert.equal(back.content.length, 2);
	assert.equal(textToAdf('').content.length, 1);
});

test('github: comments are read with their ids, authors and times, and the people on an issue are taggable', async () => {
	const cfg = cfgFor({ tasks: { source: 'github' }, sources: { github: { repo: 'o/r' } } });
	const gh = (args) => {
		if (args.includes('comments'))
			return JSON.stringify({ comments: [{ id: 'IC_1', author: { login: 'jane' }, createdAt: '2026-10-01T10:00:00Z', body: 'hello' }] });
		return JSON.stringify({ assignees: [{ login: 'jane' }], author: { login: 'omar' } });
	};
	const src = githubSource(cfg, { env: {}, gh });
	assert.deepEqual(await src.comments('GH-5'), [{ id: 'IC_1', author: 'jane', created: '2026-10-01T10:00:00Z', body: 'hello' }]);
	assert.deepEqual(await src.people('GH-5'), { assignee: '@jane', reporter: '@omar' });
});

test('local: the activity lines are the comments, a person’s reply is a line under Activity', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-local-c-'));
	const cfg = cfgFor({ tasks: { source: 'local' }, sources: { local: { dir: 'tasks' } } });
	fs.mkdirSync(path.join(root, 'tasks'));
	fs.writeFileSync(
		path.join(root, 'tasks/TASK-1-x.md'),
		'---\nkey: TASK-1\ntitle: X\nstate: ready\nlabels: [dev-factory]\nupdated: 2026-10-01T10:00:00.000Z\n---\nBody\n\n## Activity\n- 2026-10-01T10:00:00.000Z Which format?\n\n[dev-factory] blocked: question\n- 2026-10-01T11:00:00.000Z use CSV\n',
	);
	const src = localSource(cfg, { root, env: {} });
	const c = await src.comments('TASK-1');
	assert.equal(c.length, 2);
	assert.equal(c[1].body, 'use CSV');
	assert.equal(c[1].created, '2026-10-01T11:00:00.000Z');
});

test('jira: comments are read page by page, so a reply at the end of a long thread is seen', async () => {
	const urls = [];
	const mk = (from, n) =>
		Array.from({ length: n }, (_, i) => ({
			id: String(from + i),
			author: { accountId: 'a' },
			created: '2026-10-01T10:00:00.000+0000',
			body: `c${from + i}`,
		}));
	const fetchImpl = async (u) => {
		urls.push(String(u));
		const startAt = Number(new URL(String(u)).searchParams.get('startAt'));
		const page = startAt === 0 ? mk(0, 100) : startAt === 100 ? mk(100, 100) : mk(200, 5);
		return new Response(JSON.stringify({ comments: page, total: 205, startAt }), { status: 200 });
	};
	const src = jiraSource(jiraCfg(), { env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' }, fetchImpl });
	const c = await src.comments('APP-12');
	assert.equal(c.length, 205);
	assert.equal(c.at(-1).body, 'c204');
	assert.equal(urls.length, 3);
	// a source that never reports a total or an empty page cannot loop forever
	const stuck = jiraSource(jiraCfg(), {
		env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' },
		fetchImpl: async () => new Response(JSON.stringify({ comments: [] }), { status: 200 }),
	});
	assert.deepEqual(await stuck.comments('APP-12'), []);
});

test('local: a comment keeps its lines, so the marker line is found and a reply to a block is seen', async () => {
	const { findReplies } = await import('../scripts/comment-lib.mjs');
	const { src } = localFixture();
	const a = await src.create({ title: 'Add CSV export', body: 'Body' });
	await src.comment(a.key, '@Jane\n\nWhich format should the export use?\n\n[dev-factory] blocked: question');
	let c = await src.comments(a.key);
	assert.equal(c.length, 1);
	assert.match(c[0].body, /\n\[dev-factory\] blocked: question$/, 'the marker is a line of its own');
	assert.equal(findReplies(c).question?.id, c[0].id, 'and so the question is found');
	// a person answers by adding a line under Activity, as before
	const file = a.file;
	fs.appendFileSync(file, '- 2099-01-01T00:00:00.000Z use CSV, please\n');
	c = await src.comments(a.key);
	assert.equal(c.length, 2);
	assert.equal(findReplies(c).replies.at(-1).body, 'use CSV, please');
});

test('local: a title that starts with "[" stays a title, and a list field is still a list', async () => {
	const { src } = localFixture();
	const a = await src.create({ title: '[Bug] Export fails', body: 'Body', labels: ['dev-factory', 'bug'] });
	await src.setState(a.key, 'inProgress');
	const t = await src.get(a.key);
	assert.equal(t.title, '[Bug] Export fails');
	assert.deepEqual(t.labels, ['dev-factory', 'bug']);
});

// ---- status comments: a comment can be returned and edited ----

test('github comment returns the id from the printed URL', async () => {
	const calls = [];
	const gh = (args, input) => (calls.push({ args, input }), 'https://github.com/o/r/issues/5#issuecomment-987654\n');
	const src = githubSource(cfgFor({ tasks: { source: 'github' }, sources: { github: { repo: 'o/r' } } }), { env: {}, gh });
	assert.deepEqual(await src.comment('GH-5', 'hello'), { id: '987654' });
	assert.deepEqual(calls[0].args, ['issue', 'comment', '5', '--body-file', '-', '--repo', 'o/r']);
	assert.equal(calls[0].input, 'hello');
});

test('github editComment patches with the body on stdin and refuses a non-numeric id', async () => {
	const calls = [];
	const gh = (args, input) => (calls.push({ args, input }), '{}');
	const withRepo = githubSource(cfgFor({ tasks: { source: 'github' }, sources: { github: { repo: 'o/r' } } }), { env: {}, gh });
	await withRepo.editComment('GH-5', '987654', 'new body `$(rm -rf /)`');
	assert.deepEqual(calls[0].args, ['api', '-X', 'PATCH', 'repos/o/r/issues/comments/987654', '--input', '-']);
	assert.deepEqual(JSON.parse(calls[0].input), { body: 'new body `$(rm -rf /)`' });
	const noRepo = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	await noRepo.editComment('GH-5', '12', 'b');
	assert.equal(calls[1].args[3], 'repos/{owner}/{repo}/issues/comments/12');
	for (const bad of ['IC_kwDO', '12/../../x', '', '12 ', '-1'])
		await assert.rejects(withRepo.editComment('GH-5', bad, 'b'), /comment id/, `refused: ${JSON.stringify(bad)}`);
	assert.equal(calls.length, 2, 'nothing sent for a refused id');
});

test('github comments carry editId from the comment url', async () => {
	const gh = () =>
		JSON.stringify({
			comments: [
				{ id: 'IC_1', url: 'https://github.com/o/r/issues/5#issuecomment-111', author: { login: 'jane' }, createdAt: 'c', body: 'x' },
				{ id: 'IC_2', author: { login: 'omar' }, createdAt: 'd', body: 'y' },
			],
		});
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	const c = await src.comments('GH-5');
	assert.equal(c[0].id, 'IC_1', 'the id stays as it is: the frontier fingerprints it');
	assert.equal(c[0].editId, '111');
	assert.equal('editId' in c[1], false, 'no url, no editId');
});

test('local editComment replaces one activity line and keeps its timestamp', async () => {
	const { src } = localFixture();
	const a = await src.create({ title: 'A', body: 'Body' });
	const first = await src.comment(a.key, 'first\n\n[dev-factory] phase: claim started run=1');
	assert.deepEqual(first, { id: `${a.key}#0` });
	assert.deepEqual(await src.comment(a.key, 'person says hi'), { id: `${a.key}#1` });
	const before = await src.comments(a.key);
	assert.equal(before[0].editId, `${a.key}#0`);
	await src.editComment(a.key, `${a.key}#0`, 'edited\n\n[dev-factory] phase: build done run=1');
	const after = await src.comments(a.key);
	assert.equal(after.length, 2);
	assert.equal(after[0].created, before[0].created);
	assert.equal(after[0].body, 'edited\n\n[dev-factory] phase: build done run=1');
	assert.equal(after[1].body, 'person says hi');
	await assert.rejects(src.editComment(a.key, `${a.key}#7`, 'x'), /no comment/);
});

test('local editComment refuses another task’s id', async () => {
	const { src } = localFixture();
	const a = await src.create({ title: 'A', body: 'Body' });
	const b = await src.create({ title: 'B', body: 'Body' });
	await src.comment(a.key, 'a0');
	await src.comment(b.key, 'b0');
	await assert.rejects(src.editComment(a.key, `${b.key}#0`, 'x'), /not a comment of/);
	await assert.rejects(src.editComment(a.key, '0', 'x'), /not a comment of/);
	assert.equal((await src.comments(b.key))[0].body, 'b0');
});

test('a parentId is ignored by github and local', async () => {
	const calls = [];
	const gh = (args, input) => (calls.push({ args, input }), 'https://github.com/o/r/issues/5#issuecomment-3\n');
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	assert.deepEqual(await src.comment('GH-5', 'x', { parentId: '99' }), { id: '3' });
	assert.equal(calls[0].args.includes('99'), false);
	const { src: local } = localFixture();
	const a = await local.create({ title: 'A', body: 'Body' });
	assert.deepEqual(await local.comment(a.key, 'x', { parentId: '99' }), { id: `${a.key}#0` });
});

test('github self is the login gh is signed in as, read once', async () => {
	const calls = [];
	const gh = (args) => (calls.push(args), 'factory-bot\n');
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	assert.equal(await src.self(), 'factory-bot');
	assert.equal(await src.self(), 'factory-bot');
	assert.deepEqual(calls, [['api', 'user', '--jq', '.login']]);
});

// ---- notion writes (the adapter does them, so a pass needs no Notion MCP server) ----

const notionSrc = (api, over = {}) =>
	notionSource(cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1', ...over } } }), {
		env: { NOTION_TOKEN: 's' },
		fetchImpl: api.fetchImpl,
	});
const patchOf = (api, id) => api.calls.find((c) => c.method === 'PATCH' && c.path === `/v1/pages/${id}`);

test('notion: setState patches the status by the name the states map gives', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)] });
	assert.deepEqual(await notionSrc(api).setState('TASK-1', 'inProgress'), { key: 'TASK-1', state: 'inProgress' });
	assert.deepEqual(patchOf(api, 'p1').body.properties, { Status: { status: { name: 'In progress' } } });
});

test('notion: setState on a select-typed status property sends select, not status', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], schema: { ...NOTION_SCHEMA, Status: { type: 'select' } } });
	await notionSrc(api).setState('TASK-1', 'inReview');
	assert.deepEqual(patchOf(api, 'p1').body.properties, { Status: { select: { name: 'In review' } } });
});

test('notion: a status the database refuses leaves the page as it was and says which name it refused', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], fail: { '/v1/pages/p1': 400 } });
	await assert.rejects(() => notionSrc(api).setState('TASK-1', 'reviewed'), /Reviewed/, 'the message names the status, not just a 400');
	assert.equal(notionPage('p1', 1).properties.Status.status.name, 'Ready', 'nothing was moved');
});

test('notion: addLabel keeps the labels the page already has, removeLabel keeps the rest', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)] });
	const src = notionSrc(api);
	assert.deepEqual(await src.addLabel('TASK-1', 'factory-blocked'), { key: 'TASK-1', labels: ['dev-factory', 'factory-blocked'] });
	assert.deepEqual(patchOf(api, 'p1').body.properties.Tags.multi_select, [{ name: 'dev-factory' }, { name: 'factory-blocked' }]);
	assert.deepEqual(await src.removeLabel('TASK-1', 'factory-blocked'), { key: 'TASK-1', labels: ['dev-factory'] });
	assert.deepEqual(
		await src.addLabel('TASK-1', 'dev-factory'),
		{ key: 'TASK-1', labels: ['dev-factory'] },
		'a label it already has is not added twice',
	);
});

test('notion: link writes only the properties the database actually has', async () => {
	const api = notionApi({
		pages: [notionPage('p1', 1)],
		schema: { ...NOTION_SCHEMA, Branch: { type: 'url' }, 'Pull request': { type: 'url' } },
	});
	await notionSrc(api).link('TASK-1', { branch: 'task/TASK-1-x', pr: 'https://example.test/pull/7', qaVerdict: 'pass', evidence: ['a.png'] });
	const props = patchOf(api, 'p1').body.properties;
	assert.deepEqual(Object.keys(props).sort(), ['Branch', 'Pull request'], 'a property the database lacks is left out, not guessed');
	assert.equal(props['Pull request'].url, 'https://example.test/pull/7');
});

test('notion: link with nothing the database can hold makes no call at all', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)] });
	await notionSrc(api).link('TASK-1', { qaVerdict: 'pass' });
	assert.equal(patchOf(api, 'p1'), undefined);
});

test('notion: create files the task in the database with the factory label and returns its key', async () => {
	const api = notionApi({ pages: [], schema: { ...NOTION_SCHEMA, Type: { type: 'select' }, 'Blocked by': { type: 'relation' } } });
	const made = await notionSrc(api).create({ title: 'Add the quote card', body: 'What to build\nand why', type: 'story' });
	assert.equal(made.key, 'TASK-101');
	const post = api.calls.find((c) => c.method === 'POST' && c.path === '/v1/pages');
	assert.deepEqual(post.body.parent, { database_id: 'db1' });
	assert.deepEqual(post.body.properties.Name.title[0].text.content, 'Add the quote card');
	assert.deepEqual(post.body.properties.Tags.multi_select, [{ name: 'dev-factory' }]);
	assert.equal(post.body.properties.Type.select.name, 'story');
	assert.equal(post.body.children.length, 2, 'the description goes in as blocks, one per line');
});

test('notion: create relates its blockers when the database has the relation, and names them in the body when it does not', async () => {
	const withRel = notionApi({ pages: [notionPage('p9', 9)], schema: { ...NOTION_SCHEMA, 'Blocked by': { type: 'relation' } } });
	await notionSrc(withRel).create({ title: 'B', body: 'x', blockedBy: ['TASK-9'] });
	const post = withRel.calls.find((c) => c.method === 'POST' && c.path === '/v1/pages');
	assert.deepEqual(post.body.properties['Blocked by'].relation, [{ id: 'p9' }]);

	const without = notionApi({ pages: [notionPage('p9', 9)] });
	await notionSrc(without).create({ title: 'B', body: 'x', blockedBy: ['TASK-9'] });
	const plain = without.calls.find((c) => c.method === 'POST' && c.path === '/v1/pages');
	assert.equal(plain.body.properties['Blocked by'], undefined);
	assert.match(JSON.stringify(plain.body.children), /Blocked by: TASK-9/, 'a blocker is never silently dropped');
});

test('notion: get reads the page description, its labels and each blocker with whether it is done', async () => {
	const api = notionApi({
		pages: [notionPage('p2', 2, { 'Blocked by': { relation: [{ id: 'p9' }] } }), notionPage('p9', 9, { Status: { status: { name: 'Done' } } })],
		blocks: {
			p2: [
				{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'The couple accepts a quote.' }] } },
				{ type: 'bulleted_list_item', bulleted_list_item: { rich_text: [{ plain_text: 'the card shows the total' }] } },
				{ type: 'heading_2', heading_2: { rich_text: [{ plain_text: 'Acceptance criteria' }] } },
			],
		},
		comments: { p2: [notionComment('c1', '2026-10-15T10:00:00.000Z', 'Use the net total')] },
	});
	const got = await notionSrc(api).get('TASK-2');
	assert.equal(got.key, 'TASK-2');
	assert.equal(got.state, 'ready');
	assert.deepEqual(got.labels, ['dev-factory']);
	assert.deepEqual(got.blockedBy, [{ key: 'TASK-9', done: true }]);
	assert.match(got.body, /The couple accepts a quote\./);
	assert.match(got.body, /^- the card shows the total$/m, 'a list item is readable as a list item');
	assert.match(got.body, /^## Acceptance criteria$/m, 'a heading keeps its level, so the criteria section is findable');
	assert.deepEqual(got.comments, ['Use the net total']);
});

test('notion: init names the properties the database is missing and creates nothing', async () => {
	const short = notionApi({ pages: [], schema: { Name: { type: 'title' }, ID: { type: 'unique_id' } } });
	assert.deepEqual(await notionSrc(short).init(), { ok: false, missing: ['Status', 'Tags'] });
	assert.equal(
		short.calls.some((c) => c.method === 'PATCH' || c.method === 'POST'),
		false,
		"a Notion database's schema is a person's to change",
	);
	const full = notionApi({ pages: [] });
	assert.deepEqual(await notionSrc(full).init(), { ok: true, missing: [] });
});

// Attaching a screenshot needs Notion's file-upload flow, which the adapter does not do; the PR carries them. What it must not do
// is drop them quietly, so the property it could not write is named back to the caller.
test('notion: link names a files property it cannot write instead of dropping the evidence', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], schema: { ...NOTION_SCHEMA, Evidence: { type: 'files' } } });
	const out = await notionSrc(api).link('TASK-1', { evidence: ['/tmp/a.png', '/tmp/b.png'] });
	assert.deepEqual(out.skipped, ['Evidence']);
	assert.deepEqual(out.written, []);
});

// ---- notion comments (the last thing a pass needed the MCP server for) ----

test('notion: self is the integration the factory writes as, so a person’s comment is never edited', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], users: { me: { id: 'u-bot', name: 'factory' } } });
	assert.equal(await notionSrc(api).self(), 'u-bot');
	const unreadable = notionApi({ pages: [notionPage('p1', 1)] });
	assert.equal(await notionSrc(unreadable).self(), null, 'an integration that may not read users still works, it just never edits');
});

test('notion: comment posts to the page and returns the id of what it wrote', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)] });
	const made = await notionSrc(api).comment('TASK-1', 'phase: build done');
	assert.match(made.id, /^made-/);
	const post = api.calls.find((c) => c.method === 'POST' && c.path === '/v1/comments');
	assert.deepEqual(post.body.parent, { page_id: 'p1' });
	assert.equal(post.body.rich_text.map((t) => t.text.content).join(''), 'phase: build done');
});

test('notion: a comment carries the id that rewrites it, and editComment rewrites that one', async () => {
	const api = notionApi({
		pages: [notionPage('p1', 1)],
		comments: { p1: [notionComment('c1', '2026-10-15T10:00:00.000Z', 'phase: claim started', 'u-bot')] },
		per: 10,
	});
	const src = notionSrc(api);
	const [first] = await src.comments('TASK-1');
	assert.equal(first.editId, 'c1', 'the status comment can be found again');
	await src.editComment('TASK-1', 'c1', 'phase: build done');
	const patch = api.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/comments/c1');
	assert.equal(patch.body.rich_text.map((t) => t.text.content).join(''), 'phase: build done');
	assert.equal(patch.body.markdown, undefined, 'the endpoint takes rich_text or markdown, never both');
});

test('notion: a comment the integration did not write is not its to edit, and says so in the code the caller reads', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], fail: { 'PATCH /v1/comments/c1': 404 } });
	await assert.rejects(
		() => notionSrc(api).editComment('TASK-1', 'c1', 'x'),
		// scripts/tasks.mjs status falls back to a new comment on this code alone: a message alone would lose the phase
		(e) => e.code === NOT_MINE && /not mine to edit/i.test(e.message),
	);
});

test('notion: a write refused for want of the insert-comment capability says which capability to grant', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], fail: { 'POST /v1/comments': 403 } });
	await assert.rejects(() => notionSrc(api).comment('TASK-1', 'x'), /insert comment/i);
	await assert.rejects(() => notionSrc(api).comment('TASK-1', 'x'), /integration/i, 'and where to grant it');
});

test('notion is a source the scripts drive: its writes need no MCP server', () => {
	assert.ok(SCRIPTED.includes('notion'));
	assert.ok(!SCRIPTED.includes('jira'), 'jira still writes through its own server');
});

// The QA screenshots go on the task's Evidence property, which is what the gallery view in a Notion database shows. The upload is
// two calls plus a page update, and scripts/notion-upload-lib.mjs is the guard on which file and which URL may be touched.
const evidenceFile = (key, run, name) => {
	const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-ev-')), '.dev-factory', 'evidence', key, `run-${run}`);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	// the smallest real PNG, so the guard's own checks run on a true image
	fs.writeFileSync(
		file,
		Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex'),
	);
	return file;
};

test('notion: link uploads each screenshot and adds it to the Evidence files property', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], schema: { ...NOTION_SCHEMA, Evidence: { type: 'files' } } });
	const out = await notionSrc(api).link('TASK-1', { evidence: [evidenceFile('TASK-1', 3, 'quote.png'), evidenceFile('TASK-1', 3, 'card.png')] });
	assert.deepEqual(out.skipped, [], 'nothing was dropped');
	assert.deepEqual(out.written, ['Evidence']);
	assert.equal(api.calls.filter((c) => c.method === 'POST' && c.path === '/v1/file_uploads').length, 2, 'one upload per screenshot');
	assert.equal(api.calls.filter((c) => c.form).length, 2, 'and each file is actually sent');
	const files = patchOf(api, 'p1').body.properties.Evidence.files;
	assert.deepEqual(
		files.map((f) => f.type),
		['file_upload', 'file_upload'],
	);
	assert.match(files[0].file_upload.id, /^a+1$/);
});

test('notion: link keeps the evidence already on the page and reports a screenshot it could not send', async () => {
	const page = notionPage('p1', 1, { Evidence: { files: [{ type: 'file_upload', file_upload: { id: 'old-1' } }] } });
	const api = notionApi({ pages: [page], schema: { ...NOTION_SCHEMA, Evidence: { type: 'files' } }, fail: { send: 400 } });
	const out = await notionSrc(api).link('TASK-1', { evidence: [evidenceFile('TASK-1', 3, 'quote.png')] });
	assert.deepEqual(out.skipped, ['Evidence'], 'the caller is told, so the comment can say the PR carries them');
	assert.equal(api.calls.filter((c) => c.form).length, 1, 'the send was attempted and refused, not skipped');
	assert.equal(patchOf(api, 'p1'), undefined, 'and the files already there are left alone');
});

test('notion: link refuses a file outside the run’s evidence folder', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], schema: { ...NOTION_SCHEMA, Evidence: { type: 'files' } } });
	const stray = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-ev-')), 'secret.png');
	fs.writeFileSync(stray, 'x');
	const out = await notionSrc(api).link('TASK-1', { evidence: [stray] });
	assert.deepEqual(out.skipped, ['Evidence']);
	assert.equal(
		api.calls.some((c) => c.form),
		false,
		'nothing was sent',
	);
	assert.equal(
		api.calls.some((c) => c.path === '/v1/file_uploads'),
		true,
		'the upload was asked for; the guard stopped the file itself',
	);
});

// A run's status comment carries every phase of the run, and its Summary, Coverage and Evidence sections: scripts/status-lib.mjs
// keeps it within 30,000 characters. Notion's 2,000-character limit is per rich_text element, not per comment, so a long body is
// sent as several elements. Cutting it instead would drop the `[dev-factory] phase:` marker off the end, and parseStatus reads
// only the last line: the run would lose its phase history, and with it its resume position.
test('notion: a comment longer than one rich_text element is sent whole, in several elements', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)] });
	const body = `${'x'.repeat(9000)}\n[dev-factory] phase: ship done run=17 head=abc1234`;
	await notionSrc(api).comment('TASK-1', body);
	const post = api.calls.find((c) => c.method === 'POST' && c.path === '/v1/comments');
	assert.equal(post.body.rich_text.map((t) => t.text.content).join(''), body, 'nothing is lost');
	assert.ok(post.body.rich_text.length > 1, `one element holds 2000 characters; this needs several, got ${post.body.rich_text.length}`);
	for (const t of post.body.rich_text) assert.ok(t.text.content.length <= 2000, 'no element is over the limit');
	assert.match(
		post.body.rich_text.at(-1).text.content,
		/\[dev-factory\] phase: ship done run=17 head=abc1234$/,
		'the marker is the last thing in it',
	);
});

test('notion: editComment rewrites a long body whole as well', async () => {
	const api = notionApi({
		pages: [notionPage('p1', 1)],
		comments: { p1: [notionComment('c1', '2026-10-15T10:00:00.000Z', 'phase: claim started', 'u-bot')] },
	});
	const body = `${'y'.repeat(5000)}\n[dev-factory] phase: build done run=17 head=abc1234`;
	await notionSrc(api).editComment('TASK-1', 'c1', body);
	const patch = api.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/comments/c1');
	assert.equal(patch.body.rich_text.map((t) => t.text.content).join(''), body);
});

// Notion takes at most 100 blocks in the request that creates a page, so a longer description needs the rest appended.
test('notion: a description longer than one request is appended rather than cut', async () => {
	const api = notionApi({ pages: [], schema: NOTION_SCHEMA });
	const lines = Array.from({ length: 130 }, (_, i) => `line ${i + 1}`);
	await notionSrc(api).create({ title: 'Long', body: lines.join('\n') });
	const post = api.calls.find((c) => c.method === 'POST' && c.path === '/v1/pages');
	assert.equal(post.body.children.length, 100, 'the first request takes what it may');
	const appended = api.calls.filter((c) => c.method === 'PATCH' && /\/v1\/blocks\/.*\/children$/.test(c.path));
	assert.equal(appended.length, 1, 'and the rest follows');
	const all = [...post.body.children, ...appended.flatMap((c) => c.body.children)];
	assert.equal(all.length, 130);
	assert.equal(
		all
			.at(-1)
			.paragraph.rich_text.map((t) => t.text.content)
			.join(''),
		'line 130',
	);
});

test('notion: link names a property the database does not have, instead of dropping the fact', async () => {
	const api = notionApi({ pages: [notionPage('p1', 1)], schema: { ...NOTION_SCHEMA, Branch: { type: 'url' } } });
	const out = await notionSrc(api).link('TASK-1', { branch: 'https://example.test/tree/x', pr: 'https://example.test/pull/7' });
	assert.deepEqual(out.written, ['Branch']);
	assert.deepEqual(out.skipped, ['Pull request'], 'the database has no such property: the PR link has to go in the comment');
});

// ---- ready tasks without the factory label (unlabelled), which no pass picks up ----

test('local: unlabelled lists the ready tasks without tasks.label, and an ordinary list leaves them out', async () => {
	const { src } = localFixture();
	await src.create({ title: 'Tagged', body: 'x' });
	await src.create({ title: 'Untagged', body: 'x', labels: [] });
	await src.create({ title: 'Other label', body: 'x', labels: ['needs-research'] });
	await src.create({ title: 'Untagged, started', body: 'x', labels: [] });
	await src.setState('TASK-4', 'inProgress');
	assert.deepEqual(
		(await src.list({ states: ['ready'], unlabelled: true })).map((t) => t.key),
		['TASK-2', 'TASK-3'],
	);
	assert.deepEqual(
		(await src.list({ states: ['ready'] })).map((t) => t.key),
		['TASK-1'],
	);
});

test('github: unlabelled lists open issues without the label filter and keeps those without tasks.label', async () => {
	const { gh, calls } = fakeGh([
		issue(1),
		issue(2, { labels: [] }),
		issue(3, { labels: [{ name: 'bug' }] }),
		issue(4, { labels: [], state: 'CLOSED' }),
	]);
	const src = githubSource(cfgFor({ tasks: { source: 'github' } }), { env: {}, gh });
	assert.deepEqual(
		(await src.list({ states: ['ready'], unlabelled: true })).map((t) => t.key),
		['GH-2', 'GH-3'],
	);
	assert.equal(calls[0].args.includes('--label'), false, 'the query is not narrowed to the label it looks for the absence of');
});

test("notion: unlabelled asks for this repository's ready pages that do not contain the tag", async () => {
	const cfg = cfgFor({ tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1', project: 'acme/cube' } } });
	let filter;
	const page = {
		id: 'p5',
		last_edited_time: '2026-10-15T10:00:00Z',
		properties: {
			Name: { title: [{ plain_text: 'Untagged' }] },
			Status: { status: { name: 'Ready' } },
			Tags: { multi_select: [] },
			ID: { unique_id: { prefix: 'TASK', number: 592 } },
		},
	};
	const fetchImpl = async (url, init) => ({
		ok: true,
		json: async () =>
			url.endsWith('/databases/db1')
				? { properties: { Status: { type: 'status' }, Project: { type: 'select' } } }
				: ((filter = JSON.parse(init.body).filter), { results: [page] }),
	});
	const tasks = await notionSource(cfg, { env: { NOTION_TOKEN: 's' }, fetchImpl }).list({ states: ['ready'], unlabelled: true });
	assert.deepEqual(
		tasks.map((t) => t.key),
		['TASK-592'],
	);
	assert.deepEqual(filter.and[0], { property: 'Tags', multi_select: { does_not_contain: 'dev-factory' } });
	assert.deepEqual(filter.and[2], { property: 'Project', select: { equals: 'acme/cube' } });
});

test('jira: unlabelled matches issues with no labels or without tasks.label', () => {
	const cfg = cfgFor({ tasks: { source: 'jira' }, sources: { jira: { site: 'x.atlassian.net', projects: ['APP'] } } });
	const q = jql(cfg, { states: ['ready'], unlabelled: true }, {});
	assert.match(q, /\(labels is EMPTY OR labels != "dev-factory"\)/);
	assert.doesNotMatch(q, /labels = "dev-factory"/);
});
