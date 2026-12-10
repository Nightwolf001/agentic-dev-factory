import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CASE_KINDS, QaError, done, fwCaseLines, record, releaseRecord, releaseStatus, start, verify } from '../bin/qa.mjs';
import { load, merge, validate } from '../scripts/config.mjs';
import { evaluate, evaluateEdit } from '../scripts/guard-lib.mjs';
import { KEY_WHY, VEX_WHY, namesKey, signingKeyNames } from '../scripts/firmware-guard.mjs';
import { PLUGIN_ROOT } from '../scripts/plugin-root.mjs';
import {
	appConfirms,
	isVexFile,
	lintConfig,
	parseArgs,
	parseSbomReport,
	releaseCheck,
	releaseGroups,
	secureVersionChange,
	vexFilesOf,
	vexProblems,
} from '../scripts/release-lint.mjs';

// The firmware release gates: the sdkconfig security lint (one test per rule, each seen to fire and to stay quiet), the esp-idf-sbom
// report, secure-version bumps in a diff, the release record qa.mjs keeps and verify reads, and the guard rules around them (keys,
// VEX files, the approval label, the commands the docs give each role).
const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/release-lint.mjs');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'release-lint-'));

// A release configuration that passes every rule.
const GOOD = {
	CONFIG_SECURE_BOOT: 'y',
	CONFIG_SECURE_BOOT_V2_ENABLED: 'y',
	CONFIG_SECURE_FLASH_ENC_ENABLED: 'y',
	CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE: 'y',
	CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE: 'y',
	CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK: 'y',
	CONFIG_BOOTLOADER_APP_SECURE_VERSION: '3',
	CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE: 'y',
};
const GOOD_TEXT = `${Object.entries(GOOD)
	.map(([k, v]) => `${k}=${v}`)
	.join('\n')}\n`;
const rules = (cfg, opts = { confirms: true }) => lintConfig(cfg, opts);
const fired = (cfg, rule, opts) => rules(cfg, opts).filter((f) => f.rule === rule);

test('a release configuration with every option set passes the lint with no finding', () => {
	assert.deepEqual(rules(GOOD), []);
});

test('secure-boot: off is High, and on without version 2 stated is High', () => {
	const off = fired({ ...GOOD, CONFIG_SECURE_BOOT: 'n' }, 'secure-boot');
	assert.equal(off.length, 1);
	assert.equal(off[0].severity, 'High');
	assert.equal(off[0].key, 'CONFIG_SECURE_BOOT');
	const { CONFIG_SECURE_BOOT_V2_ENABLED, ...noV2 } = GOOD;
	assert.equal(fired(noV2, 'secure-boot')[0].key, 'CONFIG_SECURE_BOOT_V2_ENABLED');
});

test('flash-encryption: off is High, and development mode (the default when release is not chosen) is High', () => {
	assert.equal(fired({ ...GOOD, CONFIG_SECURE_FLASH_ENC_ENABLED: 'n' }, 'flash-encryption')[0].key, 'CONFIG_SECURE_FLASH_ENC_ENABLED');
	const { CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE, ...dev } = GOOD;
	const f = fired(dev, 'flash-encryption');
	assert.equal(f[0].key, 'CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE');
	assert.match(f[0].message, /development mode/);
	assert.equal(fired({ ...GOOD, CONFIG_SECURE_FLASH_ENCRYPTION_MODE_DEVELOPMENT: 'y' }, 'flash-encryption')[0].severity, 'High');
});

test('nvs-encryption: on by default with Flash Encryption, High when turned off or without Flash Encryption', () => {
	assert.deepEqual(fired(GOOD, 'nvs-encryption'), []);
	assert.equal(fired({ ...GOOD, CONFIG_NVS_ENCRYPTION: 'n' }, 'nvs-encryption')[0].severity, 'High');
	assert.equal(fired({ ...GOOD, CONFIG_SECURE_FLASH_ENC_ENABLED: 'n' }, 'nvs-encryption').length, 1);
	assert.deepEqual(fired({ ...GOOD, CONFIG_SECURE_FLASH_ENC_ENABLED: 'n', CONFIG_NVS_ENCRYPTION: 'y' }, 'nvs-encryption'), []);
});

test('app-rollback and app-confirm: rollback off is High; on, the sources must call esp_ota_mark_app_valid_cancel_rollback()', () => {
	assert.equal(fired({ ...GOOD, CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE: 'n' }, 'app-rollback')[0].severity, 'High');
	assert.equal(fired(GOOD, 'app-confirm', { confirms: false })[0].severity, 'High');
	assert.equal(fired(GOOD, 'app-confirm', { confirms: null })[0].severity, 'Medium', 'sources not read: a note, not a pass');
	assert.deepEqual(fired(GOOD, 'app-confirm', { confirms: true }), []);
	// with rollback off there is nothing to confirm
	assert.deepEqual(fired({ ...GOOD, CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE: 'n' }, 'app-confirm', { confirms: false }), []);
});

test('appConfirms reads C and C++ sources, leaves out comments and the build folders', () => {
	const dir = scratch();
	fs.mkdirSync(path.join(dir, 'main'));
	fs.writeFileSync(path.join(dir, 'main/app.c'), '// esp_ota_mark_app_valid_cancel_rollback();\n/* esp_ota_mark_app_valid_cancel_rollback(); */\n');
	fs.mkdirSync(path.join(dir, 'build'));
	fs.writeFileSync(path.join(dir, 'build/gen.c'), 'esp_ota_mark_app_valid_cancel_rollback();\n');
	assert.equal(appConfirms(dir), false);
	fs.writeFileSync(path.join(dir, 'main/ota.cpp'), 'void ok() { esp_ota_mark_app_valid_cancel_rollback (); }\n');
	assert.equal(appConfirms(dir), true);
	assert.equal(appConfirms(path.join(dir, 'missing')), null);
});

test('anti-rollback: off is Medium; on without a stated secure version is High', () => {
	assert.equal(fired({ ...GOOD, CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK: 'n' }, 'anti-rollback')[0].severity, 'Medium');
	const { CONFIG_BOOTLOADER_APP_SECURE_VERSION, ...unstated } = GOOD;
	const f = fired(unstated, 'anti-rollback');
	assert.equal(f[0].severity, 'High');
	assert.equal(f[0].key, 'CONFIG_BOOTLOADER_APP_SECURE_VERSION');
});

test('certificate-bundle: on by default, Medium when turned off', () => {
	assert.deepEqual(fired(GOOD, 'certificate-bundle'), []);
	assert.equal(fired({ ...GOOD, CONFIG_MBEDTLS_CERTIFICATE_BUNDLE: 'n' }, 'certificate-bundle')[0].severity, 'Medium');
});

test('insecure TLS and OTA options are each High', () => {
	for (const [key, rule] of [
		['CONFIG_ESP_TLS_INSECURE', 'insecure-tls'],
		['CONFIG_ESP_TLS_SKIP_SERVER_CERT_VERIFY', 'insecure-tls'],
		['CONFIG_ESP_HTTPS_OTA_ALLOW_HTTP', 'insecure-ota'],
	]) {
		const f = fired({ ...GOOD, [key]: 'y' }, rule);
		assert.equal(f.length, 1, key);
		assert.equal(f[0].severity, 'High');
		assert.equal(f[0].key, key);
	}
});

test('JTAG, the insecure Secure Boot options and the UART bootloader options are each High', () => {
	for (const [key, rule] of [
		['CONFIG_SECURE_BOOT_ALLOW_JTAG', 'jtag'],
		['CONFIG_SECURE_BOOT_INSECURE', 'insecure-boot'],
		['CONFIG_SECURE_BOOT_ALLOW_ROM_BASIC', 'insecure-boot'],
		['CONFIG_SECURE_BOOT_ALLOW_UNUSED_DIGEST_SLOTS', 'insecure-boot'],
		['CONFIG_SECURE_BOOT_ALLOW_SHORT_APP_PARTITION', 'insecure-boot'],
		['CONFIG_SECURE_BOOT_V2_ALLOW_EFUSE_RD_DIS', 'insecure-boot'],
		['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_ENC', 'uart-bootloader'],
		['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_DEC', 'uart-bootloader'],
		['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_CACHE', 'uart-bootloader'],
	]) {
		const f = fired({ ...GOOD, [key]: 'y' }, rule);
		assert.equal(f.length, 1, key);
		assert.equal(f[0].severity, 'High', key);
	}
});

test('rom-download: the open UART download mode is Medium; secure or disabled passes', () => {
	const { CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE, ...open } = GOOD;
	assert.equal(fired(open, 'rom-download')[0].severity, 'Medium');
	assert.deepEqual(fired({ ...open, CONFIG_SECURE_DISABLE_ROM_DL_MODE: 'y' }, 'rom-download'), []);
});

// ---- release configurations and the whole check ----

function project(files = { 'firmware/app/sdkconfig.defaults': 'CONFIG_IDF_TARGET="esp32s3"\n', 'firmware/app/sdkconfig.release': GOOD_TEXT }) {
	const root = scratch();
	for (const [f, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	return root;
}

test('release configurations are found per project folder, merged in ESP-IDF order, or taken from release.sdkconfig', () => {
	const root = project({
		'firmware/app/sdkconfig.defaults': 'CONFIG_SECURE_BOOT=n\n',
		'firmware/app/sdkconfig.release': GOOD_TEXT,
		'firmware/app/build/sdkconfig.release': 'ignored\n',
		'firmware/screen/sdkconfig.defaults': 'CONFIG_SECURE_BOOT=n\n',
	});
	assert.deepEqual(releaseGroups(root), [
		{ dir: 'firmware/app', files: ['firmware/app/sdkconfig.defaults', 'firmware/app/sdkconfig.release'] },
		{ dir: 'firmware/screen', files: ['firmware/screen/sdkconfig.defaults'] },
	]);
	fs.mkdirSync(path.join(root, 'firmware/app/main'), { recursive: true });
	fs.writeFileSync(path.join(root, 'firmware/app/main/app.c'), 'esp_ota_mark_app_valid_cancel_rollback();\n');
	// the release file wins over the defaults it follows: only the screen project fails
	const r = releaseCheck({ root });
	assert.equal(r.ok, false);
	assert.ok(
		r.findings.filter((f) => f.severity === 'High').every((f) => f.file.startsWith('firmware/screen/')),
		JSON.stringify(r.findings),
	);
	const only = releaseCheck({ root, files: ['firmware/app/sdkconfig.defaults', 'firmware/app/sdkconfig.release'] });
	assert.equal(only.ok, true, only.reasons.join('|'));
	assert.match(only.notes.join('|'), /SBOM was not checked/);
	const missing = releaseCheck({ root, files: ['firmware/app/sdkconfig.prod'] });
	assert.equal(missing.findings[0].rule, 'release-config');
	assert.equal(releaseCheck({ root: scratch() }).findings[0].rule, 'release-config', 'no configuration at all is High');
	assert.equal(releaseCheck({ root, files: ['firmware/app/sdkconfig.release'], requireSbom: true }).ok, false, 'a record needs the SBOM');
});

test('release.sdkconfig, release.label and release.secureVersionLabel are validated', () => {
	const cfg = load();
	assert.equal(cfg.release.label, 'release');
	assert.equal(cfg.release.secureVersionLabel, 'secure-version-approved');
	assert.equal(cfg.release.sdkconfig, null);
	const problems = (over) => validate(merge(load(), over));
	assert.deepEqual(problems({ release: { sdkconfig: ['firmware/app/sdkconfig.release'] } }), []);
	for (const bad of [[], ['/abs/sdkconfig'], ['../sdkconfig'], 'sdkconfig', [3]])
		assert.ok(
			problems({ release: { sdkconfig: bad } }).some((p) => /release\.sdkconfig must be/.test(p)),
			JSON.stringify(bad),
		);
	assert.ok(problems({ release: { label: 'has space' } }).some((p) => /release\.label must be a label name/.test(p)));
	assert.ok(problems({ release: { secureVersionLabel: 'Dev-Factory' } }).some((p) => /release\.secureVersionLabel must differ from/.test(p)));
	assert.ok(problems({ release: { secureVersionLabel: 'auto-merge' } }).some((p) => /release\.secureVersionLabel must differ from/.test(p)));
	assert.ok(problems({ release: { label: 'x', secureVersionLabel: 'X' } }).some((p) => /must differ/.test(p)));
});

// ---- secure-version bumps ----

const diffOf = (file, minus, plus) =>
	[
		`diff --git a/${file} b/${file}`,
		`--- a/${file}`,
		`+++ b/${file}`,
		'@@ -1 +1 @@',
		...minus.map((l) => `-${l}`),
		...plus.map((l) => `+${l}`),
		'',
	].join('\n');

test('a diff that changes the secure version in any sdkconfig* file is a bump; a move, another key or another file is not', () => {
	const bump = secureVersionChange(
		diffOf('firmware/app/sdkconfig.release', ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=1'], ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=2']),
	);
	assert.deepEqual(bump, { changed: true, files: [{ file: 'firmware/app/sdkconfig.release', from: '1', to: '2' }] });
	// added where it was unset, in a PlatformIO env's sdkconfig and in build/config/sdkconfig.json
	assert.equal(
		secureVersionChange(
			diffOf('sdkconfig.esp32s3', ['# CONFIG_BOOTLOADER_APP_SECURE_VERSION is not set'], ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=1']),
		).changed,
		true,
	);
	assert.equal(secureVersionChange(diffOf('sdkconfig.defaults', [], ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=0'])).changed, true);
	assert.equal(
		secureVersionChange(
			diffOf('build/config/sdkconfig.json', ['  "BOOTLOADER_APP_SECURE_VERSION": 4,'], ['  "BOOTLOADER_APP_SECURE_VERSION": 5,']),
		).changed,
		true,
	);
	// the same value moved, another option, or the name in a file that is no sdkconfig
	assert.equal(
		secureVersionChange(diffOf('sdkconfig', ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=2'], ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=2'])).changed,
		false,
	);
	assert.equal(
		secureVersionChange(
			diffOf('sdkconfig', ['CONFIG_BOOTLOADER_APP_SEC_VER_SIZE_EFUSE_FIELD=16'], ['CONFIG_BOOTLOADER_APP_SEC_VER_SIZE_EFUSE_FIELD=32']),
		).changed,
		false,
	);
	assert.equal(
		secureVersionChange(diffOf('docs/release.md', ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=1'], ['CONFIG_BOOTLOADER_APP_SECURE_VERSION=2']))
			.changed,
		false,
	);
	assert.equal(secureVersionChange('').changed, false);
});

// ---- the SBOM report ----

const report = (records, cmdl = 'esp-idf-sbom check --format json build/app.spdx') =>
	JSON.stringify(
		{
			version: 3,
			tool: { name: 'esp-idf-sbom', version: '1.5.0', cmdl },
			project: { name: 'app', version: '1.0.0' },
			cves_summary: { packages_count: 42, total_cves_count: records.filter((r) => r.vulnerable === 'YES').length },
			records,
		},
		null,
		4,
	);
const rec = (vulnerable, cve, pkg, extra = {}) => ({
	vulnerable,
	pkg_name: pkg,
	pkg_version: '3.6.2',
	cve_id: cve,
	cvss_base_severity: cve ? 'HIGH' : '',
	exclude_reason: '',
	vex_status: '',
	vex_justification: '',
	vex_detail: '',
	...extra,
});
const CLEAN = report([rec('NO', '', 'esp-idf'), rec('SKIPPED', '', 'main')]);
const WITH_CVE = report([
	rec('YES', 'CVE-2024-28755', 'mbedtls'),
	rec('MAYBE', 'CVE-2024-1111', 'lwip'),
	rec('EXCLUDED', 'CVE-2023-0001', 'freertos', { exclude_reason: 'the vulnerable code is not compiled in' }),
	rec('NO', '', 'esp-idf'),
]);

test('the esp-idf-sbom JSON report is read: YES fails, MAYBE is for a person, EXCLUDED is kept with its reason', () => {
	const clean = parseSbomReport(CLEAN);
	assert.equal(clean.ok, true);
	assert.deepEqual([clean.vulnerable, clean.possible, clean.excluded], [[], [], []]);
	assert.equal(clean.packages, 42);
	assert.equal(clean.tool, 'esp-idf-sbom 1.5.0');
	const bad = parseSbomReport(`Searching for manifest files\n${WITH_CVE}`);
	assert.equal(bad.ok, false);
	assert.deepEqual(bad.vulnerable, [{ cve: 'CVE-2024-28755', package: 'mbedtls', version: '3.6.2', severity: 'HIGH' }]);
	assert.deepEqual(
		bad.possible.map((v) => v.cve),
		['CVE-2024-1111'],
	);
	assert.deepEqual(bad.excluded, [
		{ cve: 'CVE-2023-0001', package: 'freertos', version: '3.6.2', severity: 'HIGH', reason: 'the vulnerable code is not compiled in' },
	]);
	assert.throws(() => parseSbomReport('Report summary\n| Date: | 2026 |'), /not JSON.*--format json/);
	assert.throws(() => parseSbomReport('{"version": 3}'), /no records/);
});

test('the VEX files a check was given are read from its command line, and only committed VEX files of the repository count', () => {
	assert.deepEqual(vexFilesOf('esp-idf-sbom check --format json --vex sbom/app.openvex.json --vex=/project/vex/x.vex.cdx.json "a b.spdx"'), [
		'sbom/app.openvex.json',
		'/project/vex/x.vex.cdx.json',
	]);
	assert.deepEqual(vexProblems(['sbom/app.openvex.json', '/project/vex/x.vex.cdx.json']), []);
	assert.match(vexProblems(['.dev-factory/fw/mine.openvex.json'])[0], /run's folder/);
	assert.match(vexProblems(['/tmp/x.openvex.json'])[0], /outside the repository/);
	assert.match(vexProblems(['notes.json'])[0], /not named as one/);
	assert.match(vexProblems(['sbom/app.openvex.json'], { tracked: () => false })[0], /not committed/);
	for (const f of ['app.openvex.json', 'x.vex.json', 'fw.vex.cdx.json', 'components/foo/sbom.yml', 'excluded_cves.yaml'])
		assert.ok(isVexFile(f), f);
	assert.ok(!isVexFile('sbom.spdx') && !isVexFile('vexation.json'));
});

// ---- the record qa.mjs keeps, and verify ----

const FW_CASE = '# Boots\n\nRun pytest-embedded in fw on qemu.\n\n## Expect\n\n-   `app: ready`\n';
function releaseRepo({ release = GOOD_TEXT, version = '3' } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-release-'));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	fs.mkdirSync(path.join(root, 'firmware/app/main'), { recursive: true });
	fs.writeFileSync(path.join(root, 'firmware/app/sdkconfig.release'), release);
	fs.writeFileSync(path.join(root, 'firmware/app/main/app.c'), 'void app_main(void) { esp_ota_mark_app_valid_cancel_rollback(); }\n');
	fs.mkdirSync(path.join(root, 'sbom'));
	fs.writeFileSync(path.join(root, 'sbom/app.openvex.json'), '{}\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-9-x');
	fs.writeFileSync(path.join(root, 'firmware/app/sdkconfig.release'), release.replace(/SECURE_VERSION=\d+/, `SECURE_VERSION=${version}`));
	fs.appendFileSync(path.join(root, 'firmware/app/main/app.c'), '// change\n');
	const dir = path.join(root, '.factory/qa/cases/FW-9');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'boot.fw.md'), FW_CASE);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	return root;
}
const sbomFile = (root, text) => {
	const f = path.join(`${root}-out`, 'sbom-check.json');
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, text);
	return f;
};
const qaRun = (root) => {
	const m = start({ root, key: 'FW-9', profile: 'firmware' });
	const log = path.join(`${root}-out`, 'boot.log');
	fs.mkdirSync(path.dirname(log), { recursive: true });
	fs.writeFileSync(log, 'rst:0x1 (POWERON_RESET)\nI (320) app: ready\n');
	record({ root, run: m.run, caseSlug: 'boot.fw', status: 'pass', assertion: 'the app came up after boot', serial: log, base: 'origin/develop' });
	done({ root, run: m.run });
	return m.run;
};
const base = 'origin/develop';

test('release record lints the committed tree, reads the SBOM and keeps the result per head; status answers for that head', () => {
	const root = releaseRepo();
	const head = g(root, 'rev-parse', 'HEAD');
	assert.deepEqual(releaseStatus({ root, head }).recorded, false);
	const bad = releaseRecord({ root, sbomFile: sbomFile(root, WITH_CVE), base });
	assert.equal(bad.ok, false);
	assert.equal(bad.head, head);
	assert.match(bad.reasons.join('|'), /CVE-2024-28755 \(HIGH\) in mbedtls/);
	assert.deepEqual(
		bad.sbom.excluded.map((v) => v.reason),
		['the vulnerable code is not compiled in'],
	);
	assert.match(bad.notes.join('|'), /excluded by VEX.*CVE-2023-0001 \(the vulnerable code is not compiled in\)/);
	assert.equal(releaseStatus({ root, head }).ok, false);
	const good = releaseRecord({
		root,
		sbomFile: sbomFile(root, report([rec('NO', '', 'esp-idf')], 'esp-idf-sbom check --format json --vex sbom/app.openvex.json x.spdx')),
		base,
	});
	assert.equal(good.ok, true, good.reasons.join('|'));
	assert.deepEqual(good.sbom.vexProblems, []);
	assert.equal(good.secureVersion.changed, false);
	const st = releaseStatus({ root, head: head.slice(0, 9) });
	assert.equal(st.ok, true);
	assert.equal(st.head, head);
	// a VEX file that is not committed, a dirty tree and a missing report are refused
	const stray = releaseRecord({ root, sbomFile: sbomFile(root, report([], 'esp-idf-sbom check --vex sbom/new.openvex.json x.spdx')), base });
	assert.match(stray.reasons.join('|'), /not committed/);
	fs.appendFileSync(path.join(root, 'firmware/app/main/app.c'), '// dirty\n');
	assert.throws(
		() => releaseRecord({ root, sbomFile: sbomFile(root, CLEAN), base }),
		(e) => e instanceof QaError && /not clean/.test(e.message),
	);
	assert.throws(() => releaseRecord({ root, base }), /needs --sbom/);
});

test('verify refuses a release without a passing release check at the head, and passes once one is recorded', () => {
	const root = releaseRepo();
	const head = g(root, 'rev-parse', 'HEAD');
	const run = qaRun(root);
	const release = { required: true, approved: false };
	assert.equal(verify({ root, head, run, base }).ok, true, 'not a release: nothing more is asked');
	assert.throws(() => verify({ root, head, run, base, release }), /firmware release and no release check is recorded/);
	releaseRecord({ root, sbomFile: sbomFile(root, WITH_CVE), base });
	assert.throws(() => verify({ root, head, run, base, release }), /release check failed: CVE-2024-28755/);
	releaseRecord({ root, sbomFile: sbomFile(root, CLEAN), base });
	assert.equal(verify({ root, head, run, base, release }).ok, true);
});

test('verify refuses a secure-version bump without the approval, release or not, and allows it with the approval', () => {
	const root = releaseRepo({ version: '4' });
	const head = g(root, 'rev-parse', 'HEAD');
	const run = qaRun(root);
	assert.throws(
		() => verify({ root, head, run, base, release: { required: false, approved: false } }),
		/bumps CONFIG_BOOTLOADER_APP_SECURE_VERSION \(firmware\/app\/sdkconfig\.release: 3 -> 4\).*eFuse.*release\.secureVersionLabel/,
	);
	assert.equal(verify({ root, head, run, base, release: { required: false, approved: true } }).ok, true);
	// the record names the bump too
	const r = releaseRecord({ root, sbomFile: sbomFile(root, CLEAN), base });
	assert.deepEqual(r.secureVersion.files, [{ file: 'firmware/app/sdkconfig.release', from: '3', to: '4' }]);
	assert.match(r.notes.join('|'), /burns an eFuse bit/);
});

test('the CLI checks a tree and exits 1 when it fails, 0 when it passes, 3 on bad usage', () => {
	const root = releaseRepo();
	const ok = spawnSync(process.execPath, [SCRIPT, 'check', '--worktree', root, '--base', base, '--sbom', sbomFile(root, CLEAN)], {
		encoding: 'utf8',
	});
	assert.equal(ok.status, 0, ok.stderr + ok.stdout);
	assert.equal(JSON.parse(ok.stdout).ok, true);
	const bad = spawnSync(process.execPath, [SCRIPT, 'check', '--worktree', root, '--sbom', sbomFile(root, WITH_CVE)], { encoding: 'utf8' });
	assert.equal(bad.status, 1);
	assert.equal(spawnSync(process.execPath, [SCRIPT, 'lint'], { encoding: 'utf8' }).status, 3);
	assert.deepEqual(parseArgs(['check', '--sdkconfig', 'a', '--sdkconfig', 'b']), { sdkconfig: ['a', 'b'] });
	assert.equal(parseArgs(['check', '--bogus']), null);
});

// ---- the QEMU rehearsal template ----

const TEMPLATE = path.join(ROOT, 'templates/release/ota-rollback.fw.md');

test('the QEMU OTA rollback rehearsal template parses as a fw case and its command passes the builder guard in fw', () => {
	const text = fs.readFileSync(TEMPLATE, 'utf8');
	assert.ok(CASE_KINDS.includes('fw'));
	assert.match(path.basename(TEMPLATE), /\.fw\.md$/);
	const lines = fwCaseLines(text);
	assert.ok(lines.expect.length >= 4, JSON.stringify(lines));
	assert.ok(lines.expect.includes('OTA_REHEARSAL: rolled back to image A'));
	assert.ok(lines.fail.includes('OTA_REHEARSAL: image B confirmed'));
	assert.match(lines.heapOff, /reboots on purpose/);
	// the command the template gives, behind the fw exec, is one a builder may run
	const cmd = /`(bash -c '.*')`/.exec(text)[1];
	const exec = 'docker compose -f .dev-factory/compose.fw.yml -p df-fw-9 exec -T fw /opt/esp/entrypoint.sh';
	const ctx = {
		role: 'builder',
		key: 'FW-9',
		branch: 'task/FW-9-x',
		cwd: '/work/dev',
		containerOnly: true,
		service: 'fw',
		home: '/Users/dev',
		stateDir: '/Users/dev/.dev-factory',
		env: {},
	};
	const v = evaluate(`${exec} ${cmd}`, ctx);
	assert.equal(v.deny, false, v.reason);
	assert.match(cmd, /--embedded-services idf,qemu/);
	assert.doesNotMatch(text, /efuse-burn|espsecure|secure-sign/, 'the rehearsal a run walks burns no eFuse and signs nothing');
});

// ---- the guard ----

const HOME = '/Users/dev';
const ctxOf = (role, extra = {}) => ({
	role,
	key: 'FW-9',
	branch: 'task/FW-9-x',
	cwd: '/work/dev',
	home: HOME,
	stateDir: `${HOME}/.dev-factory`,
	env: {},
	...extra,
});
const FACTORY = ['builder', 'reviewer', 'debugger', 'researcher', 'improver', 'promoter', 'flasher'];
const denied = (cmd, ctx, why) => {
	const r = evaluate(cmd, ctx);
	assert.equal(r.deny, true, `should be refused: ${cmd}`);
	if (why) assert.ok(r.reason.includes(why), `${cmd}: ${r.reason}`);
};
const allowed = (cmd, ctx) => {
	const r = evaluate(cmd, ctx);
	assert.equal(r.deny, false, `should be allowed: ${cmd} (${r.reason ?? ''})`);
};

test('every factory role is refused a command that reads, copies or names a signing or encryption key, by name or by glob', () => {
	for (const role of FACTORY)
		for (const cmd of [
			'cat secure_boot_signing_key.pem',
			'cp firmware/app/keys/private_key.pem /tmp/x',
			'base64 key.pem',
			'cat firmware/*.pem',
			'xxd keys/flash_encryption_key.bin',
			'git add nvs_keys.bin',
			'grep -r BEGIN hmac_key.bin',
			'head -1 "my signing.key.pem"',
			'cat release-signer.pem',
		])
			denied(cmd, ctxOf(role, { signingKeys: ['release-signer.pem'] }), 'signing and encryption keys');
	// a public key, a CA certificate and the sdkconfig line that names the key stay readable
	// a glob whose letters do not point at a key is not a key name
	for (const cmd of ['ls *', 'rm -rf ./dist/*', 'cp build/*.bin .dev-factory/fw/', 'cat src/*.c'])
		allowed(cmd, ctxOf('builder', { signingKeys: ['release-signer.pem'] }));
	denied('cat keys/*key*', ctxOf('builder'), 'signing and encryption keys');
	denied('xxd nvs_*.bin', ctxOf('builder'), 'signing and encryption keys');
	denied('cat release-*', ctxOf('builder', { signingKeys: ['release-signer.pem'] }), 'signing and encryption keys');
	for (const cmd of ['cat pub.pem', 'cat certs/ca_cert.pem', 'grep CONFIG_SECURE_BOOT_SIGNING_KEY firmware/app/sdkconfig.release'])
		allowed(cmd, ctxOf('builder'));
	assert.ok(KEY_WHY.includes('G8'));
});

test('the key named in CONFIG_SECURE_BOOT_SIGNING_KEY is found in the sdkconfig files, and globs are matched against key names', () => {
	const root = project({ 'firmware/app/sdkconfig.release': 'CONFIG_SECURE_BOOT_SIGNING_KEY="../keys/prod-signer.pem"\n' });
	assert.deepEqual(signingKeyNames(root), ['prod-signer.pem']);
	const glob = (p, t) => new RegExp(`^${p.replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(t);
	assert.ok(namesKey('keys/*.pem', [], glob));
	assert.ok(namesKey('prod-*', ['prod-signer.pem'], glob));
	assert.ok(!namesKey('*.c', [], glob));
	assert.ok(!namesKey('sdkconfig.release'));
});

test('a factory role may read a VEX file but never write one from the shell', () => {
	for (const role of ['builder', 'debugger', 'reviewer'])
		for (const cmd of [
			'echo "{}" > sbom/app.openvex.json',
			"sed -i 's/affected/not_affected/' sbom/app.openvex.json",
			'cp /tmp/x.json vex/fw.vex.cdx.json',
			'rm components/foo/sbom.yml',
			'esp-idf-sbom vex update --vex app.vex.cdx.json -o app.vex.cdx.json app.cdx.json statements.yaml',
			'tee excluded_cves.yaml < /dev/null',
			'git restore sbom/app.openvex.json',
		])
			denied(cmd, ctxOf(role), 'VEX files');
	allowed('cat sbom/app.openvex.json', ctxOf('builder'));
	allowed('grep -n not_affected sbom/app.openvex.json', ctxOf('reviewer'));
	assert.ok(VEX_WHY.includes("person's judgement"));
});

test('the edit tools refuse key files and VEX files in a run, the improver aside for VEX fixtures', () => {
	const root = '/work/dev';
	const builder = { role: 'builder', key: 'FW-9' };
	for (const f of ['sbom/app.openvex.json', 'components/foo/sbom.yml', 'excluded_cves.yaml', 'vex/fw.vex.cdx.json']) {
		const r = evaluateEdit({ filePath: path.join(root, f), text: '{}', root, active: true, run: builder });
		assert.equal(r.deny, true, f);
		assert.match(r.reason, /VEX files/);
	}
	for (const f of ['keys/secure_boot_signing_key.pem', 'flash_encryption_key.bin']) {
		const r = evaluateEdit({ filePath: path.join(root, f), text: 'x', root, active: true, run: builder });
		assert.match(r.reason ?? '', /signing and encryption keys/, f);
	}
	assert.equal(evaluateEdit({ filePath: path.join(root, 'firmware/app/main/app.c'), text: 'x', root, active: true, run: builder }).deny, false);
	// outside a run (a person's own session) nothing changes
	assert.equal(evaluateEdit({ filePath: path.join(root, 'sbom/app.openvex.json'), text: '{}', root, active: false }).deny, false);
});

test('no factory role may put the approval label on a PR; other labels and a person outside a run are untouched', () => {
	// the read-only roles run no gh at all; the others are told why
	for (const role of FACTORY)
		for (const cmd of [
			'gh pr edit 7 --add-label secure-version-approved',
			'gh pr edit 7 --add-label release,Secure-Version-Approved',
			'gh pr create --draft --title "x [FW-9]" --body-file b.md --label secure-version-approved',
			'gh pr create --title x --body y -l efuse-ok',
			'gh pr edit 7 --add-label=secure-version-approved',
		])
			denied(
				cmd,
				ctxOf(role, { approvalLabels: ['efuse-ok', 'secure-version-approved'] }),
				['builder', 'improver', 'promoter'].includes(role) ? 'only a person adds it' : undefined,
			);
	allowed('gh pr edit 7 --add-label release', ctxOf('builder'));
	allowed('gh pr edit 7 --remove-label secure-version-approved', ctxOf('builder'));
	allowed('gh pr edit 7 --add-label secure-version-approved', { cwd: '/work/dev', home: HOME, stateDir: `${HOME}/.dev-factory`, env: {} });
});

test('the commands the release docs give pass the guard for the role that runs them, and nothing beside them for the reviewer', () => {
	const exec = 'docker compose -f .dev-factory/compose.fw.yml -p df-fw-9 exec -T fw /opt/esp/entrypoint.sh';
	const fw = { containerOnly: true, service: 'fw' };
	const qa = `node "${PLUGIN_ROOT}/bin/qa.mjs"`;
	const lint = `node "${PLUGIN_ROOT}/scripts/release-lint.mjs"`;
	// the builder (skills/qa/SKILL.md, Release)
	for (const cmd of [
		`${exec} bash -c 'pip install --quiet esp-idf-sbom==1.5.0 && idf.py -C firmware/app -B firmware/app/build-release -DSDKCONFIG=firmware/app/build-release/sdkconfig -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.release" build && mkdir -p .dev-factory/fw && esp-idf-sbom create -o .dev-factory/fw/sbom.spdx firmware/app/build-release/project_description.json'`,
		`${exec} bash -c 'esp-idf-sbom check --format json --no-hint --vex sbom/app.openvex.json .dev-factory/fw/sbom.spdx > .dev-factory/fw/sbom-check.json'`,
		`${qa} release record --worktree /work/dev --sbom .dev-factory/fw/sbom-check.json`,
	])
		allowed(cmd, ctxOf('builder', fw));
	// the reviewer (skills/review/firmware.md, Release gates), read-only
	const reviewer = ctxOf('reviewer', fw);
	for (const cmd of [
		`${qa} release status --worktree /work/dev --head abc1234`,
		`cd /work/dev && ${lint} check --worktree /work/dev --base origin/develop`,
		`${lint} check --worktree /work/dev --sbom .dev-factory/fw/sbom-check.json`,
		`${exec} esp-idf-sbom check --format json --no-hint .dev-factory/fw/sbom.spdx`,
		`${exec} python -m esp_idf_sbom check --vex sbom/app.openvex.json .dev-factory/fw/sbom.spdx`,
		`${exec} esp-idf-sbom create -o .dev-factory/fw/sbom.spdx firmware/app/build/project_description.json`,
	])
		allowed(cmd, reviewer);
	for (const cmd of [
		`${qa} release record --worktree /work/dev --sbom x.json`,
		`${exec} esp-idf-sbom check --local-db .dev-factory/fw/sbom.spdx`,
		`${exec} esp-idf-sbom create -o firmware/sbom.spdx firmware/app/build/project_description.json`,
		`${exec} esp-idf-sbom vex update --vex a.vex.cdx.json -o .dev-factory/fw/b.json c.json s.yaml`,
		`${lint} check --worktree /work/dev; rm -rf /work/dev`,
	])
		denied(cmd, reviewer);
});
