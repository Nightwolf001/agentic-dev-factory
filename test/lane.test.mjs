import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from '../scripts/config.mjs';
import { classifyLane } from '../scripts/lane.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lane.mjs');
const shipped = load();
const cfgWith = (mobile) => ({ ...shipped, mobile: { ...shipped.mobile, ...mobile } });
const hints = cfgWith({ appDir: 'apps/mobile' });
const classify = cfgWith({ appDir: 'apps/mobile', lane: 'classify' });
const maestro = { name: 'arm.yaml', text: 'appId: com.example.app\n---\n- launchApp\n- tapOn: Arm\n' };
const playwright = { name: 'arm.spec.ts', text: "await page.goto('/arm');\nawait expect(page.getByTestId('armed')).toBeVisible();\n" };

test('the shipped lane mode is hints', () => {
	assert.equal(shipped.mobile.lane, 'hints');
});

test('no appDir is always web', () => {
	for (const cfg of [shipped, cfgWith({ lane: 'classify' })]) {
		const r = classifyLane({ text: 'Fix the mobile app login', labels: ['iOS'], cases: [maestro], files: ['apps/mobile/a.tsx'], cfg });
		assert.deepEqual(r, { lane: 'web', reason: 'no mobile.appDir' });
	}
});

test('hints mode matches today\'s rule for "mobile app" in the text', () => {
	assert.equal(classifyLane({ text: 'The mobile app shows a toast', cfg: hints }).lane, 'device');
	assert.equal(classifyLane({ text: 'The web page shows a toast', cfg: hints }).lane, 'web');
	assert.equal(classifyLane({ text: 'x', labels: ['android'], cfg: hints }).lane, 'device', 'a label, in any case');
	// today's rule reads no negation: hints mode keeps that
	assert.equal(classifyLane({ text: 'not the mobile app', cfg: hints }).lane, 'device');
	// and ignores cases and files
	assert.equal(classifyLane({ text: 'web page', cases: [maestro], files: ['apps/mobile/a.tsx'], cfg: hints }).lane, 'web');
	// a word that only contains a hint is not one
	assert.equal(classifyLane({ text: 'biOS firmware', cfg: hints }).lane, 'web');
});

test('classify: a Maestro case decides device even when the text says web', () => {
	const r = classifyLane({ text: 'Only the web page changes', cases: [maestro], cfg: classify });
	assert.equal(r.lane, 'device');
	assert.match(r.reason, /QA case arm\.yaml/);
	const w = classifyLane({ text: 'The mobile app shows it', cases: [playwright], cfg: classify });
	assert.equal(w.lane, 'web');
	assert.match(w.reason, /QA case arm\.spec\.ts/);
	// an api case says nothing about the lane
	assert.equal(classifyLane({ text: 'mobile app', cases: [{ name: 'list.api.md', text: 'GET /api/list' }], cfg: classify }).lane, 'device');
});

test('touched files all under appDir decide device, none decide web, a mix decides nothing', () => {
	const d = classifyLane({ text: 'web', files: ['apps/mobile/src/a.tsx', 'apps/mobile/b.ts'], cfg: classify });
	assert.equal(d.lane, 'device');
	assert.match(d.reason, /touched files are all under apps\/mobile/);
	const w = classifyLane({ text: 'mobile app', files: ['web/src/a.tsx'], cfg: classify });
	assert.equal(w.lane, 'web');
	assert.match(w.reason, /no touched file is under apps\/mobile/);
	assert.equal(classifyLane({ text: 'the mobile app', files: ['apps/mobile/a.ts', 'web/b.ts'], cfg: classify }).lane, 'device');
	assert.equal(classifyLane({ text: 'nothing', files: ['apps/mobile/a.ts', 'web/b.ts'], cfg: classify }).lane, 'web');
	// a folder that only starts like appDir is not under it
	assert.equal(classifyLane({ text: 'x', files: ['apps/mobile-web/a.ts'], cfg: classify }).lane, 'web');
});

test('"not the mobile app" does not count as a device hint, and "web only" points away from the device', () => {
	for (const text of [
		'This is not the mobile app',
		'no change to the iOS app',
		'Fix the banner without touching the Android build',
		'everything except the mobile app',
	])
		assert.equal(classifyLane({ text, cfg: classify }).lane, 'web', text);
	assert.equal(classifyLane({ text: 'The mobile app banner, web only', cfg: classify }).lane, 'web');
	assert.equal(classifyLane({ text: 'The website stays; the mobile app banner changes', cfg: classify }).lane, 'device');
	assert.equal(classifyLane({ text: 'x', labels: ['iOS'], cfg: classify }).lane, 'device', 'a label hint counts');
});

test('the reason names the signal and its evidence', () => {
	assert.match(classifyLane({ text: 'The iOS app crashes', cfg: classify }).reason, /text names "iOS"/);
	assert.match(classifyLane({ text: 'x', labels: ['mobile app'], cfg: hints }).reason, /hint "mobile app" in the labels/);
	assert.match(classifyLane({ text: 'Android crash', cfg: hints }).reason, /hint "Android" in the text/);
	assert.equal(classifyLane({ text: 'plain', cfg: classify }).reason, 'no device signal');
	assert.equal(classifyLane({ text: 'plain', cfg: hints }).reason, 'no mobile.hints entry in the labels or text');
});

test('--record writes lane and laneReason into run.json', () => {
	const w = fs.mkdtempSync(path.join(os.tmpdir(), 'df-lane-'));
	fs.mkdirSync(path.join(w, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', role: 'builder' }));
	fs.mkdirSync(path.join(w, '.devfactory', 'qa', 'cases', 'APP-1'), { recursive: true });
	fs.writeFileSync(path.join(w, '.devfactory', 'qa', 'cases', 'APP-1', maestro.name), maestro.text);
	const text = path.join(w, 'task.md');
	fs.writeFileSync(text, 'Only the web page changes\n');
	const labels = path.join(w, 'labels.txt');
	fs.writeFileSync(labels, 'dev-factory\n');
	const conf = path.join(w, 'config.json');
	fs.writeFileSync(conf, JSON.stringify({ mobile: { appDir: 'apps/mobile', lane: 'classify' } }));
	const env = { ...process.env, DF_CONFIG: conf };
	const run = (...args) =>
		spawnSync(process.execPath, [SCRIPT, 'resolve', '--worktree', w, '--text-file', text, '--labels-file', labels, ...args], {
			env,
			encoding: 'utf8',
		});
	const plain = run();
	assert.equal(plain.status, 0, plain.stderr);
	assert.equal(JSON.parse(plain.stdout).lane, 'device');
	assert.equal(JSON.parse(fs.readFileSync(path.join(w, '.dev-factory', 'run.json'), 'utf8')).lane, undefined, 'no --record, no write');
	const rec = run('--record');
	assert.equal(rec.status, 0, rec.stderr);
	const after = JSON.parse(fs.readFileSync(path.join(w, '.dev-factory', 'run.json'), 'utf8'));
	assert.equal(after.lane, 'device');
	assert.match(after.laneReason, /QA case arm\.yaml/);
	assert.equal(after.key, 'APP-1');
	assert.equal(after.role, 'builder');
	assert.equal(spawnSync(process.execPath, [SCRIPT, 'resolve'], { env, encoding: 'utf8' }).status, 3);
});

test('the CLI reads the touched files from the branch on a resume, else the paths the text names', () => {
	const w = fs.mkdtempSync(path.join(os.tmpdir(), 'df-lane-git-'));
	const git = (...a) => execFileSync('git', ['-C', w, ...a], { encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 't@example.com');
	git('config', 'user.name', 't');
	fs.writeFileSync(path.join(w, 'README.md'), 'x');
	git('add', '.');
	git('commit', '-qm', 'base');
	git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	fs.mkdirSync(path.join(w, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-2', base: 'main' }));
	const text = path.join(w, '.dev-factory', 'task.md');
	fs.writeFileSync(text, 'Change `apps/mobile/src/Banner.tsx` only\n');
	const conf = path.join(w, '.dev-factory', 'config.json');
	fs.writeFileSync(conf, JSON.stringify({ mobile: { appDir: 'apps/mobile', lane: 'classify' } }));
	const env = { ...process.env, DF_CONFIG: conf };
	const resolve = () =>
		JSON.parse(spawnSync(process.execPath, [SCRIPT, 'resolve', '--worktree', w, '--text-file', text], { env, encoding: 'utf8' }).stdout);
	assert.equal(resolve().lane, 'device', 'no commits yet: the text names a file under appDir');
	fs.mkdirSync(path.join(w, 'web'), { recursive: true });
	fs.writeFileSync(path.join(w, 'web', 'a.ts'), 'x');
	git('add', 'web');
	git('commit', '-qm', 'web change');
	const r = resolve();
	assert.equal(r.lane, 'web', 'a resume: the branch touched only web files');
	assert.match(r.reason, /no touched file is under apps\/mobile \(web\/a\.ts\)/);
});

test('hints match with hyphens around them in the default mode: iOS-only, Android-specific, mobile-app', () => {
	for (const text of ['iOS-only crash on launch', 'Android-specific bug in the list', 'The mobile-app login fails'])
		assert.equal(classifyLane({ text, cfg: hints }).lane, 'device', text);
	assert.equal(classifyLane({ text: 'iOS-only crash', cfg: classify }).lane, 'device');
	assert.equal(classifyLane({ text: 'biOS firmware', cfg: hints }).lane, 'web');
});

test('a path the text names decides only device; otherwise the hints decide', () => {
	assert.equal(classifyLane({ text: 'The iOS app login, see docs/login.md', textFiles: ['docs/login.md'], cfg: classify }).lane, 'device');
	assert.equal(classifyLane({ text: 'plain change, see docs/login.md', textFiles: ['docs/login.md'], cfg: classify }).lane, 'web');
	const d = classifyLane({ text: 'Change it', textFiles: ['apps/mobile/src/a.tsx'], cfg: classify });
	assert.equal(d.lane, 'device');
	assert.match(d.reason, /the paths the text names are all under apps\/mobile/);
	// the branch's own files still decide web
	assert.equal(classifyLane({ text: 'The iOS app', files: ['web/a.ts'], cfg: classify }).lane, 'web');
});
