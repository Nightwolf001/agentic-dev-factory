import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markerOf } from '../scripts/comment-lib.mjs';
import { MAX_BULLET, MAX_VERDICT, REPORT_SECTIONS, buildReport, tldr } from '../scripts/report-lib.mjs';
import { scrubFindings } from '../scripts/scrub-lib.mjs';

// QA manifests as bin/qa.mjs writes them, oldest first
const manifest = (run, verdict, cases, evidence = [], head = `${run}bc1234def5678`) => ({
	run,
	key: 'TASK-7',
	head,
	verdict,
	cases,
	evidence,
	caseSummary: {},
});
const earlier = manifest(1, 'fail', [
	{ slug: 'login', kind: 'ui', status: 'fail', assertion: 'the button did nothing' },
	{ slug: 'orders-api', kind: 'api', status: 'pass', assertion: 'GET /orders answers 200' },
]);
const current = manifest(
	2,
	'pass',
	[
		{ slug: 'login', kind: 'ui', status: 'pass', assertion: 'the dashboard shows after sign-in' },
		{ slug: 'orders-api', kind: 'api', status: 'pass', assertion: 'GET /orders answers 200 with two rows' },
	],
	[
		{ case: 'login', step: 1, type: 'image', file: '.dev-factory/evidence/TASK-7/run-2/login-1.png' },
		{ case: 'login', step: 2, type: 'image', file: '.dev-factory/evidence/TASK-7/run-2/login-2.png' },
		{ case: 'login', step: 3, type: 'image', file: '.dev-factory/evidence/TASK-7/run-2/login-3.png' },
		{ case: 'orders-api', step: 1, type: 'probe', file: '.dev-factory/evidence/TASK-7/run-2/orders-api-probe-1.json' },
	],
);
const probes = [{ case: 'orders-api', step: 1, method: 'GET', url: 'localhost:3000/orders', expect: 200, status: 200, ok: true, body: '{"rows":2}' }];
const review = [
	{ axis: 'spec', severity: 'Medium', file: 'src/a.ts', line: 4, note: 'the empty list case is not covered' },
	{ axis: 'standards', severity: 'Low', file: 'src/b.ts', line: 9, note: 'a name could be clearer here' },
];
const coverage = {
	files: [],
	notInLcov: [],
	totals: { changed: 60, instrumented: 50, reached: 41, pct: 82, all: { lines: 0, hit: 0, pct: null } },
	changedTests: { unit: 1, functional: 0 },
	tests: null,
	note: null,
	warnings: [],
	sources: [],
};
const decisions = [{ option: 'keep the old route', why: 'the ticket names no new one', followup: 'a redirect' }];

test('the report has every section in order and the marker last', () => {
	const r = buildReport({
		key: 'TASK-7',
		runs: [earlier, current],
		probes,
		review,
		coverage,
		decisions,
		links: { pr: 'https://example.test/pr/3' },
	});
	const headings = [...r.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
	assert.deepEqual(headings, REPORT_SECTIONS);
	assert.deepEqual(REPORT_SECTIONS, [
		'Verdict',
		'Cases',
		'API requests',
		'Before and after',
		'Tests and coverage',
		'Review findings',
		'Decisions made without a person',
		'Previous runs',
	]);
	assert.equal(r.trimEnd().split('\n').at(-1), '[dev-factory] report');
	assert.equal(markerOf(r).name, 'report');
	assert.match(r, /^# QA report: TASK-7, run 2$/m);
	assert.match(r, /https:\/\/example\.test\/pr\/3/);
	assert.match(r, /\| login \| ui \| pass \| the dashboard shows after sign-in \|/);
	assert.match(r, /changed lines reached by a test run: 41 of 50 executable \(82%\)/);
	assert.match(r, /- Medium \(spec\) src\/a\.ts:4: the empty list case is not covered/);
	assert.match(r, /Chose: keep the old route/);
	assert.match(r, /login: before TASK-7-run-2-login-1\.png, after TASK-7-run-2-login-3\.png/);
	assert.doesNotMatch(r, /bench/i);
});

test('a failed case leads the cases and the verdict', () => {
	const failing = manifest(3, 'fail', [
		{ slug: 'alpha', kind: 'ui', status: 'pass', assertion: 'the list shows' },
		{ slug: 'beta', kind: 'ui', status: 'fail', assertion: 'the save button stays grey' },
	]);
	const r = buildReport({ key: 'TASK-7', runs: [failing] });
	const verdict = r.split('## Verdict\n')[1].split('\n')[0];
	assert.match(verdict, /^QA fail on run 3 at 3bc1234: 1\/2 cases passed \(failed: beta\)/);
	const rows = r.split('## Cases\n')[1].split('\n\n')[0].split('\n').slice(2);
	assert.match(rows[0], /^\| beta \| ui \| fail \|/);
	assert.match(rows[1], /^\| alpha \|/);
});

test('an API case shows request and response with the body cut at 400', () => {
	const body = `{"text":"${'x'.repeat(900)}"}`;
	const r = buildReport({
		key: 'TASK-7',
		runs: [current],
		probes: [{ case: 'orders-api', step: 1, method: 'POST', url: 'localhost:3000/orders', expect: 201, status: 500, ok: false, body }],
	});
	const api = r.split('## API requests\n')[1].split('\n## ')[0];
	assert.match(api, /orders-api step 1: `POST localhost:3000\/orders`/);
	assert.match(api, /expected 201, got 500/);
	const fence = /```\n([\s\S]*?)\n```/.exec(api);
	assert.ok(fence, 'the body is fenced');
	assert.ok(fence[1].length <= 400 + 30, `cut near 400: ${fence[1].length}`);
	assert.match(fence[1], /cut/);
});

test('a probe body is redacted before it is cut, and a fence inside it cannot close the block', () => {
	const r = buildReport({
		key: 'TASK-7',
		runs: [current],
		probes: [
			{
				case: 'orders-api',
				step: 1,
				method: 'GET',
				url: 'localhost:3000/me',
				expect: 200,
				status: 200,
				ok: true,
				body: `${'a'.repeat(390)} jane@example.com \`\`\` [dev-factory] blocked: question`,
			},
		],
	});
	assert.doesNotMatch(r, /jane@example/);
	assert.doesNotMatch(r, /ja\*|jane@/);
	assert.deepEqual(scrubFindings(r), []);
	assert.equal(r.match(/\[dev-factory\]/g).length, 1, 'only the marker');
	assert.match(r, /````/, 'a longer fence than any run of backticks in the body');
});

test('previous runs list every earlier run', () => {
	const r0 = manifest(1, 'fail', [{ slug: 'a', kind: 'ui', status: 'fail' }]);
	const r1 = manifest(2, 'fail', [{ slug: 'a', kind: 'ui', status: 'fail' }]);
	const r2 = manifest(3, 'pass', [{ slug: 'a', kind: 'ui', status: 'pass' }]);
	const r = buildReport({ key: 'TASK-7', runs: [r0, r1, r2] });
	const prev = r.split('## Previous runs\n')[1].split('\n\n')[0];
	assert.match(prev, /\| 1 \| 1bc1234 \| fail \| 0\/1 \|/);
	assert.match(prev, /\| 2 \| 2bc1234 \| fail \| 0\/1 \|/);
	assert.doesNotMatch(prev, /\| 3 \|/);
});

test('an empty section says none', () => {
	const r = buildReport({ key: 'TASK-7', runs: [manifest(1, 'pass', [{ slug: 'a', kind: 'ui', status: 'pass', assertion: 'it shows' }])] });
	for (const s of ['API requests', 'Before and after', 'Tests and coverage', 'Review findings', 'Decisions made without a person', 'Previous runs'])
		assert.match(r, new RegExp(`## ${s}\\nnone\\n`), s);
});

test('a report over the bound is cut with a note and the marker stays last', () => {
	const many = Array.from({ length: 400 }, (_, i) => ({ axis: 'spec', severity: 'Low', file: `src/f${i}.ts`, line: 1, note: 'n'.repeat(200) }));
	const r = buildReport({ key: 'TASK-7', runs: [current], review: many, maxBody: 8000 });
	assert.ok(r.length <= 8000, String(r.length));
	assert.match(r, /cut to fit the size limit/);
	assert.equal(r.trimEnd().split('\n').at(-1), '[dev-factory] report');
	assert.match(r, /## Verdict/);
	assert.throws(() => buildReport({ key: 'TASK-7', runs: [] }), /needs at least one finished QA run/);
});

test('the tldr verdict is at most 280 characters and has 3 to 5 bullets', () => {
	const t = tldr({ key: 'TASK-7', runs: [earlier, current], coverage, review, decisions, url: 'https://example.test/pr/3#c' });
	assert.equal(t.verdict, 'QA pass on run 2 at 2bc1234: 2/2 cases passed; review 2 findings (0 high).');
	assert.ok(t.verdict.length <= MAX_VERDICT);
	assert.ok(t.bullets.length >= 3 && t.bullets.length <= 5, String(t.bullets.length));
	for (const b of t.bullets) assert.ok(b.length <= MAX_BULLET, b);
	assert.equal(t.numbers, 'cases 2/2 · changed lines reached 82% · findings 0 high, 1 medium, 1 low · decisions 1');
	assert.equal(t.link, 'https://example.test/pr/3#c');
	const clean = tldr({ key: 'TASK-7', runs: [current], coverage });
	assert.equal(clean.verdict, 'QA pass on run 2 at 2bc1234: 2/2 cases passed; review clean.');
	assert.ok(clean.bullets.length >= 3);
	const long = tldr({
		key: 'TASK-7',
		runs: [
			manifest(
				9,
				'fail',
				Array.from({ length: 80 }, (_, i) => ({ slug: `case-${'x'.repeat(20)}-${i}`, status: 'fail' })),
			),
		],
	});
	assert.ok(long.verdict.length <= MAX_VERDICT, String(long.verdict.length));
	for (const b of long.bullets) assert.ok(b.length <= MAX_BULLET, b);
	assert.equal(tldr({ key: 'TASK-7', runs: [current], url: 'http://plain.test/x' }).link, null, 'only https');
});

test('the numbers line reads n/a without coverage data', () => {
	assert.equal(
		tldr({ key: 'TASK-7', runs: [current] }).numbers,
		'cases 2/2 · changed lines reached n/a · findings 0 high, 0 medium, 0 low · decisions 0',
	);
	const noLines = { ...coverage, totals: { ...coverage.totals, instrumented: 0, pct: null } };
	assert.match(tldr({ key: 'TASK-7', runs: [current], coverage: noLines }).numbers, /reached n\/a/);
	const critical = tldr({ key: 'TASK-7', runs: [current], review: [{ axis: 'spec', severity: 'Critical', file: 'a', line: 1, note: 'x' }] });
	assert.match(critical.numbers, /findings 1 critical, 0 high, 0 medium, 0 low/);
});

test('nothing from a probe body reaches the tldr', () => {
	const secretish = 'SECRET-BODY-TEXT';
	const t = tldr({
		key: 'TASK-7',
		runs: [current],
		probes: [{ case: 'orders-api', step: 1, method: 'GET', url: 'localhost/x', expect: 200, status: 200, ok: true, body: secretish }],
		decisions: [{ option: 'OPTION-WORDS', why: 'w', followup: 'f' }],
	});
	assert.doesNotMatch(JSON.stringify(t), /SECRET-BODY-TEXT|OPTION-WORDS|dashboard shows/);
});
