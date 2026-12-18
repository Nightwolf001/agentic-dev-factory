import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QaError, caseScope, done, isLinuxTarget, record, start, verify } from '../bin/qa.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof QaError && re.test(e.message), `expected ${re}`);

const fwCase = (target, project = null) => `${project ? `---\nproject: ${project}\n---\n` : ''}# The screen link answers a ping

Run \`pytest firmware/main/test_apps --target ${target}\`.

## Expect

-   \`screen_link: ready\`
`;
const GOOD = 'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\nI (320) screen_link: ready\n';
const HIL = { environment: { type: 'hil', hil: { chip: 'esp32s3' } } };
const MIXED = {
	environment: {
		type: 'none',
		firmware: [
			{ dir: 'firmware/main', type: 'hil', hil: { chip: 'esp32s3' } },
			{ dir: 'firmware/aux', type: 'idf' },
		],
	},
};

// A repository on a ticket branch that changes firmware, with its config and the cases of FW-1 in the ignored project folder.
function repo(config, cases) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-hil-'));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	fs.writeFileSync(path.join(root, 'README.md'), '# device\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-1-x');
	fs.mkdirSync(path.join(root, 'firmware/main'), { recursive: true });
	fs.writeFileSync(path.join(root, 'firmware/main/app.c'), 'int main(void) { return 0; }\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	fs.mkdirSync(path.join(root, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(root, '.devfactory/.gitignore'), '*\n');
	fs.writeFileSync(path.join(root, '.devfactory/config.json'), JSON.stringify(config));
	writeCases(root, cases);
	return root;
}
const caseDir = (root) => path.join(root, '.devfactory/qa/cases/FW-1');
function writeCases(root, cases) {
	fs.mkdirSync(caseDir(root), { recursive: true });
	for (const [name, text] of Object.entries(cases)) fs.writeFileSync(path.join(caseDir(root), name), text);
}
const serial = (root, name) => {
	const f = path.join(`${root}-out`, name);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, GOOD);
	return f;
};
const pass = (root, run, slug) =>
	record({
		root,
		run,
		caseSlug: slug,
		status: 'pass',
		assertion: 'the screen link answered the ping',
		base: 'origin/develop',
		serial: serial(root, `${slug}-${run}.log`),
		exitCode: '0',
	});
const slugs = (m) => m.cases.map((c) => c.slug);
const head = (root) => g(root, 'rev-parse', 'HEAD');

test('isLinuxTarget reads --target linux and a target: linux line, and nothing else', () => {
	assert.equal(isLinuxTarget('pytest x --target linux -s'), true);
	assert.equal(isLinuxTarget('-   target: `linux`'), true);
	assert.equal(isLinuxTarget('pytest x --target esp32s3'), false);
	assert.equal(isLinuxTarget('the linux target has no heap'), false);
});

test('caseScope: no split outside a hil repository, or for a builder run on a task whose lanes do not include hil', () => {
	const root = repo({}, { 'host.fw.md': fwCase('linux'), 'board.fw.md': fwCase('esp32s3') });
	assert.equal(caseScope({ root, key: 'FW-1' }), null);
	assert.equal(caseScope({ root, key: 'FW-1', cfg: null, lane: 'hil' }), null);
	assert.equal(caseScope({ root, key: 'FW-1', cfg: HIL, lanes: ['sim'] }), null);
	assert.deepEqual(caseScope({ root, key: 'FW-1', cfg: HIL, lanes: ['hil'] }), ['host.fw']);
	assert.deepEqual(caseScope({ root, key: 'FW-1', cfg: HIL, lane: 'hil', lanes: ['sim'] }), ['board.fw']);
	// a repository with no hil project keeps every case in one run, with no scope on the manifest
	const m = start({ root, key: 'FW-1', profile: 'firmware' });
	assert.deepEqual(slugs(m), ['board.fw', 'host.fw']);
	assert.equal(m.scope, undefined);
});

test('caseScope in a mixed repository: the board walk is the hil project on a board, the rest is the builder', () => {
	const root = repo(MIXED, {
		'board.fw.md': fwCase('esp32s3', 'firmware/main'),
		'host.fw.md': fwCase('linux', 'firmware/main'),
		'aux.fw.md': fwCase('esp32c6', 'firmware/aux'),
		'screen.yaml': 'appId: x\n',
	});
	assert.deepEqual(caseScope({ root, key: 'FW-1', lane: 'hil' }), ['board.fw']);
	assert.deepEqual(caseScope({ root, key: 'FW-1' }), ['aux.fw', 'host.fw', 'screen']);
});

test('a hil task: the builder and the flasher each close on their own cases, and verify needs both', () => {
	const root = repo(HIL, { 'host.fw.md': fwCase('linux'), 'board.fw.md': fwCase('esp32s3') });
	// the builder's run holds the host case only, and closes with the board case still in the folder
	const b = start({ root, key: 'FW-1', profile: 'firmware' });
	assert.deepEqual(slugs(b), ['host.fw']);
	assert.deepEqual(b.scope, ['host.fw']);
	assert.deepEqual(Object.keys(b.caseDigests), ['.devfactory/qa/cases/FW-1/host.fw.md']);
	pass(root, b.run, 'host.fw');
	assert.equal(done({ root, run: b.run }).verdict, 'pass');
	refused(() => verify({ root, head: head(root), key: 'FW-1', base: 'origin/develop' }), /no hil walk .*board\.fw/);
	// the flasher's run holds the board case only, and closes with the host case still in the folder
	const h = start({ root, key: 'FW-1', profile: 'firmware', lane: 'hil' });
	assert.deepEqual(slugs(h), ['board.fw']);
	refused(() => done({ root, run: h.run }), /cases not recorded: board\.fw/);
	pass(root, h.run, 'board.fw');
	assert.equal(done({ root, run: h.run }).verdict, 'pass');
	const v = verify({ root, head: head(root), key: 'FW-1', base: 'origin/develop' });
	assert.equal(v.ok, true);
	// a case added after both walks is in neither: verify names it
	writeCases(root, { 'later.fw.md': fwCase('linux') });
	refused(() => verify({ root, head: head(root), key: 'FW-1', base: 'origin/develop' }), /later\.fw/);
});

test('a hil task: changing a case of one walk does not make the other run stale', () => {
	const root = repo(HIL, { 'host.fw.md': fwCase('linux'), 'board.fw.md': fwCase('esp32s3') });
	const b = start({ root, key: 'FW-1', profile: 'firmware' });
	pass(root, b.run, 'host.fw');
	// the board case changes while the builder walks: the builder's run is not about it
	writeCases(root, { 'board.fw.md': `${fwCase('esp32s3')}\n## Fail\n\n-   \`decode mismatch\`\n` });
	assert.equal(done({ root, run: b.run }).verdict, 'pass');
	const h = start({ root, key: 'FW-1', profile: 'firmware', lane: 'hil' });
	pass(root, h.run, 'board.fw');
	assert.equal(done({ root, run: h.run }).verdict, 'pass');
	assert.equal(verify({ root, head: head(root), key: 'FW-1', base: 'origin/develop' }).ok, true);
	// a change to a case of the board walk after it closed makes that walk stale, and verify says so
	writeCases(root, { 'board.fw.md': fwCase('esp32s3') });
	refused(() => verify({ root, head: head(root), key: 'FW-1', base: 'origin/develop' }), /hil walk: cases_changed/);
});
