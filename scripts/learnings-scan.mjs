// Reads the Learnings sections of merged PR bodies and prints promotion candidates for /dev-factory:improve, or rebuilds this
// machine's learnings index from them so a build's preload works on a machine that never ran the builds.
//   learnings-scan.mjs candidates [--since ISO] [--min N]
//   learnings-scan.mjs index [--if-older-than HOURS]   {"indexed","skipped"}, or {"fresh": true} when the index is newer
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { entriesFromPrs, indexIsStale, indexRows, promotionCandidates } from './learnings-lib.mjs';
import { indexLearnings, learningsIndex } from './run-record.mjs';

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);

if (argv[0] !== 'candidates' && argv[0] !== 'index') {
	console.error('usage: learnings-scan.mjs candidates [--since ISO] [--min N] | index [--if-older-than HOURS]');
	process.exit(3);
}
const file = learningsIndex();
if (argv[0] === 'index' && argv.includes('--if-older-than')) {
	const exists = fs.existsSync(file);
	if (!indexIsStale({ exists, mtimeMs: exists ? fs.statSync(file).mtimeMs : 0, hours: Number(opt('if-older-than', 24)) })) {
		console.log(JSON.stringify({ fresh: true }));
		process.exit(0);
	}
}
const since = opt('since', '');
// gh holds the whole list before printing it, and a few long PR bodies pass Node's 1 MiB default, so the buffer is
// raised. A --since that starts with a date also asks gh only for PRs merged from that day on; the search is
// day-granular, so the exact filter below stays.
const day = /^\d{4}-\d{2}-\d{2}/.exec(since)?.[0];
const search = day ? ['--search', `merged:>=${day}`] : [];
const ghArgs = ['pr', 'list', '--state', 'merged', '--limit', '200', ...search, '--json', 'title,body,mergedAt,comments'];
const prs = JSON.parse(execFileSync('gh', ghArgs, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
const entries = entriesFromPrs(prs.filter((p) => !since || p.mergedAt > since));
if (argv[0] === 'index') {
	const result = indexLearnings(file, indexRows(entries));
	const now = new Date();
	fs.utimesSync(file, now, now); // a rebuild that found nothing new still counts as fresh
	console.log(JSON.stringify(result));
	process.exit(0);
}
console.log(JSON.stringify({ entries: entries.length, candidates: promotionCandidates(entries, Number(opt('min', 2))) }, null, 2));
