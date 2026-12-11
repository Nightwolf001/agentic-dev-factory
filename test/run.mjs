// Runs the suite with the longest files first, as TAP: node test/run.mjs [--pattern REGEX] [test files...]     default: every test/*.test.mjs
// `node --test` starts the files by name, so a long one can start last and run on alone. The order is the only difference: what a file
// prints and the exit status are the same.
import fs from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';
import { tap } from 'node:test/reporters';
import { isMain } from '../scripts/is-main.mjs';

// The files that take longest (they start the factory's shell scripts over and over), by the start of their name.
const LONG = ['doctor', 'scheduler', 'e2e-env', 'mobile', 'qa.', 'lock', 'guard-hardening', 'stack', 'qa-env', 'pass-args', 'worktree'];

export function longestFirst(files) {
	const rank = (f) => {
		const at = LONG.findIndex((p) => path.basename(f).startsWith(p));
		return at < 0 ? LONG.length : at;
	};
	return [...files].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const pattern = argv[0] === '--pattern' ? argv.splice(0, 2)[1] : null;
	const dir = import.meta.dirname;
	const named = argv.length
		? argv
		: fs
				.readdirSync(dir)
				.filter((f) => f.endsWith('.test.mjs'))
				.map((f) => path.join(dir, f));
	run({
		files: longestFirst(named.map((f) => path.resolve(f))),
		concurrency: true,
		...(pattern ? { testNamePatterns: [new RegExp(pattern)] } : {}),
	})
		.on('test:fail', (t) => {
			if (t.todo === undefined || t.todo === false) process.exitCode = 1;
		})
		.compose(tap)
		.pipe(process.stdout);
}
