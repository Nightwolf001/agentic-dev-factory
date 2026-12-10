import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
	addedLines,
	classifyTestFile,
	junitResults,
	lcovEntryFor,
	lcovFiles,
	mergeLcov,
	parseJunit,
	parseLcov,
	ranges,
	report,
	summary,
} from '../scripts/coverage-lib.mjs';
import { build, readTests, recordTests } from '../scripts/coverage.mjs';
import { load, merge, validate } from '../scripts/config.mjs';

const LCOV = `TN:
SF:/work/app/src/orders.ts
DA:1,1
DA:2,1
DA:3,0
DA:4,0
DA:5,2
DA:9,0
end_of_record
SF:src/util.ts
DA:1,3
DA:2,3
end_of_record
`;
const DIFF = `diff --git a/src/orders.ts b/src/orders.ts
--- a/src/orders.ts
+++ b/src/orders.ts
@@ -1,0 +1,5 @@
+a
+b
+c
+d
+e
@@ -8 +9 @@
-old
+new
diff --git a/src/gone.ts b/src/gone.ts
--- a/src/gone.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-x
-y
-z
diff --git a/src/orders.test.ts b/src/orders.test.ts
--- /dev/null
+++ b/src/orders.test.ts
@@ -0,0 +1,2 @@
+t
+t
`;

test('lcov is parsed into executable lines and their hits', () => {
	const m = parseLcov(LCOV);
	assert.deepEqual([...m.keys()], ['/work/app/src/orders.ts', 'src/util.ts']);
	assert.equal(m.get('/work/app/src/orders.ts').get(5), 2);
	assert.equal(m.get('/work/app/src/orders.ts').has(6), false, 'a line with no DA is not executable');
	assert.equal(parseLcov('garbage\nDA:1,1\n').size, 0, 'a DA line outside a record is ignored');
});

test('the lines a change added are read from a zero-context diff, deletions and removed files count for nothing', () => {
	const a = addedLines(DIFF);
	assert.deepEqual([...a.get('src/orders.ts')], [1, 2, 3, 4, 5, 9]);
	assert.deepEqual([...a.get('src/orders.test.ts')], [1, 2]);
	assert.equal(a.has('src/gone.ts'), false);
});

test('an added line that reads like a file header is not one, and a quoted name is read as the file it is', () => {
	const tricky = [
		'diff --git a/src/a.js b/src/a.js',
		'--- a/src/a.js',
		'+++ b/src/a.js',
		'@@ -1,0 +1,2 @@',
		'+++ looks like a header',
		'+real line',
		'diff --git "a/src/\\303\\274.js" "b/src/\\303\\274.js"',
		'--- "a/src/\\303\\274.js"',
		'+++ "b/src/\\303\\274.js"',
		'@@ -0,0 +1 @@',
		'+x',
		'',
	].join('\n');
	const a = addedLines(tricky);
	assert.deepEqual([...a.keys()], ['src/a.js', 'src/ü.js']);
	assert.deepEqual([...a.get('src/a.js')], [1, 2], 'both lines are the change’s own');
	assert.deepEqual([...a.get('src/ü.js')], [1]);
});

test('an lcov path is matched to a repository file by absolute path, by suffix, and not at all when it is another file', () => {
	const lcov = parseLcov(LCOV);
	assert.equal(lcovEntryFor('src/orders.ts', lcov, '/work/app'), '/work/app/src/orders.ts');
	assert.equal(lcovEntryFor('packages/api/src/util.ts', lcov, '/work/app'), 'src/util.ts', 'lcov written relative to a package');
	assert.equal(lcovEntryFor('src/other.ts', lcov, '/work/app'), null);
	assert.equal(lcovEntryFor('xsrc/util.ts', lcov, '/work/app'), null, 'a suffix must be a whole path part');
});

test('the report counts the changed lines a test run reached and names the ones it did not', () => {
	const r = report({ diff: DIFF, lcovText: LCOV, root: '/work/app', unitGlobs: ['**/*.test.*'], functionalGlobs: ['**/e2e/**'] });
	assert.deepEqual(r.totals, { changed: 8, instrumented: 6, reached: 3, pct: 50, all: { lines: 8, hit: 5, pct: 62.5 } });
	assert.deepEqual(r.files, [{ file: 'src/orders.ts', changed: 6, instrumented: 6, reached: 3, missing: '3-4, 9' }]);
	assert.deepEqual(r.notInLcov, ['src/orders.test.ts']);
	assert.deepEqual(r.changedTests, { unit: 1, functional: 0 });
	assert.equal(r.note, null);
	assert.match(summary(r), /changed lines reached by a test run: 3 of 6 executable \(50%\)/);
	assert.match(summary(r), /src\/orders\.ts: 3\/6, not reached: 3-4, 9/);
	assert.equal(ranges([1, 2, 3, 7, 9, 10]), '1-3, 7, 9-10');
	assert.equal(classifyTestFile('e2e/a.spec.ts', { unitGlobs: ['**/*.spec.*'], functionalGlobs: ['**/e2e/**'] }), 'functional', 'functional wins');
	assert.equal(classifyTestFile('src/a.ts', { unitGlobs: ['**/*.test.*'] }), null);
});

test('the report says plainly when it has nothing to say: no data, no changed file in the data, nothing executable', () => {
	const noData = report({ diff: DIFF, lcovText: null, lcovPath: 'coverage/lcov.info' });
	assert.match(noData.note, /no coverage data was found at coverage\/lcov\.info: run the coverage command/);
	assert.equal(noData.totals.pct, null);
	const other = report({ diff: DIFF, lcovText: 'SF:/elsewhere/x.ts\nDA:1,1\nend_of_record\n', root: '/work/app', lcovPath: 'cov/lcov.info' });
	assert.match(other.note, /none of the 2 changed files is in the coverage data \(cov\/lcov\.info\): this report says nothing about the change/);
	assert.equal(other.files.length, 0);
	assert.match(report({ diff: '', lcovText: LCOV }).note, /adds no lines/);
	const comment = report({ diff: '--- a/src/util.ts\n+++ b/src/util.ts\n@@ -5 +5 @@\n+// c\n', lcovText: LCOV, root: '/work/app' });
	assert.match(comment.note, /not executable code/);
});

// ---- on a real repository ----
function repo() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-cov-')));
	const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
	g('init', '-q', '-b', 'develop');
	g('config', 'user.email', 't@t');
	g('config', 'user.name', 't');
	fs.mkdirSync(path.join(root, 'src'));
	fs.writeFileSync(path.join(root, 'src/orders.ts'), 'l1\nl2\n');
	g('add', '-A');
	g('commit', '-qm', 'base');
	g('update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g('checkout', '-qb', 'task/X-1-x');
	fs.writeFileSync(path.join(root, 'src/orders.ts'), 'l1\nl2\nnew3\nnew4\nnew5\n');
	fs.writeFileSync(path.join(root, 'src/orders.test.ts'), 't\n');
	g('add', '-A');
	g('commit', '-qm', 'work');
	return root;
}

test('build reads the diff against the base and the lcov file from the configured path', () => {
	const root = repo();
	fs.mkdirSync(path.join(root, 'coverage'));
	fs.writeFileSync(path.join(root, 'coverage/lcov.info'), `SF:${root}/src/orders.ts\nDA:3,1\nDA:4,0\nDA:5,1\nend_of_record\n`);
	const r = build({ root, base: 'origin/develop' });
	assert.deepEqual(r.totals, { changed: 4, instrumented: 3, reached: 2, pct: 66.7, all: { lines: 3, hit: 2, pct: 66.7 } });
	assert.deepEqual(r.sources, [{ path: 'coverage/lcov.info', files: 1 }]);
	assert.equal(r.files[0].missing, '4');
	assert.deepEqual(r.changedTests, { unit: 1, functional: 0 });
	const custom = merge(load(), { coverage: { lcovPath: 'out/missing.info' } });
	assert.match(build({ root, base: 'origin/develop', cfg: custom }).note, /no coverage data was found at out\/missing\.info/);
});

test('the builder’s test counts are kept per kind, validated, and shown as reported', () => {
	const root = repo();
	assert.equal(readTests(root), null);
	recordTests({ root, kind: 'unit', tests: 41, suites: 6, failed: 0, command: 'npm test', now: new Date('2026-10-01T10:00:00Z') });
	const all = recordTests({ root, kind: 'functional', tests: 3, now: new Date('2026-10-01T10:05:00Z') });
	assert.deepEqual(all.unit, { tests: 41, suites: 6, failed: 0, command: 'npm test', at: '2026-10-01T10:00:00.000Z' });
	assert.deepEqual(all.functional, { tests: 3, suites: null, failed: 0, command: null, at: '2026-10-01T10:05:00.000Z' });
	assert.equal(recordTests({ root, kind: 'unit', tests: 44, suites: 6 }).unit.tests, 44, 'the latest run replaces the earlier one');
	assert.throws(() => recordTests({ root, kind: 'smoke', tests: 1 }), /unit or functional/);
	assert.throws(() => recordTests({ root, kind: 'unit' }), /--tests is required/);
	assert.throws(() => recordTests({ root, kind: 'unit', tests: -1 }), /whole number/);
	assert.throws(() => recordTests({ root, kind: 'unit', tests: 'many' }), /whole number/);
	const text = summary(report({ diff: '', lcovText: null, tests: readTests(root) }));
	assert.match(text, /unit tests: 44 in 6 suite\(s\), 0 failed \(reported by the builder\)/);
	assert.match(text, /functional tests: 3 in \? suite\(s\)/);
});

test('the CLI records and reports, and its settings are validated', () => {
	const root = repo();
	const cli = (...a) =>
		spawnSync(process.execPath, [new URL('../scripts/coverage.mjs', import.meta.url).pathname, ...a, '--worktree', root], { encoding: 'utf8' });
	assert.equal(cli('record-tests', '--kind', 'unit', '--tests', '5').status, 0);
	const r = cli('report', '--base', 'origin/develop');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /no coverage data was found at coverage\/lcov\.info/);
	assert.match(r.stdout, /unit tests: 5/);
	assert.equal(JSON.parse(cli('report', '--base', 'origin/develop', '--json').stdout).tests.unit.tests, 5);
	assert.equal(cli('bogus').status, 1);
	assert.equal(load().coverage.command, null);
	assert.deepEqual(load().coverage.lcovPath, ['coverage/lcov.info']);
	assert.deepEqual(
		validate(
			merge(load(), { coverage: { command: 'npm test -- --coverage', lcovPath: 'c/lcov.info', unitGlobs: ['**/*.t.*'], functionalGlobs: [] } }),
		),
		[],
	);
	for (const bad of [{ command: 5 }, { lcovPath: '' }, { unitGlobs: 'x' }, { functionalGlobs: [1] }])
		assert.match(validate(merge(load(), { coverage: bad })).join('\n'), /coverage\./, JSON.stringify(bad));
});

// ---- several reports: a list of paths or globs, merged ----

const DIFF_PKGS = `--- a/packages/a/src/index.ts
+++ b/packages/a/src/index.ts
@@ -0,0 +1,2 @@
+a
+b
--- a/packages/b/src/index.ts
+++ b/packages/b/src/index.ts
@@ -0,0 +1,2 @@
+a
+b
`;

test('two reports of one file sum their hits', () => {
	const lcov = mergeLcov(
		[
			{ file: 'coverage/unit/lcov.info', text: 'SF:/work/app/src/orders.ts\nDA:1,1\nDA:2,0\nDA:3,0\nend_of_record\n' },
			{ file: 'coverage/e2e/lcov.info', text: 'SF:/work/app/src/orders.ts\nDA:1,2\nDA:2,3\nDA:4,0\nend_of_record\n' },
		],
		{ root: '/work/app', exists: () => false },
	);
	assert.deepEqual([...lcov.keys()], ['src/orders.ts'], 'a path under the repository is kept relative to it, whichever way a report wrote it');
	assert.deepEqual(
		[...lcov.get('src/orders.ts')],
		[
			[1, 3],
			[2, 3],
			[3, 0],
			[4, 0],
		],
	);
});

test('two packages that both name src/index.ts stay two files', () => {
	const real = new Set(['/work/app/packages/a/src/index.ts', '/work/app/packages/b/src/index.ts']);
	const lcov = mergeLcov(
		[
			{ file: 'packages/a/coverage/lcov.info', text: 'SF:src/index.ts\nDA:1,1\nDA:2,0\nend_of_record\n' },
			{ file: 'packages/b/coverage/lcov.info', text: 'SF:./src/index.ts\nDA:1,0\nDA:2,0\nend_of_record\n' },
		],
		{ root: '/work/app', exists: (abs) => real.has(abs) },
	);
	assert.deepEqual([...lcov.keys()].sort(), ['packages/a/src/index.ts', 'packages/b/src/index.ts']);
	const r = report({ diff: DIFF_PKGS, lcov, root: '/work/app' });
	assert.deepEqual(r.files, [
		{ file: 'packages/a/src/index.ts', changed: 2, instrumented: 2, reached: 1, missing: '2' },
		{ file: 'packages/b/src/index.ts', changed: 2, instrumented: 2, reached: 0, missing: '1-2' },
	]);
	// a path that is not a file under the package is kept as written, so the suffix matcher still finds it
	const loose = mergeLcov([{ file: 'out/lcov.info', text: 'SF:src/util.ts\nDA:1,1\nend_of_record\n' }], { root: '/work/app', exists: () => false });
	assert.deepEqual([...loose.keys()], ['src/util.ts']);
	assert.equal(lcovEntryFor('packages/api/src/util.ts', loose, '/work/app'), 'src/util.ts');
});

test('a glob expands to every matching report', () => {
	const tree = [
		'coverage/lcov.info',
		'packages/a/coverage/lcov.info',
		'packages/b/coverage/lcov.info',
		'packages/b/coverage/other.txt',
		'node_modules/x/coverage/lcov.info',
	];
	const list = () => tree;
	assert.deepEqual(lcovFiles({ root: '/r', patterns: ['packages/*/coverage/lcov.info'], list }), [
		'packages/a/coverage/lcov.info',
		'packages/b/coverage/lcov.info',
	]);
	assert.deepEqual(lcovFiles({ root: '/r', patterns: '**/lcov.info', list }), [
		'coverage/lcov.info',
		'packages/a/coverage/lcov.info',
		'packages/b/coverage/lcov.info',
	]);
	// the default walk never goes into node_modules or .git
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-lcov-')));
	for (const f of ['a/coverage/lcov.info', 'b/coverage/lcov.info', 'node_modules/x/lcov.info', '.git/lcov.info']) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), 'x');
	}
	assert.deepEqual(lcovFiles({ root, patterns: ['**/lcov.info'] }), ['a/coverage/lcov.info', 'b/coverage/lcov.info']);
	assert.deepEqual(lcovFiles({ root, patterns: ['b/coverage/lcov.info', 'a/coverage/lcov.info', 'missing.info'] }), [
		'a/coverage/lcov.info',
		'b/coverage/lcov.info',
	]);
});

test('a glob that matches nothing gives the no-data note naming the patterns', () => {
	const root = repo();
	const cfg = merge(load(), { coverage: { lcovPath: ['packages/*/coverage/lcov.info', 'out/*.info'] } });
	const r = build({ root, base: 'origin/develop', cfg });
	assert.match(r.note, /no coverage data was found at packages\/\*\/coverage\/lcov\.info, out\/\*\.info/);
	assert.deepEqual(r.sources, []);
	assert.deepEqual(r.totals.all, { lines: 0, hit: 0, pct: null });
});

test('a string lcovPath still works, and a list merges every report it finds', () => {
	const root = repo();
	fs.mkdirSync(path.join(root, 'coverage'));
	fs.writeFileSync(path.join(root, 'coverage/lcov.info'), 'SF:src/orders.ts\nDA:3,1\nDA:4,0\nend_of_record\n');
	fs.mkdirSync(path.join(root, 'e2e/coverage'), { recursive: true });
	fs.writeFileSync(path.join(root, 'e2e/coverage/lcov.info'), `SF:${root}/src/orders.ts\nDA:4,2\nDA:5,0\nend_of_record\n`);
	const one = build({ root, base: 'origin/develop', cfg: merge(load(), { coverage: { lcovPath: 'coverage/lcov.info' } }) });
	assert.deepEqual(one.sources, [{ path: 'coverage/lcov.info', files: 1 }]);
	assert.equal(one.files[0].missing, '4');
	const both = build({
		root,
		base: 'origin/develop',
		cfg: merge(load(), { coverage: { lcovPath: ['coverage/lcov.info', '*/coverage/lcov.info'] } }),
	});
	assert.deepEqual(both.sources, [
		{ path: 'coverage/lcov.info', files: 1 },
		{ path: 'e2e/coverage/lcov.info', files: 1 },
	]);
	assert.deepEqual(both.files, [{ file: 'src/orders.ts', changed: 3, instrumented: 3, reached: 2, missing: '5' }]);
	assert.equal(build({ root, base: 'origin/develop', lcov: 'e2e/coverage/lcov.info' }).files[0].missing, '5', '--lcov names one report');
});

test('totals.all counts every instrumented line', () => {
	const r = report({ diff: '', lcovText: LCOV });
	assert.deepEqual(r.totals.all, { lines: 8, hit: 5, pct: 62.5 });
	const s = summary(report({ diff: DIFF, lcovText: LCOV, root: '/work/app' }));
	assert.match(s, /all instrumented lines reached: 5 of 8 \(62\.5%\)/);
	assert.deepEqual(report({ diff: DIFF, lcovText: null }).totals.all, { lines: 0, hit: 0, pct: null });
});

test('a glob search starts at its fixed folder, skips build output and links, and stops at a cap with a note', () => {
	const starts = [];
	const list = (start) => (starts.push(start), ['packages/a/coverage/lcov.info']);
	assert.deepEqual(lcovFiles({ root: '/r', patterns: ['packages/*/coverage/lcov.info', 'packages/**/lcov.info'], list }), [
		'packages/a/coverage/lcov.info',
	]);
	assert.deepEqual(starts, ['packages'], 'one walk of packages/, shared by both globs');
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-lcov-skip-')));
	const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-lcov-out-')));
	fs.writeFileSync(path.join(outside, 'lcov.info'), 'x');
	for (const f of ['app/lcov.info', ...['dist', 'build', '.next', '.venv', 'target', '.dev-factory'].map((d) => `${d}/lcov.info`)]) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), 'x');
	}
	// a linked folder is never followed (a link back up would loop), nor a linked file
	fs.symlinkSync(outside, path.join(root, 'linked'));
	fs.symlinkSync(path.join(outside, 'lcov.info'), path.join(root, 'app/other-lcov.info'));
	assert.deepEqual(lcovFiles({ root, patterns: ['**/lcov.info', 'app/*lcov.info', 'app/other-lcov.info'] }), ['app/lcov.info']);
	const notes = [];
	assert.ok(lcovFiles({ root, patterns: ['**/lcov.info'], notes, maxEntries: 2 }).length <= 2);
	assert.match(notes.join('\n'), /the search for coverage reports stopped after 2 entries/);
});

test('a report path outside the repository is refused and named', () => {
	const root = repo();
	const notes = [];
	assert.deepEqual(lcovFiles({ root, patterns: ['../lcov.info', '/etc/hosts', '../*/lcov.info'], notes }), []);
	assert.equal(notes.length, 3);
	for (const n of notes) assert.match(n, /is outside the repository, so it is not read/);
	const r = build({ root, base: 'origin/develop', lcov: '../lcov.info' });
	assert.match(r.warnings.join('\n'), /\.\.\/lcov\.info is outside the repository/);
	assert.match(summary(r), /\.\.\/lcov\.info is outside the repository/);
	assert.match(r.note, /no coverage data was found at \.\.\/lcov\.info/);
});

// ---- configurable test files and JUnit results ----

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'junit');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

test('the JS test globs stay the default, and coverage.testGlobs adds firmware tests as unit tests', () => {
	const cfg = load().coverage;
	assert.deepEqual(cfg.testGlobs, []);
	assert.equal(cfg.results, 'lcov', 'lcov stays the default');
	assert.deepEqual(cfg.junitPath, []);
	const globs = { unitGlobs: cfg.unitGlobs, functionalGlobs: cfg.functionalGlobs };
	assert.equal(classifyTestFile('src/orders.test.ts', globs), 'unit');
	assert.equal(classifyTestFile('components/ring/test/test_ring.c', globs), null, 'not a test without testGlobs');
	const firmware = { ...globs, testGlobs: ['**/test/**/*.c', '**/pytest_*.py'] };
	assert.equal(classifyTestFile('components/ring/test/test_ring.c', firmware), 'unit');
	assert.equal(classifyTestFile('test/test_parser/test_main.c', firmware), 'unit');
	assert.equal(classifyTestFile('pytest_blink.py', firmware), 'unit');
	assert.equal(classifyTestFile('main/app_main.c', firmware), null);
	assert.equal(classifyTestFile('src/orders.test.ts', firmware), 'unit', 'the defaults still count');
	assert.equal(classifyTestFile('e2e/test/flow.c', firmware), 'functional', 'functional globs are checked first');
});

test('JUnit from pytest-embedded, PlatformIO and ctest is counted case by case', () => {
	assert.deepEqual(parseJunit(fixture('pytest-embedded.xml')), {
		suites: 1,
		tests: 3,
		failures: 0,
		errors: 0,
		skipped: 1,
		failing: [],
		declared: { failures: 0, errors: 0 },
	});
	const pio = parseJunit(fixture('platformio.xml'));
	assert.deepEqual(
		{ ...pio, failing: undefined },
		{
			suites: 2,
			tests: 4,
			failures: 1,
			errors: 0,
			skipped: 0,
			failing: undefined,
			declared: { failures: 1, errors: 0 },
		},
	);
	assert.deepEqual(pio.failing, ['test_rejects_<empty>'], 'entities in a name are decoded');
	const ctest = parseJunit(fixture('ctest.xml'));
	assert.equal(ctest.tests, 3);
	assert.equal(ctest.errors, 1);
	assert.deepEqual(ctest.failing, ['timer_test.timer_test']);
	// a single <testsuite> root, a self-closing case, attributes in any order and numeric entities
	const one = parseJunit(
		`<testsuite tests="2"><testcase name='a&#x26;b' classname="k"/><testcase classname="k" name="c&#38;d"><failure/><error/></testcase></testsuite>`,
	);
	assert.deepEqual([one.tests, one.failures, one.errors, one.failing], [2, 0, 1, ['k.c&d']], 'an error outranks a failure in one case');
});

test('text that is not a whole JUnit report is not read as one', () => {
	for (const [name, text] of [
		['truncated', fixture('truncated.xml')],
		['empty', fixture('empty.xml')],
		['another root', '<coverage line-rate="1"><packages/></coverage>'],
		['an unclosed case', '<testsuite><testcase name="a"></testsuite>'],
		['two roots', '<testsuite><testcase name="a"/></testsuite><testsuite/>'],
		['a case in a case', '<testsuite><testcase name="a"><testcase name="b"/></testcase></testsuite>'],
		['plain text', 'PASSED 12 tests'],
	])
		assert.equal(parseJunit(text), null, name);
	assert.equal(parseJunit(fixture('no-cases.xml')).tests, 0);
	assert.equal(parseJunit('\uFEFF<testsuite><testcase name="a"/></testsuite>').tests, 1, 'a byte order mark is not markup');
	// a tag-like text in CDATA or a comment is not a test case
	assert.equal(
		parseJunit(
			'<testsuite><!-- <testcase name="x"/> --><testcase name="a"><system-out><![CDATA[<testcase>]]></system-out></testcase></testsuite>',
		).tests,
		1,
	);
});

test('JUnit results are passing evidence only when every file is a report, a test ran and none failed or errored', () => {
	const r = (...names) =>
		junitResults(
			names.map((n) => ({ file: `results/${n}`, text: fixture(n) })),
			{ patterns: ['results/*.xml'] },
		);
	const ok = r('pytest-embedded.xml');
	assert.equal(ok.passing, true);
	assert.deepEqual(ok.totals, { suites: 1, tests: 3, failures: 0, errors: 0, skipped: 1 });
	assert.equal(ok.note, null);
	const failing = r('pytest-embedded.xml', 'platformio.xml');
	assert.equal(failing.passing, false, 'a failure is not passing');
	assert.deepEqual(failing.failing, ['test_rejects_<empty>']);
	assert.equal(r('ctest.xml').passing, false, 'an error is not passing');
	const cut = r('pytest-embedded.xml', 'truncated.xml');
	assert.equal(cut.passing, false, 'a file cut short counts against the run');
	assert.match(cut.note, /results\/truncated\.xml \(not a JUnit report\) is not evidence/);
	assert.equal(r('empty.xml').passing, false);
	assert.match(r('no-cases.xml').note, /no test cases/);
	assert.equal(r('declared-failure.xml').passing, false, 'a suite that declares a failure no case shows');
	assert.match(r('declared-failure.xml').note, /declares more failures/);
	const skipped = junitResults([{ file: 's.xml', text: '<testsuite><testcase name="a"><skipped/></testcase></testsuite>' }]);
	assert.equal(skipped.passing, false);
	assert.match(skipped.note, /every test case was skipped/);
	const none = junitResults([], { patterns: ['XUNIT_RESULT.xml'] });
	assert.equal(none.passing, false);
	assert.match(none.note, /no JUnit results were found at XUNIT_RESULT\.xml/);
	const many = junitResults([
		{
			file: 'm.xml',
			text: `<testsuite>${Array.from({ length: 12 }, (_, i) => `<testcase name="t${i}"><failure/></testcase>`).join('')}</testsuite>`,
		},
	]);
	assert.equal(many.failing.length, 10);
	assert.match(summary(report({ diff: '', lcovText: null, results: many })), /failed: t0, .*t9 and 2 more/);
});

test('with coverage.results junit, build reads the JUnit files beside the lcov data; with lcov it reads none', () => {
	const root = repo();
	fs.mkdirSync(path.join(root, 'test-results'));
	fs.copyFileSync(path.join(FIXTURES, 'pytest-embedded.xml'), path.join(root, 'test-results/pytest.xml'));
	fs.copyFileSync(path.join(FIXTURES, 'platformio.xml'), path.join(root, 'test-results/pio.xml'));
	fs.mkdirSync(path.join(root, 'coverage'));
	fs.writeFileSync(path.join(root, 'coverage/lcov.info'), 'SF:src/orders.ts\nDA:3,1\nend_of_record\n');
	const plain = build({ root, base: 'origin/develop' });
	assert.equal(plain.results, null, 'lcov reads no JUnit');
	assert.equal(plain.totals.reached, 1);
	const junit = merge(load(), { coverage: { results: 'junit', junitPath: ['test-results/*.xml'] } });
	const r = build({ root, base: 'origin/develop', cfg: junit });
	assert.equal(r.totals.reached, 1, 'line reach still comes from lcov');
	assert.deepEqual(
		r.results.files.map((f) => f.path),
		['test-results/pio.xml', 'test-results/pytest.xml'],
	);
	assert.deepEqual(r.results.totals, { suites: 3, tests: 7, failures: 1, errors: 0, skipped: 1 });
	assert.equal(r.results.passing, false);
	const text = summary(r);
	assert.match(text, /test results \(JUnit, read from 2 files\): 7 tests in 3 suite\(s\), 1 failed, 0 errors, 1 skipped: not passing/);
	assert.match(text, /failed: test_rejects_<empty>/);
	fs.rmSync(path.join(root, 'test-results/pio.xml'));
	assert.match(summary(build({ root, base: 'origin/develop', cfg: junit })), /read from 1 file\): 3 tests .*: passing/);
	const missing = build({ root, base: 'origin/develop', cfg: merge(load(), { coverage: { results: 'junit', junitPath: ['XUNIT_RESULT.xml'] } }) });
	assert.equal(missing.results.passing, false);
	assert.match(summary(missing), /no JUnit results were found at XUNIT_RESULT\.xml/);
});

test('coverage.testGlobs, coverage.results and coverage.junitPath are validated', () => {
	const v = (coverage) => validate(merge(load(), { coverage }), { env: {} }).join('\n');
	assert.equal(v({ testGlobs: ['**/test/**/*.c'], results: 'junit', junitPath: ['XUNIT_RESULT.xml'] }), '');
	assert.equal(v({ results: 'lcov' }), '');
	assert.match(v({ testGlobs: '**/*.c' }), /coverage\.testGlobs must be a list of globs/);
	assert.match(v({ results: 'xunit' }), /coverage\.results must be one of lcov, junit/);
	assert.match(v({ junitPath: 'a.xml' }), /coverage\.junitPath must be a list of paths/);
	assert.match(v({ results: 'junit' }), /coverage\.results junit needs coverage\.junitPath/);
});
