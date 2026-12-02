// What a run got done before it stopped, as short lines for the "Done so far" part of a block comment, so the person who answers
// it sees what is already built and does not ask for it again. Read-only, and never fails: whatever cannot be read is left out.
//
//   progress-lib.mjs --worktree W --base B   prints one line each (commit subjects, then QA, then review), nothing when there is none
//
// The lines, in order:
//   up to 5 commit subjects on the branch since the base, newest first
//   QA: <n> case(s), <verdict>                    from the newest .dev-factory/qa/run-<n>.json (verdict open while it is unfinished),
//                                                 or QA: not run at this head when that run names another head
//   Review: spec <state>, standards <state>       from the newest record of each axis in .dev-factory/review/, when any exists
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';

const MAX_COMMITS = 5;
const AXES = ['spec', 'standards'];

const readJson = (file) => {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
};

const list = (dir) => {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
};

function commits(worktree, base) {
	// --end-of-options: a base that starts with -- is a revision, never an option such as --output
	const r = spawnSync('git', ['-C', worktree, 'log', '--format=%s', '-n', String(MAX_COMMITS), '--end-of-options', `${base}..HEAD`], {
		encoding: 'utf8',
	});
	return r.status === 0 ? r.stdout.split('\n').filter((l) => l.trim()) : [];
}

function qa(worktree) {
	const dir = path.join(worktree, '.dev-factory', 'qa');
	const newest = list(dir)
		.map((f) => /^run-(\d+)\.json$/.exec(f))
		.filter(Boolean)
		.sort((a, b) => Number(b[1]) - Number(a[1]))[0];
	const m = newest && readJson(path.join(dir, newest[0]));
	if (!m) return [];
	// a verdict from an older head says nothing about what the branch holds now
	if (m.head) {
		const r = spawnSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
		if (r.status !== 0 || r.stdout.trim() !== m.head) return ['QA: not run at this head'];
	}
	const n = Array.isArray(m.cases) ? m.cases.length : 0;
	const verdict = m.verdict ? String(m.verdict).replace(/_/g, ' ') : 'open';
	return [`QA: ${n} case(s), ${verdict}`];
}

function review(worktree) {
	const dir = path.join(worktree, '.dev-factory', 'review');
	const files = list(dir);
	const states = AXES.map((axis) => {
		const newest = files
			.filter((f) => f.endsWith(`-${axis}.json`))
			.map((f) => readJson(path.join(dir, f)))
			.filter(Boolean)
			.sort((x, y) => String(y.at).localeCompare(String(x.at)))[0];
		if (!newest) return null;
		const open = (newest.counts?.critical ?? 0) + (newest.counts?.high ?? 0);
		return open ? `${open} Critical or High open` : 'clean';
	});
	if (states.every((s) => s === null)) return [];
	return [`Review: ${AXES.map((axis, i) => `${axis} ${states[i] ?? 'not recorded'}`).join(', ')}`];
}

export function progressLines({ worktree, base }) {
	if (!worktree || !fs.existsSync(worktree)) return [];
	return [...(base ? commits(worktree, base) : []), ...qa(worktree), ...review(worktree)];
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	const worktree = val('worktree');
	if (!worktree) {
		console.error('usage: progress-lib.mjs --worktree W --base B');
		process.exit(3);
	}
	const lines = progressLines({ worktree: path.resolve(worktree), base: val('base') });
	if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
}
