// The comments the factory leaves for people, and the replies people leave back. Pure functions over comment text, so they are
// unit-tested and work for any tracker.
//
// A human-facing comment is short and tags the people who need to see it:
//
//   @assignee @reporter                          <- who is asked (assignee first, then reporter, nobody twice)
//
//   One paragraph of at most 280 characters.     <- what happened or what is asked, in plain words
//   Decision needed: <the ask, whole>            <- a block's question, on its own line and never cut (optional)
//
//   Done so far:                                 <- what the run got done before it stopped (optional)
//   - <one line each>
//
//   [dev-factory] blocked: question              <- the marker line, always last: the machine-readable part
//
// The marker line is how the factory finds its own comments again (a person's answer is a comment with no marker line after the
// question's), so text that came from outside is defanged: a task title or a person's words cannot forge one.
export const MARK = '[dev-factory]';
export const KINDS = ['phase', 'question', 'factory', 'summary', 'coverage', 'evidence'];
export const MAX_PARAGRAPH = 280;

// kind -> the words after `[dev-factory] ` on the marker line
const MARKER = {
	phase: 'phase',
	question: 'blocked: question',
	factory: 'blocked: factory',
	summary: 'summary',
	coverage: 'coverage',
	evidence: 'evidence',
};

// Any spelling of the marker inside untrusted text becomes a look-alike that no parser reads
export const defang = (text) => String(text ?? '').replace(/\[\s*dev-factory\s*\]/gi, '‹dev-factory›');

const oneLine = (t) => defang(t).replace(/\s+/g, ' ').trim();

// One paragraph: line breaks and runs of spaces collapsed, cut at a word boundary with an ellipsis when over the limit
export function paragraph(text, max = MAX_PARAGRAPH) {
	const t = oneLine(text);
	if (t.length <= max) return t;
	const cut = t.slice(0, max - 1);
	const at = cut.lastIndexOf(' ');
	return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

// Assignee first, then reporter, nobody twice. A person is a tag string ("@jane", "[~accountid:abc]") or { tag }.
export function tagLine(...people) {
	const seen = new Set();
	const out = [];
	for (const p of people) {
		const tag = typeof p === 'string' ? p.trim() : p?.tag?.trim();
		if (!tag || seen.has(tag.toLowerCase())) continue;
		seen.add(tag.toLowerCase());
		out.push(tag);
	}
	return out.join(' ');
}

export function markerLine(kind, detail = '') {
	if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
	const d = oneLine(detail).slice(0, 120);
	return `${MARK} ${MARKER[kind]}${d ? (kind === 'question' || kind === 'factory' ? ` ${d}` : `: ${d}`) : ''}`.replace(/: $/, '');
}

// A block's ask is what the person has to answer, so it is never cut: a question missing its last options cannot be answered. It
// is defanged and kept to one line like the headline. Progress lines are short facts (commit subjects, the QA and review state),
// each one line and cut like a paragraph of its own.
const MAX_PROGRESS_LINE = 200;
const askLine = (ask) => {
	const t = oneLine(ask);
	return t ? `Decision needed: ${t}` : '';
};
const progressList = (progress) =>
	(Array.isArray(progress) ? progress : [])
		.map((l) => paragraph(l, MAX_PROGRESS_LINE))
		.filter(Boolean)
		.map((l) => `- ${l}`);

export function compose({ kind, text, ask = '', progress = [], detail = '', assignee = null, reporter = null }) {
	const tags = tagLine(assignee, reporter);
	const body = paragraph(text);
	if (!body) throw new Error('a comment needs some text');
	const head = [body, askLine(ask)].filter(Boolean).join('\n');
	const done = progressList(progress);
	return [tags, head, done.length ? ['Done so far:', ...done].join('\n') : '', markerLine(kind, detail)].filter(Boolean).join('\n\n');
}

// The same comment as an Atlassian Document Format document, with real mention nodes for the people tagged. A wiki token such as
// [~accountid:abc] written into a comment through an MCP server can arrive as literal text; a mention node always notifies.
// people: [{ id, name }]
export function composeAdf({ kind, text, ask = '', progress = [], detail = '', people = [] }) {
	const body = paragraph(text);
	if (!body) throw new Error('a comment needs some text');
	const seen = new Set();
	const mentions = [];
	for (const p of people) {
		if (!p?.id || seen.has(p.id)) continue;
		seen.add(p.id);
		if (mentions.length) mentions.push({ type: 'text', text: ' ' });
		mentions.push({ type: 'mention', attrs: { id: p.id, text: `@${p.name ?? p.id}` } });
	}
	const content = [];
	if (mentions.length) content.push({ type: 'paragraph', content: mentions });
	content.push({ type: 'paragraph', content: [{ type: 'text', text: body }] });
	if (askLine(ask)) content.push({ type: 'paragraph', content: [{ type: 'text', text: askLine(ask) }] });
	const done = progressList(progress);
	if (done.length) content.push({ type: 'paragraph', content: [{ type: 'text', text: ['Done so far:', ...done].join('\n') }] });
	content.push({ type: 'paragraph', content: [{ type: 'text', text: markerLine(kind, detail) }] });
	return { version: 1, type: 'doc', content };
}

const escapeHtml = (t) =>
	String(t ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');

// The same comment as HTML, for an MCP server whose comment tool takes HTML. A wiki token such as [~accountid:abc] or ADF JSON can
// arrive as literal text there; a mention element becomes a real mention where the server converts HTML to the tracker's format. The
// text, the ask, the progress and the marker line go through the same steps as in compose, so they are defanged and limited, then
// escaped: the marker line stays plain text and last.
// people: [{ id, name }]
export function composeHtml({ kind, text, ask = '', progress = [], detail = '', people = [] }) {
	const body = paragraph(text);
	if (!body) throw new Error('a comment needs some text');
	const seen = new Set();
	const mentions = [];
	for (const p of people) {
		if (!p?.id || seen.has(p.id)) continue;
		seen.add(p.id);
		mentions.push(`<span data-type="mention" data-user-id="${escapeHtml(p.id)}">@${escapeHtml(p.name ?? p.id)}</span>`);
	}
	const parts = [];
	if (mentions.length) parts.push(`<p>${mentions.join(' ')}</p>`);
	parts.push(`<p>${escapeHtml(body)}</p>`);
	if (askLine(ask)) parts.push(`<p>${escapeHtml(askLine(ask))}</p>`);
	const done = progressList(progress);
	if (done.length) parts.push(`<p>${['Done so far:', ...done].map(escapeHtml).join('<br>')}</p>`);
	parts.push(`<p>${escapeHtml(markerLine(kind, detail))}</p>`);
	return parts.join('');
}

// ---- reading comments back ----

// The factory's marker on a comment: the last line that starts with it. -> { name, rest, key } or null.
export function markerOf(body) {
	const lines = String(body ?? '').split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = /^\s*\[dev-factory\]\s+([a-z][a-z-]*)\s*(?::\s*(.*))?$/i.exec(lines[i]);
		if (!m) continue;
		const name = m[1].toLowerCase();
		const rest = (m[2] ?? '').trim();
		const first =
			rest
				.split(/\s+/)[0]
				?.toLowerCase()
				.replace(/[^a-z-]/g, '') ?? '';
		return { name, rest, key: name === 'blocked' && first ? `blocked:${first}` : name };
	}
	return null;
}

// comments: [{ id, author, created, body }] oldest first. The newest question the factory asked, and the comments a person wrote
// after it that carry no marker line (a quoted marker line starts with ">" and does not count as one). A later `blocked: factory`
// marker withdraws the question; a marker comment after a reply means the reply was already taken up, so only what follows the
// last marker counts.
// `ignoreAuthors` are the ids or names of accounts whose comments never count as an answer (the factory's own account, automation).
export function findReplies(comments, { ignoreAuthors = [] } = {}) {
	const list = comments ?? [];
	const ignored = new Set((ignoreAuthors ?? []).map((a) => String(a).toLowerCase()));
	const byIgnored = (c) => c.author != null && ignored.has(String(c.author).toLowerCase());
	let q = -1;
	for (let i = list.length - 1; i >= 0; i--) {
		if (markerOf(list[i].body)?.key === 'blocked:question') {
			q = i;
			break;
		}
	}
	if (q < 0) return { question: null, replies: [], cancelled: false };
	let last = q;
	let cancelled = false;
	for (let i = q + 1; i < list.length; i++) {
		const m = markerOf(list[i].body);
		if (!m) continue;
		last = i;
		if (m.key === 'blocked:factory') cancelled = true;
	}
	const replies = cancelled ? [] : list.slice(last + 1).filter((c) => String(c.body ?? '').trim() && !byIgnored(c));
	return { question: list[q], replies, cancelled };
}

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A comment asks for a fix pass when a line starts with the fix phrase as a whole word ("fixed" and "fix-up" do not count)
export const isFixLine = (body, fixComment = 'dev-factory fix') => {
	const phrase = String(fixComment ?? '').replace(/^\//, '');
	return !!phrase && new RegExp(`^\\s*/?${escapeRe(phrase)}(?![\\w-])`, 'im').test(String(body ?? ''));
};

// The fix request on a ticket: the newest comment with a fix line and no marker line of its own, while the PR is open and until
// a factory comment (any marker) follows it. -> the comment or null
export function findFixRequest(comments, { fixComment = 'dev-factory fix', prOpen = false } = {}) {
	if (!prOpen) return null;
	const list = comments ?? [];
	for (let i = list.length - 1; i >= 0; i--) {
		if (markerOf(list[i].body)) return null; // the factory spoke last, or after the request
		if (isFixLine(list[i].body, fixComment)) return list[i];
	}
	return null;
}
