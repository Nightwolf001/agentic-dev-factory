// The ESP-IDF release an idf environment really builds with, against the one environment.idf.version pins, and whether
// Espressif still supports that release. A mirror image (environment.idf.image) can carry another release than the pin,
// and a pin that was right when it was written goes out of support while nobody looks: both only show in the doctor.
//
//   idf-support.mjs doctor [--lenient] [--image-present] [--repo DIR]   doctor lines (ok/warn/FAIL <text>) for an idf environment, nothing
//                                                         for another type. --image-present: the doctor found docker and the
//                                                         pinned image, so the image may be inspected. --lenient (before a
//                                                         scheduled pass) makes an out-of-support release a warning.
//
// Where the version comes from, best first: a live toolchain container of this checkout (`idf.py --version` through the exec
// in .dev-factory/env.json, which e2e-env.sh records), else the image's tag, else its org.opencontainers.image.version label.
// No container is started for this: a release that cannot be read is a warning, and `e2e-env.sh verify` checks it again in fw.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { firmwareImage, firmwareProject, firmwareToolchain, get, load, projectConfig } from './config.mjs';
import { isMain } from './is-main.mjs';

// Espressif supports each ESP-IDF major or minor release for about 30 months from its first stable release (the support
// policy in the ESP-IDF docs, "ESP-IDF Versions"); the exact dates below are Espressif's own, copied on 2026-12-10 from the
// RELEASES list of https://dl.espressif.com/dl/esp-idf/idf_versions.js (the data behind the support-period chart of those
// docs): `released` is its start_date and `end` its end_date. They are not computed, because Espressif moves some end dates
// (v4.4 ran a few days past 30 months, v5.0 ended a week before). UPDATE THIS TABLE when Espressif releases a new minor
// version or changes a date: a branch missing here is reported as unknown, never as supported.
export const IDF_RELEASES = {
	4.4: { released: '2022-01-26', end: '2024-07-31' },
	'5.0': { released: '2022-11-29', end: '2025-05-22' },
	5.1: { released: '2023-06-30', end: '2026-01-26' },
	5.2: { released: '2024-02-16', end: '2026-09-11' },
	5.3: { released: '2024-07-25', end: '2027-01-25' },
	5.4: { released: '2025-01-05', end: '2027-07-05' },
	5.5: { released: '2025-07-21', end: '2028-01-21' },
	'6.0': { released: '2026-03-20', end: '2028-09-20' },
};
// how long before the end of support the doctor starts to warn
export const WARN_MONTHS = 6;

const day = (d) => d.toISOString().slice(0, 10);
const addMonths = (iso, n) => {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCMonth(d.getUTCMonth() + n);
	return d;
};

// '5.4.1', 'v5.4' or '5.4.1-dirty' -> '5.4'
export function branchOf(version) {
	const m = /^v?(\d+)\.(\d+)/.exec(String(version ?? ''));
	return m ? `${m[1]}.${m[2]}` : null;
}

// The release in a version string, without the v: '5.4.1', or '5.4.1-dirty' for a build of a changed tree.
export function releaseIn(text) {
	const m = /^v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.+-]+)?)$/.exec(String(text ?? '').trim());
	return m ? m[1] : null;
}

// What `idf.py --version` printed -> the release ('5.4.1'), or null. The same reading as e2e-env.sh's fw_check.
export function parseIdfVersion(out) {
	let got = null;
	for (const line of String(out ?? '').split('\n')) {
		const m = /ESP-IDF v?([0-9][0-9A-Za-z.+-]*)/.exec(line);
		if (m) got = m[1];
	}
	return got;
}

// The pin and the release found are the same when they are equal or the found one is the pin with a suffix after a dash
// (v5.4.1-dirty), as verify reads them. A pin of 5.4 is the v5.4 release, not any 5.4.x.
export function sameRelease(pin, got) {
	const want = String(pin).replace(/^v/, '');
	const have = String(got).replace(/^v/, '');
	return have === want || have.startsWith(`${want}-`);
}

// The newest branch still supported on `now`, to name in the fix.
function newestSupported(now) {
	const live = Object.entries(IDF_RELEASES).filter(([, r]) => new Date(`${r.end}T23:59:59Z`) >= now);
	return live.length ? live[live.length - 1][0] : null;
}

// Espressif's support for the branch of `version` on `now` -> { level, text }.
export function supportStatus(version, now = new Date(), { lenient = false } = {}) {
	const branch = branchOf(version);
	const r = branch && IDF_RELEASES[branch];
	if (!r)
		return {
			level: 'warn',
			text: `ESP-IDF v${branch ?? version} is not in the factory's table of release dates (scripts/idf-support.mjs): its end of support is not checked`,
		};
	const end = new Date(`${r.end}T23:59:59Z`);
	const newest = newestSupported(now);
	const move = newest && newest !== branch ? `: move environment.idf.version to a supported release such as the newest v${newest}.x` : '';
	if (now > end)
		return {
			level: lenient ? 'warn' : 'fail',
			text: `ESP-IDF v${branch} (environment.idf.version ${version}) is out of support since ${r.end}: Espressif no longer fixes bugs or security issues in it${move}`,
		};
	if (now >= addMonths(r.end, -WARN_MONTHS))
		return { level: 'warn', text: `ESP-IDF v${branch} (environment.idf.version ${version}) leaves Espressif's support on ${r.end}${move}` };
	return { level: 'ok', text: `ESP-IDF v${branch} is supported by Espressif until ${r.end}` };
}

// docker, with a short wait: the doctor must not hang on an engine that stopped answering
function dockerOut(args, run) {
	try {
		return run('docker', args);
	} catch {
		return null;
	}
}
const defaultRun = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });

// The release the toolchain has -> { release, from } or { problem }.
//   image: the pinned image (present on this machine when imagePresent); repo: the checkout whose .dev-factory/env.json may
//   name a live fw container; run(cmd, args) -> stdout, throwing on failure (injectable for tests).
export function actualRelease({ image, imagePresent, repo, project = null, run = defaultRun }) {
	const envFile = path.join(repo, '.dev-factory', 'env.json');
	let rec = null;
	try {
		rec = JSON.parse(fs.readFileSync(envFile, 'utf8'));
	} catch {
		rec = null;
	}
	// a firmware project of a mixed repository: its own service's record, under env.json's firmware
	if (project) rec = rec?.firmware && typeof rec.firmware === 'object' ? rec.firmware[project] ?? null : null;
	if ((rec?.toolchain ?? rec?.type) === 'idf' && typeof rec.exec === 'string' && rec.exec) {
		// the exec e2e-env.sh wrote (shell-quoted by it) with the entrypoint that puts idf.py on PATH
		let out = null;
		try {
			out = run('bash', ['-c', `${rec.exec} idf.py --version </dev/null 2>&1`]);
		} catch {
			out = null;
		}
		const got = out && parseIdfVersion(out);
		if (got) return { release: got, from: 'idf.py --version in the running fw container' };
	}
	if (!imagePresent) return { problem: `the toolchain image ${image} is not here to read its release from` };
	const name = image.slice(image.lastIndexOf('/') + 1);
	const at = name.indexOf('@');
	const colon = name.lastIndexOf(':');
	const tag = at === -1 && colon > 0 ? name.slice(colon + 1) : null;
	const fromTag = releaseIn(tag);
	if (fromTag) return { release: fromTag, from: `the tag of ${image}` };
	const label = dockerOut(['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.version"}}', image], run);
	const fromLabel = releaseIn(label && label.trim() !== '<no value>' ? label : '');
	if (fromLabel) return { release: fromLabel, from: `the org.opencontainers.image.version label of ${image}` };
	return {
		problem: `the release in ${image} cannot be read without starting it (its tag is not a version and it has no org.opencontainers.image.version label); e2e-env.sh verify checks it with idf.py --version`,
	};
}

// All doctor lines for an idf environment.
export function doctorLines({ config, repo, project = null, imagePresent = false, lenient = false, now = new Date(), run = defaultRun }) {
	// idf, and qemu or wokwi on the idf image: the same pinned release
	if (firmwareToolchain(config) !== 'idf') return [];
	const pin = get('environment.idf.version', { config });
	const fw = firmwareImage(config);
	// a missing or malformed pin is config validate's FAIL already
	if (fw.problem || !pin) return [];
	const lines = [supportStatus(pin, now, { lenient })];
	const found = actualRelease({ image: fw.image, imagePresent, repo, project, run });
	if (found.problem) lines.push({ level: 'warn', text: `ESP-IDF release not checked against environment.idf.version ${pin}: ${found.problem}` });
	else if (sameRelease(pin, found.release))
		lines.push({ level: 'ok', text: `ESP-IDF v${found.release} (${found.from}) matches environment.idf.version ${pin}` });
	else
		lines.push({
			level: 'fail',
			text: `ESP-IDF v${found.release} (${found.from}) is not the v${String(pin).replace(/^v/, '')} environment.idf.version pins: builds would use another toolchain than the repository says; set environment.idf.image to an image of v${String(pin).replace(/^v/, '')}, or change the pin`,
		});
	return lines;
}

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd !== 'doctor') {
		console.error('usage: idf-support.mjs doctor [--lenient] [--image-present] [--repo DIR] [--project DIR]');
		process.exit(3);
	}
	const at = rest.indexOf('--repo');
	const repo = at !== -1 && rest[at + 1] ? path.resolve(rest[at + 1]) : process.cwd();
	// --project: one firmware project of a mixed repository, its pin and image read as that project sees them
	let config = load(undefined, { from: repo });
	const pAt = rest.indexOf('--project');
	const project = pAt !== -1 ? firmwareProject(config, rest[pAt + 1] ?? '') : null;
	if (pAt !== -1 && !project) {
		console.error(`idf-support: not a firmware project of environment.firmware: ${rest[pAt + 1] ?? ''}`);
		process.exit(1);
	}
	if (project) config = projectConfig(config, project);
	for (const l of doctorLines({
		config,
		repo,
		project: project?.dir ?? null,
		imagePresent: rest.includes('--image-present'),
		lenient: rest.includes('--lenient'),
	}))
		console.log(`${{ ok: 'ok   ', warn: 'warn ', fail: 'FAIL ' }[l.level]} ${l.text}`);
}
