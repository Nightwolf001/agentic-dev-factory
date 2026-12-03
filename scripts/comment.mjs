// Writes the factory's comments for people, and reads replies back. See scripts/comment-lib.mjs for the shape.
//
//   comment.mjs compose --kind phase|question|factory|decision|summary|coverage|evidence|report --text TEXT [--detail TEXT]
//                       [--ask TEXT | --ask-file F] [--progress-file F]     a block's decision (a file keeps it away from any shell),
//                                                                            and the lines under Done so far
//                       [--assignee TAG] [--reporter TAG] [--format text]   prints the comment
//   comment.mjs compose --format html --kind K --text TEXT [--detail TEXT] [--ask TEXT | --ask-file F] [--progress-file F] [--assignee-id ID --assignee-name N] [--reporter-id ID --reporter-name N]
//                                                                    prints HTML with real mention elements, for an MCP server whose comment tool takes HTML
//   comment.mjs compose-adf --kind K --text TEXT [--detail TEXT] [--ask TEXT | --ask-file F] [--progress-file F] [--assignee-id ID --assignee-name N] [--reporter-id ID --reporter-name N]
//                                                                    prints an Atlassian Document with real mention nodes
//   comment.mjs compose --kind decision (--option O [--why W] [--followup F] | --decision-file F) [any compose option above]
//                                                                    a decision an agent made, as Chose/Why/Follow-up lines; the file
//                                                                    is JSON {option, why, followup}, so an agent's words stay out of
//                                                                    any command line (also for compose --format html and compose-adf)
//   comment.mjs compose --kind tldr --tldr-file F [--link URL] [--detail TEXT] [any compose option above]
//                                                                    the run's TL;DR (scripts/report-lib.mjs wrote F as tldr.json:
//                                                                    {verdict, bullets, numbers, link}); --link sets the report's URL,
//                                                                    shown only when it is https (also for --format html and compose-adf)
//   comment.mjs decisions --file COMMENTS.json [--count]             the decisions on the task, oldest first: [{option, why, followup, id}];
//                                                                    --count prints how many decision markers there are (the cap's count)
//   comment.mjs replies --file COMMENTS.json                         {question, replies, cancelled} from [{id, author, created, body}]
//   comment.mjs fix --file COMMENTS.json [--pr-open true]            the fix request on the ticket, or null
//   comment.mjs status --file COMMENTS.json --key K --run R --phase TEXT [--summary-file F] [--coverage-file F] [--evidence-file F]
//                      [--format text|html] [--repo-url URL] [--task-url URL] [--limit N] [--self ACCOUNT]
//                                                                    the run's status comment (scripts/status-lib.mjs) for a tracker
//                                                                    written through an MCP server: {action: create|edit, id, body},
//                                                                    the body linked (PRs and heads to --repo-url, keys to --task-url
//                                                                    with {key}) and in the chosen format, and within --limit (the
//                                                                    tracker's own limit, default 30000) as posted. Comments need
//                                                                    editId to be edited; with --self only that account's are. A
//                                                                    section file the scrub rule refuses is an error
//   comment.mjs tldr-posted --file COMMENTS.json --head SHA [--self ACCOUNT]
//                                                                    true when the task already carries the TL;DR of the QA run at that
//                                                                    head (marker `tldr: ... head=<sha7>`), only that account's with --self
//   comment.mjs phases --file COMMENTS.json                          every phase on the task, oldest first: [{text, runId, commentId}]
import fs from 'node:fs';
import { get, load } from './config.mjs';
import {
	compose,
	composeAdf,
	composeHtml,
	decisionCount,
	findFixRequest,
	findReplies,
	linkify,
	parseDecisions,
	renderHtml,
	tldrPosted,
} from './comment-lib.mjs';
import { isMain } from './is-main.mjs';
import { SECTIONS, phaseHistory, scrubSections, updateStatus } from './status-lib.mjs';

// --kind tldr: the JSON file report.mjs wrote, with --link (the report's URL, known once it is published) over its link
const readTldr = (kind, file, link) => {
	if (kind !== 'tldr') {
		if (typeof file === 'string') throw new Error('--tldr-file is for --kind tldr');
		return null;
	}
	if (typeof file !== 'string') throw new Error('--kind tldr needs --tldr-file (the tldr.json report.mjs build wrote)');
	const t = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (!t || typeof t !== 'object' || Array.isArray(t)) throw new Error('--tldr-file needs a JSON object {verdict, bullets, numbers, link}');
	return typeof link === 'string' ? { ...t, link } : t;
};

// compose reads its options by name: a token that starts with -- at a name position is an option name, and the token after a known
// name is its value, taken as it is whatever it looks like, so a reason that quotes a flag ("--format=html") is plain text. An unknown
// --name is skipped with its value, a --name=value token is not an option of ours, and any other token is skipped alone.
const ID_OPTIONS = ['assignee-id', 'assignee-name', 'reporter-id', 'reporter-name'];
const DECISION_OPTIONS = ['option', 'why', 'followup', 'decision-file'];
const COMPOSE_OPTIONS = [
	'kind',
	'text',
	'detail',
	'ask',
	'ask-file',
	'progress-file',
	'assignee',
	'reporter',
	'format',
	...ID_OPTIONS,
	...DECISION_OPTIONS,
	'tldr-file',
	'link',
];

// --progress-file: one line each, blank lines skipped (what progress-lib.mjs prints)
const readProgress = (file) =>
	file
		? fs
				.readFileSync(file, 'utf8')
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean)
		: [];
// --ask-file: the decision as it is, so backticks and $(...) in an agent's words never pass through a shell
const readAsk = (ask, file) => {
	if (typeof ask === 'string' && typeof file === 'string') throw new Error('give --ask or --ask-file, not both');
	return typeof file === 'string' ? fs.readFileSync(file, 'utf8') : ask;
};
// --option/--why/--followup or --decision-file (JSON {option, why, followup}): null when none is given
const readDecision = (get) => {
	const file = get('decision-file');
	const given = ['option', 'why', 'followup'].filter((n) => typeof get(n) === 'string');
	if (typeof file === 'string') {
		if (given.length) throw new Error('give --decision-file or --option/--why/--followup, not both');
		const d = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('--decision-file needs a JSON object {option, why, followup}');
		return { option: d.option, why: d.why, followup: d.followup };
	}
	return given.length ? { option: get('option'), why: get('why'), followup: get('followup') } : null;
};
function parseCompose(args) {
	const opts = {};
	const names = new Set();
	let formatCount = 0;
	let formatEquals = false;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (!t.startsWith('--')) continue;
		const name = t.slice(2);
		if (name.includes('=')) {
			if (name.startsWith('format=')) formatEquals = true;
			continue;
		}
		if (COMPOSE_OPTIONS.includes(name)) {
			names.add(name);
			if (name === 'format') formatCount++;
			if (!(name in opts)) opts[name] = args[i + 1];
		}
		i++; // the value (an unknown option's too)
	}
	return { opts, names, formatCount, formatEquals };
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	try {
		const cmd = argv[0];
		if (cmd === 'compose') {
			const o = parseCompose(argv.slice(1));
			// a mistyped or mismatched option is refused, never guessed at: a comment that quietly lost its mentions tells nobody
			if (o.formatEquals) throw new Error('--format takes its value after a space: --format html');
			if (o.formatCount > 1) throw new Error('--format was given more than once');
			if (o.formatCount === 1 && (o.opts.format === undefined || COMPOSE_OPTIONS.some((n) => o.opts.format === `--${n}`)))
				throw new Error('--format needs a value (text or html)');
			const format = o.opts.format ?? 'text';
			if (format !== 'text' && format !== 'html') throw new Error('--format must be text or html');
			if (format === 'text' && ID_OPTIONS.some((n) => o.names.has(n)))
				throw new Error('--assignee-id and the other id/name options need --format html');
			if (format === 'html' && ['assignee', 'reporter'].some((n) => o.names.has(n)))
				throw new Error('--assignee and --reporter are for --format text; use --assignee-id/--assignee-name with --format html');
			const { kind, text } = o.opts;
			const ask = readAsk(o.opts.ask, o.opts['ask-file']);
			const detail = o.opts.detail ?? '';
			const progress = readProgress(o.opts['progress-file']);
			const decision = readDecision((n) => o.opts[n]);
			const tldr = readTldr(kind, o.opts['tldr-file'], o.opts.link);
			if (format === 'html') {
				const people = ['assignee', 'reporter'].map((w) => ({ id: o.opts[`${w}-id`], name: o.opts[`${w}-name`] }));
				console.log(composeHtml({ kind, text, ask, progress, detail, decision, tldr, people }));
			} else {
				console.log(compose({ kind, text, ask, progress, detail, decision, tldr, assignee: o.opts.assignee, reporter: o.opts.reporter }));
			}
		} else if (cmd === 'compose-adf') {
			const people = ['assignee', 'reporter'].map((w) => ({ id: val(`${w}-id`), name: val(`${w}-name`) }));
			console.log(
				JSON.stringify(
					composeAdf({
						kind: val('kind'),
						text: val('text'),
						ask: readAsk(val('ask'), val('ask-file')),
						progress: readProgress(val('progress-file')),
						detail: val('detail') ?? '',
						decision: readDecision(val),
						tldr: readTldr(val('kind'), val('tldr-file'), val('link')),
						people,
					}),
				),
			);
		} else if (cmd === 'replies') {
			let ignoreAuthors = [];
			try {
				ignoreAuthors = get('tasks.ignoreCommentAuthors', { config: load() }) ?? [];
			} catch {
				/* no readable settings: nobody is ignored */
			}
			console.log(JSON.stringify(findReplies(JSON.parse(fs.readFileSync(val('file'), 'utf8')), { ignoreAuthors }), null, 2));
		} else if (cmd === 'fix') {
			let fixComment = 'dev-factory fix';
			try {
				fixComment = get('tasks.fixComment', { config: load() }) ?? fixComment;
			} catch {
				/* the default phrase */
			}
			console.log(
				JSON.stringify(
					findFixRequest(JSON.parse(fs.readFileSync(val('file'), 'utf8')), { fixComment, prOpen: val('pr-open') === 'true' }),
					null,
					2,
				),
			);
		} else if (cmd === 'status') {
			const [file, key, runId, phase] = ['file', 'key', 'run', 'phase'].map(val);
			if (![file, key, runId, phase].every((v) => typeof v === 'string' && v && !v.startsWith('--')))
				throw new Error('status needs --file, --key, --run and --phase');
			const format = val('format') ?? 'text';
			if (format !== 'text' && format !== 'html') throw new Error('--format must be text or html');
			const limit = val('limit') === undefined ? 30000 : Number(val('limit'));
			if (!Number.isInteger(limit) || limit < 1000) throw new Error('--limit must be a whole number of characters, at least 1000');
			const sections = {};
			for (const s of SECTIONS) if (typeof val(`${s}-file`) === 'string') sections[s] = fs.readFileSync(val(`${s}-file`), 'utf8');
			let patterns = [];
			try {
				patterns = get('telemetry.scrubPatterns', { config: load() }) ?? [];
			} catch {
				/* no readable settings: the built-in rules */
			}
			scrubSections(sections, patterns);
			// the bound is measured on the text as posted: linking and HTML can make it several times longer
			const link = (b) => linkify(b, { repoUrl: val('repo-url'), taskUrl: val('task-url'), key });
			const finish = format === 'html' ? (b) => renderHtml(link(b)) : link;
			const self = typeof val('self') === 'string' && !val('self').startsWith('--') ? val('self') : null;
			const next = updateStatus(JSON.parse(fs.readFileSync(file, 'utf8')), { key, runId, phase, sections, finish, maxBody: limit, self });
			console.log(JSON.stringify({ action: next.action, id: next.id, body: next.body }));
		} else if (cmd === 'decisions') {
			const comments = JSON.parse(fs.readFileSync(val('file'), 'utf8'));
			console.log(argv.includes('--count') ? String(decisionCount(comments)) : JSON.stringify(parseDecisions(comments), null, 2));
		} else if (cmd === 'tldr-posted') {
			const self = typeof val('self') === 'string' && !val('self').startsWith('--') ? val('self') : null;
			console.log(String(tldrPosted(JSON.parse(fs.readFileSync(val('file'), 'utf8')), { head: val('head'), self })));
		} else if (cmd === 'phases') {
			console.log(JSON.stringify(phaseHistory(JSON.parse(fs.readFileSync(val('file'), 'utf8'))), null, 2));
		} else
			throw new Error(
				'usage: comment.mjs compose [--format text|html]|compose-adf|replies|fix|status|phases|decisions|tldr-posted (see the header of this file)',
			);
	} catch (e) {
		console.error(`comment: ${e.message}`);
		process.exit(1);
	}
}
