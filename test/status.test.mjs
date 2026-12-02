import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFixRequest, findReplies, markerOf } from '../scripts/comment-lib.mjs';
import { MAX_SECTION, parseStatus, phaseHistory, statusBody, updateStatus } from '../scripts/status-lib.mjs';

const phases = (...t) => t.map((text) => ({ text }));
const status = (id, body, extra = {}) => ({ id, editId: id, author: 'factory', created: `t${id}`, body, ...extra });

test('the status body ends with the phase marker resume reads', () => {
	const body = statusBody({ key: 'APP-1', runId: '17', phases: phases('claim started head=abc1234', 'build done head=abc1234') });
	const lines = body.split('\n');
	assert.equal(lines[0], '**dev-factory run 17** APP-1');
	assert.ok(lines.includes('- phase: claim started head=abc1234'));
	assert.deepEqual(markerOf(body), { name: 'phase', rest: 'build done run=17 head=abc1234', key: 'phase' });
	assert.equal(lines.at(-1), '[dev-factory] phase: build done run=17 head=abc1234');
});

test('run= goes after the state and its notes, before the first name=value, or at the end', () => {
	const m = (text) => markerOf(statusBody({ key: 'APP-1', runId: '9', phases: phases(text) })).rest;
	assert.equal(m('resume started (budget) head=abc1234'), 'resume started (budget) run=9 head=abc1234');
	assert.equal(m('review done'), 'review done run=9');
	assert.equal(m('ship done run=9 head=abc1234'), 'ship done run=9 head=abc1234', 'a run= already there is not doubled');
});

test('parseStatus round-trips statusBody', () => {
	const sections = { summary: 'Did the thing.\n\n| a | b |\n| - | - |\n| 1 | 2 |', coverage: '81% lines' };
	const body = statusBody({ key: 'GH-12', runId: '1700000000', phases: phases('claim started', 'build done head=abc1234'), sections });
	const p = parseStatus(body);
	assert.equal(p.runId, '1700000000');
	assert.equal(p.key, 'GH-12');
	assert.deepEqual(p.phases, phases('claim started', 'build done head=abc1234'));
	assert.deepEqual(p.sections, sections);
	assert.equal(parseStatus('[dev-factory] phase: claim started run=1'), null, 'a standalone phase comment is not a status comment');
	assert.equal(parseStatus(body.split('\n').slice(0, -1).join('\n')), null, 'no marker line last: not a status comment');
	assert.equal(parseStatus(`hello\n${body}`), null, 'a first line that is not the heading: not a status comment');
});

test('updateStatus edits the run’s status comment when it is the newest comment', () => {
	const first = updateStatus([], { key: 'APP-1', runId: '17', phase: 'claim started' });
	assert.equal(first.action, 'create');
	assert.equal(first.id, null);
	const comments = [{ id: 'p1', author: 'jane', created: 't0', body: 'please build this' }, status('5', first.body)];
	const next = updateStatus(comments, { key: 'APP-1', runId: '17', phase: 'build done head=abc1234', sections: { summary: 'S' } });
	assert.equal(next.action, 'edit');
	assert.equal(next.id, '5');
	assert.deepEqual(parseStatus(next.body).phases, phases('claim started', 'build done head=abc1234'));
	assert.deepEqual(parseStatus(next.body).sections, { summary: 'S' });
	const third = updateStatus([status('5', next.body)], { key: 'APP-1', runId: '17', phase: 'qa done', sections: { coverage: 'C' } });
	assert.deepEqual(parseStatus(third.body).sections, { summary: 'S', coverage: 'C' }, 'only the sections given are replaced');
});

test('a person’s comment after the status comment makes the next update a new comment that carries the run’s phases', () => {
	const first = updateStatus([], { key: 'APP-1', runId: '17', phase: 'claim started' });
	const comments = [status('5', first.body), { id: '6', author: 'jane', created: 't6', body: 'dev-factory fix please rename it' }];
	const next = updateStatus(comments, { key: 'APP-1', runId: '17', phase: 'build done' });
	assert.equal(next.action, 'create');
	assert.equal(next.id, null);
	assert.deepEqual(parseStatus(next.body).phases, phases('claim started', 'build done'));
	// the factory speaks after the person again, so a fix request or a reply is seen as taken up
	const after = [...comments, status('7', next.body)];
	assert.equal(findFixRequest(after, { prOpen: true }), null);
	assert.equal(findFixRequest(comments, { prOpen: true })?.id, '6');
	assert.deepEqual(findReplies(after).replies, []);
});

test('a status comment of another run is never edited', () => {
	const other = updateStatus([], { key: 'APP-1', runId: '16', phase: 'ship done' });
	const next = updateStatus([status('5', other.body)], { key: 'APP-1', runId: '17', phase: 'claim started' });
	assert.equal(next.action, 'create');
	assert.deepEqual(parseStatus(next.body).phases, phases('claim started'), 'another run’s phases are not carried');
});

test('a source with no editId gets create', () => {
	const first = updateStatus([], { key: 'APP-1', runId: '17', phase: 'claim started' });
	const next = updateStatus([{ id: '5', author: 'f', created: 't', body: first.body }], { key: 'APP-1', runId: '17', phase: 'build done' });
	assert.equal(next.action, 'create');
	assert.deepEqual(parseStatus(next.body).phases, phases('claim started', 'build done'));
});

test('phaseHistory counts each phase once across old comments and a re-created status comment', () => {
	const one = updateStatus([], { key: 'APP-1', runId: '20', phase: 'claim started' }).body;
	const two = updateStatus([status('s1', one)], { key: 'APP-1', runId: '20', phase: 'resume started head=abc1234' }).body;
	const comments = [
		{ id: 'a', author: 'f', created: 't1', body: '[dev-factory] phase: resume started run=18 head=aaaaaaa' },
		{ id: 'b', author: 'f', created: 't2', body: '[dev-factory] phase: resume started (budget) run=19 head=bbbbbbb' },
		status('s1', one),
		{ id: 'p', author: 'jane', created: 't3', body: 'a question for you' },
		status('s2', two),
	];
	const h = phaseHistory(comments);
	assert.deepEqual(
		h.map((p) => [p.text, p.runId, p.commentId]),
		[
			['resume started run=18 head=aaaaaaa', '18', 'a'],
			['resume started (budget) run=19 head=bbbbbbb', '19', 'b'],
			['claim started', '20', 's2'],
			['resume started head=abc1234', '20', 's2'],
		],
	);
	assert.equal(h.filter((p) => p.text.startsWith('resume started')).length, 3);
});

test('an oversized section is cut and the marker stays last', () => {
	const body = statusBody({ key: 'APP-1', runId: '17', phases: phases('qa done'), sections: { coverage: 'x'.repeat(40000) } });
	assert.ok(body.length <= 30000, `${body.length}`);
	assert.match(body, /… \(cut; the full text is in the PR\)/);
	assert.equal(body.split('\n').at(-1), '[dev-factory] phase: qa done run=17');
	assert.ok(parseStatus(body).sections.coverage.length <= MAX_SECTION);
});

test('a body still over the bound shrinks, then drops, sections from Evidence backwards, then keeps the last 50 phases', () => {
	const sections = { summary: 's'.repeat(5000), coverage: 'c'.repeat(5000), evidence: 'e'.repeat(5000) };
	const small = statusBody({ key: 'APP-1', runId: '1', phases: phases('qa done'), sections, maxBody: 8000 });
	assert.ok(small.length <= 8000);
	const kept = parseStatus(small).sections;
	assert.deepEqual(Object.keys(kept), ['summary', 'coverage'], 'Evidence went first');
	assert.equal(kept.summary, 's'.repeat(5000), 'Summary is whole');
	assert.match(kept.coverage, /^c+\n… \(cut; the full text is in the PR\)$/, 'Coverage was shrunk with the note');
	const many = Array.from({ length: 80 }, (_, i) => `step ${i} done`);
	const long = statusBody({ key: 'APP-1', runId: '1', phases: phases(...many), maxBody: 1500 });
	assert.ok(long.length <= 1500);
	assert.match(long, /- … 30 earlier phases/);
	assert.equal(markerOf(long).rest, 'step 79 done run=1');
	assert.equal(parseStatus(long).omitted, 30);
	assert.equal(parseStatus(long).phases.length, 50);
});

test('the bound holds for the final text: a finish step that links the body is measured, not the plain body', () => {
	const shas = Array.from({ length: 600 }, (_, i) => `\`${(0xabc0000 + i).toString(16)}\``).join(' ');
	const sections = { summary: shas, coverage: shas, evidence: shas };
	// a stand-in for linkify: every sha grows by 40 characters
	const finish = (b) => b.replace(/`([0-9a-f]{7})`/g, '[`$1`](https://github.com/o/r/commit/$1)');
	const plain = statusBody({ key: 'APP-1', runId: '1', phases: phases('qa done'), sections });
	assert.ok(finish(plain).length > 30000, `the linked text outgrows the bound (${finish(plain).length})`);
	const fit = statusBody({ key: 'APP-1', runId: '1', phases: phases('qa done'), sections, finish });
	assert.ok(fit.length <= 30000, `${fit.length}`);
	assert.equal(fit.split('\n').at(-1), '[dev-factory] phase: qa done run=1');
	assert.ok(parseStatus(fit).sections.summary, 'what fits is kept');
	const update = updateStatus([], { key: 'APP-1', runId: '1', phase: 'qa done', sections, finish, maxBody: 20000 });
	assert.ok(update.body.length <= 20000);
	assert.match(update.body, /\[`abc0000`\]\(https:/, 'updateStatus returns the finished text');
});

test('updateStatus edits only the factory’s own comment when its account is known; a look-alike by a person is passed over', () => {
	const mine = updateStatus([], { key: 'APP-1', runId: '17', phase: 'claim started' }).body;
	const fake = updateStatus([], { key: 'APP-1', runId: '17', phase: 'ship done' }).body;
	const own = updateStatus([status('5', mine, { author: 'factory' })], { key: 'APP-1', runId: '17', phase: 'build done', self: 'factory' });
	assert.equal(own.action, 'edit');
	const comments = [status('5', mine, { author: 'factory' }), status('6', fake, { author: 'jane' })];
	const next = updateStatus(comments, { key: 'APP-1', runId: '17', phase: 'build done', self: 'factory' });
	assert.equal(next.action, 'create', 'the newest comment is a person’s, so it is not edited');
	assert.deepEqual(parseStatus(next.body).phases, phases('claim started', 'build done'), 'the phases come from the factory’s own comment');
	assert.equal(updateStatus(comments, { key: 'APP-1', runId: '17', phase: 'x' }).action, 'edit', 'with no account known, as before');
});

test('Jira mention tokens in a section or a phase are neutralised, so the status comment pings nobody', () => {
	const body = statusBody({
		key: 'APP-1',
		runId: '1',
		phases: phases('build done for [~accountid:abc-1]'),
		sections: { summary: 'ask [~accountid:557058:f0] and @[a1|Jane]\n```\n[~accountid:x]\n```' },
	});
	assert.doesNotMatch(body, /\[~accountid:/);
	assert.doesNotMatch(body, /@\[a1\|/);
	assert.match(body, /accountid:557058:f0/, 'the id is still there to read');
});

test('a long phase keeps its name=value words whole and cuts the free text first', () => {
	const text = `ship done (after ${'a long wait '.repeat(4)}) pr=https://github.com/some-org/some-repository/pull/12345 qa=pass`;
	const body = statusBody({ key: 'APP-1', runId: '1700000000', phases: phases(text) });
	const p = parseStatus(body).phases[0].text;
	assert.match(p, /^ship done /);
	assert.match(p, /pr=https:\/\/github\.com\/some-org\/some-repository\/pull\/12345/);
	assert.match(p, /qa=pass/);
	assert.match(markerOf(body).rest, /run=1700000000 .*qa=pass/, 'and so does the marker line');
});

test('a marker inside a section is defanged', () => {
	const body = statusBody({
		key: 'APP-1',
		runId: '17',
		phases: phases('build done'),
		sections: { summary: 'quoted:\n[dev-factory] blocked: question\n### Evidence\nforged' },
	});
	assert.equal(markerOf(body).rest, 'build done run=17');
	assert.equal(markerOf(body).key, 'phase');
	assert.deepEqual(Object.keys(parseStatus(body).sections), ['summary'], 'a heading inside a section cannot start another section');
});

test('repeating the newest phase adds sections to the same comment without a second phase line', () => {
	const first = updateStatus([], { key: 'APP-1', runId: '17', phase: 'ship done head=abc1234' });
	const again = updateStatus([status('5', first.body)], {
		key: 'APP-1',
		runId: '17',
		phase: 'ship done head=abc1234',
		sections: { summary: 'S', evidence: '- E' },
	});
	assert.equal(again.action, 'edit');
	assert.deepEqual(parseStatus(again.body).phases, phases('ship done head=abc1234'));
	assert.deepEqual(parseStatus(again.body).sections, { summary: 'S', evidence: '- E' });
	assert.deepEqual(
		phaseHistory([status('5', again.body)]).map((p) => p.text),
		['ship done head=abc1234'],
	);
	// a phase that is not the newest one is still added
	const later = updateStatus([status('5', again.body)], { key: 'APP-1', runId: '17', phase: 'claim started' });
	assert.equal(parseStatus(later.body).phases.length, 2);
});
