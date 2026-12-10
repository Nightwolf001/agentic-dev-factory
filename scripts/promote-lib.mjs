// Checks a promotion of learnings into a repository's agent docs: only the "## Learned rules" section of an existing AGENTS.md,
// or of an existing feature doc under docs/agents/ that an AGENTS.md names, may change; each rule is one short line, with or
// without its evidence keys as the repository wants; and the section stays under a hard cap. Also lists learned rules that name
// paths the repository no longer has, so a scan can retire them. Pure, unit-tested.
export const HEADING = '## Learned rules';
export const MAX_RULE_CHARS = 200;
const KEY_SUFFIX = /\s\((?:[A-Za-z]+-\d+)(?:, [A-Za-z]+-\d+)*\)$/;
const RULE_RE = /^- .{10,}$/;

export function splitSection(text) {
	const i = text.indexOf(`\n${HEADING}`);
	const start = i === -1 ? (text.startsWith(HEADING) ? 0 : -1) : i + 1;
	if (start === -1) return { before: text, section: null, after: '' };
	const rest = text.slice(start + HEADING.length);
	const next = /\n#{1,2}\s+\S/.exec(rest);
	const end = next ? start + HEADING.length + next.index : text.length;
	return { before: text.slice(0, start), section: text.slice(start, end), after: text.slice(end) };
}

export const isAgentsFile = (p) => /(^|\/)AGENTS\.md$/.test(p) && !p.startsWith('dev-factory/') && !p.split('/').includes('..');
// A feature doc: read on demand through an index, so a rule that concerns one area lives there and not in every session's file.
export const isFeatureDoc = (p) => /^docs\/agents\/.+\.md$/.test(p) && !p.split('/').includes('..');
export const isPromotionTarget = (p) => isAgentsFile(p) || isFeatureDoc(p);

// A feature doc counts only when an AGENTS.md names it, by its path or by its path from docs/: otherwise no agent would find it.
export const isIndexed = (p, indexText) => indexText.includes(p) || indexText.includes(p.replace(/^docs\//, ''));

export const ruleLines = (section) =>
	section
		.split('\n')
		.slice(1)
		.filter((l) => l.trim());

// files: [{ path, before, after, isNew }]; before is '' for a new file. keys: true when each rule must end with its evidence keys,
// false when the repository bans task keys in its docs (the PR body carries them instead). indexText: every AGENTS.md at HEAD.
export function checkPromotion(files, { cap = 15, keys = true, indexText = '' } = {}) {
	const problems = [];
	if (!files.length) return ['no changed files'];
	for (const f of files) {
		if (!isPromotionTarget(f.path)) {
			problems.push(`${f.path}: only AGENTS.md files outside dev-factory/ and feature docs under docs/agents/ may change`);
			continue;
		}
		if (f.isNew) {
			problems.push(`${f.path}: a promotion never creates a file; use an existing one, or block and propose the new file`);
			continue;
		}
		if (isFeatureDoc(f.path) && !isIndexed(f.path, indexText)) {
			problems.push(`${f.path}: no AGENTS.md names this feature doc, so no agent would read the rule; use the AGENTS.md instead`);
			continue;
		}
		const b = splitSection(f.before);
		const a = splitSection(f.after);
		if (!a.section) {
			problems.push(`${f.path}: the "${HEADING}" section is missing`);
			continue;
		}
		const outsideSame =
			b.section === null
				? f.after.startsWith(f.before.replace(/\s*$/, '')) && a.before.trim() === f.before.trim()
				: a.before === b.before && a.after === b.after;
		if (!outsideSame) problems.push(`${f.path}: text outside the "${HEADING}" section changed`);
		const rules = ruleLines(a.section);
		if (rules.length > cap) problems.push(`${f.path}: ${rules.length} rules, the cap is ${cap}; retire or merge one first`);
		for (const r of rules) {
			if (!RULE_RE.test(r)) problems.push(`${f.path}: a rule must be one line "- <rule>": ${r.slice(0, 60)}`);
			else if (keys && !KEY_SUFFIX.test(r))
				problems.push(`${f.path}: rule must be one line "- <rule> (KEY)" with its evidence ticket: ${r.slice(0, 60)}`);
			else if (!keys && KEY_SUFFIX.test(r))
				problems.push(
					`${f.path}: this repository keeps task keys out of its docs; drop "(KEY)" and list the evidence in the PR body: ${r.slice(0, 60)}`,
				);
			else if (r.length > MAX_RULE_CHARS) problems.push(`${f.path}: rule is ${r.length} characters, the cap is ${MAX_RULE_CHARS}`);
		}
	}
	return problems;
}

// The repository paths a rule names in backticks: a token with a slash, no spaces, no globs, placeholders or URLs. A bare file name
// is left out because it does not say where the file is.
export function pathsIn(rule) {
	const out = [];
	for (const [, t] of rule.matchAll(/`([^`\s]+)`/g)) {
		const p = t.replace(/^\.\//, '').replace(/\/$/, '');
		if (/[*?<>{}$|;:]/.test(t) || p.startsWith('/') || p.startsWith('~') || p.split('/').includes('..')) continue;
		if (p.includes('/')) out.push(p);
	}
	return out;
}

// docs: [{ path, text }]; exists(p) says whether the repository has that file or folder. A path counts from the repository root or
// from the doc's own folder. Returns the learned rules whose named paths are all gone: a rule that points nowhere sends the next
// agent to look for something that is not there.
export function staleRules(docs, exists) {
	const stale = [];
	for (const d of docs) {
		const { section } = splitSection(d.text);
		if (!section) continue;
		const dir = d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/') + 1) : '';
		for (const rule of ruleLines(section)) {
			const named = pathsIn(rule);
			if (!named.length) continue;
			const missing = named.filter((p) => !exists(p) && !(dir && exists(dir + p)));
			if (missing.length === named.length) stale.push({ path: d.path, rule, missing });
		}
	}
	return stale;
}
