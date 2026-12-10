import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QaError, docsCheck } from '../bin/qa.mjs';
import { ADOPT_TITLE, STANDARD, asset, audit, components, detectVariant, report, scaffold, statusLine } from '../scripts/architecture-lib.mjs';
import { main as cli } from '../scripts/architecture.mjs';
import { lintTicket, parseAreas } from '../scripts/ticket-lib.mjs';
import { CHECKER_VERSION, checkDocs } from '../skills/project-architecture/assets/docs-check.mjs';

const CHECKER = path.join(import.meta.dirname, '..', 'skills', 'project-architecture', 'assets', 'docs-check.mjs');
const lines = (n, text = 'x') => `${Array.from({ length: n }, () => text).join('\n')}\n`;

function repo(files) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-arch-')));
	const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
	g('init', '-q', '-b', 'main');
	g('config', 'user.email', 't@example.com');
	g('config', 'user.name', 't');
	for (const [f, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	g('add', '-A');
	g('commit', '-qm', 'base', '--allow-empty');
	return { root, g };
}

test('the docs check holds each layer to its limits, and a marker can lower one or exempt a file', () => {
	const files = [
		{ path: 'AGENTS.md', content: lines(151) },
		{ path: 'services/api/AGENTS.md', content: lines(10, 'y'.repeat(1300)) },
		{ path: 'docs/agents/auth.md', content: lines(20) },
		{ path: 'README.md', content: lines(900) },
	];
	const rules = checkDocs(files).map((v) => `${v.rule} ${v.path}`);
	assert.deepEqual(
		rules.sort(),
		['line-length services/api/AGENTS.md', 'lines AGENTS.md', 'unindexed docs/agents/auth.md'],
		'README.md is not a layer',
	);
	const marker = { limits: { feature: { lines: 10 } }, exempt: ['AGENTS.md'] };
	assert.deepEqual(
		checkDocs(files, marker)
			.map((v) => `${v.rule} ${v.path}`)
			.sort(),
		['line-length services/api/AGENTS.md', 'lines docs/agents/auth.md', 'unindexed docs/agents/auth.md'],
	);
	assert.equal(
		checkDocs([{ path: 'AGENTS.md', content: lines(140, 'y'.repeat(120)) }]).find((v) => v.rule === 'bytes')?.detail,
		'16940 bytes, over the root limit of 16000',
	);
});

test('task keys count only for the marker prefixes and only outside docs/plans, and a feature doc must be named', () => {
	const files = [
		{ path: 'AGENTS.md', content: '# A\nUse UTF-8 and SHA-256.\nFixed in APP-12.\nSee agents/auth.md.\n' },
		{ path: 'docs/agents/auth.md', content: '# Auth\nAPP-3 added it.\n' },
		{ path: 'docs/plans/APP-12/plan.md', content: 'APP-12 slices\n' },
	];
	assert.deepEqual(checkDocs(files), [], 'no prefixes, no key check; the doc is named without docs/');
	const keys = checkDocs(files, { taskKeyPrefixes: ['APP'] }).map((v) => `${v.path}:${v.line} ${v.rule}`);
	assert.deepEqual(keys, ['AGENTS.md:3 task-key', 'docs/agents/auth.md:2 task-key']);
	const both = checkDocs([
		{ path: 'AGENTS.md', content: '# A\n' },
		{ path: 'CLAUDE.md', content: '# A\n' },
		{ path: 'tools/CLAUDE.md', content: '# T\n' },
	]);
	assert.deepEqual(
		both.map((v) => `${v.rule} ${v.path}`),
		['claude-beside-agents CLAUDE.md'],
	);
});

test('the vendored checker runs alone in a repository: exit 1 with the violation, exit 0 once it is fixed', () => {
	const { root, g } = repo({
		'AGENTS.md': '# A\nDone in APP-4.\n',
		'agents-standard.json': JSON.stringify({ standardVersion: 1, taskKeyPrefixes: ['APP'] }),
	});
	fs.mkdirSync(path.join(root, 'scripts'));
	fs.copyFileSync(CHECKER, path.join(root, 'scripts', 'docs-check.mjs'));
	const run = () => spawnSync('node', ['scripts/docs-check.mjs'], { cwd: root, encoding: 'utf8' });
	const bad = run();
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /AGENTS\.md:2: task key APP-4/);
	fs.writeFileSync(path.join(root, 'AGENTS.md'), '# A\nDone.\n');
	g('add', '-A');
	assert.equal(run().status, 0);
	assert.match(
		asset('docs-check.mjs'),
		new RegExp(`CHECKER_VERSION = ${STANDARD.checkerVersion};`),
		'the shipped copy is the version the standard names',
	);
	assert.equal(CHECKER_VERSION, STANDARD.checkerVersion);
});

test('variant and components come from build files, and vendored folders never count', () => {
	const web = ['package.json', 'clients/web/package.json', 'services/api/package.json', 'node_modules/x/package.json', 'docs/site/package.json'];
	assert.equal(detectVariant(web), 'web');
	assert.deepEqual(components(web), ['clients/web', 'services/api']);
	const fw = [
		'firmware/cam/main/CMakeLists.txt',
		'firmware/cam/sdkconfig',
		'screen/platformio.ini',
		'agent/package.json',
		'managed_components/usb/CMakeLists.txt',
	];
	assert.equal(detectVariant(fw), 'firmware');
	assert.deepEqual(components(fw), ['agent', 'firmware/cam', 'screen']);
	assert.equal(detectVariant(['README.md']), 'other');
});

test('the audit names every gap, and a repository scaffolded from the standard has none', () => {
	const { root, g } = repo({ 'package.json': '{}', 'clients/web/package.json': '{}', 'CLAUDE.md': '# Old\n' });
	const before = JSON.parse(cli(['audit', '--root', root]));
	assert.equal(before.ok, false);
	assert.deepEqual(before.findings.map((f) => f.rule).sort(), ['no-checker', 'no-component-file', 'no-index', 'no-marker']);
	assert.match(before.findings.find((f) => f.rule === 'no-index').detail, /rename CLAUDE\.md/);
	assert.match(statusLine(before), /not adopted/);

	const plan = JSON.parse(cli(['scaffold', '--root', root, '--key-prefix', 'APP']));
	assert.deepEqual(plan, { create: ['AGENTS.md', 'clients/web/AGENTS.md', 'agents-standard.json', 'scripts/docs-check.mjs'], applied: false });
	assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false, 'listing writes nothing');
	assert.throws(() => cli(['scaffold', '--root', root, '--key-prefix', 'A-1']), /letters and digits/);
	JSON.parse(cli(['scaffold', '--root', root, '--key-prefix', 'APP', '--apply']));
	g('rm', '-q', '--cached', 'CLAUDE.md');
	fs.rmSync(path.join(root, 'CLAUDE.md'));
	g('add', '-A');
	const after = JSON.parse(cli(['audit', '--root', root]));
	assert.deepEqual(after.findings, []);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'agents-standard.json'), 'utf8')).taskKeyPrefixes, ['APP']);
	assert.equal(spawnSync('node', ['scripts/docs-check.mjs'], { cwd: root }).status, 0, 'the scaffolded repository passes its own check');
	assert.match(statusLine(after), /version 1 of 1, no findings/);
});

test('scaffold never lists or changes a file that exists', () => {
	const { root } = repo({ 'AGENTS.md': '# Mine\n', 'package.json': '{}' });
	assert.deepEqual(JSON.parse(cli(['scaffold', '--root', root, '--apply'])).create, ['agents-standard.json', 'scripts/docs-check.mjs']);
	assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), '# Mine\n');
	assert.deepEqual(
		scaffold(['AGENTS.md', 'agents-standard.json', 'scripts/docs-check.mjs']).map((f) => f.path),
		[],
	);
});

test('the audit flags an old marker, an old checker copy and a missing Learned rules section, and reads a ref', () => {
	const old = asset('docs-check.mjs').replace(/CHECKER_VERSION = \d+/, 'CHECKER_VERSION = 0');
	const { root, g } = repo({ 'AGENTS.md': '# A\n', 'agents-standard.json': '{"standardVersion":0}', 'scripts/docs-check.mjs': old });
	const rules = JSON.parse(cli(['audit', '--root', root, '--ref', 'HEAD'])).findings.map((f) => f.rule);
	assert.deepEqual(rules.sort(), ['checker-behind', 'marker-behind', 'no-learned-rules']);
	fs.writeFileSync(path.join(root, 'AGENTS.md'), '# A\n\n## Learned rules\n');
	assert.ok(
		JSON.parse(cli(['audit', '--root', root, '--ref', 'HEAD'])).findings.some((f) => f.rule === 'no-learned-rules'),
		'the ref, not the working tree',
	);
	g('commit', '-qam', 'rules');
	assert.ok(!JSON.parse(cli(['audit', '--root', root, '--ref', 'HEAD'])).findings.some((f) => f.rule === 'no-learned-rules'));
	assert.equal(audit(['agents-standard.json'], () => '{oops').findings.find((f) => f.path === 'agents-standard.json').rule, 'bad-marker');
});

test('the report is a task a person can queue: it passes the strict lint and names folders on its Areas line', () => {
	const result = audit(['package.json', 'clients/web/package.json', 'AGENTS.md'], (p) => (p === 'AGENTS.md' ? lines(160) : '{}'));
	const body = report(result);
	assert.deepEqual(lintTicket(body, { strict: true }), []);
	assert.deepEqual(parseAreas(body), ['clients/web/', 'docs/agents/', 'scripts/']);
	assert.match(body, /never queued by it/);
	assert.match(body, /AGENTS\.md`: 160 lines, over the root limit of 150/);
	assert.match(report(audit([], () => null)), /## Acceptance criteria/);
	assert.equal(ADOPT_TITLE, 'Adopt the project-architecture standard');
});

test("qa.mjs docs check runs the standard's checker when the base branch follows the standard, and fails with its output", () => {
	const { root, g } = repo({
		'AGENTS.md': '# A\n',
		'agents-standard.json': '{"standardVersion":1,"taskKeyPrefixes":["APP"]}',
		'scripts/docs-check.mjs': asset('docs-check.mjs'),
	});
	g('checkout', '-qb', 'feature/APP-2-x');
	assert.deepEqual(docsCheck({ root, base: 'main' }), { ok: true, command: 'node scripts/docs-check.mjs' });
	fs.writeFileSync(path.join(root, 'AGENTS.md'), '# A\nAdded in APP-2.\n');
	g('commit', '-qam', 'key');
	assert.throws(
		() => docsCheck({ root, base: 'main' }),
		(e) => e instanceof QaError && /docs check \(node scripts\/docs-check\.mjs\) failed/.test(e.message) && /task key APP-2/.test(e.message),
	);
	assert.deepEqual(docsCheck({ root, base: 'main', setting: 'off' }), { ok: true, command: null });
	const plain = repo({ 'AGENTS.md': '# A\n' });
	assert.deepEqual(docsCheck({ root: plain.root, base: 'main' }), { ok: true, command: null }, 'a repository without the standard has no check');
});

// The factory follows its own standard: its root AGENTS.md passes the check, and its copy of the checker is the shipped one.
test("the factory's own repository follows the standard, with the shipped checker", () => {
	const root = path.join(import.meta.dirname, '..');
	const paths = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
	const read = (p) => (fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), 'utf8') : null);
	assert.deepEqual(audit(paths, read).findings, []);
	assert.equal(read('scripts/docs-check.mjs'), asset('docs-check.mjs'));
});
