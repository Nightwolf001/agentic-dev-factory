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
// A decision an agent made for a person (kind `decision`) has no headline: its paragraph is three lines, `Chose: <option>`,
// `Why: <why>` and `Follow-up: <the option passed over>`, each cut like a paragraph, and its marker is
// `[dev-factory] decision: <option, cut at 120>`. parseDecisions reads them back.
//
// A run's TL;DR (kind `tldr`, from scripts/report-lib.mjs) is the tag line, the verdict (a paragraph), 3 to 5 bullets of at most
// 100 characters, the numbers line with `Report: <link>` under it (an https link only, else left out) and the marker
// `[dev-factory] tldr: <detail>`. It is a factory comment like any other: a reply or fix request before it counts as taken up, and
// it is not a phase, so resume counting does not see it.
//
// The marker line is how the factory finds its own comments again (a person's answer is a comment with no marker line after the
// question's), so text that came from outside is defanged: a task title or a person's words cannot forge one.
export const MARK = '[dev-factory]';
export const KINDS = ['phase', 'question', 'factory', 'decision', 'summary', 'coverage', 'evidence', 'report', 'tldr'];
export const MAX_PARAGRAPH = 280;

// kind -> the words after `[dev-factory] ` on the marker line
const MARKER = {
	phase: 'phase',
	question: 'blocked: question',
	factory: 'blocked: factory',
	decision: 'decision',
	summary: 'summary',
	coverage: 'coverage',
	evidence: 'evidence',
	report: 'report', // the QA report's PR comment (scripts/report-lib.mjs), found again by this marker to be edited
	tldr: 'tldr',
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

// A decision's three lines, and the detail its marker carries: [lines, detail], or null for any other kind
const DECISION_LINES = [
	['option', 'Chose: '],
	['why', 'Why: '],
	['followup', 'Follow-up: '],
];
function decisionParts(kind, decision) {
	if (kind !== 'decision') return null;
	const option = paragraph(decision?.option);
	if (!option) throw new Error('a decision needs an option (what was chosen)');
	const lines = DECISION_LINES.map(([k, prefix]) => [prefix, k === 'option' ? option : paragraph(decision?.[k])]).filter(([, v]) => v);
	return { lines, detail: decision.option };
}

// A TL;DR's parts, each defanged and cut: { verdict, bullets, numbers, link }, or null for any other kind
export const MAX_TLDR_BULLET = 100;
export const MAX_TLDR_BULLETS = 5;
const HTTPS_LINK = /^https:\/\/[^\s<>"'`)]+$/;
function tldrParts(kind, tldr) {
	if (kind !== 'tldr') return null;
	const verdict = paragraph(tldr?.verdict);
	if (!verdict) throw new Error('a TL;DR needs a verdict');
	const bullets = (Array.isArray(tldr?.bullets) ? tldr.bullets : [])
		.map((b) => paragraph(b, MAX_TLDR_BULLET))
		.filter(Boolean)
		.slice(0, MAX_TLDR_BULLETS);
	const link = typeof tldr?.link === 'string' && HTTPS_LINK.test(tldr.link) ? tldr.link : null;
	return { verdict, bullets, numbers: paragraph(tldr?.numbers), link };
}

export function compose({ kind, text, ask = '', progress = [], detail = '', decision = null, tldr = null, assignee = null, reporter = null }) {
	const tags = tagLine(assignee, reporter);
	const t = tldrParts(kind, tldr);
	if (t)
		return [
			tags,
			quietText(t.verdict),
			t.bullets.map((b) => `- ${quietText(b)}`).join('\n'),
			[quietText(t.numbers), t.link ? `Report: ${t.link}` : ''].filter(Boolean).join('\n'),
			markerLine(kind, detail),
		]
			.filter(Boolean)
			.join('\n\n');
	const dec = decisionParts(kind, decision);
	const body = dec ? dec.lines.map(([p, v]) => p + quietText(v)).join('\n') : paragraph(text);
	if (!body) throw new Error('a comment needs some text');
	const marker = markerLine(kind, dec ? dec.detail : detail);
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
export function composeAdf({ kind, text, ask = '', progress = [], detail = '', decision = null, tldr = null, people = [] }) {
	const t = tldrParts(kind, tldr);
	const dec = decisionParts(kind, decision);
	const body = dec || t ? null : paragraph(text);
	if (!dec && !t && !body) throw new Error('a comment needs some text');
	const seen = new Set();
	const mentions = [];
	for (const p of people) {
		if (!p?.id || seen.has(p.id)) continue;
		seen.add(p.id);
		if (mentions.length) mentions.push({ type: 'text', text: ' ' });
		mentions.push({ type: 'mention', attrs: { id: p.id, text: `@${p.name ?? p.id}` } });
	}
	const marker = markerLine(kind, dec ? dec.detail : detail);
	// a bare @name becomes a text node with a code mark; the prefix joins the plain text that follows it
	const quiet = (prefix, t) => {
		const segs = segments(t);
		if (segs[0] && !segs[0].mention) segs[0] = { text: prefix + segs[0].text, mention: false };
		else segs.unshift({ text: prefix, mention: false });
		return segs.map((s) => (s.mention ? { type: 'text', text: s.text, marks: [{ type: 'code' }] } : { type: 'text', text: s.text }));
	};
	if (t) {
		const content = [];
		if (mentions.length) content.push({ type: 'paragraph', content: mentions });
		content.push({ type: 'paragraph', content: quiet('', t.verdict) });
		if (t.bullets.length)
			content.push({ type: 'paragraph', content: t.bullets.flatMap((b, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...quiet('- ', b)]) });
		const numbers = [
			...(t.numbers ? quiet('', t.numbers) : []),
			...(t.link
				? [
						...(t.numbers ? [{ type: 'hardBreak' }] : []),
						{ type: 'text', text: 'Report: ' },
						{ type: 'text', text: t.link, marks: [{ type: 'link', attrs: { href: t.link } }] },
					]
				: []),
		];
		if (numbers.length) content.push({ type: 'paragraph', content: numbers });
		content.push({ type: 'paragraph', content: [{ type: 'text', text: marker }] });
		return { version: 1, type: 'doc', content };
	}
	const render = (a, items) => {
		const content = [];
		if (mentions.length) content.push({ type: 'paragraph', content: mentions });
		if (dec)
			content.push({ type: 'paragraph', content: dec.lines.flatMap(([p, v], i) => [...(i ? [{ type: 'hardBreak' }] : []), ...quiet(p, v)]) });
		else content.push({ type: 'paragraph', content: [{ type: 'text', text: body }] });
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
export function composeHtml({ kind, text, ask = '', progress = [], detail = '', decision = null, tldr = null, people = [] }) {
	const t = tldrParts(kind, tldr);
	const dec = decisionParts(kind, decision);
	const body = dec || t ? null : paragraph(text);
	if (!dec && !t && !body) throw new Error('a comment needs some text');
	const seen = new Set();
	const mentions = [];
	for (const p of people) {
		if (!p?.id || seen.has(p.id)) continue;
		seen.add(p.id);
		mentions.push(`<span data-type="mention" data-user-id="${escapeHtml(p.id)}">@${escapeHtml(p.name ?? p.id)}</span>`);
	}
	const marker = markerLine(kind, dec ? dec.detail : detail);
	const quiet = (t) =>
		segments(t)
			.map((s) => (s.mention ? `<code>${escapeHtml(s.text)}</code>` : escapeHtml(s.text)))
			.join('');
	if (t) {
		const parts = [];
		if (mentions.length) parts.push(`<p>${mentions.join(' ')}</p>`);
		parts.push(`<p>${quiet(t.verdict)}</p>`);
		if (t.bullets.length) parts.push(`<p>${t.bullets.map((b) => `- ${quiet(b)}`).join('<br>')}</p>`);
		const numbers = [t.numbers ? quiet(t.numbers) : '', t.link ? `Report: <a href="${escapeHtml(t.link)}">${escapeHtml(t.link)}</a>` : ''].filter(
			Boolean,
		);
		if (numbers.length) parts.push(`<p>${numbers.join('<br>')}</p>`);
		parts.push(`<p>${escapeHtml(marker)}</p>`);
		return parts.join('');
	}
	const render = (a, items) => {
		const parts = [];
		if (mentions.length) parts.push(`<p>${mentions.join(' ')}</p>`);
		parts.push(dec ? `<p>${dec.lines.map(([p, v]) => escapeHtml(p) + quiet(v)).join('<br>')}</p>` : `<p>${escapeHtml(body)}</p>`);
		if (a) parts.push(`<p>${escapeHtml(ASK_PREFIX)}${quiet(a)}</p>`);
		if (items.length) parts.push(`<p>${['Done so far:', ...items.map((l) => `- ${quiet(l)}`)].join('<br>')}</p>`);
		parts.push(`<p>${escapeHtml(marker)}</p>`);
		return parts.join('');
	};
	const f = fit(oneLine(ask), progressItems(progress), (a, items) => render(a, items).length);
	return render(f.ask, f.items);
}

// ---- longer comments: the run's status comment (scripts/status-lib.mjs) ----

const FENCE = /^\s*```/;
const IS_MARKER_LINE = /^\s*\[dev-factory\]/i;
// inline code and markdown links are left as they are by everything below
const CODE_OR_LINK = /(`[^`\n]+`|\[[^\]\n]*\]\([^)\s]*\))/;

// Each line outside fenced blocks (and not skipped), split into plain parts and inline code or link parts: fn(part) and
// other(part) give the new part
function eachPlainPart(text, fn, { other = (part) => part, skipLine = () => false } = {}) {
	let fenced = false;
	return String(text ?? '')
		.split('\n')
		.map((line) => {
			if (FENCE.test(line)) {
				fenced = !fenced;
				return line;
			}
			if (fenced || skipLine(line)) return line;
			return line
				.split(CODE_OR_LINK)
				.map((part, i) => (i % 2 ? other(part) : fn(part)))
				.join('');
		})
		.join('\n');
}

// A bare @name shown as code, outside fenced blocks, inline code and links, so a longer comment pings nobody either
export const quietMentions = (text) => eachPlainPart(text, quietText);

// Only an https address without spaces, brackets or quotes is ever used as a link base
const SAFE_URL = /^https:\/\/[^\s()[\]<>"'`#]+$/;

// PR numbers, commit heads and task keys as links. "#12" and "PR #12" link the pull request, head=<7-40 hex> and an inline code
// span that is only 7-40 hex link the commit (repoUrl), and task keys link the task (taskUrl, with {key} where the key goes; with
// `key` given, only keys with its prefix, so UTF-8 is not a task). The marker line, fenced blocks, inline code and existing links
// are left as they are, so linking twice changes nothing and resume still reads the marker line.
export function linkify(text, { repoUrl = null, taskUrl = null, key = null } = {}) {
	const repo = typeof repoUrl === 'string' && SAFE_URL.test(repoUrl) ? repoUrl.replace(/\/+$/, '') : null;
	const task = typeof taskUrl === 'string' && taskUrl.includes('{key}') && SAFE_URL.test(taskUrl.replace(/\{key\}/g, 'X-1')) ? taskUrl : null;
	if (!repo && !task) return String(text ?? '');
	const prefix = /^([A-Za-z][A-Za-z0-9]*)-\d+$/.exec(String(key ?? ''))?.[1];
	const keyRe = prefix ? `${prefix.replace(/[^A-Za-z0-9]/g, '')}-\\d+` : '[A-Z][A-Z0-9]+-\\d+';
	const alts = [];
	if (repo) alts.push(String.raw`(?<![\w&/#[])#(?<pr>\d+)\b`, String.raw`(?<=\bhead=)(?<head>[0-9a-f]{7,40})\b`);
	if (task) alts.push(`(?<![\\w/#[-])(?<key>${keyRe})(?![\\w-])`);
	const re = new RegExp(alts.join('|'), 'g');
	const plain = (part) =>
		part.replace(re, (m, ...args) => {
			const g = args.at(-1);
			if (g.pr) return `[#${g.pr}](${repo}/pull/${g.pr})`;
			if (g.head) return `[${g.head}](${repo}/commit/${g.head})`;
			if (g.key) return `[${g.key}](${task.replace(/\{key\}/g, g.key)})`;
			return m;
		});
	const code = (part) => {
		const hex = /^`([0-9a-f]{7,40})`$/.exec(part);
		return hex && repo ? `[${part}](${repo}/commit/${hex[1]})` : part;
	};
	return eachPlainPart(text, plain, { other: code, skipLine: (line) => IS_MARKER_LINE.test(line) });
}

// Inline markdown to HTML: code spans, [text](https://...) links and **bold**; everything else escaped
function inlineHtml(t) {
	const re = /`([^`\n]+)`|\[((?:`[^`\n]+`|[^\]\n])+)\]\((https:\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*/g;
	let out = '';
	let at = 0;
	for (const m of String(t).matchAll(re)) {
		out += escapeHtml(t.slice(at, m.index));
		if (m[1] !== undefined) out += `<code>${escapeHtml(m[1])}</code>`;
		else if (m[2] !== undefined) out += `<a href="${escapeHtml(m[3])}">${inlineHtml(m[2])}</a>`;
		else out += `<strong>${escapeHtml(m[4])}</strong>`;
		at = m.index + m[0].length;
	}
	return out + escapeHtml(t.slice(at));
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const cells = (line) =>
	line
		.trim()
		.replace(/^\|/, '')
		.replace(/\|$/, '')
		.split('|')
		.map((c) => c.trim());

// A longer comment's markdown as HTML, for an MCP server whose comment tool takes HTML: headings, paragraphs (a line break inside one
// is <br>), "-" lists, pipe tables, fenced blocks, inline code, https links and bold. Anything else is escaped, so a tag in a section
// is text. The marker line is a plain <p> of its own and stays last, so it reads back exactly as written.
export function renderHtml(markdown) {
	const lines = String(markdown ?? '')
		.replace(/\r\n/g, '\n')
		.split('\n');
	while (lines.length && !lines.at(-1).trim()) lines.pop();
	const marker = lines.length && IS_MARKER_LINE.test(lines.at(-1)) ? lines.pop().trim() : null;
	const out = [];
	const unescapeHeading = (l) => l.replace(/^\\(?=\s*#)/, '');
	for (let i = 0; i < lines.length; ) {
		const line = lines[i];
		if (!line.trim()) {
			i++;
			continue;
		}
		if (FENCE.test(line)) {
			const body = [];
			i++;
			while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
			i++; // the closing fence
			out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
			continue;
		}
		const h = /^(#{1,6})\s+(.+)$/.exec(line);
		if (h) {
			out.push(`<h${h[1].length}>${inlineHtml(h[2].trim())}</h${h[1].length}>`);
			i++;
			continue;
		}
		if (/^\s*\|/.test(line) && TABLE_SEPARATOR.test(lines[i + 1] ?? '')) {
			const head = cells(line);
			i += 2;
			const rows = [];
			while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
			out.push(
				`<table><thead><tr>${head.map((c) => `<th>${inlineHtml(c)}</th>`).join('')}</tr></thead><tbody>${rows
					.map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c)}</td>`).join('')}</tr>`)
					.join('')}</tbody></table>`,
			);
			continue;
		}
		if (/^\s*[-*]\s+/.test(line)) {
			const items = [];
			while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*]\s+/, ''));
			out.push(`<ul>${items.map((t) => `<li>${inlineHtml(t)}</li>`).join('')}</ul>`);
			continue;
		}
		const para = [];
		while (
			i < lines.length &&
			lines[i].trim() &&
			!FENCE.test(lines[i]) &&
			!/^(#{1,6})\s+/.test(lines[i]) &&
			!/^\s*[-*]\s+/.test(lines[i]) &&
			!(/^\s*\|/.test(lines[i]) && TABLE_SEPARATOR.test(lines[i + 1] ?? ''))
		)
			para.push(inlineHtml(unescapeHeading(lines[i++])));
		out.push(`<p>${para.join('<br>')}</p>`);
	}
	if (marker) out.push(`<p>${escapeHtml(marker)}</p>`);
	return out.join('');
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

// Whether the task already carries the TL;DR of the QA run at this head: a comment whose marker line (its last line) is
// `[dev-factory] tldr: ... head=<sha7>`. Keyed on the head, not the run number, which restarts when a worktree's QA folder is made
// again. With self (the factory's account, when the source can say) only that account's comments count, so a person's look-alike
// does not stop the TL;DR.
export function tldrPosted(comments, { head, self = null } = {}) {
	const h = String(head ?? '')
		.trim()
		.slice(0, 7)
		.toLowerCase();
	if (!/^[0-9a-f]{7}$/.test(h)) throw new Error('tldrPosted needs the QA head (at least seven hex characters)');
	return (comments ?? []).some((c) => {
		if (self != null && String(c?.author?.login ?? c?.author ?? '') !== String(self)) return false;
		const last =
			String(c?.body ?? '')
				.trimEnd()
				.split(/\r?\n/)
				.at(-1) ?? '';
		const m = /^\s*\[dev-factory\]/i.test(last) ? markerOf(last) : null;
		return m?.name === 'tldr' && new RegExp(`(?:^|\\s)head=${h}(?:\\s|$)`, 'i').test(m.rest);
	});
}

// The decisions on a task, oldest first: [{ option, why, followup, id }]. A decision comment is one whose marker is `decision`; its
// lines are read from the typed form (`Chose:`, `Why:`, `Follow-up:` lines) or, for comments written before it, from the one-line
// form `[dev-factory] decision: <reason>. Chose: <option>. Why: <reason>. Follow-up: <option>`. A decision marker with neither form
// is not a decision this reads.
// How many decisions the task carries, for caps.maxDecisions: every comment whose marker is `decision`, read or not, so a
// malformed one still counts toward the cap
export const decisionCount = (comments) => (comments ?? []).filter((c) => markerOf(c?.body)?.key === 'decision').length;

const OLD_DECISION = /\bChose:\s*(.*?)\.?\s+Why:\s*(.*?)\.?\s+Follow-up:\s*(.*?)\.?\s*$/i;
export function parseDecisions(comments) {
	const out = [];
	for (const c of comments ?? []) {
		const m = markerOf(c?.body);
		if (m?.key !== 'decision') continue;
		const lines = String(c.body).split(/\r?\n/);
		const field = (prefix) => {
			const l = lines.find((x) => x.startsWith(prefix));
			return l === undefined ? null : l.slice(prefix.length).trim();
		};
		const option = field('Chose: ');
		if (option) {
			out.push({ option, why: field('Why: ') ?? '', followup: field('Follow-up: ') ?? '', id: c.id });
			continue;
		}
		const old = OLD_DECISION.exec(m.rest);
		if (old) out.push({ option: old[1].trim(), why: old[2].trim(), followup: old[3].trim(), id: c.id });
	}
	return out;
}
