import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load } from '../scripts/config.mjs';
import {
	checksOf,
	commitPending,
	decide,
	discardPending,
	fingerprintOf,
	isBuildable,
	matchesTask,
	prNeedsAction,
	prStateFor,
	savePending,
	sourceDeps,
} from '../scripts/frontier.mjs';
import { merge } from '../scripts/config.mjs';
import { notionSource } from '../scripts/sources/notion.mjs';
import { planStack } from '../scripts/stack-lib.mjs';

const cfg = load();
const task = (key, extra = {}) => ({ key, state: 'ready', updated: '2026-10-15T10:00:00Z', labels: ['dev-factory'], blockedBy: [], ...extra });
// list() answers by the first state in the filter, so a test sets up the queue, the strays and the tasks in review separately
const deps = (byState, prs = {}) => ({ list: async ({ states }) => byState[states?.[0]] ?? [], prState: async (key) => prs[key] ?? null });

test('an unresolved blocker makes a task unbuildable', () => {
	assert.equal(isBuildable(task('A', { blockedBy: [{ key: 'B', done: false }] })), false);
	assert.equal(isBuildable(task('A', { blockedBy: [{ key: 'B', done: true }] })), true);
	assert.equal(isBuildable(task('A')), true);
});

test('empty frontier skips the session', async () => {
	const d = await decide({ cfg, deps: deps({}), state: null });
	assert.equal(d.run, false);
});

test('a stray or a merged PR always runs the session', async () => {
	assert.equal((await decide({ cfg, deps: deps({ inProgress: [task('S')] }), state: null })).run, true);
	assert.equal((await decide({ cfg, deps: deps({ inReview: [task('R')] }, { R: { state: 'MERGED' } }), state: null })).run, true);
	assert.equal((await decide({ cfg, deps: deps({ inReview: [task('R')] }, {}), state: null })).run, false);
});

test('strays are asked for with the configured stall window', async () => {
	let asked;
	await decide({ cfg, deps: { list: async (f) => ((asked = asked ?? f), []), prState: async () => null }, state: null });
	assert.deepEqual(asked, { states: ['inProgress'], staleMinutes: 90 });
});

test('an unchanged frontier is not re-dispatched until the repeat window passes', async () => {
	const ready = [task('F-1')];
	const first = await decide({ cfg, deps: deps({ ready }), state: null });
	assert.equal(first.run, true);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg, deps: deps({ ready }), state })).run, false);
	const later = Date.now() + 7 * 3600_000;
	assert.equal((await decide({ cfg, deps: deps({ ready }), state, now: later })).run, true);
	const changed = [task('F-1', { updated: '2026-10-15T11:00:00Z' })];
	assert.equal((await decide({ cfg, deps: deps({ ready: changed }), state })).run, true);
});

test('a stray defeats the fingerprint skip', async () => {
	const ready = [task('F-1')];
	const state = { fingerprint: fingerprintOf(ready), at: new Date().toISOString() };
	assert.equal((await decide({ cfg, deps: deps({ ready, inProgress: [task('S')] }), state })).run, true);
});

test('blocked frontier items are dropped before fingerprinting', async () => {
	const blocked = task('B', { blockedBy: [{ key: 'X', done: false }] });
	assert.equal((await decide({ cfg, deps: deps({ ready: [blocked] }), state: null })).run, false);
});

test('prStateFor finds the PR by the key in its title', () => {
	const calls = [];
	const run = (args) => {
		calls.push(args.join(' '));
		if (args[1] === 'list') return JSON.stringify([{ number: 7, title: 'Add thing [GH-12]', state: 'OPEN' }]);
		return JSON.stringify({
			state: 'OPEN',
			reviewDecision: 'APPROVED',
			author: { login: 'bot' },
			commits: [{ committedDate: 'x' }],
			reviews: [],
		});
	};
	const pr = prStateFor('GH-12', run);
	assert.match(calls[0], /GH-12 in:title/);
	assert.equal(pr.reviewDecision, 'APPROVED');
	assert.equal(
		prStateFor('GH-1', () => '[]'),
		null,
	);
});

test('prNeedsAction: advance on approved or merged, fix on a fresh change request only', () => {
	const base = { state: 'OPEN', author: 'bot', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
	assert.equal(prNeedsAction(null), null);
	assert.equal(prNeedsAction({ ...base, state: 'MERGED' }), 'advance');
	assert.equal(prNeedsAction({ ...base, reviewDecision: 'APPROVED' }), 'advance');
	assert.equal(prNeedsAction(base), null);
	const req = { state: 'CHANGES_REQUESTED', submittedAt: '2026-10-15T11:00:00Z', author: 'fr' };
	assert.equal(prNeedsAction({ ...base, reviews: [req] }), 'fix');
	assert.equal(prNeedsAction({ ...base, headCommittedAt: '2026-10-15T12:00:00Z', reviews: [req] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [{ ...req, author: 'bot' }] }), null, 'the factory never answers its own review');
	// the same reviewer's later approval (or a dismissal) ends the request; another reviewer's request still stands
	const later = '2026-10-15T11:30:00Z';
	assert.equal(prNeedsAction({ ...base, reviews: [req, { state: 'APPROVED', submittedAt: later, author: 'fr' }] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [req, { state: 'DISMISSED', submittedAt: later, author: 'fr' }] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [req, { state: 'APPROVED', submittedAt: later, author: 'someone-else' }] }), 'fix');
	assert.equal(
		prNeedsAction({ ...base, reviews: [{ state: 'APPROVED', submittedAt: '2026-10-15T10:30:00Z', author: 'fr' }, req] }),
		'fix',
		'order of arrival does not matter, the later one wins',
	);
});

test('comments, bot reviews, questions and an LGTM never start a fix pass', () => {
	const base = { state: 'OPEN', author: 'bot', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
	const at = '2026-10-15T11:00:00Z';
	assert.equal(prNeedsAction({ ...base, comments: [{ createdAt: at, author: 'fr' }] }), null);
	assert.equal(prNeedsAction({ ...base, comments: [{ createdAt: at, author: 'cursor' }] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [{ state: 'COMMENTED', submittedAt: at, author: 'cursor' }] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [{ state: 'COMMENTED', submittedAt: at, author: 'fr' }] }), null);
	assert.equal(prNeedsAction({ ...base, reviews: [{ state: 'DISMISSED', submittedAt: at, author: 'fr' }] }), null);
});

test('a frontier fingerprint is remembered only once the session is committed', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-frontier-'));
	assert.equal(commitPending(dir), false);
	savePending(dir, 'abc');
	assert.equal(fs.existsSync(path.join(dir, 'frontier.json')), false);
	discardPending(dir);
	assert.equal(commitPending(dir), false);
	savePending(dir, 'abc');
	assert.equal(commitPending(dir), true);
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'frontier.json'), 'utf8')).fingerprint, 'abc');
});

const open = { state: 'OPEN', author: 'fr', baseRefName: 'develop', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
const later = '2026-10-15T11:00:00Z';

test('with pr.reviewedOnMergeInto set only a merge into that branch is reviewed; an approval is not', () => {
	const o = { reviewedOn: 'develop' };
	assert.equal(prNeedsAction({ ...open, state: 'MERGED' }, o), 'advance');
	assert.equal(prNeedsAction({ ...open, state: 'MERGED', baseRefName: 'feature/x' }, o), null);
	assert.equal(prNeedsAction({ ...open, reviewDecision: 'APPROVED' }, o), null);
});

test('with pr.doneOnMergeInto set, a merge into it, or a merge that reached it, is done', () => {
	const o = { reviewedOn: 'develop', doneOn: 'main' };
	assert.equal(prNeedsAction({ ...open, state: 'MERGED', baseRefName: 'main' }, o), 'done');
	assert.equal(prNeedsAction({ ...open, state: 'MERGED' }, o), 'advance', 'merged into develop only: reviewed, not done yet');
	assert.equal(prNeedsAction({ ...open, state: 'MERGED', reachedDone: true }, o), 'done', 'a release that carried the merge to main');
	assert.equal(prNeedsAction({ ...open, state: 'MERGED' }, { doneOn: 'main' }), 'advance', 'with no reviewedOn any merge is reviewed');
});

test('a comment that says the fix phrase, with or without the slash, newer than the head asks for a fix pass', () => {
	const o = { fixComment: 'dev-factory fix' };
	const c = (body, extra = {}) => ({ ...open, comments: [{ createdAt: later, author: 'fr', body, ...extra }] });
	assert.equal(prNeedsAction(c('dev-factory fix rename the helper'), o), 'fix');
	assert.equal(prNeedsAction(c('/dev-factory fix'), o), 'fix');
	assert.equal(prNeedsAction(c('Dev-Factory Fix: the date is wrong'), o), 'fix');
	assert.equal(prNeedsAction(c('thanks, looks fine'), o), null);
	assert.equal(prNeedsAction(c('please do not dev-factory fix this yet'), o), null, 'the phrase starts a line');
	assert.equal(prNeedsAction(c('dev-factory fix', { author: 'cursor[bot]' }), o), null, 'a bot never asks');
	assert.equal(prNeedsAction({ ...c('dev-factory fix'), headCommittedAt: '2026-10-15T12:00:00Z' }, o), null, 'answered by a later commit');
});

test('open Bugbot threads start a fix pass only when bugbot review is on', () => {
	const pr = { ...open, bugbotOpen: 2 };
	assert.equal(prNeedsAction(pr, { bugbot: true }), 'fix');
	assert.equal(prNeedsAction(pr, {}), null);
	assert.equal(prNeedsAction({ ...pr, bugbotOpen: 0 }, { bugbot: true }), null);
	assert.equal(prNeedsAction({ ...pr, state: 'MERGED' }, { bugbot: true }), 'advance');
});

test('a reviewed task is checked for done only when pr.doneOnMergeInto is set', async () => {
	const merged = { ...open, state: 'MERGED', reachedDone: true };
	const both = { ...cfg, pr: { ...cfg.pr, reviewedOnMergeInto: 'develop', doneOnMergeInto: 'main' } };
	const d = await decide({ cfg: both, deps: deps({ reviewed: [task('R', { state: 'reviewed' })] }, { R: merged }), state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /reached main/);
	assert.equal((await decide({ cfg, deps: deps({ reviewed: [task('R')] }, { R: merged }), state: null })).run, false);
});

test('prStateFor reads the base, comments, Bugbot threads and whether the merge reached the done branch', () => {
	const calls = [];
	let state = 'MERGED';
	const run = (args) => {
		calls.push(args.join(' '));
		if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify([{ number: 7, title: 'Add thing [GH-12]', state: 'MERGED' }]);
		if (args[0] === 'repo') return JSON.stringify({ owner: { login: 'o' }, name: 'r' });
		if (args[0] === 'pr') {
			return JSON.stringify({
				state,
				author: { login: 'fr' },
				baseRefName: 'develop',
				mergeCommit: { oid: 'abc123' },
				commits: [{ committedDate: 'x' }],
				reviews: [],
				comments: [{ author: { login: 'fr' }, createdAt: 'y', body: 'dev-factory fix it' }],
			});
		}
		if (args[0] === 'api' && args[1] === 'graphql') {
			const node = (resolved, login) => ({ isResolved: resolved, comments: { nodes: [{ author: { login } }] } });
			return JSON.stringify({
				data: {
					repository: {
						pullRequest: { reviewThreads: { nodes: [node(false, 'cursor[bot]'), node(true, 'cursor[bot]'), node(false, 'fr')] } },
					},
				},
			});
		}
		return 'behind';
	};
	const opts = { doneOn: 'main', bugbot: true, bugbotAuthor: 'cursor[bot]' };
	const pr = prStateFor('GH-12', run, opts);
	assert.equal(pr.baseRefName, 'develop');
	assert.equal(pr.comments[0].body, 'dev-factory fix it');
	assert.equal(pr.reachedDone, true);
	assert.equal(pr.bugbotOpen, 0, 'a merged PR has no threads to answer');
	state = 'OPEN';
	assert.equal(prStateFor('GH-12', run, opts).bugbotOpen, 1, 'one unresolved thread opened by the bot');
	state = 'MERGED';
	assert.ok(calls.some((c) => /compare\/main\.\.\.abc123/.test(c)));
	const quiet = prStateFor('GH-12', run);
	assert.equal(quiet.bugbotOpen, 0);
	assert.equal(quiet.reachedDone, false);
});

// ---- answers, fix requests on the ticket, and one decision ----
import { decisionFingerprint } from '../scripts/frontier.mjs';

const Q = '@jane\n\nWhich format?\n\n[dev-factory] blocked: question';
const cm = (body, id) => ({ id, body });
const withComments = (byState, prs, comments) => ({ ...deps(byState, prs), comments: async (key) => comments[key] ?? [] });
const asked = (extra = {}) => task('Q-1', { labels: ['dev-factory', 'factory-blocked', 'factory-question'], ...extra });
const lists = (byLabel, byState = {}) => ({
	list: async (f) => (f.label ? (byLabel[f.label] ?? []).filter((t) => !f.notStates?.includes(t.state)) : byState[f.states?.[0]] ?? []),
	prState: async () => null,
});

test('a person’s answer to a question the factory asked starts a session; a question still waiting does not', async () => {
	const base = lists({ 'factory-question': [asked()] });
	const waiting = await decide({ cfg, deps: { ...base, comments: async () => [cm(Q, 'q')] }, state: null });
	assert.equal(waiting.run, false);
	const answered = await decide({ cfg, deps: { ...base, comments: async () => [cm(Q, 'q'), cm('Use CSV', 'a1')] }, state: null });
	assert.equal(answered.run, true);
	assert.match(answered.reason, /1 answered question\(s\) \(Q-1\)/);
	assert.match(answered.fingerprint, /^v2:[0-9a-f]{40}$/);
	// a done task that still carries the label is not asked about
	const done = lists({ 'factory-question': [asked({ state: 'done' })] });
	assert.equal((await decide({ cfg, deps: { ...done, comments: async () => [cm(Q, 'q'), cm('Use CSV', 'a1')] }, state: null })).run, false);
	// withdrawn by the factory, or already taken up
	const cancelled = [cm(Q, 'q'), cm('Use CSV', 'a1'), cm('[dev-factory] blocked: factory', 'f')];
	assert.equal((await decide({ cfg, deps: { ...base, comments: async () => cancelled }, state: null })).run, false);
	const taken = [cm(Q, 'q'), cm('Use CSV', 'a1'), cm('[dev-factory] phase: resume started', 'p')];
	assert.equal((await decide({ cfg, deps: { ...base, comments: async () => taken }, state: null })).run, false);
	// a source whose comments cannot be read is no evidence of an answer
	assert.equal(
		(
			await decide({
				cfg,
				deps: {
					...base,
					comments: async () => {
						throw new Error('403');
					},
				},
				state: null,
			})
		).run,
		false,
	);
	assert.equal((await decide({ cfg, deps: base, state: null })).run, false, 'a source with no comments at all');
});

const assumedTask = (extra = {}) => task('C-1', { labels: ['dev-factory', 'factory-confirm'], state: 'inReview', ...extra });
const ASKED = 'Built on assumed criteria.\n\nDecision needed: confirm them\n\n[dev-factory] blocked: question';
const assumeCfg = { ...cfg, tasks: { ...cfg.tasks, missingCriteria: 'assume' } };

test('a reply on a task carrying the confirm label runs the session', async () => {
	const base = lists({ 'factory-confirm': [assumedTask()] });
	const d = await decide({
		cfg: assumeCfg,
		deps: { ...base, comments: async () => [cm(ASKED, 'q'), cm('Also handle the empty list', 'r1')] },
		state: null,
	});
	assert.equal(d.run, true);
	assert.match(d.reason, /1 answered question\(s\) \(C-1\)/);
	// the label in another case is still found
	const shouted = lists({ 'FACTORY-CONFIRM': [assumedTask()] });
	const upper = { ...assumeCfg, tasks: { ...assumeCfg.tasks, confirmLabel: 'FACTORY-CONFIRM' } };
	assert.equal(
		(await decide({ cfg: upper, deps: { ...shouted, comments: async () => [cm(ASKED, 'q'), cm('ok but', 'r1')] }, state: null })).run,
		true,
	);
	// a task with both the question and the confirm label counts once
	const both = assumedTask({ labels: ['dev-factory', 'factory-confirm', 'factory-blocked', 'factory-question'] });
	const twice = lists({ 'factory-confirm': [both], 'factory-question': [both] });
	const one = await decide({ cfg: assumeCfg, deps: { ...twice, comments: async () => [cm(ASKED, 'q'), cm('yes', 'r1')] }, state: null });
	assert.match(one.reason, /1 answered question\(s\) \(C-1\)/);
});

test("the factory's own comment on a confirm-labelled task is not a reply, and a done task is not read", async () => {
	const base = lists({ 'factory-confirm': [assumedTask()] });
	const own = [cm(ASKED, 'q'), cm('[dev-factory] phase: ship done run=1 head=abc', 'p')];
	assert.equal((await decide({ cfg: assumeCfg, deps: { ...base, comments: async () => own }, state: null })).run, false);
	const done = lists({ 'factory-confirm': [assumedTask({ state: 'done' })] });
	assert.equal(
		(await decide({ cfg: assumeCfg, deps: { ...done, comments: async () => [cm(ASKED, 'q'), cm('yes', 'r')] }, state: null })).run,
		false,
	);
});

test('with tasks.missingCriteria block (the default) the confirm label is never listed, as before', async () => {
	const labels = [];
	const base = lists({ 'factory-confirm': [assumedTask()] });
	const deps = {
		...base,
		list: async (f) => {
			if (f.label) labels.push(f.label);
			return base.list(f);
		},
		comments: async () => [cm(ASKED, 'q'), cm('yes', 'r')],
	};
	const d = await decide({ cfg, deps, state: null });
	assert.equal(d.run, false);
	assert.ok(!labels.includes('factory-confirm'), labels.join(','));
});

test('the same answer is not started twice within the repeat window, a new reply is, and so is the same one after the window', async () => {
	const base = lists({ 'factory-question': [asked()] });
	const make = (comments) => ({ ...base, comments: async () => comments });
	const first = await decide({ cfg, deps: make([cm(Q, 'q'), cm('Use CSV', 'a1')]), state: null });
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	const again = await decide({ cfg, deps: make([cm(Q, 'q'), cm('Use CSV', 'a1')]), state });
	assert.equal(again.run, false);
	assert.match(again.reason, /nothing new/);
	assert.equal((await decide({ cfg, deps: make([cm(Q, 'q'), cm('Use CSV', 'a1'), cm('and a header', 'a2')]), state })).run, true, 'a new reply');
	const old = { fingerprint: first.fingerprint, at: new Date(Date.now() - 48 * 3600_000).toISOString() };
	assert.equal((await decide({ cfg, deps: make([cm(Q, 'q'), cm('Use CSV', 'a1')]), state: old })).run, true, 'after the window');
});

test('a fix request written on the ticket starts a session while the PR is open, once, until the factory answers it', async () => {
	const open = { state: 'OPEN', author: 'bot', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
	const fix = [cm('looks fine', 'c0'), cm('dev-factory fix rename the helper', 'c1')];
	const d1 = await decide({ cfg, deps: withComments({ inReview: [task('R', { state: 'inReview' })] }, { R: open }, { R: fix }), state: null });
	assert.equal(d1.run, true);
	assert.match(d1.reason, /1 fix request\(s\) on the ticket \(R\)/);
	const state = { fingerprint: d1.fingerprint, at: new Date().toISOString() };
	assert.equal(
		(await decide({ cfg, deps: withComments({ inReview: [task('R')] }, { R: open }, { R: fix }), state })).run,
		false,
		'a pass that posted no marker is not repeated',
	);
	const closed = { ...open, state: 'CLOSED' };
	assert.equal(
		(await decide({ cfg, deps: withComments({ inReview: [task('R')] }, { R: closed }, { R: fix }), state: null })).run,
		false,
		'no open PR',
	);
	const answeredByFactory = [...fix, cm('[dev-factory] phase: fix round=1 started', 'c2')];
	assert.equal(
		(await decide({ cfg, deps: withComments({ inReview: [task('R')] }, { R: open }, { R: answeredByFactory }), state: null })).run,
		false,
	);
	const fixed = [cm('I fixed it', 'c1')];
	assert.equal(
		(await decide({ cfg, deps: withComments({ inReview: [task('R')] }, { R: open }, { R: fixed }), state: null })).run,
		false,
		'"fixed" is not the phrase',
	);
});

test('answers, fix requests and the ready queue are one decision, and the old fingerprint is still read', async () => {
	const queue = fingerprintOf([task('A')]);
	assert.equal(decisionFingerprint({ queue }), queue, 'nothing else: the queue’s own, which is what older versions stored');
	const a = decisionFingerprint({ queue, answers: [{ key: 'Q-1', ids: ['a1'] }] });
	const b = decisionFingerprint({ queue, answers: [{ key: 'Q-1', ids: ['a1', 'a2'] }] });
	const c2 = decisionFingerprint({ queue, fixes: [{ key: 'R', id: 'c1' }] });
	assert.equal(new Set([queue, a, b, c2]).size, 4);
	const c3 = decisionFingerprint({ queue, fixes: [{ key: 'R', id: 'c2' }] });
	assert.notEqual(c3, c2, 'a second fix request on the same ticket is a new decision');
	assert.equal(decisionFingerprint({ queue, answers: [{ key: 'Q-1', ids: ['a1'] }] }), a, 'stable');
	// an old state (queue fingerprint only) still holds the session back while the queue is unchanged
	const old = { fingerprint: queue, at: new Date().toISOString() };
	const same = await decide({ cfg, deps: deps({ ready: [task('A')] }), state: old });
	assert.equal(same.run, false);
	// ...and a new answer is a different decision, so it runs even though the queue is the one the old state knew
	const withAnswer = { ...lists({ 'factory-question': [asked()] }, { ready: [task('A')] }), comments: async () => [cm(Q, 'q'), cm('CSV', 'a1')] };
	const next = await decide({ cfg, deps: withAnswer, state: old });
	assert.equal(next.run, true);
	assert.match(next.reason, /1 answered question\(s\).*1 claimable task\(s\)/);
});

test('prStateFor takes the PR whose title ends in the key, preferring an open one', () => {
	const run = (list) => (args) =>
		args[1] === 'list'
			? JSON.stringify(list)
			: JSON.stringify({ state: 'OPEN', reviewDecision: null, author: { login: 'b' }, commits: [], reviews: [] });
	const calls = [];
	const pick = (list) => {
		let chosen;
		prStateFor('GH-1', (args) => (args[1] === 'view' ? ((chosen = args[2]), run(list)(args)) : run(list)(args)));
		return chosen;
	};
	void calls;
	assert.equal(
		pick([
			{ number: 5, title: 'Other [GH-12]', state: 'OPEN' },
			{ number: 6, title: 'Mine [GH-1]', state: 'OPEN' },
		]),
		'6',
		'GH-1 is not GH-12',
	);
	assert.equal(
		pick([
			{ number: 4, title: 'Old try [GH-1]', state: 'CLOSED' },
			{ number: 8, title: 'Retry [GH-1]', state: 'OPEN' },
		]),
		'8',
		'open first',
	);
	assert.equal(prStateFor('GH-1', run([{ number: 5, title: 'Mentions GH-1 in the middle', state: 'OPEN' }])), null);
});

// ---- stacked work: the fingerprint follows the blocker's state and head, and a stack step is not paid for forever ----
const stackOn = () => ({ ...load(), tasks: { ...load().tasks, unblockOnPr: true } });
const openPr = (head, extra = {}) => ({
	state: 'OPEN',
	number: 1,
	headRefName: 'task/a',
	headRefOid: head,
	baseRefName: 'develop',
	onOrigin: true,
	chain: ['task/a'],
	reviews: [],
	comments: [],
	...extra,
});
const stackedQueue = (pr, extra = {}) =>
	deps(
		{ ready: [task('B-2', { blockedBy: [{ key: 'A-1', done: false }] })], inReview: [task('A-1', { state: 'inReview' })], ...extra },
		pr === undefined ? {} : { 'A-1': pr },
	);

test('a stackable task whose blocker came back with a new head is claimable again within frontierRepeatHours', async () => {
	const first = await decide({ cfg: stackOn(), deps: stackedQueue(openPr('aaa')), state: null });
	assert.equal(first.run, true);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	const again = await decide({ cfg: stackOn(), deps: stackedQueue(openPr('aaa')), state });
	assert.equal(again.run, false, 'an unchanged blocker head stays skipped');
	const moved = await decide({ cfg: stackOn(), deps: stackedQueue(openPr('bbb')), state });
	assert.equal(moved.run, true, 'a new head is a new decision');
	assert.notEqual(moved.fingerprint, first.fingerprint);
});

test('a blocker with no head or a PR that cannot be read does not make the fingerprint change every pass', async () => {
	const noHead = await decide({ cfg: stackOn(), deps: stackedQueue(openPr(undefined)), state: null });
	assert.equal(noHead.run, true);
	const state = { fingerprint: noHead.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: stackOn(), deps: stackedQueue(openPr(undefined)), state })).run, false, 'a stable token');
	// the review loop reads the blocker's PR once; the stack check reads it again and fails
	let reads = 0;
	const unreadable = {
		...stackedQueue(openPr('aaa')),
		prState: async () => (reads++ ? Promise.reject(new Error('gh: 502')) : openPr('aaa')),
	};
	const out = await decide({ cfg: stackOn(), deps: unreadable, state: null });
	assert.equal(out.run, false, 'a blocker that cannot be read is not stacked on, and does not throw out of the preflight');
});

test('decisionFingerprint adds the stack rows only when there are any, and a changed token is a new decision', () => {
	const queue = fingerprintOf([task('A')]);
	assert.equal(decisionFingerprint({ queue, stacks: [] }), queue);
	const s1 = decisionFingerprint({ queue, stacks: [{ key: 'B', token: 'A-1:inReview:aaa' }] });
	const s2 = decisionFingerprint({ queue, stacks: [{ key: 'B', token: 'A-1:inReview:bbb' }] });
	assert.match(s1, /^v2:[0-9a-f]{40}$/);
	assert.notEqual(s1, s2);
	assert.equal(decisionFingerprint({ queue, stacks: [{ key: 'B', token: 'A-1:inReview:aaa' }] }), s1, 'stable');
});

test('an in-review stack step that already started a pass is not started again for the same head', async () => {
	const merged = (head) => ({
		...openPr(head, { number: 2, headRefName: 'task/b', baseRefName: 'task/a' }),
		author: 'bot',
		stack: { number: 1, branch: 'task/a', state: 'MERGED', baseRefName: 'develop', containsHead: true, containsMerge: false },
	});
	const queue = (head) => deps({ inReview: [task('B-2', { state: 'inReview' })] }, { 'B-2': merged(head) });
	const first = await decide({ cfg: stackOn(), deps: queue('h1'), state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /retarget/);
	assert.ok(first.fingerprint, 'the step is remembered');
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: stackOn(), deps: queue('h1'), state })).run, false, 'same head, inside the window');
	assert.equal((await decide({ cfg: stackOn(), deps: queue('h2'), state })).run, true, 'a new head');
	const later = Date.now() + 7 * 3600_000;
	assert.equal((await decide({ cfg: stackOn(), deps: queue('h1'), state, now: later })).run, true, 'after the window');
});

test('an approved stacked PR (state reviewed) whose blocker merged answers retarget', async () => {
	const pr = {
		...openPr('h1', { number: 2, headRefName: 'task/b', baseRefName: 'task/a' }),
		author: 'bot',
		stack: { number: 1, branch: 'task/a', state: 'MERGED', baseRefName: 'develop', containsHead: true, containsMerge: false },
	};
	const d = await decide({ cfg: stackOn(), deps: deps({ reviewed: [task('B-2', { state: 'reviewed' })] }, { 'B-2': pr }), state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /retarget/);
	const idle = await decide({
		cfg: stackOn(),
		deps: deps({ reviewed: [task('C-3', { state: 'reviewed' })] }, { 'C-3': openPr('h') }),
		state: null,
	});
	assert.equal(idle.run, false, 'a reviewed PR with nothing to do stays quiet');
});

// ---- a conflicting PR is a fix item, fingerprinted by head ----
const conflicting = (head = 'h1', extra = {}) => openPr(head, { author: 'bot', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', ...extra });
const keep = { keepUpToDate: true };

test('an open PR whose mergeable is CONFLICTING answers conflict', () => {
	assert.equal(prNeedsAction(conflicting(), keep), 'conflict');
});

test('mergeable UNKNOWN, MERGEABLE or missing is not a conflict', () => {
	for (const mergeable of ['UNKNOWN', 'MERGEABLE', undefined, null])
		assert.equal(prNeedsAction(conflicting('h1', { mergeable }), keep), null, String(mergeable));
});

test('with pr.keepUpToDate off a conflicting PR answers nothing, and the setting defaults to on', async () => {
	assert.equal(prNeedsAction(conflicting(), { keepUpToDate: false }), null);
	assert.equal(prNeedsAction(conflicting(), {}), null, 'a caller that passes nothing asks for nothing');
	assert.equal(load().pr.keepUpToDate, true);
	const off = { ...load(), pr: { ...load().pr, keepUpToDate: false } };
	const mk = (cfg) => decide({ cfg, deps: deps({ inReview: [task('R-1', { state: 'inReview' })] }, { 'R-1': conflicting() }), state: null });
	assert.equal((await mk(load())).run, true);
	assert.equal((await mk(off)).run, false);
});

test('a stacked PR with no stack step is not a conflict: the scheduler moves its base', () => {
	const stacked = conflicting('h1', {
		baseRefName: 'task/a',
		stack: { number: 1, branch: 'task/a', state: 'OPEN', baseRefName: 'develop', headRefOid: 'p1', containsHead: true, containsMerge: false },
	});
	assert.equal(prNeedsAction(stacked, keep), null);
});

test('a stacked PR already retargeted onto the live base is an ordinary conflict', () => {
	const retargeted = conflicting('h1', {
		baseRefName: 'develop',
		stack: { number: 1, branch: 'task/a', state: 'MERGED', baseRefName: 'develop', containsHead: true, containsMerge: true },
	});
	assert.equal(prNeedsAction(retargeted, keep), 'conflict');
});

test('an approved PR that starts to conflict answers conflict, not advance', () => {
	const approved = conflicting('h1', { reviewDecision: 'APPROVED' });
	assert.equal(prNeedsAction(approved, keep), 'conflict');
	assert.equal(prNeedsAction({ ...approved, mergeable: 'MERGEABLE' }, keep), 'advance');
});

test('an approval given before the head it would approve no longer counts: the PR is back in review', () => {
	const pr = { state: 'OPEN', author: 'bot', headCommittedAt: '2026-10-15T12:00:00Z', reviewDecision: 'APPROVED', comments: [] };
	const at = (submittedAt, author = 'fr') => ({ state: 'APPROVED', submittedAt, author });
	assert.equal(prNeedsAction({ ...pr, reviews: [at('2026-10-15T11:00:00Z')] }), null, 'approved before the new head');
	assert.equal(prNeedsAction({ ...pr, reviews: [at('2026-10-15T11:00:00Z'), at('2026-10-15T13:00:00Z', 'jo')] }), 'advance');
	assert.equal(prNeedsAction({ ...pr, reviews: [at('2026-10-15T13:00:00Z')] }), 'advance', 'approved at this head');
	// the factory's own approval is not a person's; no review list to read keeps what GitHub says
	assert.equal(prNeedsAction({ ...pr, reviews: [at('2026-10-15T13:00:00Z', 'bot')] }), 'advance');
	assert.equal(prNeedsAction({ ...pr, reviews: undefined }), 'advance');
});

test('reviewed tasks: one list of open PRs a pass, and only those with an open PR are read', async () => {
	const reviewed = [task('R-1', { state: 'reviewed' }), task('R-2', { state: 'reviewed' })];
	const mk = (openPrs) => {
		const read = [];
		const d = deps({ reviewed }, {});
		return {
			read,
			deps: { ...d, openPrs, prState: async (k) => (read.push(k), k === 'R-1' ? conflicting('h1') : null) },
		};
	};
	let listed = 0;
	const one = mk(async () => (listed++, [{ number: 1, title: 'Thing [R-1]' }]));
	const d = await decide({ cfg: load(), deps: one.deps, state: null });
	assert.deepEqual(one.read, ['R-1'], 'a long-merged R-2 is not read');
	assert.equal(listed, 1);
	assert.match(d.reason, /R-1 PR conflicts/);
	// a list that fails, or none at all, reads every reviewed task as before
	const failing = mk(async () => {
		throw new Error('gh down');
	});
	await decide({ cfg: load(), deps: failing.deps, state: null });
	assert.deepEqual(failing.read.sort(), ['R-1', 'R-2']);
	const none = mk(undefined);
	await decide({ cfg: load(), deps: none.deps, state: null });
	assert.deepEqual(none.read.sort(), ['R-1', 'R-2']);
	// with pr.doneOnMergeInto a merged PR matters too: every reviewed task is read
	const doneCfg = { ...load(), pr: { ...load().pr, doneOnMergeInto: 'main' } };
	const all = mk(async () => [{ number: 1, title: 'Thing [R-1]' }]);
	await decide({ cfg: doneCfg, deps: all.deps, state: null });
	assert.deepEqual(all.read.sort(), ['R-1', 'R-2']);
});

test('sourceDeps lists the open PRs with one gh call', async () => {
	const calls = [];
	const run = (args) => (calls.push(args.join(' ')), JSON.stringify([{ number: 3, title: 'X [A-1]' }]));
	const d = sourceDeps({ list: async () => [] }, { gh: run });
	assert.deepEqual(await d.openPrs(), [{ number: 3, title: 'X [A-1]' }]);
	assert.equal(calls.length, 1);
	assert.match(calls[0], /^pr list --state open --json number,title --limit \d+$/);
});

test('an approval is matched to the head by its commit, not by the clock', () => {
	const pr = { state: 'OPEN', author: 'bot', headRefOid: 'h2', headCommittedAt: '2026-10-15T12:00:00Z', reviewDecision: 'APPROVED', comments: [] };
	const at = (commit, submittedAt) => ({ state: 'APPROVED', submittedAt, author: 'fr', commit });
	// approved at h1, then h2 pushed with an older committer date (a rebase keeps it): still stale
	assert.equal(prNeedsAction({ ...pr, reviews: [at('h1', '2026-10-15T13:00:00Z')] }), null);
	// approved at h2 with a clock that says otherwise: it counts
	assert.equal(prNeedsAction({ ...pr, reviews: [at('h2', '2026-10-15T11:00:00Z')] }), 'advance');
});

test('prStateFor carries the commit each review was given at', () => {
	const run = (args) => {
		if (args[1] === 'list') return JSON.stringify([{ number: 4, title: 'Thing [APP-1]', state: 'OPEN' }]);
		if (args[1] === 'view')
			return JSON.stringify({
				number: 4,
				state: 'OPEN',
				headRefOid: 'h2',
				reviews: [{ state: 'APPROVED', submittedAt: '2026-10-15T13:00:00Z', author: { login: 'fr' }, commit: { oid: 'h1' } }],
				commits: [],
				comments: [],
			});
		throw new Error(`unexpected ${args.join(' ')}`);
	};
	assert.equal(prStateFor('APP-1', run).reviews[0].commit, 'h1');
});

test('a reviewed task whose open PR starts to conflict is a conflict row, fingerprinted by head', async () => {
	const pr = conflicting('h1', { reviewDecision: 'APPROVED' });
	const reviewed = (head) => deps({ reviewed: [task('R-9', { state: 'reviewed' })] }, { 'R-9': conflicting(head, { reviewDecision: 'APPROVED' }) });
	const d = await decide({ cfg: load(), deps: deps({ reviewed: [task('R-9', { state: 'reviewed' })] }, { 'R-9': pr }), state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /R-9 PR conflicts with its base branch/);
	const state = { fingerprint: d.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: load(), deps: reviewed('h1'), state })).run, false, 'the same head is not paid for twice');
	assert.equal((await decide({ cfg: load(), deps: reviewed('h2'), state })).run, true, 'a new head is a new item');
	const off = { ...load(), pr: { ...load().pr, keepUpToDate: false } };
	assert.equal((await decide({ cfg: off, deps: reviewed('h1'), state: null })).run, false, 'with keepUpToDate off it is a person’s');
});

test('a stack step outranks a conflict, and a merged PR is never a conflict', () => {
	const stacked = conflicting('h1', {
		stack: { number: 1, branch: 'task/a', state: 'MERGED', baseRefName: 'develop', containsHead: true, containsMerge: false },
	});
	assert.equal(prNeedsAction(stacked, keep), 'retarget');
	assert.equal(prNeedsAction({ ...conflicting(), state: 'MERGED' }, keep), 'advance');
	assert.equal(prNeedsAction({ ...conflicting(), state: 'CLOSED' }, keep), null);
});

test('a conflict answer is fingerprinted by head: one session per head, a new head or the window starts another', async () => {
	const queue = (head) => deps({ inReview: [task('R-1', { state: 'inReview' })] }, { 'R-1': conflicting(head) });
	const first = await decide({ cfg: load(), deps: queue('h1'), state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /R-1.*conflict/);
	assert.ok(first.fingerprint, 'the decision is remembered');
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: load(), deps: queue('h1'), state })).run, false, 'same head, inside the window');
	assert.equal((await decide({ cfg: load(), deps: queue('h2'), state })).run, true, 'a new head');
	assert.equal((await decide({ cfg: load(), deps: queue('h1'), state, now: Date.now() + 7 * 3600_000 })).run, true, 'after the window');
});

test('two conflicting PRs do not take turns: both are one decision', async () => {
	const both = deps(
		{ inReview: [task('R-1', { state: 'inReview' }), task('R-2', { state: 'inReview' })] },
		{ 'R-1': conflicting('h1'), 'R-2': conflicting('h2') },
	);
	const first = await decide({ cfg: load(), deps: both, state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /R-1/);
	assert.match(first.reason, /R-2/);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: load(), deps: both, state })).run, false, 'nothing moved: no second pass for the other PR');
});

test('a conflicting PR already tried does not hide a change request on another PR', async () => {
	const asked = openPr('h9', {
		author: 'bot',
		headCommittedAt: '2026-01-01T00:00:00Z',
		reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: '2999-01-01T00:00:00Z', author: 'fr' }],
	});
	const tried = await decide({
		cfg: load(),
		deps: deps({ inReview: [task('R-1', { state: 'inReview' })] }, { 'R-1': conflicting('h1') }),
		state: null,
	});
	const state = { fingerprint: tried.fingerprint, at: new Date().toISOString() };
	const d = await decide({
		cfg: load(),
		deps: deps(
			{ inReview: [task('R-1', { state: 'inReview' }), task('R-2', { state: 'inReview' })] },
			{ 'R-1': conflicting('h1'), 'R-2': asked },
		),
		state,
	});
	assert.equal(d.run, true);
	assert.match(d.reason, /R-2/);
});

test('prStateFor reads mergeable and mergeStateStatus', () => {
	const calls = [];
	const run = (args) => {
		calls.push(args);
		if (args[1] === 'list') return JSON.stringify([{ number: 7, title: 'x [K-1]', state: 'OPEN' }]);
		return JSON.stringify({ number: 7, state: 'OPEN', headRefOid: 'abc', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', body: '' });
	};
	const pr = prStateFor('K-1', run, {});
	assert.equal(pr.mergeable, 'CONFLICTING');
	assert.equal(pr.mergeStateStatus, 'DIRTY');
	const view = calls.find((a) => a[1] === 'view');
	assert.match(view[view.indexOf('--json') + 1], /mergeable,mergeStateStatus|mergeStateStatus.*mergeable|mergeable.*mergeStateStatus/);
});

// ---- one unreadable PR does not stop the preflight ----
const unreadable = (byState, prs, broken) => ({
	...deps(byState, prs),
	prState: async (key) => {
		if (broken.includes(key)) throw new Error('gh: HTTP 502');
		return prs[key] ?? null;
	},
});

test('a task whose PR cannot be read is skipped and the rest are still decided', async () => {
	const asked = openPr('h9', {
		author: 'bot',
		headCommittedAt: '2026-01-01T00:00:00Z',
		reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: '2999-01-01T00:00:00Z', author: 'fr' }],
	});
	const d = await decide({
		cfg: load(),
		deps: unreadable({ inReview: [task('R-1', { state: 'inReview' }), task('R-2', { state: 'inReview' })] }, { 'R-2': asked }, ['R-1']),
		state: null,
	});
	assert.equal(d.run, true);
	assert.match(d.reason, /R-2/);
	assert.match(d.reason, /1 PR unreadable \(R-1\)/);
	const ready = await decide({
		cfg: load(),
		deps: unreadable({ inReview: [task('R-1', { state: 'inReview' })], ready: [task('A-1')] }, {}, ['R-1']),
		state: null,
	});
	assert.equal(ready.run, true, 'a claimable task still runs');
	assert.match(ready.reason, /1 claimable task.*1 PR unreadable \(R-1\)/);
});

test('if nothing else needs a pass and a PR was unreadable, the pass does not start and the reason names it', async () => {
	const d = await decide({ cfg: load(), deps: unreadable({ inReview: [task('R-1', { state: 'inReview' })] }, {}, ['R-1']), state: null });
	assert.equal(d.run, false);
	assert.match(d.reason, /1 PR unreadable \(R-1\)/);
	const reviewed = await decide({
		cfg: { ...load(), pr: { ...load().pr, doneOnMergeInto: 'main' } },
		deps: unreadable({ reviewed: [task('V-1', { state: 'reviewed' })] }, {}, ['V-1']),
		state: null,
	});
	assert.equal(reviewed.run, false);
	assert.match(reviewed.reason, /1 PR unreadable \(V-1\)/);
});

// ---- the step token follows the blocker, every step is one decision, a reviewed PR may be unreadable ----
const restacking = (head, blockerHead, key = 'B-2') => ({
	...openPr(head, { number: 2, headRefName: `task/${key}`, baseRefName: 'task/a' }),
	author: 'bot',
	stack: { number: 1, branch: 'task/a', state: 'OPEN', baseRefName: 'develop', headRefOid: blockerHead, containsHead: false, containsMerge: false },
});

test('a restack step is started again when the blocker moves, even if the dependent has not', async () => {
	const queue = (blockerHead) => deps({ inReview: [task('B-2', { state: 'inReview' })] }, { 'B-2': restacking('h1', blockerHead) });
	const first = await decide({ cfg: stackOn(), deps: queue('p1'), state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /new commits/);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: stackOn(), deps: queue('p1'), state })).run, false, 'same blocker head');
	assert.equal((await decide({ cfg: stackOn(), deps: queue('p2'), state })).run, true, 'the blocker moved');
});

test('two stuck stack steps do not take turns: both are one decision', async () => {
	const both = deps(
		{ inReview: [task('B-2', { state: 'inReview' }), task('C-3', { state: 'inReview' })] },
		{ 'B-2': restacking('h1', 'p1', 'B-2'), 'C-3': restacking('h2', 'p1', 'C-3') },
	);
	const first = await decide({ cfg: stackOn(), deps: both, state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /B-2/);
	assert.match(first.reason, /C-3/);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: stackOn(), deps: both, state })).run, false, 'nothing moved: no second pass for the other step');
});

test('a stuck stack step and an unchanged ready queue looked at together are not run again', async () => {
	const mixed = deps({ ready: [task('A')], inReview: [task('B-2', { state: 'inReview' })] }, { 'B-2': restacking('h1', 'p1') });
	const first = await decide({ cfg: stackOn(), deps: mixed, state: null });
	assert.equal(first.run, true);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: stackOn(), deps: mixed, state })).run, false);
});

test('a reviewed PR that cannot be read does not throw out of the preflight', async () => {
	const d = deps({ reviewed: [task('C-3', { state: 'reviewed' })], ready: [task('A')] });
	d.prState = async () => {
		throw new Error('gh: 502');
	};
	const out = await decide({ cfg: stackOn(), deps: d, state: null });
	assert.equal(out.run, true, 'the ready task is still decided');
});

test('a reply on a notion task starts a pass', async () => {
	const ncfg = merge(load(), { tasks: { source: 'notion' }, sources: { notion: { databaseId: 'db1' } } });
	const page = {
		id: 'p5',
		last_edited_time: '2026-10-15T10:00:00Z',
		created_by: { id: 'u-c' },
		properties: {
			Name: { title: [{ plain_text: 'Export' }] },
			Status: { status: { name: 'Ready' } },
			Tags: { multi_select: ['dev-factory', 'factory-blocked', 'factory-question'].map((name) => ({ name })) },
			ID: { unique_id: { prefix: 'TASK', number: 5 } },
		},
	};
	const thread = [{ id: 'q', created_time: '2026-10-15T10:00:00Z', created_by: { id: 'u-bot' }, rich_text: [{ plain_text: Q }] }];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		const respond = (j) => ({ ok: true, status: 200, json: async () => j });
		if (u.pathname === '/v1/databases/db1') return respond({ properties: { Status: { type: 'status' } } });
		if (u.pathname === '/v1/databases/db1/query') {
			// the database answers the query's tag exclusion (a blocked page is not ready); the rest is matched by the source
			const not = (JSON.parse(init.body).filter.and ?? []).map((c) => c.multi_select?.does_not_contain).filter(Boolean);
			const tags = page.properties.Tags.multi_select.map((t) => t.name);
			return respond({ results: not.some((n) => tags.includes(n)) ? [] : [page] });
		}
		if (u.pathname === '/v1/comments') return respond({ results: thread, has_more: false });
		throw new Error(url);
	};
	// the deps are built the way the preflight builds them, from the configured source
	const deps = sourceDeps(notionSource(ncfg, { env: { NOTION_TOKEN: 's' }, fetchImpl }), { prState: async () => null });
	const waiting = await decide({ cfg: ncfg, deps, state: null });
	assert.equal(waiting.run, false, waiting.reason);
	thread.push({ id: 'a1', created_time: '2026-10-15T11:00:00Z', created_by: { id: 'u-p' }, rich_text: [{ plain_text: 'Use CSV' }] });
	const d = await decide({ cfg: ncfg, deps, state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /answered question\(s\) \(TASK-5\)/);
});

test('a pass reads each task’s comments once, and names the tasks whose comments it could not read without changing the fingerprint', async () => {
	const open = { state: 'OPEN', author: 'bot', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
	const both = task('R', { state: 'inReview', labels: ['dev-factory', 'factory-blocked', 'factory-question'] });
	const reads = [];
	const d = {
		list: async (f) =>
			f.label === 'factory-question' ? [both] : f.states?.[0] === 'inReview' ? [both] : f.states?.[0] === 'ready' ? [task('A-1')] : [],
		prState: async () => open,
		comments: async (key) => (reads.push(key), [cm(Q, 'q')]),
	};
	const ok = await decide({ cfg, deps: d, state: null });
	assert.deepEqual(reads, ['R'], 'in review with an open PR and waiting on a question: read once');
	const failing = await decide({
		cfg,
		deps: {
			...d,
			comments: async () => {
				throw new Error('403');
			},
		},
		state: null,
	});
	assert.equal(failing.run, ok.run);
	assert.equal(failing.fingerprint, ok.fingerprint, 'a read that failed is not part of the decision');
	assert.match(failing.reason, /comments unreadable for 1 task\(s\) \(R\)/);
	assert.doesNotMatch(ok.reason, /comments unreadable/);
});

// ---- a failing CI check is a fix item (review.fixFailedChecks), one pass per failing head ----
const run_ = (name, status, conclusion) => ({
	__typename: 'CheckRun',
	name,
	status,
	conclusion,
	detailsUrl: `https://example.test/actions/runs/11/job/${name}`,
});
const ctx_ = (context, state) => ({ __typename: 'StatusContext', context, state, targetUrl: `https://ci.example.test/${context}` });
const failingPr = (head = 'h1', extra = {}) =>
	openPr(head, {
		author: 'bot',
		headCommittedAt: '2026-01-01T00:00:00Z',
		checks: checksOf([run_('test', 'COMPLETED', 'FAILURE'), run_('lint', 'COMPLETED', 'SUCCESS')]),
		...extra,
	});
const ci = { fixFailedChecks: true, keepUpToDate: true };
const ciCfg = () => merge(load(), { review: { fixFailedChecks: true } });

test('checksOf: failures, timeouts, cancellations and failed status contexts fail; neutral, skipped and success do not; unfinished is pending', () => {
	const c = checksOf([
		run_('a', 'COMPLETED', 'FAILURE'),
		run_('b', 'COMPLETED', 'TIMED_OUT'),
		run_('c', 'COMPLETED', 'CANCELLED'),
		run_('d', 'COMPLETED', 'ACTION_REQUIRED'),
		run_('e', 'COMPLETED', 'STARTUP_FAILURE'),
		run_('f', 'COMPLETED', 'NEUTRAL'),
		run_('g', 'COMPLETED', 'SKIPPED'),
		run_('h', 'COMPLETED', 'SUCCESS'),
		run_('i', 'IN_PROGRESS', null),
		run_('j', 'QUEUED', null),
		ctx_('k', 'FAILURE'),
		ctx_('l', 'ERROR'),
		ctx_('m', 'SUCCESS'),
		ctx_('n', 'PENDING'),
	]);
	assert.deepEqual(
		c.failing.map((f) => f.name),
		['a', 'b', 'c', 'd', 'e', 'k', 'l'],
	);
	assert.equal(c.pending, 3);
	assert.equal(c.failing[0].conclusion, 'FAILURE');
	assert.match(c.failing[0].url, /actions\/runs\/11/);
	assert.equal(c.failing.find((f) => f.name === 'l').url, 'https://ci.example.test/l');
	assert.deepEqual(checksOf(null), { failing: [], pending: 0 });
	assert.deepEqual(checksOf([]), { failing: [], pending: 0 });
});

test('a failing check on an open PR answers ci when fixFailedChecks is on', () => {
	assert.equal(prNeedsAction(failingPr(), ci), 'ci');
});

test('off, a failing check answers nothing, and the setting defaults to off', async () => {
	assert.equal(prNeedsAction(failingPr(), { keepUpToDate: true }), null);
	assert.equal(prNeedsAction(failingPr(), {}), null);
	assert.equal(load().review.fixFailedChecks, false);
	assert.equal(load().caps.maxCiFixRounds, 2);
	const d = await decide({ cfg: load(), deps: deps({ inReview: [task('R-1', { state: 'inReview' })] }, { 'R-1': failingPr() }), state: null });
	assert.equal(d.run, false, 'with the default settings a failing check starts nothing, as before');
	assert.equal(d.ciHeads, undefined);
});

test('a pending check waits, even beside a failing one', () => {
	const waiting = failingPr('h1', { checks: checksOf([run_('test', 'COMPLETED', 'FAILURE'), run_('e2e', 'IN_PROGRESS', null)]) });
	assert.equal(prNeedsAction(waiting, ci), null);
});

test('NEUTRAL and SKIPPED are not failures', () => {
	const fine = failingPr('h1', {
		checks: checksOf([run_('a', 'COMPLETED', 'NEUTRAL'), run_('b', 'COMPLETED', 'SKIPPED'), run_('c', 'COMPLETED', 'SUCCESS')]),
	});
	assert.equal(prNeedsAction(fine, ci), null);
	assert.equal(prNeedsAction(failingPr('h1', { checks: undefined }), ci), null, 'no checks read is not a failure');
});

test('review feedback, a conflict and a stack step outrank ci; a merged or closed PR is never ci', () => {
	const asked = failingPr('h1', { reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: '2999-01-01T00:00:00Z', author: 'fr' }] });
	assert.equal(prNeedsAction(asked, ci), 'fix');
	assert.equal(prNeedsAction(failingPr('h1', { mergeable: 'CONFLICTING' }), ci), 'conflict');
	const stacked = failingPr('h1', { stack: { number: 9, branch: 'task/b', state: 'MERGED', baseRefName: 'develop', containsMerge: false } });
	assert.equal(prNeedsAction(stacked, ci), 'retarget');
	assert.equal(prNeedsAction(failingPr('h1', { state: 'CLOSED' }), ci), null);
	assert.equal(prNeedsAction(failingPr('h1', { state: 'MERGED' }), ci), 'advance');
});

test('the same failing head is not started twice, even after the repeat window, and a new head is', async () => {
	const queue = (head) => deps({ inReview: [task('R-1', { state: 'inReview' })] }, { 'R-1': failingPr(head) });
	const first = await decide({ cfg: ciCfg(), deps: queue('h1'), state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /R-1 PR has failing checks/);
	assert.deepEqual(first.ciHeads, ['R-1|h1']);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString(), ciHeads: first.ciHeads };
	assert.equal((await decide({ cfg: ciCfg(), deps: queue('h1'), state })).run, false, 'same head, inside the window');
	const later = await decide({ cfg: ciCfg(), deps: queue('h1'), state, now: Date.now() + 7 * 3600_000 });
	assert.equal(later.run, false, 'one fix pass per failing head: the window does not start another');
	const next = await decide({ cfg: ciCfg(), deps: queue('h2'), state });
	assert.equal(next.run, true, 'a new head');
	assert.deepEqual(next.ciHeads, ['R-1|h2']);
});

test('a head already tried does not hide another PR, and stays remembered while it still fails', async () => {
	const state = { fingerprint: 'x', at: new Date().toISOString(), ciHeads: ['R-1|h1'] };
	const d = await decide({
		cfg: ciCfg(),
		deps: deps(
			{ inReview: [task('R-1', { state: 'inReview' }), task('R-2', { state: 'inReview' })] },
			{ 'R-1': failingPr('h1'), 'R-2': failingPr('h7') },
		),
		state,
	});
	assert.equal(d.run, true);
	assert.match(d.reason, /R-2/);
	assert.doesNotMatch(d.reason, /R-1/);
	assert.deepEqual(d.ciHeads, ['R-1|h1', 'R-2|h7']);
});

test('the heads tried go with the pending fingerprint and are kept only once the session ends cleanly', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ci-'));
	savePending(dir, 'v2:abc', new Date(), { ciHeads: ['R-1|h1'] });
	assert.equal(commitPending(dir), true);
	const kept = JSON.parse(fs.readFileSync(path.join(dir, 'frontier.json'), 'utf8'));
	assert.deepEqual(kept.ciHeads, ['R-1|h1']);
	savePending(dir, 'v2:def');
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'frontier.pending.json'), 'utf8')).ciHeads, undefined, 'no heads, the old shape');
});

test('prStateFor reads the check rollup and returns checks', () => {
	const calls = [];
	const run = (args) => {
		calls.push(args);
		if (args[1] === 'list') return JSON.stringify([{ number: 7, title: 'x [K-1]', state: 'OPEN' }]);
		return JSON.stringify({ number: 7, state: 'OPEN', headRefOid: 'abc', body: '', statusCheckRollup: [run_('test', 'COMPLETED', 'FAILURE')] });
	};
	const pr = prStateFor('K-1', run, {});
	assert.equal(pr.checks.failing.length, 1);
	assert.equal(pr.checks.pending, 0);
	const view = calls.find((a) => a[1] === 'view');
	assert.match(view[view.indexOf('--json') + 1], /statusCheckRollup/);
});

// ---- tasks.stackOnAnyPr: a person's open PR that names the blocker ----
test('matchesTask: [KEY] in the title or a closing keyword in the body; a branch or a bare mention is not enough', () => {
	const m = (pr, key = 'APP-1') => matchesTask({ title: '', headRefName: '', body: '', ...pr }, key);
	assert.equal(m({ title: 'Add export [APP-1]' }), true);
	assert.equal(m({ title: '[app-1] Rework billing' }), true, '[KEY] anywhere in the title, case-insensitive');
	assert.equal(m({ title: 'Rework billing', body: 'Some text.\n\nCloses APP-1' }), true, 'a closing keyword in the body');
	assert.equal(m({ body: 'fixes: app-1' }), true);
	assert.equal(m({ body: 'resolved APP-1.' }), true);
	assert.equal(m({ headRefName: 'jo/APP-1-billing' }), false, 'a branch name alone does not match');
	assert.equal(m({ title: 'APP-1: rework billing' }), false, 'a bare mention in the title does not match');
	assert.equal(m({ body: 'see APP-1 for context' }), false, 'a mention in the body is not enough');
	assert.equal(m({ title: 'Add export [APP-12]' }), false, 'APP-1 does not match a PR for APP-12');
	assert.equal(m({ body: 'Closes APP-12' }), false);
	assert.equal(m({ title: 'Billing work [OTHER-7]', body: 'Closes APP-1' }), false, "a title ending in another task's [KEY] is that task's PR");
	assert.equal(m({ title: 'Billing [APP-1] [OTHER-7]' }), false);
	assert.equal(m({ body: 'Fixes #12' }, 'GH-12'), true, 'a GitHub issue key is closed by #N');
	assert.equal(m({ body: 'Fixes #123' }, 'GH-12'), false);
	assert.equal(m({ body: 'Fixes #12' }, 'APP-12'), false, 'only a GitHub key reads #N');
	assert.equal(m({}, ''), false);
});

const personPr = (n, extra = {}) => ({
	number: n,
	title: 'Rework billing',
	headRefName: 'jo/billing',
	body: 'Closes APP-1',
	isCrossRepository: false,
	state: 'OPEN',
	...extra,
});
const ghFor = (open, own = []) => {
	const calls = [];
	const run = (args) => {
		calls.push(args.join(' '));
		if (args[1] === 'list' && args.includes('--search')) return JSON.stringify(own);
		if (args[1] === 'list') return JSON.stringify(open);
		if (args[1] === 'view') {
			const n = Number(args[2]);
			const p = [...open, ...own].find((x) => x.number === n);
			return JSON.stringify({
				...p,
				author: { login: 'jo' },
				commits: [],
				reviews: [],
				comments: [],
				baseRefName: 'develop',
				headRefOid: `oid${n}`,
			});
		}
		throw new Error(args.join(' '));
	};
	return { run, calls };
};

test("with anyPr, prStateFor finds a person's open PR that closes the key; off, only the [KEY] title suffix matches", () => {
	const { run, calls } = ghFor([personPr(8)]);
	const pr = prStateFor('APP-1', run, { anyPr: true });
	assert.equal(pr.number, 8);
	assert.equal(pr.headRefName, 'jo/billing');
	assert.equal(pr.onOrigin, true);
	assert.equal(pr.own, false, 'marked as not the factory’s');
	assert.equal(prStateFor('APP-1', ghFor([personPr(8)]).run), null, 'off: not found');
	assert.equal(prStateFor('APP-1', ghFor([personPr(8)]).run, { anyPr: false }), null);
	assert.ok(!calls.some((c) => /pr (edit|merge|ready|close)/.test(c)), 'only reads');
});

test('with anyPr the factory’s own [KEY] PR still wins, and APP-1 does not take a PR for APP-12', () => {
	const own = [{ number: 3, title: 'Blocker [APP-1]', state: 'OPEN', headRefName: 'task/APP-1-x', body: '' }];
	assert.equal(prStateFor('APP-1', ghFor([personPr(8)], own).run, { anyPr: true }).number, 3);
	assert.equal(prStateFor('APP-1', ghFor([personPr(9, { body: 'Closes APP-12' })]).run, { anyPr: true }), null);
});

test('more than one open PR naming the blocker is ambiguous: the task waits, with the PRs named', () => {
	const { run, calls } = ghFor([personPr(8), personPr(9, { title: 'Billing, part two [APP-1]' })]);
	const pr = prStateFor('APP-1', run, { anyPr: true });
	assert.deepEqual(pr.ambiguous, [8, 9]);
	assert.notEqual(pr.state, 'OPEN');
	assert.ok(!calls.some((c) => c.startsWith('pr view')), 'neither is read further');
	const plan = planStack({
		blockers: [{ key: 'APP-1', done: false, taskState: 'inProgress', pr }],
		text: 'Blocked by: APP-1',
		enabled: true,
		anyPr: true,
	});
	assert.equal(plan.action, 'wait');
	assert.match(plan.reason, /APP-1 has more than one open PR naming it \(#8, #9\)/);
});

test('a cross-repository PR never matches, a closed one is not looked at, and the open list is read once per preflight', () => {
	assert.equal(prStateFor('APP-1', ghFor([personPr(8, { isCrossRepository: true })]).run, { anyPr: true }), null);
	const { run, calls } = ghFor([personPr(8), personPr(9, { body: 'Fixes APP-2' })]);
	const openPrCache = {};
	prStateFor('APP-1', run, { anyPr: true, openPrCache });
	prStateFor('APP-2', run, { anyPr: true, openPrCache });
	const lists = calls.filter((c) => c.startsWith('pr list') && !c.includes('--search'));
	assert.equal(lists.length, 1, 'one gh pr list for every blocker');
	assert.match(lists[0], /--state open/);
});

test('a PR that is not the factory’s own answers no action, whatever it shows', () => {
	const person = openPr('h1', {
		own: false,
		mergeable: 'CONFLICTING',
		reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: '2999-01-01T00:00:00Z', author: 'fr' }],
		checks: { failing: [{ name: 't' }], pending: 0 },
	});
	assert.equal(prNeedsAction(person, { keepUpToDate: true, fixFailedChecks: true }), null);
	assert.equal(prNeedsAction({ ...person, own: true }, { keepUpToDate: true, fixFailedChecks: true }), 'conflict');
});

test('with stackOnAnyPr a blocker still ready is not stacked on: the factory would claim it itself', async () => {
	const anyCfg = merge(load(), { tasks: { unblockOnPr: true, stackOnAnyPr: true } });
	const human = { number: 8, state: 'OPEN', headRefName: 'jo/billing', headRefOid: 'h1', onOrigin: true, chain: ['jo/billing'], own: false };
	const d = {
		list: async ({ states }) =>
			states?.[0] === 'ready'
				? [task('A-1', { blockedBy: [{ key: 'Z-1', done: false }] }), task('B-1', { blockedBy: [{ key: 'A-1', done: false }] })]
				: [],
		prState: async (key) => (key === 'A-1' ? human : null),
	};
	const r = await decide({ cfg: anyCfg, deps: d, state: null });
	assert.equal(r.run, false, 'B-1 waits: its blocker A-1 is ready');
	assert.equal(
		planStack({ blockers: [{ key: 'A-1', done: false, taskState: 'ready', pr: human }], text: 'Blocked by: A-1', enabled: true, anyPr: true })
			.reason,
		'A-1 is ready: the factory would build it itself, so it is not stacked on',
	);
});

test('a fix request on the ticket is not hidden by a failing head already tried', async () => {
	const ciCfg = merge(load(), { review: { fixFailedChecks: true } });
	const failing = openPr('h1', { author: 'bot', headCommittedAt: '2026-01-01T00:00:00Z', checks: { failing: [{ name: 't' }], pending: 0 } });
	const d = {
		list: async ({ states }) => (states?.[0] === 'inReview' ? [task('R-1', { state: 'inReview' })] : []),
		prState: async () => failing,
		comments: async () => [{ id: 'c1', author: 'fr', created: '2026-02-01T00:00:00Z', body: 'dev-factory fix rename the helper' }],
	};
	const state = { fingerprint: 'x', at: new Date().toISOString(), ciHeads: ['R-1|h1'] };
	const r = await decide({ cfg: ciCfg, deps: d, state });
	assert.equal(r.run, true);
	assert.match(r.reason, /1 fix request\(s\) on the ticket \(R-1\)/);
});

test('preflight with stackOnAnyPr: a task blocked by an inProgress task with a person’s open PR is claimable', async () => {
	const anyCfg = merge(load(), { tasks: { unblockOnPr: true, stackOnAnyPr: true } });
	const seen = [];
	const human = {
		number: 8,
		state: 'OPEN',
		headRefName: 'jo/A-1-billing',
		headRefOid: 'h1',
		onOrigin: true,
		chain: ['jo/A-1-billing'],
		own: false,
	};
	const d = {
		list: async ({ states }) =>
			states?.[0] === 'ready'
				? [task('B-1', { blockedBy: [{ key: 'A-1', done: false }] })]
				: states?.[0] === 'inReview'
					? [task('R-1', { state: 'inReview' })]
					: [],
		prState: async (key, o) => {
			seen.push([key, o?.anyPr === true]);
			return key === 'A-1' ? human : null;
		},
	};
	const r = await decide({ cfg: anyCfg, deps: d, state: null });
	assert.equal(r.run, true);
	assert.match(r.reason, /1 claimable/);
	assert.deepEqual(
		seen.filter(([k]) => k === 'R-1'),
		[['R-1', false]],
		'a task in review has its own PR read without anyPr: the factory never acts on a PR it only stacks on',
	);
	assert.ok(seen.some(([k, any]) => k === 'A-1' && any));
	// off: the same blocker keeps the task waiting
	const off = await decide({ cfg: merge(load(), { tasks: { unblockOnPr: true } }), deps: d, state: null });
	assert.equal(off.run, false);
});

test('preflight with stackOnAnyPr: an unreadable person’s PR keeps the fingerprint stable and the task waiting', async () => {
	const anyCfg = merge(load(), { tasks: { unblockOnPr: true, stackOnAnyPr: true } });
	const d = {
		list: async ({ states }) => (states?.[0] === 'ready' ? [task('B-1', { blockedBy: [{ key: 'A-1', done: false }] }), task('C-1')] : []),
		prState: async () => {
			throw new Error('gh: HTTP 502');
		},
	};
	const a = await decide({ cfg: anyCfg, deps: d, state: null });
	const b = await decide({ cfg: anyCfg, deps: d, state: null });
	assert.equal(a.run, true, 'the other task is still claimable');
	assert.match(a.reason, /1 claimable/);
	assert.equal(a.fingerprint, b.fingerprint);
	const state = { fingerprint: a.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: anyCfg, deps: d, state })).run, false, 'nothing new: no second pass');
});

// ---- autoMerge.enabled: a PR the scheduler could merge starts a pass (it marks the draft ready, a later pass merges) ----
const amCfg = (extra = {}) => merge(load(), { autoMerge: { enabled: true, ...extra } });
const mergeablePr = (head = 'h1', extra = {}) =>
	openPr(head, {
		author: 'bot',
		isDraft: true,
		mergeable: 'MERGEABLE',
		mergeStateStatus: 'DRAFT',
		additions: 10,
		deletions: 2,
		labels: [],
		...extra,
	});
const amQueue = (pr, state = 'inReview', taskExtra = {}) => deps({ [state]: [task('AM-1', { state, ...taskExtra })] }, { 'AM-1': pr });

test('with autoMerge on, a clean draft PR in review starts a pass; the draft made ready starts the second', async () => {
	const first = await decide({ cfg: amCfg(), deps: amQueue(mergeablePr()), state: null });
	assert.equal(first.run, true);
	assert.match(first.reason, /AM-1/);
	assert.match(first.reason, /auto-merge/);
	const state = { fingerprint: first.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: amCfg(), deps: amQueue(mergeablePr()), state })).run, false, 'refused or unchanged: not again');
	const ready = mergeablePr('h1', { isDraft: false, mergeStateStatus: 'CLEAN' });
	const second = await decide({ cfg: amCfg(), deps: amQueue(ready), state });
	assert.equal(second.run, true, 'the draft->ready change is a new decision');
	const after = { fingerprint: second.fingerprint, at: new Date().toISOString() };
	assert.equal((await decide({ cfg: amCfg(), deps: amQueue(ready), state: after })).run, false);
	assert.equal((await decide({ cfg: amCfg(), deps: amQueue(mergeablePr('h2')), state: after })).run, true, 'a new head');
	assert.equal((await decide({ cfg: amCfg(), deps: amQueue(ready), state: after, now: Date.now() + 7 * 3600_000 })).run, true, 'after the window');
});

test('with autoMerge on, a reviewed task whose clean PR could merge starts a pass', async () => {
	const d = await decide({ cfg: amCfg(), deps: amQueue(mergeablePr('h1', { reviewDecision: 'APPROVED' }), 'reviewed'), state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /AM-1/);
});

test('with autoMerge off, a clean PR in review or reviewed starts nothing, as before', async () => {
	assert.equal((await decide({ cfg: load(), deps: amQueue(mergeablePr()), state: null })).run, false);
	assert.equal((await decide({ cfg: load(), deps: amQueue(mergeablePr(), 'reviewed'), state: null })).run, false);
});

test('a PR auto-merge could not take does not start a pass', async () => {
	const no = async (pr, taskExtra, cfg = amCfg()) => (await decide({ cfg, deps: amQueue(pr, 'inReview', taskExtra), state: null })).run;
	assert.equal(await no(mergeablePr('h1', { isDraft: false, mergeStateStatus: 'BLOCKED' })), false, 'not CLEAN');
	assert.equal(await no(mergeablePr('h1', { isDraft: false, mergeStateStatus: 'UNKNOWN' })), false, 'not CLEAN yet');
	assert.equal(await no(mergeablePr('h1', { additions: 400 })), false, 'too large and not labelled');
	assert.equal(await no(mergeablePr('h1', { additions: 400 }), { labels: ['dev-factory', 'auto-merge'] }), true, 'labelled task');
	assert.equal(await no(mergeablePr('h1', { additions: 400, labels: [{ name: 'auto-merge' }] })), true, 'labelled PR');
	assert.equal(await no(mergeablePr('h1', { reviewDecision: 'CHANGES_REQUESTED' })), false, 'changes requested');
	assert.equal(await no(mergeablePr('h1', { headRefName: 'ai-tooling/x' })), false, "the factory's own branch");
	assert.equal(await no(mergeablePr('h1', { own: false })), false, 'not the factory’s PR');
	assert.equal(await no(mergeablePr('h1'), { labels: ['dev-factory', load().tasks.blockedLabel] }), false, 'parked');
	assert.equal(await no(mergeablePr('h1', { state: 'CLOSED' })), false, 'not open');
	const stacked = mergeablePr('h1', {
		baseRefName: 'task/b',
		stack: { number: 2, branch: 'task/b', state: 'OPEN', baseRefName: 'develop', headRefOid: 'b1', containsHead: true, containsMerge: false },
	});
	assert.equal(await no(stacked), false, 'stacked on an unmerged blocker');
});

test('prStateFor reads isDraft, the size and the PR labels', () => {
	const calls = [];
	const run = (args) => {
		calls.push(args);
		if (args[1] === 'list') return JSON.stringify([{ number: 7, title: 'x [K-1]', state: 'OPEN' }]);
		return JSON.stringify({
			number: 7,
			state: 'OPEN',
			headRefOid: 'abc',
			isDraft: true,
			additions: 3,
			deletions: 4,
			labels: [{ name: 'a' }],
			body: '',
		});
	};
	const pr = prStateFor('K-1', run, {});
	assert.equal(pr.isDraft, true);
	assert.equal(pr.additions, 3);
	assert.equal(pr.deletions, 4);
	assert.deepEqual(pr.labels, ['a']);
	const view = calls.find((a) => a[1] === 'view');
	for (const f of ['isDraft', 'additions', 'deletions', 'labels']) assert.ok(view[view.indexOf('--json') + 1].split(',').includes(f), f);
});
