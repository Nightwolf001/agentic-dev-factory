// Which walk a task needs: in the browser (web), on a simulator or emulator (device), of its firmware in the toolchain container
// (sim), or of its firmware on a dev board of the bench (hil), with the reason, so the environment step, QA and the run record agree
// on it.
//
//   lane.mjs resolve --worktree W --text-file F [--labels-file L] [--record]
//        prints {"lane": "hil"|"sim"|"device"|"web", "reason": "...", "lanes": [...]}. `lanes` is every walk the task needs, in
//        LANE_ORDER, and `lane` is its first. With --record, lane, laneReason and lanes go into the worktree's run.json.
//
// Firmware comes first, in either mobile.lane mode, because it is read from files and cases alone and says nothing for a
// repository without firmware:
//   -  a firmware environment.type (idf, pio, qemu, wokwi): always sim and nothing else. The toolchain container is the only environment such a
//      repository starts, so there is no browser or device to walk. environment.type hil: always hil and nothing else, the same
//      container with a board of the bench claimed for the task; a firmware change in any other repository is sim, never hil, as
//      only a hil environment claims a board.
//   -  otherwise the task needs sim when a QA case is a `.fw.md` case, when a touched file matches the firmware globs (the firmware
//      QA profile's firmwareGlobs, the same list qa.mjs uses to refuse worker evidence, so the lane and QA never disagree on what a
//      firmware change is), or on a fresh run when the text names such a file that the repository has (or whose top folder it
//      has). A documentation file under firmware/ counts, as it does for qa.mjs; QA then marks the run not applicable with
//      --profile firmware.
//   -  a mixed diff: the files that are neither firmware nor in the web or mobile noBehaviourGlobs (documentation, tests,
//      formatting), and the cases that are not `.fw.md`, are classified by the rule below as a second walk. Firmware plus a web page
//      is ["sim", "web"]; firmware plus the mobile app is ["sim", "device"] (with classify, or with a hint in hints mode);
//      firmware plus a README at the root is ["sim"].
//
// The rest is the rule the lane always had. With mobile.appDir unset the answer is web. mobile.lane `hints` (the default): a
// mobile.hints entry in the labels or the text means device. `classify` takes the first signal that decides:
//   1. the task's QA cases (.devfactory/qa/cases/<KEY>/, dev-factory/qa/cases/<KEY>/): a Maestro flow (appId, launchApp) is
//      device; a Playwright case (.spec.ts, goto, openLink, url:) is web; api, worker and fw cases say nothing
//   2. the touched files (the branch's diff from origin/<base> on a resume): all under mobile.appDir is device, none is web, a mix
//      says nothing. On a fresh run the paths the text names (textFiles) can only say device (all under mobile.appDir): a text
//      that names docs/login.md says nothing about the lane
//   3. the text and labels: a hint counts unless not, no, without or except comes within the five words before it; "web only"
//      in the text is web
//   4. otherwise web
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FIRMWARE_GLOBS, firmwareGlobsFor, fwCaseProject, globToRegExp, noBehaviourGlobsFor } from '../bin/qa.mjs';
import { FIRMWARE_TYPES, firmwareProjects, get, load, touchedFirmwareProjects } from './config.mjs';
import { isMain } from './is-main.mjs';
import { pathsIn } from './stack-lib.mjs';

// The walks in the order a task that needs several takes them, and the order `lane` is picked from. The firmware walks lead: while
// the diff touches firmware, qa.mjs accepts no worker evidence for any case, so the firmware cases are the walk that cannot be stood
// in for. hil, on a real board under its lock, comes before sim, in the container alone, as it is the stronger evidence.
export const LANE_ORDER = ['hil', 'sim', 'device', 'web'];
const inOrder = (lanes) => LANE_ORDER.filter((l) => lanes.includes(l));

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a hint as whole words: a hyphen may join it to the next word (iOS-only, Android-specific) or stand for its space (mobile-app)
const hintRe = (h) => new RegExp(`(?<!\\w)${escape(h).trim().replace(/\s+/g, '[\\s-]+')}(?!\\w)`, 'gi');
const NEGATION = /^(not|no|without|except)$/i;

function hintIn(where, hint) {
	for (const t of where) if (hintRe(hint).test(t)) return true;
	return false;
}

// A hint in the text that no negation within the five words before it takes back
function positiveHint(text, hint) {
	for (const m of String(text ?? '').matchAll(hintRe(hint))) {
		const before = text
			.slice(0, m.index)
			.split(/[^\w'-]+/)
			.filter(Boolean)
			.slice(-5);
		if (!before.some((w) => NEGATION.test(w))) return true;
	}
	return false;
}

const MAESTRO = /^\s*appId\s*:|^\s*-\s*launchApp\b/m;
const WEB_CASE = /\b(?:goto|openLink)\b|^\s*url\s*:/m;

function caseSignal(cases) {
	const list = Array.isArray(cases) ? cases : [];
	const device = list.find((c) => /\.ya?ml$/i.test(c.name) && MAESTRO.test(c.text ?? ''));
	if (device) return { lane: 'device', reason: `QA case ${device.name} is a Maestro flow (appId or launchApp)` };
	const web = list.find((c) => /\.spec\.[cm]?[jt]s$/i.test(c.name) || (!/\.(?:api|worker|fw)\.md$/i.test(c.name) && WEB_CASE.test(c.text ?? '')));
	if (web) return { lane: 'web', reason: `QA case ${web.name} is a browser walk` };
	return null;
}

function fileSignal(files, appDir, { what = 'the touched files are', none = 'no touched file is', deviceOnly = false } = {}) {
	const list = (Array.isArray(files) ? files : []).map((f) => String(f).replace(/^\.\//, '')).filter(Boolean);
	if (!list.length) return null;
	const dir = String(appDir).replace(/^\.\//, '').replace(/\/+$/, '');
	const under = list.filter((f) => f === dir || f.startsWith(`${dir}/`));
	const shown = (xs) => xs.slice(0, 3).join(', ') + (xs.length > 3 ? ', …' : '');
	if (under.length === list.length) return { lane: 'device', reason: `${what} all under ${dir} (${shown(list)})` };
	if (under.length === 0 && !deviceOnly) return { lane: 'web', reason: `${none} under ${dir} (${shown(list)})` };
	return null;
}

function classifyRest({ text = '', labels = [], cases = [], files = [], textFiles = [], cfg } = {}) {
	const appDir = cfg ? get('mobile.appDir', { config: cfg }) : null;
	if (!appDir) return { lane: 'web', reason: 'no mobile.appDir' };
	const hints = (cfg ? get('mobile.hints', { config: cfg }) : null) ?? [];
	const mode = (cfg ? get('mobile.lane', { config: cfg }) : null) ?? 'hints';
	const labelList = (Array.isArray(labels) ? labels : []).map(String);
	if (mode !== 'classify') {
		for (const h of hints) {
			if (hintIn(labelList, h)) return { lane: 'device', reason: `hint "${h}" in the labels` };
			if (hintIn([String(text ?? '')], h)) return { lane: 'device', reason: `hint "${h}" in the text` };
		}
		return { lane: 'web', reason: 'no mobile.hints entry in the labels or text' };
	}
	const fromCases = caseSignal(cases);
	if (fromCases) return fromCases;
	const fromFiles = fileSignal(files, appDir) ?? fileSignal(textFiles, appDir, { what: 'the paths the text names are', deviceOnly: true });
	if (fromFiles) return fromFiles;
	if (/(?<![\w-])web[- ]only(?![\w-])/i.test(String(text ?? ''))) return { lane: 'web', reason: 'text says web only' };
	for (const h of hints) {
		if (hintIn(labelList, h)) return { lane: 'device', reason: `label names "${h}"` };
		if (positiveHint(String(text ?? ''), h)) return { lane: 'device', reason: `text names "${h}"` };
	}
	return { lane: 'web', reason: 'no device signal' };
}

const cleanPaths = (list) => (Array.isArray(list) ? list : []).map((f) => String(f).replace(/^\.\//, '')).filter(Boolean);
const matcher = (globs) => {
	const res = (Array.isArray(globs) ? globs : []).map(globToRegExp);
	return (f) => res.some((re) => re.test(f));
};
const listed = (xs) => xs.slice(0, 3).join(', ') + (xs.length > 3 ? ', …' : '');
// the documentation, tests and formatting rules of the web and mobile profiles: a change to them alone needs no second walk
const defaultNoBehaviour = () => [...new Set([...noBehaviourGlobsFor(null, 'web'), ...noBehaviourGlobsFor(null, 'mobile')])];

// The lane of a firmware change, and the one place a firmware change picks it: on the board a hil environment (or a hil project of
// environment.firmware) claims, else the simulated walk in the toolchain container.
function firmwareLane(reason, type) {
	return { lane: type === 'hil' ? 'hil' : 'sim', reason };
}

// The globs that make a file one of a firmware project's: its folder, everything under it, and its own paths
export const projectGlobs = (cfg) => firmwareProjects(cfg).flatMap((p) => [p.dir, `${p.dir}/**`, ...p.paths]);

// What firmware the task touches, as a sim lane with its reason, or null
function firmwareSignal({ cases, files, textFiles, isFirmware }) {
	const fwCase = cases.find((c) => /\.fw\.md$/i.test(c.name));
	if (fwCase) return firmwareLane(`QA case ${fwCase.name} is a firmware case`);
	const touched = files.filter(isFirmware);
	if (touched.length) return firmwareLane(`the touched files include firmware (${listed(touched)})`);
	const named = files.length ? [] : textFiles.filter(isFirmware);
	if (named.length) return firmwareLane(`the text names firmware files (${listed(named)})`);
	return null;
}

export function classifyLane({
	text = '',
	labels = [],
	cases = [],
	files = [],
	textFiles = [],
	cfg,
	firmwareGlobs = FIRMWARE_GLOBS,
	noBehaviourGlobs = defaultNoBehaviour(),
} = {}) {
	const type = cfg ? get('environment.type', { config: cfg }) : null;
	if (FIRMWARE_TYPES.includes(type)) {
		const r = firmwareLane(
			type === 'hil'
				? 'environment.type hil runs the firmware on a dev board of the bench, the only environment this repository starts'
				: `environment.type ${type} is a firmware toolchain, the only environment this repository starts`,
			type,
		);
		return { ...r, lanes: [r.lane] };
	}
	// a mixed repository (environment.firmware): each project's folder and paths are firmware too, beside the firmware globs
	const declared = cfg ? firmwareProjects(cfg) : [];
	const allGlobs = declared.length ? [...new Set([...firmwareGlobs, ...projectGlobs(cfg)])] : firmwareGlobs;
	const isFirmware = matcher(allGlobs);
	const caseList = Array.isArray(cases) ? cases : [];
	const fileList = cleanPaths(files);
	const namedList = cleanPaths(textFiles);
	let fw = firmwareSignal({ cases: caseList, files: fileList, textFiles: namedList, isFirmware });
	// which projects the task touches (the diff on a resume, else the paths the text names, and the projects its fw cases name),
	// and the firmware files no project holds: the environment step starts the toolchain of each project and blocks the rest
	let projectInfo = {};
	if (declared.length) {
		const noBehaviourFw = matcher(noBehaviourGlobs);
		const t = touchedFirmwareProjects(cfg, fileList.length ? fileList : namedList, { isFirmware, toRegExp: globToRegExp });
		const fromCases = caseList
			.filter((c) => /\.fw\.md$/i.test(c.name))
			.map((c) => fwCaseProject(c.text) ?? (declared.length === 1 ? declared[0].dir : null))
			.filter((d) => d && declared.some((p) => p.dir === d));
		const dirs = declared.map((p) => p.dir).filter((d) => t.projects.includes(d) || fromCases.includes(d));
		projectInfo = { firmwareProjects: dirs, firmwareOutside: t.outside.filter((f) => !noBehaviourFw(f)) };
		if (fw) {
			const hil = declared.find((p) => p.type === 'hil' && dirs.includes(p.dir));
			fw = firmwareLane(dirs.length ? `${fw.reason}, in ${dirs.join(', ')}` : fw.reason, hil ? 'hil' : null);
		}
	}
	if (!fw) {
		const r = classifyRest({ text, labels, cases: caseList, files: fileList, textFiles: namedList, cfg });
		return { ...r, lanes: [r.lane], ...projectInfo };
	}
	// a mixed task: what is left once the firmware and the files that change no behaviour are taken out decides a second walk
	const noBehaviour = matcher(noBehaviourGlobs);
	const restCases = caseList.filter((c) => !/\.fw\.md$/i.test(c.name));
	const restFiles = fileList.filter((f) => !isFirmware(f) && !noBehaviour(f));
	const restNamed = fileList.length ? [] : namedList.filter((f) => !isFirmware(f) && !noBehaviour(f));
	if (!restFiles.length && !restNamed.length && !caseSignal(restCases)) return { ...fw, lanes: [fw.lane], ...projectInfo };
	const other = classifyRest({ text, labels, cases: restCases, files: restFiles, textFiles: restNamed, cfg });
	const lanes = inOrder([fw.lane, other.lane]);
	return { lane: lanes[0], reason: `${fw.reason}; also ${other.lane}: ${other.reason}`, lanes, ...projectInfo };
}

// The file names in a text that the firmware globs match: the paths pathsIn finds, and bare names such as sdkconfig.defaults or
// platformio.ini, which name a firmware file without a folder
export function firmwareNamesIn(text, globs = FIRMWARE_GLOBS) {
	const isFirmware = matcher(globs);
	const words = (String(text ?? '').match(/[\w./-]+/g) ?? []).map((w) => w.replace(/^\.\//, '').replace(/[.]+$/, ''));
	return [...new Set([...pathsIn(text), ...words])].filter((w) => w && isFirmware(w));
}

// A firmware file a text names counts only when the repository has it, or has the top folder of its path (a new file in an
// existing firmware folder): a web repository's ticket that mentions sdkconfig in passing is not a firmware change.
function inRepo(worktree, file) {
	const top = file.includes('/') ? file.split('/')[0] : file;
	return fs.existsSync(path.join(worktree, file)) || fs.existsSync(path.join(worktree, top));
}

const readJson = (file) => {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
};

// The case files of the task, from the project folder and the vendored folder, read as text
function readCases(worktree, key) {
	if (!key || !/^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/.test(key)) return [];
	const out = [];
	for (const dir of [path.join(worktree, '.devfactory', 'qa', 'cases', key), path.join(worktree, 'dev-factory', 'qa', 'cases', key)]) {
		let names = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names.sort())
			try {
				out.push({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') });
			} catch {
				/* a folder or an unreadable file */
			}
	}
	return out;
}

// The branch's own changes on a resume: the files changed since origin/<base>; none (a fresh run, no base) gives []
function branchFiles(worktree, base) {
	if (!base) return [];
	const r = spawnSync('git', ['-C', worktree, 'diff', '--name-only', '--end-of-options', `origin/${base}...HEAD`], { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.split('\n').filter((l) => l.trim()) : [];
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	if (argv[0] !== 'resolve' || !val('worktree') || !val('text-file')) {
		console.error('usage: lane.mjs resolve --worktree W --text-file F [--labels-file L] [--record]');
		process.exit(3);
	}
	try {
		const worktree = path.resolve(val('worktree'));
		const file = path.join(worktree, '.dev-factory', 'run.json');
		const run = readJson(file);
		const text = fs.readFileSync(val('text-file'), 'utf8');
		const labels = val('labels-file')
			? fs
					.readFileSync(val('labels-file'), 'utf8')
					.split('\n')
					.map((l) => l.trim())
					.filter(Boolean)
			: [];
		const touched = branchFiles(worktree, run?.base);
		// the repository's own QA profiles name its firmware and its files that change no behaviour, as they do for qa.mjs
		const cfg = load(undefined, { from: worktree });
		const firmwareGlobs = firmwareGlobsFor(worktree);
		const named = firmwareNamesIn(text, [...firmwareGlobs, ...projectGlobs(cfg)]);
		const notHere = named.filter((f) => !inRepo(worktree, f));
		const r = classifyLane({
			text,
			labels,
			cases: readCases(worktree, run?.key),
			files: touched,
			textFiles: touched.length ? [] : [...new Set([...pathsIn(text), ...named])].filter((f) => !notHere.includes(f)),
			cfg,
			firmwareGlobs,
			noBehaviourGlobs: [...new Set([...noBehaviourGlobsFor(worktree, 'web'), ...noBehaviourGlobsFor(worktree, 'mobile')])],
		});
		if (argv.includes('--record') && run) {
			// written beside and renamed over: a hook reading run.json meanwhile sees the old file or the new one, never half of it
			const tmp = `${file}.${process.pid}.tmp`;
			const projects = r.firmwareProjects ? { firmwareProjects: r.firmwareProjects, firmwareOutside: r.firmwareOutside } : {};
			fs.writeFileSync(tmp, JSON.stringify({ ...run, lane: r.lane, laneReason: r.reason, lanes: r.lanes, ...projects }) + '\n');
			fs.renameSync(tmp, file);
		}
		console.log(JSON.stringify(r));
	} catch (e) {
		console.error(`lane: ${e.message}`);
		process.exit(1);
	}
}
