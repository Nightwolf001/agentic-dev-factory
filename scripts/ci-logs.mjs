// What a fix pass for failing CI checks (review.fixFailedChecks) hands the builder: the tail of each failing step's log, redacted.
// It runs no gh itself, so it needs no sandbox exclusion: the scheduler reads the logs with `gh run view <id> --log-failed`
// (gh is already outside the sandbox) into files, and this script only reads files.
//
//   ci-logs.mjs runs --rollup-file F          F is `gh pr view N --json statusCheckRollup`; prints the failing checks as JSON
//                                             [{name, conclusion, url, runId}] (runId null for a check that is not a GitHub
//                                             Actions run: its log cannot be read with gh, only its name and link are passed)
//   ci-logs.mjs excerpt --log-file F [--log-file G ...] --out O [--max-lines N] [--worktree W]
//                                             writes the last N lines (80) of each failing step, through redactText and cut to
//                                             the last 8 KB, to O, in a fenced block the log cannot close
//
// The text of a CI log is not the factory's: it can hold tokens, addresses and anything a test printed. Every line goes through
// the scrub (scrub-lib.mjs redactText) with telemetry.scrubPatterns and, with --worktree, the QA account's password from its
// env.json, before it is written anywhere a prompt reads.
import fs from 'node:fs';
import path from 'node:path';
import { load } from './config.mjs';
import { checksOf } from './frontier.mjs';
import { isMain } from './is-main.mjs';
import { redactText } from './scrub-lib.mjs';

export const DEFAULT_MAX_LINES = 80;
export const DEFAULT_MAX_BYTES = 8192;

// The last maxBytes bytes of a text (whole lines), with a note of what was cut: an excerpt goes into a prompt, so it stays small.
export function capBytes(text, maxBytes = DEFAULT_MAX_BYTES) {
	if (Buffer.byteLength(text) <= maxBytes) return text;
	const lines = text.split('\n');
	const kept = [];
	let size = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const n = Buffer.byteLength(lines[i]) + 1;
		if (size + n > maxBytes) break;
		kept.unshift(lines[i]);
		size += n;
	}
	return `(${Buffer.byteLength(text) - size} bytes left out)\n${kept.join('\n')}`;
}

// The text in a fenced block no line of it can close: the fence is longer than the longest run of backticks in the text.
export function fenced(text, info = 'text') {
	const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
	const fence = '`'.repeat(Math.max(3, longest + 1));
	return `${fence}${info}\n${String(text).replace(/\n$/, '')}\n${fence}\n`;
}

// The failing checks of a rollup, with the GitHub Actions run each belongs to (from its link), so the scheduler knows which logs to read.
export function failingRuns(rollup) {
	return checksOf(rollup).failing.map((f) => {
		const m = /\/actions\/runs\/(\d+)/.exec(String(f.url ?? ''));
		return { ...f, runId: m ? m[1] : null };
	});
}

// `gh run view --log-failed` prints `<job>\t<step>\t<time> <text>` per line. Lines are grouped by job and step, in the order the
// log shows them, and each group keeps its last maxLines lines (the error is at the end of a failing step). A line without that
// shape is kept under its file's own heading. Returns the redacted text.
export function excerpt(log, { maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES, patterns = [], secrets = [], label = 'log' } = {}) {
	const groups = new Map();
	for (const raw of String(log ?? '').split(/\r?\n/)) {
		if (!raw.trim()) continue;
		const parts = raw.split('\t');
		const [head, text] = parts.length >= 3 ? [`${parts[0]} / ${parts[1]}`, parts.slice(2).join('\t')] : [label, raw];
		const line = text.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '');
		if (!groups.has(head)) groups.set(head, []);
		groups.get(head).push(line);
	}
	const keep = Math.max(1, Math.floor(maxLines));
	const out = [];
	for (const [head, lines] of groups) {
		const tail = lines.slice(-keep);
		out.push(`## ${head}`);
		if (lines.length > tail.length) out.push(`(${lines.length - tail.length} earlier lines left out)`);
		out.push(...tail, '');
	}
	return capBytes(redactText(out.join('\n'), { extraPatterns: patterns, secrets }).text.trimEnd(), maxBytes) + '\n';
}

function args(argv) {
	const out = { _: [], 'log-file': [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--log-file') out['log-file'].push(argv[++i]);
		else if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
		else out._.push(argv[i]);
	}
	return out;
}

// The QA account's password, when the worktree's env.json names the variable that holds it (as evidence.mjs reads it).
function secretsOf(worktree, env = process.env) {
	if (!worktree) return [];
	try {
		const names = JSON.parse(fs.readFileSync(path.join(worktree, '.dev-factory', 'env.json'), 'utf8')).secretEnv;
		return (Array.isArray(names) ? names : []).map((n) => env[n]).filter(Boolean);
	} catch {
		return [];
	}
}

function main() {
	const a = args(process.argv.slice(2));
	if (a._[0] === 'runs' && a['rollup-file']) {
		const data = JSON.parse(fs.readFileSync(a['rollup-file'], 'utf8'));
		console.log(JSON.stringify(failingRuns(Array.isArray(data) ? data : data?.statusCheckRollup)));
		return;
	}
	if (a._[0] === 'excerpt' && a['log-file'].length && a.out) {
		const maxLines = a['max-lines'] === undefined ? DEFAULT_MAX_LINES : Number(a['max-lines']);
		if (!Number.isInteger(maxLines) || maxLines < 1) throw new Error('--max-lines must be a positive whole number');
		const cfg = load();
		const patterns = cfg.telemetry?.scrubPatterns ?? [];
		const secrets = secretsOf(a.worktree);
		const text = a['log-file']
			.map((f) => excerpt(fs.readFileSync(f, 'utf8'), { maxLines, patterns, secrets, label: path.basename(f) }))
			.join('\n');
		fs.writeFileSync(a.out, fenced(capBytes(text, DEFAULT_MAX_BYTES)));
		console.log(JSON.stringify({ out: a.out, files: a['log-file'].length, lines: text.split('\n').length - 1 }));
		return;
	}
	console.error('usage: ci-logs.mjs runs --rollup-file F | excerpt --log-file F [--log-file G] --out O [--max-lines N] [--worktree W]');
	process.exit(3);
}

if (isMain(import.meta.url)) {
	try {
		main();
	} catch (e) {
		console.error(`ci-logs: ${e.message}`);
		process.exit(1);
	}
}
