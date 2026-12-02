// One status comment per run: the phases a run went through and what it found, in a single comment the scheduler edits as the run
// moves on, instead of one comment per phase. Pure functions over comment text, so they are unit-tested and work for any tracker.
//
//   **dev-factory run <runId>** <key>                   <- first line: which run and which task
//
//   ### Phases
//   - phase: claim started head=abc1234                 <- one line per phase, oldest first
//   - phase: build done head=abc1234
//
//   ### Summary                                         <- optional sections: Summary, Coverage, Evidence, each cut at MAX_SECTION
//   ...
//
//   [dev-factory] phase: build done run=17 head=abc1234 <- the marker line, always last: the same line resume reads from a
//                                                          standalone phase comment, so every rule that reads the newest marker
//                                                          still works
//
// The comment is edited only while it is the newest comment on the task. Once a person has written after it (an answer, a fix
// request), the next phase is a new comment that carries the run's phases forward, so the factory is seen to speak after the person
// and findReplies and findFixRequest read the order of events as they always did.
import { defang, markerLine, markerOf, quietMentions } from './comment-lib.mjs';
import { scrubFindings } from './scrub-lib.mjs';

export const MAX_SECTION = 6000;
export const MAX_PHASES = 50;
export const MAX_PHASE_TEXT = 100; // the marker line's detail is kept to 120, and run=<id> has to fit in it
export const SECTIONS = ['summary', 'coverage', 'evidence'];
const HEADING = { summary: 'Summary', coverage: 'Coverage', evidence: 'Evidence' };
const CUT_NOTE = '… (cut; the full text is in the PR)';
const FIRST = /^\*\*dev-factory run (\S+)\*\* (\S+)\s*$/;
const SECTION_HEADING = /^### (Phases|Summary|Coverage|Evidence)\s*$/;
// a line inside a section that would read as one of the headings above is escaped, so a section cannot start another one
const LOOKS_LIKE_HEADING = /^(\s*#{1,6}\s*(?:phases|summary|coverage|evidence)\s*)$/i;
const LINK = /\[([^\]\n]+)\]\(https:\/\/[^)\s]+\)/g;

const oneLine = (t) => defang(t).replace(/\s+/g, ' ').trim();
const KV = /^[A-Za-z][\w-]*=/;

// A Jira mention token ([~accountid:ID], @[ID|Name]) becomes a real mention wherever the text is turned into a Jira document, even
// inside code, so in a status comment it is bracketed differently everywhere: the id stays readable and nobody is pinged.
export const neutraliseTokens = (text) =>
	String(text ?? '')
		.replace(/\[(~accountid:[^\]\n]*)\]/gi, '‹$1›')
		.replace(/@\[([^\]|\n]*\|[^\]\n]*)\]/g, '@‹$1›');

// Over MAX_PHASE_TEXT, the name and state and every name=value word (head=, pr=, qa=) are kept whole and the free words go first,
// from the end, so a reader of the marker line never loses a value; only a text of values alone is cut.
function fitPhase(t) {
	if (t.length <= MAX_PHASE_TEXT) return t;
	const words = t.split(' ');
	const free = words.map((w, i) => (i > 1 && !KV.test(w) ? i : -1)).filter((i) => i >= 0);
	const drop = new Set();
	const text = () => words.filter((_, i) => !drop.has(i)).join(' ');
	while (text().length > MAX_PHASE_TEXT && free.length) drop.add(free.pop());
	return text().slice(0, MAX_PHASE_TEXT);
}
// a phase line reads back without the links linkify put in it, and a bare @name or a Jira token in it pings nobody
const phaseText = (t) => fitPhase(quietMentions(neutraliseTokens(oneLine(t).replace(LINK, '$1'))));

// run=<id> goes after the phase name, its state and any notes in parentheses, before the first name=value (head=...), as the
// standalone phase comments have always been written; a text that already names a run keeps it
export function withRun(text, runId) {
	const t = oneLine(text);
	if (/(^|\s)run=\S/.test(t)) return t;
	const words = t.split(' ').filter(Boolean);
	const at = words.findIndex((w) => /^[A-Za-z][\w-]*=/.test(w));
	if (at < 0) return [...words, `run=${runId}`].join(' ');
	return [...words.slice(0, at), `run=${runId}`, ...words.slice(at)].join(' ');
}

function sectionText(text) {
	const lines = quietMentions(neutraliseTokens(defang(String(text ?? '').replace(/\r\n/g, '\n'))))
		.split('\n')
		.map((l) => (LOOKS_LIKE_HEADING.test(l) ? `\\${l}` : l));
	return cutSection(lines.join('\n').trim(), MAX_SECTION);
}

const cutSection = (t, max) => (t.length > max ? `${t.slice(0, max - CUT_NOTE.length - 1).trimEnd()}\n${CUT_NOTE}` : t);
const MIN_SECTION = 500; // below this a shrunk section says too little to keep

function render({ key, runId, lines, omitted, sections, last }) {
	const parts = [`**dev-factory run ${runId}** ${key}`];
	parts.push(['### Phases', ...(omitted ? [`- … ${omitted} earlier phases`] : []), ...lines.map((l) => `- phase: ${l}`)].join('\n'));
	for (const s of SECTIONS) if (sections[s]) parts.push(`### ${HEADING[s]}\n${sections[s]}`);
	parts.push(markerLine('phase', withRun(last, runId)));
	return parts.join('\n\n');
}

// phases: [{ text }] oldest first, the text without run= ("claim started head=abc1234"). sections: { summary, coverage, evidence }.
// finish(body) is the text as it will be posted (linked, rendered as HTML): the bound is measured on it, since links and markup can
// make a body several times longer, and it is what is returned. maxBody is the tracker's limit for that text.
export function statusBody({ key, runId, phases, sections = {}, maxBody = 30000, omitted = 0, finish = (b) => b }) {
	const k = oneLine(key);
	const r = String(runId ?? '').replace(/\s+/g, '');
	if (!k || /\s/.test(k)) throw new Error('a status comment needs the task key');
	if (!r) throw new Error('a status comment needs the run id');
	let lines = (phases ?? []).map((p) => phaseText(typeof p === 'string' ? p : p?.text)).filter(Boolean);
	if (!lines.length) throw new Error('a status comment needs at least one phase');
	const last = lines.at(-1);
	const secs = {};
	for (const s of SECTIONS) {
		const t = sections?.[s] == null ? '' : sectionText(sections[s]);
		if (t) secs[s] = t;
	}
	let skipped = Number(omitted) || 0;
	const body = () => finish(render({ key: k, runId: r, lines, omitted: skipped, sections: secs, last }));
	const over = () => body().length > maxBody;
	// over the bound: Evidence is halved until it fits or says too little and then goes, then Coverage, then Summary; then all but
	// the last MAX_PHASES phases, then more phases
	for (const s of [...SECTIONS].reverse()) {
		while (secs[s] && over() && secs[s].length / 2 >= MIN_SECTION) secs[s] = cutSection(secs[s], Math.floor(secs[s].length / 2));
		if (secs[s] && over()) delete secs[s];
	}
	if (over() && lines.length > MAX_PHASES) {
		skipped += lines.length - MAX_PHASES;
		lines = lines.slice(-MAX_PHASES);
	}
	while (over() && lines.length > 1) {
		skipped += 1;
		lines = lines.slice(1);
	}
	if (over()) throw new Error(`a status comment cannot be kept within ${maxBody} characters`);
	return body();
}

// -> { runId, key, phases: [{ text }], sections, omitted } or null unless the first line is the heading and the last line a phase marker
export function parseStatus(body) {
	const lines = String(body ?? '')
		.replace(/\r\n/g, '\n')
		.trim()
		.split('\n');
	const first = FIRST.exec((lines[0] ?? '').replace(LINK, '$1'));
	if (!first || lines.length < 2) return null;
	const marker = markerOf(lines.at(-1));
	if (!marker || marker.name !== 'phase' || !/^\s*\[dev-factory\]/i.test(lines.at(-1))) return null;
	const runId = first[1];
	if (!new RegExp(`(^|\\s)run=${runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(marker.rest)) return null;
	const phases = [];
	const sections = {};
	let omitted = 0;
	let current = null;
	let buf = [];
	const flush = () => {
		if (current && current !== 'Phases') {
			const t = buf
				.map((l) => l.replace(/^\\(?=\s*#)/, ''))
				.join('\n')
				.trim();
			if (t) sections[current.toLowerCase()] = t;
		}
		buf = [];
	};
	for (const line of lines.slice(1, -1)) {
		const h = SECTION_HEADING.exec(line);
		if (h) {
			flush();
			current = h[1];
			continue;
		}
		if (current === 'Phases') {
			const p = /^- phase: (.+)$/.exec(line);
			const o = /^- … (\d+) earlier phases$/.exec(line);
			if (p) phases.push({ text: phaseText(p[1]) });
			else if (o) omitted = Number(o[1]);
		} else if (current) buf.push(line);
	}
	flush();
	if (!phases.length) return null;
	return { runId, key: first[2], phases, sections, omitted };
}

// The scrub rule for the sections, which come from files the run wrote: a section holding an email address, a token or a long
// identifier is refused (the finding masked) before anything is posted. patterns: telemetry.scrubPatterns.
export function scrubSections(sections, patterns = []) {
	for (const s of SECTIONS) {
		if (typeof sections?.[s] !== 'string') continue;
		const found = scrubFindings(sections[s], patterns);
		if (found.length)
			throw new Error(`the ${s} section fails the scrub rule: ${found.map((f) => `line ${f.line}: ${f.rule} (${f.sample})`).join('; ')}`);
	}
}

// comments: [{ id, editId?, author, created, body }] oldest first. -> { action: 'create' | 'edit', id, body }
// self is the account the factory writes as, when the source can say: a status-looking comment by anyone else is a person's and
// is neither edited nor carried forward. finish and maxBody are as for statusBody, and body is the finished text.
export function updateStatus(comments, { key, runId, phase, sections = {}, maxBody = 30000, finish, self = null }) {
	const list = comments ?? [];
	let at = -1;
	let prev = null;
	for (let i = list.length - 1; i >= 0; i--) {
		if (self != null && String(list[i]?.author ?? '') !== String(self)) continue;
		const p = parseStatus(list[i]?.body);
		if (p && p.runId === String(runId) && p.key === String(key)) {
			at = i;
			prev = p;
			break;
		}
	}
	const merged = { ...(prev?.sections ?? {}) };
	for (const s of SECTIONS) if (typeof sections?.[s] === 'string' && sections[s].trim()) merged[s] = sections[s];
	const body = statusBody({
		key,
		runId,
		// the newest phase again (a second STATUS that adds the sections) is not a second phase line
		phases: prev?.phases?.at(-1)?.text === String(phase).trim() ? prev.phases : [...(prev?.phases ?? []), { text: phase }],
		sections: merged,
		omitted: prev?.omitted ?? 0,
		maxBody,
		...(finish ? { finish } : {}),
	});
	const editId = at >= 0 ? list[at].editId : null;
	if (at >= 0 && at === list.length - 1 && editId) return { action: 'edit', id: String(editId), body };
	return { action: 'create', id: null, body };
}

// Every phase on the task, oldest first: standalone phase comments (from before status comments, and the ones written after a run)
// and, for each run, the phases of that run's newest status comment only, at its place, since each status comment carries the run's
// earlier phases. -> [{ text, runId, commentId }]
export function phaseHistory(comments) {
	const list = comments ?? [];
	const parsed = list.map((c) => parseStatus(c?.body));
	const newest = new Map();
	parsed.forEach((p, i) => p && newest.set(p.runId, i));
	const out = [];
	list.forEach((c, i) => {
		const p = parsed[i];
		if (p) {
			if (newest.get(p.runId) === i) for (const ph of p.phases) out.push({ text: ph.text, runId: p.runId, commentId: c.id ?? null });
			return;
		}
		const m = markerOf(c?.body);
		if (m?.name !== 'phase') return;
		out.push({ text: m.rest, runId: /(?:^|\s)run=(\S+)/.exec(m.rest)?.[1] ?? null, commentId: c.id ?? null });
	});
	return out;
}
