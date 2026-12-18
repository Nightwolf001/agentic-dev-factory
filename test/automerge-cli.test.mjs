import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { EXIT, mergeArgs } from '../scripts/automerge-lib.mjs';
import { run } from '../scripts/automerge.mjs';

const cfg = {
	autoMerge: { enabled: true, label: 'auto-merge', maxSize: 'small', method: 'squash' },
	pr: { sizeLabels: { small: 100, medium: 500, large: null } },
	review: { bugbot: false, bugbotAuthor: 'cursor[bot]' },
	tasks: { blockedLabel: 'factory-blocked', questionLabel: 'factory-question' },
};
const withCfg = (over) => ({ ...cfg, ...over });
const bugbotCfg = withCfg({ review: { bugbot: true, bugbotAuthor: 'cursor[bot]' } });
const thread = (resolved, login) => ({ isResolved: resolved, comments: { nodes: [{ author: { login } }] } });

// A non-draft, CLEAN, 40-line PR at commit abc123.
const view = (over = {}) => ({
	number: 7,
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
	statusCheckRollup: [],
	...over,
});

// Fake gh and qa that record every argv. Nothing here can reach a real gh or qa.
function harness({
	pr = view(),
	threads,
	graphql,
	ghThrows = {},
	verifyStatus = 0,
	review = { clean: true, triggered: [] },
	reviewedHead = null,
	config = cfg,
	blocker = {},
	bases = {},
	diff = '',
	releaseStatus = null,
	behind = false,
	records = [],
} = {}) {
	const ghCalls = [];
	const wt = fs.mkdtempSync(path.join(root, 'wt-'));
	// review records in the worktree, as qa writes them: { head, axis, at }
	for (const r of records) {
		fs.mkdirSync(path.join(wt, '.dev-factory', 'review'), { recursive: true });
		fs.writeFileSync(path.join(wt, '.dev-factory', 'review', `${r.head}-${r.axis}.json`), JSON.stringify(r));
	}
	// a fake git: fetch succeeds; merge-base --is-ancestor answers from `behind` (a boolean, an Error, or (base, head) => boolean)
	const gitCalls = [];
	const git = (argv, cwd) => {
		gitCalls.push({ argv, cwd });
		if (argv[0] === 'fetch') {
			if (behind instanceof Error) throw behind;
			return '';
		}
		if (argv[0] === 'merge-base' && argv[1] === '--is-ancestor') {
			const base = argv[2].replace('refs/remotes/origin/', '');
			const lacks = typeof behind === 'function' ? behind(base, argv[3]) : behind;
			if (lacks) throw Object.assign(new Error('not an ancestor'), { status: 1 });
			return '';
		}
		throw new Error(`unexpected git call: ${argv.join(' ')}`);
	};
	const qaCalls = [];
	const gh = (argv) => {
		ghCalls.push(argv);
		const key = argv.slice(0, 2).join(' ');
		if (ghThrows[key]) throw new Error(ghThrows[key]);
		if (key === 'pr view' && argv[2] !== String(pr.number)) {
			// the blocker of a stacked PR: { number: 'OPEN' | 'MERGED' | 'CLOSED' | Error }
			const state = blocker[argv[2]];
			if (state instanceof Error || state === undefined) throw state ?? new Error(`unexpected gh call: ${argv.join(' ')}`);
			// or { state, base } when the test cares where the blocker merged
			return JSON.stringify(typeof state === 'object' ? { state: state.state, baseRefName: state.base } : { state });
		}
		if (key === 'pr view') return JSON.stringify(pr);
		if (key === 'repo view') return JSON.stringify({ owner: { login: 'acme' }, name: 'shop' });
		if (key === 'api graphql') {
			if (graphql instanceof Error) throw graphql;
			return (
				graphql ??
				JSON.stringify({
					data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads ?? [] } } } },
				})
			);
		}
		// the base branch of a PR that is not on a trunk: bases[name] = { sha, merged: [{ number, headRefOid }] } | 'gone' | Error
		const ref = /^repos\/\{owner\}\/\{repo\}\/git\/ref\/heads\/(.+)$/.exec(argv[1] ?? '');
		if (argv[0] === 'api' && ref && bases[ref[1]] !== undefined) {
			const b = bases[ref[1]];
			if (b instanceof Error) throw b;
			if (b === 'gone') throw Object.assign(new Error('gh: Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' });
			return `${b.sha}\n`;
		}
		if (key === 'pr list' && argv.includes('merged')) {
			const b = bases[argv[argv.indexOf('--head') + 1]];
			return JSON.stringify(b?.merged ?? []);
		}
		// the PR's diff: a string, or an Error when gh cannot give it
		if (key === 'pr diff') {
			if (diff instanceof Error) throw diff;
			return diff;
		}
		if (key === 'pr ready' || key === 'pr merge') return '';
		throw new Error(`unexpected gh call: ${argv.join(' ')}`);
	};
	const qa = (argv) => {
		qaCalls.push(argv);
		if (argv[0] === 'verify') return { status: verifyStatus, stdout: '' };
		if (argv[0] === 'review' && argv[1] === 'status') {
			// like qa: the head asked for is the one described; with no --head it is the worktree's own HEAD, here a stale commit
			const i = argv.indexOf('--head');
			const asked = i === -1 ? 'stale000' : argv[i + 1];
			const known = reviewedHead === null || reviewedHead === asked;
			return { status: 0, stdout: JSON.stringify({ head: asked, ...(known ? review : { clean: false, triggered: [] }) }) };
		}
		// the release check at the head: { status, json } as qa release status answers
		if (argv[0] === 'release' && argv[1] === 'status' && releaseStatus)
			return { status: releaseStatus.status ?? 0, stdout: JSON.stringify(releaseStatus.json) };
		throw new Error(`unexpected qa call: ${argv.join(' ')}`);
	};
	const writes = () => ghCalls.filter((a) => a[0] === 'pr' && (a[1] === 'ready' || a[1] === 'merge'));
	// the labels go in a file, one per line, as the tick writes them; the worktree is a real directory
	const args = (extra = [], labels = '') => {
		const file = path.join(wt, '..', `${path.basename(wt)}-labels.txt`);
		fs.writeFileSync(file, labels);
		return ['run', '--pr', '7', '--key', 'APP-1', '--labels-file', file, '--worktree', wt, ...extra];
	};
	const record = path.join(wt, '.dev-factory', 'automerge.json');
	return { deps: { gh, qa, git, cfg: config }, ghCalls, qaCalls, gitCalls, writes, wt, args, record };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-automerge-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('an eligible non-draft PR merges with exactly the merge argv, pinned to the head of the view it decided on', async () => {
	const h = harness();
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.DONE);
	assert.equal(result.action, 'merged');
	assert.equal(result.via, 'small');
	assert.equal(result.pr, 7);
	assert.equal(result.head, 'abc123');
	assert.equal(result.lines, 40);
	assert.deepEqual(h.writes(), [mergeArgs({ pr: 7, head: 'abc123', method: 'squash' })]);
	assert.deepEqual(h.writes()[0].slice(-2), ['--match-head-commit', 'abc123']);
	assert.equal(h.ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'view').length, 1, 'one view, so the pinned commit is the one that was checked');
	assert.ok(!h.writes()[0].includes('--admin') && !h.writes()[0].includes('--auto'));
	assert.deepEqual(h.ghCalls.at(-1), h.writes()[0], 'the merge is the last call');
});

test('the PR is read with the fields the decision needs', async () => {
	const h = harness();
	await run(h.args(), h.deps);
	const v = h.ghCalls[0];
	assert.deepEqual(v.slice(0, 3), ['pr', 'view', '7']);
	assert.equal(v[3], '--json');
	for (const f of [
		'number',
		'state',
		'isDraft',
		'headRefOid',
		'headRefName',
		'mergeStateStatus',
		'reviewDecision',
		'additions',
		'deletions',
		'body',
		'statusCheckRollup',
		'baseRefName',
		'title',
		'labels',
	])
		assert.ok(v[4].split(',').includes(f), f);
});

test('an eligible draft is made ready with exactly one gh pr ready and no merge', async () => {
	const h = harness({ pr: view({ isDraft: true, mergeStateStatus: 'UNSTABLE' }) });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.DONE);
	assert.equal(result.action, 'ready');
	assert.deepEqual(h.writes(), [['pr', 'ready', '7']]);
});

test('--dry-run performs no write and still says what it would do', async () => {
	for (const [pr, action] of [
		[view(), 'merge'],
		[view({ isDraft: true }), 'ready'],
	]) {
		const h = harness({ pr });
		const { code, result } = await run(h.args(['--dry-run']), h.deps);
		assert.equal(code, EXIT.DONE);
		assert.equal(result.action, action);
		assert.equal(result.dryRun, true);
		assert.deepEqual(h.writes(), []);
	}
});

test('off, wait and refused make no write and exit 12, 10 and 11', async () => {
	const off = harness({ config: withCfg({ autoMerge: { ...cfg.autoMerge, enabled: false } }) });
	let r = await run(off.args(), off.deps);
	assert.equal(r.code, EXIT.OFF);
	assert.equal(r.result.action, 'off');
	assert.deepEqual(off.writes(), []);

	const big = harness({ pr: view({ additions: 900, deletions: 0 }) });
	r = await run(big.args(), big.deps);
	assert.equal(r.code, EXIT.OFF, 'neither small nor labelled is a PR for a person');
	assert.equal(r.result.action, 'off');
	assert.deepEqual(big.writes(), []);

	const wait = harness({ pr: view({ mergeStateStatus: 'BLOCKED' }) });
	r = await run(wait.args(), wait.deps);
	assert.equal(r.code, EXIT.WAIT);
	assert.equal(r.result.action, 'wait');
	assert.match(r.result.reasons.join(' '), /BLOCKED/);
	assert.deepEqual(wait.writes(), []);

	const refused = harness({ verifyStatus: 1 });
	r = await run(refused.args(), refused.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.equal(r.result.action, 'refused');
	assert.deepEqual(r.result.reasons, ['QA has not passed at this commit']);
	assert.deepEqual(refused.writes(), []);
});

test('a labelled larger PR merges via the label, with labels read from --labels-file one per line, trimmed', async () => {
	const h = harness({ pr: view({ additions: 900, deletions: 100 }) });
	const { code, result } = await run(h.args([], ' bug \n\n  auto-merge \r\n\n'), h.deps);
	assert.equal(code, EXIT.DONE);
	assert.equal(result.action, 'merged');
	assert.equal(result.via, 'label');
	assert.deepEqual(result.notes, ['labelled task, 1000 changed lines']);
});

test('a label file is read line by line: a comma is part of a label, and an empty file is no labels', async () => {
	const comma = harness({ pr: view({ additions: 900 }) });
	assert.equal((await run(comma.args([], 'bug,auto-merge\n'), comma.deps)).result.action, 'off', 'one label named "bug,auto-merge"');
	const empty = harness();
	const r = await run(empty.args([], ''), empty.deps);
	assert.equal(r.result.action, 'merged', 'a small PR needs no label');
	assert.equal(r.result.via, 'small');
});

test('a parked label refuses', async () => {
	const h = harness();
	const { code, result } = await run(h.args([], 'factory-blocked\n'), h.deps);
	assert.equal(code, EXIT.REFUSED);
	assert.deepEqual(result.reasons, ['the task is parked']);
	assert.deepEqual(h.writes(), []);
});

test('a missing, unreadable or absent label file is failed/21 before anything is asked', async () => {
	const h = harness();
	const missing = h.args().map((a, i, all) => (all[i - 1] === '--labels-file' ? path.join(h.wt, 'nope.txt') : a));
	const dir = h.args().map((a, i, all) => (all[i - 1] === '--labels-file' ? h.wt : a));
	const absent = h.args().filter((a, i, all) => a !== '--labels-file' && all[i - 1] !== '--labels-file');
	for (const argv of [missing, dir, absent]) {
		const { code, result } = await run(argv, h.deps);
		assert.equal(code, EXIT.UNKNOWN, argv.join(' '));
		assert.equal(result.action, 'failed');
	}
	assert.deepEqual(h.ghCalls, []);
	assert.deepEqual(h.qaCalls, []);
});

test('the readied head is recorded by the script itself, only after a successful gh pr ready', async () => {
	const h = harness({ pr: view({ isDraft: true }) });
	assert.equal((await run(h.args(), h.deps)).result.action, 'ready');
	assert.deepEqual(JSON.parse(fs.readFileSync(h.record, 'utf8')), { readied: 'abc123', pr: 7 });

	const dry = harness({ pr: view({ isDraft: true }) });
	await run(dry.args(['--dry-run']), dry.deps);
	assert.equal(fs.existsSync(dry.record), false, 'a dry run records nothing');

	const failedReady = harness({ pr: view({ isDraft: true }), ghThrows: { 'pr ready': 'boom' } });
	assert.equal((await run(failedReady.args(), failedReady.deps)).result.action, 'failed');
	assert.equal(fs.existsSync(failedReady.record), false, 'a ready that failed records nothing');

	const merged = harness();
	assert.equal((await run(merged.args(), merged.deps)).result.action, 'merged');
	assert.equal(fs.existsSync(merged.record), false, 'a merge records nothing');
});

test('a record that cannot be written leaves the ready reported, with a note, and nothing more', async () => {
	const h = harness({ pr: view({ isDraft: true }) });
	fs.writeFileSync(path.join(h.wt, '.dev-factory'), 'a file where the folder should be');
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.DONE);
	assert.equal(result.action, 'ready');
	assert.match(result.notes.join(' '), /could not record the readied head/);
	assert.deepEqual(h.writes(), [['pr', 'ready', '7']], 'one write, never retried');
});

test('a draft a person re-drafted at the recorded head is refused; an older head, another PR or a bad record is readied', async () => {
	const write = (h, rec) => {
		fs.mkdirSync(path.dirname(h.record), { recursive: true });
		fs.writeFileSync(h.record, typeof rec === 'string' ? rec : JSON.stringify(rec));
	};
	const again = harness({ pr: view({ isDraft: true }) });
	write(again, { readied: 'abc123', pr: 7 });
	const r = await run(again.args(), again.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.result.reasons.join(' '), /draft again/);
	assert.deepEqual(again.writes(), []);

	for (const rec of [{ readied: 'old999', pr: 7 }, { readied: 'abc123', pr: 8 }, { readied: 'abc123' }, 'not json', '[]', 'null']) {
		const h = harness({ pr: view({ isDraft: true }) });
		write(h, rec);
		assert.equal((await run(h.args(), h.deps)).result.action, 'ready', JSON.stringify(rec));
		assert.deepEqual(JSON.parse(fs.readFileSync(h.record, 'utf8')), { readied: 'abc123', pr: 7 });
	}
});

test('the readied head is no longer taken from the command line, and --labels is gone', async () => {
	for (const extra of [
		['--readied-head', 'abc123'],
		['--labels', 'auto-merge'],
		['--labels', ''],
	]) {
		const h = harness({ pr: view({ isDraft: true }) });
		const { code, result } = await run(h.args(extra), h.deps);
		assert.equal(code, EXIT.UNKNOWN, extra.join(' '));
		assert.equal(result.action, 'failed');
		assert.deepEqual(h.ghCalls, []);
		assert.deepEqual(h.qaCalls, []);
	}
});

test('a --key that is not a plain key, or a --worktree that is not a directory, is failed/21 before anything is asked', async () => {
	const h = harness();
	const swap = (flag, value) => h.args().map((a, i, all) => (all[i - 1] === flag ? value : a));
	for (const key of ['$(id)', 'APP-1;ls', 'a b', '-x', '', '`x`', 'APP-1\n', '"q"', '../x']) {
		const { code, result } = await run(swap('--key', key), h.deps);
		assert.equal(code, EXIT.UNKNOWN, key);
		assert.equal(result.action, 'failed');
	}
	for (const ok of ['APP-1', 'TASK-000', 'GH#12', 'proj.x_1']) assert.notEqual((await run(swap('--key', ok), h.deps)).result.action, 'failed', ok);
	const file = path.join(h.wt, 'plain-file');
	fs.writeFileSync(file, '');
	for (const wt of [path.join(h.wt, 'missing'), file]) {
		const g = harness();
		const { code, result } = await run(
			g.args().map((a, i, all) => (all[i - 1] === '--worktree' ? wt : a)),
			g.deps,
		);
		assert.equal(code, EXIT.UNKNOWN, wt);
		assert.equal(result.action, 'failed');
		assert.deepEqual(g.ghCalls, []);
		assert.deepEqual(g.qaCalls, []);
	}
});

test('a failing pr view is failed/21 with no write', async () => {
	const h = harness({ ghThrows: { 'pr view': 'gh: not logged in' } });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.UNKNOWN);
	assert.equal(result.action, 'failed');
	assert.match(result.reasons.join(' '), /not logged in/);
	assert.deepEqual(h.writes(), []);
});

test('a merge that throws (the head moved) is failed/21 and is not retried or replaced', async () => {
	const h = harness({ ghThrows: { 'pr merge': 'head branch was modified' } });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.UNKNOWN);
	assert.equal(result.action, 'failed');
	assert.match(result.reasons.join(' '), /head branch was modified/);
	assert.equal(h.writes().length, 1, 'exactly one attempt');
	assert.equal(h.ghCalls.filter((a) => a[1] === 'ready').length, 0);
});

test('a ready call that throws is failed/21', async () => {
	const h = harness({ pr: view({ isDraft: true }), ghThrows: { 'pr ready': 'boom' } });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.UNKNOWN);
	assert.equal(result.action, 'failed');
	assert.equal(h.writes().length, 1);
});

test('bad input is failed/21 before anything is asked or written', async () => {
	const h = harness();
	const ok = h.args();
	const wt = h.wt;
	const tail = ['--labels-file', ok[ok.indexOf('--labels-file') + 1]];
	for (const bad of [
		['run', '--pr', 'x', '--key', 'K', '--worktree', wt, ...tail],
		['run', '--pr', '0', '--key', 'K', '--worktree', wt, ...tail],
		['run', '--pr', '7', '--worktree', wt, ...tail],
		['run', '--pr', '7', '--key', 'K', ...tail],
		...['1e1', '0x10', '-3', '07x', '', ' 7', '7.0', '99999999999999999999'].map((pr) => [
			'run',
			'--pr',
			pr,
			'--key',
			'K',
			'--worktree',
			wt,
			...tail,
		]),
		['run', '--pr', '7', '--key', 'K', '--worktree', wt, ...tail, '--merge-now'],
		['run', '--key', 'K', '--worktree', wt, ...tail, '--pr'],
		['run', '--pr', '--key', 'K', '--worktree', wt, ...tail],
	]) {
		const { code, result } = await run(bad, h.deps);
		assert.equal(code, EXIT.UNKNOWN, bad.join(' '));
		assert.equal(result.action, 'failed');
		assert.deepEqual(h.ghCalls, []);
		assert.deepEqual(h.qaCalls, []);
	}
});

test('a PR that is neither small nor labelled is off right after the view: no qa, no Bugbot, no blocker call', async () => {
	const body = 'This PR is stacked on PR #5 (branch `x`)';
	for (const config of [cfg, bugbotCfg]) {
		const h = harness({ config, pr: view({ additions: 900, body }) });
		const deps = {
			...h.deps,
			qa: (argv) => {
				h.qaCalls.push(argv);
				throw new Error('qa hiccup');
			},
		};
		const { code, result } = await run(h.args(), deps);
		assert.equal(code, EXIT.OFF);
		assert.equal(result.action, 'off');
		assert.deepEqual(
			h.ghCalls.map((a) => a.slice(0, 3).join(' ')),
			['pr view 7'],
		);
		assert.deepEqual(h.qaCalls, []);
	}
});

test('a stacked PR asks for its blocker state and waits until the blocker is merged', async () => {
	const body = 'This PR is stacked on PR #5 (branch `task/APP-0-y`): review only the commits after it.';
	for (const [state, reason] of [
		['OPEN', 'its blocker PR #5 is not merged yet'],
		['CLOSED', 'its blocker PR #5 was closed without merging'],
		[new Error('gh: timeout'), 'its blocker PR #5 state is unknown'],
		['', 'its blocker PR #5 state is unknown'],
	]) {
		for (const isDraft of [false, true]) {
			const h = harness({ pr: view({ body, isDraft }), blocker: { 5: state } });
			const { code, result } = await run(h.args(), h.deps);
			assert.equal(code, EXIT.WAIT, String(state));
			assert.deepEqual(result.reasons, [reason], String(state));
			assert.deepEqual(h.writes(), []);
			assert.ok(
				h.ghCalls.some((a) => a.join(' ') === 'pr view 5 --json state,baseRefName'),
				'the blocker is read by its number',
			);
		}
	}
	const merged = harness({ pr: view({ body }), blocker: { 5: 'MERGED' } });
	const r = await run(merged.args(), merged.deps);
	assert.equal(r.result.action, 'merged');
	assert.ok(r.result.notes.includes('stacked on PR #5'));
});

test('a stacked PR whose blocker merged is refused until it is rebased and retargeted, then merges', async () => {
	const body = 'This PR is stacked on PR #5 (branch `task/APP-0-y`): review only the commits after it.';
	const stale = harness({
		pr: view({ body, baseRefName: 'task/APP-0-y' }),
		blocker: { 5: { state: 'MERGED', base: 'develop' } },
		bases: { 'task/APP-0-y': { sha: 'f00d', merged: [{ number: 5, headRefOid: 'f00d' }] } },
	});
	const refused = await run(stale.args(), stale.deps);
	assert.equal(refused.code, EXIT.REFUSED);
	assert.deepEqual(refused.result.reasons, ['base is a merged branch (PR #5); rebase first']);
	assert.deepEqual(stale.writes(), []);
	const moved = harness({ pr: view({ body, baseRefName: 'develop' }), blocker: { 5: { state: 'MERGED', base: 'develop' } } });
	assert.equal((await run(moved.args(), moved.deps)).result.action, 'merged');
});

test('a PR whose base branch is gone is refused; one that is live merges; an unreadable one waits', async () => {
	const pr = view({ baseRefName: 'feat/shared' });
	const gone = harness({ pr, bases: { 'feat/shared': 'gone' } });
	const r = await run(gone.args(), gone.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.deepEqual(r.result.reasons, ['base branch feat/shared no longer exists; rebase first']);
	assert.deepEqual(gone.writes(), []);
	// a merged PR from the branch that has moved on since (a new tip) is a live branch
	const live = harness({ pr, bases: { 'feat/shared': { sha: 'new1', merged: [{ number: 3, headRefOid: 'old1' }] } } });
	assert.equal((await run(live.args(), live.deps)).result.action, 'merged');
	const unknown = harness({ pr, bases: { 'feat/shared': new Error('gh: connection reset') } });
	const w = await run(unknown.args(), unknown.deps);
	assert.equal(w.code, EXIT.WAIT);
	assert.deepEqual(w.result.reasons, ['base branch feat/shared state unknown']);
});

test('a base listed in pr.sharedBranches is never called dead, even when its tip is a merged PR head', async () => {
	const config = withCfg({ pr: { ...cfg.pr, sharedBranches: ['qa'] } });
	const h = harness({ pr: view({ baseRefName: 'qa' }), config, bases: { qa: { sha: 'f00d', merged: [{ number: 9, headRefOid: 'f00d' }] } } });
	assert.equal((await run(h.args(), h.deps)).result.action, 'merged');
	assert.ok(!h.ghCalls.some((a) => a[0] === 'api'));
});

test('a PR on a trunk or configured shared branch makes no base-branch call', async () => {
	for (const baseRefName of ['main', 'develop', 'staging', undefined]) {
		const h = harness({ pr: view({ baseRefName }), config: withCfg({ git: { baseBranch: 'staging' } }) });
		// with no base name, whether the head holds its tip is unknown, which waits
		assert.equal((await run(h.args(), h.deps)).result.action, baseRefName ? 'merged' : 'wait', String(baseRefName));
		assert.ok(!h.ghCalls.some((a) => a[0] === 'api' || (a[0] === 'pr' && a[1] === 'list')), String(baseRefName));
	}
});

test('a PR that is not stacked makes no blocker call', async () => {
	const h = harness({ pr: view({ body: 'Just a summary that mentions PR #5.' }) });
	assert.equal((await run(h.args(), h.deps)).result.action, 'merged');
	assert.equal(h.ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'view').length, 1);
});

test('verified is qa verify at the viewed head, and review is the JSON of qa review status', async () => {
	const h = harness();
	await run(h.args(), h.deps);
	assert.deepEqual(h.qaCalls[0], ['verify', '--head', 'abc123', '--key', 'APP-1', '--require-review', 'true', '--worktree', h.wt]);
	assert.deepEqual(h.qaCalls[1], ['review', 'status', '--head', 'abc123', '--worktree', h.wt]);

	const dirty = harness({ review: { clean: false, triggered: [] } });
	assert.equal((await run(dirty.args(), dirty.deps)).result.reasons[0], 'review not clean');
	const triggered = harness({ review: { clean: true, triggered: ['security'] } });
	assert.match((await run(triggered.args(), triggered.deps)).result.reasons[0], /specialist review step is required \(security\)/);
});

const cleanAxis = { counts: { critical: 0, high: 0, medium: 0, low: 0 }, blocking: 0 };
const core = { spec: cleanAxis, standards: cleanAxis };

test('a PR whose security review is recorded clean at its head merges', async () => {
	const h = harness({ review: { clean: true, triggered: ['security'], axes: { ...core, security: cleanAxis } } });
	const r = await run(h.args(), h.deps);
	assert.equal(r.result.action, 'merged', r.result.reasons.join('|'));
	assert.equal(h.writes().length, 1);
});

test('a PR whose security review is for an older commit waits, naming that commit', async () => {
	const h = harness({
		review: { clean: false, triggered: ['security'], axes: { ...core, security: null } },
		records: [
			{ head: 'aaa1111', axis: 'security', at: '2026-12-01T00:00:00Z' },
			{ head: 'def5678', axis: 'security', at: '2026-12-02T00:00:00Z' },
			{ head: 'abc123', axis: 'spec', at: '2026-12-03T00:00:00Z' },
		],
	});
	const r = await run(h.args(), h.deps);
	assert.equal(r.code, EXIT.WAIT);
	assert.deepEqual(r.result.reasons, ['the security review covers def5678, not abc123: review again']);
	assert.deepEqual(h.writes(), []);
});

test('a PR that triggered the hardware step is refused, even recorded clean', async () => {
	const h = harness({ review: { clean: true, triggered: ['hardware'], axes: { ...core, hardware: cleanAxis } } });
	const r = await run(h.args(), h.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.result.reasons.join('|'), /hardware review is required/);
	assert.deepEqual(h.writes(), []);
});

test('the base is fetched and the head asked whether it holds its tip; behind or unknown waits', async () => {
	const ok = harness();
	await run(ok.args(), ok.deps);
	assert.deepEqual(
		ok.gitCalls.map((c) => c.argv),
		[
			['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
			['merge-base', '--is-ancestor', 'refs/remotes/origin/main', 'abc123'],
		],
	);
	assert.ok(ok.gitCalls.every((c) => c.cwd === ok.wt));

	const behind = harness({ behind: true });
	const r = await run(behind.args(), behind.deps);
	assert.equal(r.code, EXIT.WAIT);
	assert.deepEqual(r.result.reasons, ['the branch is behind main: merge main and test again']);
	assert.deepEqual(behind.writes(), []);

	const offline = harness({ behind: new Error('could not read from remote') });
	const u = await run(offline.args(), offline.deps);
	assert.equal(u.code, EXIT.WAIT);
	assert.deepEqual(u.result.reasons, ['whether the branch holds the tip of main is unknown']);
});

test('a stack of three: main moves after the middle PR was tested, so it waits until its head holds main and passed QA there', async () => {
	// #5 merged into main, #6 (the middle) was retargeted onto main and tested at abc123; then main gained m2 (say #4 landed)
	const body = 'This PR is stacked on PR #5 (branch `task/APP-0-y`): review only the commits after it.';
	const mainTip = 'm2';
	const holds = { abc123: ['m1'], fff999: ['m1', 'm2'] };
	const behind = (base, head) => !(holds[head] ?? []).includes(mainTip);
	const stale = harness({ pr: view({ body }), blocker: { 5: 'MERGED' }, behind });
	const r = await run(stale.args(), stale.deps);
	assert.equal(r.result.action, 'wait');
	assert.deepEqual(r.result.reasons, ['the branch is behind main: merge main and test again']);
	assert.deepEqual(stale.writes(), []);

	// main merged in at fff999 and QA passed at that head: it merges, pinned to it
	const fresh = harness({ pr: view({ body, headRefOid: 'fff999' }), blocker: { 5: 'MERGED' }, behind });
	const m = await run(fresh.args(), fresh.deps);
	assert.equal(m.result.action, 'merged', m.result.reasons.join('|'));
	assert.deepEqual(fresh.qaCalls[0].slice(0, 3), ['verify', '--head', 'fff999']);
	assert.deepEqual(fresh.writes(), [mergeArgs({ pr: 7, head: 'fff999', method: 'squash' })]);

	// the third PR, still on the middle one's branch, waits for its blocker as before
	const third = harness({
		pr: view({ body: 'This PR is stacked on PR #6', baseRefName: 'task/APP-1-x' }),
		blocker: { 6: 'OPEN' },
		bases: { 'task/APP-1-x': { sha: 'fff999', merged: [] } },
	});
	assert.match((await run(third.args(), third.deps)).result.reasons.join('|'), /its blocker PR #6 is not merged yet/);
});

test('the review is read at the PR head: no records for that head is refused, and a reply about another commit is failed/21', async () => {
	const none = harness({ reviewedHead: 'old111' });
	const r = await run(none.args(), none.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.equal(r.result.reasons[0], 'review not clean');
	assert.deepEqual(none.writes(), []);

	for (const reply of [
		{ head: 'old111', clean: true, triggered: [] },
		{ clean: true, triggered: [] },
	]) {
		const h = harness();
		const deps = { ...h.deps, qa: (argv) => (argv[0] === 'verify' ? { status: 0, stdout: '' } : { status: 0, stdout: JSON.stringify(reply) }) };
		const { code, result } = await run(h.args(), deps);
		assert.equal(code, EXIT.UNKNOWN, JSON.stringify(reply));
		assert.equal(result.action, 'failed');
		assert.match(result.reasons.join(' '), /another commit/);
		assert.deepEqual(h.writes(), []);
	}
});

test('qa review status that fails or prints no JSON is failed/21, never a clean review', async () => {
	for (const bad of [
		{ status: 1, stdout: '' },
		{ status: 0, stdout: 'not json' },
	]) {
		const h = harness();
		const deps = { ...h.deps, qa: (argv) => (argv[0] === 'verify' ? { status: 0, stdout: '' } : bad) };
		const { code, result } = await run(h.args(), deps);
		assert.equal(code, EXIT.UNKNOWN);
		assert.equal(result.action, 'failed');
		assert.deepEqual(h.writes(), []);
	}
});

test('with Bugbot off nothing is asked of GitHub about it', async () => {
	const h = harness();
	await run(h.args(), h.deps);
	assert.deepEqual(
		h.ghCalls.map((a) => a.slice(0, 2).join(' ')),
		// the diff is read for a secure-version bump, whatever Bugbot's setting
		['pr view', 'pr diff', 'pr merge'],
	);
});

test('with Bugbot on, unresolved threads by the bot author come from a graphql query, never a mutation', async () => {
	const h = harness({ config: bugbotCfg, threads: [thread(false, 'cursor[bot]'), thread(true, 'cursor[bot]'), thread(false, 'someone')] });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.WAIT);
	assert.equal(result.action, 'wait');
	assert.match(result.reasons.join(' '), /1 bot review thread\(s\) unresolved/);
	assert.deepEqual(h.writes(), []);
	const q = h.ghCalls.find((a) => a[0] === 'api');
	assert.deepEqual(q.slice(0, 2), ['api', 'graphql']);
	const text = q.join(' ');
	assert.match(text, /query=query\(/);
	assert.doesNotMatch(text, /mutation/i);
	const pairs = (a) => a.slice(2).reduce((o, x, i, all) => (i % 2 === 0 ? [...o, [x, all[i + 1]]] : o), []);
	assert.deepEqual(pairs(q).slice(1), [
		['-f', 'owner=acme'],
		['-f', 'name=shop'],
		['-F', 'n=7'],
	]);
});

test('with Bugbot on and nothing open or pending, the PR merges', async () => {
	const h = harness({
		config: bugbotCfg,
		threads: [thread(true, 'cursor[bot]')],
		pr: view({
			statusCheckRollup: [
				{ name: 'build', status: 'IN_PROGRESS' },
				{ name: 'Cursor Bugbot', status: 'COMPLETED' },
			],
		}),
	});
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.DONE);
	assert.equal(result.action, 'merged');
});

test('a Bugbot check that is not completed is pending and waits; another check is not Bugbot', async () => {
	const h = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [{ name: 'Cursor Bugbot', status: 'IN_PROGRESS' }] }) });
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.WAIT);
	assert.match(result.reasons.join(' '), /still running/);
	const other = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [{ name: 'lint', status: 'IN_PROGRESS' }] }) });
	const r = await run(other.args(), other.deps);
	assert.equal(r.result.action, 'wait', 'with only another check, Bugbot has not run yet');
	assert.deepEqual(r.result.reasons, ['the bot review has not run at this commit']);
});

test('with Bugbot on and no Bugbot check at this commit, the PR waits and nothing is written', async () => {
	for (const statusCheckRollup of [[], [{ name: 'lint', status: 'COMPLETED' }], [{ context: 'ci/build', state: 'SUCCESS' }]]) {
		for (const isDraft of [false, true]) {
			const h = harness({ config: bugbotCfg, pr: view({ statusCheckRollup, isDraft }) });
			const { code, result } = await run(h.args(), h.deps);
			assert.equal(code, EXIT.WAIT, JSON.stringify(statusCheckRollup));
			assert.deepEqual(result.reasons, ['the bot review has not run at this commit']);
			assert.deepEqual(h.writes(), []);
		}
	}
	const ran = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [{ name: 'Cursor Bugbot', status: 'COMPLETED' }] }) });
	assert.equal((await run(ran.args(), ran.deps)).result.action, 'merged', 'a completed Bugbot check with no threads merges');
	const off = harness({ pr: view({ statusCheckRollup: [] }) });
	assert.equal((await run(off.args(), off.deps)).result.action, 'merged', 'with Bugbot off nothing changes');
});

test('a Bugbot fetch that fails or has an unexpected shape waits as unknown, never as zero', async () => {
	for (const o of [
		{ graphql: new Error('network') },
		{ graphql: JSON.stringify({ data: null }) },
		{ graphql: 'not json' },
		{ graphql: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } }) },
		{ pr: view({ statusCheckRollup: undefined }) },
		{ ghThrows: { 'repo view': 'no repo' } },
	]) {
		const h = harness({ config: bugbotCfg, ...o });
		const { code, result } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.WAIT, JSON.stringify(o));
		assert.equal(result.action, 'wait');
		assert.match(result.reasons.join(' '), /bot review state unknown/);
		assert.deepEqual(h.writes(), []);
	}
});

test('automerge.mjs runs outside the agents sandbox, where gh can reach the network and its credentials', () => {
	const settings = JSON.parse(fs.readFileSync(new URL('../settings.factory.json', import.meta.url), 'utf8'));
	assert.ok(settings.sandbox.excludedCommands.includes('node *automerge.mjs*'));
});

test('a broken config is a failed line with no gh or qa call, not a stack trace', async () => {
	const h = harness();
	const { code, result } = await run(h.args(), {
		...h.deps,
		cfg: () => {
			throw new Error('config.json: bad JSON');
		},
	});
	assert.equal(code, EXIT.UNKNOWN);
	assert.equal(result.action, 'failed');
	assert.match(result.reasons.join(' '), /bad JSON/);
	assert.deepEqual(
		h.ghCalls.filter((a) => a[1] !== 'view'),
		[],
	);
	assert.deepEqual(h.writes(), []);
});

test('a merge method that mergeArgs refuses (admin) is failed/21 and nothing is written', async () => {
	for (const method of ['admin', 'auto', undefined]) {
		const h = harness({ config: withCfg({ autoMerge: { ...cfg.autoMerge, method } }) });
		const { code, result } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.UNKNOWN, String(method));
		assert.equal(result.action, 'failed');
		assert.deepEqual(h.writes(), []);
	}
});

test('the Bugbot author matches with or without [bot] and in any case, on either side', async () => {
	for (const [configured, login] of [
		['cursor[bot]', 'cursor'],
		['cursor', 'cursor[bot]'],
		['Cursor[BOT]', 'cursor[bot]'],
		['cursor[bot]', 'cursor[bot]'],
	]) {
		const h = harness({
			config: withCfg({ review: { bugbot: true, bugbotAuthor: configured } }),
			threads: [thread(false, login)],
		});
		const { code, result } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.WAIT, `${configured} vs ${login}`);
		assert.match(result.reasons.join(' '), /1 bot review thread\(s\) unresolved/);
		assert.deepEqual(h.writes(), []);
	}
	const other = harness({
		config: bugbotCfg,
		threads: [thread(false, 'cursor-fan[bot]'), thread(false, 'dependabot[bot]')],
		pr: view({ statusCheckRollup: [{ name: 'Cursor Bugbot', status: 'COMPLETED' }] }),
	});
	assert.equal((await run(other.args(), other.deps)).result.action, 'merged', 'a different bot is not Bugbot');
});

test('a blank Bugbot author with Bugbot on is unknown, not a match for threads without an author', async () => {
	const h = harness({
		config: withCfg({ review: { bugbot: true, bugbotAuthor: '' } }),
		threads: [{ isResolved: false, comments: { nodes: [{ author: null }] } }],
	});
	const { code, result } = await run(h.args(), h.deps);
	assert.equal(code, EXIT.WAIT);
	assert.match(result.reasons.join(' '), /bot review state unknown/);
});

test('a Bugbot check that reports no status or state is pending, never assumed finished', async () => {
	for (const check of [
		{ name: 'Cursor Bugbot' },
		{ name: 'Cursor Bugbot', status: '' },
		{ context: 'bugbot' },
		{ context: 'bugbot', state: 'WHATEVER' },
	]) {
		const h = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [check] }) });
		const { code, result } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.WAIT, JSON.stringify(check));
		assert.match(result.reasons.join(' '), /still running/);
		assert.deepEqual(h.writes(), []);
	}
});

test('a status context from Bugbot is pending until it is SUCCESS, FAILURE or ERROR', async () => {
	for (const state of ['PENDING', 'EXPECTED']) {
		const h = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [{ context: 'cursor/bugbot', state }] }) });
		const { code } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.WAIT, state);
		assert.deepEqual(h.writes(), []);
	}
	for (const state of ['SUCCESS', 'FAILURE', 'ERROR']) {
		const h = harness({ config: bugbotCfg, pr: view({ statusCheckRollup: [{ context: 'cursor/bugbot', state }] }) });
		const { code, result } = await run(h.args(), h.deps);
		assert.equal(code, EXIT.DONE, state);
		assert.equal(result.action, 'merged');
	}
});

test("the cli reads decisions from the worktree's run.json", async () => {
	const h = harness();
	fs.mkdirSync(path.join(h.wt, '.dev-factory'), { recursive: true });
	const runJson = path.join(h.wt, '.dev-factory', 'run.json');
	fs.writeFileSync(runJson, JSON.stringify({ key: 'APP-1', decisions: [{ option: 'CSV', why: 'in scope', followup: 'XLSX' }] }));
	const refused = await run(h.args(), h.deps);
	assert.equal(refused.code, EXIT.REFUSED);
	assert.match(refused.result.reasons.join('|'), /allowDecisions is off/);
	assert.deepEqual(h.writes(), []);
	const on = harness({ config: withCfg({ autoMerge: { ...cfg.autoMerge, allowDecisions: true } }) });
	fs.mkdirSync(path.join(on.wt, '.dev-factory'), { recursive: true });
	fs.copyFileSync(runJson, path.join(on.wt, '.dev-factory', 'run.json'));
	const merged = await run(on.args(), on.deps);
	assert.equal(merged.result.action, 'merged');
	assert.deepEqual(merged.result.notes, ['carries decisions made without a person']);
	// no run.json, or one that cannot be read, is no recorded decision: the body is still read
	const none = harness();
	assert.equal((await run(none.args(), none.deps)).result.action, 'merged');
	const bad = harness();
	fs.mkdirSync(path.join(bad.wt, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(bad.wt, '.dev-factory', 'run.json'), '{nope');
	assert.equal((await run(bad.args(), bad.deps)).result.action, 'merged');
});

test('a work-in-progress PR (a [WIP] title or the partial label on the PR) is refused and nothing is written', async () => {
	const config = withCfg({ blocked: { partialLabel: 'factory-wip' } });
	for (const over of [{ title: '[WIP] Add export [APP-1]' }, { title: 'Add export [APP-1]', labels: [{ name: 'factory-wip' }] }]) {
		const h = harness({ pr: view(over), config });
		const r = await run(h.args(), h.deps);
		assert.equal(r.code, EXIT.REFUSED, JSON.stringify(over));
		assert.ok(r.result.reasons.includes('it is a work-in-progress draft'), r.result.reasons.join('|'));
		assert.deepEqual(h.writes(), []);
	}
	const plain = harness({ pr: view({ title: 'Add export [APP-1]', labels: [{ name: 'size/s' }] }), config });
	assert.equal((await run(plain.args(), plain.deps)).code, EXIT.DONE);
});

test('a device plan carrying the sign-off label on the PR is refused, even small and labelled for auto-merge, and nothing is written', async () => {
	const config = withCfg({ plan: { signOffLabel: 'needs-signoff' } });
	const h = harness({
		pr: view({ title: 'Docs: device plan for a companion', labels: [{ name: 'Needs-Signoff' }, { name: 'auto-merge' }] }),
		config,
	});
	const r = await run(h.args(), h.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.ok(r.result.reasons.includes("it waits for a person's sign-off (label needs-signoff)"), r.result.reasons.join('|'));
	assert.deepEqual(h.writes(), []);
});

// The PR's own diff decides a secure-version bump; a release PR is judged on the release check qa.mjs recorded at its head.
const releaseConfig = withCfg({ release: { label: 'release', secureVersionLabel: 'secure-version-approved' } });
const BUMP_DIFF = [
	'diff --git a/firmware/app/sdkconfig.release b/firmware/app/sdkconfig.release',
	'--- a/firmware/app/sdkconfig.release',
	'+++ b/firmware/app/sdkconfig.release',
	'@@ -3 +3 @@',
	'-CONFIG_BOOTLOADER_APP_SECURE_VERSION=1',
	'+CONFIG_BOOTLOADER_APP_SECURE_VERSION=2',
	'',
].join('\n');

test('a PR whose diff bumps the secure version is refused without the approval label, nothing is written, and merges with it', async () => {
	const h = harness({ diff: BUMP_DIFF, config: releaseConfig });
	const r = await run(h.args(), h.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.result.reasons.join('|'), /secure version \(firmware\/app\/sdkconfig\.release\)/);
	assert.deepEqual(h.writes(), []);
	assert.ok(h.ghCalls.some((a) => a[0] === 'pr' && a[1] === 'diff' && a[2] === '7'));
	const ok = harness({ diff: BUMP_DIFF, config: releaseConfig });
	assert.equal((await run(ok.args([], 'secure-version-approved\n'), ok.deps)).code, EXIT.DONE);
	// a diff gh could not give is a wait, never a merge
	const lost = harness({ diff: new Error('diff too large'), config: releaseConfig });
	const w = await run(lost.args(), lost.deps);
	assert.equal(w.code, EXIT.WAIT);
	assert.deepEqual(lost.writes(), []);
});

test('a release PR asks qa for the release check at its head and is refused until it passed there', async () => {
	const bad = harness({
		config: releaseConfig,
		releaseStatus: { status: 1, json: { head: 'abc123', ok: false, reasons: ['Secure Boot is off'] } },
	});
	const r = await run(bad.args([], 'release\n'), bad.deps);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.result.reasons.join('|'), /release check has not passed at this commit: Secure Boot is off/);
	assert.ok(bad.qaCalls.some((a) => a.join(' ') === `release status --head abc123 --worktree ${bad.wt}`));
	// a passing record of another commit does not count
	const stale = harness({ config: releaseConfig, releaseStatus: { status: 0, json: { head: 'old999', ok: true, reasons: [] } } });
	assert.equal((await run(stale.args([], 'release\n'), stale.deps)).code, EXIT.REFUSED);
	const good = harness({ config: releaseConfig, releaseStatus: { status: 0, json: { head: 'abc123', ok: true, reasons: [] } } });
	assert.equal((await run(good.args([], 'release\n'), good.deps)).code, EXIT.DONE);
	// no release label: qa is not asked
	const plain = harness({ config: releaseConfig });
	assert.equal((await run(plain.args(), plain.deps)).code, EXIT.DONE);
	assert.ok(!plain.qaCalls.some((a) => a[0] === 'release'));
});
