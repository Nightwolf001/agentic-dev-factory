// The title and body of a work-in-progress draft PR for a blocked task (blocked.publishPartial, off by default), so the work a run
// did before it stopped can be read while a person answers. Pure, apart from the CLI, which reads the decision file and the
// worktree's progress. The `[WIP]` title and the `blocked.partialLabel` label make auto-merge and `qa.mjs verify --title` refuse it
// until a ship retitles it.
//
//   partial-pr.mjs title --key K --summary S
//        [WIP] <summary> [<K>]   (the [KEY] suffix keeps prStateFor finding the PR by its key)
//   partial-pr.mjs body --worktree W --key K --reason R (--decision D | --decision-file F) [--base B]
//        the headline (the reason), Decision needed: <the decision, one line, never cut>, Done so far: (progress-lib lines since
//        origin/<base>, the base read from run.json when not given), and a line saying the PR is not ready. Exit 3 on bad usage.
import fs from 'node:fs';
import path from 'node:path';
import { paragraph, quietMentions } from './comment-lib.mjs';
import { isMain } from './is-main.mjs';
import { progressLines } from './progress-lib.mjs';

const KEY = /^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/;
const MAX_SUMMARY = 200;
const MAX_PROGRESS = 20;

export function partialTitle({ key, summary }) {
	if (!KEY.test(String(key ?? ''))) throw new Error(`partialTitle: not a task key: ${JSON.stringify(key)}`);
	const suffix = `[${key}]`;
	let text = paragraph(summary, MAX_SUMMARY);
	if (text.endsWith(suffix)) text = text.slice(0, -suffix.length).trim();
	return `[WIP] ${text} ${suffix}`;
}

// One line, defanged, never cut, and pinging nobody (a bare @name shown as code)
const wholeLine = (t) => quietMentions(paragraph(t, Number.MAX_SAFE_INTEGER));

export function partialBody({ reason, decision, progress = [] }) {
	const lines = [wholeLine(reason) || 'blocked', '', `Decision needed: ${wholeLine(decision)}`];
	const done = (Array.isArray(progress) ? progress : [])
		.map((l) => quietMentions(paragraph(l, 200)))
		.filter(Boolean)
		.slice(0, MAX_PROGRESS);
	if (done.length) lines.push('', 'Done so far:', ...done.map((l) => `- ${l}`));
	lines.push(
		'',
		'This PR is a work-in-progress draft of a blocked task and is not ready: auto-merge and `qa.mjs verify` refuse it while its title starts with [WIP]. Once the decision is answered, the factory builds on this branch and retitles it.',
	);
	return `${lines.join('\n')}\n`;
}

function usage(message) {
	console.error(
		message ??
			'usage: partial-pr.mjs title --key K --summary S | body --worktree W --key K --reason R (--decision D | --decision-file F) [--base B]',
	);
	process.exit(3);
}

if (isMain(import.meta.url)) {
	const [cmd, ...argv] = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	try {
		if (cmd === 'title') {
			if (!val('key') || val('summary') === undefined) usage();
			process.stdout.write(`${partialTitle({ key: val('key'), summary: val('summary') })}\n`);
		} else if (cmd === 'body') {
			const worktree = val('worktree');
			if (!worktree || !val('key') || (val('decision') === undefined) === (val('decision-file') === undefined)) usage();
			const decision = val('decision-file') !== undefined ? fs.readFileSync(val('decision-file'), 'utf8') : val('decision');
			let base = val('base');
			if (!base) {
				try {
					base = JSON.parse(fs.readFileSync(path.join(worktree, '.dev-factory', 'run.json'), 'utf8')).base;
				} catch {
					base = undefined;
				}
			}
			const progress = progressLines({ worktree: path.resolve(worktree), base: base ? `origin/${base}` : undefined });
			process.stdout.write(partialBody({ reason: val('reason'), decision, progress }));
		} else usage();
	} catch (e) {
		usage(`partial-pr: ${e.message}`);
	}
}
