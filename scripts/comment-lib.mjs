// The comments the factory leaves for people, and the replies people leave back. Pure functions over comment text, so they are
// unit-tested and work for any tracker.
//
// A human-facing comment is short and tags the people who need to see it:
//
//   @assignee @reporter                          <- who is asked (assignee first, then reporter, nobody twice)
//
//   One paragraph of at most 280 characters.     <- what happened or what is asked, in plain words
//   Decision needed: <the ask, whole>            <- a block's question, on its own line, cut only past MAX_COMMENT (optional)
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

// A block's ask is what the person has to answer, so it is not cut for length like the headline: a question missing its last
// options cannot be answered. It is defanged and kept to one line like the headline. Progress lines are short facts (commit
// subjects, the QA and review state), each one line and cut like a paragraph of its own.
//
// Two guards on what came from outside. A bare @name in the ask or a progress line (a commit subject such as "Bump @types/node")
// would ping whoever owns that name, so it is shown as code: backticks in text, <code> in HTML, a code mark in ADF. Only the tag
// line notifies anyone. And a whole comment is never longer than MAX_COMMENT, below GitHub's 65,536 and Jira's 32,767 character
// limits, because a tracker refuses a longer one and the person then gets nothing: the progress lines go first, last line first,
// then the ask is cut with a note that says how many characters are missing.
export const MAX_COMMENT = 30000;
const MAX_PROGRESS_LINE = 200;
const ASK_PREFIX = 'Decision needed: ';
const MENTION = /(?<![\w`])@[A-Za-z0-9](?:[\w-]|[./](?=\w))*/g;

// text -> [{ text, mention }] in order, a mention being a bare @name
function segments(text) {
	const out = [];
	let at = 0;
	for (const m of text.matchAll(MENTION)) {
		if (m.index > at) out.push({ text: text.slice(at, m.index), mention: false });
		out.push({ text: m[0], mention: true });
		at = m.index + m[0].length;
	}
	if (at < text.length) out.push({ text: text.slice(at), mention: false });
	return out;
}
const quietText = (t) =>
	segments(t)
		.map((s) => (s.mention ? `\`${s.text}\`` : s.text))
		.join('');

const progressItems = (progress) => (Array.isArray(progress) ? progress : []).map((l) => paragraph(l, MAX_PROGRESS_LINE)).filter(Boolean);

// The ask and progress lines that fit: render(ask, items) is the whole comment and size(rendered) its length in the tracker.
function fit(ask, items, size) {
	let kept = [...items];
	while (kept.length && size(ask, kept) > MAX_COMMENT) kept = kept.slice(0, -1);
	let over = size(ask, kept) - MAX_COMMENT;
	if (over <= 0 || !ask) return { ask, items: kept };
	let keep = ask.length;
	let cut = ask;
	while (over > 0 && keep > 0) {
		keep = Math.max(0, keep - over);
		cut = `${ask.slice(0, keep)} (cut: ${ask.length - keep} more characters)`;
		over = size(cut, kept) - MAX_COMMENT;
	}
	return { ask: cut, items: kept };
}

export function compose({ kind, text, ask = '', progress = [], detail = '', assignee = null, reporter = null }) {
	const tags = tagLine(assignee, reporter);
	const body = paragraph(text);
	if (!body) throw new Error('a comment needs some text');
	const marker = markerLine(kind, detail);
	const render = (a, items) =>
		[
			tags,
			[body, a ? ASK_PREFIX + quietText(a) : ''].filter(Boolean).join('\n'),
			items.length ? ['Done so far:', ...items.map((l) => `- ${quietText(l)}`)].join('\n') : '',
			marker,
		]
			.filter(Boolean)
			.join('\n\n');
	const f = fit(oneLine(ask), progressItems(progress), (a, items) => render(a, items).length);
	return render(f.ask, f.items);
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
	const marker = markerLine(kind, detail);
	// a bare @name becomes a text node with a code mark; the prefix joins the plain text that follows it
	const quiet = (prefix, t) => {
		const segs = segments(t);
		if (segs[0] && !segs[0].mention) segs[0] = { text: prefix + segs[0].text, mention: false };
		else segs.unshift({ text: prefix, mention: false });
		return segs.map((s) => (s.mention ? { type: 'text', text: s.text, marks: [{ type: 'code' }] } : { type: 'text', text: s.text }));
	};
	const render = (a, items) => {
		const content = [];
		if (mentions.length) content.push({ type: 'paragraph', content: mentions });
		content.push({ type: 'paragraph', content: [{ type: 'text', text: body }] });
		if (a) content.push({ type: 'paragraph', content: quiet(ASK_PREFIX, a) });
		// one line each, separated by hardBreak nodes as textToAdf writes them: a newline inside a text node is not a line break
		if (items.length)
			content.push({
				type: 'paragraph',
				content: [{ type: 'text', text: 'Done so far:' }, ...items.flatMap((l) => [{ type: 'hardBreak' }, ...quiet('- ', l)])],
			});
		content.push({ type: 'paragraph', content: [{ type: 'text', text: marker }] });
		return { version: 1, type: 'doc', content };
	};
	const textLength = (doc) => doc.content.reduce((n, p) => n + p.content.reduce((m, x) => m + (x.text ?? ' ').length, 0) + 2, 0);
	const f = fit(oneLine(ask), progressItems(progress), (a, items) => textLength(render(a, items)));
	return render(f.ask, f.items);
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
	const marker = markerLine(kind, detail);
	const quiet = (t) =>
		segments(t)
			.map((s) => (s.mention ? `<code>${escapeHtml(s.text)}</code>` : escapeHtml(s.text)))
			.join('');
	const render = (a, items) => {
		const parts = [];
		if (mentions.length) parts.push(`<p>${mentions.join(' ')}</p>`);
		parts.push(`<p>${escapeHtml(body)}</p>`);
		if (a) parts.push(`<p>${escapeHtml(ASK_PREFIX)}${quiet(a)}</p>`);
		if (items.length) parts.push(`<p>${['Done so far:', ...items.map((l) => `- ${quiet(l)}`)].join('<br>')}</p>`);
		parts.push(`<p>${escapeHtml(marker)}</p>`);
		return parts.join('');
	};
	const f = fit(oneLine(ask), progressItems(progress), (a, items) => render(a, items).length);
	return render(f.ask, f.items);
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
