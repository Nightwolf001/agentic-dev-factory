// Static release checks for ESP32 firmware, run before a release PR may be marked ready: a security lint over the release
// sdkconfig, the esp-idf-sbom vulnerability report, and whether the change bumps the app's secure version. Each part is a pure
// function over text, so the rules are tested without a toolchain; the CLI and bin/qa.mjs (`release record`) read the files.
//
// Why each rule: a release build that boots without Secure Boot v2 runs any image; Flash Encryption in development mode can be
// turned off again over UART; NVS keeps Wi-Fi and cloud credentials in clear unless it is encrypted; an app that enables rollback
// but never calls esp_ota_mark_app_valid_cancel_rollback() is rolled back on its next reboot, every time; without anti-rollback a
// signed but older (vulnerable) image is accepted; and the insecure Secure Boot, JTAG, UART bootloader and TLS options undo the
// rest. Every Kconfig name below is checked against the ESP-IDF v5.3 Kconfig reference, and the defaults the lint assumes for an
// option a file leaves out against the v5.4.1 Kconfig files (MBEDTLS_CERTIFICATE_BUNDLE default y, NVS_ENCRYPTION default y with
// Flash Encryption, every insecure option default n). "CONFIRM_BY_APP" is not a Kconfig option: an app confirms an update by
// calling esp_ota_mark_app_valid_cancel_rollback(), so that rule reads the C and C++ sources.
//
// Bumping CONFIG_BOOTLOADER_APP_SECURE_VERSION burns an eFuse bit on every device that installs the update, and the field has
// only 16 (ESP32-S3) or 32 (ESP32) of them: it cannot be undone, so it is a person's release decision (the approval label).
//
//   release-lint.mjs check [--worktree DIR] [--sdkconfig F]... [--sbom FILE] [--base REF]
//     --sdkconfig  the release configuration files, in the order ESP-IDF merges them (default: release.sdkconfig, else every
//                  folder holding sdkconfig.defaults, sdkconfig.defaults.release or sdkconfig.release)
//     --sbom       the JSON report of `esp-idf-sbom check --format json` (exit 1 on a CVE: a YES record)
//     --base       the ref the secure version is compared with (default: origin/<run.json base>; none, no comparison)
//   Prints {"ok","findings","groups","sbom","secureVersion","reasons","notes"}. Exit 0 when ok, 1 when not, 3 on bad usage.
// It only reads: nothing is written, so a read-only reviewer may run it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { VEX_NAME } from './firmware-guard.mjs';
import { isMain } from './is-main.mjs';
import { parseSdkconfig } from './pin-lint.mjs';

// The files of a release configuration, in the order ESP-IDF applies them (SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.release").
export const DEFAULT_FILES = ['sdkconfig.defaults', 'sdkconfig.defaults.release', 'sdkconfig.release'];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'managed_components', '.dev-factory', '.devfactory', '.pio', 'dist', 'target']);
const skipDir = (name) => SKIP_DIRS.has(name) || /^build/.test(name);
const MAX_DEPTH = 4;
const MAX_SOURCE_FILES = 5000;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const CONFIRM_CALL = 'esp_ota_mark_app_valid_cancel_rollback';
export const SECURE_VERSION_KEY = 'CONFIG_BOOTLOADER_APP_SECURE_VERSION';
const BLOCKING = new Set(['Critical', 'High']);

// The value an option has when a defaults file leaves it out, for the options whose Kconfig default is not n.
function effective(cfg, key) {
	if (Object.hasOwn(cfg, key)) return cfg[key];
	if (key === 'CONFIG_MBEDTLS_CERTIFICATE_BUNDLE') return 'y';
	if (key === 'CONFIG_NVS_ENCRYPTION') return effective(cfg, 'CONFIG_SECURE_FLASH_ENC_ENABLED') === 'y' ? 'y' : 'n';
	return 'n';
}

// Options that undo Secure Boot, Flash Encryption or TLS, each a High finding when on in a release build.
const INSECURE = [
	['CONFIG_SECURE_BOOT_INSECURE', 'insecure-boot', 'Secure Boot allows potentially insecure options'],
	['CONFIG_SECURE_BOOT_ALLOW_JTAG', 'jtag', 'JTAG stays enabled with Secure Boot: anyone with the pins can read and change memory'],
	['CONFIG_SECURE_BOOT_ALLOW_ROM_BASIC', 'insecure-boot', 'the ROM BASIC console stays reachable'],
	['CONFIG_SECURE_BOOT_ALLOW_UNUSED_DIGEST_SLOTS', 'insecure-boot', 'unused Secure Boot key digest slots are not revoked'],
	['CONFIG_SECURE_BOOT_ALLOW_SHORT_APP_PARTITION', 'insecure-boot', 'an app partition shorter than the image is allowed'],
	['CONFIG_SECURE_BOOT_V2_ALLOW_EFUSE_RD_DIS', 'insecure-boot', 'eFuse read protection stays writable after Secure Boot'],
	['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_ENC', 'uart-bootloader', 'the UART bootloader may still encrypt flash'],
	['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_DEC', 'uart-bootloader', 'the UART bootloader may still decrypt flash: the firmware can be read out'],
	['CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_CACHE', 'uart-bootloader', 'the UART bootloader may still read flash through the cache'],
	['CONFIG_ESP_TLS_INSECURE', 'insecure-tls', 'esp-tls allows potentially insecure options'],
	['CONFIG_ESP_TLS_SKIP_SERVER_CERT_VERIFY', 'insecure-tls', 'esp-tls skips server certificate verification by default'],
	['CONFIG_ESP_HTTPS_OTA_ALLOW_HTTP', 'insecure-ota', 'OTA images may come over plain HTTP, from a server nobody verified'],
];

// The findings for one merged release configuration. confirms: whether the sources call esp_ota_mark_app_valid_cancel_rollback()
// (null when they were not read). Each finding: { rule, key, severity, message, fix } on the review scale.
export function lintConfig(cfg, { confirms = null } = {}) {
	const on = (k) => effective(cfg, k) === 'y';
	const out = [];
	const add = (rule, key, severity, message, fix) => out.push({ rule, key, severity, message, fix });
	if (!on('CONFIG_SECURE_BOOT'))
		add(
			'secure-boot',
			'CONFIG_SECURE_BOOT',
			'High',
			'Secure Boot is off: the bootloader runs any image',
			'set CONFIG_SECURE_BOOT=y and CONFIG_SECURE_BOOT_V2_ENABLED=y',
		);
	else if (!on('CONFIG_SECURE_BOOT_V2_ENABLED'))
		add(
			'secure-boot',
			'CONFIG_SECURE_BOOT_V2_ENABLED',
			'High',
			'Secure Boot is on but version 2 is not chosen explicitly (an ESP32 before rev 3 defaults to version 1)',
			'set CONFIG_SECURE_BOOT_V2_ENABLED=y',
		);
	if (!on('CONFIG_SECURE_FLASH_ENC_ENABLED'))
		add(
			'flash-encryption',
			'CONFIG_SECURE_FLASH_ENC_ENABLED',
			'High',
			'Flash Encryption is off: the firmware and its data can be read out of the flash chip',
			'set CONFIG_SECURE_FLASH_ENC_ENABLED=y with CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE=y',
		);
	else if (on('CONFIG_SECURE_FLASH_ENCRYPTION_MODE_DEVELOPMENT') || !on('CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE'))
		add(
			'flash-encryption',
			'CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE',
			'High',
			'Flash Encryption is in development mode (the Kconfig default): it can be turned off again and plaintext flashed over UART',
			'set CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE=y',
		);
	if (!on('CONFIG_NVS_ENCRYPTION'))
		add(
			'nvs-encryption',
			'CONFIG_NVS_ENCRYPTION',
			'High',
			'NVS encryption is off: credentials kept in NVS are stored in clear',
			'set CONFIG_NVS_ENCRYPTION=y (it defaults on with Flash Encryption; do not turn it off)',
		);
	if (!on('CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE'))
		add(
			'app-rollback',
			'CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE',
			'High',
			'app rollback is off: an update that fails to start leaves the device on a broken image',
			'set CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y and call esp_ota_mark_app_valid_cancel_rollback() once the new app has proved itself',
		);
	else if (confirms === false)
		add(
			'app-confirm',
			CONFIRM_CALL,
			'High',
			`app rollback is on but no source calls ${CONFIRM_CALL}(): every update stays pending and is rolled back on the next reboot`,
			`call ${CONFIRM_CALL}() after the app's self-test passes`,
		);
	else if (confirms === null)
		add(
			'app-confirm',
			CONFIRM_CALL,
			'Medium',
			`app rollback is on and the sources were not read, so a call to ${CONFIRM_CALL}() was not checked`,
			'run the check with --worktree so the sources are read',
		);
	if (!on('CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK'))
		add(
			'anti-rollback',
			'CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK',
			'Medium',
			'anti-rollback is off: an older signed image with a known flaw is still accepted',
			'set CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK=y; its secure version is a person’s decision (it burns an eFuse bit on every device)',
		);
	else if (!/^\d+$/.test(String(cfg[SECURE_VERSION_KEY] ?? '')))
		add(
			'anti-rollback',
			SECURE_VERSION_KEY,
			'High',
			'anti-rollback is on but the release configuration does not state CONFIG_BOOTLOADER_APP_SECURE_VERSION',
			'state the secure version explicitly in the release configuration, so a change to it shows in a diff',
		);
	if (!on('CONFIG_MBEDTLS_CERTIFICATE_BUNDLE'))
		add(
			'certificate-bundle',
			'CONFIG_MBEDTLS_CERTIFICATE_BUNDLE',
			'Medium',
			'the certificate bundle is off: every TLS connection must pin its own CA, or it verifies nothing',
			'set CONFIG_MBEDTLS_CERTIFICATE_BUNDLE=y, or say in the PR which CA each connection pins',
		);
	for (const [key, rule, message] of INSECURE)
		if (on(key)) add(rule, key, 'High', `${message} (${key}=y)`, `remove ${key} from the release configuration`);
	if (!on('CONFIG_SECURE_DISABLE_ROM_DL_MODE') && !on('CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE'))
		add(
			'rom-download',
			'CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE',
			'Medium',
			'the UART ROM download mode stays fully open',
			'set CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE=y (or CONFIG_SECURE_DISABLE_ROM_DL_MODE=y)',
		);
	return out;
}

// The folders below root (at most MAX_DEPTH deep) holding a release configuration file.
function configFolders(root) {
	const found = [];
	const walk = (dir, depth) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		if (entries.some((e) => e.isFile() && DEFAULT_FILES.includes(e.name))) found.push(dir);
		if (depth >= MAX_DEPTH) return;
		for (const e of entries) if (e.isDirectory() && !skipDir(e.name)) walk(path.join(dir, e.name), depth + 1);
	};
	walk(root, 0);
	return found.sort();
}

// The release configurations to lint: [{ dir, files }] with paths relative to root. `files` given (release.sdkconfig or --sdkconfig)
// is one configuration in that order; otherwise one per folder that holds any of DEFAULT_FILES.
export function releaseGroups(root, files = null) {
	if (Array.isArray(files) && files.length) return [{ dir: path.posix.dirname(files[0]), files: [...files] }];
	return configFolders(root).map((dir) => {
		const rel = path.relative(root, dir).split(path.sep).join('/') || '.';
		return { dir: rel, files: DEFAULT_FILES.filter((f) => fs.existsSync(path.join(dir, f))).map((f) => (rel === '.' ? f : `${rel}/${f}`)) };
	});
}

// C and C++ without its comments, so a call that is commented out does not count.
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

// Whether any C or C++ source under dir calls esp_ota_mark_app_valid_cancel_rollback(). null when dir cannot be read.
export function appConfirms(dir) {
	if (!fs.existsSync(dir)) return null;
	const call = new RegExp(`\\b${CONFIRM_CALL}\\s*\\(`);
	let seen = 0;
	const walk = (d) => {
		let entries;
		try {
			entries = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const e of entries) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) {
				if (!skipDir(e.name) && walk(p)) return true;
			} else if (/\.(c|cc|cpp|cxx|h|hpp|ino)$/i.test(e.name) && seen++ < MAX_SOURCE_FILES) {
				try {
					if (fs.statSync(p).size <= MAX_SOURCE_BYTES && call.test(stripComments(fs.readFileSync(p, 'utf8')))) return true;
				} catch {
					/* unreadable: not a call */
				}
			}
		}
		return false;
	};
	return walk(dir);
}

// The secure version lines a unified diff changes in an sdkconfig* file (sdkconfig, sdkconfig.defaults, sdkconfig.release, a
// PlatformIO sdkconfig.<env>, build/config/sdkconfig.json). -> { changed, files: [{ file, from, to }] }: changed when a file's
// value before and after differ, an added or removed line included.
export function secureVersionChange(diffText) {
	const per = new Map();
	let file = null;
	const valueOf = (line) => {
		const kv = new RegExp(`^\\s*${SECURE_VERSION_KEY}\\s*=\\s*"?([^"\\s]*)"?\\s*$`).exec(line);
		if (kv) return kv[1];
		const json = /^\s*"BOOTLOADER_APP_SECURE_VERSION"\s*:\s*"?(\d+)"?\s*,?\s*$/.exec(line);
		if (json) return json[1];
		const unset = new RegExp(`^\\s*#\\s*${SECURE_VERSION_KEY} is not set`).exec(line);
		return unset ? '' : null;
	};
	for (const line of String(diffText ?? '').split(/\r?\n/)) {
		const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
		if (head) {
			file = head[2];
			continue;
		}
		const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
		if (plus) {
			if (plus[1] !== '/dev/null') file = plus[1];
			continue;
		}
		if (/^--- /.test(line)) continue;
		if (!file || !/^sdkconfig/i.test(path.posix.basename(file))) continue;
		const sign = line[0];
		if (sign !== '+' && sign !== '-') continue;
		const v = valueOf(line.slice(1));
		if (v === null) continue;
		const e = per.get(file) ?? { file, from: null, to: null };
		if (sign === '-') e.from = v;
		else e.to = v;
		per.set(file, e);
	}
	const files = [...per.values()].filter((e) => e.from !== e.to);
	return { changed: files.length > 0, files };
}

// The same, read from git: the change from the merge base of `base` to `head` in every sdkconfig* file. -> the object above, or
// { changed: null, unknown: reason } when git cannot say (no such base here).
export function secureVersionFromGit(root, base, head = 'HEAD') {
	try {
		const diff = execFileSync(
			'git',
			['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', `${base}...${head}`, '--', ':(glob)**/sdkconfig*'],
			{
				cwd: root,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		return secureVersionChange(diff);
	} catch (e) {
		return { changed: null, files: [], unknown: String(e?.stderr || e?.message || e).split('\n')[0] };
	}
}

// ---- SBOM ----
// The JSON report of `esp-idf-sbom check --format json` (esp-idf-sbom 1.5: report version 3): `records`, one per package and CVE,
// whose `vulnerable` is YES (the check exits 1), MAYBE (a person decides), EXCLUDED (a VEX statement, an sbom.yml cve-exclude-list
// or Espressif's excluded list says it does not apply), NO or SKIPPED. The table it prints without --format is for people and is
// not read here.
export function parseSbomReport(text) {
	const t = String(text ?? '');
	const at = t.indexOf('{');
	if (at < 0) throw new Error('the SBOM report is not JSON: run esp-idf-sbom check with --format json');
	let j;
	try {
		j = JSON.parse(t.slice(at));
	} catch (e) {
		throw new Error(`the SBOM report is not valid JSON: ${e.message}`);
	}
	if (!j || !Array.isArray(j.records) || typeof j.cves_summary !== 'object')
		throw new Error('the SBOM report has no records and cves_summary: is it the output of esp-idf-sbom check --format json?');
	const pick = (status) =>
		j.records
			.filter((r) => r?.vulnerable === status)
			.map((r) => ({
				cve: String(r.cve_id ?? ''),
				package: String(r.pkg_name ?? ''),
				version: String(r.pkg_version ?? ''),
				severity: String(r.cvss_base_severity || 'UNKNOWN'),
				...(status === 'EXCLUDED'
					? { reason: String(r.exclude_reason || r.vex_detail || r.vex_justification || r.status || 'no reason given') }
					: {}),
			}));
	const vulnerable = pick('YES');
	const possible = pick('MAYBE');
	const excluded = pick('EXCLUDED');
	const cmdl = String(j.tool?.cmdl ?? '');
	return {
		ok: vulnerable.length === 0,
		vulnerable,
		possible,
		excluded,
		packages: Number(j.cves_summary?.packages_count) || 0,
		tool: `${j.tool?.name ?? 'esp-idf-sbom'} ${j.tool?.version ?? ''}`.trim(),
		vexFiles: vexFilesOf(cmdl),
	};
}

// The VEX files a check was given, from the command line the report keeps (`--vex F`, `--vex=F`).
export function vexFilesOf(cmdl) {
	const words = String(cmdl ?? '').match(/"[^"]*"|\S+/g) ?? [];
	const out = [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i].replace(/^"(.*)"$/, '$1');
		if (w === '--vex' && words[i + 1]) out.push(words[++i].replace(/^"(.*)"$/, '$1'));
		else if (w.startsWith('--vex=')) out.push(w.slice(6));
	}
	return out;
}

// The VEX files a person owns are those the guard keeps every factory role from writing (firmware-guard.mjs VEX_NAME): an OpenVEX or
// CycloneDX VEX document, the sbom.yml manifests whose cve-exclude-list becomes VEX statements, a repository's excluded_cves.yaml.
export const isVexFile = (p) => VEX_NAME.test(path.posix.basename(String(p ?? '').replace(/\\/g, '/')));

// Problems with the VEX files a check used: each must be a file of the repository (the container mounts it at /project), never one
// in the run's scratch folder or outside the worktree, and named as a VEX file, so the guard has kept every run from writing it.
export function vexProblems(vexFiles, { tracked = () => true } = {}) {
	const out = [];
	for (const f of vexFiles) {
		const rel = f.replace(/^\/project\//, '').replace(/^\.\//, '');
		if (rel.startsWith('/') || rel.split('/').includes('..')) out.push(`VEX file ${f} is outside the repository`);
		else if (/^\.dev-?factory\//.test(rel))
			out.push(`VEX file ${f} is in the run's folder: a VEX file is a person's, committed to the repository`);
		else if (!isVexFile(rel))
			out.push(`VEX file ${f} is not named as one (*.openvex.json, *.vex.json, *.vex.cdx.json), so nothing kept a run from writing it`);
		else if (!tracked(rel)) out.push(`VEX file ${f} is not committed to the repository`);
	}
	return out;
}

// ---- The whole check ----
// root: the worktree; files: release.sdkconfig (or null); sbomText: the JSON report (or null); requireSbom: no report is a reason;
// base: the ref the secure version is compared with (or null). -> { ok, findings, groups, sbom, secureVersion, reasons, notes }.
export function releaseCheck({ root, files = null, sbomText = null, requireSbom = false, base = null, tracked } = {}) {
	const findings = [];
	const notes = [];
	const reasons = [];
	const groups = releaseGroups(root, files);
	if (!groups.length) {
		findings.push({
			rule: 'release-config',
			key: 'release.sdkconfig',
			severity: 'High',
			message: `no release configuration found (${DEFAULT_FILES.join(', ')} in a project folder, or release.sdkconfig)`,
			fix: 'commit the release sdkconfig, or name its files in release.sdkconfig',
		});
	}
	for (const g of groups) {
		const merged = {};
		for (const f of g.files) {
			const abs = path.join(root, f);
			if (!fs.existsSync(abs)) {
				findings.push({
					rule: 'release-config',
					key: f,
					severity: 'High',
					message: `${f} is named but missing`,
					fix: 'commit it or fix release.sdkconfig',
					file: f,
				});
				continue;
			}
			Object.assign(merged, parseSdkconfig(fs.readFileSync(abs, 'utf8')));
		}
		const confirms = appConfirms(path.join(root, g.dir));
		for (const f of lintConfig(merged, { confirms })) findings.push({ ...f, file: g.files.at(-1) ?? g.dir });
	}
	const blocking = findings.filter((f) => BLOCKING.has(f.severity));
	for (const f of blocking) reasons.push(`${f.file ? `${f.file}: ` : ''}${f.message}`);
	let sbom = null;
	if (sbomText != null) {
		try {
			sbom = parseSbomReport(sbomText);
			sbom.vexProblems = vexProblems(sbom.vexFiles, { tracked });
			for (const v of sbom.vulnerable) reasons.push(`${v.cve} (${v.severity}) in ${v.package} ${v.version}`.trim());
			reasons.push(...sbom.vexProblems);
			if (sbom.possible.length)
				notes.push(
					`${sbom.possible.length} possible CVE(s) for a person to judge: ${sbom.possible
						.map((v) => v.cve)
						.slice(0, 10)
						.join(', ')}`,
				);
			if (sbom.excluded.length)
				notes.push(
					`${sbom.excluded.length} CVE(s) excluded by VEX or an exclude list: ${sbom.excluded
						.map((v) => `${v.cve} (${v.reason})`)
						.slice(0, 10)
						.join('; ')}`,
				);
		} catch (e) {
			reasons.push(e.message);
		}
	} else if (requireSbom) reasons.push('no SBOM check: record the JSON report of esp-idf-sbom check --format json');
	else notes.push('the SBOM was not checked (no --sbom)');
	const secureVersion = base ? secureVersionFromGit(root, base) : { changed: null, files: [], unknown: 'no base to compare with' };
	if (secureVersion.changed)
		notes.push(
			`the change bumps ${SECURE_VERSION_KEY} (${secureVersion.files.map((f) => `${f.file}: ${f.from ?? 'unset'} -> ${f.to ?? 'unset'}`).join(', ')}): it burns an eFuse bit on every device that installs it, so it needs a person's approval label`,
		);
	return { ok: reasons.length === 0, findings, groups, sbom, secureVersion, reasons, notes };
}

function usage() {
	console.error('usage: release-lint.mjs check [--worktree DIR] [--sdkconfig F]... [--sbom FILE] [--base REF]');
	process.exit(3);
}

export function parseArgs(argv) {
	const o = { sdkconfig: [] };
	const list = [...argv];
	if (list[0] !== 'check') return null;
	for (let i = 1; i < list.length; i++) {
		const a = list[i];
		if (a === '--sdkconfig' && list[i + 1] !== undefined) o.sdkconfig.push(list[++i]);
		else if (['--worktree', '--sbom', '--base'].includes(a) && list[i + 1] !== undefined) o[a.slice(2)] = list[++i];
		else return null;
	}
	return o;
}

// The base a run compares with: origin/<run.json base>, or null outside a run.
function runBase(root) {
	try {
		const b = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'run.json'), 'utf8')).base;
		return typeof b === 'string' && /^[\w./-]+$/.test(b) ? `origin/${b}` : null;
	} catch {
		return null;
	}
}

if (isMain(import.meta.url)) {
	const o = parseArgs(process.argv.slice(2));
	if (!o) usage();
	try {
		const root = path.resolve(o.worktree ?? '.');
		let files = o.sdkconfig.length ? o.sdkconfig : null;
		if (!files) {
			try {
				const { get, load } = await import('./config.mjs');
				const v = get('release.sdkconfig', { config: load(undefined, { from: root }) });
				if (Array.isArray(v) && v.length) files = v;
			} catch {
				/* no readable settings: look for the files */
			}
		}
		const r = releaseCheck({
			root,
			files,
			sbomText: o.sbom ? fs.readFileSync(o.sbom, 'utf8') : null,
			base: o.base ?? runBase(root),
		});
		console.log(JSON.stringify(r));
		process.exit(r.ok ? 0 : 1);
	} catch (e) {
		console.error(`release-lint: ${e.message}`);
		process.exit(2);
	}
}
