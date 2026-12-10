import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from '../scripts/config.mjs';
import { LANE_ORDER, classifyLane, firmwareNamesIn } from '../scripts/lane.mjs';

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
		assert.deepEqual(r, { lane: 'web', reason: 'no mobile.appDir', lanes: ['web'] });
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

// ---- the sim lane: firmware ----
const fwCase = { name: 'boot.fw.md', text: 'pytest test_apps/boot\nurl: not a browser\n## Expect\n- ready\n' };

test('a firmware-only diff is sim, whatever the mode and with or without appDir', () => {
	for (const cfg of [shipped, hints, classify]) {
		const r = classifyLane({ text: 'Fix the boot loop', files: ['firmware/main/app.c', 'firmware/main/CMakeLists.txt'], cfg });
		assert.deepEqual(r.lanes, ['sim']);
		assert.equal(r.lane, 'sim');
		assert.match(r.reason, /touched files include firmware \(firmware\/main\/app\.c, firmware\/main\/CMakeLists\.txt\)/);
	}
});

test('sdkconfig-only and platformio.ini-only diffs are sim, at the root or in a folder', () => {
	for (const files of [['sdkconfig'], ['sdkconfig.defaults'], ['boards/s3/sdkconfig.defaults.esp32s3'], ['platformio.ini'], ['fw/platformio.ini']])
		assert.deepEqual(classifyLane({ text: 'x', files, cfg: classify }).lanes, ['sim'], files.join());
	assert.deepEqual(classifyLane({ text: 'x', files: ['partitions.csv'], cfg: shipped }).lanes, ['sim']);
});

test('web-only and mobile-only diffs keep their lane and name it alone in lanes', () => {
	assert.deepEqual(classifyLane({ text: 'x', files: ['web/src/a.tsx'], cfg: classify }), {
		lane: 'web',
		reason: 'no touched file is under apps/mobile (web/src/a.tsx)',
		lanes: ['web'],
	});
	const d = classifyLane({ text: 'x', files: ['apps/mobile/src/a.tsx'], cfg: classify });
	assert.equal(d.lane, 'device');
	assert.deepEqual(d.lanes, ['device']);
	assert.deepEqual(classifyLane({ text: 'x', files: ['web/src/a.tsx'], cfg: shipped }).lanes, ['web']);
});

test('firmware plus a web page is sim first, then web', () => {
	for (const cfg of [shipped, classify]) {
		const r = classifyLane({
			text: 'Show the firmware version on the status page',
			files: ['firmware/main/version.c', 'web/src/Status.tsx'],
			cfg,
		});
		assert.equal(r.lane, 'sim');
		assert.deepEqual(r.lanes, ['sim', 'web']);
		assert.match(r.reason, /firmware \(firmware\/main\/version\.c\); also web: /);
	}
});

test('firmware plus the mobile app is sim then device; in hints mode the device walk still needs its hint', () => {
	const r = classifyLane({ text: 'Pair over BLE', files: ['firmware/main/ble.c', 'apps/mobile/src/Pair.tsx'], cfg: classify });
	assert.equal(r.lane, 'sim');
	assert.deepEqual(r.lanes, ['sim', 'device']);
	assert.match(r.reason, /also device: the touched files are all under apps\/mobile/);
	assert.deepEqual(classifyLane({ text: 'Pair the mobile app over BLE', files: ['firmware/main/ble.c', 'apps/mobile/a.tsx'], cfg: hints }).lanes, [
		'sim',
		'device',
	]);
	assert.deepEqual(classifyLane({ text: 'Pair over BLE', files: ['firmware/main/ble.c', 'apps/mobile/a.tsx'], cfg: hints }).lanes, ['sim', 'web']);
	// the order is fixed whatever order the walks were found in
	assert.deepEqual(LANE_ORDER, ['hil', 'sim', 'device', 'web']);
});

test('a firmware README counts as firmware, as qa.mjs counts it; documentation and tests elsewhere add no second walk', () => {
	const doc = classifyLane({ text: 'Document the pins', files: ['firmware/README.md'], cfg: classify });
	assert.deepEqual(doc.lanes, ['sim']);
	assert.match(doc.reason, /firmware\/README\.md/);
	assert.deepEqual(
		classifyLane({ text: 'x', files: ['firmware/main/app.c', 'README.md', 'docs/pins.md', 'web/src/a.test.ts'], cfg: classify }).lanes,
		['sim'],
	);
	// a file outside firmware that runs is a second walk
	assert.deepEqual(classifyLane({ text: 'x', files: ['firmware/main/app.c', 'tools/flash.py'], cfg: shipped }).lanes, ['sim', 'web']);
});

test('a .fw.md case is sim; with a browser case beside it the task needs both, and a fw case is never read as a browser case', () => {
	const r = classifyLane({ text: 'x', cases: [fwCase], cfg: classify });
	assert.deepEqual(r.lanes, ['sim']);
	assert.match(r.reason, /QA case boot\.fw\.md is a firmware case/);
	assert.deepEqual(classifyLane({ text: 'x', cases: [fwCase, playwright], cfg: classify }).lanes, ['sim', 'web']);
	assert.deepEqual(classifyLane({ text: 'x', cases: [fwCase, maestro], cfg: classify }).lanes, ['sim', 'device']);
});

test('on a fresh run the firmware paths the text names decide sim; the other paths it names can add a walk', () => {
	assert.deepEqual(classifyLane({ text: 'x', textFiles: ['firmware/main/app.c'], cfg: classify }).lanes, ['sim']);
	assert.deepEqual(classifyLane({ text: 'x', textFiles: ['firmware/main/app.c', 'apps/mobile/a.tsx'], cfg: classify }).lanes, ['sim', 'device']);
	assert.deepEqual(classifyLane({ text: 'x', textFiles: ['firmware/main/app.c', 'docs/pins.md'], cfg: classify }).lanes, ['sim']);
	// the branch's own files win over the text on a resume
	assert.deepEqual(classifyLane({ text: 'x', files: ['web/a.tsx'], textFiles: ['firmware/main/app.c'], cfg: classify }).lanes, ['web']);
});

test('an idf or pio environment is always sim and nothing else', () => {
	for (const type of ['idf', 'pio']) {
		const cfg = { ...classify, environment: { ...classify.environment, type } };
		const r = classifyLane({ text: 'The mobile app', files: ['web/src/a.tsx', 'apps/mobile/a.tsx'], cases: [playwright], cfg });
		assert.deepEqual(r, {
			lane: 'sim',
			reason: `environment.type ${type} is a firmware toolchain, the only environment this repository starts`,
			lanes: ['sim'],
		});
	}
});

test('a hil environment is always the hil lane and nothing else; a firmware change elsewhere is sim, never hil', () => {
	const cfg = { ...classify, environment: { ...classify.environment, type: 'hil', hil: { chip: 'esp32s3' } } };
	for (const input of [
		{ text: 'Fix the boot loop', files: ['firmware/main/app.c'] },
		{ text: 'The mobile app', files: ['web/src/a.tsx', 'apps/mobile/a.tsx'], cases: [playwright] },
		{ text: 'x', cases: [fwCase] },
	])
		assert.deepEqual(classifyLane({ ...input, cfg }), {
			lane: 'hil',
			reason: 'environment.type hil runs the firmware on a dev board of the bench, the only environment this repository starts',
			lanes: ['hil'],
		});
	for (const type of ['idf', 'qemu', 'wokwi', 'compose', 'none']) {
		const other = { ...classify, environment: { ...classify.environment, type } };
		assert.notDeepEqual(classifyLane({ text: 'x', files: ['firmware/main/app.c'], cfg: other }).lanes, ['hil'], type);
		assert.equal(classifyLane({ text: 'x', files: ['firmware/main/app.c'], cfg: other }).lane, 'sim', type);
	}
});

test('the firmware globs come from the caller, so a repository profile can replace them', () => {
	assert.deepEqual(classifyLane({ text: 'x', files: ['fw/src/a.c'], cfg: shipped, firmwareGlobs: ['fw/**'] }).lanes, ['sim']);
	assert.deepEqual(classifyLane({ text: 'x', files: ['firmware/main/a.c'], cfg: shipped, firmwareGlobs: ['fw/**'] }).lanes, ['web']);
});

test('firmwareNamesIn finds firmware paths and bare names in a text', () => {
	assert.deepEqual(firmwareNamesIn('Set it in `sdkconfig.defaults`, then rebuild firmware/main/app.c and platformio.ini.'), [
		'firmware/main/app.c',
		'sdkconfig.defaults',
		'platformio.ini',
	]);
	assert.deepEqual(firmwareNamesIn('The web page only'), []);
});

test("the CLI records lanes, reads the repository's firmwareGlobs and drops firmware names the repository does not have", () => {
	const w = fs.mkdtempSync(path.join(os.tmpdir(), 'df-lane-fw-'));
	fs.mkdirSync(path.join(w, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-1', role: 'builder' }));
	const text = path.join(w, '.dev-factory', 'task.md');
	const conf = path.join(w, '.dev-factory', 'config.json');
	fs.writeFileSync(conf, JSON.stringify({}));
	const env = { ...process.env, DF_CONFIG: conf };
	const resolve = (body, ...args) => {
		fs.writeFileSync(text, body);
		const r = spawnSync(process.execPath, [SCRIPT, 'resolve', '--worktree', w, '--text-file', text, ...args], { env, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	assert.deepEqual(resolve('Raise the stack size in sdkconfig.defaults').lanes, ['web'], 'no such file here: a mention in passing');
	fs.writeFileSync(path.join(w, 'sdkconfig.defaults'), 'CONFIG_X=y\n');
	const r = resolve('Raise the stack size in sdkconfig.defaults', '--record');
	assert.deepEqual(r.lanes, ['sim']);
	const after = JSON.parse(fs.readFileSync(path.join(w, '.dev-factory', 'run.json'), 'utf8'));
	assert.equal(after.lane, 'sim');
	assert.deepEqual(after.lanes, ['sim']);
	assert.match(after.laneReason, /sdkconfig\.defaults/);
	// a repository profile whose firmwareGlobs name its own folder
	fs.mkdirSync(path.join(w, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(w, '.devfactory', 'qa.yaml'), 'firmware:\n  runner: pytest-embedded\n  firmwareGlobs:\n    - "device/**"\n');
	fs.mkdirSync(path.join(w, 'device'));
	assert.deepEqual(resolve('Fix `device/main/app.c`').lanes, ['sim']);
	assert.deepEqual(resolve('Raise the stack size in sdkconfig.defaults').lanes, ['web'], 'the repository list replaces the default one');
});

// A mixed repository (environment.firmware): a server on the host, firmware projects each with its own toolchain
const mixed = {
	...shipped,
	environment: {
		...shipped.environment,
		type: 'none',
		idf: { version: 'v5.4.1', image: null },
		firmware: [
			{ dir: 'firmware/main-dfr1154', type: 'idf', paths: ['shared/screen_link/**'] },
			{ dir: 'firmware/screen-cyd', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
			{ dir: 'devices/bench', type: 'hil', hil: { chip: 'esp32s3' } },
		],
	},
};

test('environment.firmware: a server-only task keeps its normal lane and touches no firmware project', () => {
	const r = classifyLane({ files: ['server/src/app.service.ts', 'server/test/app.e2e-spec.ts'], cfg: mixed });
	assert.deepEqual(r.lanes, ['web']);
	assert.deepEqual(r.firmwareProjects, []);
	assert.deepEqual(r.firmwareOutside, []);
});

test('environment.firmware: a firmware-only task is sim and names its one project', () => {
	const r = classifyLane({ files: ['firmware/main-dfr1154/main/app.c'], cfg: mixed });
	assert.deepEqual(r.lanes, ['sim']);
	assert.deepEqual(r.firmwareProjects, ['firmware/main-dfr1154']);
	assert.match(r.reason, /in firmware\/main-dfr1154/);
	// a project's own paths (a header shared with the server) are that project's
	assert.deepEqual(classifyLane({ files: ['shared/screen_link/frame.h'], cfg: mixed }).firmwareProjects, ['firmware/main-dfr1154']);
});

test('environment.firmware: a mixed task gets both walks; two projects with different toolchains are both named', () => {
	const r = classifyLane({
		files: ['firmware/screen-cyd/src/main.cpp', 'firmware/main-dfr1154/main/link.c', 'server/src/link.controller.ts'],
		cfg: mixed,
	});
	assert.deepEqual(r.lanes, ['sim', 'web']);
	assert.deepEqual(r.firmwareProjects, ['firmware/main-dfr1154', 'firmware/screen-cyd']);
	// on a fresh run the paths the text names decide
	const named = classifyLane({ textFiles: ['firmware/screen-cyd/src/ui.cpp'], cfg: mixed });
	assert.deepEqual(named.firmwareProjects, ['firmware/screen-cyd']);
	// a fw case names its project in its front matter
	const fromCase = classifyLane({ cases: [{ name: 'boot.fw.md', text: '---\nproject: firmware/screen-cyd\n---\n# Boot\n' }], cfg: mixed });
	assert.deepEqual(fromCase.lanes, ['sim']);
	assert.deepEqual(fromCase.firmwareProjects, ['firmware/screen-cyd']);
});

test('environment.firmware: a hil project is the hil lane; a firmware file outside every project is named, documentation is not', () => {
	assert.deepEqual(classifyLane({ files: ['devices/bench/main/main.c'], cfg: mixed }).lanes, ['hil']);
	const out = classifyLane({ files: ['firmware/old-board/sdkconfig', 'firmware/README.md'], cfg: mixed });
	assert.deepEqual(out.lanes, ['sim']);
	assert.deepEqual(out.firmwareProjects, []);
	assert.deepEqual(out.firmwareOutside, ['firmware/old-board/sdkconfig']);
	// a repository without environment.firmware records nothing new
	assert.equal(classifyLane({ files: ['firmware/x/main.c'], cfg: shipped }).firmwareProjects, undefined);
});

test('environment.firmware: --record writes firmwareProjects and firmwareOutside into run.json', () => {
	const w = fs.mkdtempSync(path.join(os.tmpdir(), 'df-lane-mixed-'));
	fs.mkdirSync(path.join(w, '.dev-factory'), { recursive: true });
	fs.mkdirSync(path.join(w, 'firmware', 'screen-cyd', 'src'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'run.json'), JSON.stringify({ key: 'DEV-7', role: 'builder' }));
	const text = path.join(w, '.dev-factory', 'task.md');
	fs.writeFileSync(text, 'Fix the touch offset in `firmware/screen-cyd/src/touch.cpp`\n');
	const conf = path.join(w, '.dev-factory', 'config.json');
	fs.writeFileSync(conf, JSON.stringify({ environment: mixed.environment }));
	const r = spawnSync(process.execPath, [SCRIPT, 'resolve', '--worktree', w, '--text-file', text, '--record'], {
		env: { ...process.env, DF_CONFIG: conf },
		encoding: 'utf8',
	});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout).lanes, ['sim']);
	const after = JSON.parse(fs.readFileSync(path.join(w, '.dev-factory', 'run.json'), 'utf8'));
	assert.deepEqual(after.firmwareProjects, ['firmware/screen-cyd']);
	assert.deepEqual(after.firmwareOutside, []);
	assert.equal(after.key, 'DEV-7');
});
