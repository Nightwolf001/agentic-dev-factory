// The QA report of a run and its TL;DR. Pure functions over what the run left (its QA manifests, the probes' answers, the review
// records, the coverage report, the decisions in run.json), so they are unit-tested; scripts/report.mjs reads the files and writes
// report.md and tldr.json beside the run's evidence, and the scheduler publishes them.
//
//   # QA report: <KEY>, run <N>
//   PR: <url> · Task: <url>                         <- https links only
//
//   ## Verdict                                      <- one line: verdict, run, head, cases passed (failed ones named), review
//   ## Cases                                        <- a table, failed cases first: case, kind, status, what it showed
//   ## API requests                                 <- each probe: method and URL, expected and actual status, the body cut at 400
//   ## Before and after                             <- cases with two or more steps: the first and last step's upload names
//   ## Tests and coverage                           <- coverage-lib's summary
//   ## Review findings                              <- by severity, Critical first
//   ## Decisions made without a person
//   ## Previous runs                                <- a table of every earlier run: run, head, verdict, cases passed
//
//   [dev-factory] report                            <- the marker line, always last: how the report comment is found again
//
// An empty section says `none`. Everything that came from outside (assertions, probe bodies, review notes, decisions) is redacted
// first and cut after, since a secret that straddles a cut survives as a prefix no rule recognises; it is defanged so it cannot forge
// a marker line, and a bare @name is shown as code so the PR comment pings nobody. The whole text is kept within maxBody as posted
// (finish), cutting the least needed sections first, with a note.
//
// The TL;DR is for the task: a verdict of at most 280 characters, 3 to 5 bullets of at most 100, a numbers line and a link. It is
// built from counts and case names only, never from a probe body, an assertion or a decision's words.
import path from 'node:path';
import { defang, markerLine, quietMentions } from './comment-lib.mjs';
import { summary as coverageSummary } from './coverage-lib.mjs';
import { uploadName } from './evidence-lib.mjs';
import { redactText } from './scrub-lib.mjs';

export const REPORT_SECTIONS = [
	'Verdict',
	'Cases',
	'API requests',
	'Before and after',
	'Tests and coverage',
	'Review findings',
	'Decisions made without a person',
	'Previous runs',
];
export const MAX_BODY_EXCERPT = 400;
export const MAX_VERDICT = 280;
export const MAX_BULLET = 100;
export const MAX_CELL = 200;
const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];
const CUT_NOTE = '… (cut to fit the size limit)';
// the order sections are shrunk in when the report is over the bound: what a reader needs least goes first; the verdict never
const SHRINK_ORDER = [
	'Performance',
	'Previous runs',
	'API requests',
	'Before and after',
	'Tests and coverage',
	'Review findings',
	'Cases',
	'Decisions made without a person',
];
const MIN_SECTION = 300;

const oneLine = (t) =>
	String(t ?? '')
		.replace(/\s+/g, ' ')
		.trim();
const cutAt = (t, max) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);
const https = (u) => (typeof u === 'string' && /^https:\/\/[^\s)]+$/.test(u) ? u : null);
const head7 = (h) => String(h ?? '').slice(0, 7) || 'unknown';
const pct = (v) => `${Number.isInteger(v) ? v : Number(v).toFixed(1).replace(/\.0$/, '')}%`;

function redactor({ secrets = [], patterns = [] }) {
	return (t) => redactText(String(t ?? ''), { secrets, extraPatterns: patterns }).text;
}

const passedOf = (m) => (m.cases ?? []).filter((c) => c?.status === 'pass').length;
const failedOf = (m) => (m.cases ?? []).filter((c) => c?.status === 'fail').map((c) => String(c.slug));

function counts(review) {
	const out = { critical: 0, high: 0, medium: 0, low: 0 };
	for (const f of review ?? []) {
		const k = String(f?.severity ?? '').toLowerCase();
		if (k in out) out[k]++;
	}
	return out;
}
const total = (c) => c.critical + c.high + c.medium + c.low;

// `review clean` or `review 2 findings (0 high)`; Critical findings are named when there are any
function reviewWords(review) {
	const c = counts(review);
	const n = total(c);
	if (!n) return 'review clean';
	return `review ${n} finding${n === 1 ? '' : 's'} (${c.critical ? `${c.critical} critical, ` : ''}${c.high} high)`;
}

// The verdict line, failed cases named (at most three, then how many more)
function verdictLine(m, review) {
	const failed = failedOf(m);
	const named = failed.length > 3 ? `${failed.slice(0, 3).join(', ')} and ${failed.length - 3} more` : failed.join(', ');
	const all = (m.cases ?? []).length;
	return `QA ${m.verdict ?? 'unfinished'} on run ${m.run} at ${head7(m.head)}: ${passedOf(m)}/${all} cases passed${failed.length ? ` (failed: ${named})` : ''}; ${reviewWords(review)}.`;
}

// ---- the report ----

export function buildReport({
	key,
	runs,
	probes = [],
	review = [],
	coverage = null,
	decisions = [],
	links = {},
	secrets = [],
	patterns = [],
	maxBody = 30000,
	finish = (b) => b,
}) {
	const list = (runs ?? []).filter(Boolean);
	if (!list.length) throw new Error('a report needs at least one finished QA run');
	const m = list.at(-1);
	const red = redactor({ secrets, patterns });
	// outside text in a line: redacted, then made one line, defanged and quiet, then cut
	const plain = (t, max = MAX_CELL) => cutAt(quietMentions(defang(oneLine(red(t)))), max);
	const cell = (t, max = MAX_CELL) => plain(t, max).replace(/\|/g, '\\|') || '-';
	const k = oneLine(defang(key));

	const sections = {};
	sections.Verdict = defang(verdictLine(m, review));

	const cases = [...(m.cases ?? [])].sort((a, b) => (b?.status === 'fail') - (a?.status === 'fail'));
	sections.Cases = cases.length
		? [
				'| Case | Kind | Status | What it showed |',
				'| --- | --- | --- | --- |',
				...cases.map(
					(c) =>
						`| ${cell(c.slug)} | ${cell(c.kind ?? 'ui')} | ${cell(c.status ?? 'not recorded')} | ${cell(c.assertion || 'no assertion recorded')} |`,
				),
			].join('\n')
		: '';

	sections['API requests'] = (probes ?? [])
		.map((p) => {
			const req = `${String(p.method ?? 'GET').replace(/[^A-Z]/gi, '')} ${plain(p.url, 300).replace(/`/g, '')}`;
			const want = p.expect == null ? 'a 2xx answer' : String(p.expect);
			const bodyFull = defang(red(p.body ?? '')).replace(/\r\n/g, '\n');
			const body =
				bodyFull.length > MAX_BODY_EXCERPT
					? `${bodyFull.slice(0, MAX_BODY_EXCERPT)}\n… (cut, ${bodyFull.length - MAX_BODY_EXCERPT} more characters)`
					: bodyFull;
			const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((x) => x[0].length));
			const fence = '`'.repeat(Math.max(3, longest + 1));
			const line = `${plain(p.case, 120)} step ${Number(p.step) || 1}: \`${req}\`, expected ${want}, got ${Number(p.status) || 'no answer'} (${p.ok ? 'ok' : 'not ok'})`;
			return body.trim() ? `${line}\n\n${fence}\n${body.trimEnd()}\n${fence}` : `${line}, empty body`;
		})
		.join('\n\n');

	const pairs = [];
	for (const c of m.cases ?? []) {
		const ev = (m.evidence ?? []).filter((e) => e?.case === c.slug && e.type !== 'probe');
		const images = ev.filter((e) => (e.type ?? 'image') === 'image');
		const pick = (images.length ? images : ev).filter((e) => Number.isInteger(e.step)).sort((a, b) => a.step - b.step);
		if (pick.length < 2 || pick[0].step === pick.at(-1).step) continue;
		const name = (e) => {
			const bare = path.basename(String(e.file ?? ''));
			try {
				return uploadName({ key: m.key ?? key, run: m.run, name: bare });
			} catch {
				return bare;
			}
		};
		pairs.push(`- ${plain(c.slug, 120)}: before ${plain(name(pick[0]))}, after ${plain(name(pick.at(-1)))}`);
	}
	sections['Before and after'] = pairs.join('\n');

	sections['Tests and coverage'] = coverage
		? coverageSummary(coverage)
				.split('\n')
				.map((l) => quietMentions(defang(red(l))))
				.join('\n')
		: '';

	const sorted = [...(review ?? [])].sort((a, b) => SEVERITIES.indexOf(a?.severity) - SEVERITIES.indexOf(b?.severity));
	sections['Review findings'] = sorted
		.map((f) => `- ${plain(f.severity, 20)} (${plain(f.axis, 20)}) ${plain(f.file, 200)}:${Number(f.line) || 0}: ${plain(f.note, 300)}`)
		.join('\n');

	sections['Decisions made without a person'] = (decisions ?? [])
		.filter((d) => d?.option)
		.map(
			(d) =>
				`- Chose: ${plain(d.option, 300)}${d.why ? `; why: ${plain(d.why, 300)}` : ''}${d.followup ? `; follow-up: ${plain(d.followup, 300)}` : ''}`,
		)
		.join('\n');

	// shown only for a run that was benched (qa.bench): a regression is information for the reader, never a failure
	const b = m.bench;
	if (b && typeof b === 'object') {
		const n = Object.keys(b.steps ?? {}).length;
		const pct = (x, y) => `+${Math.round((x / y - 1) * 100)}%`;
		const rule = `more than ${Math.round(((Number(b.threshold) || 1.25) - 1) * 100)}% and ${Number(b.minMs) || 200} ms slower; this never fails the gate`;
		const regs = (Array.isArray(b.regressions) ? b.regressions : []).map(
			(r) =>
				`- ${plain(r.step, 120)}: ${Math.round(Number(r.ms))} ms, ${Math.round(Number(r.baselineMs))} ms at ${head7(b.base)} (${pct(Number(r.ms), Number(r.baselineMs))})`,
		);
		sections.Performance = !b.baseline
			? `No QA run at the merge base ${head7(b.base)} to compare with; ${n} step${n === 1 ? '' : 's'} timed.`
			: regs.length
				? [`Slower than at the merge base (run ${Number(b.baseline.run) || '?'}), ${rule}:`, ...regs].join('\n')
				: `No step is slower than at the merge base (run ${Number(b.baseline.run) || '?'}, ${n} step${n === 1 ? '' : 's'} timed) by ${rule.replace('; this never fails the gate', '')}.`;
	}

	const earlier = list.slice(0, -1);
	sections['Previous runs'] = earlier.length
		? [
				'| Run | Head | Verdict | Cases passed |',
				'| --- | --- | --- | --- |',
				...earlier.map(
					(r) =>
						`| ${Number(r.run) || '?'} | ${head7(r.head)} | ${cell(r.verdict ?? 'unfinished')} | ${passedOf(r)}/${(r.cases ?? []).length} |`,
				),
			].join('\n')
		: '';

	const linkLine = [https(links?.pr) && `PR: ${links.pr}`, https(links?.task) && `Task: ${links.task}`].filter(Boolean).join(' · ');
	const marker = markerLine('report');
	const render = () =>
		[
			`# QA report: ${k}, run ${m.run}`,
			...(linkLine ? [linkLine] : []),
			...REPORT_SECTIONS.flatMap((s) => [
				`## ${s}\n${sections[s] || 'none'}`,
				...(s === 'Tests and coverage' && sections.Performance ? [`## Performance\n${sections.Performance}`] : []),
			]),
			marker,
		].join('\n\n') + '\n';
	const body = () => finish(render());
	const over = () => body().length > maxBody;
	for (const s of SHRINK_ORDER) {
		while (sections[s] && sections[s] !== CUT_NOTE && over() && sections[s].length / 2 >= MIN_SECTION)
			sections[s] = cutLines(sections[s], Math.floor(sections[s].length / 2));
		if (sections[s] && over()) sections[s] = CUT_NOTE;
	}
	if (over()) throw new Error(`a report cannot be kept within ${maxBody} characters`);
	return body();
}

// Whole lines up to max characters, a fence left open closed again, and the cut note
function cutLines(text, max) {
	const out = [];
	let n = 0;
	for (const l of text.split('\n')) {
		if (n + l.length + 1 > max - CUT_NOTE.length - 8) break;
		out.push(l);
		n += l.length + 1;
	}
	let open = null;
	for (const l of out) {
		const f = /^(`{3,})/.exec(l);
		if (!f) continue;
		if (open === null) open = f[1];
		else if (f[1].length >= open.length) open = null;
	}
	if (open) out.push(open);
	return [...out, CUT_NOTE].join('\n');
}

// ---- the TL;DR ----

export function tldr({ key, runs, coverage = null, review = [], decisions = [], url = null }) {
	const list = (runs ?? []).filter(Boolean);
	if (!list.length) throw new Error('a TL;DR needs at least one finished QA run');
	const m = list.at(-1);
	const line = (t, max) => cutAt(quietMentions(defang(oneLine(t))), max);
	const c = counts(review);
	const all = (m.cases ?? []).length;
	const kinds = {};
	for (const x of m.cases ?? []) {
		const kk = (kinds[x?.kind ?? 'ui'] ??= { total: 0, passed: 0 });
		kk.total++;
		if (x?.status === 'pass') kk.passed++;
	}
	const reached = coverage?.totals?.instrumented && coverage.totals.pct != null ? coverage.totals : null;
	const failed = failedOf(m);
	const n = (decisions ?? []).length;
	const bullets = [
		failed.length ? `Failed: ${failed.join(', ')}` : null,
		`Cases: ${
			Object.entries(kinds)
				.map(([kk, v]) => `${kk} ${v.passed}/${v.total}`)
				.join(', ') || 'none'
		}`,
		reached
			? `Changed lines reached by tests: ${reached.reached} of ${reached.instrumented} (${pct(reached.pct)})`
			: 'No coverage data for the changed lines',
		total(c) ? `Review: ${c.critical ? `${c.critical} critical, ` : ''}${c.high} high, ${c.medium} medium, ${c.low} low` : 'Review: clean',
		n ? `Decisions made without a person: ${n} (see the report)` : 'No decisions made without a person',
		list.length > 1 ? `Earlier QA runs: ${list.length - 1}` : null,
	]
		.filter(Boolean)
		.slice(0, 5)
		.map((b) => line(b, MAX_BULLET));
	const numbers = [
		`cases ${passedOf(m)}/${all}`,
		`changed lines reached ${reached ? pct(reached.pct) : 'n/a'}`,
		`findings ${c.critical ? `${c.critical} critical, ` : ''}${c.high} high, ${c.medium} medium, ${c.low} low`,
		`decisions ${n}`,
	].join(' · ');
	return { verdict: line(verdictLine(m, review), MAX_VERDICT), bullets, numbers, link: https(url) };
}
