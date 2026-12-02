// Notion task source. Listing, a task's comments and its people go over the Notion API with NOTION_TOKEN (an internal
// integration shared with the database, with the read-comments capability), so a scheduled pass can decide cheaply whether
// there is work and see a reply to a question; everything that writes is done by the session through the Notion MCP, as
// skills/task-source/notion.md describes.
//
// The database needs a title, a Status (status or select) property, a Tags (multi-select) property carrying
// tasks.label, and a unique-ID property so each page has a stable key such as TASK-12. An optional relation
// property named "Blocked by" (to the same database) expresses dependencies. When sources.notion.project is set, a
// "Project" property (select or text) holding that name keeps the factory to its own repository's tasks.
import { get } from '../config.mjs';
import { asList, matches, stateOf } from './common.mjs';

const VERSION = '2022-06-28';

export function notionSource(cfg, { env = process.env, fetchImpl = fetch } = {}) {
	const g = (k) => get(k, { config: cfg, env });
	const db = g('sources.notion.databaseId');
	const P = g('sources.notion.properties');
	const states = g('sources.notion.states');
	const label = g('tasks.label');
	const blockedLabel = g('tasks.blockedLabel');
	const headers = { Authorization: `Bearer ${env.NOTION_TOKEN}`, 'Notion-Version': VERSION, 'Content-Type': 'application/json' };
	const call = async (method, path, body) => {
		const r = await fetchImpl(`https://api.notion.com/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
		if (!r.ok) throw new Error(`notion ${method} ${path} ${r.status}`);
		return r.json();
	};

	let schema;
	const typeOf = async (name, fallback) => {
		schema ??= (await call('GET', `/databases/${db}`)).properties ?? {};
		return schema[name]?.type ?? fallback;
	};
	const project = g('sources.notion.project');

	const keyOf = (page) => {
		const u = page.properties?.[P.id]?.unique_id;
		return u ? `${u.prefix ?? 'TASK'}-${u.number}` : null;
	};
	const statusName = (page) => {
		const p = page.properties?.[P.status];
		return p?.status?.name ?? p?.select?.name;
	};
	const tags = (page) => (page.properties?.[P.labels]?.multi_select ?? []).map((t) => t.name);

	// A blocker is named by its task key (TASK-12), like every other task, so a caller can match it against a task
	// list; the page id is only the fallback for a page without a unique ID.
	const pageState = new Map();
	const blockerOf = async (pageId) => {
		if (!pageState.has(pageId)) {
			const page = await call('GET', `/pages/${pageId}`);
			pageState.set(pageId, { key: keyOf(page) ?? pageId, done: stateOf(statusName(page), states) === 'done' });
		}
		return pageState.get(pageId);
	};

	const normalise = async (page) => ({
		key: keyOf(page) ?? page.id,
		title: (page.properties?.[P.title]?.title ?? []).map((t) => t.plain_text).join(''),
		state: stateOf(statusName(page), states),
		updated: page.last_edited_time,
		labels: tags(page),
		type: page.properties?.[P.type]?.select?.name ?? 'task',
		pageId: page.id,
		blockedBy: await Promise.all((page.properties?.['Blocked by']?.relation ?? []).map((r) => blockerOf(r.id))),
	});

	// The page of a task key (TASK-12): the database row whose unique ID is that number.
	// When the ID property has a prefix, the key's must be the same: APP-1 is not TASK-1.
	const pageFor = async (key) => {
		const m = /^(.*)-(\d+)$/.exec(String(key));
		const res = m
			? await call('POST', `/databases/${db}/query`, { filter: { property: P.id, unique_id: { equals: Number(m[2]) } }, page_size: 1 })
			: null;
		const page = res?.results?.[0];
		const prefix = page?.properties?.[P.id]?.unique_id?.prefix;
		if (!page || (prefix && prefix !== m[1])) throw new Error(`no Notion page for ${key}`);
		return page;
	};
	// A page's created_by carries an id only: the name is looked up, and stays null when the integration may not read users.
	const person = async (u) => {
		if (!u?.id) return null;
		if (u.name) return { id: u.id, name: u.name };
		const name = await call('GET', `/users/${u.id}`).then(
			(r) => r?.name ?? null,
			() => null,
		);
		return { id: u.id, name };
	};

	return {
		name: 'notion',
		// the page's comments, oldest first, as text: [{ id, author, created, body }]. Paged: a reply is the newest comment.
		async comments(key) {
			const page = await pageFor(key);
			const all = [];
			let cursor;
			for (let pages = 0; pages < 50; pages++) {
				const q = new URLSearchParams({ block_id: page.id, page_size: '100' });
				if (cursor) q.set('start_cursor', cursor);
				const res = await call('GET', `/comments?${q}`);
				all.push(...(res.results ?? []));
				if (!res.has_more || !res.next_cursor) break;
				cursor = res.next_cursor;
			}
			return all
				.map((c) => ({
					id: String(c.id),
					author: c.created_by?.id ?? null,
					created: c.created_time,
					body: (c.rich_text ?? []).map((t) => t.plain_text ?? '').join(''),
				}))
				.sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
		},
		// who to ask: the first person in the Assignee property, and whoever created the page
		async people(key) {
			const page = await pageFor(key);
			return { assignee: await person(page.properties?.[P.assignee]?.people?.[0]), reporter: await person(page.created_by) };
		},
		async list(filter = {}) {
			const kind = await typeOf(P.status, 'status');
			const wanted = (filter.states ?? []).flatMap((s) => asList(states[s]));
			const clauses = [{ property: P.labels, multi_select: { contains: label } }];
			if (wanted.length) clauses.push({ or: wanted.map((n) => ({ property: P.status, [kind]: { equals: n } })) });
			// one database can serve several repositories: with a project set, only that repository's tasks are the factory's
			if (project && P.project) clauses.push({ property: P.project, [await typeOf(P.project, 'select')]: { equals: project } });
			if (filter.states?.includes('ready')) clauses.push({ property: P.labels, multi_select: { does_not_contain: blockedLabel } });
			const res = await call('POST', `/databases/${db}/query`, { filter: { and: clauses }, page_size: 50 });
			const tasks = await Promise.all((res.results ?? []).map(normalise));
			return tasks.filter((t) => matches(t, filter));
		},
	};
}
