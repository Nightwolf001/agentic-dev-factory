import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, validate } from '../scripts/config.mjs';
import { decide, prNeedsAction, prStateFor } from '../scripts/frontier.mjs';
import { notionSource } from '../scripts/sources/notion.mjs';
import {
	parseStackNote,
	pathsIn,
	planStack,
	protectedFrom,
	pushableBranch,
	pushBranch,
	pushRebased,
	rebaseBranch,
	retargetable,
	stackAction,
	stackNote,
	stackSettings,
	syncBranch,
} from '../scripts/stack-lib.mjs';

const pr = (n, head, over = {}) => ({ number: n, state: 'OPEN', headRefName: head, baseRefName: 'develop', onOrigin: true, chain: [head], ...over });
const blocker = (key, over = {}) => ({ key, done: false, taskState: 'inReview', pr: pr(1, `task/${key}-x`), ...over });
const plan = (blockers, extra = {}) =>
	planStack({ blockers, text: blockers.map((b) => `Blocked by: ${b.key}`).join('\n'), enabled: true, maxDepth: 3, ...extra });

test('no unmerged blocker builds on the default base, whatever the switch says', () => {
	assert.deepEqual(plan([], { enabled: false }), { action: 'build', base: null });
	assert.equal(plan([blocker('A-1', { done: true, pr: null })]).action, 'build');
});

test('the switch is off by default: an open PR does not unblock a task', () => {
	const p = plan([blocker('A-1')], { enabled: false });
	assert.equal(p.action, 'wait');
	assert.match(p.reason, /unblockOnPr/);
	assert.equal(stackSettings(load()).enabled, false);
	assert.equal(stackSettings(load()).maxDepth, 3);
});

test('one blocker with an open PR on origin: stack on its branch', () => {
	const p = plan([blocker('A-1')]);
	assert.deepEqual(p, { action: 'stack', base: 'task/A-1-x', pr: 1, depth: 2 });
	assert.equal(plan([blocker('A-1', { taskState: 'reviewed' })]).action, 'stack');
});

test('a blocker that is done does not hold the others back', () => {
	const p = plan([blocker('A-1', { done: true, pr: null }), blocker('B-2', { pr: pr(2, 'task/B-2-x') })]);
	assert.equal(p.action, 'stack');
	assert.equal(p.base, 'task/B-2-x');
});

test('blockers in ready or in progress keep the task out', () => {
	assert.equal(plan([blocker('A-1', { taskState: 'ready', pr: null })]).action, 'wait');
	assert.equal(plan([blocker('A-1', { taskState: 'inProgress', pr: null })]).action, 'wait');
	// a mix: one stackable, one still being built
	const p = plan([blocker('A-1'), blocker('B-2', { taskState: 'inProgress', pr: null })]);
	assert.equal(p.action, 'wait');
	assert.match(p.reason, /B-2/);
});

test('a blocker without an open PR on origin cannot be stacked on', () => {
	assert.equal(plan([blocker('A-1', { pr: null })]).action, 'wait');
	assert.equal(plan([blocker('A-1', { pr: pr(1, 'x', { state: 'CLOSED' }) })]).action, 'wait');
	assert.equal(
		plan([blocker('A-1', { pr: pr(1, 'x', { state: 'MERGED' }) })]).action,
		'wait',
		'merged but not done yet: wait for the people who move it',
	);
	assert.equal(plan([blocker('A-1', { pr: pr(1, 'x', { onOrigin: false }) })]).action, 'wait', 'a fork branch is not on origin');
});

test('several blockers that form a chain: stack on the one that contains the others', () => {
	const a = blocker('A-1', { pr: pr(1, 'task/a') });
	const b = blocker('B-2', { pr: pr(2, 'task/b', { baseRefName: 'task/a', chain: ['task/b', 'task/a'] }) });
	const p = plan([a, b]);
	assert.equal(p.action, 'stack');
	assert.equal(p.base, 'task/b');
	assert.equal(p.depth, 3);
	assert.equal(plan([b, a]).base, 'task/b', 'order does not matter');
});

test('a chain may pass through a PR that is not itself a blocker', () => {
	const a = blocker('A-1', { pr: pr(1, 'task/a') });
	const c = blocker('C-3', { pr: pr(3, 'task/c', { baseRefName: 'task/b', chain: ['task/c', 'task/b', 'task/a'] }) });
	assert.equal(plan([a, c], { maxDepth: 4 }).base, 'task/c');
});

test('independent sibling blockers wait: the safe default', () => {
	const p = plan([blocker('A-1', { pr: pr(1, 'task/a') }), blocker('B-2', { pr: pr(2, 'task/b') })]);
	assert.equal(p.action, 'wait');
	assert.match(p.reason, /independent/);
	assert.match(p.reason, /A-1/);
	assert.match(p.reason, /B-2/);
});

test('the stack depth cap counts the new PR', () => {
	const deep = (n) => blocker('A-1', { pr: pr(1, 'task/c', { chain: ['task/c', 'task/b', 'task/a'].slice(0, n) }) });
	assert.equal(plan([deep(2)], { maxDepth: 3 }).action, 'stack');
	assert.equal(plan([deep(2)], { maxDepth: 3 }).depth, 3);
	const capped = plan([deep(3)], { maxDepth: 3 });
	assert.equal(capped.action, 'wait');
	assert.match(capped.reason, /maxStackDepth/);
});

test('a task whose scope does not touch the blocker is not stacked', () => {
	const b = blocker('A-1', { files: ['src/billing/invoice.ts'] });
	const unrelated = planStack({ blockers: [b], text: 'Add a dark mode toggle in src/ui/theme.ts', enabled: true, maxDepth: 3 });
	assert.equal(unrelated.action, 'wait');
	assert.match(unrelated.reason, /scope/);
	const sameFiles = planStack({ blockers: [b], text: 'Extend src/billing/invoice.ts with a tax line', enabled: true, maxDepth: 3 });
	assert.equal(sameFiles.action, 'stack');
	const linked = planStack({ blockers: [b], text: 'Blocked by: A-1', enabled: true, maxDepth: 3 });
	assert.equal(linked.action, 'stack');
});

test('a Base branch line naming the blocker branch is an explicit override of the scope check', () => {
	const b = blocker('A-1', { files: [] });
	const p = planStack({ blockers: [b], text: 'Unrelated words\nBase branch: task/A-1-x', enabled: true, maxDepth: 3 });
	assert.equal(p.action, 'stack');
	assert.equal(p.base, 'task/A-1-x');
	const other = planStack({ blockers: [b], text: 'Blocked by: A-1\nBase branch: feature/other', enabled: true, maxDepth: 3 });
	assert.equal(other.action, 'wait', 'an override that is not the blocker leaves the blocker unresolved');
});

test('the preflight can skip the scope check; the session applies it', () => {
	const b = blocker('A-1');
	assert.equal(planStack({ blockers: [b], text: '', enabled: true, maxDepth: 3, checkScope: false }).action, 'stack');
});

test('pathsIn reads file paths out of a ticket', () => {
	assert.deepEqual(pathsIn('Change `src/a/b.ts` and scripts/x.mjs, not the word and/or. See https://example.com/a/b.html'), [
		'src/a/b.ts',
		'scripts/x.mjs',
	]);
});

test('the stack note round-trips', () => {
	const note = stackNote({ number: 12, branch: 'task/A-1-x' });
	assert.match(note, /stacked on PR #12/);
	assert.deepEqual(parseStackNote(`Summary\n\n${note}\n\nmore`), { number: 12, branch: 'task/A-1-x' });
	assert.equal(parseStackNote('no note here'), null);
	assert.equal(parseStackNote(undefined), null);
});

// ---- what a stacked dependent needs once its blocker moves
const dep = (stack, over = {}) => ({
	state: 'OPEN',
	baseRefName: 'task/a',
	stack: { number: 1, branch: 'task/a', state: 'OPEN', containsHead: true, ...stack },
	...over,
});

test('stackAction: nothing to do while the blocker is open and contained', () => {
	assert.equal(stackAction(dep({})), null);
	assert.equal(stackAction({ state: 'OPEN', baseRefName: 'develop' }), null);
});

test('stackAction: new commits on the blocker are merged in before building further', () => {
	assert.equal(stackAction(dep({ containsHead: false })), 'restack');
});

test('stackAction: the blocker merged into develop (squash or not) means retarget', () => {
	assert.equal(stackAction(dep({ state: 'MERGED', baseRefName: 'develop', containsMerge: false })), 'retarget');
	// GitHub already retargeted the PR when the blocker branch was deleted, but the branch lacks the merge
	assert.equal(stackAction(dep({ state: 'MERGED', baseRefName: 'develop', containsMerge: false }, { baseRefName: 'develop' })), 'retarget');
	assert.equal(stackAction(dep({ state: 'MERGED', baseRefName: 'develop', containsMerge: true }, { baseRefName: 'develop' })), null);
});

test('stackAction: a blocker closed unmerged blocks the dependent', () => {
	assert.equal(stackAction(dep({ state: 'CLOSED' })), 'abandoned');
});

test('prNeedsAction reports stack actions before a fix request', () => {
	const base = { author: 'bot', headCommittedAt: '2026-10-15T10:00:00Z', reviews: [], comments: [] };
	const req = { state: 'CHANGES_REQUESTED', submittedAt: '2026-10-15T11:00:00Z', author: 'fr' };
	assert.equal(prNeedsAction({ ...base, ...dep({ containsHead: false }), reviews: [req] }), 'restack');
	assert.equal(prNeedsAction({ ...base, ...dep({ state: 'CLOSED' }) }), 'abandoned');
	assert.equal(prNeedsAction({ ...base, ...dep({ state: 'MERGED', baseRefName: 'develop', containsMerge: false }) }), 'retarget');
	assert.equal(prNeedsAction({ ...base, ...dep({}), reviews: [req] }), 'fix');
});

test('a stacked PR merged into its blocker branch is neither reviewed nor done', () => {
	const merged = { ...dep({}), state: 'MERGED', reviews: [], comments: [] };
	// reviewed with no pr.reviewedOnMergeInto would otherwise be "any merge"
	assert.equal(prNeedsAction(merged, {}), null);
	assert.equal(prNeedsAction(merged, { reviewedOn: 'develop' }), null);
	assert.equal(prNeedsAction(merged, { reviewedOn: 'develop', doneOn: 'main' }), null);
	// once the work has reached the done branch the existing rule applies
	assert.equal(prNeedsAction({ ...merged, reachedDone: true }, { doneOn: 'main' }), 'done');
	// the same merge into develop (after the retarget) is an ordinary one
	const retargeted = { ...merged, baseRefName: 'develop' };
	assert.equal(prNeedsAction(retargeted, { reviewedOn: 'develop' }), 'advance');
	assert.equal(prNeedsAction(retargeted, {}), 'advance');
});

// ---- the frontier preflight
const task = (key, extra = {}) => ({ key, state: 'ready', updated: '2026-10-15T10:00:00Z', labels: ['dev-factory'], blockedBy: [], ...extra });
const on = () => ({ ...load(), tasks: { ...load().tasks, unblockOnPr: true } });
const lists = (byState, prs) => ({ list: async ({ states }) => byState[states[0]] ?? [], prState: async (key) => prs[key] ?? null });

test('frontier: a task blocked by an in-review task with an open PR is claimable when the switch is on', async () => {
	const dependent = task('B-2', { blockedBy: [{ key: 'A-1', done: false }] });
	const deps = lists(
		{ ready: [dependent], inReview: [task('A-1', { state: 'inReview' })] },
		{
			'A-1': {
				state: 'OPEN',
				number: 1,
				headRefName: 'task/a',
				baseRefName: 'develop',
				onOrigin: true,
				chain: ['task/a'],
				reviews: [],
				comments: [],
			},
		},
	);
	assert.equal((await decide({ cfg: on(), deps, state: null })).run, true);
	assert.equal((await decide({ cfg: load(), deps, state: null })).run, false, 'off by default');
});

test("frontier: with the Notion source, a task blocked by an in-review task is found by the blocker's task key", async () => {
	// The relation holds page ids; the preflight matches blockers against the in-review list by task key.
	const page = (id, n, status, extra = {}) => ({
		id,
		last_edited_time: '2026-10-15T10:00:00Z',
		properties: {
			Name: { title: [{ plain_text: `Task ${n}` }] },
			Status: { status: { name: status } },
			Tags: { multi_select: [{ name: 'dev-factory' }] },
			ID: { unique_id: { prefix: 'TASK', number: n } },
			...extra,
		},
	});
	const fetchImpl = async (url, init) => {
		const respond = (j) => ({ ok: true, json: async () => j });
		if (url.endsWith('/databases/db1')) return respond({ properties: { Status: { type: 'status' } } });
		if (url.endsWith('/databases/db1/query')) {
			const asked = init.body;
			if (asked.includes('In review')) return respond({ results: [page('p5', 5, 'In review')] });
			if (asked.includes('Ready')) return respond({ results: [page('p6', 6, 'Ready', { 'Blocked by': { relation: [{ id: 'p5' }] } })] });
			return respond({ results: [] });
		}
		if (url.endsWith('/pages/p5')) return respond(page('p5', 5, 'In review'));
		throw new Error(url);
	};
	const cfg = on();
	cfg.tasks = { ...cfg.tasks, source: 'notion' };
	cfg.sources = { ...cfg.sources, notion: { ...cfg.sources?.notion, databaseId: 'db1' } };
	const src = notionSource(cfg, { env: { NOTION_TOKEN: 'secret' }, fetchImpl });
	const open = {
		state: 'OPEN',
		number: 1,
		headRefName: 'task/five',
		baseRefName: 'develop',
		onOrigin: true,
		chain: ['task/five'],
		reviews: [],
		comments: [],
	};
	const deps = { list: (q) => src.list(q), prState: async (key) => (key === 'TASK-5' ? open : null) };
	const out = await decide({ cfg, deps, state: null });
	assert.equal(out.run, true, 'the blocked task is stackable, so the pass starts');
});

test('frontier: blockers in progress or ready keep it out; siblings wait', async () => {
	const dependent = task('B-2', { blockedBy: [{ key: 'A-1', done: false }] });
	assert.equal((await decide({ cfg: on(), deps: lists({ ready: [dependent], inProgress: [] }, {}), state: null })).run, false);
	const two = task('C-3', {
		blockedBy: [
			{ key: 'A-1', done: false },
			{ key: 'B-2', done: false },
		],
	});
	const open = (n, h) => ({
		state: 'OPEN',
		number: n,
		headRefName: h,
		baseRefName: 'develop',
		onOrigin: true,
		chain: [h],
		reviews: [],
		comments: [],
	});
	const deps = lists(
		{ ready: [two], inReview: [task('A-1', { state: 'inReview' }), task('B-2', { state: 'inReview' })] },
		{ 'A-1': open(1, 'task/a'), 'B-2': open(2, 'task/b') },
	);
	assert.equal((await decide({ cfg: on(), deps, state: null })).run, false);
});

test('frontier: a dependent whose blocker merged or closed starts a session', async () => {
	const inReview = [task('B-2', { state: 'inReview' })];
	const merged = dep({ state: 'MERGED', baseRefName: 'develop', containsMerge: false });
	const d = await decide({ cfg: on(), deps: lists({ inReview }, { 'B-2': { ...merged, reviews: [], comments: [] } }), state: null });
	assert.equal(d.run, true);
	assert.match(d.reason, /retarget/);
	const closed = await decide({
		cfg: on(),
		deps: lists({ inReview }, { 'B-2': { ...dep({ state: 'CLOSED' }), reviews: [], comments: [] } }),
		state: null,
	});
	assert.match(closed.reason, /closed/);
});

test('prStateFor reads the stack note, the blocker and the containment of its commits', () => {
	const calls = [];
	const run = (args) => {
		calls.push(args.join(' '));
		if (args[1] === 'list') return JSON.stringify([{ number: 7, title: 'Add thing [B-2]', state: 'OPEN' }]);
		if (args[1] === 'view' && args[2] === '7')
			return JSON.stringify({
				number: 7,
				state: 'OPEN',
				author: { login: 'bot' },
				commits: [],
				reviews: [],
				comments: [],
				baseRefName: 'task/a',
				headRefName: 'task/b',
				headRefOid: 'bbb',
				isCrossRepository: false,
				body: `x\n${stackNote({ number: 5, branch: 'task/a' })}`,
			});
		if (args[1] === 'view' && args[2] === '5')
			return JSON.stringify({ number: 5, state: 'OPEN', headRefName: 'task/a', headRefOid: 'aaa', baseRefName: 'develop', body: '' });
		if (args[0] === 'api') return 'ahead';
		throw new Error(`unexpected ${args.join(' ')}`);
	};
	const s = prStateFor('B-2', run);
	assert.deepEqual(s.stack, {
		number: 5,
		branch: 'task/a',
		state: 'OPEN',
		baseRefName: 'develop',
		headRefOid: 'aaa',
		mergeOid: undefined,
		containsHead: true,
		containsMerge: false,
	});
	assert.deepEqual(s.chain, ['task/b', 'task/a']);
	assert.equal(s.onOrigin, true);
	assert.ok(calls.some((c) => /compare\/aaa\.\.\.bbb/.test(c)));
});

// ---- the git side: bringing a dependent branch up to date without rewriting it
const sh = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-stack-'));
	const origin = path.join(dir, 'origin.git');
	execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
	const w = path.join(dir, 'work');
	execFileSync('git', ['clone', '-q', origin, w], { stdio: 'ignore' });
	for (const [k, v] of [
		['user.email', 't@example.com'],
		['user.name', 't'],
		['commit.gpgsign', 'false'],
	])
		sh(w, 'config', k, v);
	const write = (f, c) => (fs.mkdirSync(path.dirname(path.join(w, f)), { recursive: true }), fs.writeFileSync(path.join(w, f), c));
	const commit = (msg) => (sh(w, 'add', '-A'), sh(w, 'commit', '-q', '-m', msg));
	write('base.txt', 'one\ntwo\nthree\n');
	commit('base');
	sh(w, 'push', '-q', 'origin', 'develop');
	return { w, write, commit, origin, dir };
}

test('syncBranch after a squash merge of the blocker leaves only the dependent changes in the diff', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a/one.txt', '1\n');
	commit('a1');
	write('a/two.txt', '2\n');
	commit('a2');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b/dep.txt', 'depends on a\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	// the blocker is squash-merged into develop: its commits no longer match
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '--squash', 'task/a');
	commit('Squashed A');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const r = syncBranch({ repo: w, ref: 'origin/develop' });
	assert.equal(r.status, 'merged');
	assert.equal(sh(w, 'diff', '--name-only', 'origin/develop...HEAD'), 'b/dep.txt');
	assert.equal(sh(w, 'log', '--format=%s', 'origin/task/b..HEAD').split('\n').length >= 1, true);
});

test('syncBranch merges new commits of the blocker into the dependent', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'checkout', '-q', 'task/a');
	write('a2.txt', '2\n');
	commit('a2 (fix pass)');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', 'task/b');
	assert.equal(syncBranch({ repo: w, ref: 'origin/task/a' }).status, 'merged');
	assert.ok(fs.existsSync(path.join(w, 'a2.txt')));
	assert.equal(syncBranch({ repo: w, ref: 'origin/task/a' }).status, 'current');
});

test('syncBranch never resolves a conflict: it aborts, names the files and leaves the branch as it was', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('base.txt', 'one\nDEPENDENT\nthree\n');
	commit('b1');
	const before = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', 'develop');
	write('base.txt', 'one\nTRUNK\nthree\n');
	commit('trunk change');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const r = syncBranch({ repo: w, ref: 'origin/develop' });
	assert.equal(r.status, 'conflict');
	assert.deepEqual(r.files, ['base.txt']);
	assert.equal(sh(w, 'rev-parse', 'HEAD'), before);
	assert.equal(sh(w, 'status', '--porcelain'), '');
});

// ---- pushing the branch that was merged into: a scheduled pass has no agent to run `git push`, so the script does it
const STACK_CLI = path.join(import.meta.dirname, '../scripts/stack.mjs');
const stackCli = (...a) => spawnSync(process.execPath, [STACK_CLI, ...a], { encoding: 'utf8' });

test('pushBranch pushes a merged branch and reports pushed:true', () => {
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	sh(w, 'checkout', '-q', 'task/a');
	write('a2.txt', '2\n');
	commit('a2');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', 'task/b');
	assert.equal(syncBranch({ repo: w, ref: 'origin/task/a' }).status, 'merged');
	assert.notEqual(sh(w, 'rev-parse', 'HEAD'), sh(origin, 'rev-parse', 'task/b'));
	assert.deepEqual(pushBranch({ repo: w }), { pushed: true, branch: 'task/b' });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), sh(w, 'rev-parse', 'HEAD'));
});

test('pushBranch reports pushed:false when origin has everything', () => {
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	const tip = sh(origin, 'rev-parse', 'task/b');
	assert.deepEqual(pushBranch({ repo: w }), { pushed: false, branch: 'task/b' });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), tip);
});

test('pushBranch pushes a branch origin does not have yet', () => {
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/new');
	write('n.txt', 'n\n');
	commit('n1');
	assert.deepEqual(pushBranch({ repo: w }), { pushed: true, branch: 'task/new' });
	assert.equal(sh(origin, 'rev-parse', 'task/new'), sh(w, 'rev-parse', 'HEAD'));
});

test('pushableBranch refuses main, develop and a detached HEAD', () => {
	const { w, write, commit } = fixture();
	assert.throws(() => pushableBranch({ repo: w }), /develop.*protected/);
	for (const name of ['main', 'master', 'trunk', 'release/1.2']) {
		sh(w, 'checkout', '-q', '-B', name);
		assert.throws(() => pushableBranch({ repo: w }), /protected/, name);
	}
	sh(w, 'checkout', '-q', '-b', 'task/ok');
	assert.equal(pushableBranch({ repo: w }), 'task/ok');
	sh(w, 'checkout', '-q', '--detach');
	assert.throws(() => pushableBranch({ repo: w }), /detached/);
	write('x.txt', 'x\n');
	commit('x');
	assert.throws(() => pushBranch({ repo: w }), /detached/);
});

test('pushableBranch also refuses preprod and the branches the configuration merges into', () => {
	const { w } = fixture();
	for (const name of ['preprod', 'staging']) {
		sh(w, 'checkout', '-q', '-B', name);
		assert.throws(() => pushableBranch({ repo: w, also: ['staging', null] }), /protected/, name);
	}
	sh(w, 'checkout', '-q', '-B', 'task/ok');
	assert.equal(pushableBranch({ repo: w, also: ['staging'] }), 'task/ok');
	sh(w, 'checkout', '-q', '-B', 'staging');
	assert.throws(() => pushBranch({ repo: w, also: ['staging'] }), /protected/);
});

test('protectedFrom names the configured base and merge-target branches', () => {
	const cfg = { git: { baseBranch: 'staging' }, pr: { reviewedOnMergeInto: 'qa', doneOnMergeInto: 'prod' } };
	assert.deepEqual(protectedFrom(cfg).sort(), ['prod', 'qa', 'staging']);
	assert.deepEqual(protectedFrom({}), []);
	// a long-lived shared branch (pr.sharedBranches) is never pushed by the factory either
	assert.deepEqual(protectedFrom({ pr: { sharedBranches: ['qa-env', 'uat'] } }), ['qa-env', 'uat']);
});

test('pushBranch never force-pushes (a diverged origin makes it throw)', () => {
	const { w, write, commit, origin, dir } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	// someone else moves origin's task/b on
	const other = path.join(dir, 'other');
	execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' });
	for (const [k, v] of [
		['user.email', 'o@example.com'],
		['user.name', 'o'],
		['commit.gpgsign', 'false'],
	])
		sh(other, 'config', k, v);
	sh(other, 'checkout', '-q', 'task/b');
	fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
	sh(other, 'add', '-A');
	sh(other, 'commit', '-q', '-m', 'theirs');
	sh(other, 'push', '-q', 'origin', 'task/b');
	const theirs = sh(origin, 'rev-parse', 'task/b');
	write('mine.txt', 'mine\n');
	commit('mine');
	assert.throws(() => pushBranch({ repo: w }));
	assert.equal(sh(origin, 'rev-parse', 'task/b'), theirs);
});

test('stack.mjs sync exits 5 with the error in its JSON when the push fails after the merge', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	sh(w, 'checkout', '-q', 'task/a');
	write('a2.txt', '2\n');
	commit('a2');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', 'task/b');
	sh(w, 'remote', 'set-url', '--push', 'origin', path.join(os.tmpdir(), 'df-no-such-origin.git'));
	const r = stackCli('sync', '--worktree', w, '--ref', 'origin/task/a');
	assert.equal(r.status, 5, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.equal(out.status, 'merged');
	assert.equal(out.pushed, false);
	assert.ok(out.error, 'the push error is reported');
});

test('stack.mjs sync refuses a protected branch before merging anything', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', 'develop');
	const before = sh(w, 'rev-parse', 'HEAD');
	const r = stackCli('sync', '--worktree', w, '--ref', 'origin/task/a');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /protected/);
	assert.equal(sh(w, 'rev-parse', 'HEAD'), before);
});

test('stack.mjs sync merges, pushes and prints pushed:true; a second run pushes nothing', () => {
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	sh(w, 'checkout', '-q', 'task/a');
	write('a2.txt', '2\n');
	commit('a2');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', 'task/b');
	const r = stackCli('sync', '--worktree', w, '--ref', 'origin/task/a');
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', pushed: true });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), sh(w, 'rev-parse', 'HEAD'));
	const again = stackCli('sync', '--worktree', w, '--ref', 'origin/task/a');
	assert.deepEqual(JSON.parse(again.stdout), { status: 'current', pushed: false });
});

// ---- settings
test('the stack settings are validated', () => {
	const c = load();
	assert.deepEqual(validate(c), []);
	assert.ok(validate({ ...c, tasks: { ...c.tasks, unblockOnPr: 'yes' } }).some((p) => /tasks\.unblockOnPr must be true or false/.test(p)));
	assert.ok(validate({ ...c, caps: { ...c.caps, maxStackDepth: 0 } }).some((p) => /caps\.maxStackDepth must be a positive integer/.test(p)));
	assert.deepEqual(validate({ ...c, tasks: { ...c.tasks, unblockOnPr: true }, caps: { ...c.caps, maxStackDepth: 2 } }), []);
});

// ---- the CLI the tick calls
test('livePlan reads each blocker PR and the files it changes, then decides', async () => {
	const { livePlan } = await import('../scripts/stack.mjs');
	const cfg = { ...load(), tasks: { ...load().tasks, unblockOnPr: true } };
	const run = (args) => {
		if (args[1] === 'list') return JSON.stringify([{ number: 4, title: 'Blocker work [A-1]', state: 'OPEN' }]);
		if (args[1] === 'view')
			return JSON.stringify({
				number: 4,
				state: 'OPEN',
				headRefName: 'task/a',
				baseRefName: 'develop',
				author: { login: 'bot' },
				commits: [],
				reviews: [],
				comments: [],
				body: '',
			});
		if (args[1] === 'diff') return 'src/billing/invoice.ts\n';
		throw new Error(args.join(' '));
	};
	const text = 'Extend src/billing/invoice.ts';
	const blockers = [{ key: 'A-1', state: 'inReview' }];
	assert.deepEqual(livePlan({ cfg, text, blockers, run }), { action: 'stack', base: 'task/a', pr: 4, depth: 2 });
	assert.equal(livePlan({ cfg, text: 'Something else in docs/x.md', blockers, run }).action, 'wait');
	assert.equal(livePlan({ cfg, text, blockers: [{ key: 'A-1', state: 'inProgress' }], run }).action, 'wait');
	assert.equal(livePlan({ cfg: load(), text, blockers, run }).action, 'wait', 'off by default');
});

// ---- tasks.stackOnAnyPr: a person's open PR that names the blocker can be stacked on ----
const anyCfg = () => ({ ...load(), tasks: { ...load().tasks, unblockOnPr: true, stackOnAnyPr: true } });

test('stackOnAnyPr is off by default, and on only together with unblockOnPr', () => {
	const c = load();
	assert.equal(c.tasks.stackOnAnyPr, false);
	assert.deepEqual(stackSettings(c), { enabled: false, maxDepth: 3, anyPr: false });
	assert.equal(stackSettings(anyCfg()).anyPr, true);
	assert.equal(stackSettings({ ...c, tasks: { ...c.tasks, stackOnAnyPr: true } }).anyPr, false, 'never without unblockOnPr');
	assert.deepEqual(validate(anyCfg()), []);
	assert.ok(
		validate({ ...c, tasks: { ...c.tasks, stackOnAnyPr: true } }).some((p) => /tasks\.stackOnAnyPr needs tasks\.unblockOnPr/.test(p)),
		'stackOnAnyPr without unblockOnPr is refused by validation',
	);
	assert.ok(validate({ ...c, tasks: { ...c.tasks, stackOnAnyPr: 'yes' } }).some((p) => /tasks\.stackOnAnyPr must be true or false/.test(p)));
});

test('planStack accepts a blocker that is inProgress with an open PR when anyPr (never one still ready), and not otherwise', () => {
	const linked = 'Blocked by: A-1';
	const b = blocker('A-1', { taskState: 'inProgress' });
	assert.equal(planStack({ blockers: [b], text: linked, enabled: true }).action, 'wait');
	assert.deepEqual(planStack({ blockers: [b], text: linked, enabled: true, anyPr: true }), {
		action: 'stack',
		base: 'task/A-1-x',
		pr: 1,
		depth: 2,
	});
	assert.equal(
		planStack({ blockers: [blocker('A-1', { taskState: 'ready' })], text: linked, enabled: true, anyPr: true }).action,
		'wait',
		'a ready blocker is the factory’s to claim',
	);
	assert.equal(
		planStack({ blockers: [blocker('A-1', { taskState: 'inProgress', pr: null })], text: linked, enabled: true, anyPr: true }).action,
		'wait',
	);
	const fork = blocker('A-1', { taskState: 'inProgress', pr: pr(1, 'task/A-1-x', { onOrigin: false }) });
	assert.equal(planStack({ blockers: [fork], text: linked, enabled: true, anyPr: true }).action, 'wait', 'a fork is never stacked on');
	assert.equal(planStack({ blockers: [b], text: linked, enabled: false, anyPr: true }).action, 'wait', 'anyPr alone does nothing');
});

test('livePlan with stackOnAnyPr finds a person’s open PR that closes the blocker, while the blocker is in progress', async () => {
	const { livePlan } = await import('../scripts/stack.mjs');
	const asked = [];
	const run = (args) => {
		asked.push(args.join(' '));
		if (args[1] === 'list' && args.includes('--search')) return '[]';
		if (args[1] === 'list')
			return JSON.stringify([
				{ number: 8, title: 'Rework billing', headRefName: 'jo/A-1-billing', body: 'Closes A-1', isCrossRepository: false, state: 'OPEN' },
			]);
		if (args[1] === 'view')
			return JSON.stringify({
				number: 8,
				state: 'OPEN',
				headRefName: 'jo/A-1-billing',
				baseRefName: 'develop',
				isCrossRepository: false,
				author: { login: 'jo' },
				commits: [],
				reviews: [],
				comments: [],
				body: '',
			});
		if (args[1] === 'diff') return 'src/billing/invoice.ts\n';
		throw new Error(args.join(' '));
	};
	const text = 'Extend src/billing/invoice.ts';
	assert.deepEqual(livePlan({ cfg: anyCfg(), text, blockers: [{ key: 'A-1', state: 'inProgress' }], run }), {
		action: 'stack',
		base: 'jo/A-1-billing',
		pr: 8,
		depth: 2,
	});
	assert.equal(
		livePlan({ cfg: { ...load(), tasks: { ...load().tasks, unblockOnPr: true } }, text, blockers: [{ key: 'A-1', state: 'inProgress' }], run })
			.action,
		'wait',
	);
	assert.ok(!asked.some((a) => /pr (edit|merge|ready|close)|push/.test(a)), 'only reads');
});

// ---- a person's PR the factory stacks on is never retargeted or pushed by a stack step ----
test('retargetable: only the PR whose branch is checked out and that carries the stack note may be retargeted', () => {
	const note = stackNote({ number: 8, branch: 'jo/A-1-billing' });
	assert.doesNotThrow(() => retargetable({ pr: { headRefName: 'task/B-1-x', body: `x\n\n${note}` }, branch: 'task/B-1-x' }));
	assert.throws(
		() => retargetable({ pr: { headRefName: 'jo/A-1-billing', body: 'a person wrote this' }, branch: 'task/B-1-x' }),
		/not the PR of the checked-out branch/,
	);
	assert.throws(() => retargetable({ pr: { headRefName: 'task/B-1-x', body: 'no note' }, branch: 'task/B-1-x' }), /carries no stack note/);
	assert.throws(() => retargetable({ pr: null, branch: 'task/B-1-x' }), /not the PR of the checked-out branch/);
});

test("stack.mjs sync refuses to merge a branch into itself, so a stack base's own branch is never pushed", () => {
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'jo/A-1-billing');
	write('a.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'jo/A-1-billing');
	write('local.txt', 'not pushed\n');
	commit('local');
	const before = sh(origin, 'rev-parse', 'jo/A-1-billing');
	const r = stackCli('sync', '--worktree', w, '--ref', 'origin/jo/A-1-billing');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /is the branch being stacked on/);
	assert.equal(sh(origin, 'rev-parse', 'jo/A-1-billing'), before, 'nothing pushed to it');
});

// ---- a chained stack is rebased onto where its blocker merged, never merged into a branch that is gone
const configured = (dir) => {
	for (const [k, v] of [
		['user.email', 'o@example.com'],
		['user.name', 'o'],
		['commit.gpgsign', 'false'],
	])
		sh(dir, 'config', k, v);
};

// someone else pushes a commit to task/b on origin
function theirCommit({ origin, dir }) {
	const other = path.join(dir, 'other');
	execFileSync('git', ['clone', '-q', '-b', 'task/b', origin, other], { stdio: 'ignore' });
	configured(other);
	fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
	sh(other, 'add', '-A');
	sh(other, 'commit', '-q', '-m', 'theirs');
	sh(other, 'push', '-q', 'origin', 'task/b');
	return sh(origin, 'rev-parse', 'task/b');
}

// task/b stacked on task/a; task/a squash-merged into develop and its branch deleted on origin
function squashed() {
	const f = fixture();
	const { w, write, commit } = f;
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a/one.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b/dep.txt', 'depends on a\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	const blockerHead = sh(w, 'rev-parse', 'task/a');
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '--squash', 'task/a');
	commit('Squashed A');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'push', '-q', 'origin', '--delete', 'task/a');
	sh(w, 'checkout', '-q', 'task/b');
	return { ...f, blockerHead };
}

test("rebaseBranch moves only the dependent's own commits onto the new base", () => {
	const { w, origin, blockerHead } = squashed();
	const lease = sh(origin, 'rev-parse', 'task/b');
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.equal(r.status, 'rebased');
	assert.equal(r.lease, lease);
	assert.equal(sh(w, 'rev-parse', 'HEAD~1'), sh(w, 'rev-parse', 'origin/develop'), 'one commit on top of the new base');
	assert.equal(sh(w, 'diff', '--name-only', 'origin/develop...HEAD'), 'b/dep.txt');
	// a second run (the push failed in between) finds it done, with the same lease: origin still has the old tip
	assert.deepEqual(rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' }), { status: 'current', lease });
});

test('rebaseBranch never resolves a conflict: it aborts, names the files and leaves the branch as it was', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	const blockerHead = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('base.txt', 'one\nDEPENDENT\nthree\n');
	commit('b1');
	const before = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', 'develop');
	write('base.txt', 'one\nTRUNK\nthree\n');
	commit('trunk change');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.equal(r.status, 'conflict');
	assert.deepEqual(r.files, ['base.txt']);
	assert.equal(sh(w, 'rev-parse', 'HEAD'), before);
	assert.equal(sh(w, 'symbolic-ref', '--short', 'HEAD'), 'task/b');
	assert.equal(sh(w, 'status', '--porcelain'), '');
});

test('rebaseBranch refuses a worktree that lacks commits origin has: a force-push would lose them', () => {
	const f = squashed();
	theirCommit(f);
	const before = sh(f.w, 'rev-parse', 'HEAD');
	assert.throws(() => rebaseBranch({ repo: f.w, onto: 'origin/develop', upstream: f.blockerHead, branch: 'task/b' }), /origin has commits/);
	assert.equal(sh(f.w, 'rev-parse', 'HEAD'), before);
});

test('pushRebased force-pushes with a lease: a branch origin moved since is never overwritten', () => {
	const f = squashed();
	const r = rebaseBranch({ repo: f.w, onto: 'origin/develop', upstream: f.blockerHead, branch: 'task/b' });
	const theirs = theirCommit(f);
	assert.throws(() => pushRebased({ repo: f.w, lease: r.lease }));
	assert.equal(sh(f.origin, 'rev-parse', 'task/b'), theirs);
});

test('pushRebased pushes the rebased branch, and nothing when origin already has it', () => {
	const { w, origin, blockerHead } = squashed();
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.deepEqual(pushRebased({ repo: w, lease: r.lease }), { pushed: true, branch: 'task/b' });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), sh(w, 'rev-parse', 'HEAD'));
	assert.deepEqual(pushRebased({ repo: w, lease: sh(origin, 'rev-parse', 'task/b') }), { pushed: false, branch: 'task/b' });
});

test('a chain of three: once the middle blocker merges, only the top branch’s own commits are replayed', () => {
	const { w, write, commit } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('base.txt', 'one\nA1\nthree\n');
	commit('a1');
	write('base.txt', 'one\nA2\nthree\n');
	const aHead = commit('a2') || sh(w, 'rev-parse', 'HEAD');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('b.txt', 'b1\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	sh(w, 'checkout', '-q', '-b', 'task/c');
	write('c.txt', 'c1\n');
	commit('c1');
	sh(w, 'push', '-q', 'origin', 'task/c');
	// A squash-merges; B is rebased off it and force-pushed; C merges the new B in (restack)
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '-q', '--squash', 'task/a');
	commit('A squash');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const rb = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: sh(w, 'rev-parse', 'task/a'), branch: 'task/b' });
	assert.equal(rb.status, 'rebased');
	pushRebased({ repo: w, lease: rb.lease });
	const bHead = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', 'task/c');
	assert.equal(syncBranch({ repo: w, ref: 'origin/task/b' }).status, 'merged');
	sh(w, 'push', '-q', 'origin', 'task/c');
	// now B squash-merges too
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '-q', '--squash', 'origin/task/b');
	commit('B squash');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/c');
	// without the head of the blocker below (A), A's original commits are left out unaccounted for: it refuses loudly
	const before = sh(w, 'rev-parse', 'HEAD');
	const blind = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: bHead, branch: 'task/c' });
	assert.equal(blind.status, 'conflict');
	assert.equal(blind.unaccounted.length, 2, JSON.stringify(blind));
	assert.equal(sh(w, 'rev-parse', 'HEAD'), before);
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: bHead, branch: 'task/c', blockerHeads: [aHead] });
	assert.equal(r.status, 'rebased', JSON.stringify(r));
	assert.equal(sh(w, 'log', '--format=%s', 'origin/develop..HEAD'), 'c1');
	assert.equal(sh(w, 'diff', '--name-only', 'origin/develop...HEAD'), 'c.txt');
});

test('a retry after a failed push, with the base moved on since, replays only the own commits again', () => {
	const { w, write, commit, blockerHead } = squashed();
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.equal(r.status, 'rebased');
	// the push failed; meanwhile develop moves on, touching the same file the base commit made
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '-q', '--ff-only', 'origin/develop');
	write('a/one.txt', '1 changed\n');
	commit('develop moves');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const again = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.equal(again.status, 'rebased', JSON.stringify(again));
	assert.equal(again.lease, r.lease);
	assert.equal(sh(w, 'log', '--format=%s', 'origin/develop..HEAD'), 'b1');
});

test("rebaseBranch refuses when origin holds a person's merge commit the worktree never had", () => {
	const f = squashed();
	const other = path.join(f.dir, 'merger');
	execFileSync('git', ['clone', '-q', '-b', 'task/b', f.origin, other], { stdio: 'ignore' });
	configured(other);
	sh(other, 'checkout', '-q', '-b', 'side');
	fs.writeFileSync(path.join(other, 'side.txt'), 'side\n');
	sh(other, 'add', '-A');
	sh(other, 'commit', '-q', '-m', 'side');
	sh(other, 'checkout', '-q', 'task/b');
	sh(other, 'merge', '-q', '--no-ff', '--no-edit', 'side');
	sh(other, 'push', '-q', 'origin', 'task/b');
	// the worktree already holds every non-merge commit: only the merge is new
	sh(f.w, 'fetch', '-q', 'origin');
	sh(f.w, 'cherry-pick', sh(f.w, 'rev-parse', 'origin/task/b^2'));
	assert.throws(() => rebaseBranch({ repo: f.w, onto: 'origin/develop', upstream: f.blockerHead, branch: 'task/b' }), /origin has commits/);
});

test('pushRebased refuses a protected branch and a missing lease', () => {
	const { w } = fixture();
	assert.throws(() => pushRebased({ repo: w, lease: 'abc' }), /protected/);
	sh(w, 'checkout', '-q', '-b', 'task/x');
	assert.throws(() => pushRebased({ repo: w, lease: '' }), /lease/);
	sh(w, 'checkout', '-q', '-B', 'staging');
	assert.throws(() => pushRebased({ repo: w, lease: 'abc', also: ['staging'] }), /protected/);
});

// ---- stack.mjs retarget: rebase, push with a lease, then point the PR at where the blocker merged
const NOTE = stackNote({ number: 5, branch: 'task/a' });
function fakeGh({ dependent = {}, blocker = {} } = {}) {
	const calls = [];
	const run = (argv) => {
		calls.push(argv.join(' '));
		if (argv[0] === 'pr' && argv[1] === 'view' && argv[2] === '7')
			return JSON.stringify({ headRefName: 'task/b', baseRefName: 'task/a', body: `work\n\n${NOTE}`, ...dependent });
		if (argv[0] === 'pr' && argv[1] === 'view' && argv[2] === '5') return JSON.stringify({ state: 'MERGED', baseRefName: 'develop', ...blocker });
		if (argv[0] === 'pr' && argv[1] === 'edit') return '';
		throw new Error(`unexpected gh call: ${argv.join(' ')}`);
	};
	return { run, calls };
}

test('retarget rebases onto the merged-into branch, pushes with a lease, then retargets the PR', async () => {
	const { retargetFlow } = await import('../scripts/stack.mjs');
	const { w, origin, blockerHead } = squashed();
	const g = fakeGh({ blocker: { headRefOid: blockerHead } });
	const r = retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg: {}, gh: g.run });
	assert.equal(r.code, 0);
	assert.deepEqual(r.out, { status: 'rebased', pushed: true, retargeted: true });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), sh(w, 'rev-parse', 'HEAD'));
	assert.equal(sh(origin, 'rev-parse', 'task/b~1'), sh(origin, 'rev-parse', 'develop'), 'the branch sits on develop, not on the dead branch');
	assert.equal(g.calls.at(-1), 'pr edit 7 --base develop', 'the PR moves last, after the push');
	// GitHub already moved the base: nothing more to do
	const moved = fakeGh({ dependent: { baseRefName: 'develop' }, blocker: { headRefOid: blockerHead } });
	const again = retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg: {}, gh: moved.run });
	assert.deepEqual(again.out, { status: 'current', pushed: false, retargeted: false });
});

test("retarget fetches the blocker's last head from refs/pull when the worktree does not have it", async () => {
	const { retargetFlow } = await import('../scripts/stack.mjs');
	const { w, origin, dir } = squashed();
	// the blocker gained a commit the dependent never saw, then merged; GitHub keeps it under refs/pull/5/head
	const other = path.join(dir, 'late');
	execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' });
	configured(other);
	sh(other, 'checkout', '-q', '-b', 'late', 'origin/develop');
	fs.writeFileSync(path.join(other, 'late.txt'), 'late\n');
	sh(other, 'add', '-A');
	sh(other, 'commit', '-q', '-m', 'late');
	const lateHead = sh(other, 'rev-parse', 'HEAD');
	sh(other, 'push', '-q', 'origin', 'HEAD:refs/pull/5/head');
	assert.throws(() => sh(w, 'cat-file', '-e', `${lateHead}^{commit}`));
	const r = retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg: {}, gh: fakeGh({ blocker: { headRefOid: lateHead } }).run });
	assert.equal(r.code, 0, JSON.stringify(r.out));
	assert.equal(sh(w, 'cat-file', '-t', lateHead), 'commit');
});

test('retarget on a conflict aborts, points the PR at the live base and exits 4 without pushing', async () => {
	const { retargetFlow, CONFLICT } = await import('../scripts/stack.mjs');
	const { w, write, commit, origin } = fixture();
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a.txt', '1\n');
	commit('a1');
	const blockerHead = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('base.txt', 'one\nDEPENDENT\nthree\n');
	commit('b1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	const tip = sh(origin, 'rev-parse', 'task/b');
	sh(w, 'checkout', '-q', 'develop');
	write('base.txt', 'one\nTRUNK\nthree\n');
	commit('trunk change');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	const g = fakeGh({ blocker: { headRefOid: blockerHead } });
	const r = retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg: {}, gh: g.run });
	assert.equal(r.code, CONFLICT);
	assert.deepEqual(r.out, { status: 'conflict', files: ['base.txt'], retargeted: true });
	assert.equal(sh(origin, 'rev-parse', 'task/b'), tip, 'nothing pushed');
	assert.equal(sh(w, 'status', '--porcelain'), '');
});

// task/b = d0, x' (a cherry-pick of the blocker's later commit x), d1; the blocker task/a (a1, x) squash-merged into develop
function cherryPicked() {
	const f = fixture();
	const { w, write, commit } = f;
	sh(w, 'checkout', '-q', '-b', 'task/a');
	write('a1.txt', '1\n');
	commit('a1');
	sh(w, 'push', '-q', 'origin', 'task/a');
	sh(w, 'checkout', '-q', '-b', 'task/b');
	write('d0.txt', 'own work\n');
	commit('d0');
	const d0 = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', 'task/a');
	write('x.txt', 'x\n');
	commit('x');
	sh(w, 'push', '-q', 'origin', 'task/a');
	const blockerHead = sh(w, 'rev-parse', 'HEAD');
	sh(w, 'checkout', '-q', 'task/b');
	sh(w, 'cherry-pick', blockerHead);
	write('d1.txt', 'more own work\n');
	commit('d1');
	sh(w, 'push', '-q', 'origin', 'task/b');
	sh(w, 'checkout', '-q', 'develop');
	sh(w, 'merge', '-q', '--squash', 'task/a');
	commit('A squash');
	sh(w, 'push', '-q', 'origin', 'develop');
	sh(w, 'checkout', '-q', 'task/b');
	return { ...f, d0, blockerHead };
}

test("a blocker commit cherry-picked into the dependent never drops the dependent's own commits beneath it: it refuses", () => {
	const { w, origin, d0, blockerHead } = cherryPicked();
	const before = sh(w, 'rev-parse', 'HEAD');
	const r = rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b' });
	assert.equal(r.status, 'conflict');
	assert.deepEqual(r.files, []);
	assert.deepEqual(r.unaccounted, [d0]);
	assert.equal(sh(w, 'rev-parse', 'HEAD'), before, 'nothing rewritten');
	assert.equal(sh(origin, 'rev-parse', 'task/b'), before, 'nothing pushed');
	// a commit reachable from the head of a blocker lower in the chain is accounted for
	assert.equal(rebaseBranch({ repo: w, onto: 'origin/develop', upstream: blockerHead, branch: 'task/b', blockerHeads: [d0] }).status, 'rebased');
});

test('retarget exits 4 naming the commits it would drop, and counts the heads of the blockers below its blocker', async () => {
	const { retargetFlow, CONFLICT } = await import('../scripts/stack.mjs');
	const f = cherryPicked();
	const calls = [];
	const gh = (lowerNote) => (argv) => {
		calls.push(argv.join(' '));
		if (argv[1] === 'view' && argv[2] === '5')
			return JSON.stringify({ state: 'MERGED', baseRefName: 'develop', headRefOid: f.blockerHead, body: lowerNote ? `x\n\n${lowerNote}` : '' });
		if (argv[1] === 'view' && argv[2] === '4') return JSON.stringify({ headRefOid: f.d0, body: '' });
		return fakeGh().run(argv);
	};
	const before = sh(f.w, 'rev-parse', 'HEAD');
	const loud = retargetFlow({ pr: '7', worktree: f.w, to: 'develop', cfg: {}, gh: gh(null) });
	assert.equal(loud.code, CONFLICT);
	assert.deepEqual(loud.out.unaccounted, [f.d0]);
	assert.match(loud.out.message, /would drop/);
	assert.equal(sh(f.w, 'rev-parse', 'HEAD'), before);
	assert.equal(sh(f.origin, 'rev-parse', 'task/b'), before, 'nothing pushed');
	// #5 was itself stacked on #4, whose head holds d0: accounted for
	const ok = retargetFlow({ pr: '7', worktree: f.w, to: 'develop', cfg: {}, gh: gh(stackNote({ number: 4, branch: 'task/z' })) });
	assert.equal(ok.code, 0, JSON.stringify(ok.out));
	assert.ok(calls.some((c) => c.startsWith('pr view 4 ')));
});

test('retarget exits 5 and leaves the PR on its old base when the push fails', async () => {
	const { retargetFlow, PUSH_FAILED } = await import('../scripts/stack.mjs');
	const { w, origin, blockerHead } = squashed();
	const tip = sh(origin, 'rev-parse', 'task/b');
	sh(w, 'remote', 'set-url', '--push', 'origin', path.join(os.tmpdir(), 'df-no-such-origin.git'));
	const g = fakeGh({ blocker: { headRefOid: blockerHead } });
	const r = retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg: {}, gh: g.run });
	assert.equal(r.code, PUSH_FAILED, JSON.stringify(r.out));
	assert.equal(r.out.pushed, false);
	assert.ok(r.out.error);
	assert.equal(sh(origin, 'rev-parse', 'task/b'), tip);
	assert.ok(!g.calls.some((c) => c.startsWith('pr edit')), 'the PR is not retargeted');
});

test('retarget refuses, before changing anything, a blocker that did not merge or merged elsewhere, and a PR without the note', async () => {
	const { retargetFlow } = await import('../scripts/stack.mjs');
	const { w, origin, blockerHead } = squashed();
	const tip = sh(origin, 'rev-parse', 'task/b');
	const head = sh(w, 'rev-parse', 'HEAD');
	const go =
		(g, cfg = {}) =>
		() =>
			retargetFlow({ pr: '7', worktree: w, to: 'develop', cfg, gh: g.run });
	assert.throws(go(fakeGh({ blocker: { state: 'OPEN', headRefOid: blockerHead } })), /not merged/);
	assert.throws(go(fakeGh({ blocker: { baseRefName: 'main', headRefOid: blockerHead } })), /merged into main, not develop/);
	assert.throws(go(fakeGh({ dependent: { body: 'no note' }, blocker: { headRefOid: blockerHead } })), /carries no stack note/);
	assert.throws(go(fakeGh(), { git: { baseBranch: 'task/b' } }), /protected/);
	assert.equal(sh(origin, 'rev-parse', 'task/b'), tip);
	assert.equal(sh(w, 'rev-parse', 'HEAD'), head);
});
