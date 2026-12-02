// Whether a task is walked on a device (the mobile lane) or in the browser, with the reason, so the environment step and the run
// record agree on it.
//
//   lane.mjs resolve --worktree W --text-file F [--labels-file L] [--record]
//        prints {"lane": "device"|"web", "reason": "..."}. With --record, lane and laneReason go into the worktree's run.json.
//
// With mobile.appDir unset the answer is always web. mobile.lane `hints` (the default) is the rule the factory always had: a
// mobile.hints entry in the labels or the text means device. `classify` takes the first signal that decides:
//   1. the task's QA cases (.devfactory/qa/cases/<KEY>/, dev-factory/qa/cases/<KEY>/): a Maestro flow (appId, launchApp) is
//      device; a Playwright case (.spec.ts, goto, openLink, url:) is web; api and worker cases say nothing
//   2. the touched files (the branch's diff from origin/<base> on a resume): all under mobile.appDir is device, none is web, a mix
//      says nothing. On a fresh run the paths the text names (textFiles) can only say device (all under mobile.appDir): a text
//      that names docs/login.md says nothing about the lane
//   3. the text and labels: a hint counts unless not, no, without or except comes within the five words before it; "web only"
//      in the text is web
//   4. otherwise web
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { pathsIn } from './stack-lib.mjs';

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
	const web = list.find((c) => /\.spec\.[cm]?[jt]s$/i.test(c.name) || (!/\.(?:api|worker)\.md$/i.test(c.name) && WEB_CASE.test(c.text ?? '')));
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

export function classifyLane({ text = '', labels = [], cases = [], files = [], textFiles = [], cfg } = {}) {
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
		const r = classifyLane({
			text,
			labels,
			cases: readCases(worktree, run?.key),
			files: touched,
			textFiles: touched.length ? [] : pathsIn(text),
			cfg: load(),
		});
		if (argv.includes('--record') && run) {
			// written beside and renamed over: a hook reading run.json meanwhile sees the old file or the new one, never half of it
			const tmp = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify({ ...run, lane: r.lane, laneReason: r.reason }) + '\n');
			fs.renameSync(tmp, file);
		}
		console.log(JSON.stringify(r));
	} catch (e) {
		console.error(`lane: ${e.message}`);
		process.exit(1);
	}
}
