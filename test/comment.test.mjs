import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
	MAX_COMMENT,
	MAX_PARAGRAPH,
	compose,
	composeAdf,
	composeHtml,
	decisionCount,
	defang,
	findFixRequest,
	findReplies,
	isFixLine,
	tldrPosted,
	linkify,
	markerLine,
	markerOf,
	paragraph,
	parseDecisions,
	renderHtml,
	tagLine,
} from '../scripts/comment-lib.mjs';
import { parseStatus, phaseHistory, statusBody } from '../scripts/status-lib.mjs';

test('a comment is a tag line, one short paragraph and a marker line that is always last', () => {
	const c = compose({
		kind: 'question',
		text: 'Which of the two export formats should the report use?\n\nIt matters for the header row.',
		assignee: '@jane',
		reporter: '@omar',
		detail: 'format',
	});
	assert.equal(
		c,
		'@jane @omar\n\nWhich of the two export formats should the report use? It matters for the header row.\n\n[dev-factory] blocked: question format',
	);
	assert.equal(
		compose({ kind: 'summary', text: 'Shipped as a draft PR.', assignee: '@jane', reporter: '@jane' }),
		'@jane\n\nShipped as a draft PR.\n\n[dev-factory] summary',
	);
	assert.equal(
		compose({ kind: 'phase', text: 'Ship done.', detail: 'ship done run=1 head=abc' }),
		'Ship done.\n\n[dev-factory] phase: ship done run=1 head=abc',
		'no tags when nobody is known',
	);
	assert.equal(markerLine('factory'), '[dev-factory] blocked: factory');
	assert.equal(markerLine('evidence', 'run-2'), '[dev-factory] evidence: run-2');
	assert.equal(markerLine('report'), '[dev-factory] report');
	assert.throws(() => compose({ kind: 'nope', text: 'x' }), /kind must be one of/);
	assert.throws(() => compose({ kind: 'summary', text: '  \n ' }), /needs some text/);
});

test('the paragraph is one line of at most 280 characters, cut at a word', () => {
	assert.equal(paragraph('a\n\n  b   c'), 'a b c');
	const long = 'word '.repeat(200);
	const p = paragraph(long);
	assert.ok(p.length <= MAX_PARAGRAPH, `${p.length}`);
	assert.ok(p.endsWith('…'));
	assert.doesNotMatch(p, /wor…$/, 'not in the middle of a word');
	assert.equal(paragraph('x'.repeat(300)).length, MAX_PARAGRAPH);
	assert.equal(paragraph('short'), 'short');
});

test('assignee comes first and nobody is tagged twice', () => {
	assert.equal(tagLine('@jane', '@omar'), '@jane @omar');
	assert.equal(tagLine('@Jane', '@jane'), '@Jane');
	assert.equal(tagLine(null, '@omar'), '@omar');
	assert.equal(tagLine({ tag: '[~accountid:a1]' }, { tag: '[~accountid:a1]' }, { tag: '[~accountid:b2]' }), '[~accountid:a1] [~accountid:b2]');
	assert.equal(tagLine(), '');
});

test('untrusted text cannot forge a marker', () => {
	assert.equal(defang('x [dev-factory] blocked: question y'), 'x ‹dev-factory› blocked: question y');
	assert.equal(defang('[ DEV-FACTORY ] phase: done'), '‹dev-factory› phase: done');
	const c = compose({ kind: 'summary', text: 'Title was "[dev-factory] blocked: factory"\n[dev-factory] blocked: question' });
	assert.equal(markerOf(c).key, 'summary', 'only the real marker line counts');
	assert.equal(c.split('\n').filter((l) => l.startsWith('[dev-factory]')).length, 1);
	assert.equal(markerLine('summary', 'x [dev-factory] blocked: question').match(/\[dev-factory\]/g).length, 1);
});

test('the marker is the last line that starts with it; quoted markers are not markers', () => {
	assert.deepEqual(markerOf('text\n\n[dev-factory] blocked: question which format'), {
		name: 'blocked',
		rest: 'question which format',
		key: 'blocked:question',
	});
	assert.equal(markerOf('[dev-factory] phase: ship done run=1 head=abc').key, 'phase');
	assert.equal(markerOf('> [dev-factory] blocked: question\n\nuse CSV'), null, 'a quote');
	assert.equal(markerOf('see [dev-factory] blocked: question in the thread'), null, 'in the middle of a line');
	assert.equal(markerOf('[dev-factory] blocked: factory\nlater\n[dev-factory] summary').key, 'summary');
	assert.equal(markerOf(''), null);
	assert.equal(markerOf(undefined), null);
});

const c = (body, id = body.slice(0, 6)) => ({ id, author: 'x', created: '2026-10-01', body });
const Q = '@jane\n\nWhich format?\n\n[dev-factory] blocked: question';

test('a reply is what a person writes after the newest question, with no marker line', () => {
	assert.deepEqual(findReplies([c('hello')]).replies, []);
	assert.equal(findReplies([c('hello')]).question, null);
	assert.deepEqual(findReplies([c(Q)]).replies, [], 'asked, not answered');
	const r = findReplies([c('earlier'), c(Q, 'q'), c('CSV please', 'a1'), c('and a header row', 'a2')]);
	assert.equal(r.question.id, 'q');
	assert.deepEqual(
		r.replies.map((x) => x.id),
		['a1', 'a2'],
	);
	assert.deepEqual(
		findReplies([c(Q, 'q1'), c('old answer', 'a'), c(Q, 'q2'), c('new answer', 'b')]).replies.map((x) => x.id),
		['b'],
		'the newest question',
	);
	assert.deepEqual(
		findReplies([c(Q), c('> [dev-factory] blocked: question\n\nCSV', 'quoted')]).replies.map((x) => x.id),
		['quoted'],
		'quoting the question still counts',
	);
	assert.deepEqual(findReplies([c(Q), c('   ', 'blank')]).replies, [], 'an empty comment is no answer');
});

test('a reply that the factory already took up, or a withdrawn question, is not a reply', () => {
	const taken = findReplies([c(Q), c('CSV', 'a'), c('[dev-factory] phase: resume started run=2 head=abc')]);
	assert.deepEqual(taken.replies, [], 'a marker after the reply means it was handled');
	assert.deepEqual(
		findReplies([c(Q), c('CSV', 'a'), c('[dev-factory] phase: resume started'), c('one more thing', 'b')]).replies.map((x) => x.id),
		['b'],
	);
	const cancelled = findReplies([c(Q), c('CSV', 'a'), c('[dev-factory] blocked: factory')]);
	assert.equal(cancelled.cancelled, true);
	assert.deepEqual(cancelled.replies, []);
	assert.equal(
		findReplies([c(Q), c('[dev-factory] blocked: factory'), c('later words', 'z')]).replies.length,
		0,
		'a withdrawn question stays withdrawn',
	);
});

test('a fix request is the fix phrase as a whole word, from a person, while the PR is open, until the factory answers', () => {
	assert.equal(isFixLine('dev-factory fix rename the helper'), true);
	assert.equal(isFixLine('/dev-factory fix'), true);
	assert.equal(isFixLine('looks good\n  dev-factory fix: the name'), true, 'on its own line');
	assert.equal(isFixLine('I think the dev-factory fixed it'), false);
	assert.equal(isFixLine('dev-factory fixed'), false);
	assert.equal(isFixLine('dev-factory fix-up later'), false);
	assert.equal(isFixLine('please dev-factory fix this'), false, 'at the start of a line');
	assert.equal(isFixLine('fix pls', 'fix pls'), true, 'the phrase is a setting');
	const fix = c('dev-factory fix use the shorter name', 'f1');
	assert.equal(findFixRequest([c('hi'), fix], { prOpen: true }).id, 'f1');
	assert.equal(findFixRequest([fix], { prOpen: false }), null, 'a closed or missing PR');
	assert.equal(findFixRequest([fix, c('[dev-factory] phase: fix round=1 started')], { prOpen: true }), null, 'a factory comment followed');
	assert.equal(findFixRequest([fix, c('thanks!')], { prOpen: true }).id, 'f1', 'another person’s comment does not cancel it');
	assert.equal(findFixRequest([c('[dev-factory] summary: shipped'), fix], { prOpen: true }).id, 'f1', 'a request after the factory’s last word');
	assert.equal(findFixRequest([c('nothing to do')], { prOpen: true }), null);
	assert.equal(findFixRequest([], { prOpen: true }), null);
});

test('an Atlassian Document carries real mention nodes, in the same three parts', () => {
	const adf = composeAdf({
		kind: 'question',
		text: 'Which format?',
		people: [{ id: 'a1', name: 'Jane' }, { id: 'a1', name: 'Jane' }, { id: 'b2', name: 'Omar' }, { name: 'no id' }],
	});
	assert.equal(adf.type, 'doc');
	assert.equal(adf.version, 1);
	assert.deepEqual(adf.content[0].content, [
		{ type: 'mention', attrs: { id: 'a1', text: '@Jane' } },
		{ type: 'text', text: ' ' },
		{ type: 'mention', attrs: { id: 'b2', text: '@Omar' } },
	]);
	assert.equal(adf.content[1].content[0].text, 'Which format?');
	assert.equal(adf.content[2].content[0].text, '[dev-factory] blocked: question');
	assert.equal(composeAdf({ kind: 'summary', text: 'Done.' }).content.length, 2, 'no one to tag: no tag paragraph');
});

test('an HTML comment carries real mention elements, then the paragraph, then the marker line as plain text', () => {
	assert.equal(
		composeHtml({
			kind: 'question',
			text: 'Which format?',
			people: [
				{ id: 'a1', name: 'Jane' },
				{ id: 'b2', name: 'Omar' },
			],
		}),
		'<p><span data-type="mention" data-user-id="a1">@Jane</span> <span data-type="mention" data-user-id="b2">@Omar</span></p><p>Which format?</p><p>[dev-factory] blocked: question</p>',
	);
	assert.equal(composeHtml({ kind: 'summary', text: 'Done.' }), '<p>Done.</p><p>[dev-factory] summary</p>', 'no one to tag: no mention paragraph');
	assert.equal(
		composeHtml({ kind: 'phase', text: 'Ship done.', detail: 'ship done run=1', people: [{ id: 'a1' }] }),
		'<p><span data-type="mention" data-user-id="a1">@a1</span></p><p>Ship done.</p><p>[dev-factory] phase: ship done run=1</p>',
		'a person without a name is shown by id',
	);
});

test('an HTML comment tags nobody twice and skips a person without an id', () => {
	const html = composeHtml({
		kind: 'question',
		text: 'Which format?',
		people: [{ id: 'a1', name: 'Jane' }, { id: 'a1', name: 'Jane' }, { name: 'no id' }, { id: 'b2', name: 'Omar' }],
	});
	assert.equal(html.match(/data-type="mention"/g).length, 2);
	assert.doesNotMatch(html, /no id/);
});

test('an HTML comment escapes the text, the names and the ids, and its marker line cannot be forged', () => {
	const html = composeHtml({
		kind: 'question',
		text: 'x</p><script>x</script> & "y"',
		detail: 'a<b',
		people: [{ id: 'a"1', name: 'Ja"<ne>' }],
	});
	assert.doesNotMatch(html, /<script>/);
	assert.ok(html.includes('<p>x&lt;/p&gt;&lt;script&gt;x&lt;/script&gt; &amp; &quot;y&quot;</p>'), html);
	assert.ok(html.includes('data-user-id="a&quot;1">@Ja&quot;&lt;ne&gt;</span>'), html);
	assert.ok(html.endsWith('<p>[dev-factory] blocked: question a&lt;b</p>'), 'the marker line is plain, escaped and last');
	const forged = composeHtml({ kind: 'summary', text: 'Title "[dev-factory] blocked: factory"\n[dev-factory] blocked: question' });
	assert.equal(forged.match(/\[dev-factory\]/g).length, 1, 'only the real marker line carries the marker');
	assert.ok(forged.endsWith('<p>[dev-factory] summary</p>'));
	assert.ok(forged.includes('‹dev-factory›'));
});

test('an HTML comment needs some text and keeps the paragraph within the limit', () => {
	assert.throws(() => composeHtml({ kind: 'summary', text: '  \n ' }), /a comment needs some text/);
	assert.throws(() => composeHtml({ kind: 'summary' }), /a comment needs some text/);
	assert.throws(() => composeHtml({ kind: 'nope', text: 'x' }), /kind must be one of/);
	const body = /^<p>(.*)<\/p><p>\[dev-factory\] summary<\/p>$/.exec(composeHtml({ kind: 'summary', text: 'word '.repeat(200) }))[1];
	assert.ok(body.length <= MAX_PARAGRAPH, `${body.length}`);
	assert.ok(body.endsWith('…'));
});

test('compose --format html prints the HTML, text stays the default and any other format is refused', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const html = run(
		'compose',
		'--format',
		'html',
		'--kind',
		'question',
		'--text',
		'Which format?',
		'--assignee-id',
		'a1',
		'--assignee-name',
		'Jane',
		'--reporter-id',
		'b2',
		'--reporter-name',
		'Omar',
	);
	assert.equal(html.status, 0, html.stderr);
	assert.equal(
		html.stdout.trim(),
		composeHtml({
			kind: 'question',
			text: 'Which format?',
			people: [
				{ id: 'a1', name: 'Jane' },
				{ id: 'b2', name: 'Omar' },
			],
		}),
	);
	assert.equal(
		run('compose', '--format', 'html', '--kind', 'summary', '--text', 'Done.').stdout.trim(),
		'<p>Done.</p><p>[dev-factory] summary</p>',
	);
	const args = ['--kind', 'summary', '--text', 'Shipped.', '--assignee', '@jane'];
	const expected = compose({ kind: 'summary', text: 'Shipped.', assignee: '@jane' });
	assert.equal(run('compose', ...args).stdout.trim(), expected, 'no --format: the text comment, as before');
	assert.equal(run('compose', '--format', 'text', ...args).stdout.trim(), expected);
	const bogus = run('compose', '--format', 'bogus', ...args);
	assert.equal(bogus.status, 1);
	assert.match(bogus.stderr, /comment: --format must be text or html/);
	assert.equal(bogus.stdout, '');
});

// A comment that silently lost its mentions would leave the person never told, so a misspelt or mismatched option is refused, never
// guessed at: each case below used to print a text comment (or HTML without the mentions) and exit 0.
test('compose refuses an option that would silently drop the mentions', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, 'compose', ...a], { encoding: 'utf8' });
	const base = ['--kind', 'summary', '--text', 'Shipped.'];
	const ids = ['--assignee-id', 'a1', '--assignee-name', 'Jane'];
	const refused = (r, message) => {
		assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
		assert.equal(r.stdout, '', 'nothing is printed');
		assert.ok(r.stderr.includes(message), r.stderr);
	};
	refused(run('--format=html', ...base, ...ids), 'comment: --format takes its value after a space: --format html');
	refused(run(...base, ...ids, '--format'), 'comment: --format needs a value (text or html)');
	refused(run('--format', '--kind', 'summary', '--text', 'Shipped.'), 'comment: --format needs a value (text or html)');
	refused(run('--format', '--text', 'hi', '--kind', 'summary'), 'comment: --format needs a value (text or html)');
	refused(run('--format', 'text', '--format', 'html', ...base, ...ids), 'comment: --format was given more than once');
	refused(run(...base, ...ids), 'comment: --assignee-id and the other id/name options need --format html');
	refused(run('--format', 'text', ...base, '--reporter-name', 'Omar'), 'comment: --assignee-id and the other id/name options need --format html');
	refused(
		run('--format', 'html', ...base, '--assignee', '@jane'),
		'comment: --assignee and --reporter are for --format text; use --assignee-id/--assignee-name with --format html',
	);
	refused(
		run('--format', 'html', ...base, '--reporter', '@omar'),
		'comment: --assignee and --reporter are for --format text; use --assignee-id/--assignee-name with --format html',
	);
	// the right forms still work
	assert.equal(run('--format', 'text', ...base, '--assignee', '@jane').stdout.trim(), '@jane\n\nShipped.\n\n[dev-factory] summary');
	assert.equal(
		run('--format', 'html', ...base, ...ids).stdout.trim(),
		'<p><span data-type="mention" data-user-id="a1">@Jane</span></p><p>Shipped.</p><p>[dev-factory] summary</p>',
	);
	assert.equal(run(...base).stdout.trim(), 'Shipped.\n\n[dev-factory] summary', 'no --format and no people: as before');
});

// The options are read by name: a value is whatever follows its option, so a block reason that quotes a flag is still posted.
test('compose takes a value verbatim, even when it looks like an option', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, 'compose', ...a], { encoding: 'utf8' });
	const ok = (r, expected) => {
		assert.equal(r.status, 0, r.stderr);
		assert.equal(r.stdout.trim(), expected);
	};
	ok(run('--kind', 'question', '--text', '--format=html'), compose({ kind: 'question', text: '--format=html' }));
	ok(run('--kind', 'question', '--text', 'x', '--detail', '--format=html'), compose({ kind: 'question', text: 'x', detail: '--format=html' }));
	ok(run('--format', 'html', '--kind', 'question', '--text', '--assignee'), composeHtml({ kind: 'question', text: '--assignee' }));
	ok(run('--kind', 'question', '--text', '--assignee-id'), compose({ kind: 'question', text: '--assignee-id' }));
	ok(run('--kind', 'question', '--text', '--format'), compose({ kind: 'question', text: '--format' }));
	ok(run('--kind', 'question', '--text', '--kind'), compose({ kind: 'question', text: '--kind' }));
	assert.match(run('--kind', 'question', '--text', '--kind').stdout, /\[dev-factory\] blocked: question$/m);
	ok(run('--kind', 'question', '--text', 'x', '--detail', '--format html'), compose({ kind: 'question', text: 'x', detail: '--format html' }));
	ok(run('--kind', 'summary', '--text', 'x', '--unknown', '--format=html'), compose({ kind: 'summary', text: 'x' }));
	ok(run('--kind', 'summary', '--text', 'x', '--foo=bar', '--detail', 'd'), compose({ kind: 'summary', text: 'x', detail: 'd' }));
});

test('the CLI composes, reads replies and finds a fix request', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	assert.equal(
		run('compose', '--kind', 'summary', '--text', 'Shipped.', '--assignee', '@jane').stdout.trim(),
		'@jane\n\nShipped.\n\n[dev-factory] summary',
	);
	assert.equal(
		JSON.parse(run('compose-adf', '--kind', 'summary', '--text', 'Shipped.', '--assignee-id', 'a1', '--assignee-name', 'Jane').stdout).content[0]
			.content[0].attrs.id,
		'a1',
	);
	const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-cm-')), 'c.json');
	fs.writeFileSync(f, JSON.stringify([c(Q, 'q'), c('CSV', 'a')]));
	assert.deepEqual(
		JSON.parse(run('replies', '--file', f).stdout).replies.map((x) => x.id),
		['a'],
	);
	fs.writeFileSync(f, JSON.stringify([c('dev-factory fix x', 'f')]));
	assert.equal(JSON.parse(run('fix', '--file', f, '--pr-open', 'true').stdout).id, 'f');
	assert.equal(JSON.parse(run('fix', '--file', f).stdout), null);
	assert.equal(run('compose', '--kind', 'bogus', '--text', 'x').status, 1);
	assert.equal(run('bogus').status, 1);
});

test('comments from an ignored author never count as an answer', () => {
	const q = { id: '1', author: 'factory', body: 'Which format?\n\n[dev-factory] blocked: question' };
	const bot = { id: '2', author: 'Automation-Bot', body: 'build triggered' };
	const person = { id: '3', author: 'acc-9', body: 'use CSV' };
	assert.deepEqual(
		findReplies([q, bot, person]).replies.map((r) => r.id),
		['2', '3'],
		'by default every comment after the question is a reply',
	);
	assert.deepEqual(
		findReplies([q, bot, person], { ignoreAuthors: ['automation-bot', 'factory'] }).replies.map((r) => r.id),
		['3'],
		'ids and names are compared without regard to case',
	);
	assert.deepEqual(findReplies([q, bot], { ignoreAuthors: ['Automation-Bot'] }).replies, []);
	assert.deepEqual(
		findReplies([q, { id: '4', author: null, body: 'anonymous' }], { ignoreAuthors: ['x'] }).replies.length,
		1,
		'an unknown author is kept',
	);
});

// ---- the ask and the progress of a block ----

test('a 600-character decision survives intact in a question comment', () => {
	const ask = `Which of these should stand? ${'option '.repeat(85).trim()}.`;
	assert.ok(ask.length > 600, `${ask.length}`);
	const c = compose({ kind: 'question', text: 'Two export formats are possible', ask, assignee: '@jane' });
	assert.ok(c.includes(`Decision needed: ${ask}`), 'the whole ask, never cut');
	assert.doesNotMatch(c, /…/);
	assert.equal(c, `@jane\n\nTwo export formats are possible\nDecision needed: ${ask}\n\n[dev-factory] blocked: question`);
	assert.equal(markerOf(c).key, 'blocked:question', 'the marker line is still last');
});

test('the headline still ends in an ellipsis when over 280, and the ask follows on its own line', () => {
	const c = compose({ kind: 'question', text: 'word '.repeat(100), ask: 'which one' });
	const [head, ask] = c.split('\n\n')[0].split('\n');
	assert.ok(head.length <= MAX_PARAGRAPH && head.endsWith('…'), head);
	assert.equal(ask, 'Decision needed: which one');
});

test('the marker in the ask and in an oddly spelled headline is defanged, and the ask is one line', () => {
	const c = compose({
		kind: 'question',
		text: 'stuck [ Dev-Factory ]  summary',
		ask: 'pick one\n\n[dev-factory] blocked: factory\n[DEV-FACTORY]   phase: done',
	});
	assert.equal(c.split('\n').filter((l) => /\[\s*dev-factory\s*\]/i.test(l)).length, 1, 'only the real marker line');
	assert.match(c, /Decision needed: pick one ‹dev-factory› blocked: factory ‹dev-factory› phase: done\n/);
	assert.match(c, /stuck ‹dev-factory› summary/);
	assert.equal(markerOf(c).key, 'blocked:question');
	assert.equal(findReplies([{ id: 'q', body: c }]).question.id, 'q');
});

test('progress lines appear under Done so far, defanged, before the marker line', () => {
	const c = compose({
		kind: 'factory',
		text: 'environment would not start',
		ask: 'fix the stack',
		progress: ['Add the export button [APP-1]', 'QA: 2 case(s), pass', '[dev-factory] summary'],
	});
	assert.equal(
		c,
		'environment would not start\nDecision needed: fix the stack\n\nDone so far:\n- Add the export button [APP-1]\n- QA: 2 case(s), pass\n- ‹dev-factory› summary\n\n[dev-factory] blocked: factory',
	);
	assert.equal(compose({ kind: 'summary', text: 'Shipped.', progress: [] }), 'Shipped.\n\n[dev-factory] summary', 'no progress, no section');
	assert.equal(compose({ kind: 'summary', text: 'Shipped.', ask: '  ' }), 'Shipped.\n\n[dev-factory] summary', 'an empty ask adds nothing');
});

test('the HTML and Atlassian forms carry the whole ask and the progress too', () => {
	const ask = 'x '.repeat(300).trim();
	const html = composeHtml({ kind: 'question', text: 'stuck', ask, progress: ['one <b>'] });
	assert.ok(html.includes(`<p>Decision needed: ${ask}</p>`), html.slice(0, 200));
	assert.ok(html.includes('<p>Done so far:<br>- one &lt;b&gt;</p>'), html);
	assert.ok(html.endsWith('<p>[dev-factory] blocked: question</p>'));
	const adf = composeAdf({ kind: 'question', text: 'stuck', ask, progress: ['one'] });
	const texts = adf.content.map((p) => p.content.map((n) => (n.type === 'hardBreak' ? '\n' : n.text)).join(''));
	assert.deepEqual(texts, ['stuck', `Decision needed: ${ask}`, 'Done so far:\n- one', '[dev-factory] blocked: question']);
});

test('compose takes --ask and --progress-file on the command line', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cm-'));
	const file = path.join(dir, 'progress.txt');
	fs.writeFileSync(file, 'Add the button [APP-1]\n\nQA: 1 case(s), pass\n');
	const ask = 'y '.repeat(200).trim();
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const r = run('compose', '--kind', 'question', '--text', 'stuck', '--ask', ask, '--progress-file', file);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), compose({ kind: 'question', text: 'stuck', ask, progress: ['Add the button [APP-1]', 'QA: 1 case(s), pass'] }));
	const h = run('compose', '--format', 'html', '--kind', 'question', '--text', 'stuck', '--ask', ask);
	assert.ok(h.stdout.includes(`Decision needed: ${ask}`), h.stderr);
	const a = run('compose-adf', '--kind', 'question', '--text', 'stuck', '--ask', ask, '--progress-file', file);
	assert.equal(JSON.parse(a.stdout).content.length, 4, a.stderr);
});

test('the Atlassian Done so far list breaks its lines with hardBreak nodes, as textToAdf does', () => {
	const adf = composeAdf({ kind: 'factory', text: 'stuck', progress: ['one', 'two'] });
	const done = adf.content.find((p) => p.content[0]?.text === 'Done so far:');
	assert.ok(done, JSON.stringify(adf));
	assert.deepEqual(done.content, [
		{ type: 'text', text: 'Done so far:' },
		{ type: 'hardBreak' },
		{ type: 'text', text: '- one' },
		{ type: 'hardBreak' },
		{ type: 'text', text: '- two' },
	]);
});

// A commit subject or an agent's words can name a package or a team ("Bump @types/node"): on GitHub that pings whoever owns the
// name. Only the tag line is meant to notify anyone.
test('a bare @mention in the ask and the progress lines is neutralised, the tag line and the headline are left alone', () => {
	const c = compose({
		kind: 'question',
		text: 'stuck on @scope',
		ask: 'ask @octo-team/devs or mail a@b.com, not `@kept`',
		progress: ['Bump @types/node to 22', 'QA: 1 case(s), pass'],
		assignee: '@jane',
		reporter: '@omar',
	});
	assert.ok(c.startsWith('@jane @omar\n\nstuck on @scope\n'), c);
	assert.match(c, /Decision needed: ask `@octo-team\/devs` or mail a@b\.com, not `@kept`\n/);
	assert.match(c, /- Bump `@types\/node` to 22\n/);
	const html = composeHtml({
		kind: 'question',
		text: 'stuck',
		ask: 'ask @octo',
		progress: ['Bump @types/node'],
		people: [{ id: 'u1', name: 'Jane' }],
	});
	assert.ok(html.includes('<p>Decision needed: ask <code>@octo</code></p>'), html);
	assert.ok(html.includes('- Bump <code>@types/node</code>'), html);
	assert.ok(html.includes('data-user-id="u1">@Jane</span>'), 'the real mention is untouched');
	const adf = composeAdf({ kind: 'question', text: 'stuck', ask: 'ask @octo now', progress: ['Bump @types/node'] });
	const nodes = adf.content.flatMap((p) => p.content);
	assert.ok(
		nodes.some((n) => n.text === '@octo' && n.marks?.[0]?.type === 'code'),
		JSON.stringify(adf),
	);
	assert.ok(
		nodes.some((n) => n.text === '@types/node' && n.marks?.[0]?.type === 'code'),
		JSON.stringify(adf),
	);
	assert.ok(!nodes.some((n) => n.type === 'text' && !n.marks && /(^|[^\w`])@\w/.test(n.text)), 'no bare mention is left');
});

// GitHub refuses a comment over 65,536 characters and Jira one over 32,767, so a comment is never longer than MAX_COMMENT: the
// progress lines go first, then the ask is cut with a note that says how much is missing.
test('a comment stays within MAX_COMMENT: progress lines go first, then the ask is cut with a note', () => {
	assert.equal(MAX_COMMENT, 30000);
	const progress = Array.from({ length: 50 }, (_, i) => `commit ${i} ${'x'.repeat(150)}`);
	const fits = 'a'.repeat(25000);
	const c1 = compose({ kind: 'question', text: 'stuck', ask: fits, progress, assignee: '@jane' });
	assert.ok(c1.length <= MAX_COMMENT, `${c1.length}`);
	assert.ok(c1.includes(`Decision needed: ${fits}\n`), 'the ask is whole when dropping progress lines is enough');
	assert.match(c1, /Done so far:\n- commit 0 /, 'the first progress lines are kept');
	assert.doesNotMatch(c1, /commit 49 /, 'the last progress lines are dropped');
	assert.equal(markerOf(c1).key, 'blocked:question');

	const huge = 'b'.repeat(80000);
	const c2 = compose({ kind: 'question', text: 'stuck', ask: huge, progress, assignee: '@jane' });
	assert.ok(c2.length <= MAX_COMMENT, `${c2.length}`);
	assert.doesNotMatch(c2, /Done so far/);
	const m = /Decision needed: (b+) \(cut: (\d+) more characters\)\n/.exec(c2);
	assert.ok(m, c2.slice(0, 200));
	assert.equal(m[1].length + Number(m[2]), huge.length, 'the note counts exactly what was cut');
	assert.ok(c2.length > MAX_COMMENT - 200, 'the cut keeps as much of the ask as fits');
	assert.equal(markerOf(c2).key, 'blocked:question');

	const html = composeHtml({ kind: 'question', text: 'stuck', ask: '<'.repeat(20000), progress });
	assert.ok(html.length <= MAX_COMMENT, `${html.length}`);
	assert.match(html, /\(cut: \d+ more characters\)<\/p>/);
	const adf = composeAdf({ kind: 'question', text: 'stuck', ask: huge, progress });
	const adfText = adf.content.flatMap((p) => p.content.map((n) => n.text ?? '\n')).join('');
	assert.ok(adfText.length <= MAX_COMMENT, `${adfText.length}`);
	assert.match(adfText, /\(cut: \d+ more characters\)/);
});

// A decision quoting an agent's final message can hold backticks and $(...): pasted into a shell command they would run, or the
// guard would refuse the command. A file carries it as it is.
test('compose and compose-adf read the ask from --ask-file, verbatim', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cm-'));
	const file = path.join(dir, 'decision.txt');
	const ask = 'run `rm -rf x` or $(whoami) and "quote" \'it\'';
	fs.writeFileSync(file, `${ask}\n`);
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const r = run('compose', '--kind', 'question', '--text', 'stuck', '--ask-file', file);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), compose({ kind: 'question', text: 'stuck', ask }));
	const h = run('compose', '--format', 'html', '--kind', 'question', '--text', 'stuck', '--ask-file', file);
	assert.equal(h.stdout.trim(), composeHtml({ kind: 'question', text: 'stuck', ask }), h.stderr);
	const a = run('compose-adf', '--kind', 'question', '--text', 'stuck', '--ask-file', file);
	assert.deepEqual(JSON.parse(a.stdout), composeAdf({ kind: 'question', text: 'stuck', ask }), a.stderr);
	const both = run('compose', '--kind', 'question', '--text', 'stuck', '--ask', 'x', '--ask-file', file);
	assert.equal(both.status, 1);
	assert.match(both.stderr, /--ask or --ask-file, not both/);
	const bothAdf = run('compose-adf', '--kind', 'question', '--text', 'stuck', '--ask', 'x', '--ask-file', file);
	assert.equal(bothAdf.status, 1);
	assert.equal(run('compose', '--kind', 'question', '--text', 'stuck', '--ask-file', path.join(dir, 'nope.txt')).status, 1);
});

// ---- the status comment: links, HTML, and the status and phases commands ----

const REPO = 'https://github.com/o/r';
const TASK = 'https://example.atlassian.net/browse/{key}';

test('linkify links PRs, heads and keys', () => {
	const t = 'PR #12 is open; see #13, head=abc1234 and `deadbeefcafe`, for APP-7 (not UTF-8).';
	const once = linkify(t, { repoUrl: REPO, taskUrl: TASK, key: 'APP-1' });
	assert.equal(
		once,
		'PR [#12](https://github.com/o/r/pull/12) is open; see [#13](https://github.com/o/r/pull/13), head=[abc1234](https://github.com/o/r/commit/abc1234) and [`deadbeefcafe`](https://github.com/o/r/commit/deadbeefcafe), for [APP-7](https://example.atlassian.net/browse/APP-7) (not UTF-8).',
	);
	assert.equal(linkify(once, { repoUrl: REPO, taskUrl: TASK, key: 'APP-1' }), once, 'a text already linked is left as it is');
	assert.equal(linkify('```\nhead=abc1234 #12\n```', { repoUrl: REPO }), '```\nhead=abc1234 #12\n```', 'a fenced block is left alone');
	assert.equal(
		linkify('x #12\n[dev-factory] phase: ship done run=1 head=abc1234', { repoUrl: REPO }),
		'x [#12](https://github.com/o/r/pull/12)\n[dev-factory] phase: ship done run=1 head=abc1234',
		'the marker line stays as resume reads it',
	);
});

test('linkify leaves a non-https base alone', () => {
	const t = 'PR #12 head=abc1234 APP-7';
	assert.equal(linkify(t, { repoUrl: 'http://github.com/o/r', taskUrl: 'javascript:alert(1)/{key}' }), t);
	assert.equal(linkify(t, {}), t);
	assert.equal(linkify(t, { repoUrl: 'https://github.com/o/r) [x](https://evil' }), t, 'a base with a space or a bracket is not used');
});

test('renderHtml renders a table and a fenced block and escapes script tags', () => {
	const md = [
		'### Coverage',
		'| file | lines |',
		'| --- | ---: |',
		'| `a.ts` | 81% |',
		'',
		'```',
		'<script>alert(1)</script>',
		'```',
		'',
		'- one <b>',
		'- [two](https://x.test/a?b=1&c=2)',
		'',
		'plain <script>x</script> and [bad](javascript:alert(1))',
	].join('\n');
	const html = renderHtml(md);
	assert.match(html, /<h3>Coverage<\/h3>/);
	assert.match(
		html,
		/<table><thead><tr><th>file<\/th><th>lines<\/th><\/tr><\/thead><tbody><tr><td><code>a\.ts<\/code><\/td><td>81%<\/td><\/tr><\/tbody><\/table>/,
	);
	assert.match(html, /<pre><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/code><\/pre>/);
	assert.match(html, /<ul><li>one &lt;b&gt;<\/li><li><a href="https:\/\/x\.test\/a\?b=1&amp;c=2">two<\/a><\/li><\/ul>/);
	assert.doesNotMatch(html, /<script>/);
	assert.doesNotMatch(html, /href="javascript/);
});

test('renderHtml keeps the marker line last and plain', () => {
	const body = linkify(
		statusBody({ key: 'APP-1', runId: '17', phases: [{ text: 'ship done head=abc1234' }], sections: { summary: '**bold** PR #3' } }),
		{ repoUrl: REPO, taskUrl: TASK, key: 'APP-1' },
	);
	const html = renderHtml(body);
	assert.ok(html.endsWith('<p>[dev-factory] phase: ship done run=17 head=abc1234</p>'), html);
	assert.match(html, /^<p><strong>dev-factory run 17<\/strong> <a href="https:\/\/example\.atlassian\.net\/browse\/APP-1">APP-1<\/a><\/p>/);
	assert.equal(parseStatus(body).key, 'APP-1', 'a linked key still reads back as the key');
	assert.deepEqual(parseStatus(body).phases, [{ text: 'ship done head=abc1234' }], 'a linked head reads back plain');
});

test('a bare @name in a section or a phase is shown as code, so the status comment pings nobody', () => {
	const body = statusBody({
		key: 'APP-1',
		runId: '1',
		phases: [{ text: 'build done by @bot' }],
		sections: { summary: 'Bump @types/node\n```\n@x\n```' },
	});
	assert.match(body, /Bump `@types\/node`/);
	assert.match(body, /```\n@x\n```/, 'inside a fenced block a mention pings nobody and is left alone');
	assert.match(body, /- phase: build done by `@bot`/);
});

test('comment.mjs status prints create, then edit for the same run', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cs-'));
	const f = path.join(dir, 'c.json');
	fs.writeFileSync(f, '[]');
	const one = run('status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'claim started');
	assert.equal(one.status, 0, one.stderr);
	const a = JSON.parse(one.stdout);
	assert.equal(a.action, 'create');
	assert.equal(a.id, null);
	fs.writeFileSync(f, JSON.stringify([{ id: '10', editId: '10', author: 'f', created: 't', body: a.body }]));
	const s = path.join(dir, 's.md');
	fs.writeFileSync(s, 'Built in PR #4.');
	const two = JSON.parse(
		run('status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'build done head=abc1234', '--summary-file', s, '--repo-url', REPO)
			.stdout,
	);
	assert.equal(two.action, 'edit');
	assert.equal(two.id, '10');
	assert.match(two.body, /Built in PR \[#4\]\(https:\/\/github\.com\/o\/r\/pull\/4\)\./);
	assert.match(two.body, /\[dev-factory\] phase: build done run=17 head=abc1234$/);
	const html = JSON.parse(run('status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'qa done', '--format', 'html').stdout);
	assert.ok(html.body.startsWith('<p><strong>dev-factory run 17</strong> APP-1</p>'), html.body);
	assert.equal(run('status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'x', '--format', 'adf').status, 1);
	assert.equal(run('status', '--file', f, '--key', 'APP-1', '--phase', 'x').status, 1, 'a status needs --run');
});

test('comment.mjs phases lists resume started lines from a status comment', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-cp-')), 'c.json');
	const body = statusBody({ key: 'APP-1', runId: '20', phases: [{ text: 'claim started' }, { text: 'resume started (budget) head=abc1234' }] });
	fs.writeFileSync(
		f,
		JSON.stringify([
			{ id: 'a', author: 'f', created: 't1', body: '[dev-factory] phase: resume started run=19 head=bbbbbbb' },
			{ id: 'b', author: 'f', created: 't2', body },
		]),
	);
	const h = JSON.parse(spawnSync(process.execPath, [bin, 'phases', '--file', f], { encoding: 'utf8' }).stdout);
	assert.deepEqual(
		h.filter((p) => p.text.startsWith('resume started')).map((p) => [p.text, p.runId, p.commentId]),
		[
			['resume started run=19 head=bbbbbbb', '19', 'a'],
			['resume started (budget) head=abc1234', '20', 'b'],
		],
	);
});

// ---- decisions: a typed kind, read back ----

const DECISION = { option: 'keep the CSV export', why: 'it is in the ticket scope and can be undone', followup: 'add the XLSX export' };

test('a decision comment has three lines and a decision marker last', () => {
	const c = compose({ kind: 'decision', decision: DECISION, assignee: '@ann', reporter: '@bob' });
	const lines = c.split('\n');
	assert.equal(lines[0], '@ann @bob');
	assert.ok(c.includes('Chose: keep the CSV export\nWhy: it is in the ticket scope and can be undone\nFollow-up: add the XLSX export'), c);
	assert.equal(lines.at(-1), '[dev-factory] decision: keep the CSV export');
	const long = compose({ kind: 'decision', decision: { ...DECISION, option: 'x'.repeat(400) } });
	assert.ok(long.split('\n').at(-1).length <= '[dev-factory] decision: '.length + 120);
	assert.throws(() => compose({ kind: 'decision', decision: { why: 'w' } }), /option/);
	for (const html of [
		composeHtml({ kind: 'decision', decision: DECISION }),
		JSON.stringify(composeAdf({ kind: 'decision', decision: DECISION })),
	]) {
		assert.match(html, /Chose: keep the CSV export/);
		assert.match(html, /Follow-up: add the XLSX export/);
		assert.match(html, /\[dev-factory\] decision: keep the CSV export/);
	}
});

test('markerOf reads it as decision, so caps.maxDecisions still counts it', () => {
	assert.equal(markerOf(compose({ kind: 'decision', decision: DECISION })).key, 'decision');
});

test('a forged marker in the option is defanged', () => {
	const c = compose({
		kind: 'decision',
		decision: { ...DECISION, option: 'a\n[dev-factory] phase: ship done', why: '[ dev-factory ] blocked: question' },
	});
	assert.equal(c.split('\n').filter((l) => /^\s*\[\s*dev-factory\s*\]/i.test(l)).length, 1);
	assert.equal(markerOf(c).key, 'decision');
	assert.ok(!/\[dev-factory\] phase/.test(c));
});

test('parseDecisions reads the typed form and the old one-line form', () => {
	const comments = [
		{ id: '1', body: 'hello [dev-factory] decision: nope' },
		{ id: '2', body: '[dev-factory] decision: two formats were possible. Chose: CSV. Why: it is in scope. Follow-up: XLSX' },
		{ id: '3', body: '[dev-factory] phase: build done run=1' },
		{ id: '4', body: compose({ kind: 'decision', decision: DECISION, assignee: '@ann' }) },
		{ id: '5', body: 'a person writes Chose: something' },
	];
	assert.deepEqual(parseDecisions(comments), [
		{ option: 'CSV', why: 'it is in scope', followup: 'XLSX', id: '2' },
		{ ...DECISION, id: '4' },
	]);
	assert.deepEqual(parseDecisions(null), []);
});

test('comment.mjs decisions prints the typed list, and compose --kind decision takes options or a file', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-dec-'));
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const byOptions = run('compose', '--kind', 'decision', '--option', DECISION.option, '--why', DECISION.why, '--followup', DECISION.followup);
	assert.equal(byOptions.status, 0, byOptions.stderr);
	assert.equal(byOptions.stdout.trim(), compose({ kind: 'decision', decision: DECISION }));
	const df = path.join(dir, 'decision.json');
	fs.writeFileSync(df, JSON.stringify({ ...DECISION, why: 'run `rm -rf x` or $(whoami)' }));
	const byFile = run('compose', '--kind', 'decision', '--decision-file', df);
	assert.equal(byFile.stdout.trim(), compose({ kind: 'decision', decision: { ...DECISION, why: 'run `rm -rf x` or $(whoami)' } }), byFile.stderr);
	const html = run('compose', '--format', 'html', '--kind', 'decision', '--decision-file', df);
	assert.equal(html.stdout.trim(), composeHtml({ kind: 'decision', decision: { ...DECISION, why: 'run `rm -rf x` or $(whoami)' } }), html.stderr);
	const adf = run('compose-adf', '--kind', 'decision', '--decision-file', df);
	assert.deepEqual(
		JSON.parse(adf.stdout),
		composeAdf({ kind: 'decision', decision: { ...DECISION, why: 'run `rm -rf x` or $(whoami)' } }),
		adf.stderr,
	);
	assert.equal(run('compose', '--kind', 'decision', '--decision-file', df, '--option', 'x').status, 1);
	const f = path.join(dir, 'comments.json');
	fs.writeFileSync(f, JSON.stringify([{ id: '9', body: compose({ kind: 'decision', decision: DECISION }) }]));
	const r = run('decisions', '--file', f);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), [{ ...DECISION, id: '9' }]);
});

test('comment.mjs status keeps a link-heavy body within the limit after linking and rendering, marker last', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cl-'));
	const f = path.join(dir, 'c.json');
	fs.writeFileSync(f, '[]');
	const heavy = Array.from({ length: 600 }, (_, i) => `\`${(0xabc0000 + i).toString(16)}\` APP-${i} #${i + 1}`).join('\n');
	const files = ['summary', 'coverage', 'evidence'].map((s) => {
		const p = path.join(dir, `${s}.md`);
		fs.writeFileSync(p, heavy);
		return [`--${s}-file`, p];
	});
	const args = [
		'status',
		'--file',
		f,
		'--key',
		'APP-1',
		'--run',
		'17',
		'--phase',
		'qa done',
		...files.flat(),
		'--repo-url',
		REPO,
		'--task-url',
		TASK,
	];
	const text = JSON.parse(run(...args).stdout);
	assert.ok(text.body.length <= 30000, `text ${text.body.length}`);
	assert.equal(text.body.split('\n').at(-1), '[dev-factory] phase: qa done run=17');
	assert.ok(parseStatus(text.body).sections.summary.includes('/commit/abc0000'), 'linked, and what fits is kept');
	const html = JSON.parse(run(...args, '--format', 'html', '--limit', '32767').stdout);
	assert.ok(html.body.length <= 32767, `html ${html.body.length}`);
	assert.ok(html.body.endsWith('<p>[dev-factory] phase: qa done run=17</p>'));
	assert.match(html.body, /<a href="https:\/\/github\.com\/o\/r\/commit\/abc0000">/);
	assert.equal(run(...args, '--limit', 'lots').status, 1, 'a limit is a number');
});

test('comment.mjs status refuses a section file the scrub rule refuses, and passes --self on', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cx-'));
	const f = path.join(dir, 'c.json');
	const s = path.join(dir, 's.md');
	fs.writeFileSync(s, 'the user jane.doe@example.com saw it');
	fs.writeFileSync(f, '[]');
	const r = run('status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'qa done', '--summary-file', s);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /summary.*email address/);
	assert.doesNotMatch(r.stderr, /jane\.doe/, 'the finding is masked');
	const fake = statusBody({ key: 'APP-1', runId: '17', phases: [{ text: 'claim started' }] });
	fs.writeFileSync(f, JSON.stringify([{ id: '9', editId: '9', author: 'jane', created: 't', body: fake }]));
	const base = ['status', '--file', f, '--key', 'APP-1', '--run', '17', '--phase', 'build done'];
	assert.equal(JSON.parse(run(...base).stdout).action, 'edit');
	assert.equal(JSON.parse(run(...base, '--self', 'factory-acc').stdout).action, 'create');
});

test('the decision count for the cap counts every decision marker, a malformed one too', () => {
	const comments = [
		{ id: '1', body: compose({ kind: 'decision', decision: DECISION }) },
		{ id: '2', body: '[dev-factory] decision: something with no Chose line' },
		{ id: '3', body: '[dev-factory] phase: build done' },
	];
	assert.equal(decisionCount(comments), 2);
	assert.equal(parseDecisions(comments).length, 1);
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-dc-')), 'c.json');
	fs.writeFileSync(f, JSON.stringify(comments));
	const r = spawnSync(process.execPath, [bin, 'decisions', '--file', f, '--count'], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), '2');
});

const TLDR = {
	verdict: 'QA pass on run 3 at abc1234: 4/4 cases passed; review clean.',
	bullets: ['Cases: ui 3/3, api 1/1', 'Changed lines reached by tests: 41 of 50 (82%)', 'Review: clean'],
	numbers: 'cases 4/4 · changed lines reached 82% · findings 0 high, 0 medium, 0 low · decisions 0',
	link: 'https://example.test/pr/3#issuecomment-1',
};

test('a tldr comment is tags, a verdict, bullets, a numbers line, a link and the marker last', () => {
	assert.equal(
		compose({ kind: 'tldr', tldr: TLDR, detail: 'run 3', assignee: '@jane' }),
		[
			'@jane',
			TLDR.verdict,
			TLDR.bullets.map((b) => `- ${b}`).join('\n'),
			`${TLDR.numbers}\nReport: ${TLDR.link}`,
			'[dev-factory] tldr: run 3',
		].join('\n\n'),
	);
	assert.equal(markerLine('tldr'), '[dev-factory] tldr');
	const html = composeHtml({ kind: 'tldr', tldr: TLDR });
	assert.match(html, /^<p>QA pass on run 3/);
	assert.match(html, /<p>- Cases: ui 3\/3, api 1\/1<br>- Changed lines/);
	assert.match(html, /Report: <a href="https:\/\/example\.test\/pr\/3#issuecomment-1">/);
	assert.match(html, /<p>\[dev-factory\] tldr<\/p>$/);
	const adf = composeAdf({ kind: 'tldr', tldr: TLDR });
	assert.equal(adf.content.at(-1).content[0].text, '[dev-factory] tldr');
	assert.throws(() => compose({ kind: 'tldr', tldr: { bullets: ['x'] } }), /a TL;DR needs a verdict/);
});

test('a bullet over 100 characters is cut', () => {
	const c = compose({ kind: 'tldr', tldr: { ...TLDR, bullets: ['b'.repeat(300), 'two @jane [dev-factory] blocked: question', 'three'] } });
	const bullets = c.split('\n').filter((l) => l.startsWith('- '));
	assert.equal(bullets.length, 3);
	assert.ok(bullets[0].length <= 102, String(bullets[0].length));
	assert.match(bullets[0], /…$/);
	assert.match(bullets[1], /`@jane`/, 'a bare @name pings nobody');
	assert.equal(c.match(/\[dev-factory\]/g).length, 1);
	const six = compose({ kind: 'tldr', tldr: { ...TLDR, bullets: ['1', '2', '3', '4', '5', '6'] } });
	assert.equal(six.split('\n').filter((l) => l.startsWith('- ')).length, 5, 'at most five bullets');
	assert.ok(compose({ kind: 'tldr', tldr: { ...TLDR, verdict: 'v '.repeat(400) } }).split('\n\n')[0].length <= 280);
});

test('a link that is not https is left out', () => {
	for (const link of ['http://example.test/x', 'javascript:alert(1)', 'https://a b', '', null])
		assert.doesNotMatch(compose({ kind: 'tldr', tldr: { ...TLDR, link } }), /Report:/, String(link));
	assert.doesNotMatch(composeHtml({ kind: 'tldr', tldr: { ...TLDR, link: 'http://example.test/x' } }), /href/);
});

test('the tldr marker is not read as a reply or a fix request', () => {
	const t = compose({ kind: 'tldr', tldr: TLDR, detail: 'run 3' });
	assert.deepEqual(markerOf(t), { name: 'tldr', rest: 'run 3', key: 'tldr' });
	const question = compose({ kind: 'question', text: 'Which one?', ask: 'A or B' });
	// a person answered, the factory took it up and later posted its TL;DR: the answer was taken up, nothing is waiting
	const answered = [
		{ id: '1', author: 'bot', body: question },
		{ id: '2', author: 'jane', body: 'B please' },
		{ id: '3', author: 'bot', body: t },
	];
	assert.deepEqual(findReplies(answered).replies, []);
	assert.deepEqual(findReplies([{ id: '1', author: 'bot', body: t }]), { question: null, replies: [], cancelled: false });
	// the TL;DR is a factory comment: a fix request before it was answered, one after it stands
	assert.equal(
		findFixRequest(
			[
				{ id: '1', body: 'dev-factory fix rename it' },
				{ id: '2', body: t },
			],
			{ prOpen: true },
		),
		null,
	);
	assert.equal(
		findFixRequest(
			[
				{ id: '2', body: t },
				{ id: '3', body: 'dev-factory fix rename it' },
			],
			{ prOpen: true },
		)?.id,
		'3',
	);
	// and it is not a phase: resume counting reads the phases around it only
	const status = statusBody({ key: 'TASK-1', runId: '9', phases: [{ text: 'ship done head=abc1234' }] });
	assert.deepEqual(
		phaseHistory([
			{ id: 's', body: status },
			{ id: 't', body: t },
		]).map((p) => p.text),
		['ship done head=abc1234'],
	);
});

test('comment.mjs compose --kind tldr reads --tldr-file, takes --link, and renders html', () => {
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-tldr-'));
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8' });
	const f = path.join(dir, 'tldr.json');
	fs.writeFileSync(f, JSON.stringify({ ...TLDR, link: null }));
	const text = run('compose', '--kind', 'tldr', '--tldr-file', f, '--detail', 'run 3', '--link', TLDR.link);
	assert.equal(text.status, 0, text.stderr);
	assert.equal(text.stdout.trim(), compose({ kind: 'tldr', tldr: TLDR, detail: 'run 3' }));
	const html = run('compose', '--format', 'html', '--kind', 'tldr', '--tldr-file', f);
	assert.equal(html.stdout.trim(), composeHtml({ kind: 'tldr', tldr: { ...TLDR, link: null } }), html.stderr);
	const adf = run('compose-adf', '--kind', 'tldr', '--tldr-file', f);
	assert.deepEqual(JSON.parse(adf.stdout), composeAdf({ kind: 'tldr', tldr: { ...TLDR, link: null } }), adf.stderr);
	assert.equal(run('compose', '--kind', 'tldr').status, 1, 'a tldr needs its file');
});

test('a TL;DR is posted once per QA head, whatever its run number, and only the factory’s own counts', () => {
	const t = (detail, author = 'bot') => ({ id: detail, author, body: compose({ kind: 'tldr', tldr: TLDR, detail }) });
	const comments = [t('run 2 head=abc1234'), { id: 'x', author: 'jane', body: 'thanks' }];
	assert.equal(tldrPosted(comments, { head: 'abc1234' }), true);
	assert.equal(tldrPosted(comments, { head: 'abc1234def0000' }), true, 'a longer head is cut to seven');
	// .dev-factory/qa was recreated and run numbers restarted: run 2 again, at another head, is a new TL;DR
	assert.equal(tldrPosted(comments, { head: 'fff9999' }), false);
	assert.equal(tldrPosted([t('run 2')], { head: 'abc1234' }), false, 'an older marker with no head names no head');
	assert.equal(tldrPosted([t('run 2 head=abc1234', 'jane')], { head: 'abc1234', self: 'bot' }), false, 'a person’s look-alike');
	assert.equal(tldrPosted([t('run 2 head=abc1234', 'bot')], { head: 'abc1234', self: 'bot' }), true);
	assert.equal(tldrPosted([{ id: 'q', body: 'quoted\n> [dev-factory] tldr: run 2 head=abc1234' }], { head: 'abc1234' }), false);
	assert.throws(() => tldrPosted([], { head: 'zz' }), /head/);
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/comment.mjs');
	const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-tp-')), 'c.json');
	fs.writeFileSync(f, JSON.stringify(comments));
	const run = (...a) => spawnSync(process.execPath, [bin, 'tldr-posted', '--file', f, ...a], { encoding: 'utf8' });
	assert.equal(run('--head', 'abc1234').stdout.trim(), 'true');
	assert.equal(run('--head', 'abc1234', '--self', 'other').stdout.trim(), 'false');
});
