// The title and body of a work-in-progress draft PR for a blocked task (blocked.publishPartial, off by default), so the work a run
// did before it stopped can be read while a person answers. Pure, apart from the CLI, which reads the decision file and the
// worktree's progress. The `[WIP]` title and the `blocked.partialLabel` label make auto-merge and `qa.mjs verify --title` refuse it
// until a ship retitles it.
//
//   partial-pr.mjs title --key K (--summary S | --summary-file F)
//        [WIP] <summary> [<K>]   (the [KEY] suffix keeps prStateFor finding the PR by its key)
//   partial-pr.mjs body --worktree W --key K (--reason R | --reason-file F) (--decision D | --decision-file F) [--base B]
//        the headline (the reason), Decision needed: <the decision, one line, never cut>, Done so far: (progress-lib lines since
//        origin/<base>, the base read from run.json when not given), and a line saying the PR is not ready.
//   partial-pr.mjs open --base B --head BRANCH --title-file T --body-file F [--label L]
//        gh pr create --draft, one call, run here (no shell); prints {"url","labelled"}. A missing label opens it without one.
//   Exit 1 on a failure (with the message), 3 on bad usage.
import { execFileSync } from 'node:child_process';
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
			'usage: partial-pr.mjs title --key K (--summary S | --summary-file F) | body --worktree W --key K (--reason R | --reason-file F) (--decision D | --decision-file F) [--base B] | open --base B --head BRANCH --title-file T --body-file F [--label L]',
	);
	process.exit(3);
}

// Opens the draft with one gh call, the title and body read from files so the task's words never pass through a shell. A label that
// does not exist in the repository makes gh refuse the whole call: then it opens without the label (the [WIP] title alone makes
// auto-merge and verify refuse it) and says so. Any other failure throws. -> { url, labelled }
const runGh = (argv) => execFileSync('gh', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export function openPartial({ base, head, titleFile, bodyFile, label = null }, { gh = runGh } = {}) {
	const title = fs.readFileSync(titleFile, 'utf8').trim();
	if (!/^\[WIP\] /.test(title)) throw new Error(`the title must start with [WIP] (got ${JSON.stringify(title.slice(0, 80))})`);
	const argv = ['pr', 'create', '--draft', '--base', base, '--head', head, '--title', title, '--body-file', bodyFile];
	const url = (out) =>
		String(out ?? '')
			.trim()
			.split('\n')
			.pop();
	const why = (e) => `${e?.stderr ?? ''} ${e?.message ?? ''}`.trim();
	if (!label) return { url: url(gh(argv)), labelled: false };
	try {
		return { url: url(gh([...argv, '--label', label])), labelled: true };
	} catch (e) {
		if (!/label/i.test(why(e))) throw new Error(`gh pr create failed: ${why(e)}`);
	}
	try {
		return { url: url(gh(argv)), labelled: false };
	} catch (e) {
		throw new Error(`gh pr create failed: ${why(e)}`);
	}
}

if (isMain(import.meta.url)) {
	const [cmd, ...argv] = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	const fromFile = (n) => (val(`${n}-file`) !== undefined ? fs.readFileSync(val(`${n}-file`), 'utf8') : val(n));
	const one = (n) => (val(n) === undefined) !== (val(`${n}-file`) === undefined);
	if (cmd === 'title' && !(val('key') && one('summary'))) usage();
	if (cmd === 'body' && !(val('worktree') && val('key') && one('decision'))) usage();
	if (cmd === 'open' && !(val('base') && val('head') && val('title-file') && val('body-file'))) usage();
	if (!['title', 'body', 'open'].includes(cmd)) usage();
	try {
		if (cmd === 'title') process.stdout.write(`${partialTitle({ key: val('key'), summary: fromFile('summary') })}\n`);
		else if (cmd === 'body') {
			const worktree = val('worktree');
			let base = val('base');
			if (!base) {
				try {
					base = JSON.parse(fs.readFileSync(path.join(worktree, '.dev-factory', 'run.json'), 'utf8')).base;
				} catch {
					base = undefined;
				}
			}
			const progress = progressLines({ worktree: path.resolve(worktree), base: base ? `origin/${base}` : undefined });
			process.stdout.write(partialBody({ reason: fromFile('reason'), decision: fromFile('decision'), progress }));
		} else {
			const r = openPartial({
				base: val('base'),
				head: val('head'),
				titleFile: val('title-file'),
				bodyFile: val('body-file'),
				label: val('label') ?? null,
			});
			console.log(JSON.stringify(r));
		}
	} catch (e) {
		console.error(`partial-pr: ${e.message}`);
		process.exit(1);
	}
}
