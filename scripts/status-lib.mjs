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
// a phase line reads back without the links linkify put in it, and a bare @name in it pings nobody
const phaseText = (t) => quietMentions(oneLine(t).replace(LINK, '$1')).slice(0, MAX_PHASE_TEXT);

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
	const lines = quietMentions(defang(String(text ?? '').replace(/\r\n/g, '\n')))
		.split('\n')
		.map((l) => (LOOKS_LIKE_HEADING.test(l) ? `\\${l}` : l));
	let t = lines.join('\n').trim();
	if (t.length > MAX_SECTION) t = `${t.slice(0, MAX_SECTION - CUT_NOTE.length - 1).trimEnd()}\n${CUT_NOTE}`;
	return t;
}

function render({ key, runId, lines, omitted, sections, last }) {
	const parts = [`**dev-factory run ${runId}** ${key}`];
	parts.push(['### Phases', ...(omitted ? [`- … ${omitted} earlier phases`] : []), ...lines.map((l) => `- phase: ${l}`)].join('\n'));
	for (const s of SECTIONS) if (sections[s]) parts.push(`### ${HEADING[s]}\n${sections[s]}`);
	parts.push(markerLine('phase', withRun(last, runId)));
	return parts.join('\n\n');
}

// phases: [{ text }] oldest first, the text without run= ("claim started head=abc1234"). sections: { summary, coverage, evidence }.
export function statusBody({ key, runId, phases, sections = {}, maxBody = 30000, omitted = 0 }) {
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
	const body = () => render({ key: k, runId: r, lines, omitted: skipped, sections: secs, last });
	// over the bound: Evidence goes first, then Coverage, then Summary, then all but the last MAX_PHASES phases, then more phases
	for (const s of [...SECTIONS].reverse()) {
		if (body().length <= maxBody) break;
		delete secs[s];
	}
	if (body().length > maxBody && lines.length > MAX_PHASES) {
		skipped += lines.length - MAX_PHASES;
		lines = lines.slice(-MAX_PHASES);
	}
	while (body().length > maxBody && lines.length > 1) {
		skipped += 1;
		lines = lines.slice(1);
	}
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

// comments: [{ id, editId?, author, created, body }] oldest first. -> { action: 'create' | 'edit', id, body }
export function updateStatus(comments, { key, runId, phase, sections = {}, maxBody = 30000 }) {
	const list = comments ?? [];
	let at = -1;
	let prev = null;
	for (let i = list.length - 1; i >= 0; i--) {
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
		phases: [...(prev?.phases ?? []), { text: phase }],
		sections: merged,
		omitted: prev?.omitted ?? 0,
		maxBody,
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
