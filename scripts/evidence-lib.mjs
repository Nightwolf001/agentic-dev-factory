// What a finished QA run leaves that a person should see on the ticket, and what is safe to attach to it. Pure where it can be,
// so it is unit-tested; scripts/evidence.mjs is the command and scripts/jira-mcp.mjs does the upload.
//
// The files come from the run's manifest (bin/qa.mjs wrote it and hashed every file), never from listing the folder: a file that
// is not in the manifest, that changed since, or that is a link to somewhere else is not attached. A file over
// evidence.maxAttachmentMb (9 MB by default, under Jira's 10 MB limit) is left out and named, not silently dropped.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { globToRegExp } from './env-build-files.mjs';
import { redactText } from './scrub-lib.mjs';

export const DEFAULT_MAX_MB = 9;

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const within = (child, parent) => child === parent || child.startsWith(parent + path.sep);

export const runDir = (root, key, run) => path.join(root, '.dev-factory', 'evidence', key, `run-${run}`);

// The name a file is attached under on the tracker: `<KEY>-run-<N>-<name>`, `name` being the file's bare name on disk
// (`<case>-<step>.<ext>`, `<case>-probe-<n>.json`, `summary.md`). The run in the name keeps a later run's screenshot of the same
// size from being taken for one already attached, and the key and run tell a person which run a file came from. Only a task key
// (letters, digits and _ then -<digits>), a positive whole run and a bare name of letters, digits, `.`, `_` and `-` are taken, so
// the name can carry no path, no other key and nothing a scrub would have to remove. Past MAX_UPLOAD_NAME characters the case part
// is shortened and a short hash of the whole name is added, so two long cases stay apart and the key, run, step and extension stay.
export const MAX_UPLOAD_NAME = 120;
const TASK_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function uploadName({ key, run, name }) {
	if (typeof key !== 'string' || !TASK_KEY.test(key)) throw new Error(`the key ${JSON.stringify(key)} is not a task key`);
	if (!Number.isInteger(run) || run < 1) throw new Error(`the run ${JSON.stringify(run)} is not a QA run number`);
	if (typeof name !== 'string' || !SAFE_NAME.test(name) || name.includes('..')) throw new Error(`${JSON.stringify(name)} is not a bare file name`);
	const prefix = `${key}-run-${run}-`;
	if (prefix.length + name.length <= MAX_UPLOAD_NAME) return prefix + name;
	// the step and extension: -<n>.<ext...> or -probe-<n>.json at the end; else the extension alone
	const tail = /-(?:probe-)?\d+\.[^-]*$/.exec(name)?.[0] ?? /\.[^.-]*$/.exec(name)?.[0] ?? '';
	const hash = `-${createHash('sha256').update(name).digest('hex').slice(0, 6)}`;
	const room = MAX_UPLOAD_NAME - prefix.length - tail.length - hash.length;
	if (room < 1) throw new Error(`${JSON.stringify(name)} is too long to name an upload`);
	const head =
		name
			.slice(0, name.length - tail.length)
			.slice(0, room)
			.replace(/[._-]+$/, '') || 'x';
	return prefix + head + hash + tail;
}

// What a file shows a person: `<case>: <the case's assertion>`, one line, redacted before it is cut (a secret across the cut would
// otherwise survive as a prefix no rule recognises)
export const MAX_SHOWS = 300;
const showsLine = (c, slug, red) =>
	red(
		`${slug}: ${
			String(c?.assertion ?? '')
				.replace(/\s+/g, ' ')
				.trim() || 'no assertion recorded'
		}`,
	).slice(0, MAX_SHOWS);

// -> { attach: [{ name, upload, file, bytes, type, case, step, shows }], skipped: [{ name, bytes, why }], problems: [] }
export function listEvidence({ root, run, maxMb = DEFAULT_MAX_MB, secrets = [], patterns = [] }) {
	const red = (t) => redactText(t, { secrets, extraPatterns: patterns }).text;
	const manifestFile = path.join(root, '.dev-factory', 'qa', `run-${run}.json`);
	if (!fs.existsSync(manifestFile)) throw new Error(`no QA run ${run} in ${root}`);
	const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
	if (!m.verdict) throw new Error(`run ${run} is not finished: nothing to attach yet`);
	const dir = runDir(root, m.key, run);
	const realDir = fs.existsSync(dir) ? fs.realpathSync(dir) : null;
	const out = { key: m.key, run, verdict: m.verdict, attach: [], skipped: [], problems: [] };
	const names = new Set();
	for (const e of m.evidence ?? []) {
		const name = path.basename(e.file);
		const abs = path.join(root, e.file);
		let real;
		try {
			real = fs.realpathSync(abs);
		} catch {
			out.problems.push(`${name} is missing`);
			continue;
		}
		if (!realDir || !within(real, realDir)) {
			out.problems.push(`${name} resolves outside the run folder and is not attached`);
			continue;
		}
		if (e.sha256 && sha256(real) !== e.sha256) {
			out.problems.push(`${name} changed since it was recorded and is not attached`);
			continue;
		}
		let upload;
		try {
			upload = uploadName({ key: m.key, run, name });
		} catch (err) {
			out.problems.push(`${name} is not attached: ${err.message}`);
			continue;
		}
		if (names.has(upload)) continue; // Jira would show two files of one name; the first stands
		names.add(upload);
		const bytes = fs.statSync(real).size;
		if (bytes > maxMb * 1024 * 1024) {
			out.skipped.push({ name, bytes, why: `over ${maxMb} MB` });
			continue;
		}
		const shows = showsLine(
			(m.cases ?? []).find((c) => c.slug === e.case),
			e.case ?? name,
			red,
		);
		out.attach.push({ name, upload, file: real, bytes, type: e.type ?? 'image', case: e.case, step: e.step ?? null, shows });
	}
	return out;
}

const lines = (t) => String(t ?? '').split('\n');

// Generated files: kept in the diff stat, never picked as a key hunk, since a lockfile or a snapshot is often the biggest file of a
// change and says nothing about it.
export const KEY_HUNK_SKIP = [
	'**/*.lock',
	'**/package-lock.json',
	'**/yarn.lock',
	'**/pnpm-lock.yaml',
	'**/*.snap',
	'**/__snapshots__/**',
	'**/*.min.js',
	'**/*.min.css',
	'**/*.map',
];
const SKIP_RES = KEY_HUNK_SKIP.map(globToRegExp);

// The changed files and the first hunks of the biggest ones that are not generated (KEY_HUNK_SKIP), redacted. Not the whole diff: a
// person wants to see what the change is, the PR has the rest.
export function diffDigest({ root, base, head = 'HEAD', hunkFiles = 3, hunkLines = 30, secrets = [], patterns = [] }) {
	const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 128 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
	let stat = '';
	let patch = '';
	// a base or head that starts with "-" would be read by git as an option (--output=FILE writes a file)
	if (/^-/.test(String(base)) || /^-/.test(String(head))) return { stat: '', hunks: '', note: `the diff against ${base} could not be read` };
	try {
		stat = git('diff', '--stat', '--no-color', `${base}...${head}`);
		patch = git('diff', '-U2', '--no-color', '--no-ext-diff', `${base}...${head}`);
	} catch {
		return { stat: '', hunks: '', note: `the diff against ${base} could not be read` };
	}
	const files = patch.split(/^diff --git /m).filter(Boolean);
	const fileOf = (f) => lines(f)[0].replace(/^a\/(\S+) b\/.*/, '$1');
	const biggest = files
		.filter((f) => !SKIP_RES.some((re) => re.test(fileOf(f))))
		.map((f) => ({ f, n: lines(f).length }))
		.sort((a, b) => b.n - a.n)
		.slice(0, hunkFiles);
	const hunks = biggest.map(({ f }) => {
		const ls = lines(f);
		const header = fileOf(f);
		const body = ls.slice(ls.findIndex((l) => l.startsWith('@@'))).slice(0, hunkLines);
		return `--- ${header}\n${body.join('\n')}`;
	});
	const red = (t) => redactText(t, { secrets, extraPatterns: patterns }).text;
	return { stat: red(stat).trim(), hunks: red(hunks.join('\n\n')).trim(), note: null };
}

// The text of the summary a person reads on the ticket: the verdict, what each case showed, the diff, and short excerpts of the text
// evidence (probe answers, worker output, log tails, serial logs, JUnit reports and firmware size, backtrace and core dump records; they were redacted when they were kept, and are again here).
export function summaryText({ root, run, listing, digest, secrets = [], patterns = [], excerptChars = 400 }) {
	const m = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'qa', `run-${run}.json`), 'utf8'));
	const out = [`QA run ${run} for ${m.key}: ${m.verdict}`, `head ${m.head}`];
	if (m.caseSummary)
		out.push(
			Object.entries(m.caseSummary)
				.map(([k, v]) => `${k}: ${v.passed}/${v.total} passed`)
				.join(', '),
		);
	out.push('', 'Cases');
	for (const c of m.cases ?? []) out.push(`- ${c.slug} (${c.kind ?? 'ui'}): ${c.status}${c.assertion ? ` - ${c.assertion}` : ''}`);
	if (listing.attach.length) out.push('', 'Files', ...listing.attach.map((a) => `- ${a.upload}: ${a.shows}`));
	if (digest?.stat) out.push('', 'Change', digest.stat);
	if (digest?.hunks) out.push('', 'Key hunks', digest.hunks);
	if (digest?.note) out.push('', digest.note);
	const texts = listing.attach.filter((a) => ['probe', 'worker', 'log', 'serial', 'junit', 'size', 'backtrace', 'coredump'].includes(a.type));
	if (texts.length) {
		out.push('', 'Excerpts');
		for (const t of texts)
			out.push(
				`${t.name}:`,
				// redacted first and cut after: a secret that straddles the cut would otherwise survive as a prefix no pattern recognises
				redactText(fs.readFileSync(t.file, 'utf8'), { secrets, extraPatterns: patterns }).text.slice(0, excerptChars).trimEnd(),
				'',
			);
	}
	if (listing.skipped.length)
		out.push('', 'Left out (too large to attach)', ...listing.skipped.map((s) => `- ${s.name} (${(s.bytes / 1048576).toFixed(1)} MB, ${s.why})`));
	if (listing.problems.length) out.push('', 'Not attached', ...listing.problems.map((p) => `- ${p}`));
	return redactText(out.join('\n'), { secrets, extraPatterns: patterns }).text.trimEnd() + '\n';
}
