// Notion task source, read and written over the Notion API with NOTION_TOKEN (an internal integration shared with the database).
// Everything scripts/tasks.mjs asks of a source is done here, as it is for local and github: listing, a task's description and
// comments, moving it, its labels, the run's status comment, the branch and PR links, the QA screenshots and creating a task. A
// scheduled pass therefore needs no Notion MCP server at all. The capabilities the integration needs are in
// skills/task-source/notion.md.
//
// The database needs a title, a Status (status or select) property, a Tags (multi-select) property carrying
// tasks.label, and a unique-ID property so each page has a stable key such as TASK-12. An optional relation
// property named "Blocked by" (to the same database) expresses dependencies. When sources.notion.project is set, a
// "Project" property (select or text) holding that name keeps the factory to its own repository's tasks.
import { get } from '../config.mjs';
import { upload } from '../notion-upload-lib.mjs';
import { asList, matches, stateOf } from './common.mjs';

const VERSION = '2022-06-28';
// The integration may only rewrite comments it wrote itself; Notion answers 404 for anyone else's, which is not an error to
// report but a fact to act on: the caller writes a new comment instead (scripts/tasks.mjs status).
export const NOT_MINE = 'not_mine';
// Notion's own bounds: characters in one rich_text element, elements in one of its arrays, and blocks in one children request.
const RICH_TEXT_LIMIT = 2000;
const RICH_TEXT_ELEMENTS = 100;
const BLOCKS_PER_REQUEST = 100;
const CONTENT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const contentType = (name) => CONTENT_TYPES[String(name).split('.').pop().toLowerCase()] ?? 'application/octet-stream';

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
		if (!r.ok) throw Object.assign(new Error(`notion ${method} ${path} ${r.status}`), { status: r.status });
		return r.json();
	};

	let schema;
	let selfId;
	// A comment write the integration is not allowed to make. The capability is off by default and is a person's to grant, so the
	// message says which one and where, instead of a bare 403 a pass cannot act on.
	const refusals = async (fn) => {
		try {
			return await fn();
		} catch (e) {
			if (e.status === 403)
				throw new Error(
					`Notion refused the comment: the integration needs the insert comment capability (grant it on the integration's page, beside read comments) (${e.message})`,
				);
			throw e;
		}
	};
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

	// Whether the database has a property at all: one it lacks is left out of a write rather than guessed at, because Notion
	// refuses a whole page update for one unknown property and the task would stop moving.
	const has = async (name) => Boolean(name) && (await typeOf(name, null)) !== null;
	// Notion's 2,000-character limit is per rich_text element, not per comment, so a long body goes as several elements rather
	// than being cut: a run's status comment carries every phase and its Summary, Coverage and Evidence sections, and parseStatus
	// reads the `[dev-factory] phase:` marker off the last line, which a cut would take away with the rest of the tail.
	const rich = (text) => {
		const whole = String(text);
		const out = [];
		for (let i = 0; i < whole.length && out.length < RICH_TEXT_ELEMENTS; i += RICH_TEXT_LIMIT)
			out.push({ type: 'text', text: { content: whole.slice(i, i + RICH_TEXT_LIMIT) } });
		return out.length ? out : [{ type: 'text', text: { content: '' } }];
	};
	// A value in the shape the property's own type takes. null means this property cannot hold it, so the write leaves it out.
	const valueFor = (type, value) => {
		const list = asList(value).filter((v) => v != null && v !== '');
		switch (type) {
			case 'title':
				return { title: rich(value) };
			case 'rich_text':
				return { rich_text: rich(asList(value).join(', ')) };
			case 'url':
				return { url: String(value) };
			case 'select':
				return { select: { name: String(value) } };
			case 'status':
				return { status: { name: String(value) } };
			case 'multi_select':
				return { multi_select: list.map((name) => ({ name: String(name) })) };
			case 'checkbox':
				return { checkbox: Boolean(value) };
			case 'number':
				return { number: Number(value) };
			case 'relation':
				return { relation: list.map((id) => ({ id: String(id) })) };
			default:
				return null;
		}
	};
	const patch = (pageId, properties) => call('PATCH', `/pages/${pageId}`, { properties });
	// One screenshot into Notion's file store: ask for an upload, send the bytes, and answer with the upload's id, or null when
	// anything refused it. scripts/notion-upload-lib.mjs is the guard on what may be sent and where: only an image under the run's
	// own .dev-factory/evidence/<KEY>/run-<N>/ folder, only to the URL Notion just handed out, only up to its single-part limit.
	const sendFile = async (file) => {
		try {
			const name = String(file).split('/').pop();
			const made = await call('POST', '/file_uploads', { filename: name, content_type: contentType(name) });
			if (!made?.upload_url || !made?.id) return null;
			const sent = await upload(
				{ file, url: made.upload_url, headers: [`Authorization: Bearer ${env.NOTION_TOKEN}`, `Notion-Version: ${VERSION}`] },
				fetchImpl,
			);
			return sent.ok ? made.id : null;
		} catch {
			return null;
		}
	};
	// The source's own name for a logical state; the first when the setting lists several.
	const stateName = (state) => asList(states[state])[0];
	const RELATION = 'Blocked by';

	const blockText = (b) => {
		const text = (b[b.type]?.rich_text ?? []).map((t) => t.plain_text ?? '').join('');
		switch (b.type) {
			case 'heading_1':
				return `# ${text}`;
			case 'heading_2':
				return `## ${text}`;
			case 'heading_3':
				return `### ${text}`;
			case 'bulleted_list_item':
				return `- ${text}`;
			case 'numbered_list_item':
				return `1. ${text}`;
			case 'to_do':
				return `- [${b.to_do?.checked ? 'x' : ' '}] ${text}`;
			case 'quote':
				return `> ${text}`;
			case 'code':
				return `\`\`\`\n${text}\n\`\`\``;
			default:
				return text;
		}
	};
	// The page's own description, as the text a builder reads. Only the top-level blocks: a task's criteria live there, and
	// walking every nesting level would cost a request per block.
	const bodyOf = async (pageId) => {
		const out = [];
		let cursor;
		for (let pages = 0; pages < 10; pages++) {
			const q = new URLSearchParams({ page_size: '100' });
			if (cursor) q.set('start_cursor', cursor);
			const res = await call('GET', `/blocks/${pageId}/children?${q}`);
			out.push(...(res.results ?? []).map(blockText));
			if (!res.has_more || !res.next_cursor) break;
			cursor = res.next_cursor;
		}
		return out.join('\n').trim();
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
					// the id that rewrites this one comment; the same value as `id` here, kept separate because the github adapter's
					// two ids differ and scripts/status-lib.mjs reads editId from both
					editId: String(c.id),
					author: c.created_by?.id ?? null,
					created: c.created_time,
					body: (c.rich_text ?? []).map((t) => t.plain_text ?? '').join(''),
				}))
				.sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
		},
		// The integration the factory writes as, so a status comment is edited only when it is the factory's own. An integration
		// that may not read users answers null, and then nothing is ever edited: a new comment carries each phase.
		async self() {
			if (selfId === undefined)
				selfId = await call('GET', '/users/me').then(
					(u) => u?.id ?? null,
					() => null,
				);
			return selfId;
		},
		// A comment on the task's page. parentId names a discussion to reply in, when the caller has one.
		async comment(key, text, { parentId } = {}) {
			const parent = parentId ? { discussion_id: parentId } : { page_id: (await pageFor(key)).id };
			const made = await refusals(() =>
				call('POST', '/comments', { ...(parentId ? { discussion_id: parentId } : { parent }), rich_text: rich(text) }),
			);
			return { id: String(made.id) };
		},
		// Rewrites one comment: the run's status comment, so a run's phases stay in one place instead of one comment per phase.
		async editComment(key, editId, text) {
			if (!editId) throw new Error('editComment needs the id of the comment to rewrite');
			try {
				const out = await refusals(() => call('PATCH', `/comments/${editId}`, { rich_text: rich(text) }));
				return { id: String(out.id) };
			} catch (e) {
				if (e.status === 404)
					throw Object.assign(new Error(`Notion comment ${editId} is not mine to edit (another author wrote it)`), { code: NOT_MINE });
				throw e;
			}
		},
		// who to ask: the first person in the Assignee property, and whoever created the page
		async people(key) {
			const page = await pageFor(key);
			return { assignee: await person(page.properties?.[P.assignee]?.people?.[0]), reporter: await person(page.created_by) };
		},
		async list(filter = {}) {
			const kind = await typeOf(P.status, 'status');
			const wanted = (filter.states ?? []).flatMap((s) => asList(states[s]));
			// unlabelled: this repository's tasks without tasks.label, which no pass picks up
			const clauses = [{ property: P.labels, multi_select: { [filter.unlabelled ? 'does_not_contain' : 'contains']: label } }];
			if (wanted.length) clauses.push({ or: wanted.map((n) => ({ property: P.status, [kind]: { equals: n } })) });
			// one database can serve several repositories: with a project set, only that repository's tasks are the factory's
			if (project && P.project) clauses.push({ property: P.project, [await typeOf(P.project, 'select')]: { equals: project } });
			if (filter.states?.includes('ready')) clauses.push({ property: P.labels, multi_select: { does_not_contain: blockedLabel } });
			const res = await call('POST', `/databases/${db}/query`, { filter: { and: clauses }, page_size: 50 });
			const tasks = await Promise.all((res.results ?? []).map(normalise));
			return tasks.filter((t) => matches(t, filter));
		},
		// The task as a builder is given it: its properties, the page's description and its comments.
		async get(key) {
			const page = await pageFor(key);
			const task = await normalise(page);
			return { ...task, body: await bodyOf(page.id), comments: (await this.comments(key)).map((c) => c.body) };
		},
		// Moves the task. A workflow that refuses the status answers 400 for the whole update, so the page is left as it was and
		// the error names the status: a pass can then comment and carry on instead of reporting a bare 400.
		async setState(key, state) {
			const page = await pageFor(key);
			const name = stateName(state);
			if (!name) throw new Error(`sources.notion.states has no name for ${state}`);
			const value = valueFor(await typeOf(P.status, 'status'), name);
			try {
				await patch(page.id, { [P.status]: value });
			} catch (e) {
				throw new Error(`Notion refused the status ${name} for ${key} (${e.message})`);
			}
			return { key, state };
		},
		async addLabel(key, name) {
			const page = await pageFor(key);
			const labels = tags(page);
			if (labels.includes(name)) return { key, labels };
			const next = [...labels, name];
			await patch(page.id, { [P.labels]: valueFor('multi_select', next) });
			return { key, labels: next };
		},
		async removeLabel(key, name) {
			const page = await pageFor(key);
			const labels = tags(page);
			if (!labels.includes(name)) return { key, labels };
			const next = labels.filter((l) => l !== name);
			await patch(page.id, { [P.labels]: valueFor('multi_select', next) });
			return { key, labels: next };
		},
		// Where the work is, in the properties the database holds for it. A property the database lacks is left out; a files
		// property is named in `skipped` instead, because attaching a screenshot needs Notion's file-upload flow and the PR
		// already carries them.
		async link(key, { branch, pr, qaVerdict, evidence } = {}) {
			const wanted = [
				[P.branch, branch],
				[P.pullRequest, pr],
				[P.qaVerdict, qaVerdict],
			];
			const properties = {};
			const skipped = [];
			for (const [name, value] of wanted) {
				if (value == null || value === '') continue;
				// a property the database does not have, or one whose type cannot hold the value, is named back to the caller: the
				// run's comment then carries the fact instead of it going missing
				if (!name || !(await has(name))) {
					skipped.push(name || '(unnamed property)');
					continue;
				}
				const v = valueFor(await typeOf(name, null), value);
				if (v) properties[name] = v;
				else skipped.push(name);
			}
			// The screenshots: a files property takes them as uploads, which is what a Notion gallery view shows. A text property
			// takes their names instead. Either way a screenshot that cannot go up is reported, never dropped in silence: the PR
			// carries them too, and the run's comment can say so.
			const shots = asList(evidence).filter(Boolean);
			if (shots.length && (await has(P.evidence))) {
				const type = await typeOf(P.evidence, null);
				if (type === 'files') {
					const page = await pageFor(key);
					const ids = [];
					for (const file of shots) {
						const made = await sendFile(file);
						if (made) ids.push({ type: 'file_upload', file_upload: { id: made } });
					}
					if (ids.length === shots.length) properties[P.evidence] = { files: [...(page.properties?.[P.evidence]?.files ?? []), ...ids] };
					else skipped.push(P.evidence);
				} else {
					const v = valueFor(
						type,
						shots.map((f) => String(f).split('/').pop()),
					);
					if (v) properties[P.evidence] = v;
					else skipped.push(P.evidence);
				}
			}
			if (!Object.keys(properties).length) return { key, written: [], skipped };
			const page = await pageFor(key);
			await patch(page.id, properties);
			return { key, written: Object.keys(properties), skipped };
		},
		// Files a task. Its blockers go into the relation property when the database has one, and into the description
		// otherwise, where parseBlockedBy reads them: a blocker is never dropped.
		async create({ title, body = '', type, labels = [label], blockedBy = [], parent }) {
			const properties = { [P.title]: valueFor('title', title) };
			if (await has(P.labels)) properties[P.labels] = valueFor('multi_select', [...new Set(labels)].filter(Boolean));
			if (type && (await has(P.type))) properties[P.type] = valueFor(await typeOf(P.type, 'select'), type);
			if (project && (await has(P.project))) properties[P.project] = valueFor(await typeOf(P.project, 'select'), project);
			const ready = stateName('ready');
			if (ready && (await has(P.status))) properties[P.status] = valueFor(await typeOf(P.status, 'status'), ready);
			const related = await has(RELATION);
			if (related && blockedBy.length) {
				const ids = [];
				for (const ref of blockedBy) ids.push((await pageFor(ref)).id);
				properties[RELATION] = valueFor('relation', ids);
			}
			const text = [body, !related && blockedBy.length ? `\nBlocked by: ${blockedBy.join(', ')}` : '', parent ? `\nParent: ${parent}` : '']
				.filter(Boolean)
				.join('\n');
			const blocks = text
				.split('\n')
				.filter((l) => l.trim())
				.map((line) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: rich(line) } }));
			const page = await call('POST', '/pages', {
				parent: { database_id: db },
				properties,
				children: blocks.slice(0, BLOCKS_PER_REQUEST),
			});
			// a description longer than one request takes: the rest is appended, never dropped
			for (let i = BLOCKS_PER_REQUEST; i < blocks.length; i += BLOCKS_PER_REQUEST)
				await call('PATCH', `/blocks/${page.id}/children`, { children: blocks.slice(i, i + BLOCKS_PER_REQUEST) });
			return { key: keyOf(page) ?? page.id };
		},
		// What the database must have for the factory to work in it. Nothing is created: a Notion schema is a person's.
		async init() {
			const missing = [];
			for (const name of [P.title, P.status, P.labels, P.id]) if (!(await has(name))) missing.push(name);
			return { ok: !missing.length, missing };
		},
	};
}
