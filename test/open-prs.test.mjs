import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atCap, countOpen, factoryPrs, mentionsKey, splitStacked } from '../scripts/open-prs.mjs';

const prs = [
	{ number: 1, title: 'Fix the arm button [APP-390]', headRefName: 'bug/APP-390-fix-arm' },
	{ number: 2, title: 'Rework billing [APP-3901]', headRefName: 'task/APP-3901-billing' },
	{ number: 3, title: 'My own side project', headRefName: 'feature/side-project' },
	{ number: 4, title: 'No key in the title', headRefName: 'task/APP-12-from-the-branch' },
	{ number: 5, title: 'Dependabot bump', headRefName: 'dependabot/npm/x' },
];

test('a key matches as a whole word: APP-390 is not in APP-3901, and 12 is not in APP-12', () => {
	assert.equal(mentionsKey('Fix [APP-390]', 'APP-390'), true);
	assert.equal(mentionsKey('Fix [APP-3901]', 'APP-390'), false);
	assert.equal(mentionsKey('XAPP-390', 'APP-390'), false);
	assert.equal(mentionsKey('task/APP-390-slug', 'APP-390'), true);
	assert.equal(mentionsKey('task/APP-12-slug', '12'), false);
	assert.equal(mentionsKey('Fix #12 now', '12'), true);
	assert.equal(mentionsKey('anything', ''), false);
	assert.equal(mentionsKey(null, 'APP-1'), false);
	assert.equal(mentionsKey('A.B-1', 'A.B-1'), true, 'a key is matched literally');
	assert.equal(mentionsKey('AxB-1', 'A.B-1'), false);
});

test('only the factory’s PRs count: those that carry the key of an in-flight ticket in the title or the branch', () => {
	assert.deepEqual(
		factoryPrs(prs, ['APP-390', 'APP-12']).map((p) => p.number),
		[1, 4],
	);
	assert.deepEqual(factoryPrs(prs, []), []);
});

test('the count comes from tickets in progress or in review, and the person’s own PRs are left out', async () => {
	const asked = [];
	const r = await countOpen({
		list: async ({ states }) => (
			asked.push(states[0]), states[0] === 'inProgress' ? [{ key: 'APP-390' }] : [{ key: 'APP-12' }, { key: 'APP-390' }]
		),
		prs: async () => prs,
	});
	assert.deepEqual(asked, ['inProgress', 'inReview']);
	assert.deepEqual(r, { open: 2, keys: [1, 4], stacked: 0, stackedKeys: [], inFlight: 2 });
});

const note = (n, branch) => `Summary.\n\nThis PR is stacked on PR #${n} (branch \`${branch}\`): review only the commits after it.`;
// n stacked PRs (keys S-1..S-n) and m ordinary ones (O-1..O-m)
const mix = (stacked, ordinary) => ({
	keys: [...Array.from({ length: stacked }, (_, i) => `S-${i + 1}`), ...Array.from({ length: ordinary }, (_, i) => `O-${i + 1}`)],
	prs: [
		...Array.from({ length: stacked }, (_, i) => ({
			number: 100 + i,
			title: `Stacked [S-${i + 1}]`,
			headRefName: `task/S-${i + 1}-x`,
			body: note(99, 'task/base'),
		})),
		...Array.from({ length: ordinary }, (_, i) => ({
			number: 200 + i,
			title: `Plain [O-${i + 1}]`,
			headRefName: `task/O-${i + 1}-x`,
			body: 'Just a summary.',
		})),
	],
});
const counted = async ({ keys, prs }) => countOpen({ list: async () => keys.map((key) => ({ key })), prs: async () => prs });
const caps = { max: 3, maxStacked: 10 };

test('stacked PRs are counted apart: nine stacked and two ordinary PRs leave room under the caps (3 and 10)', async () => {
	const r = await counted(mix(9, 2));
	assert.equal(r.open, 2, 'the ordinary count leaves the stacked ones out');
	assert.equal(r.stacked, 9);
	assert.equal(r.stackedKeys.length, 9);
	assert.deepEqual(atCap(r, caps), { open: false, stacked: false, any: false });
});

test('ten stacked PRs are at the stacked cap, and a stack never trips the ordinary cap', async () => {
	const ten = await counted(mix(10, 2));
	assert.deepEqual(atCap(ten, caps), { open: false, stacked: true, any: true });
	const eleven = await counted(mix(11, 2));
	assert.equal(eleven.stacked, 11);
	assert.equal(atCap(eleven, caps).stacked, true, 'an eleventh is over');
	const ordinary = await counted(mix(0, 3));
	assert.deepEqual(atCap(ordinary, caps), { open: true, stacked: false, any: true });
	assert.equal(atCap(await counted(mix(8, 0)), { max: 1, maxStacked: 10 }).any, false, 'a long stack alone is under a cap of 1');
});

test('a PR whose body is missing or has no stack note is ordinary', () => {
	const r = factoryPrs([{ number: 1, title: 'x [A-1]', headRefName: 'b' }], ['A-1']);
	assert.deepEqual(
		splitStacked(r).ordinary.map((p) => p.number),
		[1],
	);
	assert.deepEqual(splitStacked(r).stacked, []);
});

test('a stacked PR that was retargeted off its blocker counts as ordinary again', () => {
	const note = 'Stacked on PR #4 (branch `task/a`)';
	const prs = [
		{ number: 1, title: 'x [A-1]', headRefName: 'b1', baseRefName: 'task/a', body: note },
		{ number: 2, title: 'y [A-2]', headRefName: 'b2', baseRefName: 'main', body: note },
	];
	const { stacked, ordinary } = splitStacked(prs);
	assert.deepEqual(
		stacked.map((p) => p.number),
		[1],
	);
	assert.deepEqual(
		ordinary.map((p) => p.number),
		[2],
	);
});

test('a failure is an error, not a zero: unknown never claims', async () => {
	await assert.rejects(
		countOpen({
			list: async () => [],
			prs: async () => {
				throw new Error('gh: not logged in');
			},
		}),
		/not logged in/,
	);
	const { spawnSync } = await import('node:child_process');
	const r = spawnSync(process.execPath, [new URL('../scripts/open-prs.mjs', import.meta.url).pathname], {
		encoding: 'utf8',
		env: { ...process.env, PATH: '/nonexistent', DF_TASK_SOURCE: 'github', DF_GITHUB_REPO: 'o/r' },
		cwd: '/tmp',
	});
	assert.equal(r.status, 21);
	assert.equal(JSON.parse(r.stdout).open, 'unknown');
});
