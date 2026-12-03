import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { markerOf } from '../scripts/comment-lib.mjs';
import { load, merge } from '../scripts/config.mjs';
import { MAX_BULLET, MAX_VERDICT, REPORT_SECTIONS, buildReport, tldr } from '../scripts/report-lib.mjs';
import { build, publish } from '../scripts/report.mjs';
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

// ---- report.mjs ----

const writeJson = (f, data) => {
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n');
};

// A worktree with two finished QA runs of TASK-7 (and one of another task), a probe answer, one review record and a decision
function worktree() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-report-')));
	execFileSync('git', ['init', '-q'], { cwd: root });
	const qa = path.join(root, '.dev-factory', 'qa');
	writeJson(path.join(qa, 'run-1.json'), earlier);
	writeJson(path.join(qa, 'run-2.json'), current);
	writeJson(path.join(qa, 'run-3.json'), { ...manifest(3, 'pass', []), key: 'OTHER-1' });
	writeJson(path.join(qa, 'run-4.json'), { ...manifest(4, null, []), verdict: null });
	writeJson(path.join(root, '.dev-factory', 'evidence', 'TASK-7', 'run-2', 'orders-api-probe-1.json'), {
		method: 'GET',
		host: 'localhost:3000',
		path: '/orders',
		status: 200,
		expectStatus: 200,
		ok: true,
		bodyExcerpt: '{"rows":2,"token":"Bearer abcdefghijklmnopqrstuvwxyz"}',
	});
	writeJson(path.join(root, '.dev-factory', 'review', `${current.head}-spec.json`), {
		axis: 'spec',
		head: current.head,
		findings: [{ severity: 'Medium', file: 'src/a.ts', line: 4, note: 'the empty list case is not covered' }],
		at: '2026-12-02T10:00:00Z',
	});
	writeJson(path.join(root, '.dev-factory', 'run.json'), { decisions });
	return root;
}
const noCoverage = () => null;

test('build writes report.md and tldr.json into the run folder', () => {
	const root = worktree();
	const out = build({ root, key: 'TASK-7', pr: 'https://example.test/pr/3', coverageImpl: () => coverage });
	assert.equal(out.run, 2, 'the newest finished run of the key');
	assert.equal(out.file, '.dev-factory/evidence/TASK-7/run-2/report.md');
	assert.equal(out.upload, 'TASK-7-run-2-report.md');
	assert.equal(out.head, '2bc1234', 'the QA head, which keys the TL;DR');
	const text = fs.readFileSync(path.join(root, out.file), 'utf8');
	assert.match(text, /^# QA report: TASK-7, run 2$/m);
	assert.match(text, /orders-api step 1: `GET localhost:3000\/orders`, expected 200, got 200 \(ok\)/);
	assert.doesNotMatch(text, /abcdefghijklmnop/, 'the probe body is redacted again');
	assert.match(text, /- Medium \(spec\) src\/a\.ts:4/);
	assert.match(text, /Chose: keep the old route/);
	assert.match(text, /\| 1 \| 1bc1234 \| fail \| 1\/2 \|/);
	assert.match(text, /PR: https:\/\/example\.test\/pr\/3/);
	assert.deepEqual(scrubFindings(text), []);
	const t = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory/evidence/TASK-7/run-2/tldr.json'), 'utf8'));
	assert.deepEqual(t, out.tldr);
	assert.match(t.numbers, /changed lines reached 82%/);
	assert.equal(t.link, 'https://example.test/pr/3');
	assert.throws(() => build({ root, key: 'NONE-1', coverageImpl: noCoverage }), /no finished QA run for NONE-1/);
	// coverage that cannot be read leaves the section saying none
	const bare = build({
		root,
		key: 'TASK-7',
		coverageImpl: () => {
			throw new Error('no base');
		},
	});
	assert.match(fs.readFileSync(path.join(root, bare.file), 'utf8'), /## Tests and coverage\nnone/);
});

test('publish pr-comment finds the existing report comment to edit', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const report = buildReport({ key: 'TASK-7', runs: [earlier] });
	const comments = {
		comments: [
			{ id: 'IC_a', author: { login: 'bot' }, url: 'https://example.test/pr/3#issuecomment-11', body: report },
			{ id: 'IC_b', author: { login: 'jane' }, url: 'https://example.test/pr/3#issuecomment-12', body: 'looks fine\n\n> [dev-factory] report' },
			{ id: 'IC_c', author: { login: 'bot' }, url: 'https://example.test/pr/3#issuecomment-13', body: '[dev-factory] phase: x' },
		],
	};
	const out = publish({ root, key: 'TASK-7', comments, self: 'bot', cfg: load() });
	assert.deepEqual(out, { action: 'pr-comment', edit: '11', file: '.dev-factory/evidence/TASK-7/run-2/report.md' });
	assert.equal(publish({ root, key: 'TASK-7', comments, self: 'someone-else', cfg: load() }).edit, null, 'only the factory account’s');
	assert.equal(publish({ root, key: 'TASK-7', comments, cfg: load() }).edit, null, 'without --self nothing is edited');
});

test('a person’s look-alike report comment is never edited: a new comment is made', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const lookalike = {
		id: 'IC_p',
		author: { login: 'jane' },
		url: 'https://example.test/pr/3#issuecomment-21',
		body: 'my notes\n\n[dev-factory] report',
	};
	for (const self of ['bot', null])
		assert.equal(publish({ root, key: 'TASK-7', comments: { comments: [lookalike] }, self, cfg: load() }).edit, null, String(self));
});

test('publish pr-comment with no report comment creates one', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	assert.equal(publish({ root, key: 'TASK-7', comments: { comments: [] }, cfg: load() }).edit, null);
	assert.equal(publish({ root, key: 'TASK-7', comments: null, cfg: load() }).edit, null);
	assert.throws(() => publish({ root: worktree(), key: 'TASK-7', cfg: load() }), /report\.mjs build/, 'build comes first');
});

test('publish attachment and notion-page name the file and the title', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const jira = merge(load(), { tasks: { source: 'jira' }, report: { publish: 'attachment' } });
	assert.deepEqual(publish({ root, key: 'TASK-7', cfg: jira }), {
		action: 'attach',
		run: 2,
		fileName: 'report.md',
		upload: 'TASK-7-run-2-report.md',
		file: '.dev-factory/evidence/TASK-7/run-2/report.md',
	});
	const notion = merge(load(), { tasks: { source: 'notion' }, report: { publish: 'notion-page' } });
	assert.deepEqual(publish({ root, key: 'TASK-7', cfg: notion }), {
		action: 'notion-page',
		title: 'TASK-7 QA report, run 2',
		file: '.dev-factory/evidence/TASK-7/run-2/report.md',
	});
});

test('publish command returns the url the command printed', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const cfg = merge(load(), { report: { publish: 'command', command: 'publish-report' } });
	const calls = [];
	const run = (cmd, env) => (
		calls.push({ cmd, env }), { status: 0, stdout: 'uploading\n{"url": "https://reports.example.test/r/2"}\n', stderr: '' }
	);
	assert.deepEqual(publish({ root, key: 'TASK-7', cfg, run }), { action: 'command', url: 'https://reports.example.test/r/2' });
	assert.equal(calls[0].cmd, 'publish-report');
});

test('publish command without a url line fails with the reason', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const cfg = merge(load(), { report: { publish: 'command', command: 'publish-report' } });
	const said =
		(stdout, status = 0) =>
		() =>
			publish({ root, key: 'TASK-7', cfg, run: () => ({ status, stdout, stderr: 'boom' }) });
	assert.throws(said('done\n'), /printed no \{"url": "https:\/\/\.\.\."\} line/);
	assert.throws(said('{"url": "http://plain.test/x"}\n'), /printed no \{"url"/, 'https only');
	assert.throws(said('{"url": "https://x.test/r"}\n', 2), /report\.command exited 2: boom/);
});

test('the command gets the file through DF_REPORT_FILE, not its text', () => {
	const root = worktree();
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const cfg = merge(load(), {
		report: {
			publish: 'command',
			command: 'cat "$DF_REPORT_FILE" > /dev/null; echo "{\\"url\\": \\"https://r.test/$DF_REPORT_KEY/$DF_REPORT_RUN\\"}"',
		},
	});
	// the real shell, with nothing substituted into the command text
	assert.deepEqual(publish({ root, key: 'TASK-7', cfg }), { action: 'command', url: 'https://r.test/TASK-7/2' });
	let seen;
	publish({ root, key: 'TASK-7', cfg, run: (cmd, env) => ((seen = { cmd, env }), { status: 0, stdout: '{"url":"https://r.test/x"}' }) });
	assert.equal(seen.env.DF_REPORT_FILE, path.join(root, '.dev-factory/evidence/TASK-7/run-2/report.md'));
	assert.equal(seen.env.DF_REPORT_KEY, 'TASK-7');
	assert.equal(seen.env.DF_REPORT_RUN, '2');
	assert.equal(seen.cmd, cfg.report.command, 'the command text as configured');
	assert.doesNotMatch(seen.cmd, /QA report/);
});

test('the command runs in the main checkout with a minimal environment', () => {
	const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-main-')));
	execFileSync('git', ['init', '-q'], { cwd: main });
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: main });
	const root = path.join(main, '.wt', 'TASK-7');
	execFileSync('git', ['worktree', 'add', '-q', '--detach', root], { cwd: main });
	const qaFrom = worktree();
	fs.cpSync(path.join(qaFrom, '.dev-factory'), path.join(root, '.dev-factory'), { recursive: true });
	build({ root, key: 'TASK-7', coverageImpl: noCoverage });
	const env = { PATH: '/usr/bin:/bin', HOME: '/home/x', GH_TOKEN: 'ghp_secret', JIRA_API_TOKEN: 'j', REPORT_TOKEN: 'r' };
	let seen;
	const run = (cmd, e, cwd) => ((seen = { e, cwd }), { status: 0, stdout: '{"url":"https://r.test/x"}' });
	const cfg = merge(load(), { report: { publish: 'command', command: 'bin/publish', commandEnv: ['REPORT_TOKEN', 'NOT_SET'] } });
	publish({ root, key: 'TASK-7', cfg, env, run });
	assert.equal(seen.cwd, main, 'the main checkout, not the ticket worktree');
	assert.deepEqual(Object.keys(seen.e).sort(), ['DF_REPORT_FILE', 'DF_REPORT_KEY', 'DF_REPORT_RUN', 'HOME', 'PATH', 'REPORT_TOKEN']);
	assert.ok(path.isAbsolute(seen.e.DF_REPORT_FILE));
	assert.equal(seen.e.DF_REPORT_FILE, path.join(root, '.dev-factory/evidence/TASK-7/run-2/report.md'));
	// the real shell sees the same: no token it was not given, and the main checkout as its folder
	const real = merge(load(), {
		report: { publish: 'command', command: 'echo "{\\"url\\": \\"https://r.test/${GH_TOKEN:-none}/$(basename "$PWD")\\"}"' },
	});
	assert.deepEqual(publish({ root, key: 'TASK-7', cfg: real, env }), { action: 'command', url: `https://r.test/none/${path.basename(main)}` });
});

test('report.mjs build and publish from the command line print one JSON line', () => {
	const root = worktree();
	const bin = path.join(path.resolve(import.meta.dirname, '..'), 'scripts/report.mjs');
	const run = (...a) => spawnSync(process.execPath, [bin, ...a], { encoding: 'utf8', env: { ...process.env, DF_BASE_REF: 'no-such-base' } });
	const b = run('build', '--worktree', root, '--key', 'TASK-7', '--pr', 'https://example.test/pr/3');
	assert.equal(b.status, 0, b.stderr);
	assert.equal(JSON.parse(b.stdout).run, 2);
	const f = path.join(root, 'comments.json');
	fs.writeFileSync(f, JSON.stringify({ comments: [] }));
	const p = run('publish', '--worktree', root, '--key', 'TASK-7', '--comments-file', f);
	assert.equal(p.status, 0, p.stderr);
	assert.equal(p.stdout.trim().split('\n').length, 1);
	assert.deepEqual(JSON.parse(p.stdout), { action: 'pr-comment', edit: null, file: '.dev-factory/evidence/TASK-7/run-2/report.md' });
	assert.equal(run('nope').status, 1);
});

test('a run with a bench gets a Performance section; regressions are listed and never change the verdict', () => {
	const benched = {
		...current,
		bench: {
			base: 'aaaaaaa1111111',
			baseline: { run: 1, head: 'aaaaaaa1111111' },
			threshold: 1.25,
			minMs: 200,
			steps: { 'case login': 4000, 'probe orders-api 1': 1500 },
			regressions: [{ step: 'probe orders-api 1', ms: 1500, baselineMs: 1000 }],
		},
	};
	const r = buildReport({ key: 'TASK-7', runs: [benched] });
	const perf = r.split('## Performance\n')[1].split('\n## ')[0];
	assert.match(perf, /- probe orders-api 1: 1500 ms, 1000 ms at aaaaaaa \(\+50%\)/);
	assert.match(perf, /never fails the gate/);
	assert.match(r.split('## Verdict\n')[1], /^QA pass on run 2/);
	const none = buildReport({ key: 'TASK-7', runs: [{ ...benched, bench: { ...benched.bench, regressions: [] } }] });
	assert.match(none.split('## Performance\n')[1], /^No step is slower than at the merge base/);
	const noBase = buildReport({ key: 'TASK-7', runs: [{ ...benched, bench: { ...benched.bench, baseline: null, regressions: [] } }] });
	assert.match(noBase.split('## Performance\n')[1], /^No QA run at the merge base aaaaaaa to compare with; 2 steps timed/);
	assert.doesNotMatch(buildReport({ key: 'TASK-7', runs: [current] }), /## Performance/, 'no bench, no section');
});
