import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXIT, changedLines, decide, mergeArgs, scope, sizeBound } from '../scripts/automerge-lib.mjs';

const cfg = {
	autoMerge: { enabled: true, label: 'auto-merge', maxSize: 'small', method: 'squash' },
	pr: { sizeLabels: { small: 100, medium: 500, large: null } },
	tasks: { blockedLabel: 'factory-blocked', questionLabel: 'factory-question' },
};

// An all-eligible, non-draft, CLEAN, 40-line PR. Each test changes the one thing it is about.
const base = (over = {}) => ({
	cfg,
	labels: [],
	pr: {
		state: 'OPEN',
		isDraft: false,
		headRefOid: 'abc123',
		headRefName: 'task/APP-1-x',
		baseRefName: 'main',
		mergeStateStatus: 'CLEAN',
		reviewDecision: '',
		additions: 30,
		deletions: 10,
		body: '',
	},
	verified: true,
	review: { clean: true, triggered: [] },
	bugbot: { unresolved: 0, pending: false },
	readiedHead: null,
	behindBase: false,
	...over,
});
const withPr = (pr, over = {}) => base({ pr: { ...base().pr, ...pr }, ...over });
const withCfg = (autoMerge) => ({ ...cfg, autoMerge: { ...cfg.autoMerge, ...autoMerge } });

test('changedLines adds additions and deletions, and a missing field counts as 0', () => {
	assert.equal(changedLines({ additions: 30, deletions: 10 }), 40);
	assert.equal(changedLines({ additions: 7 }), 7);
	assert.equal(changedLines({}), 0);
	assert.equal(changedLines(undefined), 0);
});

test('sizeBound reads the configured size label; a bound below 1 means nothing is small', () => {
	assert.equal(sizeBound(cfg), 100);
	assert.equal(sizeBound(withPr({}, { cfg: withCfg({ maxSize: 'medium' }) }).cfg), 500);
	assert.equal(sizeBound({ ...cfg, pr: { sizeLabels: { small: 0 } } }), 0);
	assert.equal(sizeBound({ ...cfg, pr: { sizeLabels: { small: -5 } } }), 0);
	assert.equal(sizeBound({ ...cfg, pr: { sizeLabels: { small: null } } }), 0);
});

test('off when disabled, even for a small PR that carries the label', () => {
	const r = decide(base({ cfg: withCfg({ enabled: false }), labels: ['auto-merge'] }));
	assert.equal(r.action, 'off');
	assert.equal(r.via, null);
	assert.deepEqual(r.reasons, []);
});

test('a small PR with no label merges, via small', () => {
	const r = decide(base());
	assert.equal(r.action, 'merge');
	assert.equal(r.via, 'small');
	assert.deepEqual(r.reasons, []);
});

test('a 5,000-line PR with no label is off: it is a PR for a person, not a refusal', () => {
	const r = decide(withPr({ additions: 4000, deletions: 1000 }));
	assert.equal(r.action, 'off');
	assert.equal(r.via, null);
	assert.deepEqual(r.reasons, []);
});

test('the label authorises a larger PR, compared case-insensitively and trimmed', () => {
	for (const labels of [['Auto-Merge'], [' auto-merge ', 'x']]) {
		const r = decide(withPr({ additions: 4000, deletions: 1000 }, { labels }));
		assert.equal(r.action, 'merge');
		assert.equal(r.via, 'label');
		assert.ok(r.notes.includes('labelled task, 5000 changed lines'), r.notes.join('|'));
	}
});

test('the label wins when the PR is also small, and then there is no size note', () => {
	const r = decide(base({ labels: ['auto-merge'] }));
	assert.equal(r.action, 'merge');
	assert.equal(r.via, 'label');
	assert.deepEqual(r.notes, []);
});

test('a configured label is compared the same way', () => {
	const r = decide(withPr({ additions: 900 }, { cfg: withCfg({ label: ' Ship-It ' }), labels: ['ship-it'] }));
	assert.equal(r.action, 'merge');
	assert.equal(r.via, 'label');
});

test('the blocked and the question label refuse, case-insensitively', () => {
	for (const label of ['factory-blocked', 'factory-question', 'Factory-Blocked']) {
		const r = decide(base({ labels: [label] }));
		assert.equal(r.action, 'refused', label);
		assert.match(r.reasons.join('|'), /the task is parked/, label);
	}
	const labelled = decide(base({ labels: ['auto-merge', 'factory-blocked'] }));
	assert.equal(labelled.action, 'refused');
});

test('size without the label: 100 lines merge, 101 are off', () => {
	assert.equal(decide(withPr({ additions: 100, deletions: 0 })).action, 'merge');
	assert.equal(decide(withPr({ additions: 60, deletions: 40 })).action, 'merge');
	assert.equal(decide(withPr({ additions: 101, deletions: 0 })).action, 'off');
	assert.equal(decide(withPr({ additions: 1, deletions: 100 })).action, 'off');
});

test('an empty PR is refused, with and without the label, rather than ignored', () => {
	for (const labels of [[], ['auto-merge']]) {
		for (const pr of [
			{ additions: 0, deletions: 0 },
			{ additions: undefined, deletions: undefined },
		]) {
			const r = decide(withPr(pr, { labels }));
			assert.equal(r.action, 'refused');
			assert.match(r.reasons.join('|'), /no changed lines/);
		}
	}
	const noFields = base();
	delete noFields.pr.additions;
	delete noFields.pr.deletions;
	assert.equal(decide(noFields).action, 'refused');
	assert.match(decide(noFields).reasons.join('|'), /no changed lines/);
});

test('the size bound follows autoMerge.maxSize', () => {
	const medium = withCfg({ maxSize: 'medium' });
	assert.equal(decide(withPr({ additions: 500, deletions: 0 }, { cfg: medium })).action, 'merge');
	assert.equal(decide(withPr({ additions: 501, deletions: 0 }, { cfg: medium })).action, 'off');
});

test('a bound below 1 makes nothing small, but a labelled task is still eligible', () => {
	const none = { ...cfg, pr: { sizeLabels: { small: 0 } } };
	assert.equal(decide(base({ cfg: none })).action, 'off');
	const labelled = decide(base({ cfg: none, labels: ['auto-merge'] }));
	assert.equal(labelled.action, 'merge');
	assert.equal(labelled.via, 'label');
	assert.equal(decide(withPr({ additions: 0, deletions: 0 }, { cfg: none })).action, 'off');
});

test('a stacked PR still merges once its blocker merged, with a note', () => {
	const r = decide(
		withPr(
			{ body: 'This PR is stacked on PR #5 (branch `task/APP-1-x`): review only the commits after it.' },
			{ blocker: { pr: 5, state: 'MERGED' } },
		),
	);
	assert.equal(r.action, 'merge');
	assert.ok(
		r.notes.some((n) => n.includes('stacked on PR #5')),
		r.notes.join('|'),
	);
});

test('a stacked PR waits while its blocker is open, closed or unknown, so it never lands on the blocker branch', () => {
	const body = 'This PR is stacked on PR #5 (branch `task/APP-1-x`): review only the commits after it.';
	for (const [blocker, reason] of [
		[{ pr: 5, state: 'OPEN' }, 'its blocker PR #5 is not merged yet'],
		[{ pr: 5, state: 'CLOSED' }, 'its blocker PR #5 was closed without merging'],
		[undefined, 'its blocker PR #5 state is unknown'],
		[null, 'its blocker PR #5 state is unknown'],
		[{ pr: 5 }, 'its blocker PR #5 state is unknown'],
		[{ pr: 5, state: 'WHATEVER' }, 'its blocker PR #5 state is unknown'],
		[{ pr: 6, state: 'MERGED' }, 'its blocker PR #5 state is unknown'],
	]) {
		for (const isDraft of [false, true]) {
			const r = decide(withPr({ body, isDraft }, { blocker }));
			assert.equal(r.action, 'wait', JSON.stringify(blocker));
			assert.deepEqual(r.reasons, [reason], JSON.stringify(blocker));
		}
	}
	// a permanent reason still wins
	assert.equal(decide(withPr({ body }, { blocker: { pr: 5, state: 'OPEN' }, verified: false })).action, 'refused');
});

test('a PR that is not stacked needs no blocker fact', () => {
	assert.equal(decide(base({ blocker: undefined })).action, 'merge');
	assert.equal(decide(base({ blocker: { pr: 5, state: 'OPEN' } })).action, 'merge');
});

test('with Bugbot on but not yet run at this commit, the PR waits', () => {
	for (const bugbot of [
		{ unresolved: 0, pending: false, notRun: true },
		{ unresolved: 0, pending: true, notRun: true },
	]) {
		const r = decide(base({ bugbot }));
		assert.equal(r.action, 'wait');
		assert.ok(r.reasons.includes('the bot review has not run at this commit'), r.reasons.join('|'));
		assert.ok(!r.reasons.includes('the bot review is still running'), r.reasons.join('|'));
	}
	assert.equal(decide(base({ bugbot: { unresolved: 0, pending: false } })).action, 'merge', 'Bugbot off is unchanged');
});

test('an autoMerge.label equal to tasks.label authorises nothing, since every factory task carries it', () => {
	for (const label of ['dev-factory', ' Dev-Factory ']) {
		const c = { ...withCfg({ label }), tasks: { ...cfg.tasks, label: 'dev-factory' } };
		const r = decide(withPr({ additions: 4000, deletions: 1000 }, { cfg: c, labels: ['dev-factory'] }));
		assert.equal(r.action, 'off', label);
		// a small PR still merges, by size
		assert.equal(decide(base({ cfg: c, labels: ['dev-factory'] })).via, 'small');
	}
});

test('scope answers small, label or null from the config, the labels and the PR alone', () => {
	assert.equal(scope({ cfg, labels: [], pr: { additions: 40 } }), 'small');
	assert.equal(scope({ cfg, labels: ['auto-merge'], pr: { additions: 4000 } }), 'label');
	assert.equal(scope({ cfg, labels: ['auto-merge'], pr: { additions: 4 } }), 'label');
	assert.equal(scope({ cfg, labels: [], pr: { additions: 4000 } }), null);
	assert.equal(scope({ cfg: withCfg({ enabled: false }), labels: ['auto-merge'], pr: { additions: 4 } }), null);
	assert.equal(scope({}), null);
});

const DECIDED = 'Summary\n\n## Decisions made without a person\n\n- chose X';

test('a PR with a decisions section is refused while allowDecisions is off', () => {
	for (const c of [cfg, withCfg({ allowDecisions: false }), withCfg({ allowDecisions: 'true' })]) {
		const r = decide(withPr({ body: DECIDED }, { cfg: c }));
		assert.equal(r.action, 'refused');
		assert.deepEqual(r.reasons, ['carries decisions made without a person (autoMerge.allowDecisions is off)']);
	}
	// a draft too: it is not readied for a merge that would be refused
	assert.equal(decide(withPr({ body: DECIDED, isDraft: true })).action, 'refused');
});

test('decisions recorded in run.json refuse it even when the body lost the section', () => {
	const r = decide(base({ decisions: 2 }));
	assert.equal(r.action, 'refused');
	assert.match(r.reasons[0], /allowDecisions is off/);
	assert.equal(decide(base({ decisions: 0 })).action, 'merge');
});

test('with allowDecisions on it merges and carries the note', () => {
	const on = withCfg({ allowDecisions: true });
	assert.equal(decide(base({ cfg: on, decisions: 1 })).action, 'merge');
	const r = decide(withPr({ body: DECIDED }, { cfg: on }));
	assert.equal(r.action, 'merge');
	assert.ok(
		r.notes.some((n) => n.includes('carries decisions made without a person')),
		r.notes.join('|'),
	);
});

test('a stacked PR whose blocker merged but which still targets the blocker branch is refused: rebase first', () => {
	const body = 'This PR is stacked on PR #5 (branch `task/A-1-x`): review only the commits after it.';
	for (const isDraft of [false, true]) {
		const r = decide(withPr({ body, isDraft, baseRefName: 'task/A-1-x' }, { blocker: { pr: 5, state: 'MERGED', base: 'develop' } }));
		assert.equal(r.action, 'refused', String(isDraft));
		assert.deepEqual(r.reasons, ['base is a merged branch; rebase first']);
	}
});

test('a PR whose base branch is gone or belongs to a merged PR is refused, whatever the stack note says', () => {
	const gone = decide(withPr({ baseRefName: 'task/A-1-x' }, { base: { name: 'task/A-1-x', exists: false } }));
	assert.equal(gone.action, 'refused');
	assert.deepEqual(gone.reasons, ['base branch task/A-1-x no longer exists; rebase first']);
	const dead = decide(withPr({ baseRefName: 'task/A-1-x' }, { base: { name: 'task/A-1-x', exists: true, mergedPr: 5 } }));
	assert.equal(dead.action, 'refused');
	assert.deepEqual(dead.reasons, ['base is a merged branch (PR #5); rebase first']);
	// a base that could not be read waits; one that is live, or was not asked about (a trunk), changes nothing
	const unknown = decide(withPr({ baseRefName: 'task/A-1-x' }, { base: { name: 'task/A-1-x', unknown: true } }));
	assert.equal(unknown.action, 'wait');
	assert.deepEqual(unknown.reasons, ['base branch task/A-1-x state unknown']);
	assert.equal(decide(withPr({ baseRefName: 'task/A-1-x' }, { base: { name: 'task/A-1-x', exists: true, mergedPr: null } })).action, 'merge');
	assert.equal(decide(withPr({ baseRefName: 'develop' }, { base: undefined })).action, 'merge');
});

test('a retargeted stacked PR (base equals where the blocker merged) merges, and an unknown base does not block it', () => {
	const body = 'This PR is stacked on PR #5 (branch `task/A-1-x`): review only the commits after it.';
	assert.equal(decide(withPr({ body, baseRefName: 'develop' }, { blocker: { pr: 5, state: 'MERGED', base: 'develop' } })).action, 'merge');
	assert.equal(
		decide(withPr({ body, baseRefName: 'task/A-1-x' }, { blocker: { pr: 5, state: 'MERGED' } })).action,
		'merge',
		'no base fact: as before',
	);
	assert.equal(
		decide(withPr({ body, baseRefName: undefined }, { blocker: { pr: 5, state: 'MERGED', base: 'develop' } })).action,
		'merge',
		'no PR base fact: as before',
	);
});

test('a PR with neither has no notes', () => {
	assert.deepEqual(decide(withPr({ body: 'Just a summary.' })).notes, []);
	assert.deepEqual(decide(withPr({ body: null })).notes, []);
});

test('notes only appear when the PR is about to be readied or merged', () => {
	const body = 'This PR is stacked on PR #5 (branch `x`)';
	assert.deepEqual(decide(withPr({ body }, { verified: false })).notes, []);
	assert.deepEqual(decide(withPr({ body, mergeStateStatus: 'BLOCKED' })).notes, []);
});

test('each permanent gate refuses', () => {
	const cases = [
		['the PR is not open', withPr({ state: 'MERGED' })],
		["the branch is for the factory's own changes", withPr({ headRefName: 'ai-tooling/x' })],
		['QA has not passed at this commit', base({ verified: false })],
		['review not clean', base({ review: { clean: false, triggered: [] } })],
		['a specialist review step is required (security)', base({ review: { clean: true, triggered: ['security'] } })],
		['changes were requested', withPr({ reviewDecision: 'CHANGES_REQUESTED' })],
		['the branch has conflicts', withPr({ mergeStateStatus: 'DIRTY' })],
	];
	for (const [reason, input] of cases) {
		const r = decide(input);
		assert.equal(r.action, 'refused', reason);
		assert.deepEqual(r.reasons, [reason]);
		assert.deepEqual(r.notes, [], reason);
	}
});

test('several failures list all their reasons at once', () => {
	const r = decide(
		withPr(
			{ state: 'CLOSED', mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED' },
			{ verified: false, review: { clean: false, triggered: ['data', 'security'] }, labels: ['factory-blocked'] },
		),
	);
	assert.equal(r.action, 'refused');
	assert.equal(r.reasons.length, 7);
	for (const re of [
		/not open/,
		/QA has not passed/,
		/review not clean/,
		/specialist review step is required \(data, security\)/,
		/changes were requested/,
		/parked/,
		/conflicts/,
	]) {
		assert.match(r.reasons.join('|'), re);
	}
});

test('a transient state waits, and never reads as a refusal', () => {
	const waits = [
		withPr({ mergeStateStatus: 'BLOCKED' }),
		withPr({ mergeStateStatus: 'UNSTABLE' }),
		withPr({ mergeStateStatus: 'BEHIND' }),
		withPr({ mergeStateStatus: 'UNKNOWN' }),
		base({ bugbot: { unresolved: 1, pending: false } }),
		base({ bugbot: { unresolved: 0, pending: true } }),
	];
	for (const input of waits) {
		const r = decide(input);
		assert.equal(r.action, 'wait');
		assert.ok(r.reasons.length > 0);
		assert.doesNotMatch(r.reasons.join('|'), /refus/i);
	}
});

test('a permanent reason beats a transient one', () => {
	const r = decide(withPr({ mergeStateStatus: 'BLOCKED' }, { verified: false }));
	assert.equal(r.action, 'refused');
	assert.deepEqual(r.reasons, ['QA has not passed at this commit']);
});

test('a draft is readied, not merged, and waits only on the bots, not on the merge state', () => {
	const draft = { isDraft: true, mergeStateStatus: 'DRAFT' };
	const ready = decide(withPr(draft));
	assert.equal(ready.action, 'ready');
	assert.equal(ready.via, 'small');
	assert.equal(decide(withPr(draft, { bugbot: { unresolved: 2, pending: false } })).action, 'wait');
});

test('a draft a person made a draft again is refused; an older readied commit is not', () => {
	const draft = { isDraft: true, mergeStateStatus: 'DRAFT' };
	const again = decide(withPr(draft, { readiedHead: 'abc123' }));
	assert.equal(again.action, 'refused');
	assert.match(again.reasons.join('|'), /made a draft again/);
	assert.equal(decide(withPr(draft, { readiedHead: 'older999' })).action, 'ready');
	assert.equal(decide(withPr(draft, { readiedHead: null })).action, 'ready');
	// a non-draft with the same recorded head is simply ready for merge
	assert.equal(decide(withPr({}, { readiedHead: 'abc123' })).action, 'merge');
});

test('mergeArgs is the exact argument list, with no admin and no auto', () => {
	assert.deepEqual(mergeArgs({ pr: 7, head: 'abc', method: 'squash' }), ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc']);
	assert.deepEqual(mergeArgs({ pr: 8, head: 'def', method: 'rebase' }), ['pr', 'merge', '8', '--rebase', '--match-head-commit', 'def']);
	for (const method of ['squash', 'merge', 'rebase']) {
		const args = mergeArgs({ pr: 1, head: 'h', method });
		assert.ok(!args.includes('--admin'));
		assert.ok(!args.includes('--auto'));
	}
});

test('unknown bot state waits instead of merging: absent, empty or non-numeric', () => {
	const unknown = [
		base({ bugbot: undefined }),
		base({ bugbot: null }),
		base({ bugbot: {} }),
		base({ bugbot: { unresolved: undefined } }),
		base({ bugbot: { unresolved: NaN } }),
		base({ bugbot: { unresolved: '0' } }),
	];
	for (const input of unknown) {
		const r = decide(input);
		assert.equal(r.action, 'wait');
		assert.ok(r.reasons.includes('bot review state unknown'), r.reasons.join('|'));
	}
	const off = decide(base({ bugbot: { unresolved: 0, pending: false } }));
	assert.equal(off.action, 'merge', 'a repository with Bugbot off passes zero and is not penalised');
});

test('a blank configured label, with a task tagged blank, authorises nothing', () => {
	const r = decide(withPr({ additions: 4000, deletions: 1000 }, { cfg: withCfg({ label: '' }), labels: [' ', ''] }));
	assert.equal(r.action, 'off');
	assert.equal(r.via, null);
});

test('null review or null pr is a missing fact: refused, never a throw, never a merge', () => {
	const noReview = decide(base({ review: null }));
	assert.equal(noReview.action, 'refused');
	assert.match(noReview.reasons.join('|'), /review not clean/);
	const noPr = decide({ ...base(), pr: null });
	assert.notEqual(noPr.action, 'merge');
	assert.equal(noPr.action, 'refused');
});

test('mergeArgs throws for anything it must not build', () => {
	const ok = { pr: 7, head: 'abc', method: 'squash' };
	for (const method of ['admin', 'auto', undefined, '', 'Squash', 'squash --admin'])
		assert.throws(() => mergeArgs({ ...ok, method }), /method/, String(method));
	for (const head of ['', '  ', undefined, null, 5]) assert.throws(() => mergeArgs({ ...ok, head }), /head/, String(head));
	for (const pr of [0, -1, undefined, null, '7', 1.5, NaN]) assert.throws(() => mergeArgs({ ...ok, pr }), /pr/, String(pr));
	assert.throws(() => mergeArgs());
	for (const method of ['squash', 'merge', 'rebase']) {
		assert.deepEqual(mergeArgs({ pr: 12, head: 'deadbeef', method }), ['pr', 'merge', '12', `--${method}`, '--match-head-commit', 'deadbeef']);
	}
});

test('EXIT carries the documented codes', () => {
	assert.deepEqual(EXIT, { DONE: 0, WAIT: 10, REFUSED: 11, OFF: 12, UNKNOWN: 21 });
});

test('a decisions heading written in bold is caught too', () => {
	for (const body of ['Summary\n\n**Decisions made without a person**\n\n- chose X', '__Decisions made without a person:__\n- X'])
		assert.equal(decide(withPr({ body })).action, 'refused', body);
	assert.equal(decide(withPr({ body: 'We discussed decisions made without a person in the thread.' })).action, 'merge', 'prose is not a heading');
});

const confirmCfg = (autoMerge = {}) => ({
	...withCfg(autoMerge),
	tasks: { ...cfg.tasks, confirmLabel: 'factory-confirm' },
});
const UNCONFIRMED = 'it carries assumed criteria nobody confirmed (label factory-confirm)';

test('auto-merge refuses a labelled small PR carrying the confirm label', () => {
	const r = decide(base({ cfg: confirmCfg(), labels: ['auto-merge', 'factory-confirm'] }));
	assert.equal(r.action, 'refused');
	assert.deepEqual(r.reasons, [UNCONFIRMED]);
	assert.equal(decide(base({ cfg: confirmCfg(), labels: ['factory-confirm'] })).action, 'refused', 'small, no label');
	assert.equal(decide(withPr({ isDraft: true }, { cfg: confirmCfg(), labels: ['factory-confirm'] })).action, 'refused', 'a draft is not readied');
});

test('it still refuses with autoMerge.allowDecisions true', () => {
	const r = decide(base({ cfg: confirmCfg({ allowDecisions: true }), labels: ['factory-confirm'], decisions: 2 }));
	assert.equal(r.action, 'refused');
	assert.deepEqual(r.reasons, [UNCONFIRMED]);
});

test('the confirm label in another case is still found, and without it nothing changes', () => {
	for (const l of ['FACTORY-CONFIRM', ' Factory-Confirm '])
		assert.deepEqual(decide(base({ cfg: confirmCfg(), labels: [l] })).reasons, [UNCONFIRMED], l);
	assert.equal(decide(base({ cfg: confirmCfg(), labels: ['other'] })).action, 'merge');
	// a config with no confirm label (an older file) and a blank one refuse nothing new
	assert.equal(decide(base({ labels: [''] })).action, 'merge');
	assert.equal(decide(base({ cfg: { ...cfg, tasks: { ...cfg.tasks, confirmLabel: '' } }, labels: [''] })).action, 'merge');
});

const wipCfg = () => ({ ...withCfg({ allowDecisions: true }), blocked: { partialLabel: 'factory-wip' } });

test('auto-merge refuses the partial label and a [WIP] title', () => {
	const byLabel = decide(base({ cfg: wipCfg(), labels: ['auto-merge', 'Factory-WIP'] }));
	assert.equal(byLabel.action, 'refused');
	assert.deepEqual(byLabel.reasons, ['it is a work-in-progress draft']);
	for (const title of ['[WIP] Add export [APP-1]', ' [wip] x'])
		assert.deepEqual(decide(withPr({ title, isDraft: true })).reasons, ['it is a work-in-progress draft'], title);
	// neither: unchanged, and a blank or missing partial label refuses nothing new
	assert.equal(decide(withPr({ title: 'Add export [APP-1]' }, { cfg: wipCfg() })).action, 'merge');
	assert.equal(decide(base({ cfg: { ...cfg, blocked: { partialLabel: '' } }, labels: [''] })).action, 'merge');
});

const signOffCfg = () => ({ ...withCfg({ allowDecisions: true }), plan: { signOffLabel: 'needs-signoff' } });
const SIGN_OFF = "it waits for a person's sign-off (label needs-signoff)";

test("auto-merge refuses a PR waiting for a person's sign-off, on the task or the PR, whatever its size or other labels", () => {
	// on the task, with the auto-merge label: the authorisation does not outweigh the sign-off
	const byTask = decide(base({ cfg: signOffCfg(), labels: ['auto-merge', 'Needs-Signoff'] }));
	assert.equal(byTask.action, 'refused');
	assert.deepEqual(byTask.reasons, [SIGN_OFF]);
	// on the PR only, small, and still a draft: never marked ready
	const draft = decide(withPr({ isDraft: true, labels: [{ name: 'needs-signoff' }] }, { cfg: signOffCfg() }));
	assert.equal(draft.action, 'refused');
	assert.deepEqual(draft.reasons, [SIGN_OFF]);
	assert.deepEqual(decide(withPr({ labels: ['NEEDS-SIGNOFF'] }, { cfg: signOffCfg() })).reasons, [SIGN_OFF]);
	// a larger PR with no auto-merge label is a person's anyway: off, never ready
	assert.equal(decide(withPr({ additions: 900, labels: [{ name: 'needs-signoff' }] }, { cfg: signOffCfg() })).action, 'off');
	// without the label nothing changes, and a blank or missing setting refuses nothing new
	assert.equal(decide(base({ cfg: signOffCfg(), labels: ['other'] })).action, 'merge');
	assert.equal(decide(base({ cfg: { ...cfg, plan: { signOffLabel: '' } }, labels: [''] })).action, 'merge');
	assert.equal(decide(base({ labels: ['needs-signoff'] })).action, 'merge');
});

// Firmware release gates: a secure-version bump burns an eFuse bit on every device that installs it, so only a person's label lets
// it merge; a release PR needs its release check (lint and SBOM) passed at the head.
const releaseCfg = () => ({ ...cfg, release: { label: 'release', secureVersionLabel: 'secure-version-approved' } });
const bump = { changed: true, files: [{ file: 'firmware/app/sdkconfig.release', from: '1', to: '2' }] };

test('auto-merge refuses a secure-version bump without the approval label, on the task or the PR, and allows it with the label', () => {
	const refused = decide(base({ cfg: releaseCfg(), secureVersion: bump, labels: ['auto-merge'] }));
	assert.equal(refused.action, 'refused');
	assert.equal(refused.reasons.length, 1);
	assert.match(refused.reasons[0], /secure version \(firmware\/app\/sdkconfig\.release\).*eFuse.*secure-version-approved/);
	// the label on the task, or on the PR, written in any case
	assert.equal(decide(base({ cfg: releaseCfg(), secureVersion: bump, labels: ['Secure-Version-Approved'] })).action, 'merge');
	assert.equal(decide(withPr({ labels: [{ name: 'secure-version-approved' }] }, { cfg: releaseCfg(), secureVersion: bump })).action, 'merge');
	// another label does not stand in for it, and no change is no refusal
	assert.equal(decide(base({ cfg: releaseCfg(), secureVersion: bump, labels: ['release'], release: { passed: true } })).action, 'refused');
	assert.equal(decide(base({ cfg: releaseCfg(), secureVersion: { changed: false, files: [] } })).action, 'merge');
});

test('auto-merge waits when the secure version change could not be read, unless the approval label is there', () => {
	const unknown = { changed: null, files: [], unknown: 'diff too large' };
	const w = decide(base({ cfg: releaseCfg(), secureVersion: unknown }));
	assert.equal(w.action, 'wait');
	assert.deepEqual(w.reasons, ['whether it changes the secure version is unknown (diff too large)']);
	assert.equal(decide(base({ cfg: releaseCfg(), secureVersion: unknown, labels: ['secure-version-approved'] })).action, 'merge');
});

test('auto-merge refuses a release PR whose release check has not passed at the head, and merges it once it has', () => {
	const failed = decide(base({ cfg: releaseCfg(), labels: ['release'], release: { passed: false, reasons: ['CVE-2024-1 (HIGH) in mbedtls'] } }));
	assert.equal(failed.action, 'refused');
	assert.deepEqual(failed.reasons, [
		'it is a release (label release) and its release check has not passed at this commit: CVE-2024-1 (HIGH) in mbedtls',
	]);
	// no release fact at all (the check was never read) is refused too, and the label on the PR counts the same
	assert.equal(decide(withPr({ labels: [{ name: 'Release' }] }, { cfg: releaseCfg() })).action, 'refused');
	assert.equal(decide(base({ cfg: releaseCfg(), labels: ['release'], release: { passed: true, reasons: [] } })).action, 'merge');
	// a PR that is no release needs no release check
	assert.equal(decide(base({ cfg: releaseCfg() })).action, 'merge');
});

const clean = { counts: { critical: 0, high: 0, medium: 0, low: 0 }, blocking: 0 };
const coreClean = { spec: clean, standards: clean };

test('a triggered specialist step recorded clean at the head (or carried to it) merges', () => {
	for (const axis of ['security', 'data', 'infra', 'firmware']) {
		for (const st of [clean, { ...clean, carriedFrom: 'old1111' }]) {
			const r = decide(base({ review: { clean: true, triggered: [axis], axes: { ...coreClean, [axis]: st } } }));
			assert.equal(r.action, 'merge', `${axis} ${JSON.stringify(st)}`);
		}
	}
	// blocking findings on the axis still refuse
	const bad = decide(base({ review: { clean: false, triggered: ['security'], axes: { ...coreClean, security: { blocking: 1 } } } }));
	assert.equal(bad.action, 'refused');
	assert.match(bad.reasons.join('|'), /review not clean/);
});

test('a specialist review recorded only for an older commit waits, naming the commit it covers', () => {
	const review = { clean: false, triggered: ['security'], axes: { ...coreClean, security: null } };
	const r = decide(base({ review, staleReviews: { security: 'def5678aaaa' } }));
	assert.equal(r.action, 'wait');
	assert.deepEqual(r.reasons, ['the security review covers def5678, not abc123: review again']);
	// no record at all is refused, as before
	const none = decide(base({ review }));
	assert.equal(none.action, 'refused');
	assert.deepEqual(none.reasons, ['review not clean', 'a specialist review step is required (security)']);
	// a core axis missing as well is still refused
	const core = decide(
		base({ review: { ...review, axes: { spec: null, standards: clean, security: null } }, staleReviews: { security: 'def5678' } }),
	);
	assert.equal(core.action, 'refused');
});

test('a triggered hardware step is refused even when recorded clean', () => {
	const r = decide(base({ review: { clean: true, triggered: ['hardware'], axes: { ...coreClean, hardware: clean } } }));
	assert.equal(r.action, 'refused');
	assert.match(r.reasons.join('|'), /hardware review is required, which only a person gives/);
});

test('a head that lacks the tip of its base waits, and an unknown answer waits too', () => {
	const behind = decide(base({ behindBase: true }));
	assert.equal(behind.action, 'wait');
	assert.deepEqual(behind.reasons, ['the branch is behind main: merge main and test again']);
	for (const unknown of [null, undefined]) {
		const r = decide(base({ behindBase: unknown }));
		assert.equal(r.action, 'wait');
		assert.deepEqual(r.reasons, ['whether the branch holds the tip of main is unknown']);
	}
	assert.equal(decide(base({ behindBase: false })).action, 'merge');
});
