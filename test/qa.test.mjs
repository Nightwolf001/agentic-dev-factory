import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	QaError,
	baseFor,
	bench,
	benchSteps,
	buildReadiness,
	done,
	globToRegExp,
	markNa,
	noBehaviourGlobsFor,
	nonUiGlobsFor,
	passStart,
	qaRetries,
	record,
	start,
	uiGlobsFor,
	verify,
} from '../bin/qa.mjs';

const QA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'qa.mjs');
const PROFILES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'qa', 'profiles.yaml');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

function makeRepo() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-'));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.mkdirSync(path.join(root, '.factory/qa/cases/APP-1'), { recursive: true });
	fs.writeFileSync(path.join(root, '.factory/qa/cases/APP-1/login.yaml'), 'appId: x\n');
	fs.writeFileSync(path.join(root, '.factory/qa/cases/APP-1/arm.yaml'), 'appId: x\n');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	return root;
}

// A PNG signature plus padding: valid magic, over the 1 KB floor, unique per seed.
function png(root, name, seed, size = 2048) {
	const shots = `${root}-shots`;
	fs.mkdirSync(shots, { recursive: true });
	const file = path.join(shots, `${name}.png`);
	const buf = Buffer.alloc(size, seed);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
	fs.writeFileSync(file, buf);
	return file;
}
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof QaError && re.test(e.message));

test('start refuses a dirty tree and a ticket with no authored case', () => {
	const root = makeRepo();
	fs.writeFileSync(path.join(root, 'stray.txt'), 'x');
	refused(() => start({ root, key: 'APP-1', profile: 'web' }), /not clean/);
	fs.rmSync(path.join(root, 'stray.txt'));
	assert.throws(
		() => start({ root, key: 'APP-9', profile: 'web' }),
		(e) => e.code === 2 && /needs_own_case/.test(e.message),
	);
});

test('verify refuses a [WIP] title and accepts the same head once retitled; without a title it is unchanged', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'a', 1) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'b', 2) });
	done({ root, run: m.run });
	const head = g(root, 'rev-parse', 'HEAD');
	for (const t of ['[WIP] Arm button [APP-1]', '  [wip] arm [APP-1]', '[Wip]x'])
		refused(() => verify({ root, head, run: m.run, prTitle: t }), /the PR is a work-in-progress draft \(\[WIP\] title\)/);
	assert.equal(verify({ root, head, run: m.run, prTitle: 'Arm button [APP-1]' }).ok, true);
	assert.equal(verify({ root, head, run: m.run, prTitle: 'Arm button, not [WIP] [APP-1]' }).ok, true);
	assert.deepEqual(verify({ root, head, run: m.run }), verify({ root, head, run: m.run, prTitle: undefined }));
});

test('a full walk passes and verify accepts the recorded head', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'a', 1) });
	refused(() => done({ root, run: m.run }), /not recorded: arm/);
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'b', 2) });
	const res = done({ root, run: m.run });
	assert.equal(res.verdict, 'pass');
	assert.equal(verify({ root, head: g(root, 'rev-parse', 'HEAD'), run: m.run }).ok, true);
});

test('two records of one case at different steps keep both assertions', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({
		root,
		run: m.run,
		caseSlug: 'login',
		status: 'pass',
		assertion: 'login screen shows the email field',
		screenshot: png(root, 'a', 1),
		step: 1,
	});
	record({
		root,
		run: m.run,
		caseSlug: 'login',
		status: 'pass',
		assertion: 'home screen shows the arm button',
		screenshot: png(root, 'b', 2),
		step: 2,
	});
	const c = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory/qa', `run-${m.run}.json`), 'utf8')).cases.find((x) => x.slug === 'login');
	assert.equal(c.assertions.length, 2);
	assert.deepEqual(
		c.assertions.map((x) => [x.step, x.assertion]),
		[
			[1, 'login screen shows the email field'],
			[2, 'home screen shows the arm button'],
		],
	);
	assert.ok(c.assertions.every((x) => typeof x.at === 'string'));
	assert.equal(c.assertion, 'home screen shows the arm button', 'the newest stays where readers look');
});

// A walked run, and verify run as the scheduler runs it, from the repository, whose settings decide the review steps.
function verifyCli(settings) {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'a', 1) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'b', 2) });
	done({ root, run: m.run });
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/.gitignore'), '*\n');
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), settings);
	return spawnSync(process.execPath, [QA, 'verify', '--worktree', root, '--head', g(root, 'rev-parse', 'HEAD'), '--run', String(m.run)], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, DF_STATE_DIR: `${root}-state` },
	});
}

test('verify refuses with the reason when the project settings file is not JSON', () => {
	const r = verifyCli('{');
	assert.notEqual(r.status, 0, r.stdout);
	assert.match(r.stderr, /verify cannot read the settings/);
	assert.match(r.stderr, /config\.json/);
	assert.match(r.stderr, /data, infra, security, firmware and hardware steps cannot be known/);
});

test('verify still passes with a valid settings file', () => {
	const r = verifyCli(JSON.stringify({ review: {} }));
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(r.stdout).ok, true);
});

test('record refuses weak evidence', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	const base = { root, run: m.run, caseSlug: 'login', status: 'pass' };
	refused(() => record({ ...base, assertion: 'ok', screenshot: png(root, 'a', 1) }), /at least 8/);
	refused(() => record({ ...base, assertion: 'same as run #3 earlier', screenshot: png(root, 'a', 1) }), /another run/);
	refused(() => record({ ...base, assertion: 'login screen visible', screenshot: png(root, 'tiny', 1, 100) }), /at least 1024/);
	const fake = png(root, 'fake', 7);
	fs.writeFileSync(fake, Buffer.alloc(2048, 7));
	refused(() => record({ ...base, assertion: 'login screen visible', screenshot: fake }), /not a PNG/);
	refused(() => record({ ...base, assertion: 'login screen visible' }), /needs at least one screenshot/);
	const old = png(root, 'old', 3);
	const past = new Date(Date.now() - 3600_000);
	fs.utimesSync(old, past, past);
	refused(() => record({ ...base, assertion: 'login screen visible', screenshot: old }), /predates/);
});

test('duplicate screenshot bytes across cases are refused', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen visible', screenshot: png(root, 'a', 5) });
	refused(
		() => record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'b', 5) }),
		/already registered/,
	);
});

test('a failed case yields a fail verdict that verify rejects', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'fail', assertion: 'arm button missing on screen' });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'b', 2) });
	assert.equal(done({ root, run: m.run }).verdict, 'fail');
	refused(() => verify({ root, head: g(root, 'rev-parse', 'HEAD'), run: m.run }), /verdict is fail/);
});

test('HEAD moving invalidates the run and verify checks the PR head', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen visible', screenshot: png(root, 'a', 1) });
	fs.writeFileSync(path.join(root, 'late.txt'), 'x');
	g(root, 'add', 'late.txt');
	g(root, 'commit', '-qm', 'late');
	refused(() => record({ root, run: m.run, caseSlug: 'arm', status: 'fail', assertion: 'armed banner missing' }), /HEAD moved/);
	refused(() => done({ root, run: m.run }), /not recorded|HEAD moved/);
});

test('verify detects tampered evidence', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	const r1 = record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen visible', screenshot: png(root, 'a', 1) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'b', 2) });
	done({ root, run: m.run });
	fs.appendFileSync(path.join(root, r1.evidence.file), 'x');
	refused(() => verify({ root, head: g(root, 'rev-parse', 'HEAD'), run: m.run }), /changed since recorded/);
});

test('mark-na is accepted only when every changed file is documentation, a test or a formatting rule', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/X-1-x');
	fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs/guide.md'), '# guide');
	fs.writeFileSync(path.join(root, 'src.test.js'), 'test()');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'docs and tests');
	const ok = markNa({ root, key: 'X-1', profile: 'web', reason: 'documentation and tests only' });
	assert.equal(ok.verdict, 'not_applicable');
	assert.equal(verify({ root, head: g(root, 'rev-parse', 'HEAD'), key: 'X-1' }).ok, true);
	// a backend file used to be exempt because it is not a UI file: it changes behaviour, so it needs QA
	fs.mkdirSync(path.join(root, 'services/api'), { recursive: true });
	fs.writeFileSync(path.join(root, 'services/api/a.js'), '1');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'api');
	refused(() => markNa({ root, key: 'X-1', profile: 'web', reason: 'backend only change' }), /can alter behaviour.*services\/api\/a\.js/);
	refused(() => markNa({ root, key: 'X-1', profile: 'service', reason: 'a worker change' }), /can alter behaviour/);
	// a UI file is refused the same way
	fs.mkdirSync(path.join(root, 'web/src'), { recursive: true });
	fs.writeFileSync(path.join(root, 'web/src/App.vue'), '1');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'ui');
	refused(() => markNa({ root, key: 'X-1', profile: 'web', reason: 'backend only change' }), /can alter behaviour/);
});

test('the reason for not applicable has to say something, and a profile with no list cannot declare it', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/X-3-x');
	fs.writeFileSync(path.join(root, 'README.md'), '# hi');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'docs');
	refused(() => markNa({ root, key: 'X-3', profile: 'web', reason: 'docs' }), /at least 8 characters/);
	refused(() => markNa({ root, key: 'X-3', profile: 'no-such-profile', reason: 'documentation only' }), /no noBehaviourGlobs/);
	// a repository's own file that lists only nonUiGlobs keeps working: they are the fallback
	fs.writeFileSync(path.join(root, 'dev-factory.qa.yaml'), 'web:\n  uiGlobs:\n    - "**/*.vue"\n  nonUiGlobs:\n    - "**/*.md"\n');
	assert.equal(markNa({ root, key: 'X-3', profile: 'web', reason: 'documentation only' }).verdict, 'not_applicable');
	assert.deepEqual(noBehaviourGlobsFor(root, 'web'), ['**/*.md']);
	assert.ok(noBehaviourGlobsFor(makeRepo(), 'service').includes('docs/**'), 'the shipped service profile');
});

test('markdown under a UI folder is documentation, not UI surface, but code beside it still needs a walk', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/X-2-docs');
	fs.mkdirSync(path.join(root, 'app/ios/Sources'), { recursive: true });
	fs.writeFileSync(path.join(root, 'app/ios/Sources/AGENTS.md'), '# notes');
	fs.writeFileSync(path.join(root, 'app/ios/AGENTS.md'), '# notes');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'docs');
	assert.equal(markNa({ root, key: 'X-2', profile: 'mobile', reason: 'documentation only' }).verdict, 'not_applicable');
	fs.writeFileSync(path.join(root, 'app/ios/Sources/Screen.swift'), '1');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'code');
	refused(() => markNa({ root, key: 'X-2', profile: 'mobile', reason: 'documentation only' }), /can alter behaviour.*Screen\.swift/);
});

test('profile globs parse and match', () => {
	const root = makeRepo();
	const globs = uiGlobsFor(root, 'mobile').map(globToRegExp);
	assert.ok(globs.some((r) => r.test('app/ios/Sources/Home.swift')));
	assert.ok(!globs.some((r) => r.test('services/api/x.js')));
	const docs = nonUiGlobsFor(root, 'mobile').map(globToRegExp);
	assert.ok(docs.some((r) => r.test('app/ios/Sources/AGENTS.md')));
	assert.ok(!docs.some((r) => r.test('app/ios/Sources/Home.swift')));
});

// ---- two-step review ----
import { SPECIALIST_AXES, reviewRecord as recordReview, reviewStatus } from '../bin/qa.mjs';

// Records as the scheduler's reviewer agent writes them: qa.mjs stamps the role from run.json.
const reviewRecord = (o) => recordReview({ by: 'reviewer', ...o });

const passedRun = (root) => {
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen visible', screenshot: png(root, 'r1', 11) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'r2', 12) });
	done({ root, run: m.run });
	return m.run;
};
const head = (root) => g(root, 'rev-parse', 'HEAD');
const SUMMARY = 'Compared every acceptance criterion with the diff and tests';

test('review step 2 needs a clean step 1 at the same commit', () => {
	const root = makeRepo();
	refused(() => reviewRecord({ root, axis: 'standards', head: head(root), summary: SUMMARY, findings: '[]' }), /step 1/);
	const bad = [{ severity: 'High', file: 'a.js', line: 3, note: 'criterion two is not implemented' }];
	reviewRecord({ root, axis: 'spec', head: head(root), summary: SUMMARY, findings: JSON.stringify(bad) });
	refused(() => reviewRecord({ root, axis: 'standards', head: head(root), summary: SUMMARY, findings: '[]' }), /open Critical or High/);
	assert.equal(reviewStatus({ root }).clean, false);
});

test('review counts come from findings and bad findings are refused', () => {
	const root = makeRepo();
	const h = head(root);
	refused(() => reviewRecord({ root, axis: 'spec', head: h, summary: 'short', findings: '[]' }), /20 characters/);
	refused(() => reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: 'nope' }), /JSON array/);
	refused(
		() =>
			reviewRecord({
				root,
				axis: 'spec',
				head: h,
				summary: SUMMARY,
				findings: '[{"severity":"Huge","file":"a","line":1,"note":"long enough note"}]',
			}),
		/severity/,
	);
	refused(
		() =>
			reviewRecord({
				root,
				axis: 'spec',
				head: h,
				summary: SUMMARY,
				findings: '[{"severity":"Low","file":"a","line":0,"note":"long enough note"}]',
			}),
		/line/,
	);
	const r = reviewRecord({
		root,
		axis: 'spec',
		head: h,
		summary: SUMMARY,
		findings: '[{"severity":"Low","file":"a.js","line":2,"note":"naming could be clearer"}]',
	});
	assert.deepEqual(r.counts, { critical: 0, high: 0, medium: 0, low: 1 });
	refused(() => reviewRecord({ root, axis: 'spec', head: 'deadbeef', summary: SUMMARY, findings: '[]' }), /not the current HEAD/);
});

test('verify with require-review needs both steps clean at the QA head', () => {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	refused(() => verify({ root, head: h, run, requireReview: true }), /review step spec is not recorded/);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	refused(() => verify({ root, head: h, run, requireReview: true }), /review step standards is not recorded/);
	reviewRecord({
		root,
		axis: 'standards',
		head: h,
		summary: SUMMARY,
		findings: '[{"severity":"Medium","file":"a.js","line":9,"note":"consider extracting a helper"}]',
	});
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
	assert.equal(reviewStatus({ root }).rounds, 1);
});

// ---- specialist review axes ----
import { triggeredAxes } from '../bin/qa.mjs';

const AXES_CFG = { data: ['**/migrations/**'], infra: ['.github/workflows/**'], security: ['**/*token*'] };
function withDiff(files) {
	const root = makeRepo();
	g(root, 'branch', 'origin-develop');
	for (const f of files) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), 'x\n');
	}
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	return root;
}

test('triggeredAxes maps changed paths to specialist axes, and an unreadable base requires every configured axis', () => {
	const root = withDiff(['services/api/migrations/001.sql', 'src/a.js']);
	assert.deepEqual(triggeredAxes({ root, specialistAxes: AXES_CFG, base: 'origin-develop' }), ['data']);
	assert.deepEqual(
		triggeredAxes({ root, specialistAxes: AXES_CFG, base: 'no-such-ref' }),
		Object.keys(AXES_CFG).filter((a) => AXES_CFG[a].length),
		'not reading the diff is never a reason to skip a review',
	);
	assert.deepEqual(triggeredAxes({ root, specialistAxes: {}, base: 'no-such-ref' }), [], 'with nothing configured there is nothing to require');
});

test('a triggered axis must be recorded and clean before verify passes', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const run = passedRun(root);
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	refused(() => reviewRecord({ root, axis: 'infra', head: h, summary: SUMMARY, findings: '[]' }), /standards step has not been recorded/);
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	const opts = { root, head: h, run, requireReview: true, specialistAxes: AXES_CFG, base: 'origin-develop' };
	assert.equal(reviewStatus({ root, specialistAxes: AXES_CFG, base: 'origin-develop' }).clean, false);
	refused(() => verify(opts), /review step infra is not recorded/);
	reviewRecord({
		root,
		axis: 'infra',
		head: h,
		summary: SUMMARY,
		findings: '[{"severity":"High","file":"a","line":1,"note":"secret in workflow"}]',
	});
	refused(() => verify(opts), /infra has 1 open/);
});

test('verify passes once the triggered axis is clean', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards', 'infra']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(verify({ root, head: h, run, requireReview: true, specialistAxes: AXES_CFG, base: 'origin-develop' }).ok, true);
	assert.equal(reviewStatus({ root, specialistAxes: AXES_CFG, base: 'origin-develop' }).clean, true);
});

// ---- the firmware axis ----
const SHIPPED_AXES = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).review.specialistAxes;
const firmwareFor = (files, specialistAxes = SHIPPED_AXES) =>
	triggeredAxes({ root: withDiff(files), specialistAxes, base: 'origin-develop' }).includes('firmware');

test('the shipped firmware globs trigger the firmware axis on each config file and on pin headers', () => {
	for (const f of [
		'sdkconfig',
		'sdkconfig.defaults.esp32s3',
		'firmware/app/sdkconfig.defaults',
		'partitions.csv',
		'device/partitions_ota.csv',
		'main/Kconfig.projbuild',
		'components/led/Kconfig',
		'platformio.ini',
		'main/idf_component.yml',
		'main/include/pins.h',
		'src/board_cyd.h',
		'include/display_pins.h',
		'components/hal/pinmap_s3.h',
	])
		assert.equal(firmwareFor([f]), true, f);
	assert.deepEqual(triggeredAxes({ root: withDiff(['platformio.ini']), specialistAxes: SHIPPED_AXES, base: 'origin-develop' }), ['firmware']);
});

test('a C or C++ source under the firmware QA globs triggers it; docs, web files and sources outside them do not', () => {
	for (const f of ['firmware/main/app_main.c', 'firmware/cyd/src/main.cpp', 'firmware/components/led/include/led.h', 'firmware/sketch/blink.ino'])
		assert.equal(firmwareFor([f]), true, f);
	for (const f of [
		'README.md',
		'firmware/README.md',
		'docs/firmware/flashing.md',
		'firmware/docs/pins.md',
		'web/src/app.tsx',
		'src/server.js',
		'tools/gen/table.c',
		'native/ios/Bridge.h',
	])
		assert.equal(firmwareFor([f]), false, f);
});

test("the firmware sources follow the repository's own firmwareGlobs", () => {
	const root = withDiff(['device/main/app_main.c']);
	assert.deepEqual(triggeredAxes({ root, specialistAxes: SHIPPED_AXES, base: 'origin-develop' }), [], 'not firmware by the shipped globs');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory', 'qa.yaml'), 'firmware:\n  runner: pytest-embedded\n  firmwareGlobs:\n    - "device/**"\n');
	assert.deepEqual(triggeredAxes({ root, specialistAxes: SHIPPED_AXES, base: 'origin-develop' }), ['firmware']);
});

test('review.specialistAxes.firmware replaces the shipped globs, and an empty list turns the axis off', () => {
	const own = { firmware: ['hw/**/*.h'] };
	assert.equal(firmwareFor(['hw/s3/io.h'], own), true);
	assert.equal(firmwareFor(['sdkconfig'], own), false, 'the shipped list is replaced, not added to');
	assert.equal(firmwareFor(['firmware/main/app_main.c'], own), true, 'sources under firmwareGlobs still count');
	for (const f of ['sdkconfig', 'firmware/main/app_main.c']) assert.equal(firmwareFor([f], { firmware: [] }), false, f);
	assert.deepEqual(triggeredAxes({ root: withDiff(['x']), specialistAxes: { firmware: [] }, base: 'no-such-ref' }), []);
	assert.deepEqual(triggeredAxes({ root: withDiff(['x']), specialistAxes: own, base: 'no-such-ref' }), ['firmware']);
});

// ---- the hardware axis ----
const hardwareFor = (files, specialistAxes = SHIPPED_AXES) =>
	triggeredAxes({ root: withDiff(files), specialistAxes, base: 'origin-develop' }).includes('hardware');

test('the hardware axis is triggered by KiCad files and nothing else', () => {
	assert.deepEqual(SHIPPED_AXES.hardware, ['**/*.kicad_*']);
	for (const f of ['board.kicad_sch', 'hw/main/main.kicad_pcb', 'hw/main/main.kicad_pro', 'hw/lib/custom.kicad_sym', 'hw/main/main.kicad_dru'])
		assert.equal(hardwareFor([f]), true, f);
	for (const f of [
		'firmware/main/app_main.c',
		'docs/device/pinmux.yaml',
		'README.md',
		'hw/README.md',
		'hw/main/main.net',
		'hw/fp-lib-table',
		'platformio.ini',
	])
		assert.equal(hardwareFor([f]), false, f);
	assert.deepEqual(triggeredAxes({ root: withDiff(['hw/main/main.kicad_pcb']), specialistAxes: SHIPPED_AXES, base: 'origin-develop' }), [
		'hardware',
	]);
	assert.equal(hardwareFor(['board.kicad_sch'], { ...SHIPPED_AXES, hardware: [] }), false, '[] turns it off');
	assert.ok(SPECIALIST_AXES.includes('hardware'));
});

test('a triggered hardware axis is recorded after standards and verify needs it clean', () => {
	const root = withDiff(['hw/main/main.kicad_sch']);
	const run = passedRun(root);
	const h = head(root);
	const opts = { root, head: h, run, requireReview: true, specialistAxes: SHIPPED_AXES, base: 'origin-develop' };
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	refused(() => verify(opts), /review step hardware is not recorded/);
	const note = 'EN (net /EN) has no capacitor: add 1 uF from EN to GND (pin-lint en-rc)';
	reviewRecord({
		root,
		axis: 'hardware',
		head: h,
		summary: SUMMARY,
		findings: JSON.stringify([{ severity: 'High', file: 'hw/main/main.kicad_sch', line: 1, note }]),
	});
	refused(() => verify(opts), /hardware has 1 open/);
	reviewRecord({ root, axis: 'hardware', head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(verify(opts).ok, true);
});

test('a triggered firmware axis is recorded after standards and verify needs it clean', () => {
	const root = withDiff(['firmware/main/app_main.c']);
	const run = passedRun(root);
	const h = head(root);
	const opts = { root, head: h, run, requireReview: true, specialistAxes: SHIPPED_AXES, base: 'origin-develop' };
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	refused(() => reviewRecord({ root, axis: 'firmware', head: h, summary: SUMMARY, findings: '[]' }), /standards step has not been recorded/);
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	assert.deepEqual(reviewStatus({ root, specialistAxes: SHIPPED_AXES, base: 'origin-develop' }).triggered, ['firmware']);
	refused(() => verify(opts), /review step firmware is not recorded/);
	const note = 'xTaskCreate stack of 512 looks like words; ESP-IDF counts bytes, use 4096 and measure the high-water mark';
	const r = reviewRecord({
		root,
		axis: 'firmware',
		head: h,
		summary: SUMMARY,
		findings: JSON.stringify([{ severity: 'High', file: 'firmware/main/app_main.c', line: 1, note }]),
	});
	assert.equal(r.axis, 'firmware');
	refused(() => verify(opts), /firmware has 1 open/);
	reviewRecord({ root, axis: 'firmware', head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(verify(opts).ok, true);
});

test('verify by key finds the run made at the PR head, never a PR number', () => {
	const root = makeRepo();
	const head = g(root, 'rev-parse', 'HEAD');
	refused(() => verify({ root, head, key: 'APP-1' }), /no QA run at/);
	const m = start({ root, key: 'APP-1', profile: 'web' });
	refused(() => verify({ root, head, key: 'APP-1' }), /no QA run at/);
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'a', 1) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'b', 2) });
	done({ root, run: m.run });
	assert.equal(verify({ root, head, key: 'APP-1' }).ok, true);
	assert.equal(verify({ root, head: head.slice(0, 9), key: 'APP-1' }).ok, true);
	refused(() => verify({ root, head: 'f'.repeat(40), key: 'APP-1' }), /no QA run at/);
	refused(() => verify({ root, head, key: 'OTHER-2' }), /no QA run at/);
});

test('verify refuses a review record that no reviewer agent wrote', () => {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	for (const by of [undefined, null, 'builder']) {
		for (const axis of ['spec', 'standards']) recordReview({ root, axis, head: h, summary: SUMMARY, findings: '[]', by });
		refused(() => verify({ root, head: h, run, requireReview: true }), /review step spec was not recorded by a reviewer agent/);
		refused(() => verify({ root, head: h, run, requireReview: true }), /review step standards was not recorded by a reviewer agent/);
	}
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
	assert.equal(reviewStatus({ root }).axes.spec.by, 'reviewer');
});

test('the CLI records a review only for the axis its run.json names, and only as a reviewer', () => {
	const root = makeRepo();
	const h = head(root);
	const cli = (axis) =>
		spawnSync('node', [QA, 'review', 'record', '--worktree', root, '--axis', axis, '--head', h, '--summary', SUMMARY, '--findings', '[]'], {
			encoding: 'utf8',
			env: { ...process.env, DF_STATE_DIR: path.join(root, 'state') },
		});
	const runJson = (run) => {
		fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
		fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', ...run }));
	};
	assert.notEqual(cli('spec').status, 0, 'no run.json');
	runJson({ role: 'builder' });
	assert.match(cli('spec').stderr, /only the reviewer the scheduler dispatched/);
	runJson({ role: 'reviewer', axis: 'standards' });
	assert.match(cli('spec').stderr, /only the spec reviewer/);
	runJson({ role: 'reviewer', axis: 'spec' });
	const ok = cli('spec');
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(ok.stdout).by, 'reviewer');
});

test('the ui profile is read from the plugin, so a worktree whose base has no dev-factory folder still works', () => {
	const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-bare-'));
	assert.equal(fs.existsSync(path.join(bare, 'dev-factory')), false);
	assert.ok(uiGlobsFor(bare, 'mobile').length > 0);
});

test("the diff base is the run's base branch, with DF_BASE_REF overriding and origin/develop as the default", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-base-'));
	const saved = process.env.DF_BASE_REF;
	delete process.env.DF_BASE_REF;
	try {
		assert.equal(baseFor(root), 'origin/develop');
		fs.mkdirSync(path.join(root, '.dev-factory'));
		fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', base: 'feature/X-1-base' }));
		assert.equal(baseFor(root), 'origin/feature/X-1-base');
		fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', base: '--upload-pack=x' }));
		assert.equal(baseFor(root), 'origin/develop', 'an unusable name in run.json is ignored');
		process.env.DF_BASE_REF = 'origin/other';
		assert.equal(baseFor(root), 'origin/other');
	} finally {
		if (saved === undefined) delete process.env.DF_BASE_REF;
		else process.env.DF_BASE_REF = saved;
	}
});

test('ticket base prints the branch a ticket names and nothing when it names none', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-tb-'));
	const f = path.join(dir, 'd.md');
	fs.writeFileSync(f, 'Summary\n\nBase branch: feature/X-1-base\n\nAcceptance criteria\n- a thing\n');
	const named = spawnSync('node', [QA, 'ticket', 'base', '--file', f], { encoding: 'utf8' });
	assert.equal(named.status, 0);
	assert.equal(JSON.parse(named.stdout).base, 'feature/X-1-base');
	fs.writeFileSync(f, 'Summary\n\nAcceptance criteria\n- a thing\n');
	assert.equal(JSON.parse(spawnSync('node', [QA, 'ticket', 'base', '--file', f], { encoding: 'utf8' }).stdout).base, null);
});

test('a repository replaces the default QA profiles with its own dev-factory.qa.yaml', () => {
	const root = makeRepo();
	assert.ok(
		uiGlobsFor(root, 'web').some((g) => g === '**/*.vue'),
		'the plugin defaults apply without a file',
	);
	fs.writeFileSync(
		path.join(root, 'dev-factory.qa.yaml'),
		'web:\n  runner: playwright\n  uiGlobs:\n    - "site/**"\n  nonUiGlobs:\n    - "**/*.md"\n',
	);
	assert.deepEqual(uiGlobsFor(root, 'web'), ['site/**']);
	assert.deepEqual(nonUiGlobsFor(root, 'web'), ['**/*.md']);
});

test('verify refuses commits authored by an agent or carrying an agent trailer when attribution is off', async () => {
	const { attributionProblems } = await import('../bin/qa.mjs');
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/X-9-attr');
	const commit = (msg, extra = []) => {
		fs.writeFileSync(path.join(root, `f${Math.random()}.txt`), 'x');
		g(root, 'add', '-A');
		g(root, ...extra, 'commit', '-qm', msg);
	};
	commit('Plain change [X-9]');
	assert.deepEqual(attributionProblems(root, 'HEAD', 'origin/develop'), []);
	commit('With trailer [X-9]\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>');
	assert.match(attributionProblems(root, 'HEAD', 'origin/develop')[0], /agent attribution line/);
	commit('Agent author [X-9]', ['-c', 'user.name=Claude', '-c', 'user.email=noreply@anthropic.com']);
	const problems = attributionProblems(root, 'HEAD', 'origin/develop');
	assert.equal(problems.length, 2);
	assert.match(problems.join(' '), /authored or committed by an agent identity/);
	assert.match(attributionProblems(root, 'HEAD', 'origin/no-such-base')[0], /could not be read/, 'an unknown base is not a clean verdict');
});

// ---- verdicts survive a merge of the base ----
import { diffHash, dirtyFiles } from '../bin/qa.mjs';
import { seal } from '../scripts/env-build-files.mjs';

// develop (also origin/develop) plus a task branch with one commit of its own.
function branchWithWork() {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/APP-1-x');
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src/feature.js'), 'a\nb\nc\nd\ne\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'feature');
	return root;
}
// The base moves on (an unrelated file, and a line above the ticket's own code), then is merged into the branch.
function mergeBaseIn(root, { absorbTicketFile = false } = {}) {
	g(root, 'checkout', '-q', 'develop');
	fs.writeFileSync(path.join(root, 'other.txt'), 'base work\n');
	if (absorbTicketFile) {
		// the base lands the very same file: the ticket's change shrinks, so what was walked is no longer the change
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src/feature.js'), 'a\nb\nc\nd\ne\n');
	}
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base moved');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-q', 'task/APP-1-x');
	g(root, 'merge', '-q', '--no-edit', 'develop');
}

test('the change hash ignores a merged-in base and notices a different change', () => {
	const root = branchWithWork();
	const before = diffHash(root, 'HEAD', 'origin/develop');
	assert.match(before, /^[0-9a-f]{64}$/);
	mergeBaseIn(root);
	assert.equal(diffHash(root, 'HEAD', 'origin/develop'), before, 'same change after the merge');
	fs.appendFileSync(path.join(root, 'src/feature.js'), 'more\n');
	g(root, 'commit', '-qam', 'more');
	assert.notEqual(diffHash(root, 'HEAD', 'origin/develop'), before);
	assert.equal(diffHash(root, 'HEAD', 'origin/nope'), null);
});

test('a QA verdict and the reviews survive a merge of the base, and verify reports where they came from', () => {
	const root = branchWithWork();
	const run = passedRun(root);
	const h0 = head(root);
	reviewRecord({ root, axis: 'spec', head: h0, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h0, summary: SUMMARY, findings: '[]' });
	mergeBaseIn(root);
	const h1 = head(root);
	assert.notEqual(h0, h1);
	const v = verify({ root, head: h1, key: 'APP-1', requireReview: true });
	assert.equal(v.ok, true);
	assert.equal(v.carriedFrom, h0);
	assert.equal(v.prHead, h1);
	const st = reviewStatus({ root, head: h1 });
	assert.equal(st.clean, true);
	assert.equal(st.axes.spec.carriedFrom, h0);
	// by run number too
	assert.equal(verify({ root, head: h1, run }).carriedFrom, h0);
	// at its own head nothing is "carried"
	assert.equal(verify({ root, head: h0, key: 'APP-1', requireReview: true }).carriedFrom, undefined);
});

test('a change to the ticket’s own diff, or a base merge that alters it, ends the carry', () => {
	const root = branchWithWork();
	passedRun(root);
	const h0 = head(root);
	reviewRecord({ root, axis: 'spec', head: h0, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h0, summary: SUMMARY, findings: '[]' });
	fs.appendFileSync(path.join(root, 'src/feature.js'), 'f\n');
	g(root, 'commit', '-qam', 'own change after QA');
	refused(() => verify({ root, head: head(root), key: 'APP-1' }), /no QA run at|is not the PR head/);

	const other = branchWithWork();
	passedRun(other);
	const o0 = head(other);
	reviewRecord({ root: other, axis: 'spec', head: o0, summary: SUMMARY, findings: '[]' });
	mergeBaseIn(other, { absorbTicketFile: true });
	refused(() => verify({ root: other, head: head(other), key: 'APP-1' }), /no QA run at|is not the PR head/);
	assert.equal(reviewStatus({ root: other, head: head(other) }).axes.spec, null);
});

test('a failed run is never carried, and a head that is not a descendant is not either', () => {
	const root = branchWithWork();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'fail', assertion: 'login screen missing', screenshot: png(root, 'f1', 21) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'f2', 22) });
	done({ root, run: m.run });
	mergeBaseIn(root);
	refused(() => verify({ root, head: head(root), key: 'APP-1' }), /no QA run at/);
});

test('a not-applicable record is carried the same way', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/APP-1-x');
	fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs/note.md'), 'note\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'docs only');
	markNa({ root, key: 'APP-1', profile: 'web', reason: 'documentation only change' });
	mergeBaseIn(root);
	const v = verify({ root, head: head(root), key: 'APP-1' });
	assert.equal(v.verdict, 'not_applicable');
	assert.ok(v.carriedFrom);
});

// ---- build files the environment step rewrote ----

test('a build file the environment rewrote does not dirty the tree, but the ticket’s own edit to it does', () => {
	const root = makeRepo();
	fs.mkdirSync(path.join(root, 'ios'), { recursive: true });
	fs.writeFileSync(path.join(root, 'ios/Podfile.lock'), 'PODS: []\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'pods');
	fs.writeFileSync(path.join(root, 'ios/Podfile.lock'), 'PODS: [rewritten-by-install]\n');
	assert.deepEqual(dirtyFiles(root), ['ios/Podfile.lock'], 'dirty before it is sealed');
	assert.deepEqual(seal({ worktree: root, globs: ['ios/Podfile.lock'] }).sealed, ['ios/Podfile.lock']);
	assert.deepEqual(dirtyFiles(root), [], 'sealed: the environment’s rewrite');
	const m = start({ root, key: 'APP-1', profile: 'web' });
	assert.equal(m.run, 1, 'a walk can start');
	fs.appendFileSync(path.join(root, 'ios/Podfile.lock'), '# the ticket edited this\n');
	assert.deepEqual(dirtyFiles(root), ['ios/Podfile.lock'], 'a ticket’s own edit is dirty again');
	fs.writeFileSync(path.join(root, 'ios/Podfile.lock'), 'PODS: [rewritten-by-install]\n');
	assert.deepEqual(dirtyFiles(root), [], 'back to what was sealed');
});

test('only files that match the globs and are changed are sealed', () => {
	const root = makeRepo();
	fs.writeFileSync(path.join(root, 'package-lock.json'), '{}\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'lock');
	fs.writeFileSync(path.join(root, 'package-lock.json'), '{"a":1}\n');
	fs.writeFileSync(path.join(root, 'src.js'), 'x\n');
	assert.deepEqual(seal({ worktree: root, globs: ['package-lock.json'] }).sealed, ['package-lock.json']);
	assert.deepEqual(dirtyFiles(root), ['src.js'], 'a file outside the globs stays dirty');
	assert.deepEqual(seal({ worktree: root, globs: ['nothing/**'] }).sealed, []);
});

// ---- api and worker cases, probes, videos and logs ----
import http from 'node:http';
import { caseSummary, listCaseFiles, probe } from '../bin/qa.mjs';
import { LIMITS, allowedHosts, checkRequest, isPrivateAddress, probe as sendProbe } from '../scripts/probe-lib.mjs';

function serviceRepo({ env = null } = {}) {
	const root = makeRepo();
	const dir = path.join(root, '.factory/qa/cases/APP-2');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'create-order.api.md'), '# POST /orders answers 201\n');
	fs.writeFileSync(path.join(dir, 'send-receipt.worker.md'), '# the receipt job sends one email\n');
	fs.writeFileSync(path.join(dir, 'order-screen.yaml'), 'appId: x\n');
	fs.writeFileSync(path.join(dir, 'notes.md'), 'not a case\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'service cases');
	if (env) {
		fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
		fs.writeFileSync(path.join(root, '.dev-factory/env.json'), JSON.stringify(env));
	}
	return root;
}
const answer =
	(status, body = '{"ok":true}', headers = { 'content-type': 'application/json' }) =>
	async () =>
		new Response(body, { status, headers });
const mp4 = (root, name, seed = 5, size = 4096) => {
	const f = path.join(`${root}-shots`, `${name}.mp4`);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	const b = Buffer.alloc(size, seed);
	Buffer.from('00000018667479706d703432', 'hex').copy(b);
	fs.writeFileSync(f, b);
	return f;
};
const textFile = (root, name, text) => {
	const f = path.join(`${root}-shots`, name);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, text);
	return f;
};

test('a case file is a ui, api or worker case by its name, and the run counts them per kind', () => {
	const root = serviceRepo();
	assert.deepEqual(listCaseFiles(root, 'APP-2'), [
		{ slug: 'create-order.api', kind: 'api' },
		{ slug: 'order-screen', kind: 'ui' },
		{ slug: 'send-receipt.worker', kind: 'worker' },
	]);
	const m = start({ root, key: 'APP-2', profile: 'service' });
	assert.deepEqual(
		m.cases.map((c) => `${c.slug}:${c.kind}`),
		['create-order.api:api', 'order-screen:ui', 'send-receipt.worker:worker'],
	);
	assert.deepEqual(caseSummary([{ kind: 'api', status: 'pass' }, { kind: 'api', status: 'fail' }, { kind: 'ui' }, {}]), {
		api: { total: 2, passed: 1, failed: 1 },
		ui: { total: 2, passed: 0, failed: 0 },
	});
});

test('an api case passes on a probe that got the answer it expected, or on a screenshot; a probe that did not is not a pass', async () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const base = { root, run: m.run, caseSlug: 'create-order.api' };
	refused(() => record({ ...base, status: 'pass', assertion: 'the order was created' }), /at least one screenshot or probe/);
	const bad = await probe({
		...base,
		url: 'http://localhost:3000/orders',
		method: 'POST',
		body: '{"sku":1}',
		expectStatus: 201,
		fetchImpl: answer(500, 'boom'),
	});
	assert.equal(bad.ok, false);
	refused(() => record({ ...base, status: 'pass', assertion: 'the order was created' }), /did not get the expected answer/);
	const good = await probe({
		...base,
		url: 'http://localhost:3000/orders',
		method: 'POST',
		body: '{"sku":1}',
		expectStatus: 201,
		step: 2,
		fetchImpl: answer(201, '{"id":7}'),
	});
	assert.equal(good.ok, true);
	assert.equal(good.probe.status, 201);
	const r = record({ ...base, status: 'pass', assertion: 'POST /orders answered 201 with the new id' });
	assert.equal(r.case.status, 'pass');
	// the probe file is evidence: verify checks its hash
	const stored = JSON.parse(fs.readFileSync(path.join(root, good.file), 'utf8'));
	assert.equal(stored.status, 201);
	assert.equal(stored.bodyExcerpt, '{"id":7}');
	// a failing case needs no evidence
	assert.equal(record({ root, run: m.run, caseSlug: 'order-screen', status: 'fail', assertion: 'the screen did not render' }).case.status, 'fail');
});

test('a worker case passes on the worker’s own output, never on a video or a log alone', () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const base = { root, run: m.run, caseSlug: 'send-receipt.worker', status: 'pass', assertion: 'the receipt job sent one email' };
	refused(() => record(base), /at least one screenshot or piece of worker evidence/);
	refused(() => record({ ...base, video: mp4(root, 'v1') }), /a video or a log alone does not pass a case/);
	refused(() => record({ ...base, log: textFile(root, 'job.log', 'job started\njob done\n') }), /a video or a log alone does not pass a case/);
	refused(() => record({ ...base, kind: 'worker' }), /--kind worker together with --evidence-file/);
	refused(() => record({ ...base, evidenceFile: textFile(root, 'e.txt', 'x') }), /--kind worker together with --evidence-file/);
	refused(() => record({ ...base, kind: 'worker', evidenceFile: textFile(root, 'e.txt', 'sent') }), /at least 32 characters/);
	// a file that redacts down to nothing shows nothing, however long it was
	refused(
		() =>
			record({
				...base,
				kind: 'worker',
				evidenceFile: textFile(
					root,
					'secrets.txt',
					'user=jane.doe@example.com other=john.roe@example.com third=a.b@example.org fourth=c.d@example.net',
				),
			}),
		/at least 32 characters/,
	);
	refused(
		() =>
			record({
				root,
				run: m.run,
				caseSlug: 'create-order.api',
				status: 'pass',
				assertion: 'an api case',
				kind: 'worker',
				evidenceFile: textFile(root, 'e2.txt', 'x'.repeat(60)),
			}),
		/belongs to a \.worker\.md case/,
	);
	const r = record({
		...base,
		kind: 'worker',
		evidenceFile: textFile(root, 'out.txt', 'job 41 finished; sent 1 email to the queue topic receipts; mail id 7'),
	});
	assert.equal(r.case.status, 'pass');
	assert.deepEqual(
		r.evidenceAdded.map((e) => e.type),
		['worker'],
	);
	// the same output cannot be reused for another case
	const other = start({ root, key: 'APP-2', profile: 'service' });
	record({
		root,
		run: other.run,
		caseSlug: 'send-receipt.worker',
		status: 'fail',
		assertion: 'first try failed',
		kind: 'worker',
		evidenceFile: textFile(root, 'again.txt', 'job 41 finished; sent 1 email to the queue topic receipts; mail id 7'),
	});
});

test('videos need the right magic bytes and size, logs are kept as a redacted tail, and both are only support', () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const base = { root, run: m.run, caseSlug: 'order-screen', status: 'pass', assertion: 'the order screen shows the new order' };
	const notVideo = path.join(`${root}-shots`, 'fake.mp4');
	fs.mkdirSync(path.dirname(notVideo), { recursive: true });
	fs.writeFileSync(notVideo, Buffer.alloc(4096, 7));
	refused(() => record({ ...base, video: notVideo }), /not an MP4, MOV or WebM/);
	refused(() => record({ ...base, video: mp4(root, 'tiny', 3, 100) }), /at least 1024/);
	const webm = path.join(`${root}-shots`, 'a.webm');
	fs.writeFileSync(webm, Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(3000, 9)]));
	const noisy = [
		'start',
		...Array.from({ length: 400 }, (_, i) => `line ${i} user jane.doe@example.com token Bearer abcdefghijklmnop${i}`),
		'the end',
	].join('\n');
	const r = record({
		...base,
		screenshot: png(root, 'order', 31),
		video: webm,
		log: textFile(root, 'run.log', noisy),
		secrets: [],
	});
	assert.deepEqual(
		r.evidenceAdded.map((e) => e.type),
		['image', 'video', 'log'],
	);
	const log = fs.readFileSync(path.join(root, r.evidenceAdded[2].file), 'utf8');
	assert.ok(Buffer.byteLength(log) <= 8 * 1024, 'a tail, not the whole log');
	assert.match(log, /the end$/);
	assert.doesNotMatch(log, /jane\.doe|abcdefghijklmnop/);
	assert.match(log, /\[redacted:email address\]/);
	assert.doesNotMatch(log, /^start/m, 'the oldest lines are the ones dropped');
	const done1 = (() => {
		for (const slug of ['create-order.api', 'send-receipt.worker'])
			record({ root, run: m.run, caseSlug: slug, status: 'fail', assertion: `${slug} not walked here` });
		return done({ root, run: m.run });
	})();
	assert.equal(done1.verdict, 'fail');
	assert.deepEqual(done1.caseSummary, {
		api: { total: 1, passed: 0, failed: 1 },
		ui: { total: 1, passed: 1, failed: 0 },
		worker: { total: 1, passed: 0, failed: 1 },
	});
});

test('literal secrets named by env.json are removed from kept logs and worker output', () => {
	const root = serviceRepo({ env: { secretEnv: ['QA_ACCOUNT_PASSWORD'] } });
	process.env.QA_ACCOUNT_PASSWORD = 'correct-horse-battery';
	try {
		const m = start({ root, key: 'APP-2', profile: 'service' });
		const r = record({
			root,
			run: m.run,
			caseSlug: 'send-receipt.worker',
			status: 'pass',
			assertion: 'the worker sent the receipt mail',
			kind: 'worker',
			evidenceFile: textFile(root, 'w.txt', 'signed in with correct-horse-battery and sent the receipt to the customer queue'),
			secrets: ['correct-horse-battery'],
		});
		const stored = fs.readFileSync(path.join(root, r.evidenceAdded[0].file), 'utf8');
		assert.equal(stored, 'signed in with [redacted:secret] and sent the receipt to the customer queue');
	} finally {
		delete process.env.QA_ACCOUNT_PASSWORD;
	}
});

test('a probe is sent only to this machine or to a host env.json names, and nothing sensitive is kept or echoed', async () => {
	const env = { hosts: ['api.staging.test'], webBaseUrl: 'https://app.example.test:8443/x', remote: { url: 'https://r.example.test' } };
	assert.deepEqual([...allowedHosts(env)].sort(), ['127.0.0.1', '[::1]', 'api.staging.test', 'app.example.test', 'localhost', 'r.example.test']);
	const ok = (url, extra = {}) => checkRequest({ url, env, ...extra });
	for (const url of [
		'http://localhost:3000/x',
		'http://127.0.0.1/x',
		'http://[::1]:8080/x',
		'https://api.staging.test/x',
		'https://APP.example.test/x',
		'https://r.example.test/x',
	])
		assert.ok(ok(url).url, url);
	const refusedWith = (url, re, extra) =>
		assert.throws(
			() => ok(url, extra),
			(e) => re.test(e.message) && !e.message.includes(url),
			`${url}`,
		);
	refusedWith('https://evil.example/x', /not this machine and not named/);
	refusedWith('http://localhost.evil.test/x', /not this machine/);
	refusedWith('http://127.0.0.2/x', /not this machine/);
	refusedWith('http://0x7f.1/x'.replace('0x7f.1', '10.0.0.1'), /not this machine/);
	refusedWith('http://user:pw@localhost/x', /credentials/);
	refusedWith('http://:pw@localhost/x', /credentials/);
	refusedWith('ftp://localhost/x', /only http and https/);
	refusedWith('not a url', /does not parse/);
	refusedWith('http://localhost/x', /method must be/, { method: 'TRACE' });
	refusedWith('http://localhost/x', /over 65536 bytes/, { bodyBytes: LIMITS.requestBody + 1 });
	for (const bad of ['X-A: b\r\nX-Evil: 1', 'X-A: b\nX-Evil: 1', 'X-A: b\0', 'no colon', ': valuex', 'Bad Name: v'])
		assert.throws(
			() => ok('http://localhost/x', { headers: [bad] }),
			(e) => !e.message.includes('Evil') && !e.message.includes(bad),
			bad,
		);
	for (const h of ['Host: x', 'content-length: 5']) assert.throws(() => ok('http://localhost/x', { headers: [h] }), /set by the request itself/);
	assert.deepEqual(
		ok('http://localhost/x', { headers: ['Authorization: Bearer abc', 'X-Trace: 1'], method: 'post' }).headers.map(([n]) => n),
		['Authorization', 'X-Trace'],
	);
});

test('a probe keeps header names, never their values, and a little of the redacted answer', async () => {
	const seen = [];
	const fetchImpl = async (url, init) => (
		seen.push({ url: String(url), init }),
		new Response('hello jane.doe@example.com ' + 'x'.repeat(10_000), {
			status: 200,
			headers: { 'content-type': 'text/plain', 'set-cookie': 'sid=abc' },
		})
	);
	const rec = await sendProbe({
		url: 'http://localhost:3000/orders?token=SECRETQUERY&page=2',
		method: 'POST',
		headers: ['Authorization: Bearer abcdefghijklmnop1234', 'X-Req: 1'],
		body: '{"password":"hunter2"}',
		fetchImpl,
	});
	assert.equal(seen[0].init.redirect, 'manual', 'a redirect is never followed');
	assert.equal(seen[0].init.headers.Authorization, 'Bearer abcdefghijklmnop1234', 'the value is sent');
	const stored = JSON.stringify(rec);
	for (const leak of ['abcdefghijklmnop1234', 'hunter2', 'SECRETQUERY', 'jane.doe@example.com', 'sid=abc'])
		assert.ok(!stored.includes(leak), `${leak} is not kept`);
	assert.deepEqual(rec.requestHeaderNames, ['Authorization', 'X-Req']);
	assert.deepEqual(rec.queryNames, ['token', 'page']);
	assert.equal(rec.path, '/orders');
	assert.equal(rec.requestBodyBytes, 22);
	assert.ok(rec.responseHeaderNames.includes('content-type'), 'the names of the answer’s headers are kept');
	assert.ok(rec.bodyExcerpt.length <= LIMITS.excerpt);
	assert.equal(
		rec.bodyBytes,
		'hello jane.doe@example.com '.length + 10_000,
		'the whole answer was read (under 64 KB) and only the excerpt is kept',
	);
	assert.equal(rec.truncated, true);
	assert.match(rec.bodyExcerpt, /^hello \[redacted:email address\]/);
});

test('a probe reads at most 64 KB, ends at 15 seconds, and a failure names no request value', async () => {
	const big = new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(16 * 1024).fill(97)) }), { status: 200 });
	const rec = await sendProbe({ url: 'http://localhost/x', fetchImpl: async () => big });
	assert.equal(rec.bodyBytes, LIMITS.read);
	assert.equal(rec.truncated, true);
	const failing = async () => {
		throw Object.assign(new Error('connect ECONNREFUSED http://localhost/x?token=SECRETQUERY with Authorization: Bearer zzz'), {
			cause: { code: 'ECONNREFUSED' },
		});
	};
	await assert.rejects(
		sendProbe({ url: 'http://localhost/x?token=SECRETQUERY', headers: ['Authorization: Bearer zzz'], fetchImpl: failing }),
		(e) => /request failed \(ECONNREFUSED\)/.test(e.message) && !/SECRETQUERY|zzz|localhost/.test(e.message),
	);
	const slow = async (url, init) => {
		init.signal.throwIfAborted(); // the signal is already spent: that is what a 15 second wait looks like here
		return new Response('never');
	};
	const realTimeout = AbortSignal.timeout;
	AbortSignal.timeout = () => AbortSignal.abort(Object.assign(new Error('t'), { name: 'TimeoutError' }));
	try {
		await assert.rejects(sendProbe({ url: 'http://localhost/x', fetchImpl: slow }), /no answer within 15 seconds/);
	} finally {
		AbortSignal.timeout = realTimeout;
	}
	assert.equal(LIMITS.timeoutMs, 15_000);
	// headers arrive, then the body stalls until the deadline: the same message, not a raw AbortError
	const stalls = async (url, init) =>
		new Response(
			new ReadableStream({
				pull() {
					throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
				},
			}),
			{ status: 200 },
		);
	await assert.rejects(
		sendProbe({ url: 'http://localhost/x?token=SECRETQUERY', fetchImpl: stalls }),
		(e) => /no answer within 15 seconds/.test(e.message) && !/SECRETQUERY/.test(e.message),
	);
});

test('qa.mjs probe sends a real request and registers it; the CLI refuses a host that is not allowed', async () => {
	const server = http.createServer((req, res) => {
		res.writeHead(201, { 'content-type': 'application/json' });
		res.end('{"id":7}');
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	try {
		const root = serviceRepo();
		const m = start({ root, key: 'APP-2', profile: 'service' });
		const run = (...a) =>
			new Promise((resolve) => {
				const c = spawn(process.execPath, [QA, ...a, '--worktree', root]);
				let stdout = '';
				let stderr = '';
				c.stdout.on('data', (d) => (stdout += d));
				c.stderr.on('data', (d) => (stderr += d));
				c.on('close', (status) => resolve({ status, stdout, stderr }));
			});
		const ok = await run(
			'probe',
			'--run',
			String(m.run),
			'--case',
			'create-order.api',
			'--url',
			`http://127.0.0.1:${port}/orders`,
			'--method',
			'POST',
			'--header',
			'X-A: 1',
			'--header',
			'X-B: 2',
			'--expect-status',
			'201',
		);
		assert.equal(ok.status, 0, ok.stderr);
		const out = JSON.parse(ok.stdout);
		assert.equal(out.probe.status, 201);
		assert.deepEqual(
			JSON.parse(fs.readFileSync(path.join(root, out.file), 'utf8')).requestHeaderNames,
			['X-A', 'X-B'],
			'a repeated --header is read each time',
		);
		const no = await run('probe', '--run', String(m.run), '--case', 'create-order.api', '--url', 'https://example.com/x');
		assert.equal(no.status, 1);
		assert.match(no.stderr, /probe refused or failed: that host is not this machine/);
		assert.doesNotMatch(no.stderr, /example\.com/);
		const rec = await run(
			'record',
			'--run',
			String(m.run),
			'--case',
			'create-order.api',
			'--status',
			'pass',
			'--assertion',
			'POST /orders answered 201 as expected',
		);
		assert.equal(rec.status, 0, rec.stderr);
	} finally {
		server.close();
	}
});

test('verify reports the case counts per kind and still checks every kind of evidence file', async () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const p = await probe({ root, run: m.run, caseSlug: 'create-order.api', url: 'http://localhost/o', expectStatus: 200, fetchImpl: answer(200) });
	record({ root, run: m.run, caseSlug: 'create-order.api', status: 'pass', assertion: 'GET /o answered 200' });
	record({
		root,
		run: m.run,
		caseSlug: 'send-receipt.worker',
		status: 'pass',
		assertion: 'the job sent the mail',
		kind: 'worker',
		evidenceFile: textFile(root, 'j.txt', 'job 9 finished and sent one mail to the queue'),
	});
	record({ root, run: m.run, caseSlug: 'order-screen', status: 'pass', assertion: 'the screen lists the order', screenshot: png(root, 's', 44) });
	done({ root, run: m.run });
	const v = verify({ root, head: head(root), run: m.run });
	assert.deepEqual(v.caseSummary, {
		api: { total: 1, passed: 1, failed: 0 },
		ui: { total: 1, passed: 1, failed: 0 },
		worker: { total: 1, passed: 1, failed: 0 },
	});
	fs.appendFileSync(path.join(root, p.file), ' ');
	refused(() => verify({ root, head: head(root), run: m.run }), /evidence changed since recorded/);
});

// ---- review findings ----
import { carried } from '../bin/qa.mjs';

test('a verdict is not carried to a commit that is not built on the one it was made at, even for an identical change', () => {
	const root = branchWithWork();
	passedRun(root);
	const h0 = head(root);
	// the same change, made again on its own branch from the base: same diff, a different history
	g(root, 'checkout', '-qb', 'task/APP-1-again', 'origin/develop');
	g(root, 'cherry-pick', '--no-commit', h0);
	g(root, 'commit', '-qm', 'the same change, made again'); // a different message: the same author, time and tree would give the same commit id
	const h1 = head(root);
	assert.notEqual(h0, h1);
	assert.equal(diffHash(root, h0, 'origin/develop'), diffHash(root, h1, 'origin/develop'), 'the change is the same');
	assert.equal(
		carried(root, { head: h0, diffHash: diffHash(root, h0, 'origin/develop') }, h1, 'origin/develop'),
		false,
		'the head is not a descendant',
	);
	refused(() => verify({ root, head: h1, key: 'APP-1' }), /no QA run at/);
});

test('the same lines moved elsewhere in a file are a different change', () => {
	const root = makeRepo();
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src/a.js'), 'if (ok) {\n  x();\n}\ny();\nz();\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'file');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'inside');
	fs.writeFileSync(path.join(root, 'src/a.js'), 'if (ok) {\n  x();\n  guard();\n}\ny();\nz();\n');
	g(root, 'commit', '-qam', 'guard inside the block');
	const inside = diffHash(root, 'HEAD', 'origin/develop');
	g(root, 'checkout', '-qb', 'outside', 'origin/develop');
	fs.writeFileSync(path.join(root, 'src/a.js'), 'if (ok) {\n  x();\n}\ny();\n  guard();\nz();\n');
	g(root, 'commit', '-qam', 'guard after y');
	assert.notEqual(diffHash(root, 'HEAD', 'origin/develop'), inside);
	// ...while unrelated work above it, which only shifts line numbers, does not change the hash
	g(root, 'checkout', '-q', 'inside');
	g(root, 'checkout', '-q', 'develop');
	fs.writeFileSync(path.join(root, 'src/a.js'), '// header\n// header\nif (ok) {\n  x();\n}\ny();\nz();\n');
	g(root, 'commit', '-qam', 'base adds a header');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-q', 'inside');
	g(root, 'merge', '-q', '--no-edit', 'develop');
	assert.equal(diffHash(root, 'HEAD', 'origin/develop'), inside, 'a header added above shifts numbers, not the change');
});

test('moving code to a documentation path is not a documentation change: a rename lists both paths', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/X-9-x');
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src/server.js'), 'listen();\n'.repeat(20));
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'server');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'mv', 'src/server.js', 'docs/server.md');
	g(root, 'commit', '-qm', 'move the server into docs');
	refused(() => markNa({ root, key: 'X-9', profile: 'web', reason: 'documentation only' }), /src\/server\.js/);
});

test('evidence of a case is one file per step: a second probe takes the next step, a second capture at a taken step is refused', async () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const base = { root, run: m.run, caseSlug: 'create-order.api' };
	const first = await probe({ ...base, url: 'http://localhost/o', expectStatus: 201, fetchImpl: answer(500, 'boom') });
	const second = await probe({ ...base, url: 'http://localhost/o', expectStatus: 201, fetchImpl: answer(201, '{"id":1}') });
	assert.notEqual(first.file, second.file, 'the earlier answer stays on record');
	assert.match(second.file, /-probe-2\.json$/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(root, first.file), 'utf8')).status, 500);
	await assert.rejects(
		probe({ ...base, url: 'http://localhost/o', step: 2, fetchImpl: answer(200) }),
		/step 2 of case create-order\.api already holds evidence/,
	);
	record({ ...base, status: 'pass', assertion: 'POST /o answered 201 on the retry' });
	record({ root, run: m.run, caseSlug: 'order-screen', status: 'pass', assertion: 'the order screen shows it', screenshot: png(root, 'p1', 61) });
	refused(
		() =>
			record({
				root,
				run: m.run,
				caseSlug: 'order-screen',
				status: 'fail',
				assertion: 'a second look at the screen',
				screenshot: png(root, 'p2', 62),
			}),
		/step 1 of case order-screen already holds evidence/,
	);
	record({
		root,
		run: m.run,
		caseSlug: 'send-receipt.worker',
		status: 'pass',
		assertion: 'the job mailed the receipt',
		kind: 'worker',
		evidenceFile: textFile(root, 'wk.txt', 'job 12 finished and sent one email to the receipts queue topic'),
	});
	done({ root, run: m.run });
	assert.equal(
		verify({ root, head: head(root), run: m.run }).ok,
		true,
		'and the run still verifies, which an overwritten file would have prevented',
	);
});

test('a screen is shown by a picture: a probe cannot pass a ui case, nor worker output an api case', async () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	await probe({ root, run: m.run, caseSlug: 'order-screen', url: 'http://localhost/o', fetchImpl: answer(200) });
	refused(
		() => record({ root, run: m.run, caseSlug: 'order-screen', status: 'pass', assertion: 'the order screen is up' }),
		/at least one screenshot/,
	);
	refused(
		() => record({ root, run: m.run, caseSlug: 'send-receipt.worker', status: 'pass', assertion: 'the job did it', screenshot: undefined }),
		/at least one screenshot or piece of worker evidence/,
	);
});

test('globs: ** is any depth of folders, not a prefix of a name', () => {
	const re = (g) => globToRegExp(g);
	assert.equal(re('**/tests/**').test('src/latests/handler.js'), false);
	assert.equal(re('**/tests/**').test('tests/a.js'), true);
	assert.equal(re('**/tests/**').test('a/b/tests/c/d.js'), true);
	assert.equal(re('**/*.md').test('README.md'), true);
	assert.equal(re('**/*.md').test('docs/a/b.md'), true);
	assert.equal(re('**/*.md').test('README.mdx'), false);
	assert.equal(re('docs/**').test('docs/a/b.md'), true);
	assert.equal(re('docs/**').test('xdocs/a.md'), false);
	assert.equal(re('.github/workflows/**').test('.github/workflows/ci.yml'), true);
	assert.equal(re('ios/*.xcodeproj/project.pbxproj').test('ios/App.xcodeproj/project.pbxproj'), true);
	assert.equal(re('*.json').test('a/b.json'), false, 'a single star stays in one folder');
	assert.equal(re('a?c').test('abc'), true);
});

test('ticket remote prints the Remote-QA request of a ticket, or null', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-remote-'));
	const f = path.join(dir, 't.md');
	const run = () => JSON.parse(spawnSync(process.execPath, [QA, 'ticket', 'remote', '--file', f], { encoding: 'utf8' }).stdout);
	fs.writeFileSync(f, 'Summary\nRemote-QA: staging (account: reviewer)\n');
	assert.deepEqual(run(), { remote: { env: 'staging', account: 'reviewer' } });
	fs.writeFileSync(f, 'Summary only\n');
	assert.deepEqual(run(), { remote: null });
});

test('a record is carried only to a descendant of the commit it was made at (carried checks ancestry, not just the change hash)', async () => {
	const { carried } = await import('../bin/qa.mjs');
	const root = branchWithWork();
	const h0 = head(root);
	const rec = { head: h0, diffHash: diffHash(root, h0, 'origin/develop') };
	// a sibling commit with the very same change: same diff hash, but not built on h0
	g(root, 'checkout', '-q', 'develop');
	g(root, 'checkout', '-qb', 'sibling');
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src/feature.js'), 'a\nb\nc\nd\ne\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'the same change, made apart');
	const sibling = head(root);
	assert.notEqual(sibling, h0);
	assert.equal(diffHash(root, sibling, 'origin/develop'), rec.diffHash, 'the change is identical');
	assert.equal(carried(root, rec, sibling, 'origin/develop'), false, 'but the sibling is not a descendant');
	assert.equal(carried(root, rec, h0, 'origin/develop'), true);
});

test('a standards review can be recorded after the base was merged in, when the spec review is carried', () => {
	const root = branchWithWork();
	const h0 = head(root);
	reviewRecord({ root, axis: 'spec', head: h0, summary: SUMMARY, findings: '[]' });
	mergeBaseIn(root);
	const h1 = head(root);
	const r = reviewRecord({ root, axis: 'standards', head: h1, summary: SUMMARY, findings: '[]', base: 'origin/develop' });
	assert.equal(r.head, h1);
});

test('an assertion may mention a colour or a page, and may not lean on another run', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	const base = { root, run: m.run, caseSlug: 'login', status: 'pass' };
	record({ ...base, assertion: 'the button is colour #3b82f6 and says previous page', screenshot: png(root, 'c1', 31) });
	for (const bad of ['same as run 2', 'as in run #3', 'previously passed', 'passed in the previous run', 'see walk 1 for this']) {
		refused(() => record({ ...base, caseSlug: 'arm', assertion: bad, screenshot: png(root, 'c2', 32) }), /another run/);
	}
});

test('probe reads its body from a file and says when the file is missing', async () => {
	const root = serviceRepo();
	const m = start({ root, key: 'APP-2', profile: 'service' });
	const base = { root, run: m.run, caseSlug: 'create-order.api', url: 'http://localhost:3000/orders', method: 'POST', expectStatus: 201 };
	let sent = null;
	const ok = await probe({
		...base,
		bodyFile: textFile(root, 'body.json', '{"sku":7}'),
		fetchImpl: async (url, init) => (
			(sent = init.body), new Response('{"id":1}', { status: 201, headers: { 'content-type': 'application/json' } })
		),
	});
	assert.equal(ok.ok, true);
	assert.equal(sent, '{"sku":7}');
	await assert.rejects(probe({ ...base, step: 2, bodyFile: path.join(root, 'nope.json'), fetchImpl: answer(201) }), /body file not found/);
});

// ---- cases are scratch work in .devfactory/qa/cases, bound to a run by digests ----
import { casesDirFor } from '../bin/qa.mjs';

// a repository whose only cases for APP-3 sit uncommitted under .devfactory (the repository does not ignore the folder here:
// the exemption in dirtyFiles is what lets the run start)
function scratchRepo() {
	const root = makeRepo();
	const dir = path.join(root, '.devfactory/qa/cases/APP-3');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'login.yaml'), 'appId: x\n');
	fs.writeFileSync(path.join(dir, 'arm.yaml'), 'appId: y\n');
	return { root, dir };
}
const walkBoth = (root, m, seed = 11) => {
	record({
		root,
		run: m.run,
		caseSlug: 'login',
		status: 'pass',
		assertion: 'login screen shows the arm button',
		screenshot: png(root, `sa${seed}`, seed),
	});
	record({
		root,
		run: m.run,
		caseSlug: 'arm',
		status: 'pass',
		assertion: 'armed banner visible after tap',
		screenshot: png(root, `sb${seed}`, seed + 1),
	});
};

test('start accepts uncommitted cases under .devfactory and records their digests', () => {
	const { root } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	assert.deepEqual(Object.keys(m.caseDigests).sort(), ['.devfactory/qa/cases/APP-3/arm.yaml', '.devfactory/qa/cases/APP-3/login.yaml']);
	for (const v of Object.values(m.caseDigests)) assert.match(v, /^[0-9a-f]{64}$/);
	assert.deepEqual(
		m.cases.map((c) => c.slug),
		['arm', 'login'],
	);
});

test('done fails with cases_changed when a case changed after start', () => {
	const { root, dir } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	fs.writeFileSync(path.join(dir, 'login.yaml'), 'appId: z\n');
	refused(() => done({ root, run: m.run }), /^cases_changed: .*APP-3\/login\.yaml/);
	fs.writeFileSync(path.join(dir, 'login.yaml'), 'appId: x\n');
	assert.equal(done({ root, run: m.run }).verdict, 'pass', 'put back, the run closes');
});

test('done fails with cases_changed when a case was added', () => {
	const { root, dir } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	fs.writeFileSync(path.join(dir, 'extra.yaml'), 'appId: x\n');
	refused(() => done({ root, run: m.run }), /^cases_changed: .*APP-3\/extra\.yaml/);
});

test('done fails with cases_changed when a case was removed', () => {
	const { root, dir } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	fs.rmSync(path.join(dir, 'arm.yaml'));
	refused(() => done({ root, run: m.run }), /^cases_changed: .*APP-3\/arm\.yaml/);
});

test('a file that is not a case does not bind the run', () => {
	const { root, dir } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	fs.writeFileSync(path.join(dir, 'notes.md'), 'scratch\n');
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
});

test('verify fails with cases_changed when a case changed after done', () => {
	const { root, dir } = scratchRepo();
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	done({ root, run: m.run });
	const head = g(root, 'rev-parse', 'HEAD');
	assert.equal(verify({ root, head, run: m.run }).ok, true);
	fs.appendFileSync(path.join(dir, 'login.yaml'), '# edited\n');
	refused(() => verify({ root, head, run: m.run }), /cases_changed: .*APP-3\/login\.yaml/);
	refused(() => verify({ root, head, key: 'APP-3' }), /cases_changed/);
});

test('a manifest without caseDigests still verifies', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	walkBoth(root, m, 21);
	done({ root, run: m.run });
	const file = path.join(root, '.dev-factory/qa', `run-${m.run}.json`);
	const body = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.ok(body.caseDigests, 'a new run carries them');
	delete body.caseDigests;
	fs.writeFileSync(file, JSON.stringify(body));
	assert.equal(verify({ root, head: g(root, 'rev-parse', 'HEAD'), run: m.run }).ok, true);
});

test('legacy .factory/qa/cases is read when the new folder has nothing for the key', () => {
	const root = makeRepo();
	assert.equal(casesDirFor(root, 'APP-1'), path.join('.factory', 'qa', 'cases'));
	assert.deepEqual(
		listCaseFiles(root, 'APP-1').map((c) => c.slug),
		['arm', 'login'],
	);
	const m = start({ root, key: 'APP-1', profile: 'web' });
	assert.deepEqual(Object.keys(m.caseDigests).sort(), ['.factory/qa/cases/APP-1/arm.yaml', '.factory/qa/cases/APP-1/login.yaml']);
	assert.equal(casesDirFor(root, 'APP-9'), path.join('.devfactory', 'qa', 'cases'), 'neither has it: the new folder');
	fs.mkdirSync(path.join(root, '.devfactory/qa/cases/APP-1'), { recursive: true });
	assert.equal(casesDirFor(root, 'APP-1'), path.join('.factory', 'qa', 'cases'), 'an empty folder for the key is nothing');
	fs.writeFileSync(path.join(root, '.devfactory/qa/cases/APP-1/new.yaml'), 'appId: n\n');
	assert.equal(casesDirFor(root, 'APP-1'), path.join('.devfactory', 'qa', 'cases'));
	assert.deepEqual(
		listCaseFiles(root, 'APP-1').map((c) => c.slug),
		['new'],
	);
});

test('legacy cases stay committed work: a run does not start over uncommitted ones', () => {
	const root = makeRepo();
	fs.writeFileSync(path.join(root, '.factory/qa/cases/APP-1/late.yaml'), 'appId: x\n');
	refused(() => start({ root, key: 'APP-1', profile: 'web' }), /not clean.*\.factory\/qa\/cases\/APP-1\/late\.yaml/);
});

test('the needs_own_case message names the folder under .devfactory', () => {
	const root = makeRepo();
	assert.throws(
		() => start({ root, key: 'APP-9', profile: 'web' }),
		(e) => e.code === 2 && /\.devfactory\/qa\/cases\/APP-9\//.test(e.message),
	);
});

test('dirtyFiles ignores .devfactory/ but not .factory/qa/cases/', () => {
	const root = makeRepo();
	fs.mkdirSync(path.join(root, '.devfactory/qa/cases/APP-5'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/qa/cases/APP-5/a.yaml'), 'appId: x\n');
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), '{}\n');
	assert.deepEqual(dirtyFiles(root), []);
	fs.writeFileSync(path.join(root, '.factory/qa/cases/APP-1/legacy-new.yaml'), 'appId: x\n');
	assert.deepEqual(dirtyFiles(root), ['.factory/qa/cases/APP-1/legacy-new.yaml']);
});

test('profiles come from .devfactory/qa.yaml before dev-factory.qa.yaml', () => {
	const root = makeRepo();
	const yaml = (glob) => `web:\n  uiGlobs:\n    - "${glob}"\n  nonUiGlobs:\n    - "**/*.md"\n`;
	assert.ok(uiGlobsFor(root, 'web').includes('**/*.vue'), 'the plugin defaults');
	fs.writeFileSync(path.join(root, 'dev-factory.qa.yaml'), yaml('**/*.legacy'));
	assert.deepEqual(uiGlobsFor(root, 'web'), ['**/*.legacy']);
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/qa.yaml'), yaml('**/*.fresh'));
	assert.deepEqual(uiGlobsFor(root, 'web'), ['**/*.fresh']);
	fs.rmSync(path.join(root, 'dev-factory.qa.yaml'));
	assert.deepEqual(uiGlobsFor(root, 'web'), ['**/*.fresh']);
});

test('a run made before a merge of the base still verifies with its cases untouched', () => {
	const { root } = scratchRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/APP-3-x');
	fs.writeFileSync(path.join(root, 'app.js'), 'a\n');
	g(root, 'add', 'app.js');
	g(root, 'commit', '-qm', 'work');
	const m = start({ root, key: 'APP-3', profile: 'web' });
	walkBoth(root, m);
	done({ root, run: m.run });
	g(root, 'checkout', '-q', 'develop');
	fs.writeFileSync(path.join(root, 'other.js'), 'x\n');
	g(root, 'add', 'other.js');
	g(root, 'commit', '-qm', 'base moves');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-q', 'task/APP-3-x');
	g(root, 'merge', '-q', '--no-edit', 'develop');
	const head = g(root, 'rev-parse', 'HEAD');
	const res = verify({ root, head, key: 'APP-3', base: 'origin/develop' });
	assert.equal(res.ok, true);
	assert.ok(res.carriedFrom, 'carried over the merge');
});

test('start makes .devfactory ignore itself, so cases written there stay out of git', () => {
	const { root } = scratchRepo();
	assert.equal(fs.existsSync(path.join(root, '.devfactory/.gitignore')), false);
	start({ root, key: 'APP-3', profile: 'web' });
	assert.match(fs.readFileSync(path.join(root, '.devfactory/.gitignore'), 'utf8'), /^\*$/m);
	assert.equal(g(root, 'status', '--porcelain'), '');
});

test('only regular files are cases: a link to a folder or a dangling link is skipped, not a crash', () => {
	const { root, dir } = scratchRepo();
	fs.mkdirSync(path.join(root, 'elsewhere'));
	fs.symlinkSync(path.join(root, 'elsewhere'), path.join(dir, 'folder.yaml'));
	fs.symlinkSync(path.join(root, 'missing'), path.join(dir, 'dangling.api.md'));
	fs.mkdirSync(path.join(dir, 'sub.yaml'));
	assert.deepEqual(
		listCaseFiles(root, 'APP-3').map((c) => c.slug),
		['arm', 'login'],
	);
	const m = start({ root, key: 'APP-3', profile: 'web' });
	assert.deepEqual(Object.keys(m.caseDigests).sort(), ['.devfactory/qa/cases/APP-3/arm.yaml', '.devfactory/qa/cases/APP-3/login.yaml']);
});

test('a manifest with caseDigests but no casesDir is judged against the legacy folder, whatever the new one holds now', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	walkBoth(root, m, 31);
	const file = path.join(root, '.dev-factory/qa', `run-${m.run}.json`);
	const body = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(body.casesDir, '.factory/qa/cases');
	delete body.casesDir;
	fs.writeFileSync(file, JSON.stringify(body));
	// a case of the same key appears in the new folder: the old run must not switch to it
	fs.mkdirSync(path.join(root, '.devfactory/qa/cases/APP-1'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/qa/cases/APP-1/other.yaml'), 'appId: n\n');
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
	const head = g(root, 'rev-parse', 'HEAD');
	assert.equal(verify({ root, head, run: m.run }).ok, true);
	fs.appendFileSync(path.join(root, '.factory/qa/cases/APP-1/login.yaml'), '# x\n');
	refused(() => verify({ root, head, run: m.run }), /cases_changed: .*\.factory\/qa\/cases\/APP-1\/login\.yaml/);
});

// A walk that fails one case, so the run closes as a fail.
let failSeed = 40;
function failedRun(root, key, maxFixAttempts, assertion = 'arm button missing on screen') {
	const m = start({ root, key, profile: 'web', maxFixAttempts });
	record({ root, run: m.run, caseSlug: 'login', status: 'fail', assertion });
	record({
		root,
		run: m.run,
		caseSlug: 'arm',
		status: 'pass',
		assertion: 'armed banner visible',
		screenshot: png(root, `f${failSeed}`, failSeed++),
	});
	assert.equal(done({ root, run: m.run }).verdict, 'fail');
}

test('start refuses a new run once the failed runs of the ticket pass the fix budget', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1', 1); // the first walk fails: no fix has been tried yet
	failedRun(root, 'APP-1', 1); // fix attempt 1 is walked and fails too
	assert.throws(
		() => start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 1 }),
		(e) => e instanceof QaError && e.code === 4 && /fix budget/.test(e.message) && /2 failed/.test(e.message) && /blocked\.json/.test(e.message),
	);
	// with no budget given the run starts, and a budget of 2 still has room for one more fix attempt
	assert.equal(start({ root, key: 'APP-1', profile: 'web' }).run, 3);
	assert.equal(start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 2 }).run, 4);
});

test('a budget of zero allows the first walk and no fix after it', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1', 0);
	refused(() => start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 }), /fix budget/);
});

test('failed runs of another ticket, and runs that passed, do not use up the budget', () => {
	const root = makeRepo();
	fs.mkdirSync(path.join(root, '.factory/qa/cases/APP-2'), { recursive: true });
	for (const slug of ['login', 'arm']) fs.writeFileSync(path.join(root, `.factory/qa/cases/APP-2/${slug}.yaml`), 'appId: x\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'second ticket cases');
	failedRun(root, 'APP-2', 0);
	failedRun(root, 'APP-2', 5);
	const m = start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'p1', 1) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'p2', 2) });
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
	assert.equal(start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 }).run, m.run + 1);
});

test('the CLI takes the fix budget from caps.maxQaFixAttempts', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1');
	const cli = () =>
		spawnSync('node', [QA, 'start', '--worktree', root, '--key', 'APP-1', '--profile', 'web'], {
			cwd: root,
			encoding: 'utf8',
			env: { ...process.env, DF_STATE_DIR: `${root}-state` },
		});
	assert.equal(cli().status, 0, 'the shipped budget leaves room after one failed run');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), JSON.stringify({ caps: { maxQaFixAttempts: 0 } }));
	const refusedRun = cli();
	assert.equal(refusedRun.status, 4);
	assert.match(refusedRun.stderr, /fix budget/);
});

// The budget runs across passes; each pass reports what it spent of it.
test('qaRetries counts the failed runs of this pass and of the whole worktree', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1');
	const files = fs.readdirSync(path.join(root, '.dev-factory/qa'));
	// the first failure belongs to an earlier pass
	const first = path.join(root, '.dev-factory/qa', files[0]);
	const m = JSON.parse(fs.readFileSync(first, 'utf8'));
	m.startedAt = '2026-01-01T00:00:00.000Z';
	fs.writeFileSync(first, JSON.stringify(m));
	const since = new Date(Date.now() - 1000).toISOString();
	failedRun(root, 'APP-1', undefined, 'menu missing');
	failedRun(root, 'APP-1', undefined, 'title missing');
	assert.deepEqual(qaRetries({ root, key: 'APP-1', since }), { pass: 2, total: 3 });
	assert.deepEqual(qaRetries({ root, key: 'APP-1' }), { pass: 3, total: 3 }, 'without a pass start every run is this pass');
	assert.deepEqual(qaRetries({ root, key: 'APP-2', since }), { pass: 0, total: 0 });
});

test('the CLI prints the retries since the pass start in run.json, passStartedAt before startedAt', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1');
	const later = new Date(Date.now() + 60_000).toISOString();
	const cli = () =>
		JSON.parse(
			execFileSync('node', [QA, 'retries', '--worktree', root, '--key', 'APP-1'], {
				cwd: root,
				encoding: 'utf8',
				env: { ...process.env, DF_STATE_DIR: `${root}-state` },
			}),
		);
	fs.writeFileSync(path.join(root, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', startedAt: '2026-01-01T00:00:00.000Z' }));
	assert.deepEqual(cli(), { pass: 1, total: 1 });
	fs.writeFileSync(
		path.join(root, '.dev-factory/run.json'),
		JSON.stringify({ key: 'APP-1', startedAt: '2026-01-01T00:00:00.000Z', passStartedAt: later }),
	);
	assert.deepEqual(cli(), { pass: 0, total: 1 }, 'a resumed pass counts from its own start');
});

// A ticket with a passing QA run at HEAD, and the sha a builder writes into build.done.
function passedBuild() {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'r1', 21) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'r2', 22) });
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
	return root;
}

test('a build is ready when the tree is clean, QA passed at HEAD and build.done names that commit', () => {
	const root = passedBuild();
	const h = head(root);
	const ready = (doneText) => buildReadiness({ root, key: 'APP-1', doneText });
	assert.deepEqual(ready(`${h}\n`), []);
	assert.deepEqual(ready(`QA head ${h.slice(0, 9)}, all cases pass`), []);
});

test('build.done must name a commit: an empty file, prose, or another commit is not enough', () => {
	const root = passedBuild();
	const ready = (doneText) => buildReadiness({ root, key: 'APP-1', doneText });
	assert.match(ready('')[0], /names no commit/);
	assert.match(ready('done, all green')[0], /names no commit/);
	assert.match(ready('0123456789abcdef')[0], /not the QA head .* or HEAD/);
});

test('a dirty tree, a HEAD with no QA run, and a failed run each keep a build from being ready', () => {
	const root = passedBuild();
	fs.writeFileSync(path.join(root, 'stray.txt'), 'x');
	assert.ok(buildReadiness({ root, key: 'APP-1', doneText: head(root) }).some((p) => /not clean.*stray\.txt/.test(p)));
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'a change QA never walked');
	assert.ok(buildReadiness({ root, key: 'APP-1', doneText: head(root) }).some((p) => /no QA run at/.test(p)));

	const failing = makeRepo();
	failedRun(failing, 'APP-1');
	assert.ok(buildReadiness({ root: failing, key: 'APP-1', doneText: head(failing) }).some((p) => /verdict is fail/.test(p)));
});

// ---- the fix budget counts every walk that found a failure ----

// skills/qa says: on a failed case fix the code (or the case) and start a new run. The old run can then never be closed (HEAD moved,
// or its cases changed), so it keeps no verdict; counting verdicts alone would let a builder fail, fix and restart for ever.
test('a run that recorded a failed case and was never closed counts against the fix budget', () => {
	const root = makeRepo();
	const m = start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 });
	record({ root, run: m.run, caseSlug: 'login', status: 'fail', assertion: 'arm button missing on screen' });
	fs.writeFileSync(path.join(root, 'fix.txt'), 'x');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'fix the arm button');
	refused(() => done({ root, run: m.run }), /cases not recorded|HEAD moved/); // it stays open with no verdict
	refused(() => start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 }), /fix budget spent: 1 failed/);
	assert.equal(start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 1 }).run, m.run + 1, 'a run counts once, a budget of one has room');
});

test('a corrupt run file neither breaks start nor counts against the budget', () => {
	const root = makeRepo();
	fs.mkdirSync(path.join(root, '.dev-factory/qa'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory/qa/run-7.json'), '{ not json');
	assert.equal(start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 }).run, 8);
});

test('a fix budget that is not a non-negative integer is not trusted: the shipped default is used and the person is told', async () => {
	const { fixBudget } = await import('../bin/qa.mjs');
	const SHIPPED_BUDGET = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).caps.maxQaFixAttempts;
	for (const bad of [-1, 'five', 2.5, '3', undefined, null]) {
		const notes = [];
		assert.equal(
			fixBudget(bad, (m) => notes.push(m)),
			SHIPPED_BUDGET,
			String(bad),
		);
		assert.match(
			notes.join(''),
			new RegExp(`caps\\.maxQaFixAttempts .* not a non-negative integer.*shipped default ${SHIPPED_BUDGET}`),
			String(bad),
		);
	}
	for (const good of [0, 3]) {
		const notes = [];
		assert.equal(
			fixBudget(good, (m) => notes.push(m)),
			good,
		);
		assert.deepEqual(notes, []);
	}
	// -1 used to refuse even the first walk
	const root = makeRepo();
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), JSON.stringify({ caps: { maxQaFixAttempts: -1 } }));
	const r = spawnSync(process.execPath, [QA, 'start', '--worktree', root, '--key', 'APP-1', '--profile', 'web'], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, DF_STATE_DIR: `${root}-state` },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(
		r.stderr,
		new RegExp(`shipped default ${JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).caps.maxQaFixAttempts}`),
	);
});

test('the budget refusal tells the builder what to block with and the person how to grant more', () => {
	const root = makeRepo();
	failedRun(root, 'APP-1', 0);
	refused(
		() => start({ root, key: 'APP-1', profile: 'web', maxFixAttempts: 0 }),
		/QA fix budget spent.*raising caps\.maxQaFixAttempts.*per worktree/s,
	);
});

// ---- build-ready: the scheduler's view of a hand-off is the stop gate's ----

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function handOffRepo(run = { key: 'APP-1', role: 'builder', until: 'build', kind: 'story' }) {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory/run.json'), JSON.stringify(run));
	return root;
}
const buildReadyCli = (root) => {
	const r = spawnSync(process.execPath, [QA, 'build-ready', '--worktree', root], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, ...GIT_ENV, DF_STATE_DIR: `${root}-state` },
	});
	assert.equal(r.stdout.trim().split('\n').length, 1, `one JSON line: ${r.stdout}${r.stderr}`);
	return { status: r.status, out: JSON.parse(r.stdout) };
};
const writeDone = (root, text) => fs.writeFileSync(path.join(root, '.dev-factory/build.done'), text);

test('build-ready exits 0 only for a build.done the stop gate would accept', () => {
	const root = handOffRepo();
	let r = buildReadyCli(root);
	assert.equal(r.status, 1, 'no file');
	assert.equal(r.out.ready, false);
	assert.match(r.out.problems.join(' '), /no \.dev-factory\/build\.done/);

	writeDone(root, head(root));
	r = buildReadyCli(root);
	assert.equal(r.status, 1, 'a file no QA run backs');
	assert.match(r.out.problems.join(' '), /no QA run at/);

	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'b1', 31) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'b2', 32) });
	assert.equal(done({ root, run: m.run }).verdict, 'pass');
	r = buildReadyCli(root);
	assert.equal(r.status, 0, JSON.stringify(r.out));
	assert.deepEqual(r.out, { ready: true, head: head(root) });

	writeDone(root, '0123456789abcdef');
	r = buildReadyCli(root);
	assert.equal(r.status, 1, 'a sha that is neither the QA head nor HEAD');
	assert.match(r.out.problems.join(' '), /not the QA head/);

	writeDone(root, head(root));
	fs.writeFileSync(path.join(root, 'stray.txt'), 'x');
	r = buildReadyCli(root);
	assert.equal(r.status, 1, 'a dirty tree');
	assert.match(r.out.problems.join(' '), /not clean.*stray\.txt/);
});

test('build-ready refuses a bug ticket with no recorded root cause, as the stop gate does', () => {
	const root = handOffRepo({ key: 'APP-1', role: 'builder', until: 'build', kind: 'bug' });
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'login', status: 'pass', assertion: 'login screen shows the arm button', screenshot: png(root, 'c1', 41) });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible after tap', screenshot: png(root, 'c2', 42) });
	done({ root, run: m.run });
	writeDone(root, head(root));
	const r = buildReadyCli(root);
	assert.equal(r.status, 1);
	assert.match(r.out.problems.join(' '), /root cause/);
});

test('build-ready refuses when the check itself breaks, and says so', () => {
	const root = handOffRepo();
	writeDone(root, head(root));
	fs.mkdirSync(path.join(root, '.dev-factory/qa'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory/qa/run-1.json'), '{ not json');
	const r = buildReadyCli(root);
	assert.equal(r.status, 1);
	assert.match(r.out.problems.join(' '), /could not be checked/);
});

// verify is shared with ship, where the head is the PR's; at build time there is no PR yet.
test('at build time a not-applicable record made at another commit is reported against HEAD, not a PR', () => {
	const root = makeRepo();
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/APP-1-docs');
	fs.writeFileSync(path.join(root, 'README.md'), 'one\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'docs');
	markNa({ root, key: 'APP-1', profile: 'web', reason: 'documentation only, nothing runs differently', base: 'origin/develop' });
	fs.writeFileSync(path.join(root, 'README.md'), 'two\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'more docs');
	const problems = buildReadiness({ root, key: 'APP-1', doneText: head(root), base: 'origin/develop' });
	assert.ok(
		problems.some((p) => /QA was run at [0-9a-f]{9}, not at HEAD [0-9a-f]{9}/.test(p)),
		problems.join(' | '),
	);
	assert.ok(!problems.some((p) => /PR head/.test(p)), problems.join(' | '));
});

// Which tree a factory tool reads comes from --worktree, else the cwd's run, else the one worktree an agent is bound to. A command that
// reads no tree (scrub, ticket) must not care: the scheduling session runs them with agents bound, and a failure of `scrub` means "raw
// data slipped in", so a crash there would loop the pass.
import { bindAgent } from '../scripts/run-context.mjs';

function boundFixture(count) {
	const cwdRepo = makeRepo();
	fs.mkdirSync(path.join(cwdRepo, '.dev-factory/qa'), { recursive: true });
	fs.writeFileSync(path.join(cwdRepo, '.dev-factory/qa/run-1.json'), '{"marker":"cwd"}');
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-state-'));
	const env = { ...process.env, DF_STATE_DIR: state, DF_ACTIVE: '1' };
	const trees = [];
	for (let i = 1; i <= count; i++) {
		const tree = makeRepo();
		fs.mkdirSync(path.join(tree, '.dev-factory/qa'), { recursive: true });
		fs.writeFileSync(path.join(tree, '.dev-factory/run.json'), JSON.stringify({ key: `APP-${i}`, role: 'builder' }));
		fs.writeFileSync(path.join(tree, '.dev-factory/qa/run-1.json'), `{"marker":"tree${i}"}`);
		const r = bindAgent({ agentId: `agent${i}`, agentType: 'dev-factory:factory-builder', worktree: tree, env });
		assert.equal(r.ok, true, r.reason);
		trees.push(tree);
	}
	const qa = (...args) => spawnSync(process.execPath, [QA, ...args], { cwd: cwdRepo, env, encoding: 'utf8' });
	return { cwdRepo, trees, qa };
}

test('with agents bound to two worktrees, scrub and ticket commands still run without --worktree', () => {
	const { qa } = boundFixture(2);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-two-'));
	const f = path.join(dir, 'd.md');
	fs.writeFileSync(
		f,
		'Summary\n\nBase branch: feature/X-1-base\n\nBlocked by: APP-2\n\nAcceptance criteria\n- a thing\n\nOut of scope\n- nothing\n',
	);
	const scrub = qa('scrub', '--file', f);
	assert.equal(scrub.status, 0, scrub.stderr);
	for (const sub of ['base', 'remote', 'blocked-by']) {
		const r = qa('ticket', sub, '--file', f);
		assert.equal(r.status, 0, `ticket ${sub}: ${r.stderr}`);
	}
	assert.equal(JSON.parse(qa('ticket', 'base', '--file', f).stdout).base, 'feature/X-1-base');
	// lint's verdict is its own business here; what matters is that it ran and did not stop on the worktree
	assert.doesNotMatch(qa('ticket', 'lint', '--file', f).stderr, /--worktree|bound to them/);
});

test('a command that reads a tree, run with two worktrees bound and no --worktree, stops with a message and no stack trace', () => {
	const { qa } = boundFixture(2);
	for (const args of [['show', '--run', '1'], ['build-ready'], ['review', 'status'], ['debug', 'status']]) {
		const r = qa(...args);
		assert.notEqual(r.status, 0, args.join(' '));
		assert.match(r.stderr, /^qa: .*--worktree/m, `${args.join(' ')}: ${r.stderr}`);
		assert.doesNotMatch(r.stderr, /\n\s+at /, `${args.join(' ')} printed a stack trace`);
	}
});

test('a tree-reading command with one bound worktree uses it, with none uses the git root, and --worktree always wins', () => {
	const one = boundFixture(1);
	assert.equal(JSON.parse(one.qa('show', '--run', '1').stdout).marker, 'tree1');
	const none = boundFixture(0);
	assert.equal(JSON.parse(none.qa('show', '--run', '1').stdout).marker, 'cwd');
	const two = boundFixture(2);
	assert.equal(JSON.parse(two.qa('show', '--run', '1', '--worktree', two.trees[1]).stdout).marker, 'tree2');
	// a --worktree that is not a directory is a message too, not a stack trace
	const bad = two.qa('show', '--run', '1', '--worktree', path.join(two.cwdRepo, 'missing'));
	assert.notEqual(bad.status, 0);
	assert.match(bad.stderr, /^qa: /m);
	assert.doesNotMatch(bad.stderr, /\n\s+at /);
});

function lintFixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-lint-'));
	const bare = path.join(dir, 'bare.md');
	const own = path.join(dir, 'own.md');
	const criteria = path.join(dir, 'criteria.md');
	fs.writeFileSync(bare, '## Summary\nShow something when the list is empty.\n');
	fs.writeFileSync(own, '## Summary\nx\n\n## Acceptance criteria\n- The empty state shows a testID\n');
	fs.writeFileSync(criteria, 'ASSUMED:\n- The list shows an empty state\n\nQUESTIONS:\n- none\n');
	const run = (env, ...args) =>
		spawnSync(process.execPath, [QA, 'ticket', 'lint', ...args], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
	return { dir, bare, own, criteria, run };
}

test('without --criteria-file ticket lint prints and refuses exactly as before, whatever tasks.missingCriteria says', () => {
	const { bare, own, run } = lintFixture();
	for (const env of [{}, { DF_MISSING_CRITERIA: 'assume' }]) {
		const ok = run(env, '--file', own);
		assert.equal(ok.status, 0, ok.stderr);
		assert.equal(ok.stdout, '{\n  "ok": true\n}\n');
		const no = run(env, '--file', bare);
		assert.equal(no.status, 1);
		assert.equal(no.stdout, '');
		assert.match(no.stderr, /^qa: ticket lint failed: needs acceptance criteria: add an Acceptance criteria section/);
	}
});

test('qa.mjs verify --title-file refuses a [WIP] title before reading anything else', () => {
	const root = makeRepo();
	const t = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-title-')), 'title.txt');
	fs.writeFileSync(t, '[WIP] Add export [APP-1]\n');
	const r = spawnSync(process.execPath, [QA, 'verify', '--head', 'abc', '--key', 'APP-1', '--worktree', root, '--title-file', t], {
		cwd: root,
		encoding: 'utf8',
	});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /the PR is a work-in-progress draft \(\[WIP\] title\)/);
});

test('ticket lint --criteria-file is refused while tasks.missingCriteria is block (the default) or the settings are unreadable', () => {
	const { dir, bare, criteria, run } = lintFixture();
	const r = run({}, '--file', bare, '--criteria-file', criteria);
	assert.equal(r.status, 1);
	assert.equal(r.stdout, '');
	assert.match(r.stderr, /--criteria-file is used only when tasks\.missingCriteria is propose or assume \(it is block\)/);
	const broken = path.join(dir, 'broken.json');
	fs.writeFileSync(broken, '{ not json');
	const u = run({ DF_CONFIG: broken }, '--file', bare, '--criteria-file', criteria);
	assert.equal(u.status, 1);
	assert.match(u.stderr, /cannot read the settings/);
});

test('ticket lint --criteria-file with tasks.missingCriteria assume or propose says where the criteria came from', () => {
	const { dir, bare, own, criteria, run } = lintFixture();
	for (const mode of ['assume', 'propose']) {
		const env = { DF_MISSING_CRITERIA: mode };
		const fromFile = run(env, '--file', bare, '--criteria-file', criteria);
		assert.equal(fromFile.status, 0, fromFile.stderr);
		assert.deepEqual(JSON.parse(fromFile.stdout), { ok: true, criteriaFrom: 'file' });
		const fromDescription = run(env, '--file', own, '--criteria-file', criteria);
		assert.deepEqual(JSON.parse(fromDescription.stdout), { ok: true, criteriaFrom: 'description' });
	}
	const empty = path.join(dir, 'empty.md');
	fs.writeFileSync(empty, 'ASSUMED:\n\nQUESTIONS:\n- what should it show?\n');
	const r = run({ DF_MISSING_CRITERIA: 'assume' }, '--file', bare, '--criteria-file', empty);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /needs acceptance criteria/);
	const missing = run({ DF_MISSING_CRITERIA: 'assume' }, '--file', bare, '--criteria-file', path.join(dir, 'nope.md'));
	assert.equal(missing.status, 1);
	assert.doesNotMatch(missing.stderr, /\n\s+at /);
});

test('qa.mjs ticket criteria prints the parsed criteria file and the run.json decisions the assume path records', () => {
	const { dir, criteria } = lintFixture();
	const r = spawnSync(process.execPath, [QA, 'ticket', 'criteria', '--file', criteria, '--confirm-label', 'factory-confirm'], {
		cwd: dir,
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.deepEqual(out.assumed, ['The list shows an empty state']);
	assert.deepEqual(out.questions, []);
	assert.deepEqual(out.decisions, [
		{
			option: 'Assumed criterion: The list shows an empty state',
			why: 'the task had no acceptance criteria (tasks.missingCriteria assume)',
			followup: 'a person confirms or corrects it and removes the factory-confirm label',
		},
	]);
});

test('isPrivateAddress: loopback and the private ranges only', () => {
	for (const a of ['127.0.0.1', '127.9.9.9', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '::1', '::ffff:127.0.0.1'])
		assert.ok(isPrivateAddress(a), a);
	for (const a of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '2001:db8::1', '::ffff:8.8.8.8', 'localhost', '', null])
		assert.ok(!isPrivateAddress(a), String(a));
});

test('a probe may reach a name environment.hosts lists, only while this machine resolves it to a private address', async () => {
	const hostMap = { 'api.local': '127.0.0.1', 'evil.local': '8.8.8.8' };
	assert.ok(checkRequest({ url: 'http://api.local:8080/x', hostMap }).url);
	assert.throws(() => checkRequest({ url: 'http://evil.local/x', hostMap }), /not this machine/, 'a public address in the map widens nothing');
	assert.throws(() => checkRequest({ url: 'http://other.local/x', hostMap }), /not this machine/);
	const answer = async () => new Response('ok', { status: 200 });
	const looked = [];
	const lookupImpl = (addrs) => async (name) => {
		looked.push(name);
		return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
	};
	const rec = await sendProbe({ url: 'http://api.local/x', hostMap, pinnedFetchImpl: answer, lookupImpl: lookupImpl(['127.0.0.1']) });
	assert.equal(rec.status, 200);
	assert.deepEqual(looked, ['api.local']);
	await assert.rejects(
		sendProbe({ url: 'http://api.local/x', hostMap, pinnedFetchImpl: answer, lookupImpl: lookupImpl(['127.0.0.1', '93.184.216.34']) }),
		/resolves .* outside/,
	);
	// a host env.json names is not looked up: it was allowed before the map existed
	looked.length = 0;
	await sendProbe({ url: 'http://localhost/x', hostMap, fetchImpl: answer, lookupImpl: lookupImpl(['8.8.8.8']) });
	assert.deepEqual(looked, []);
});

// ---- bench: the walk's own steps, timed against the same steps at the merge base ----
test('benchSteps times each probe and each case from the walk it already made', () => {
	const t0 = Date.parse('2026-12-01T10:00:00.000Z');
	const at = (ms) => new Date(t0 + ms).toISOString();
	const m = {
		startedAt: at(0),
		cases: [
			{ slug: 'b', status: 'pass', assertions: [{ step: 1, at: at(3000) }] },
			{
				slug: 'a',
				status: 'pass',
				assertions: [
					{ step: 1, at: at(1000) },
					{ step: 2, at: at(1500) },
				],
			},
			{ slug: 'c', status: null },
		],
		evidence: [
			{ case: 'a', step: 1, type: 'probe', ms: 120 },
			{ case: 'a', step: 1, type: 'image' },
		],
	};
	assert.deepEqual(benchSteps(m), { 'case a': 1000, 'case b': 2000, 'probe a 1': 120 });
});

function benchRun(root, ms) {
	// a finished run whose one probe took `ms`, at the current HEAD
	const m = start({ root, key: 'APP-1', profile: 'web' });
	const file = path.join(root, '.dev-factory/qa', `run-${m.run}.json`);
	const j = JSON.parse(fs.readFileSync(file, 'utf8'));
	j.evidence.push({ case: 'login', step: 1, type: 'probe', ms }, { case: 'arm', step: 1, type: 'probe', ms: 50 });
	j.verdict = 'pass';
	fs.writeFileSync(file, JSON.stringify(j));
	return m.run;
}

test('bench compares with a run at the merge base and shows a step slower by the threshold and 200 ms as a regression', () => {
	const root = makeRepo();
	const baseRun = benchRun(root, 1000);
	g(root, 'branch', '-f', 'basebr', 'HEAD');
	g(root, 'checkout', '-qb', 'feat');
	fs.writeFileSync(path.join(root, 'x.txt'), 'x');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	const run = benchRun(root, 1500);
	const r = bench({ root, run, base: 'basebr' });
	assert.equal(r.baseline.run, baseRun);
	assert.equal(r.base, g(root, 'rev-parse', 'basebr'));
	assert.deepEqual(r.regressions, [{ step: 'probe login 1', ms: 1500, baselineMs: 1000 }]);
	const saved = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory/qa', `run-${run}.json`), 'utf8'));
	assert.deepEqual(saved.bench.regressions, r.regressions, 'kept in the QA record for the report');
	// 25% slower but under 200 ms more is noise; a higher threshold lets it pass
	assert.deepEqual(bench({ root, run, base: 'basebr', threshold: 1.6 }).regressions, []);
	const quick = benchRun(root, 1190);
	assert.deepEqual(bench({ root, run: quick, base: 'basebr' }).regressions, []);
});

test('bench with no run at the merge base records the timings and no regression', () => {
	const root = makeRepo();
	g(root, 'branch', '-f', 'basebr', 'HEAD');
	g(root, 'checkout', '-qb', 'feat');
	fs.writeFileSync(path.join(root, 'x.txt'), 'x');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	const run = benchRun(root, 900);
	const r = bench({ root, run, base: 'basebr' });
	assert.equal(r.baseline, null);
	assert.deepEqual(r.regressions, []);
	assert.equal(r.steps['probe login 1'], 900);
});

test('qa.bench off (the default) adds nothing to done; on, done keeps the bench and never fails because of it', () => {
	const root = makeRepo();
	const cli = (...args) =>
		spawnSync('node', [QA, ...args, '--worktree', root], { cwd: root, encoding: 'utf8', env: { ...process.env, DF_STATE_DIR: `${root}-state` } });
	const walk = () => {
		const m = start({ root, key: 'APP-1', profile: 'web' });
		record({
			root,
			run: m.run,
			caseSlug: 'login',
			status: 'pass',
			assertion: 'login screen shows the arm button',
			screenshot: png(root, `b${m.run}a`, 60 + m.run),
		});
		record({
			root,
			run: m.run,
			caseSlug: 'arm',
			status: 'pass',
			assertion: 'armed banner visible after tap',
			screenshot: png(root, `b${m.run}b`, 80 + m.run),
		});
		return m.run;
	};
	const off = cli('done', '--run', String(walk()));
	assert.equal(off.status, 0, off.stderr);
	assert.equal(JSON.parse(off.stdout).bench, undefined);
	assert.deepEqual(JSON.parse(cli('bench', '--run', '1').stdout), { enabled: false });
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), JSON.stringify({ qa: { bench: true } }));
	const on = cli('done', '--run', String(walk()));
	assert.equal(on.status, 0, on.stderr);
	const out = JSON.parse(on.stdout);
	assert.equal(out.verdict, 'pass');
	assert.ok(out.bench && typeof out.bench.steps === 'object', 'the bench is kept with the run');
	assert.deepEqual(out.bench.regressions, []);
});

test('passStart takes the later of passStartedAt and startedAt, so a fresh claim on a reused worktree is not dated by an old resume', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ps-'));
	fs.mkdirSync(path.join(root, '.dev-factory'));
	const write = (j) => fs.writeFileSync(path.join(root, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', ...j }));
	write({ startedAt: '2026-03-01T00:00:00.000Z', passStartedAt: '2026-02-01T00:00:00.000Z' });
	assert.equal(passStart(root), '2026-03-01T00:00:00.000Z');
	write({ startedAt: '2026-01-01T00:00:00.000Z', passStartedAt: '2026-02-01T00:00:00.000Z' });
	assert.equal(passStart(root), '2026-02-01T00:00:00.000Z');
	write({ startedAt: '2026-01-01T00:00:00.000Z' });
	assert.equal(passStart(root), '2026-01-01T00:00:00.000Z');
});

test('a probe to a mapped name connects to the mapped address with the name as its Host, and only when DNS gives that address', async () => {
	const http = await import('node:http');
	const server = http.createServer((req, res) => res.end(`host=${req.headers.host}`));
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	try {
		const hostMap = { 'api.never-resolves.test': '127.0.0.1' };
		const lookupImpl = (addrs) => async () => addrs.map((address) => ({ address, family: 4 }));
		const rec = await sendProbe({ url: `http://api.never-resolves.test:${port}/x`, hostMap, lookupImpl: lookupImpl(['127.0.0.1']) });
		assert.equal(rec.status, 200);
		assert.equal(rec.bodyExcerpt, `host=api.never-resolves.test:${port}`);
		await assert.rejects(
			sendProbe({ url: `http://api.never-resolves.test:${port}/x`, hostMap, lookupImpl: lookupImpl(['10.0.0.9']) }),
			/not to the address environment\.hosts gives it/,
		);
	} finally {
		server.close();
	}
});

// ---- the peer step: stages and executed claims ----
import { PEER_RUN_TIMEOUT_MS, carriedByScope, reviewRun, reviewStage } from '../bin/qa.mjs';

const CLAIM = [{ severity: 'High', file: 'a.js', line: 1, note: 'the empty list is not handled; node --test a.test.mjs fails' }];
function peerRepo(stage = 'find') {
	const root = makeRepo();
	fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(root, 'notes.txt'), 'the token is s3cr3t-value here\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	peerStage(root, stage);
	return root;
}
function peerStage(root, stage, extra = {}) {
	fs.mkdirSync(path.join(root, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', role: 'reviewer', axis: 'peer', stage, ...extra }));
}
const peerFile = (root, name) => path.join(root, '.dev-factory', 'review', 'peer', name);
const refusedAsync = async (p, re) => assert.rejects(p, (e) => e instanceof QaError && re.test(e.message));

test('review stage find writes the find file at HEAD', () => {
	const root = peerRepo();
	const h = head(root);
	const r = reviewStage({ root, stage: 'find', head: h.slice(0, 9), findings: JSON.stringify(CLAIM) });
	assert.equal(r.stage, 'find');
	assert.equal(r.head, h);
	assert.equal(r.file, path.join('.dev-factory', 'review', 'peer', `${h}-find.json`));
	const saved = JSON.parse(fs.readFileSync(peerFile(root, `${h}-find.json`), 'utf8'));
	assert.deepEqual(saved.findings, CLAIM);
	refused(() => reviewStage({ root, stage: 'find', head: 'deadbeef', findings: '[]' }), /not the current HEAD/);
	refused(() => reviewStage({ root, stage: 'recheck', head: h, findings: '[]' }), /--stage must be find or verify/);
});

test('review stage verify before find is refused', () => {
	const root = peerRepo('verify');
	refused(() => reviewStage({ root, stage: 'verify', head: head(root), findings: '[]' }), /the find stage has not been recorded at this commit/);
});

test('a second find at the same head is refused, and verify findings say whether each claim is confirmed', () => {
	const root = peerRepo();
	const h = head(root);
	reviewStage({ root, stage: 'find', head: h, findings: JSON.stringify(CLAIM) });
	refused(() => reviewStage({ root, stage: 'find', head: h, findings: '[]' }), /already recorded at this commit/);
	refused(() => reviewStage({ root, stage: 'verify', head: h, findings: JSON.stringify(CLAIM) }), /confirmed must be true or false/);
	refused(
		() => reviewStage({ root, stage: 'verify', head: h, findings: JSON.stringify([{ ...CLAIM[0], confirmed: true, runs: ['1'] }]) }),
		/runs must be a list of run ids/,
	);
	reviewStage({ root, stage: 'verify', head: h, findings: JSON.stringify([{ ...CLAIM[0], confirmed: false, runs: [] }]) });
	refused(() => reviewStage({ root, stage: 'verify', head: h, findings: '[]' }), /already recorded at this commit/);
	const other = peerRepo();
	fs.writeFileSync(path.join(other, 'stray.txt'), 'x');
	refused(() => reviewStage({ root: other, stage: 'find', head: head(other), findings: '[]' }), /not clean/);
});

test('review run records the exit code and a redacted tail and numbers runs from 1', async () => {
	const root = peerRepo('verify');
	const h = head(root);
	const one = await reviewRun({ root, head: h, argv: ['cat', 'notes.txt'], secrets: ['s3cr3t-value'] });
	assert.equal(one.id, 1);
	assert.equal(one.exitCode, 0);
	assert.ok(one.ms >= 0);
	const tail = fs.readFileSync(path.join(root, one.file), 'utf8');
	assert.match(tail, /the token is \[redacted:secret\] here/);
	assert.doesNotMatch(tail, /s3cr3t-value/);
	const two = await reviewRun({ root, head: h, argv: ['ls', 'no-such-file'] });
	assert.equal(two.id, 2);
	assert.notEqual(two.exitCode, 0);
	const log = JSON.parse(fs.readFileSync(peerFile(root, `${h}-runs.json`), 'utf8'));
	assert.deepEqual(
		log.runs.map((r) => [r.id, r.head, r.command, r.exitCode]),
		[
			[1, h, 'cat notes.txt', 0],
			[2, h, 'ls no-such-file', two.exitCode],
		],
	);
	assert.match(log.runs[0].sha256, /^[0-9a-f]{64}$/);
	assert.ok(PEER_RUN_TIMEOUT_MS > 0 && PEER_RUN_TIMEOUT_MS <= 600000);
});

test('review run takes the program and its words without a shell, inside the worktree, under the reviewer rules', async () => {
	const root = peerRepo('verify');
	const h = head(root);
	// one word with spaces and nothing a shell would read is split into words; anything else must come as separate words
	assert.equal((await reviewRun({ root, head: h, argv: ['cat notes.txt'] })).exitCode, 0);
	await refusedAsync(reviewRun({ root, head: h, argv: ['cat notes.txt; rm a.js'] }), /separate words/);
	await refusedAsync(reviewRun({ root, head: h, argv: ['cat notes.txt > x'] }), /separate words/);
	// a word that looks like shell syntax is only text: nothing is expanded or redirected
	const literal = await reviewRun({ root, head: h, argv: ['grep', '-c', 'token|$(touch pwned)', 'notes.txt'] });
	assert.notEqual(literal.exitCode, 0);
	assert.equal(fs.existsSync(path.join(root, 'pwned')), false);
	for (const argv of [
		['rm', '-rf', '.'],
		['git', 'push'],
		['bash', '-c', 'ls'],
		['node', '-e', '1'],
		['npm', 'install'],
	])
		await refusedAsync(reviewRun({ root, head: h, argv }), /dev-factory guard/);
	await refusedAsync(reviewRun({ root, head: h, argv: [] }), /needs a command/);
	await refusedAsync(reviewRun({ root, head: 'deadbeef', argv: ['ls'] }), /not the current HEAD/);
	assert.ok(fs.existsSync(path.join(root, 'a.js')));
});

test('review run stops a command at its time limit and keeps only a bounded tail of a long output', async () => {
	const root = peerRepo('verify');
	fs.writeFileSync(path.join(root, 'big.txt'), 'line of output that repeats\n'.repeat(40000));
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'more');
	const h = head(root);
	const slow = await reviewRun({ root, head: h, argv: ['tail', '-f', 'notes.txt'], timeoutMs: 1500 });
	assert.equal(slow.timedOut, true);
	assert.notEqual(slow.exitCode, 0);
	assert.ok(slow.ms < 10000, `stopped after ${slow.ms} ms`);
	const big = await reviewRun({ root, head: h, argv: ['cat', 'big.txt'] });
	assert.equal(big.exitCode, 0);
	assert.ok(fs.statSync(path.join(root, big.file)).size <= 8 * 1024);
});

test('review run is refused in the find stage, and a non-reviewer or a reviewer of another axis cannot stage or run', () => {
	const root = peerRepo('find');
	const h = head(root);
	const cli = (...args) =>
		spawnSync('node', [QA, 'review', args[0], '--worktree', root, ...args.slice(1)], {
			encoding: 'utf8',
			env: { ...process.env, DF_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-state-')) },
		});
	const run = () => cli('run', '--head', h, '--', 'ls');
	const stage = (s) => cli('stage', '--stage', s, '--head', h, '--findings', '[]');
	assert.match(run().stderr, /review run is for the verify and recheck stages \(run\.json stage find\)/);
	assert.match(stage('verify').stderr, /only the peer reviewer of the verify stage records it \(run\.json stage find\)/);
	const ok = stage('find');
	assert.equal(ok.status, 0, ok.stderr);
	peerStage(root, 'verify');
	const ran = run();
	assert.equal(ran.status, 0, ran.stderr);
	assert.equal(JSON.parse(ran.stdout).id, 1);
	peerStage(root, 'recheck');
	assert.equal(run().status, 0);
	for (const other of [{ role: 'builder' }, { role: 'reviewer', axis: 'spec' }, { role: 'debugger' }]) {
		fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', stage: 'verify', ...other }));
		assert.notEqual(run().status, 0, JSON.stringify(other));
		assert.notEqual(stage('verify').status, 0, JSON.stringify(other));
		assert.match(run().stderr, /only the (reviewer the scheduler dispatched|peer reviewer)/);
	}
});

// ---- the peer step: only the re-check records, only a confirmed High blocks, only the scheduler skips ----
import { reviewSkip } from '../bin/qa.mjs';

const PEER_ON = { enabled: true, promptsFrom: null };
const PEER_SUMMARY = 'Re-read every confirmed claim against the code and its run log';
// spec and standards clean, then the find and verify stages, with the verdicts given; returns the head
async function peerReady(root, verdicts = [], { run = true } = {}) {
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	reviewStage({ root, stage: 'find', head: h, findings: JSON.stringify(CLAIM) });
	if (run) await reviewRun({ root, head: h, argv: ['ls', 'no-such-file'] });
	reviewStage({ root, stage: 'verify', head: h, findings: JSON.stringify(verdicts) });
	return h;
}
const peerRecord = (root, h, findings, stage = 'recheck') =>
	reviewRecord({ root, axis: 'peer', head: h, summary: PEER_SUMMARY, findings: JSON.stringify(findings), stage });

test('a peer record in the find or verify stage is refused', async () => {
	const root = peerRepo('verify');
	const h = await peerReady(root);
	for (const stage of ['find', 'verify', null]) refused(() => peerRecord(root, h, [], stage), /a peer record is made only in the recheck stage/);
	assert.equal(peerRecord(root, h, []).axis, 'peer');
});

test('a peer record without the verify file is refused, and the earlier steps must be clean first', async () => {
	const root = peerRepo('verify');
	const h = head(root);
	refused(() => peerRecord(root, h, []), /the peer find stage has not been recorded at this commit/);
	reviewStage({ root, stage: 'find', head: h, findings: '[]' });
	refused(() => peerRecord(root, h, []), /the peer verify stage has not been recorded at this commit/);
	reviewStage({ root, stage: 'verify', head: h, findings: '[]' });
	refused(() => peerRecord(root, h, []), /the spec step has not been recorded at this commit/);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: JSON.stringify([{ ...CLAIM[0], severity: 'High' }]) });
	refused(() => peerRecord(root, h, []), /the standards step has open Critical or High findings/);
});

test('an unconfirmed High does not block', async () => {
	const root = peerRepo('verify');
	const h = await peerReady(root, [{ ...CLAIM[0], confirmed: false, runs: [1] }]);
	const r = peerRecord(root, h, [{ ...CLAIM[0], confirmed: false, runs: [1] }]);
	assert.deepEqual(r.counts, { critical: 0, high: 0, medium: 0, low: 0 });
	assert.deepEqual(r.unconfirmed, { critical: 0, high: 1, medium: 0, low: 0 });
	assert.equal(reviewStatus({ root, peer: PEER_ON }).axes.peer.blocking, 0);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).clean, true);
});

test('a confirmed High citing a run made at this head blocks, and so does a confirmed Critical', async () => {
	for (const severity of ['High', 'Critical']) {
		const root = peerRepo('verify');
		const finding = { ...CLAIM[0], severity, confirmed: true, runs: [1] };
		const h = await peerReady(root, [finding]);
		const r = peerRecord(root, h, [finding]);
		assert.equal(r.findings[0].confirmed, true);
		assert.equal(r.counts[severity.toLowerCase()], 1);
		const st = reviewStatus({ root, peer: PEER_ON });
		assert.equal(st.axes.peer.blocking, 1);
		assert.equal(st.clean, false);
		refused(() => verify({ root, head: h, run: passedRun(root), requireReview: true, peer: PEER_ON }), /review step peer has 1 open/);
	}
});

test('a confirmed High citing a missing run id, a run of another commit or no run at all is stored unconfirmed and does not block', async () => {
	const root = peerRepo('verify');
	await reviewRun({ root, head: head(root), argv: ['ls'] }); // run 1, made at the commit before the next one
	fs.writeFileSync(path.join(root, 'b.js'), 'export const b = 2;\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'next');
	const cites = [[9], [1, 9], [], undefined, 'x'];
	const findings = cites.map((runs) => ({ ...CLAIM[0], confirmed: true, runs }));
	const h = await peerReady(root, [], { run: false });
	const r = peerRecord(root, h, findings);
	assert.deepEqual(
		r.findings.map((f) => f.confirmed),
		cites.map(() => false),
	);
	assert.match(r.findings[0].unconfirmedWhy, /cites no run made at this commit/);
	assert.equal(r.counts.high, 0);
	assert.equal(r.unconfirmed.high, cites.length);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).clean, true);
});

test('with review.peer.enabled off verify and review status do not ask for a peer record', () => {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	for (const peer of [undefined, null, {}, { enabled: false, promptsFrom: null }]) {
		const out = verify({ root, head: h, run, requireReview: true, peer });
		assert.deepEqual(out, verify({ root, head: h, run, requireReview: true }));
		assert.equal(out.peerSkipped, undefined);
		const st = reviewStatus({ root, peer });
		assert.deepEqual(st, reviewStatus({ root }));
		assert.equal('peer' in st.axes, false);
		assert.equal(st.clean, true);
	}
});

test('with it on verify fails without one and passes with a scheduler skip that gives a reason', () => {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	refused(() => verify({ root, head: h, run, requireReview: true, peer: PEER_ON }), /review step peer is not recorded/);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).clean, false);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).axes.peer, null);
	refused(() => reviewSkip({ root, axis: 'peer', head: h, reason: 'too short' }), /at least 20 characters/);
	refused(() => reviewSkip({ root, axis: 'spec', head: h, reason: 'the peer prompts folder is missing verify.md' }), /only the peer step/);
	refused(
		() => reviewSkip({ root, axis: 'peer', head: 'deadbeef', reason: 'the peer prompts folder is missing verify.md' }),
		/not the current HEAD/,
	);
	const skip = reviewSkip({ root, axis: 'peer', head: h, reason: 'review.peer.promptsFrom prompts: verify.md is missing' });
	assert.equal(skip.skipped, true);
	assert.equal(skip.by, 'scheduler');
	const out = verify({ root, head: h, run, requireReview: true, peer: PEER_ON });
	assert.equal(out.ok, true);
	assert.equal(out.peerSkipped, 'review.peer.promptsFrom prompts: verify.md is missing');
	assert.equal(reviewStatus({ root, peer: PEER_ON }).clean, true);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).axes.peer.skipped, true);
});

test('a skip record written by a reviewer, or a skip with a short reason, is not accepted by verify', () => {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	const file = path.join(root, '.dev-factory', 'review', `${h}-peer.json`);
	const forged = (o) =>
		fs.writeFileSync(
			file,
			JSON.stringify({
				axis: 'peer',
				head: h,
				skipped: true,
				counts: { critical: 0, high: 0, medium: 0, low: 0 },
				findings: [],
				at: new Date().toISOString(),
				...o,
			}),
		);
	forged({ by: 'reviewer', reason: 'the reviewer decided the peer step is not needed' });
	refused(
		() => verify({ root, head: h, run, requireReview: true, peer: PEER_ON }),
		/review step peer was skipped, and only the scheduler skips it/,
	);
	forged({ by: 'scheduler', reason: 'short' });
	refused(() => verify({ root, head: h, run, requireReview: true, peer: PEER_ON }), /review step peer was skipped without a reason/);
	// a skip at another head is never taken for this one
	refused(
		() => reviewSkip({ root, axis: 'peer', head: h, reason: 'the scheduler skips it again here please' }),
		/a peer record already exists at this commit/,
	);
});

test('the CLI records a peer review only in the recheck stage and passes the peer setting to review status', async () => {
	const root = peerRepo('verify');
	const h = await peerReady(root);
	// the base the diff is read against: without one every configured specialist step would be required first
	const env = { ...process.env, DF_BASE_REF: 'HEAD~1' };
	const cli = (...args) => spawnSync('node', [QA, 'review', ...args, '--worktree', root], { encoding: 'utf8', env });
	const rec = () => cli('record', '--axis', 'peer', '--head', h, '--summary', PEER_SUMMARY, '--findings', '[]');
	assert.match(rec().stderr, /a peer record is made only in the recheck stage \(run\.json stage verify\)/);
	peerStage(root, 'recheck');
	const ok = rec();
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(ok.stdout).by, 'reviewer');
	const off = JSON.parse(cli('status').stdout);
	assert.equal(off.clean, true);
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory', 'config.json'), JSON.stringify({ review: { peer: { enabled: true } } }));
	const on = spawnSync('node', [QA, 'review', 'status', '--worktree', root], { encoding: 'utf8', env, cwd: root });
	assert.equal(JSON.parse(on.stdout).axes.peer.by, 'reviewer');
});

// ---- the review ledger ----
import { ledgerFile, ledgerProblem } from '../bin/qa.mjs';

// a state folder of its own, so the ledger starts empty for the test
function freshLedger() {
	process.env.DF_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ledger-'));
	return ledgerFile();
}
function reviewedRun() {
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]' });
	return { root, run, h, file: (axis) => path.join(root, '.dev-factory', 'review', `${h}-${axis}.json`) };
}
const ledgerLines = () =>
	fs
		.readFileSync(ledgerFile(), 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));

test('verify passes for records written by review record, and each write leaves a ledger line in the state folder', () => {
	const ledger = freshLedger();
	const { root, run, h, file } = reviewedRun();
	assert.equal(ledger, path.join(process.env.DF_STATE_DIR, 'review-ledger.jsonl'));
	const lines = ledgerLines();
	assert.deepEqual(
		lines.map((l) => l.file),
		[`.dev-factory/review/${h}-spec.json`, `.dev-factory/review/${h}-standards.json`],
	);
	assert.equal(lines[0].worktree, fs.realpathSync(root));
	assert.match(lines[0].sha256, /^[0-9a-f]{64}$/);
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
	assert.equal(ledgerProblem(root, file('spec')), null);
});

test('verify fails naming the file when a record is edited after recording', () => {
	freshLedger();
	const { root, run, h, file } = reviewedRun();
	const rec = JSON.parse(fs.readFileSync(file('standards'), 'utf8'));
	fs.writeFileSync(file('standards'), JSON.stringify({ ...rec, summary: `${rec.summary}, and nothing else` }, null, 2) + '\n');
	refused(
		() => verify({ root, head: h, run, requireReview: true }),
		new RegExp(`review step standards: \\.dev-factory/review/${h}-standards\\.json changed since it was recorded`),
	);
	// recording again at the same commit is how it is put right
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
});

test('a record copied in by hand with no ledger line fails with "predates the review ledger", and a skip written by hand too', () => {
	freshLedger();
	const { root, run, h, file } = reviewedRun();
	const forged = JSON.parse(fs.readFileSync(file('spec'), 'utf8'));
	fs.writeFileSync(file('spec'), JSON.stringify({ ...forged, at: new Date().toISOString() }, null, 2));
	fs.writeFileSync(
		ledgerFile(),
		fs
			.readFileSync(ledgerFile(), 'utf8')
			.split('\n')
			.filter((l) => !l.includes('-spec.json'))
			.join('\n'),
	);
	refused(
		() => verify({ root, head: h, run, requireReview: true }),
		/review step spec: [^;]*-spec\.json is not in the review ledger[^;]*predates the review ledger or was written by hand/,
	);
	// even with an old time written into it: its commit was made after the ledger began (a start set in the past, so the test does
	// not hang on which second the commit fell in)
	fs.writeFileSync(ledgerFile(), JSON.stringify({ since: '2020-06-01T00:00:00.000Z' }) + '\n' + fs.readFileSync(ledgerFile(), 'utf8'));
	fs.writeFileSync(file('spec'), JSON.stringify({ ...forged, at: '2020-01-01T00:00:00.000Z' }, null, 2));
	refused(() => verify({ root, head: h, run, requireReview: true }), /predates the review ledger/);
});

test('migration: a record made before the ledger began, at a commit made before it, is accepted; one made after is not', async () => {
	const ledger = freshLedger();
	const root = makeRepo();
	const run = passedRun(root);
	const h = head(root);
	// as an older version wrote them: no ledger line, a time before the upgrade
	const old = new Date(Date.now() - 1000).toISOString();
	for (const axis of ['spec', 'standards']) {
		const file = path.join(root, '.dev-factory', 'review', `${h}-${axis}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const counts = { critical: 0, high: 0, medium: 0, low: 0 };
		fs.writeFileSync(file, JSON.stringify({ axis, head: h, by: 'reviewer', summary: SUMMARY, counts, findings: [], at: old }, null, 2));
	}
	// the ledger begins after the commit's second has passed (the upgrade)
	fs.writeFileSync(ledger, JSON.stringify({ since: new Date(Date.now() + 2000).toISOString() }) + '\n');
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
	// once the ledger began before the commit, the same records are refused
	fs.writeFileSync(ledger, JSON.stringify({ since: '2020-01-01T00:00:00.000Z' }) + '\n');
	refused(() => verify({ root, head: h, run, requireReview: true }), /review step spec: [^;]*predates the review ledger/);
	// a machine with no ledger yet starts it at the first check, which then fixes the moment (after the commit's second has passed)
	await new Promise((r) => setTimeout(r, 1100));
	fs.rmSync(ledger);
	assert.equal(verify({ root, head: h, run, requireReview: true }).ok, true);
	assert.ok(ledgerLines()[0].since);
});

test('two records appended from two worktrees at once leave two whole lines', async () => {
	const ledger = freshLedger();
	const roots = [peerRepo('verify'), peerRepo('verify')];
	for (const root of roots)
		fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', role: 'reviewer', axis: 'spec' }));
	const long = 'x'.repeat(3000);
	const one = (root) =>
		new Promise((resolve) => {
			const p = spawn(
				'node',
				[
					QA,
					'review',
					'record',
					'--worktree',
					root,
					'--axis',
					'spec',
					'--head',
					head(root),
					'--summary',
					`${SUMMARY} ${long}`,
					'--findings',
					'[]',
				],
				{
					env: { ...process.env },
				},
			);
			p.on('close', resolve);
		});
	const codes = await Promise.all([...roots, ...roots].map(one));
	assert.deepEqual(codes, [0, 0, 0, 0]);
	const lines = fs.readFileSync(ledger, 'utf8').trim().split('\n');
	assert.equal(lines.length, 4);
	for (const l of lines) assert.equal(JSON.parse(l).file.endsWith('-spec.json'), true);
	assert.deepEqual(new Set(lines.map((l) => JSON.parse(l).worktree)), new Set(roots.map((r) => fs.realpathSync(r))));
});

test('a carried record (made before a base merge) is checked under its own file name', () => {
	freshLedger();
	const root = branchWithWork();
	passedRun(root);
	const before = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: before, summary: SUMMARY, findings: '[]' });
	mergeBaseIn(root);
	const after = head(root);
	const out = verify({ root, head: after, key: 'APP-1', requireReview: true });
	assert.equal(out.carriedFrom, before);
	fs.appendFileSync(path.join(root, '.dev-factory', 'review', `${before}-standards.json`), ' ');
	refused(
		() => verify({ root, head: after, key: 'APP-1', requireReview: true }),
		new RegExp(`${before}-standards\\.json changed since it was recorded`),
	);
});

// ---- a QA failure that repeats ----
import { failureFingerprint } from '../bin/qa.mjs';

test('two assertions that differ only in a port, a timestamp, a hex id, case, quotes and spacing share a fingerprint', () => {
	const a = failureFingerprint('login', 'POST http://localhost:3001/api/login at 2026-12-03T10:15:02Z returned 500 for user "a1b2c3d4e5"');
	const b = failureFingerprint('login', "post  http://LOCALHOST:4123/api/login at 2027-01-09T23:59:59Z returned 500 for user 'ffe0c19ab2'");
	assert.equal(a, b);
	assert.match(a, /^[0-9a-f]{64}$/);
	assert.notEqual(failureFingerprint('login', 'the banner says welcome back'), failureFingerprint('login', 'the banner says goodbye now'));
});

test('the same assertion on another slug does not share a fingerprint', () => {
	assert.notEqual(failureFingerprint('login', 'the banner is missing'), failureFingerprint('arm', 'the banner is missing'));
});

// one run of APP-1 that fails the login case with this assertion (the arm case passes)
function failingRun(root, assertion, n) {
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({ root, run: m.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, `arm${n}`, 40 + n) });
	return () => record({ root, run: m.run, caseSlug: 'login', status: 'fail', assertion, screenshot: png(root, `login${n}`, 60 + n) });
}

test('the third identical failure is kept on record and exits 4, and start after it is refused with QA failure repeats', () => {
	const root = makeRepo();
	for (const [n, port] of [
		[1, 3001],
		[2, 3002],
	]) {
		const r = failingRun(root, `login answered 500 on port ${port}`, n)();
		assert.match(r.case.fingerprint, /^[0-9a-f]{64}$/);
	}
	const third = failingRun(root, 'login answered 500 on port 3003', 3);
	assert.throws(
		third,
		(e) =>
			e instanceof QaError &&
			e.code === 4 &&
			/^QA failure repeats: login failed the same way in 3 runs; write \.dev-factory\/blocked\.json with a reason starting "QA failure repeats"/.test(
				e.message,
			),
	);
	const kept = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'qa', 'run-3.json'), 'utf8'));
	assert.equal(kept.cases.find((c) => c.slug === 'login').status, 'fail', 'the result is stored before the refusal');
	assert.throws(
		() => start({ root, key: 'APP-1', profile: 'web' }),
		(e) => e instanceof QaError && e.code === 4 && /QA failure repeats: login failed the same way in 3 runs/.test(e.message),
	);
	// another ticket in the same worktree is not held back by it
	fs.mkdirSync(path.join(root, '.factory/qa/cases/APP-2'), { recursive: true });
	fs.writeFileSync(path.join(root, '.factory/qa/cases/APP-2/x.yaml'), 'appId: x\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'app-2 case');
	assert.equal(start({ root, key: 'APP-2', profile: 'web' }).key, 'APP-2');
});

test('two identical failures and a different third do not trip it, and a failure fixed within its run does not count', () => {
	const root = makeRepo();
	failingRun(root, 'login answered 500 on port 3001', 1)();
	failingRun(root, 'login answered 500 on port 3002', 2)();
	const r = failingRun(root, 'the login form has no password field', 3)();
	assert.equal(r.case.status, 'fail');
	// a case recorded failed and then passed in the same run (a later step) keeps no fingerprint
	const m = start({ root, key: 'APP-1', profile: 'web' });
	record({
		root,
		run: m.run,
		caseSlug: 'login',
		status: 'fail',
		assertion: 'login shows a spinner and nothing else',
		screenshot: png(root, 'l4', 90),
	});
	const fixed = record({
		root,
		run: m.run,
		caseSlug: 'login',
		status: 'pass',
		assertion: 'login screen visible now',
		screenshot: png(root, 'l5', 91),
		step: 2,
	});
	assert.equal(fixed.case.fingerprint, undefined);
	assert.equal(start({ root, key: 'APP-1', profile: 'web' }).key, 'APP-1');
});

test('failures recorded before fingerprints existed are not counted (migration)', () => {
	const root = makeRepo();
	for (let n = 1; n <= 3; n++) {
		const file = path.join(root, '.dev-factory', 'qa', `run-${n}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			file,
			JSON.stringify({
				run: n,
				key: 'APP-1',
				head: head(root),
				cases: [{ slug: 'login', status: 'fail', assertion: 'login answered 500' }],
				evidence: [],
				verdict: null,
			}),
		);
	}
	assert.equal(start({ root, key: 'APP-1', profile: 'web' }).run, 4);
});

// ---- a finding that repeats across review rounds ----
import { findingFingerprint } from '../bin/qa.mjs';

const UNFIXED = { severity: 'High', file: 'src/a.js', line: 3, note: 'the empty list returns undefined instead of []' };
// a new commit on the branch: the next fix round
function nextCommit(root, name) {
	fs.writeFileSync(path.join(root, name), `${name}\n`);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', name);
	return head(root);
}

test('a finding moved to another line with the same file, severity and note is flagged with repeatOf 1', () => {
	const root = makeRepo();
	const first = reviewRecord({ root, axis: 'spec', head: head(root), summary: SUMMARY, findings: JSON.stringify([UNFIXED]) });
	assert.equal(first.round, 1);
	assert.equal(first.findings[0].repeatOf, undefined);
	const h2 = nextCommit(root, 'fix1.txt');
	const moved = { ...UNFIXED, line: 40, note: 'The empty list returns  undefined instead of [] ' };
	const fresh = { severity: 'Low', file: 'src/b.js', line: 1, note: 'a name could be clearer here' };
	const second = reviewRecord({ root, axis: 'spec', head: h2, summary: SUMMARY, findings: JSON.stringify([moved, fresh]) });
	assert.equal(second.round, 2);
	assert.equal(second.findings[0].repeatOf, 1);
	assert.equal(second.findings[1].repeatOf, undefined);
	assert.equal(findingFingerprint('spec', UNFIXED), findingFingerprint('spec', moved));
	assert.notEqual(findingFingerprint('spec', UNFIXED), findingFingerprint('standards', UNFIXED), 'another axis is another finding');
	assert.notEqual(findingFingerprint('spec', UNFIXED), findingFingerprint('spec', { ...UNFIXED, severity: 'Medium' }));
	// a third round still points at the round it was first raised in
	const h3 = nextCommit(root, 'fix2.txt');
	assert.equal(reviewRecord({ root, axis: 'spec', head: h3, summary: SUMMARY, findings: JSON.stringify([UNFIXED]) }).findings[0].repeatOf, 1);
});

test('a reworded note is not flagged (the limit of matching by text), and nothing new blocks', () => {
	const root = makeRepo();
	reviewRecord({ root, axis: 'spec', head: head(root), summary: SUMMARY, findings: JSON.stringify([{ ...UNFIXED, severity: 'Low' }]) });
	const h2 = nextCommit(root, 'fix1.txt');
	const reworded = { ...UNFIXED, severity: 'Low', note: 'an empty list gives undefined, not an empty array' };
	const r = reviewRecord({ root, axis: 'spec', head: h2, summary: SUMMARY, findings: JSON.stringify([reworded]) });
	assert.equal(r.findings[0].repeatOf, undefined);
	const again = nextCommit(root, 'fix2.txt');
	const low = reviewRecord({ root, axis: 'spec', head: again, summary: SUMMARY, findings: JSON.stringify([reworded]) });
	assert.equal(low.findings[0].repeatOf, 2);
	assert.equal(reviewStatus({ root }).axes.spec.blocking, 0, 'a repeated Low finding stays a Low finding');
});

test('review status reports repeated per axis', () => {
	const root = makeRepo();
	reviewRecord({ root, axis: 'spec', head: head(root), summary: SUMMARY, findings: JSON.stringify([UNFIXED]) });
	assert.equal(reviewStatus({ root }).axes.spec.repeated, undefined);
	const h2 = nextCommit(root, 'fix1.txt');
	reviewRecord({ root, axis: 'spec', head: h2, summary: SUMMARY, findings: JSON.stringify([UNFIXED, { ...UNFIXED, file: 'src/c.js' }]) });
	const st = reviewStatus({ root });
	assert.equal(st.axes.spec.repeated, 1);
	assert.equal(st.axes.standards, null);
});

test('a carried record (made before a base merge) does not count as a round', () => {
	const root = branchWithWork();
	const h0 = head(root);
	reviewRecord({ root, axis: 'spec', head: h0, summary: SUMMARY, findings: JSON.stringify([UNFIXED]) });
	mergeBaseIn(root);
	const h1 = head(root);
	const r = reviewRecord({ root, axis: 'spec', head: h1, summary: SUMMARY, findings: JSON.stringify([UNFIXED]) });
	assert.equal(r.findings[0].repeatOf, undefined, 'the same change reviewed again after a merge of the base is not a new round');
});

test('qa.mjs review skip is refused while run.json names a role, in any word order, and recorded once the scheduler cleared it', () => {
	freshLedger();
	const root = makeRepo();
	const h = head(root);
	const run = path.join(root, '.dev-factory', 'run.json');
	fs.mkdirSync(path.dirname(run), { recursive: true });
	const reason = 'the prompts folder is missing verify.md';
	const forms = [
		['review', 'skip', '--worktree', root, '--axis', 'peer', '--head', h, '--reason', reason],
		['review', '--worktree', root, '--axis', 'peer', '--head', h, '--reason', reason, 'skip'],
	];
	for (const role of ['builder', 'reviewer', 'debugger'])
		for (const argv of forms) {
			fs.writeFileSync(run, JSON.stringify({ key: 'APP-1', role, axis: 'peer' }));
			const r = spawnSync('node', [QA, ...argv], { encoding: 'utf8' });
			assert.notEqual(r.status, 0, `${role}: ${argv.join(' ')}`);
			assert.match(r.stderr, /review skip is the scheduler's[^\n]*run\.json names the role/);
		}
	assert.equal(fs.existsSync(path.join(root, '.dev-factory', 'review', `${h}-peer.json`)), false);
	fs.writeFileSync(run, JSON.stringify({ key: 'APP-1' }));
	const ok = spawnSync('node', [QA, ...forms[1]], { encoding: 'utf8' });
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'review', `${h}-peer.json`), 'utf8')).by, 'scheduler');
});

test('a resumed ticket starts its QA again: only runs started after run.json qaSince count toward a repeated failure', () => {
	const root = makeRepo();
	for (const n of [1, 2]) failingRun(root, `login answered 500 on port 300${n}`, n)();
	assert.throws(failingRun(root, 'login answered 500 on port 3003', 3), /QA failure repeats/);
	assert.throws(() => start({ root, key: 'APP-1', profile: 'web' }), /QA failure repeats/);
	// a person unblocked it and the scheduler resumed the run, writing when
	const run = path.join(root, '.dev-factory', 'run.json');
	fs.writeFileSync(run, JSON.stringify({ key: 'APP-1', role: 'builder', qaSince: new Date(Date.now() + 5).toISOString() }));
	const until = Date.now() + 10;
	while (Date.now() < until);
	const again = start({ root, key: 'APP-1', profile: 'web' });
	assert.equal(again.run, 4, 'the old runs stay on record');
	// it counts from there: two more of the same pass, a third is refused again
	record({ root, run: again.run, caseSlug: 'arm', status: 'pass', assertion: 'armed banner visible', screenshot: png(root, 'arm4', 70) });
	record({
		root,
		run: again.run,
		caseSlug: 'login',
		status: 'fail',
		assertion: 'login answered 500 on port 3004',
		screenshot: png(root, 'login4', 71),
	});
	failingRun(root, 'login answered 500 on port 3005', 5)();
	assert.throws(failingRun(root, 'login answered 500 on port 3006', 6), /QA failure repeats: login failed the same way in 3 runs/);
	// a qaSince that is not a time counts every run (the safe side)
	fs.writeFileSync(run, JSON.stringify({ key: 'APP-1', qaSince: 'soon' }));
	assert.throws(() => start({ root, key: 'APP-1', profile: 'web' }), /QA failure repeats: login failed the same way in [0-9]+ runs/);
});

test('the ledger is the repository folder a scheduled pass uses, whether DF_STATE_DIR is unset, the machine folder or that folder', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ledger-home-'));
	const root = makeRepo();
	const { DF_STATE_DIR, ...rest } = process.env;
	void DF_STATE_DIR;
	const unset = ledgerFile({ ...rest, HOME: home, DF_REPO: '' }, root);
	assert.equal(path.dirname(path.dirname(unset)), path.join(home, '.dev-factory'), 'a folder of the repository under the machine folder');
	assert.match(path.basename(path.dirname(unset)), new RegExp(`^${path.basename(root).replace(/[^A-Za-z0-9]/g, '-')}-[0-9]{1,6}$`));
	assert.equal(
		ledgerFile({ ...rest, HOME: home, DF_REPO: '', DF_STATE_DIR: path.join(home, '.dev-factory') }, root),
		unset,
		'the machine folder pin is dropped, as tick.sh does',
	);
	assert.equal(ledgerFile({ ...rest, HOME: home, DF_REPO: '', DF_STATE_DIR: path.dirname(unset) }, root), unset, 'the folder tick.sh exports');
	// a linked worktree of the repository has the same ledger
	const linked = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-linked-')), 'wt');
	g(root, 'worktree', 'add', '-q', '-b', 'task/APP-2-x', linked);
	assert.equal(ledgerFile({ ...rest, HOME: home, DF_REPO: '' }, linked), unset);
	// a review recorded in one and verified in the other environment agrees
	process.env.DF_STATE_DIR = path.dirname(unset);
	const run = passedRun(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: head(root), summary: SUMMARY, findings: '[]' });
	const saved = { ...process.env };
	try {
		delete process.env.DF_STATE_DIR;
		process.env.HOME = home;
		process.env.DF_REPO = '';
		assert.equal(verify({ root, head: head(root), run, requireReview: true }).ok, true);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
		Object.assign(process.env, saved);
	}
});

test('migration is open for 14 days after the ledger began: an old record with an old (or backdated) commit is refused after that', () => {
	const ledger = freshLedger();
	const root = makeRepo();
	// a commit with a committer time long ago, as an old commit has or a backdated one claims
	fs.writeFileSync(path.join(root, 'old.txt'), 'old\n');
	g(root, 'add', '-A');
	execFileSync('git', ['commit', '-qm', 'old'], {
		cwd: root,
		env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z' },
	});
	const run = passedRun(root);
	const h = head(root);
	for (const axis of ['spec', 'standards']) {
		const file = path.join(root, '.dev-factory', 'review', `${h}-${axis}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const counts = { critical: 0, high: 0, medium: 0, low: 0 };
		fs.writeFileSync(
			file,
			JSON.stringify({ axis, head: h, by: 'reviewer', summary: SUMMARY, counts, findings: [], at: '2020-01-02T00:00:00.000Z' }, null, 2),
		);
	}
	const day = 24 * 3600 * 1000;
	const startedAgo = (days) => fs.writeFileSync(ledger, JSON.stringify({ since: new Date(Date.now() - days * day).toISOString() }) + '\n');
	startedAgo(5);
	const ok = verify({ root, head: h, run, requireReview: true, key: 'APP-1' });
	assert.equal(ok.ok, true);
	startedAgo(15);
	refused(
		() => verify({ root, head: h, run, requireReview: true, key: 'APP-1' }),
		/review step spec: [^;]*not in the review ledger[^;]*the 14 days in which records made before it are accepted have passed/,
	);
});

test('what a claim run leaves in the tree is put back, so the next run and the recheck stage find it clean', async () => {
	const root = peerRepo('verify');
	// a repository test that writes a report, changes a tracked file and deletes another, as a careless test can
	fs.writeFileSync(path.join(root, 'gone.txt'), 'kept\n');
	fs.writeFileSync(
		path.join(root, 'messy.test.mjs'),
		"import fs from 'node:fs';\nimport { test } from 'node:test';\ntest('x', () => { fs.mkdirSync('reports', { recursive: true }); fs.writeFileSync('reports/out.xml', '<x/>'); fs.appendFileSync('a.js', '// touched\\n'); fs.rmSync('gone.txt'); });\n",
	);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'messy test');
	const h = head(root);
	// node --test inside a test reports to the outer runner unless this is unset
	const saved = process.env.NODE_TEST_CONTEXT;
	delete process.env.NODE_TEST_CONTEXT;
	try {
		const r = await reviewRun({ root, head: h, argv: ['node', '--test', 'messy.test.mjs'] });
		assert.equal(r.exitCode, 0);
		assert.deepEqual([...r.restored].sort(), ['a.js', 'gone.txt', 'reports/out.xml']);
		assert.deepEqual(dirtyFiles(root), []);
		assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'export const a = 1;\n');
		assert.equal(fs.existsSync(path.join(root, 'gone.txt')), true);
		assert.deepEqual(JSON.parse(fs.readFileSync(peerFile(root, `${h}-runs.json`), 'utf8')).runs[0].restored.sort(), [
			'a.js',
			'gone.txt',
			'reports/out.xml',
		]);
		// so a second run is not refused for a dirty tree
		assert.equal((await reviewRun({ root, head: h, argv: ['cat', 'a.js'] })).exitCode, 0);
	} finally {
		if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
	}
});

test('a peer stage file or run log written past qa.mjs is not trusted by the recheck record', async () => {
	freshLedger();
	const root = peerRepo('find');
	const h = head(root);
	for (const axis of ['spec', 'standards']) reviewRecord({ root, axis, head: h, summary: SUMMARY, findings: '[]', base: 'HEAD~1' });
	reviewStage({ root, stage: 'find', head: h, findings: JSON.stringify(CLAIM) });
	peerStage(root, 'verify');
	const ran = await reviewRun({ root, head: h, argv: ['ls', 'no-such-file'] });
	reviewStage({ root, stage: 'verify', head: h, findings: JSON.stringify(CLAIM.map((f) => ({ ...f, confirmed: true, runs: [ran.id] }))) });
	peerStage(root, 'recheck');
	// the run log rewritten by hand, adding a run that never happened
	const runs = peerFile(root, `${h}-runs.json`);
	const log = JSON.parse(fs.readFileSync(runs, 'utf8'));
	fs.writeFileSync(runs, JSON.stringify({ ...log, runs: [...log.runs, { ...log.runs[0], id: 2 }] }, null, 2));
	assert.throws(
		() => reviewRecord({ root, axis: 'peer', head: h, summary: SUMMARY, findings: '[]', stage: 'recheck', base: 'HEAD~1' }),
		(e) => e instanceof QaError && new RegExp(`${h}-runs\\.json changed since it was recorded`).test(e.message),
	);
	fs.writeFileSync(runs, JSON.stringify(log, null, 2) + '\n');
	assert.equal(reviewRecord({ root, axis: 'peer', head: h, summary: SUMMARY, findings: '[]', stage: 'recheck', base: 'HEAD~1' }).axis, 'peer');
});

// ---- an empty find closes the peer axis ----
// The verify stage runs each claim's command and the recheck stage confirms them. With no claims there is nothing for either to
// do, yet both were dispatched in every round, each a fresh reviewer at about 42k tokens of context before it reads a line.

test('a find stage with no claims records the peer axis as clean and says it closed it', () => {
	const root = peerRepo();
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	const r = reviewStage({ root, stage: 'find', head: h, findings: '[]' });
	assert.equal(r.closed, true);
	const st = reviewStatus({ root, peer: PEER_ON });
	assert.equal(st.axes.peer.blocking, 0);
	assert.equal(st.clean, true, 'the review is finished without a verify or a recheck dispatch');
	const saved = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'review', `${h}-peer.json`), 'utf8'));
	assert.deepEqual(saved.findings, []);
	assert.equal(saved.closedBy, 'find-empty', 'the record says no reviewer made it');
	assert.equal(saved.by, null);
	const spec = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'review', `${h}-spec.json`), 'utf8'));
	assert.equal(saved.diffHash, spec.diffHash, 'it judges the same change as the other records of this commit');
	assert.equal(saved.round, spec.round, 'and belongs to the same round');
});

test('a find stage with claims does not close the axis: verify and recheck still run', () => {
	const root = peerRepo();
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	assert.equal(reviewStage({ root, stage: 'find', head: h, findings: JSON.stringify(CLAIM) }).closed, undefined);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).axes.peer, null);
	assert.equal(reviewStatus({ root, peer: PEER_ON }).clean, false);
});

test('a peer axis closed by an empty find does not stand once the code changes', () => {
	const root = peerRepo();
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]' });
	reviewStage({ root, stage: 'find', head: h, findings: '[]' });
	fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 2;\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'a fix round');
	assert.equal(reviewStatus({ root, peer: PEER_ON }).axes.peer, null, 'the next round finds nothing to carry');
});

test('verify accepts a peer axis closed by an empty find, so the ticket can ship', () => {
	const root = peerRepo();
	const run = passedRun(root);
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	reviewStage({ root, stage: 'find', head: h, findings: '[]' });
	assert.equal(reviewStatus({ root, head: h, peer: PEER_ON }).clean, true);
	// the gate the ship phase runs: a record no reviewer wrote is refused unless it says why none did
	assert.equal(verify({ root, head: h, run, requireReview: true, peer: PEER_ON }).ok, true);
});

test('a peer record with no reviewer and no reason is still refused: only an empty find closes the axis itself', () => {
	const root = peerRepo();
	const run = passedRun(root);
	const h = head(root);
	reviewRecord({ root, axis: 'spec', head: h, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	reviewRecord({ root, axis: 'standards', head: h, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	reviewStage({ root, stage: 'find', head: h, findings: '[]' });
	// the same record without the mark qa.mjs puts on it: a hand-written one, or one from an agent with no `by`
	const file = path.join(root, '.dev-factory', 'review', `${h}-peer.json`);
	const record = JSON.parse(fs.readFileSync(file, 'utf8'));
	delete record.closedBy;
	fs.writeFileSync(file, JSON.stringify(record));
	refused(() => verify({ root, head: h, run, requireReview: true, peer: PEER_ON }), /not recorded by a reviewer agent/);
});

// ---- a clean specialist step is carried across a fix round ----
// Every fix round re-ran spec, standards and each triggered axis from scratch. A specialist axis is scoped to its own globs, so
// when a fix touches none of them its answer cannot have changed; spec and standards have no such scope and always run again.

// commits `files` on top of the repo as a fix round would, and answers the new head
const fixRound = (root, files) => {
	for (const [f, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'a fix round');
	return head(root);
};
const statusOf = (root) => reviewStatus({ root, specialistAxes: AXES_CFG, base: 'origin-develop' });

test('a clean specialist step is carried over a fix that touched nothing in its scope', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const first = head(root);
	for (const axis of ['spec', 'standards', 'infra']) reviewRecord({ root, axis, head: first, summary: SUMMARY, findings: '[]' });
	fixRound(root, { 'src/a.js': 'export const a = 2;\n' });
	const st = statusOf(root);
	assert.equal(st.axes.infra.blocking, 0);
	assert.equal(st.axes.infra.carriedFrom, first, 'the reviewer of the round before answers for this commit too');
	assert.equal(st.axes.spec, null, 'spec has no scope, so it runs again');
	assert.equal(st.axes.standards, null, 'and so does standards');
});

test('a fix inside the axis globs makes its record stale, so the specialist runs again', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const first = head(root);
	for (const axis of ['spec', 'standards', 'infra']) reviewRecord({ root, axis, head: first, summary: SUMMARY, findings: '[]' });
	fixRound(root, { '.github/workflows/ci.yml': 'name: ci\non: [push]\n' });
	assert.equal(statusOf(root).axes.infra, null, 'the change is in its scope: its answer may have changed');
});

test('a carried specialist record still blocks when what it found was blocking', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const first = head(root);
	reviewRecord({ root, axis: 'spec', head: first, summary: SUMMARY, findings: '[]' });
	reviewRecord({ root, axis: 'standards', head: first, summary: SUMMARY, findings: '[]' });
	reviewRecord({
		root,
		axis: 'infra',
		head: first,
		summary: SUMMARY,
		findings: '[{"severity":"High","file":".github/workflows/ci.yml","line":1,"note":"a secret is printed in the workflow log"}]',
	});
	fixRound(root, { 'src/a.js': 'export const a = 2;\n' });
	const st = statusOf(root);
	assert.equal(st.axes.infra.blocking, 1, 'a finding is not settled by a fix somewhere else');
	assert.equal(st.clean, false);
});

test('a record is carried by scope only when its commit is an ancestor and the axis has a scope at all', () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const first = head(root);
	const record = { head: first };
	const next = fixRound(root, { 'src/a.js': 'export const a = 2;\n' });
	assert.equal(carriedByScope(root, record, next, 'origin-develop', ['.github/workflows/**']), true);
	// a commit this head does not descend from: there is no fix to compare, so nothing is carried
	assert.equal(carriedByScope(root, { head: 'f'.repeat(40) }, next, 'origin-develop', ['.github/workflows/**']), false);
	// an axis with no globs has no scope to reason about (spec, standards and peer come through here)
	assert.equal(carriedByScope(root, record, next, 'origin-develop', []), false);
	assert.equal(carriedByScope(root, record, next, 'origin-develop', null), false);
	// and a record of this very commit is not a carry
	assert.equal(carriedByScope(root, { head: next }, next, 'origin-develop', ['.github/workflows/**']), false);
});

// ---- the QA fix budget ----
// Every attempt re-walks the cases in a context that already holds the work, so the budget is the one cap that bounds that cost.

test('the shipped QA fix budget is three attempts', async () => {
	const { fixBudget } = await import('../bin/qa.mjs');
	const shipped = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
	assert.equal(shipped.caps.maxQaFixAttempts, 3);
	// and the value fixBudget falls back to is the shipped one, never a number of its own
	assert.equal(
		fixBudget(undefined, () => {}),
		shipped.caps.maxQaFixAttempts,
	);
});

test('a ticket already past a lowered budget is refused by start with the spent-budget reason', () => {
	const root = makeRepo();
	// four failed runs recorded while the budget was five. The assertions differ in words, not only in digits: the repeat rule
	// fingerprints an assertion with numbers and quoting taken out, so "screen 1" and "screen 2" are the same failure to it.
	const ways = ['the quote total is wrong', 'the accept button does nothing', 'the banner never appears', 'the date reads as yesterday'];
	for (const way of ways) failedRun(root, 'APP-1', 5, way);
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), JSON.stringify({ caps: { maxQaFixAttempts: 3 } }));
	const r = spawnSync('node', [QA, 'start', '--worktree', root, '--key', 'APP-1', '--profile', 'web'], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, DF_STATE_DIR: `${root}-state` },
	});
	assert.equal(r.status, 4, r.stderr);
	assert.match(r.stderr, /QA fix budget spent/);
	assert.match(r.stderr, /raising caps\.maxQaFixAttempts/, 'and how a person grants more');
});

test('a specialist step carried across a fix round still lets the peer step record: every reader uses the same scope', async () => {
	const root = withDiff(['.github/workflows/ci.yml']);
	const first = head(root);
	const axes = { specialistAxes: AXES_CFG, base: 'origin-develop' };
	for (const axis of ['spec', 'standards', 'infra'])
		reviewRecord({ root, ...axes, axis, head: first, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	const next = fixRound(root, { 'src/a.js': 'export const a = 2;\n' });
	for (const axis of ['spec', 'standards']) reviewRecord({ root, ...axes, axis, head: next, summary: SUMMARY, findings: '[]', by: 'reviewer' });
	// reviewStatus carries the infra record, so the scheduler dispatches no infra reviewer for this commit
	assert.equal(reviewStatus({ root, ...axes }).axes.infra.carriedFrom, first);
	// the peer step must see the same thing, or the axis the scheduler asks it to record can never be recorded
	peerStage(root, 'find');
	reviewStage({ root, stage: 'find', head: next, findings: JSON.stringify(CLAIM) });
	peerStage(root, 'verify');
	await reviewRun({ root, head: next, argv: ['ls', 'no-such-file'] });
	reviewStage({ root, stage: 'verify', head: next, findings: '[]' });
	peerStage(root, 'recheck');
	const r = reviewRecord({ root, ...axes, axis: 'peer', head: next, summary: PEER_SUMMARY, findings: '[]', by: 'reviewer', stage: 'recheck' });
	assert.equal(r.axis, 'peer');
	assert.equal(reviewStatus({ root, ...axes, peer: PEER_ON }).clean, true);
});
