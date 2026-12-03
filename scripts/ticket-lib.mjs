// Readiness lint for a task description, whichever tracker it lives in. Pure. A ticket the factory claims must say what done
// looks like; one written by /dev-factory:plan (strict) also names scope limits and how to test.
const SECTIONS = { acceptance: /acceptance criteria|^ac$/i, outOfScope: /out of scope/i, testing: /testing decisions|test plan|testing/i };
const HEADING = /^\s*(?:#{1,6}\s*|h[1-6]\.\s*|\*\*|__)?\s*([A-Za-z][A-Za-z \/-]{1,40}?)\s*(?:\*\*|__)?\s*:?\s*$/;

export function parseSections(text) {
	const sections = {};
	let current = null;
	for (const line of text.split(/\r?\n/)) {
		const m = HEADING.exec(line);
		const name = m && Object.keys(SECTIONS).find((k) => SECTIONS[k].test(m[1].trim()));
		if (name) {
			current = name;
			sections[current] = [];
			continue;
		}
		if (m && /^\s*(#{1,6}|h[1-6]\.|\*\*)/.test(line)) {
			current = null;
			continue;
		}
		if (current && line.trim()) sections[current].push(line.trim());
	}
	return sections;
}

const items = (lines = []) => lines.filter((l) => /^([-*+]|\d+[.)]|\[[ x]\]|[-*] \[[ x]\])\s*\S/.test(l) || l.length >= 12);

// docs/plans/<KEY>/criteria.md, drafted by a criteria researcher when tasks.missingCriteria is propose or assume: an `ASSUMED:`
// heading with list items, then a `QUESTIONS:` heading with list items (`- none` when there are none). Both headings are needed;
// only list items count, so prose under a heading is no criterion.
const CRITERIA_HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*(ASSUMED|QUESTIONS)\s*:?\s*(?:\*\*|__)?\s*:?\s*$/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\]\s+)?(\S.*?)\s*$/;
// Each assumed item becomes one run.json decision ("Assumed criterion: <item>", at most 500 characters), so items are cut to fit and
// only the first MAX_ASSUMED_ITEMS are kept: a long draft never makes the scheduler's run.json write fail.
export const MAX_ASSUMED_ITEMS = 20;
export const MAX_ASSUMED_TEXT = 480;
const cutItem = (t) => (t.length <= MAX_ASSUMED_TEXT ? t : `${t.slice(0, MAX_ASSUMED_TEXT - 1).trimEnd()}…`);
export function parseCriteria(text) {
	const out = { assumed: null, questions: null };
	let current = null;
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const h = CRITERIA_HEADING.exec(line);
		if (h) {
			current = h[1].toLowerCase();
			out[current] ??= [];
			continue;
		}
		const m = current && LIST_ITEM.exec(line);
		if (m && !(current === 'questions' && /^none\.?$/i.test(m[1]))) out[current].push(m[1]);
	}
	const all = (out.assumed ?? []).map(cutItem);
	const assumed = all.slice(0, MAX_ASSUMED_ITEMS);
	const truncated = all.length > assumed.length || (out.assumed ?? []).some((t) => t.length > MAX_ASSUMED_TEXT);
	return {
		assumed,
		questions: out.questions ?? [],
		complete: out.assumed !== null && out.questions !== null,
		...(truncated ? { truncated: true } : {}),
	};
}

// Where a ticket's acceptance criteria come from: its own description first, else a complete criteria file with at least one
// ASSUMED item, else nowhere (null).
export function criteriaFrom(text, { criteria = null } = {}) {
	if (items(parseSections(text || '').acceptance).length > 0) return 'description';
	if (criteria == null) return null;
	const c = parseCriteria(criteria);
	return c.complete && c.assumed.length > 0 ? 'file' : null;
}

export function lintTicket(text, { strict = false, criteria = null } = {}) {
	const s = parseSections(text || '');
	const problems = [];
	if (criteriaFrom(text, { criteria }) === null)
		problems.push('needs acceptance criteria: add an Acceptance criteria section with at least one concrete, checkable item');
	if (strict) {
		if (items(s.outOfScope).length === 0) problems.push('needs an Out of scope section with at least one item');
		if (items(s.testing).length === 0) problems.push('needs a Testing decisions section naming the first red test');
	}
	return problems;
}

// "Remote-QA: staging" or "Remote-QA: staging (account: reviewer)", also as a list item or in bold: the ticket asks for its QA to
// run against that deployed environment (e2e-env.sh up --remote ENV [--account NAME]) instead of a stack started here. The names
// are the ones the settings use, so a line that does not look like a name is no request.
export function parseRemoteQa(text) {
	const m =
		/^\s*(?:[-*+]\s*)?(?:\*\*|__)?\s*remote[- ]qa\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*`?([A-Za-z0-9][A-Za-z0-9_-]*)`?(?:\s*[,(]?\s*(?:account\s*[:=]?\s*)`?([A-Za-z0-9][A-Za-z0-9_-]*)`?\)?)?\s*(?:\*\*|__)?\s*$/im.exec(
			text || '',
		);
	return m ? { env: m[1], account: m[2] ?? null } : null;
}
