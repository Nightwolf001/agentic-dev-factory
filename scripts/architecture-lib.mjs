// The project-architecture standard (skills/project-architecture/) as pure functions over a repository's file list: which
// variant it is, which folders are components, the gap between it and the standard (audit), that gap as a task description
// (report), and the files the standard needs that are missing (scaffold). architecture.mjs reads the repository and prints.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKER_VERSION, checkDocs } from '../skills/project-architecture/assets/docs-check.mjs';

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'project-architecture');
export const STANDARD = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'standard.json'), 'utf8'));
export const ADOPT_TITLE = 'Adopt the project-architecture standard';
export const asset = (name) => fs.readFileSync(path.join(SKILL_DIR, 'assets', name), 'utf8');

const VENDORED = /(^|\/)(node_modules|managed_components|vendor|third_party|\.pio|build|dist)\//;
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const base = (p) => p.slice(p.lastIndexOf('/') + 1);
const isFirmwareFile = (p) => base(p) === 'platformio.ini' || /^sdkconfig(\.defaults)?$/.test(base(p)) || /(^|\/)main\/CMakeLists\.txt$/.test(p);
const WEB_BUILD = new Set(['package.json', 'composer.json', 'pyproject.toml', 'go.mod', 'Gemfile']);

export function detectVariant(paths) {
	const live = paths.filter((p) => !VENDORED.test(p));
	if (live.some(isFirmwareFile)) return 'firmware';
	if (live.some((p) => WEB_BUILD.has(base(p)))) return 'web';
	return 'other';
}

// The folders that are components: a web repository's first- and second-level folders with their own build file (clients/web/,
// services/api/, tools/), a firmware repository's folders that hold a toolchain (a main/CMakeLists.txt's parent, platformio.ini).
export function components(paths, variant = detectVariant(paths)) {
	const live = paths.filter((p) => !VENDORED.test(p) && !p.startsWith('.') && !p.startsWith('docs/'));
	const found = new Set();
	for (const p of live) {
		const d = dirOf(p);
		if (variant === 'firmware') {
			if (/(^|\/)main\/CMakeLists\.txt$/.test(p)) found.add(dirOf(d));
			else if (isFirmwareFile(p) || WEB_BUILD.has(base(p))) found.add(d);
		} else if (WEB_BUILD.has(base(p))) found.add(d);
	}
	found.delete('');
	return [...found].filter((d) => d.split('/').length <= 2).sort();
}

const parseMarker = (text) => {
	try {
		return text ? JSON.parse(text) : null;
	} catch {
		return { invalid: true };
	}
};
const checkerVersion = (text) => Number(/CHECKER_VERSION\s*=\s*(\d+)/.exec(text ?? '')?.[1] ?? 0);

/**
 * @param {string[]} paths every tracked path
 * @param {(p: string) => string|null} read a tracked file's text, or null
 * @returns {{variant, marker, standardVersion, findings: {rule, path?, detail}[], ok: boolean}}
 */
export function audit(paths, read, standard = STANDARD) {
	const set = new Set(paths);
	const marker = parseMarker(set.has('agents-standard.json') ? read('agents-standard.json') : null);
	const variant = marker?.variant ?? detectVariant(paths);
	const findings = [];
	const add = (rule, p, detail) => findings.push({ rule, ...(p ? { path: p } : {}), detail });
	if (!set.has('AGENTS.md'))
		add(
			'no-index',
			'AGENTS.md',
			set.has('CLAUDE.md') ? 'no root AGENTS.md; rename CLAUDE.md to AGENTS.md and trim it to an index' : 'no root AGENTS.md index',
		);
	if (!marker) add('no-marker', 'agents-standard.json', 'no agents-standard.json: the repository does not follow a version of the standard');
	else if (marker.invalid) add('bad-marker', 'agents-standard.json', 'agents-standard.json is not valid JSON');
	else if ((marker.standardVersion ?? 0) < standard.standardVersion)
		add(
			'marker-behind',
			'agents-standard.json',
			`follows version ${marker.standardVersion ?? 0}; the standard is at ${standard.standardVersion}`,
		);
	const checker = set.has('scripts/docs-check.mjs') ? read('scripts/docs-check.mjs') : null;
	if (checker === null) add('no-checker', 'scripts/docs-check.mjs', "no docs check: copy the standard's scripts/docs-check.mjs and run it in CI");
	else if (checkerVersion(checker) < standard.checkerVersion)
		add('checker-behind', 'scripts/docs-check.mjs', `checker version ${checkerVersion(checker)}; the standard's is ${standard.checkerVersion}`);
	for (const c of components(paths, variant))
		if (!set.has(`${c}/AGENTS.md`)) add('no-component-file', `${c}/AGENTS.md`, `component ${c}/ has no AGENTS.md`);
	const md = paths.filter((p) => /\.md$/i.test(p) && !VENDORED.test(p));
	const files = md.map((p) => ({ path: p, content: read(p) ?? '' }));
	for (const f of files)
		if ((f.path === 'AGENTS.md' || f.path.endsWith('/AGENTS.md')) && !/^## Learned rules\s*$/m.test(f.content))
			add('no-learned-rules', f.path, 'no "## Learned rules" section, so the promoter cannot write here');
	for (const v of checkDocs(files, marker && !marker.invalid ? marker : {})) add(v.rule, v.path, v.line ? `line ${v.line}: ${v.detail}` : v.detail);
	return {
		variant,
		marker: marker && !marker.invalid ? marker : null,
		standardVersion: standard.standardVersion,
		findings,
		ok: findings.length === 0,
	};
}

const RULE_TEXT = {
	'no-index': 'Root index',
	'no-marker': 'Version marker',
	'bad-marker': 'Version marker',
	'marker-behind': 'Version marker',
	'no-checker': 'Docs check',
	'checker-behind': 'Docs check',
	'no-component-file': 'Component files',
	'no-learned-rules': 'Learned rules sections',
	'task-key': 'Task keys in agent docs',
	lines: 'Over the size limits',
	bytes: 'Over the size limits',
	'line-length': 'Over the size limits',
	unindexed: 'Feature docs no index names',
	'claude-beside-agents': 'CLAUDE.md beside AGENTS.md',
};

// The audit as a task description that passes `qa.mjs ticket lint --strict true`, so a person can queue it and a builder can
// build it like any task. It names folders on its Areas line, never files.
export function report(result) {
	const groups = new Map();
	for (const f of result.findings) {
		const g = RULE_TEXT[f.rule] ?? f.rule;
		if (!groups.has(g)) groups.set(g, []);
		groups.get(g).push(f);
	}
	const lines = [
		'## Summary',
		'',
		`Bring this repository's agent docs to version ${result.standardVersion} of the factory's project-architecture standard (${result.variant} variant): a small root \`AGENTS.md\` index, an \`AGENTS.md\` per component, feature docs under \`docs/agents/\`, a \`## Learned rules\` section in each, and a docs check. This task was filed by the factory and is never queued by it: add the factory label when you want it built.`,
		'',
		'## What the audit found',
		'',
	];
	if (!result.findings.length) lines.push('-   Nothing: the repository follows the standard.');
	for (const [g, list] of groups) {
		lines.push(`-   **${g}**`);
		for (const f of list.slice(0, 12)) lines.push(`    -   \`${f.path}\`: ${f.detail}`);
		if (list.length > 12) lines.push(`    -   and ${list.length - 12} more`);
	}
	const areas = new Set(['docs/agents/']);
	for (const f of result.findings) if (f.path && f.path.includes('/')) areas.add(`${f.path.slice(0, f.path.lastIndexOf('/'))}/`);
	lines.push(
		'',
		'## Acceptance criteria',
		'',
		'-   The root `AGENTS.md` is an index within the limits, and names every feature doc.',
		'-   Every component folder the audit lists has an `AGENTS.md`, and every `AGENTS.md` ends with a `## Learned rules` section.',
		"-   `agents-standard.json` names the current standard version, and `scripts/docs-check.mjs` is the standard's current copy.",
		"-   `node scripts/docs-check.mjs` exits 0, and the factory's audit (`/dev-factory:adopt`) reports no findings.",
		'-   Text is moved, not rewritten: every rule that was in a doc is still in exactly one doc.',
		'',
		'## Out of scope',
		'',
		'-   Code changes. Only agent docs, the marker and the checker change.',
		'-   The CI step that runs `node scripts/docs-check.mjs`: the PR body names it for a person to add, since a ticket run may not edit `.github/`.',
		'',
		'## Testing decisions',
		'',
		'-   The seam is the docs check: run `node scripts/docs-check.mjs` first and watch it fail, then make it pass.',
		'',
		'Blocked by: none',
		'',
		`Areas: ${[...areas].sort().join(', ')}`,
	);
	return `${lines.join('\n')}\n`;
}

const fill = (tmpl, vars) => tmpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');

// The files the standard needs that the repository lacks, with their starting text. It never lists a file that exists, so
// applying the plan never changes a file a person wrote.
export function scaffold(paths, { name = 'This repository', keyPrefixes = [], variant = detectVariant(paths), testCommand = 'npm test' } = {}) {
	const set = new Set(paths);
	const comps = components(paths, variant);
	const plan = [];
	if (!set.has('AGENTS.md'))
		plan.push({
			path: 'AGENTS.md',
			content: fill(asset('root-AGENTS.md.tmpl'), {
				name,
				purpose: '(One paragraph: what this repository is and who uses it.)',
				components: comps.length
					? comps.map((c) => `-   \`${c}/\`: (what it is); rules in \`${c}/AGENTS.md\``).join('\n')
					: '-   (the main folders and what each holds)',
				testCommand,
			}),
		});
	for (const c of comps)
		if (!set.has(`${c}/AGENTS.md`))
			plan.push({
				path: `${c}/AGENTS.md`,
				content: fill(asset('component-AGENTS.md.tmpl'), { component: `${c}/`, purpose: '(What this folder is.)' }),
			});
	if (!set.has('agents-standard.json'))
		plan.push({
			path: 'agents-standard.json',
			content: `${JSON.stringify({ standardVersion: STANDARD.standardVersion, variant, taskKeyPrefixes: keyPrefixes, exempt: [] }, null, '\t')}\n`,
		});
	if (!set.has('scripts/docs-check.mjs')) plan.push({ path: 'scripts/docs-check.mjs', content: asset('docs-check.mjs') });
	return plan;
}

export const statusLine = (result) =>
	!result.marker
		? `project-architecture: not adopted (${result.findings.length} finding(s); /dev-factory:adopt report files the task)`
		: `project-architecture: version ${result.marker.standardVersion ?? 0} of ${result.standardVersion}, ${result.findings.length ? `${result.findings.length} finding(s)` : 'no findings'}`;

export { CHECKER_VERSION };
