#!/usr/bin/env node
// QA manifest CLI. Zero dependencies. The model walks a case through MCP; this tool is the only
// thing that turns that walk into a verdict, and it refuses anything that is not fresh evidence
// for this run at this commit.
//
//   qa.mjs start   --key KEY --profile web|mobile|service|firmware [--lane hil]   refused (exit 4) once the ticket's failed runs pass caps.maxQaFixAttempts,
//                                                        or once one failure (same case, same normalised assertion) is in 3 runs.
//                                                        --lane hil: the flasher's walk on a board, which spends the fix budget like
//                                                        any run but is never the run a PR is verified on (the builder's is)
//                                                        refused in the flasher's capture walk for the debugger (run.json hilMode
//                                                        capture), which records no QA run
//   qa.mjs record  --run N --case SLUG --status pass|fail --assertion TEXT [--screenshot FILE] [--video FILE] [--log FILE] [--kind worker --evidence-file FILE] [--step N]
//                  [--serial FILE [--exit-code N]] [--junit FILE]   a fw case: the serial log judged against its Expect and Fail lines
//                  and the crash signatures (exit 124 or 42 is a timeout) and qa.firmware.heapMinFreeBytes, and the JUnit XML pytest-embedded wrote
//                  [--size FILE]   idf.py size --diff output judged against qa.firmware.sizeBudget (verify requires one when the budget is set)
//                  [--project DIR] a mixed repository (environment.firmware): the firmware project of the fw case, when its front matter
//                  (`project: <folder>`) does not name it; its evidence is judged by that project's budget and heap limit, and verify
//                  wants a size check of each touched ESP-IDF project whose budget is set
//                  [--backtrace FILE] [--coredump FILE]   decoded crash evidence for a failed fw case; never passes one
//                  a serial log where the bench failed before the firmware ran (scripts/flash-verdict.mjs benchProblem) is refused
//   qa.mjs probe   --run N --case SLUG --url URL [--method GET] [--header 'Name: value']... [--body-file F | --body TEXT] [--expect-status 200] [--step N]   send an API request, keep the answer as evidence
//   qa.mjs done    --run N
//   qa.mjs bench   --run N   with qa.bench on: time each probe and case of the run against the same steps at the merge base
//                            (a run there, in this worktree); a step over qa.benchThreshold and 200 ms slower is a regression,
//                            shown in the QA report, never a failure. `done` does it itself when qa.bench is on
//   qa.mjs retries --key KEY [--since ISO]   {pass, total}: failed runs since the pass start (run.json passStartedAt, else startedAt) and in all
//   qa.mjs mark-na --key KEY --profile web|mobile|service|firmware --reason TEXT   only when every changed file is documentation, a test or a formatting rule (noBehaviourGlobs)
//   qa.mjs verify  --head SHA (--key KEY | --run N) [--require-review true]   --key finds the run made at that head, or the not-applicable record
//          [--title T | --title-file F]          refuse when the PR title starts with [WIP] (a draft of a blocked task)
//   qa.mjs build-ready   exit 0 only when .dev-factory/build.done is a hand-off the stop gate accepts; prints one JSON line {ready, head|problems}
//   qa.mjs show    --run N
//   qa.mjs review record --axis spec|standards|data|infra|security|firmware|hardware|peer --head SHA --summary TEXT --findings JSON   only as the reviewer
//                                                run.json names for that axis; peer only in the recheck stage, after find and verify
//   qa.mjs review skip --axis peer --head SHA --reason TEXT   the scheduler's record that the peer step did not run (its prompts could
//                                                not be read); refused to every factory agent by the guard
//   qa.mjs review status [--head SHA]
//   qa.mjs review stage --stage find|verify --head SHA --findings JSON   the peer step's first two stages (review.peer), only as the
//                                                peer reviewer run.json names for that stage; once per commit, verify after find
//   qa.mjs review run --head SHA -- CMD ARG...   run one claim's command for the peer step (verify and recheck stages): no shell, in the
//                                                worktree, under the reviewer's shell rules, with a time limit; logs command, exit code
//                                                and a redacted tail in .dev-factory/review/peer/<head>-runs.json
//   qa.mjs debug open --trigger triage|unstick|validate --command CMD [--output-file F]
//   qa.mjs debug run --id N -- CMD...      run one command under the debugger shell rules
//   qa.mjs debug record --id N --loop CMD --root-cause TEXT --evidence JSON --fix-plan TEXT [--validation-plan TEXT]
//   qa.mjs debug request-capture --id N --case SLUG [--case SLUG...] --reason TEXT [--app DIR]   ask the scheduler for a capture of
//                                          existing .fw.md cases on the board (environment.type hil only, at most debug.maxCaptureRequests a
//                                          round); the flasher walks them in capture mode and the debugger resumes round N with the logs
//   qa.mjs debug status | debug block --reason TEXT
//   qa.mjs ticket lint --file F [--strict true]   exit 1 and list what the issue description lacks
//          [--criteria-file C]                   accept docs/plans/<KEY>/criteria.md (ASSUMED: and QUESTIONS:) in place of the
//                                                description's criteria; refused unless tasks.missingCriteria is propose or assume
//   qa.mjs ticket criteria --file C [--confirm-label L]   {assumed, questions, complete, decisions}: a criteria file parsed (items
//                                                cut to fit), with the run.json decisions the assume path records
//   qa.mjs ticket base --file F                   {"base": "<branch>"} from a "Base branch:" line, or null
//   qa.mjs ticket blocked-by --file F             {"blockedBy": ["KEY", ...]} from a "Blocked by" line or section
//   qa.mjs ticket areas --file F                  {"areas": [...]} from an "Areas:" line: component folders, docs/agents/ feature docs, new:<area>
//   qa.mjs ticket remote --file F                 {"remote": {"env", "account"}} from a "Remote-QA:" line, or null
//   qa.mjs learnings check --key KEY [--body-file F]   require and validate .dev-factory/learnings.md (short, scoped; it goes into the PR body)
//   qa.mjs promote check               only the Learned rules section of existing AGENTS.md files or indexed docs/agents/ feature
//                                       docs may differ from the base, and the repository's own docs check passes
//   qa.mjs docs check                  {ok, command}: the repository's docs check on the worktree (improvement.docsCheck, a docs:check
//                                      script, or the project-architecture checker when agents-standard.json is there), chosen
//                                      from the base branch; exit 1 with its output when it fails
//   qa.mjs promote audit [--ref R]     {"stale": [...]} learned rules at R (default HEAD) whose named paths are all gone
//   qa.mjs scrub --file F     fail when F holds emails, phone numbers, tokens or long identifiers
//   qa.mjs size --file F [--project DIR]   {ok, deltas, over, reasons, budget}: an idf.py size --diff report judged against qa.firmware.sizeBudget
//                                          (or that firmware project's budget)
//   qa.mjs release record --sbom FILE   the firmware release check at HEAD (the sdkconfig security lint, the esp-idf-sbom JSON report,
//                  the secure version against the base), kept in .dev-factory/qa/release/<head>.json; the builder's, or outside a run
//   qa.mjs release status [--head SHA]  {head, recorded, ok, reasons, secureVersion}; exit 1 when no passing check is recorded there
//
//   every command also accepts --worktree DIR; an agent run by a pass always passes it (several agents can be bound at once). Without it the cwd's run.json, then the one worktree a factory agent is bound to, then the git root decides which tree is read; with agents bound to two or more worktrees it stops and asks for --worktree
//
// Exit codes: 0 ok, 1 refused or failed, 2 needs_own_case (no case authored for the ticket).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as debugLib from '../scripts/debug-lib.mjs';
import { cleanDir, firmwareProjects, firmwareToolchain, get as getSetting, load as loadConfig, projectConfig } from '../scripts/config.mjs';
import { globToRegExp, readSealed, stillSealed } from '../scripts/env-build-files.mjs';
import { isMain } from '../scripts/is-main.mjs';
import { LEGACY_FILES, PROJECT_FILES, ensureProjectDir } from '../scripts/project-dir.mjs';
import { ProbeError, probe as sendProbe } from '../scripts/probe-lib.mjs';
import { redactText } from '../scripts/scrub-lib.mjs';
import { learningRequired, lintLearnings, parseLearnings } from '../scripts/learnings-lib.mjs';
import { checkPromotion, isAgentsFile, isFeatureDoc, staleRules } from '../scripts/promote-lib.mjs';
import { criteriaFrom, lintTicket, parseAreas, parseCriteria, parseRemoteQa } from '../scripts/ticket-lib.mjs';
import { normaliseRef, parseBlockedBy } from '../scripts/sources/common.mjs';
import { parseBase, validName } from '../scripts/worktree.mjs';
import { scrubFindings } from '../scripts/scrub-lib.mjs';
import { workRoot } from '../scripts/run-context.mjs';
import { stateDir as machineStateDir } from '../scripts/state-env.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';
import { benchProblem } from '../scripts/flash-verdict.mjs';
import { junitResults } from '../scripts/coverage-lib.mjs';
import { SECURE_VERSION_KEY, releaseCheck, secureVersionFromGit } from '../scripts/release-lint.mjs';

export const MIN_ASSERTION_CHARS = 8;
export const MIN_IMAGE_BYTES = 1024;
export const MIN_VIDEO_BYTES = 1024;
export const MTIME_TOLERANCE_MS = 2000;
// The ref a run's diff is measured against: DF_BASE_REF, else the base branch recorded in run.json, else origin/develop.
export function baseFor(root) {
	if (process.env.DF_BASE_REF) return process.env.DF_BASE_REF;
	try {
		const base = JSON.parse(fs.readFileSync(path.join(root, '.dev-factory', 'run.json'), 'utf8')).base;
		if (validName(base)) return `origin/${base}`;
	} catch {
		/* no run.json: not a factory run */
	}
	return 'origin/develop';
}

export class QaError extends Error {
	constructor(message, code = 1) {
		super(message);
		this.code = code;
	}
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// What a walk or a review judged is the ticket's own change against its base. When the base is merged into the branch the
// head moves but that change does not, so a verdict made before the merge still holds. The change is hashed as hunks with one line of
// context, without line numbers or blob ids, which are what a merge of unrelated base work shifts. The context line keeps a hunk's
// place: the same lines moved elsewhere in a file are a different change.
export function diffHash(root, head, base) {
	try {
		const raw = execFileSync('git', ['diff', '--no-ext-diff', '--binary', '--no-renames', '-U1', `${base}...${head}`], {
			cwd: root,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			maxBuffer: 512 << 20,
		});
		const text = raw
			.split('\n')
			.filter((l) => !l.startsWith('index '))
			.map((l) => (l.startsWith('@@') ? '@@' : l))
			.join('\n');
		return createHash('sha256').update(text).digest('hex');
	} catch {
		return null;
	}
}

// Whether a record made at `fromHead` (with the change hash it recorded) still stands at `head`: the head is a descendant of
// it and the change is the same.
export function carried(root, { head: fromHead, diffHash: fromHash }, head, base) {
	if (!fromHash || !fromHead || !head) return false;
	try {
		execFileSync('git', ['merge-base', '--is-ancestor', fromHead, head], { cwd: root, stdio: 'ignore' });
	} catch {
		return false;
	}
	return diffHash(root, head, base) === fromHash;
}

export function repoRoot(cwd = process.cwd()) {
	return git(cwd, 'rev-parse', '--show-toplevel');
}

const stateDir = (root) => path.join(root, '.dev-factory', 'qa');
const manifestPath = (root, run) => path.join(stateDir(root), `run-${run}.json`);
const naPath = (root, key) => path.join(stateDir(root), `na-${key}.json`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
};

// Untracked and modified files count, except the factory's own run state, the per-repository `.devfactory/` folder (a builder's
// scratch QA cases are never uncommitted work; the legacy `.factory/qa/cases/` is committed, so it is not exempt) and the build
// files the environment step rewrote (sealed by content hash: a ticket's own edit to one still counts).
export function dirtyFiles(root) {
	// not trimmed: the first line of a porcelain listing starts with a space when the file is modified and unstaged
	const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	const sealed = readSealed(root);
	return out
		.split('\n')
		.filter(Boolean)
		.map((l) => l.slice(3))
		.filter((f) => !f.startsWith('.dev-factory/') && !f.startsWith('.devfactory/') && !stillSealed(root, f, sealed));
}

function nextRun(root) {
	const dir = stateDir(root);
	if (!fs.existsSync(dir)) return 1;
	const nums = fs
		.readdirSync(dir)
		.map((f) => /^run-(\d+)\.json$/.exec(f))
		.filter(Boolean)
		.map((m) => Number(m[1]));
	return nums.length ? Math.max(...nums) + 1 : 1;
}

function loadRun(root, run) {
	const file = manifestPath(root, run);
	if (!fs.existsSync(file)) throw new QaError(`no run ${run}`);
	return readJson(file);
}

// QA cases are scratch work in the repository under test, not in the plugin and not in git: a run is bound to their content by
// sha256 digests (see caseDigests), not by a commit. A repository that still keeps them committed under `.factory/qa/cases/` is
// read as before.
export const CASES_DIR = path.normalize(PROJECT_FILES.cases);
export const LEGACY_CASES_DIR = path.normalize(LEGACY_FILES.cases);

// What kind of case a file is: a screen walked in a browser or on a device (ui), a request and its answer (api), a job and
// what it did (worker), or firmware run in the toolchain container and what its serial log and tests showed (fw). A pass needs
// evidence of its own kind: an image, a probe, the worker's output, or a serial log or JUnit report.
export const CASE_KINDS = ['ui', 'api', 'worker', 'fw'];
const CASE_FILE = [
	['api', /\.api\.md$/],
	['worker', /\.worker\.md$/],
	['fw', /\.fw\.md$/],
	['ui', /\.(ya?ml|spec\.ts)$/],
];

// The case files directly inside one folder: [{ file, slug, kind }], sorted by slug.
function caseFilesIn(dir) {
	let names;
	try {
		names = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return names
		.filter((d) => d.isFile())
		.map((d) => {
			const f = d.name;
			const hit = CASE_FILE.find(([, re]) => re.test(f));
			return hit ? { file: f, slug: f.replace(hit[0] === 'ui' ? /\.(ya?ml|spec\.ts)$/ : /\.md$/, ''), kind: hit[0] } : null;
		})
		.filter(Boolean)
		.sort((x, y) => x.slug.localeCompare(y.slug));
}

// Where the cases of a ticket are, relative to the root: the new folder when it holds any case file for the key, else the legacy
// folder when that does, else the new folder (where the builder is about to write them).
export function casesDirFor(root, key) {
	if (caseFilesIn(path.join(root, CASES_DIR, key)).length) return CASES_DIR;
	if (caseFilesIn(path.join(root, LEGACY_CASES_DIR, key)).length) return LEGACY_CASES_DIR;
	return CASES_DIR;
}

export function listCaseFiles(root, key) {
	return caseFilesIn(path.join(root, casesDirFor(root, key), key)).map(({ slug, kind }) => ({ slug, kind }));
}

// sha256 of every case file of the key in one folder: { "<path relative to the root, with />": "<hex>" }. With slugs, only the
// files of those cases (a run's scope, see caseScope).
export function caseDigests(root, key, casesDir = casesDirFor(root, key), slugs = null) {
	const out = {};
	for (const { file, slug } of caseFilesIn(path.join(root, casesDir, key))) {
		if (slugs && !slugs.includes(slug)) continue;
		const rel = path.join(casesDir, key, file);
		out[rel.split(path.sep).join('/')] = sha256(path.join(root, rel));
	}
	return out;
}

// The paths whose content differs between the digests a run recorded and the folder now: changed, added or missing.
function casesChanged(root, key, recorded, casesDir, slugs = null) {
	const now = caseDigests(root, key, casesDir, slugs);
	return [...new Set([...Object.keys(recorded), ...Object.keys(now)])].filter((p) => recorded[p] !== now[p]).sort();
}

// A run cannot outlive its cases. A manifest written before digests were recorded has none and is accepted as it always was.
// One with digests but no folder name was made when the cases were still committed under the legacy folder; judging it against
// whatever folder holds cases now could switch it to another set.
function checkCases(root, m) {
	if (!m.caseDigests) return;
	// a run with a scope (a hil task's walk split between the builder and the flasher) is judged on its own cases only, so taking a
	// case out of the other walk does not make this one stale
	const changed = casesChanged(root, m.key, m.caseDigests, m.casesDir ?? LEGACY_CASES_DIR, Array.isArray(m.scope) ? m.scope : null);
	if (changed.length)
		throw new QaError(
			`cases_changed: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? `, and ${changed.length - 5} more` : ''} (the cases are not what this run walked; start a new run)`,
		);
}

export const listCases = (root, key) => listCaseFiles(root, key).map((c) => c.slug);

// ---- The scope of a run: which of a task's cases one walk covers ----
// A task whose firmware runs on a board (environment.type hil, or the hil project of environment.firmware) is walked twice: the
// flasher walks the board cases on the bench (start --lane hil) and the builder walks everything else in the container (host cases,
// --target linux, and the cases of the other firmware projects, ui, api and worker cases). Each run holds and closes on its own
// cases, and verify requires every case of the folder to have passed in one of the two runs at the head.
//
// caseScope({ root, key, lane = null, cfg, lanes }) -> string[] | null
//   null: no split, the run covers every case of the folder (a repository with no hil project, or a builder run on a task whose
//         lanes in run.json do not include hil), exactly as before.
//   string[]: the slugs the run covers, sorted; may be empty. lane 'hil': the fw cases of the hil project whose target is not linux
//         (a case names its project with `project: <folder>` front matter, else the one firmware project there is; its target with
//         `--target <t>` or a `target: <t>` line; one that names none is a board case). lane null: every other case.
//   cfg is the merged config (loaded from root when undefined; null means none); lanes is the task's lanes (read from
//   .dev-factory/run.json when undefined; consulted for a builder run only).
export const isLinuxTarget = (text) => /--target[ \t=]+[`'"]?linux\b/i.test(text) || /^\s*(?:[-*]\s+)?`?target`?\s*:\s*[`'"]?linux\b/im.test(text);

function hilProjectOf(cfg) {
	if (!cfg) return null;
	if (cfg.environment?.type === 'hil') return { whole: true };
	let projects = [];
	try {
		projects = firmwareProjects(cfg);
	} catch {
		return null;
	}
	const hil = projects.find((p) => p.type === 'hil');
	return hil ? { dir: hil.dir, only: projects.length === 1 } : null;
}

export function caseScope({ root, key, lane = null, cfg, lanes } = {}) {
	if (cfg === undefined)
		try {
			cfg = loadConfig(undefined, { from: root });
		} catch {
			cfg = null;
		}
	const hil = hilProjectOf(cfg);
	if (!hil) return null;
	if (lane !== 'hil') {
		if (lanes === undefined) {
			const r = runJson(root);
			lanes = Array.isArray(r?.lanes) ? r.lanes : r?.lane ? [r.lane] : null;
		}
		if (Array.isArray(lanes) && !lanes.includes('hil')) return null;
	}
	const dir = path.join(root, casesDirFor(root, key), key);
	const onBoard = ({ file, kind }) => {
		if (kind !== 'fw') return false;
		let text = '';
		try {
			text = fs.readFileSync(path.join(dir, file), 'utf8');
		} catch {
			/* unreadable: judged by its name alone */
		}
		if (!hil.whole) {
			const project = fwCaseProject(text) ?? (hil.only ? hil.dir : null);
			if (project !== hil.dir) return false;
		}
		return !isLinuxTarget(text);
	};
	return caseFilesIn(dir)
		.filter((c) => onBoard(c) === (lane === 'hil'))
		.map((c) => c.slug);
}

// { ui: { total, passed, failed }, api: ..., worker: ... } for the kinds that are present
export function caseSummary(cases) {
	const out = {};
	for (const c of cases) {
		const k = (out[c.kind ?? 'ui'] ??= { total: 0, passed: 0, failed: 0 });
		k.total++;
		if (c.status === 'pass') k.passed++;
		if (c.status === 'fail') k.failed++;
	}
	return out;
}

// How many runs of this ticket found a failure: closed as a fail, or left open with a case recorded as failed. The second kind is
// the usual one, because after a failed case the builder fixes the code or the case and starts a new run, and the old run can then
// never be closed (HEAD moved, or its cases changed). Each such run is followed by one fix attempt, so this is also the number of
// fix attempts the next run would be checking. A run file that cannot be read is skipped: it is no evidence of a failure, and a
// corrupt file must not stop every later start.
// `since` (an ISO time) counts only the runs started at or after it.
function failedRunCount(root, key, since = null) {
	const dir = stateDir(root);
	if (!fs.existsSync(dir)) return 0;
	const from = since == null ? null : Date.parse(since);
	let failed = 0;
	for (const f of fs.readdirSync(dir).filter((name) => /^run-\d+\.json$/.test(name))) {
		let m;
		try {
			m = readJson(path.join(dir, f));
		} catch {
			continue;
		}
		if (m?.key !== key) continue;
		if (Number.isFinite(from) && !(Date.parse(m.startedAt) >= from)) continue;
		if (m.verdict === 'fail' || (Array.isArray(m.cases) && m.cases.some((c) => c?.status === 'fail'))) failed++;
	}
	return failed;
}

// How the ticket is spending its QA fix budget: the failed runs since `since` (the start of this pass) and in all. The budget itself
// is per worktree and runs across passes: a fresh budget each pass would let a failing ticket retry forever, and the repeated-failure
// fingerprint relies on the count carrying over. Without `since` every run counts as this pass's.
export function qaRetries({ root, key, since = null }) {
	return { pass: failedRunCount(root, key, since), total: failedRunCount(root, key) };
}

// The start of the pass now working in the tree: the later of run.json passStartedAt (written on a resume) and startedAt (the
// claim), so a fresh claim on a reused worktree is not dated by a resume of an earlier run.
export function passStart(root) {
	try {
		const run = readJson(path.join(root, '.dev-factory', 'run.json'));
		const times = [run.passStartedAt, run.startedAt].filter((t) => Number.isFinite(Date.parse(t)));
		return times.sort((x, y) => Date.parse(y) - Date.parse(x))[0] ?? null;
	} catch {
		return null;
	}
}

// A failing case's fingerprint: its slug and its assertion with what changes from run to run taken out (ids of 7 or more hex characters with
// a digit in them, runs of digits such as ports and times, quotes, letter case and spacing), so the same failure seen again is recognised.
export function failureFingerprint(slug, assertion) {
	const normalised = String(assertion ?? '')
		.toLowerCase()
		.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, '#')
		.replace(/\d+/g, '#')
		.replace(/["'`]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return createHash('sha256').update(`${slug}\n${normalised}`).digest('hex');
}

// How many runs of this ticket failed with each fingerprint. Only failures recorded with a fingerprint count: a run written before
// fingerprints existed is left out, so an upgrade never stops a ticket on failures nobody counted then. -> Map<fingerprint, {slug, runs}>
function repeatedFailures(root, key) {
	const out = new Map();
	const dir = stateDir(root);
	if (!fs.existsSync(dir)) return out;
	// a resume (the scheduler writes run.json qaSince when it takes the run up again, after a person cleared a block) starts the count
	// again: the runs before it stay on record, and only later ones count
	const since = Date.parse(runJson(root)?.qaSince);
	for (const f of fs.readdirSync(dir).filter((name) => /^run-\d+\.json$/.test(name))) {
		let m;
		try {
			m = readJson(path.join(dir, f));
		} catch {
			continue;
		}
		if (m?.key !== key || !Array.isArray(m.cases)) continue;
		if (Number.isFinite(since) && !(Date.parse(m.startedAt) >= since)) continue;
		const fps = new Set(
			m.cases.filter((c) => c?.status === 'fail' && typeof c.fingerprint === 'string').map((c) => `${c.fingerprint} ${c.slug}`),
		);
		for (const both of fps) {
			const [fp, slug] = both.split(' ');
			const had = out.get(fp) ?? { slug, runs: 0 };
			had.runs++;
			out.set(fp, had);
		}
	}
	return out;
}

export const MAX_SAME_FAILURE_RUNS = 3;
const repeatsMessage = (slug, runs) =>
	`QA failure repeats: ${slug} failed the same way in ${runs} runs; write .dev-factory/blocked.json with a reason starting "QA failure repeats" naming the case, the assertion and the evidence, and a decision saying what a person should look at (fixing the same thing again is not working)`;

const SHIPPED_CONFIG = fileURLToPath(new URL('../config.json', import.meta.url));

// caps.maxQaFixAttempts as start may use it: a non-negative integer. Anything else (-1 refused even the first walk, "five" turned the
// budget off) is replaced by the shipped default, and the person is told on stderr.
export function fixBudget(value, warn = (m) => process.stderr.write(m)) {
	if (Number.isInteger(value) && value >= 0) return value;
	let fallback = 3;
	try {
		const shipped = loadConfig(SHIPPED_CONFIG).caps?.maxQaFixAttempts;
		if (Number.isInteger(shipped) && shipped >= 0) fallback = shipped;
	} catch {
		/* the constant above */
	}
	warn(`qa: caps.maxQaFixAttempts is ${JSON.stringify(value) ?? 'unset'}, not a non-negative integer; using the shipped default ${fallback}.\n`);
	return fallback;
}

// maxFixAttempts is caps.maxQaFixAttempts: the first walk is free, then that many fixes may be walked. Past it the builder must
// block for a person, so a ticket QA keeps failing cannot spend the whole pass.
export function start({ root, key, profile, maxFixAttempts = null, lane = null }) {
	if (!key || !profile) throw new QaError('start needs --key and --profile');
	if (lane != null && lane !== 'hil') throw new QaError("--lane is hil (the flasher's walk on a board) or left out");
	if (lane === 'hil' && profile !== 'firmware') throw new QaError('a hil walk runs under --profile firmware');
	// a capture for the debugger is evidence for its round, not QA of the task: it starts no run, so it spends no fix budget
	const own = runJson(root);
	if (own?.role === 'flasher' && own.hilMode === 'capture')
		throw new QaError(
			'this is a capture walk for the debugger (run.json hilMode capture): it records no QA run and spends no fix budget; walk the requested cases with flasher.mjs case, then close it with flasher.mjs verdict',
		);
	const profiles = knownProfiles(root);
	if (!profiles.includes(profile))
		throw new QaError(`profile ${profile} is not in the QA profiles (${profiles.join(', ')}); a repository adds one in its .devfactory/qa.yaml`);
	if (maxFixAttempts != null) {
		const failed = failedRunCount(root, key);
		if (failed > maxFixAttempts)
			throw new QaError(
				`QA fix budget spent: ${failed} failed QA run(s) for ${key} (closed as a fail, or left open with a failed case) and caps.maxQaFixAttempts is ${maxFixAttempts}. Do not start another run: write .dev-factory/blocked.json with a reason starting "QA fix budget spent" and naming the case, step and evidence of the last failure, and a decision saying that a person grants more attempts by raising caps.maxQaFixAttempts or by clearing this ticket's old runs (.dev-factory/qa/run-*.json); the count is per worktree.`,
				4,
			);
	}
	// the same failure, seen in three runs, is not fixed by a fourth: a person looks at it (independent of the fix budget above)
	for (const { slug, runs } of repeatedFailures(root, key).values())
		if (runs >= MAX_SAME_FAILURE_RUNS) throw new QaError(repeatsMessage(slug, runs), 4);
	const dirty = dirtyFiles(root);
	if (dirty.length) throw new QaError(`working tree is not clean (commit first): ${dirty.slice(0, 5).join(', ')}`);
	ensureProjectDir(root); // the folder the cases are written in keeps itself out of git, whoever made it
	const casesDir = casesDirFor(root, key);
	const all = listCaseFiles(root, key);
	if (!all.length) throw new QaError(`needs_own_case: no case authored under ${PROJECT_FILES.cases}/${key}/`, 2);
	// a hil task's walk is split between the builder and the flasher: this run holds only the cases it can walk (see caseScope)
	const scope = caseScope({ root, key, lane });
	const cases = scope ? all.filter((c) => scope.includes(c.slug)) : all;
	const run = nextRun(root);
	const envFile = path.join(root, '.dev-factory', 'env.json');
	const manifest = {
		run,
		key,
		profile,
		head: git(root, 'rev-parse', 'HEAD'),
		diffHash: diffHash(root, 'HEAD', baseFor(root)),
		startedAt: new Date().toISOString(),
		env: fs.existsSync(envFile) ? readJson(envFile) : null,
		cases: cases.map(({ slug, kind }) => ({ slug, kind, status: null })),
		casesDir: casesDir.split(path.sep).join('/'),
		caseDigests: caseDigests(root, key, casesDir, scope),
		evidence: [],
		verdict: null,
		...(lane ? { lane } : {}),
		...(scope ? { scope } : {}),
	};
	writeJson(manifestPath(root, run), manifest);
	return manifest;
}

const isImage = (buf) =>
	(buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
	(buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff);

// A recorded assertion must describe this walk, never lean on another one.
// (`#3b82f6` is a colour and `previous page` a button; what is refused is a pointer to another run, walk or result)
const CITES_OTHER_RUN =
	/\b(run|walk|case|attempt)\s*#?\d+|(^|[\s(])#\d{1,3}(?![0-9a-f])|\bprevious(ly)?\s+(run|walk|pass|attempt|result|screenshot|evidence|verdict)|\bpreviously\b|same commit|already passed|as before/i;

// A video is recognised by what the file starts with, not by its name: an MP4 or QuickTime file has `ftyp` at byte 4, a WebM
// or Matroska file starts with the EBML header.
const isVideo = (buf) =>
	buf.length > 12 && (buf.subarray(4, 8).toString('latin1') === 'ftyp' || buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])));

export const MAX_LOG_BYTES = 8 * 1024;
export const MIN_WORKER_EVIDENCE_CHARS = 32;
// evidence a pass can rest on, by type; a video or a log only supports one
export const PASSING_EVIDENCE = ['image', 'probe', 'worker', 'serial', 'junit'];
// ...and which of them a case of each kind can rest on: a screen is shown by a picture, a request by its answer, a job by its
// output, firmware by what it printed on its serial port or by the tests that ran on it (a picture of a terminal shows neither)
const PROOF_FOR = { ui: ['image'], api: ['image', 'probe'], worker: ['image', 'worker'], fw: ['serial', 'junit'] };

// ---- Firmware: serial logs and JUnit reports ----
// A change to these files changes what runs on the device, so a worker case (any text file, a build log included) cannot stand in
// for running it: worker evidence and worker passes are refused while the diff touches one. The firmware profile's firmwareGlobs
// (or the active profile's own) replace the list; a profiles file that names none keeps this one, so leaving the setting out of a
// repository's qa.yaml never opens the gap.
export const FIRMWARE_GLOBS = ['firmware/**', '**/sdkconfig*', '**/platformio.ini', '**/partitions.csv'];
// What a crashed or crash-looping ESP32 prints. Each fails a serial log whatever the case expects: a panic (Guru Meditation, with
// its Backtrace), a failed assert or abort, a halted CPU, and more than one boot banner, which is the chip resetting again (one
// `rst:0x1 (POWERON_RESET)` line is the normal first boot).
export const CRASH_SIGNATURES = [
	['Guru Meditation', /Guru Meditation/],
	['abort()', /\babort\(\)/],
	['Backtrace', /\bBacktrace\b/],
	['CPU halted', /CPU halted/],
];
const RESET_LINE = /\brst:0x[0-9a-f]+/i;
// The exit status of the capture that means it ran out of time rather than failed: 124 from timeout(1), 42 from wokwi-cli. A
// transcript holding pytest-embedded's expect timeout means the same.
export const TIMEOUT_EXIT_CODES = { 124: 'timeout', 42: 'wokwi-cli' };
const TIMEOUT_TEXT = /pexpect\.exceptions\.TIMEOUT/;
export const MAX_SERIAL_READ_BYTES = 16 * 1024 * 1024;
export const MAX_SERIAL_KEEP_BYTES = 32 * 1024;
export const MAX_JUNIT_BYTES = 1024 * 1024;

// The lines a fw case names under `## Expect` (each must appear in the serial log) and `## Fail` (none may), one per list item,
// matched as a literal piece of a line; backticks around an item are taken off. `## Heap` may hold one item,
// `not measured: <reason>`, for a case whose capture cannot report the heap (the linux target has no ESP heap): `heapOff` is the reason.
// The firmware project a fw case belongs to in a mixed repository (environment.firmware): `project: <folder>` in a front matter
// block (--- lines) at the top of the case, else null.
export function fwCaseProject(text) {
	const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(String(text ?? ''));
	if (!m) return null;
	const line = /^project:\s*["']?([^"'#\r\n]+?)["']?\s*(#.*)?$/m.exec(m[1]);
	return line ? cleanDir(line[1].trim()) || null : null;
}

// The firmware projects of a mixed repository as QA judges them: each with its toolchain and its own size budget and heap limit
// (the project's qa block over qa.firmware). Empty for any other repository, which keeps the one budget and limit it always had.
export function qaFirmwareProjects(config) {
	return firmwareProjects(config ?? {}).map((p) => {
		const own = projectConfig(config, p);
		return {
			dir: p.dir,
			type: p.type,
			paths: p.paths,
			toolchain: firmwareToolchain(own),
			sizeBudget: own.qa?.firmware?.sizeBudget ?? null,
			heapMinFree: own.qa?.firmware?.heapMinFreeBytes ?? null,
		};
	});
}
const inProject = (file, p) => file === p.dir || file.startsWith(`${p.dir}/`) || (p.paths ?? []).some((g) => globToRegExp(g).test(file));

export function fwCaseLines(text) {
	const out = { expect: [], fail: [], heapOff: null };
	let into = null;
	for (const line of String(text).split('\n')) {
		const h = /^#{1,6}\s+(.+?)\s*$/.exec(line);
		if (h) {
			const t = h[1].toLowerCase();
			into = ['expect', 'fail', 'heap'].includes(t) ? t : null;
			continue;
		}
		const item = into && /^\s*[-*]\s+(.+?)\s*$/.exec(line);
		if (!item) continue;
		const v = item[1].replace(/^`(.+)`$/, '$1');
		if (into === 'heap') {
			const off = /^not measured:\s*(.+)$/i.exec(v.trim());
			if (off && off[1].trim().length >= MIN_HEAP_OFF_CHARS) out.heapOff = off[1].trim();
		} else if (v.trim()) out[into].push(v);
	}
	return out;
}

// ---- Firmware heap: the lowest free heap a capture reports ----
// ESP-IDF prints no heap line of its own, so the firmware (or its pytest-embedded test) prints this marker with the value of
// esp_get_minimum_free_heap_size(), the lowest free heap since boot; the smallest marker in a capture is its reading. A Wokwi run
// that monitors the heap (wokwi-cli --heap-min-free, which wokwi-run.mjs passes) prints its own samples and summary, and those
// count too. The judge reads text only, so a serial log from QEMU, Wokwi or a board on the bench is judged the same way.
export const HEAP_MARKER = 'DF_HEAP_MIN_FREE';
const HEAP_MARKER_LINE = new RegExp(`\\b${HEAP_MARKER}=(\\d+)\\b`);
// wokwi-cli's sample line `[heap esp] 8.000s free=348944 min=347916` and its failure `free heap 348944 dropped below 350000 bytes`:
// Wokwi fails a run on the sampled free heap, so `free=` is what is judged, the same figure the simulator judges.
const WOKWI_HEAP_SAMPLE = /\[heap [^\]]*\][^\n]*?\bfree=(\d+)/;
const WOKWI_HEAP_BELOW = /free heap (\d+) dropped below (\d+) bytes/;
export const MIN_HEAP_OFF_CHARS = 8;

// -> { lowest, source: 'marker'|'wokwi', readings } or null when the capture reports no heap figure.
export function heapReading(text) {
	const marker = [];
	const wokwi = [];
	for (const l of String(text).split(/\r?\n/)) {
		const m = HEAP_MARKER_LINE.exec(l);
		if (m) marker.push(Number(m[1]));
		const w = WOKWI_HEAP_SAMPLE.exec(l) ?? WOKWI_HEAP_BELOW.exec(l);
		if (w) wokwi.push(Number(w[1]));
	}
	const all = [...marker, ...wokwi];
	if (!all.length) return null;
	return { lowest: Math.min(...all), source: marker.length ? 'marker' : 'wokwi', readings: all.length };
}

// The verdict of one serial log: pass, fail or timeout, with the reasons. A crash or a forbidden line fails it even when the capture
// also ran out of time (it is the more precise answer); a timeout is never a pass; an expected line that is missing fails it.
// With `heapMinFree` (qa.firmware.heapMinFreeBytes) the capture must also report the heap: a reading below it fails, and none at
// all fails as a missing heap marker (a Wokwi server without heap monitoring passes the run with only a warning, so silence is no
// answer). `heapOff` is the case's reason for not measuring it.
export function serialVerdict(text, { expect = [], fail = [], exitCode = null, heapMinFree = null, heapOff = null } = {}) {
	const lines = String(text).split(/\r?\n/);
	const reasons = [];
	const crashes = [];
	for (const [name, re] of CRASH_SIGNATURES) {
		const hit = lines.find((l) => re.test(l));
		if (hit) crashes.push({ signature: name, line: hit.trim().slice(0, 200) });
	}
	const resets = lines.filter((l) => RESET_LINE.test(l));
	if (resets.length > 1)
		crashes.push({ signature: 'repeated rst:', line: `${resets.length} boot lines, the last: ${resets.at(-1).trim().slice(0, 160)}` });
	for (const c of crashes) reasons.push(`crash signature ${c.signature}: ${c.line}`);
	const forbidden = fail.filter((f) => lines.some((l) => l.includes(f)));
	for (const f of forbidden) reasons.push(`forbidden line seen: ${f}`);
	const heapOn = Number.isInteger(heapMinFree) && !heapOff;
	const heap = heapOn ? heapReading(text) : null;
	if (heap && heap.lowest < heapMinFree)
		reasons.push(
			`heap below the limit: the lowest free heap is ${heap.lowest} bytes (${heap.source === 'marker' ? HEAP_MARKER : 'wokwi-cli heap monitor'}), under qa.firmware.heapMinFreeBytes ${heapMinFree}`,
		);
	const missing = expect.filter((e) => !lines.some((l) => l.includes(e)));
	const timedOut = (exitCode != null && Object.hasOwn(TIMEOUT_EXIT_CODES, String(exitCode))) || lines.some((l) => TIMEOUT_TEXT.test(l));
	let verdict = 'pass';
	if (reasons.length) verdict = 'fail';
	else if (timedOut) {
		verdict = 'timeout';
		reasons.push(
			exitCode != null && Object.hasOwn(TIMEOUT_EXIT_CODES, String(exitCode))
				? `the capture ran out of time (exit ${exitCode}, ${TIMEOUT_EXIT_CODES[exitCode]})`
				: 'the capture ran out of time (pytest-embedded expect timeout)',
		);
	}
	if (missing.length) {
		if (verdict === 'pass') verdict = 'fail';
		for (const e of missing) reasons.push(`expected line missing: ${e}`);
	}
	if (heapOn && !heap) {
		if (verdict === 'pass') verdict = 'fail';
		reasons.push(
			`missing heap marker: qa.firmware.heapMinFreeBytes is ${heapMinFree} and the capture reports no heap (print ${HEAP_MARKER}=<esp_get_minimum_free_heap_size()>, or run Wokwi through wokwi-run.mjs, which turns its heap monitor on)`,
		);
	}
	if (verdict === 'pass' && exitCode != null && Number(exitCode) !== 0) {
		verdict = 'fail';
		reasons.push(`the capture exited ${exitCode}`);
	}
	return {
		verdict,
		reasons,
		crashes,
		missing,
		forbidden,
		resets: resets.length,
		heap: heapOn ? { lowest: heap?.lowest ?? null, source: heap?.source ?? null, min: heapMinFree } : heapOff ? { off: heapOff } : null,
	};
}

// The newest part of a log, whole lines only, with personal data and secrets replaced. Redacted first (over the newest 64 KB,
// which is bounded work) and cut after, so the file kept is never longer than the cap whatever the replacements did to the length.
function logTail(text, patterns, secrets, cap = MAX_LOG_BYTES) {
	const bytes = (t) => Buffer.byteLength(t);
	let t =
		bytes(text) > 64 * 1024
			? Buffer.from(text)
					.subarray(-64 * 1024)
					.toString('utf8')
			: text;
	t = t.slice(t === text ? 0 : t.indexOf('\n') + 1);
	const red = redactText(t, { extraPatterns: patterns, secrets });
	let out = red.text;
	if (bytes(out) > cap) {
		out = Buffer.from(out).subarray(-cap).toString('utf8');
		out = out.slice(out.indexOf('\n') + 1); // the first line is cut in the middle
	}
	return { text: out, redactions: red.redactions };
}

const evidenceDir = (root, m) => path.join('.dev-factory', 'evidence', m.key, `run-${m.run}`);

function openRun(root, run) {
	const m = loadRun(root, run);
	if (m.verdict) throw new QaError(`run ${run} is already finished (${m.verdict})`);
	if (git(root, 'rev-parse', 'HEAD') !== m.head) throw new QaError('HEAD moved since the run started; start a new run');
	return m;
}

// Copies a file the walk produced into the evidence folder after the checks every kind of capture shares: it exists, is big
// enough, is fresh (made during this run) and is not byte-identical to something already registered.
// A piece of evidence has a file named by its case and step. Writing a second one to the same name would replace the first on disk
// while the manifest kept both hashes, and the run could never be verified.
function claim(m, rel, caseSlug, step) {
	if (m.evidence.some((e) => e.file === rel))
		throw new QaError(
			`step ${step} of case ${caseSlug} already holds evidence of this kind; record the next one with --step ${Number(step) + 1}`,
		);
}

function registerFile({ root, m, caseSlug, step, file, what, minBytes = MIN_IMAGE_BYTES, ext, check }) {
	if (!fs.existsSync(file)) throw new QaError(`${what} not found: ${file}`);
	const st = fs.statSync(file);
	const buf = fs.readFileSync(file);
	if (st.size < minBytes) throw new QaError(`${what} is ${st.size} bytes; at least ${minBytes} required`);
	if (check && !check(buf)) throw new QaError(`${what} is not ${what === 'video' ? 'an MP4, MOV or WebM file' : 'a PNG or JPEG'}`);
	if (st.mtimeMs < Date.parse(m.startedAt) - MTIME_TOLERANCE_MS) throw new QaError(`${what} predates this run; take a fresh one`);
	const hash = sha256(file);
	const dup = m.evidence.find((e) => e.sha256 === hash);
	if (dup) throw new QaError(`${what} bytes already registered for case ${dup.case}; capture the state this case asserts`);
	const rel = path.join(evidenceDir(root, m), `${caseSlug}-${step}.${ext(buf)}`);
	claim(m, rel, caseSlug, step);
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.copyFileSync(file, path.join(root, rel));
	return { case: caseSlug, step, file: rel, sha256: hash, bytes: st.size };
}

// Text kept as evidence (a log tail, a worker's output, a probe): redacted first, so the file on disk is what may be shown.
function registerText({ root, m, caseSlug, step, type, name, text, extra = {} }) {
	const rel = path.join(evidenceDir(root, m), name);
	claim(m, rel, caseSlug, step);
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
	const bytes = Buffer.byteLength(text);
	return { case: caseSlug, step, type, file: rel, sha256: createHash('sha256').update(text).digest('hex'), bytes, ...extra };
}

// A file the walk captured must have been written during this run.
function freshFile(m, file, what) {
	if (!fs.existsSync(file)) throw new QaError(`${what} not found: ${file}`);
	const st = fs.statSync(file);
	if (st.mtimeMs < Date.parse(m.startedAt) - MTIME_TOLERANCE_MS) throw new QaError(`${what} predates this run; capture a fresh one`);
	return st;
}
const notRegistered = (m, text, what) => {
	const hash = createHash('sha256').update(text).digest('hex');
	const dup = m.evidence.find((e) => e.sha256 === hash);
	if (dup) throw new QaError(`${what} already registered for case ${dup.case}; capture what this case ran`);
};

// The serial log of a fw case, judged on the whole capture against the case's Expect and Fail lines and the crash signatures; the
// newest MAX_SERIAL_KEEP_BYTES are kept, redacted, with the verdict and its reasons beside them in the manifest.
function serialEvidence({ root, m, c, caseSlug, step, file, exitCode, patterns, secrets, heapMinFree = null }) {
	const st = freshFile(m, file, 'serial log');
	if (st.size > MAX_SERIAL_READ_BYTES)
		throw new QaError(`serial log is ${st.size} bytes; capture this case's run alone (at most ${MAX_SERIAL_READ_BYTES} bytes)`);
	const text = fs.readFileSync(file, 'utf8');
	if (!text.trim()) throw new QaError('serial log is empty; the capture recorded nothing');
	const caseFile = path.join(root, m.casesDir ?? casesDirFor(root, m.key), m.key, `${caseSlug}.md`);
	const lines = fwCaseLines(fs.existsSync(caseFile) ? fs.readFileSync(caseFile, 'utf8') : '');
	if (!lines.expect.length)
		throw new QaError(`case ${caseSlug} names no line under "## Expect"; a fw case lists at least one line its serial log must show`);
	const v = serialVerdict(text, { ...lines, exitCode: exitCode == null ? null : Number(exitCode), heapMinFree });
	const kept = logTail(text, patterns, secrets, MAX_SERIAL_KEEP_BYTES);
	notRegistered(m, kept.text, 'serial log');
	const red = (t) => redactText(t, { extraPatterns: patterns, secrets }).text;
	const entry = registerText({
		root,
		m,
		caseSlug,
		step,
		type: 'serial',
		name: `${caseSlug}-${step}.serial.txt`,
		text: kept.text,
		extra: {
			ok: v.verdict === 'pass',
			verdict: v.verdict,
			reasons: v.reasons.map(red),
			exitCode: exitCode == null ? null : Number(exitCode),
			redactions: kept.redactions,
			...(v.heap ? { heap: v.heap } : {}),
		},
	});
	// a crash keeps its panic block beside the log, decoded or not: the frames are what a person reads first
	const block = v.crashes.length ? crashBlock(text) : null;
	if (!block) return [entry];
	const keptBlock = keepHead(block.text, patterns, secrets, MAX_BACKTRACE_BYTES);
	return [
		entry,
		registerText({
			root,
			m,
			caseSlug,
			step,
			type: 'backtrace',
			name: `${caseSlug}-${step}.serial-backtrace.txt`,
			text: keptBlock.text,
			extra: { decoded: block.decoded, source: 'serial', redactions: keptBlock.redactions },
		}),
	];
}

// The JUnit XML of a fw case's test run, judged by the same reader as coverage.results junit: a failure or an error fails it, and a
// file that is empty, cut short or not a report is not evidence at all.
function junitEvidence({ root, m, caseSlug, step, file, patterns, secrets }) {
	const st = freshFile(m, file, 'JUnit report');
	if (st.size > MAX_JUNIT_BYTES) throw new QaError(`JUnit report is ${st.size} bytes; at most ${MAX_JUNIT_BYTES} (this case's tests alone)`);
	const text = fs.readFileSync(file, 'utf8');
	const r = junitResults([{ file: path.basename(file), text }]);
	if (!r.files[0]?.evidence) throw new QaError(`JUnit report is not evidence: ${r.note}`);
	const kept = redactText(text, { extraPatterns: patterns, secrets });
	notRegistered(m, kept.text, 'JUnit report');
	return registerText({
		root,
		m,
		caseSlug,
		step,
		type: 'junit',
		name: `${caseSlug}-${step}.junit.xml`,
		text: kept.text,
		extra: { ok: r.passing, totals: r.totals, failing: r.failing, note: r.note, redactions: kept.redactions },
	});
}

// ---- Firmware crash evidence: the backtrace and the core dump ----
// A decoded frame: `0x400d1234: app_main at /project/main/app.c:12`, as addr2line -pfiaC, pytest-embedded and idf.py monitor
// (which prefixes `--- `) print it. A raw `Backtrace: 0x...:0x...` line names addresses only, and an address says nothing to a
// person without the ELF it came from.
export const DECODED_FRAME = /0x[0-9a-f]{8}:\s+\S.*\bat\s+\S+:\d+/i;
const CRASH_START = /Guru Meditation|\babort\(\)|\bBacktrace\b|CPU halted|assert failed|Stack smashing/;
const CRASH_LINE =
	/Guru Meditation|\babort\(\)|\bBacktrace\b|CPU halted|assert failed|Stack smashing|ELF file SHA256|Rebooting|Core\s+\d+ register dump|^\s*[A-Z][A-Z0-9]{1,9}\s*:\s*0x[0-9a-f]{8}/i;
export const MAX_CRASH_LINES = 120;
export const MAX_BACKTRACE_BYTES = 64 * 1024;
export const MAX_COREDUMP_READ_BYTES = 4 * 1024 * 1024;
export const MAX_COREDUMP_KEEP_BYTES = 128 * 1024;
// What espcoredump's info_corefile (idf.py coredump-info) prints: its banner, the crashed task or the current thread.
const COREDUMP_TEXT = /CORE DUMP START|CRASHED TASK|CURRENT THREAD/i;

// The panic block of a serial log: from its first crash line to its last crash or decoded-frame line, at most MAX_CRASH_LINES
// lines, so the frames are kept whole even when the newest 32 KB of the log the serial evidence keeps has scrolled past them.
// -> { text, decoded } or null when the log holds no crash.
export function crashBlock(text) {
	const lines = String(text).split(/\r?\n/);
	const first = lines.findIndex((l) => CRASH_START.test(l));
	if (first < 0) return null;
	let last = first;
	for (let i = first; i < Math.min(lines.length, first + MAX_CRASH_LINES); i++)
		if (CRASH_LINE.test(lines[i]) || DECODED_FRAME.test(lines[i])) last = i;
	const block = lines.slice(first, last + 1);
	return { text: block.join('\n') + '\n', decoded: block.some((l) => DECODED_FRAME.test(l)) };
}

// Keeps the head of a text (a core dump report opens with the crashed task and its frames), whole lines only, redacted first.
function keepHead(text, patterns, secrets, cap) {
	const red = redactText(text, { extraPatterns: patterns, secrets });
	let out = red.text;
	if (Buffer.byteLength(out) > cap) {
		out = Buffer.from(out).subarray(0, cap).toString('utf8');
		out = out.slice(0, out.lastIndexOf('\n') + 1);
	}
	return { text: out, redactions: red.redactions };
}

// A crash file the builder produced: a text file, fresh, not empty, and not bytes of a binary (a raw core dump or an ELF).
function crashText(m, file, what, maxBytes) {
	const st = freshFile(m, file, what);
	if (st.size > maxBytes) throw new QaError(`${what} is ${st.size} bytes; at most ${maxBytes}`);
	const buf = fs.readFileSync(file);
	if (buf.includes(0))
		throw new QaError(
			`${what} is a binary file; record the decoded text (${what === 'core dump' ? 'the output of idf.py coredump-info or esp-coredump info_corefile' : 'addr2line or the monitor decoder'}), never the raw dump`,
		);
	const text = buf.toString('utf8');
	if (!text.trim()) throw new QaError(`${what} is empty`);
	return text;
}

function backtraceEvidence({ root, m, caseSlug, step, file, patterns, secrets }) {
	const text = crashText(m, file, 'backtrace', MAX_BACKTRACE_BYTES);
	if (!text.split(/\r?\n/).some((l) => DECODED_FRAME.test(l)))
		throw new QaError(
			'backtrace holds no decoded frame (`0x400d1234: app_main at main/app.c:12`); decode the addresses against the build ELF in fw first (see the QA skill)',
		);
	const kept = keepHead(text, patterns, secrets, MAX_BACKTRACE_BYTES);
	notRegistered(m, kept.text, 'backtrace');
	return registerText({
		root,
		m,
		caseSlug,
		step,
		type: 'backtrace',
		name: `${caseSlug}-${step}.backtrace.txt`,
		text: kept.text,
		extra: { decoded: true, source: 'file', redactions: kept.redactions },
	});
}

function coredumpEvidence({ root, m, caseSlug, step, file, patterns, secrets }) {
	const text = crashText(m, file, 'core dump', MAX_COREDUMP_READ_BYTES);
	if (!COREDUMP_TEXT.test(text))
		throw new QaError(
			'core dump is not an info_corefile report (no CORE DUMP START, CRASHED TASK or CURRENT THREAD); record what idf.py coredump-info printed',
		);
	const kept = keepHead(text, patterns, secrets, MAX_COREDUMP_KEEP_BYTES);
	notRegistered(m, kept.text, 'core dump');
	return registerText({
		root,
		m,
		caseSlug,
		step,
		type: 'coredump',
		name: `${caseSlug}-${step}.coredump.txt`,
		text: kept.text,
		extra: { decoded: DECODED_FRAME.test(kept.text), redactions: kept.redactions },
	});
}

// ---- Firmware size: the growth of each memory region against qa.firmware.sizeBudget ----
// `idf.py size --diff` reports the growth and has no budget of its own, so the factory judges it. The regions a budget names, and
// the memory types of esp-idf-size that count towards each: every `Flash ...` type (Flash Code, Flash Data) to flash, DRAM to dram,
// IRAM to iram, and DIRAM (the shared RAM of the S3, C3 and later chips) split by section: a section whose name holds `iram`
// (`.iram0.text`) to iram, the rest (`.dram0.data`, `.dram0.bss`) to dram. A DIRAM row without its sections counts to both, which is
// the stricter reading.
export const SIZE_REGIONS = { flash: 'flashBytes', dram: 'dramBytes', iram: 'iramBytes' };
export const MAX_SIZE_READ_BYTES = 32 * 1024 * 1024;
const regionOf = (name) =>
	/^flash\b/i.test(name) ? 'flash' : /^dram\b/i.test(name) ? 'dram' : /^iram\b/i.test(name) ? 'iram' : /^diram\b/i.test(name) ? 'diram' : null;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The memory types of a size report -> [{ name, used, diff, sections: [{ name, diff }] }], from the raw dictionary
// (`--format raw`: memory_types with used and used_diff), json2 (`--format json2`: layout, read when it carries a diff field) or the
// text table (`--format text`, the default: the Used column holds the size and, with --diff, the signed difference after it).
export function parseSizeDiff(text) {
	const t = String(text).trim();
	if (t.startsWith('{')) {
		let j;
		try {
			j = JSON.parse(t);
		} catch (e) {
			throw new QaError(`size report is not valid JSON: ${e.message}`);
		}
		if (j && typeof j.memory_types === 'object' && j.memory_types) {
			if ('project_path_diff' in j && !j.project_path_diff)
				throw new QaError('size report compares the build with nothing: run idf.py size with --diff <the base build map file>');
			const types = Object.entries(j.memory_types).map(([name, v]) => ({
				name,
				used: num(v?.used),
				diff: num(v?.used_diff),
				sections: Object.entries(v?.sections ?? {}).map(([sn, sv]) => ({ name: sn, diff: num(sv?.size_diff) })),
			}));
			if (!types.some((x) => x.diff != null)) throw new QaError('size report has no used_diff: run idf.py size with --diff');
			return { format: 'raw', types };
		}
		if (j && Array.isArray(j.layout)) {
			const diffOf = (v) => num(v?.used_diff) ?? num(v?.diff) ?? num(v?.size_diff);
			const types = j.layout.map((v) => ({
				name: String(v?.name ?? ''),
				used: num(v?.used),
				diff: diffOf(v),
				sections: Object.entries(v?.parts ?? {}).map(([sn, sv]) => ({ name: sn, diff: diffOf(sv) })),
			}));
			if (!types.some((x) => x.diff != null))
				throw new QaError('this json2 report carries no difference: record --format raw (or the text table) of idf.py size --diff');
			return { format: 'json2', types };
		}
		throw new QaError('size report is JSON but neither esp-idf-size raw (memory_types) nor json2 (layout)');
	}
	// the text table: │ DRAM │ 11236   +120 │ 6.22 +0.07 │ ... (rich draws it with box characters, or plain bars)
	const types = [];
	let diffSeen = /CURRENT\s*-\s*REFERENCE/i.test(t);
	for (const line of t.split(/\r?\n/)) {
		const cells = line.split(/[│┃|]/).map((c) => c.trim());
		if (cells.length < 3) continue;
		const [name, usedCell] = cells.slice(1);
		const u = /^(\d+)(?:\s+([+-]?\d+))?$/.exec(usedCell ?? '');
		if (!name || !u) continue;
		const diff = u[2] == null ? null : Number(u[2]);
		if (diff != null) diffSeen = true;
		if (name.startsWith('.')) types.at(-1)?.sections.push({ name, diff });
		else types.push({ name, used: Number(u[1]), diff, sections: [] });
	}
	if (!types.length) throw new QaError('size report is neither esp-idf-size JSON nor its table: record the output of idf.py size --diff');
	if (!diffSeen) throw new QaError('size report has no difference column: run idf.py size with --diff <the base build map file>');
	return { format: 'text', types };
}

// The growth of each region in bytes (null when the report holds no type of it) and the verdict against the budget: a region with a
// budget grows at most that much; a region with a budget the report does not show fails, as nothing proves it stayed inside.
export function judgeSize(parsed, budget = {}) {
	const deltas = { flash: null, dram: null, iram: null };
	const add = (r, v) => {
		if (v == null) return;
		deltas[r] = (deltas[r] ?? 0) + v;
	};
	for (const ty of parsed.types) {
		const r = regionOf(ty.name);
		if (!r) continue;
		if (r !== 'diram') {
			add(r, ty.diff ?? 0);
			continue;
		}
		const secs = ty.sections.filter((x) => x.diff != null);
		if (!secs.length) {
			add('dram', ty.diff ?? 0);
			add('iram', ty.diff ?? 0);
			continue;
		}
		for (const sec of secs) add(/iram/i.test(sec.name) ? 'iram' : 'dram', sec.diff);
	}
	const over = [];
	const reasons = [];
	for (const [r, k] of Object.entries(SIZE_REGIONS)) {
		const limit = budget?.[k];
		if (!Number.isInteger(limit)) continue;
		if (deltas[r] == null) {
			over.push({ region: r, delta: null, budget: limit });
			reasons.push(`${r}: the size report shows no ${r} figure, so qa.firmware.sizeBudget.${k} cannot be checked`);
		} else if (deltas[r] > limit) {
			over.push({ region: r, delta: deltas[r], budget: limit });
			reasons.push(`${r} grew by ${deltas[r]} bytes, over qa.firmware.sizeBudget.${k} ${limit}`);
		}
	}
	return { ok: !over.length, deltas, over, reasons };
}

export const sizeBudgetSet = (budget) => Object.values(SIZE_REGIONS).some((k) => Number.isInteger(budget?.[k]));

// The size report of a fw case's build: parsed and judged, and kept as the figures it was judged on (a raw report runs to
// megabytes of symbols, which nobody reads in a ticket).
function sizeEvidence({ root, m, caseSlug, step, file, budget }) {
	const st = freshFile(m, file, 'size report');
	if (st.size > MAX_SIZE_READ_BYTES) throw new QaError(`size report is ${st.size} bytes; at most ${MAX_SIZE_READ_BYTES}`);
	const parsed = parseSizeDiff(fs.readFileSync(file, 'utf8'));
	const v = judgeSize(parsed, budget);
	const budgetKept = Object.fromEntries(Object.values(SIZE_REGIONS).map((k) => [k, Number.isInteger(budget?.[k]) ? budget[k] : null]));
	const summary = {
		format: parsed.format,
		deltas: v.deltas,
		budget: budgetKept,
		ok: v.ok,
		reasons: v.reasons,
		types: parsed.types.map(({ name, used, diff }) => ({ name, used, diff })),
	};
	const text = JSON.stringify(summary, null, 2) + '\n';
	return registerText({
		root,
		m,
		caseSlug,
		step,
		type: 'size',
		name: `${caseSlug}-${step}.size.json`,
		text,
		extra: { ok: v.ok, verdict: v.ok ? 'pass' : 'fail', deltas: v.deltas, reasons: v.reasons },
	});
}

// ---- Firmware release gates ----
// A release PR (release.label on the task or the PR) is judged before it may be marked ready: its release sdkconfig is linted for the
// security options a shipped device needs, its SBOM is checked for known CVEs, and a change to the app's secure version is named.
// The lint and the secure version are worked out here, from the committed tree; the SBOM report is the JSON the builder's
// `esp-idf-sbom check --format json` wrote in the fw container. The record is per commit, like a review record.
const releaseDir = (root) => path.join(stateDir(root), 'release');
const releaseFile = (root, head) => path.join(releaseDir(root), `${head}.json`);
export const MAX_SBOM_REPORT_BYTES = 16 * 1024 * 1024;

const tracked = (root) => (rel) => {
	try {
		git(root, 'ls-files', '--error-unmatch', '--', rel);
		return true;
	} catch {
		return false;
	}
};

export function releaseRecord({ root, sbomFile, files = null, base = baseFor(root) }) {
	if (!sbomFile) throw new QaError('release record needs --sbom, the JSON report of esp-idf-sbom check --format json');
	if (!fs.existsSync(sbomFile)) throw new QaError(`no SBOM report at ${sbomFile}`);
	const st = fs.statSync(sbomFile);
	if (st.size > MAX_SBOM_REPORT_BYTES) throw new QaError(`the SBOM report is ${st.size} bytes; at most ${MAX_SBOM_REPORT_BYTES}`);
	// the lint reads the files on disk, so they must be the commit the record is for
	const dirty = dirtyFiles(root);
	if (dirty.length) throw new QaError(`working tree is not clean (commit first): ${dirty.slice(0, 5).join(', ')}`);
	const head = git(root, 'rev-parse', 'HEAD');
	const r = releaseCheck({ root, files, sbomText: fs.readFileSync(sbomFile, 'utf8'), requireSbom: true, base, tracked: tracked(root) });
	const rec = {
		head,
		at: new Date().toISOString(),
		ok: r.ok,
		reasons: r.reasons,
		notes: r.notes,
		groups: r.groups,
		findings: r.findings,
		sbom: r.sbom && {
			tool: r.sbom.tool,
			packages: r.sbom.packages,
			vulnerable: r.sbom.vulnerable,
			possible: r.sbom.possible,
			// suppressed CVEs are shown with their reason: a person reviews what the VEX file says
			excluded: r.sbom.excluded,
			vexFiles: r.sbom.vexFiles,
			vexProblems: r.sbom.vexProblems,
		},
		secureVersion: r.secureVersion,
	};
	fs.mkdirSync(releaseDir(root), { recursive: true });
	writeJson(releaseFile(root, head), rec);
	return rec;
}

// The release check recorded at head (a full sha or a prefix of one), or null.
export function releaseAt(root, head) {
	if (!head) return null;
	let full = head;
	try {
		full = git(root, 'rev-parse', '--verify', `${head}^{commit}`);
	} catch {
		/* not a commit here: look for the prefix as written */
	}
	const f = releaseFile(root, full);
	if (fs.existsSync(f)) return readJson(f);
	const dir = releaseDir(root);
	if (!fs.existsSync(dir)) return null;
	const hit = fs.readdirSync(dir).find((n) => n.endsWith('.json') && (n.startsWith(head) || head.startsWith(n.slice(0, -5))));
	return hit ? readJson(path.join(dir, hit)) : null;
}

export function releaseStatus({ root, head }) {
	const at = head || git(root, 'rev-parse', 'HEAD');
	const rec = releaseAt(root, at);
	if (!rec) return { head: at, recorded: false, ok: false, reasons: [`no release check is recorded at ${at.slice(0, 9)}`], secureVersion: null };
	return {
		head: rec.head,
		recorded: true,
		ok: rec.ok === true,
		reasons: rec.reasons ?? [],
		notes: rec.notes ?? [],
		secureVersion: rec.secureVersion ?? null,
	};
}

// What verify asks of a firmware release, with `release` = { required, approved } from run.json (the scheduler writes both from the
// task's and the PR's labels; a run never writes run.json): a release needs a passing release check at the head, and a change to the
// secure version needs the approval label, release or not. A base git cannot read says nothing here; auto-merge reads the PR's
// own diff and waits on an unknown answer.
export function releaseProblems({ root, heads, base, release }) {
	const problems = [];
	if (release?.required) {
		const rec = heads.map((h) => releaseAt(root, h)).find(Boolean);
		if (!rec)
			problems.push(
				`this is a firmware release and no release check is recorded at ${heads[0].slice(0, 9)}: run the sdkconfig lint and esp-idf-sbom check and record them with qa.mjs release record --sbom <report>`,
			);
		else if (rec.ok !== true) problems.push(`the release check failed: ${(rec.reasons ?? []).slice(0, 5).join('; ')}`);
	}
	const sv = secureVersionFromGit(root, base, heads[0]);
	if (sv.changed && release?.approved !== true)
		problems.push(
			`the change bumps ${SECURE_VERSION_KEY} (${sv.files.map((f) => `${f.file}: ${f.from ?? 'unset'} -> ${f.to ?? 'unset'}`).join(', ')}), which burns an eFuse bit on every device that installs it: it needs the approval label (release.secureVersionLabel) a person adds to the task or the PR`,
		);
	return problems;
}

// release = { required, approved } from run.json, for verify and build-ready.
export function releaseFromRun(root) {
	const run = runJson(root);
	return { required: run?.release === true, approved: run?.secureVersionApproved === true };
}

// The project of a fw case in a mixed repository: --project, else the case's front matter, else the one project there is. A case
// that names none in a repository of several, or names one environment.firmware does not declare, is refused: its evidence would
// be judged by the wrong toolchain's budget.
function resolveCaseProject({ root, m, c, project, firmware }) {
	let named = project != null ? cleanDir(project) : null;
	if (named == null) {
		const dir = path.join(root, m.casesDir ?? casesDirFor(root, m.key), m.key);
		const file = caseFilesIn(dir).find((f) => f.slug === c.slug);
		if (file)
			try {
				named = fwCaseProject(fs.readFileSync(path.join(dir, file.file), 'utf8'));
			} catch {
				named = null;
			}
	}
	if (named == null && firmware.length === 1) named = firmware[0].dir;
	if (named == null)
		throw new QaError(
			`case ${c.slug} names no firmware project and environment.firmware has ${firmware.length}: add "project: <folder>" in a front matter block at the top of the case, or pass --project <folder> (${firmware.map((p) => p.dir).join(', ')})`,
		);
	const p = firmware.find((x) => x.dir === named);
	if (!p) throw new QaError(`${named} is not a firmware project of environment.firmware (${firmware.map((x) => x.dir).join(', ')})`);
	return p;
}

export function record({
	root,
	run,
	caseSlug,
	status,
	assertion,
	screenshot,
	video,
	log,
	kind,
	evidenceFile,
	serial,
	exitCode = null,
	junit,
	size,
	backtrace,
	coredump,
	sizeBudget = null,
	heapMinFree = null,
	project = null,
	firmware = [],
	step = 1,
	secrets = [],
	patterns = [],
	base = baseFor(root),
}) {
	const m = openRun(root, run);
	const c = m.cases.find((x) => x.slug === caseSlug);
	if (!c) throw new QaError(`case ${caseSlug} is not part of run ${run}`);
	if (project != null && c.kind !== 'fw') throw new QaError('--project names the firmware project of a .fw.md case');
	// a mixed repository: the evidence of a fw case is its project's, judged by that project's budget and heap limit
	let fwProject = null;
	if (c.kind === 'fw' && firmware.length && (serial || junit || size || project != null)) {
		fwProject = resolveCaseProject({ root, m, c, project, firmware });
		sizeBudget = fwProject.sizeBudget;
		heapMinFree = fwProject.heapMinFree;
	}
	if (!['pass', 'fail'].includes(status)) throw new QaError('--status must be pass or fail');
	if (!assertion || assertion.trim().length < MIN_ASSERTION_CHARS)
		throw new QaError(`assertion needs at least ${MIN_ASSERTION_CHARS} characters describing what was observed`);
	if (CITES_OTHER_RUN.test(assertion))
		throw new QaError('assertion must describe this walk; it may not cite another run, a run number or an earlier pass');
	if (kind != null && kind !== 'worker')
		throw new QaError('--kind is worker (with --evidence-file); images, videos and logs are told apart by their option');
	if ((kind === 'worker') !== !!evidenceFile) throw new QaError('worker evidence is --kind worker together with --evidence-file FILE');
	if (evidenceFile && (c.kind ?? 'ui') !== 'worker')
		throw new QaError(`case ${caseSlug} is a ${c.kind ?? 'ui'} case; worker evidence belongs to a .worker.md case`);
	if ((serial || junit) && c.kind !== 'fw')
		throw new QaError(`case ${caseSlug} is a ${c.kind ?? 'ui'} case; serial and JUnit evidence belong to a .fw.md case`);
	if ((size || backtrace || coredump) && c.kind !== 'fw')
		throw new QaError(`case ${caseSlug} is a ${c.kind ?? 'ui'} case; size, backtrace and core dump evidence belong to a .fw.md case`);
	if ((backtrace || coredump) && status === 'pass')
		throw new QaError('a backtrace or a core dump records a crash: it goes with --status fail, never with a pass');
	if (exitCode != null && !serial) throw new QaError('--exit-code is the exit status of the command that captured --serial');
	if (exitCode != null && !/^\d+$/.test(String(exitCode))) throw new QaError('--exit-code is a whole number');
	// a capture where the bench failed before the firmware ran (no board, a busy port, esptool unable to connect) says nothing about the
	// change: recorded as a failed case it would spend the fix budget on a bench problem, so it is not recorded at all
	if (serial && fs.existsSync(serial) && fs.statSync(serial).size <= MAX_SERIAL_READ_BYTES) {
		const bench = benchProblem(fs.readFileSync(serial, 'utf8'), { exitCode });
		if (bench)
			throw new QaError(
				`the serial log shows a bench problem before the firmware ran (${bench.signature}: ${bench.line}); it is not a firmware result and is not recorded, so it spends no fix budget. The flasher reports it as infra_error (flasher.mjs verdict)`,
			);
	}
	if (evidenceFile || (status === 'pass' && c.kind === 'worker')) {
		const fw = firmwareChanges(root, m.profile, base);
		if (fw.length) throw new QaError(firmwareWhy(fw));
	}

	const added = [];
	if (screenshot)
		added.push({
			type: 'image',
			...registerFile({
				root,
				m,
				caseSlug,
				step,
				file: screenshot,
				what: 'screenshot',
				check: isImage,
				ext: (b) => (b[0] === 0x89 ? 'png' : 'jpg'),
			}),
		});
	if (video)
		added.push({
			type: 'video',
			...registerFile({
				root,
				m,
				caseSlug,
				step,
				file: video,
				what: 'video',
				minBytes: MIN_VIDEO_BYTES,
				check: isVideo,
				ext: (b) => (b[0] === 0x1a ? 'webm' : 'mp4'),
			}),
		});
	if (log) {
		if (!fs.existsSync(log)) throw new QaError(`log not found: ${log}`);
		const t = logTail(fs.readFileSync(log, 'utf8'), patterns, secrets);
		added.push(
			registerText({
				root,
				m,
				caseSlug,
				step,
				type: 'log',
				name: `${caseSlug}-${step}.log.txt`,
				text: t.text,
				extra: { redactions: t.redactions },
			}),
		);
	}
	if (evidenceFile) {
		if (!fs.existsSync(evidenceFile)) throw new QaError(`evidence file not found: ${evidenceFile}`);
		const raw = fs.readFileSync(evidenceFile, 'utf8').slice(0, 64 * 1024);
		const t = redactText(raw, { extraPatterns: patterns, secrets });
		// what is left once the redaction markers are taken out: a file that is nothing but `[redacted:...]` shows nothing
		if (t.text.replace(/\[redacted:[^\]]*\]/g, '').replace(/\s+/g, '').length < MIN_WORKER_EVIDENCE_CHARS)
			throw new QaError(
				`worker evidence needs at least ${MIN_WORKER_EVIDENCE_CHARS} characters of what the worker did (its output, the rows it wrote, the message it sent)`,
			);
		const hash = createHash('sha256').update(t.text).digest('hex');
		const dup = m.evidence.find((e) => e.sha256 === hash);
		if (dup) throw new QaError(`worker evidence already registered for case ${dup.case}; keep what this case's job did`);
		added.push(
			registerText({
				root,
				m,
				caseSlug,
				step,
				type: 'worker',
				name: `${caseSlug}-${step}.worker.txt`,
				text: t.text,
				extra: { redactions: t.redactions },
			}),
		);
	}
	if (serial) added.push(...serialEvidence({ root, m, c, caseSlug, step, file: serial, exitCode, patterns, secrets, heapMinFree }));
	if (junit) added.push(junitEvidence({ root, m, caseSlug, step, file: junit, patterns, secrets }));
	if (size) added.push(sizeEvidence({ root, m, caseSlug, step, file: size, budget: sizeBudget }));
	if (backtrace) added.push(backtraceEvidence({ root, m, caseSlug, step, file: backtrace, patterns, secrets }));
	if (coredump) added.push(coredumpEvidence({ root, m, caseSlug, step, file: coredump, patterns, secrets }));
	if (fwProject) for (const e of added) e.project = fwProject.dir;
	m.evidence.push(...added);
	if (status === 'pass') {
		// an image, a probe or the worker's output; a video or a log alone shows that something ran, not what it did
		const proof = m.evidence.filter((e) => e.case === caseSlug && PROOF_FOR[c.kind ?? 'ui'].includes(e.type ?? 'image'));
		if (!proof.length) {
			const need = {
				ui: 'screenshot',
				api: 'screenshot or probe (qa.mjs probe)',
				worker: 'screenshot or piece of worker evidence (--kind worker --evidence-file)',
				fw: 'serial log (--serial) or JUnit report (--junit)',
			}[c.kind ?? 'ui'];
			throw new QaError(
				`a pass needs at least one ${need} registered for this case in this run${added.some((e) => ['video', 'log'].includes(e.type)) ? '; a video or a log alone does not pass a case' : ''}`,
			);
		}
		if (!proof.some((e) => e.type !== 'probe' || e.ok))
			throw new QaError('the probes for this case did not get the expected answer; a pass needs one that did');
		// firmware that crashed, timed out or outgrew its size budget once in this run did not pass, whatever another capture showed
		const bad = m.evidence.filter((e) => e.case === caseSlug && ['serial', 'junit', 'size'].includes(e.type) && !e.ok);
		if (bad.length) {
			// kept before refusing, so a crash stays on record for the run and a second, luckier capture cannot pass the case
			writeJson(manifestPath(root, run), m);
			throw new QaError(
				`a fw case passes only when all its serial, JUnit and size evidence passed; ${bad
					.map(
						(e) =>
							`${path.basename(e.file)}: ${e.type === 'junit' ? e.note ?? `${e.totals?.failures ?? 0} failed, ${e.totals?.errors ?? 0} errors` : `${e.verdict}, ${(e.reasons ?? []).slice(0, 3).join('; ')}`}`,
					)
					.join(' | ')}`,
			);
		}
	}
	c.status = status;
	// one assertion per capture: a case walked in steps keeps what each step showed; `assertion` stays the newest for its readers
	const at = new Date().toISOString();
	c.assertions = [...(Array.isArray(c.assertions) ? c.assertions : []), { step, assertion: assertion.trim(), at }];
	c.assertion = assertion.trim();
	c.recordedAt = at;
	if (status === 'fail') c.fingerprint = failureFingerprint(caseSlug, c.assertion);
	else delete c.fingerprint;
	writeJson(manifestPath(root, run), m);
	// stored first, refused after: the record is what the block names
	if (status === 'fail') {
		const seen = repeatedFailures(root, m.key).get(c.fingerprint);
		if (seen && seen.runs >= MAX_SAME_FAILURE_RUNS) throw new QaError(repeatsMessage(caseSlug, seen.runs), 4);
	}
	// a crash whose frames are only addresses: say how to decode them, while the build that crashed is still there
	const notes = added
		.filter((e) => e.type === 'backtrace' && e.source === 'serial' && !e.decoded)
		.map(
			() =>
				'the crash backtrace in the serial log is not decoded: decode its addresses against the build ELF in fw (addr2line, see the QA skill) and record the result with --backtrace',
		);
	return {
		case: c,
		evidence: added[0] ?? null,
		evidenceAdded: added.map((e) => ({ type: e.type, file: e.file })),
		...(notes.length ? { notes } : {}),
	};
}

// Sends the request of an API case and registers the answer as evidence for it. See scripts/probe-lib.mjs for the rules.
export async function probe({
	root,
	run,
	caseSlug,
	url,
	method,
	headers = [],
	body = null,
	bodyFile = null,
	expectStatus = null,
	step = null,
	fetchImpl,
	patterns = [],
	secrets = [],
	hostMap = {},
	lookupImpl,
}) {
	const m = openRun(root, run);
	if (!m.cases.some((x) => x.slug === caseSlug)) throw new QaError(`case ${caseSlug} is not part of run ${run}`);
	let payload = body;
	if (bodyFile) {
		if (!fs.existsSync(bodyFile)) throw new QaError(`body file not found: ${bodyFile}`);
		payload = fs.readFileSync(bodyFile, 'utf8');
	}
	let rec;
	try {
		rec = await sendProbe({
			url,
			method,
			headers,
			body: payload,
			expectStatus,
			env: m.env ?? {},
			fetchImpl,
			secrets,
			extraPatterns: patterns,
			hostMap,
			...(lookupImpl ? { lookupImpl } : {}),
		});
	} catch (e) {
		if (e instanceof ProbeError) throw new QaError(`probe refused or failed: ${e.message}`);
		throw e;
	}
	const text = JSON.stringify(rec, null, 2) + '\n';
	// a case is often probed again after a fix: without --step, the next free one is taken, so the earlier answer stays on record
	let n = step ?? 1;
	if (step == null) while (m.evidence.some((e) => e.file === path.join(evidenceDir(root, m), `${caseSlug}-probe-${n}.json`))) n++;
	const entry = registerText({
		root,
		m,
		caseSlug,
		step: n,
		type: 'probe',
		name: `${caseSlug}-probe-${n}.json`,
		text,
		extra: { status: rec.status, ok: rec.ok, ms: rec.ms },
	});
	m.evidence.push(entry);
	writeJson(manifestPath(root, run), m);
	return { ...entry, probe: { method: rec.method, path: rec.path, status: rec.status, expectStatus: rec.expectStatus, ok: rec.ok, ms: rec.ms } };
}

export function done({ root, run }) {
	const m = loadRun(root, run);
	if (m.verdict) return m;
	const missing = m.cases.filter((c) => !c.status).map((c) => c.slug);
	if (missing.length) throw new QaError(`cases not recorded: ${missing.join(', ')}`);
	if (git(root, 'rev-parse', 'HEAD') !== m.head) throw new QaError('HEAD moved since the run started; the run closes as stale, start a new one');
	const dirty = dirtyFiles(root);
	if (dirty.length) throw new QaError(`working tree changed during the walk: ${dirty.slice(0, 5).join(', ')}`);
	checkCases(root, m);
	m.verdict = m.cases.every((c) => c.status === 'pass') ? 'pass' : 'fail';
	m.caseSummary = caseSummary(m.cases);
	m.finishedAt = new Date().toISOString();
	writeJson(manifestPath(root, run), m);
	return m;
}

// ---- bench: how long the walk's own steps took, against the same steps at the merge base ----
// It times only what the walk already does: each probe (its `ms`) and each case (from the run's start, or the case recorded before
// it, to the case's first recorded assertion). Nothing is run again for it. A step more than `threshold` times its time at the merge
// base, and slower by at least `minMs`, is a regression; regressions are shown in the QA report and never fail the gate.
export const BENCH_MIN_MS = 200;

export function benchSteps(m) {
	const steps = {};
	const firstAt = (c) => Math.min(...(Array.isArray(c.assertions) ? c.assertions : []).map((a) => Date.parse(a?.at)).filter(Number.isFinite));
	let prev = Date.parse(m.startedAt);
	for (const c of (m.cases ?? []).filter((x) => x?.status && Number.isFinite(firstAt(x))).sort((x, y) => firstAt(x) - firstAt(y))) {
		const at = firstAt(c);
		if (Number.isFinite(prev)) steps[`case ${c.slug}`] = Math.max(0, at - prev);
		prev = at;
	}
	for (const e of m.evidence ?? []) if (e?.type === 'probe' && Number.isFinite(e.ms)) steps[`probe ${e.case} ${e.step}`] = e.ms;
	return steps;
}

// The newest finished run of the ticket at `head` in this worktree, or null.
function runAt(root, key, head) {
	const dir = stateDir(root);
	if (!head || !fs.existsSync(dir)) return null;
	let best = null;
	for (const f of fs.readdirSync(dir).filter((name) => /^run-\d+\.json$/.test(name))) {
		let r;
		try {
			r = readJson(path.join(dir, f));
		} catch {
			continue;
		}
		if (r?.key === key && r.head === head && r.verdict && (!best || r.run > best.run)) best = r;
	}
	return best;
}

export function bench({ root, run, threshold = 1.25, minMs = BENCH_MIN_MS, base = baseFor(root) }) {
	const m = loadRun(root, run);
	const steps = benchSteps(m);
	let mergeBase = null;
	try {
		mergeBase = git(root, 'merge-base', m.head, base);
	} catch {
		/* the base is not resolvable: no baseline */
	}
	const before = mergeBase && mergeBase !== m.head ? runAt(root, m.key, mergeBase) : null;
	const baseSteps = before ? before.bench?.steps ?? benchSteps(before) : {};
	const regressions = Object.entries(steps)
		.filter(
			([step, ms]) =>
				Number.isFinite(baseSteps[step]) && baseSteps[step] > 0 && ms > baseSteps[step] * threshold && ms - baseSteps[step] >= minMs,
		)
		.map(([step, ms]) => ({ step, ms, baselineMs: baseSteps[step] }));
	m.bench = {
		at: new Date().toISOString(),
		head: m.head,
		base: mergeBase,
		baseline: before ? { run: before.run, head: before.head } : null,
		threshold,
		minMs,
		steps,
		regressions,
	};
	writeJson(manifestPath(root, run), m);
	return m.bench;
}

// Minimal reader for a glob list (uiGlobs, nonUiGlobs) in profiles.yaml (no YAML dependency).
// A repository's own QA profiles replace the plugin's default ones: `.devfactory/qa.yaml`, else the legacy `dev-factory.qa.yaml`.
function profilesFile(root) {
	const own = root ? [PROJECT_FILES.qa, LEGACY_FILES.qa].map((f) => path.join(root, f)).find((f) => fs.existsSync(f)) : null;
	return own ?? fileURLToPath(new URL('../qa/profiles.yaml', import.meta.url));
}

function globListFor(profile, key, root) {
	const text = fs.readFileSync(profilesFile(root), 'utf8').split('\n');
	const globs = [];
	let inProfile = false;
	let inGlobs = false;
	for (const line of text) {
		if (/^\S.*:\s*$/.test(line)) {
			inProfile = line.trim() === `${profile}:`;
			inGlobs = false;
			continue;
		}
		if (!inProfile) continue;
		if (new RegExp(`^\\s+${key}:\\s*$`).test(line)) {
			inGlobs = true;
			continue;
		}
		if (inGlobs) {
			const mm = /^\s+-\s+"?([^"#]+?)"?\s*$/.exec(line);
			if (mm) globs.push(mm[1]);
			else if (/^\s+\S/.test(line)) inGlobs = false;
		}
	}
	return globs;
}

export const uiGlobsFor = (root, profile) => globListFor(profile, 'uiGlobs', root);
// Files under a UI folder that are still not UI surface (documentation), so a docs-only diff does not need a walk.
export const nonUiGlobsFor = (root, profile) => globListFor(profile, 'nonUiGlobs', root);
// Files whose change cannot alter what the software does. A profile that does not list any uses its nonUiGlobs.
export const noBehaviourGlobsFor = (root, profile) => {
	const own = globListFor(profile, 'noBehaviourGlobs', root);
	return own.length ? own : nonUiGlobsFor(root, profile);
};
// The files that make a change a firmware change: the active profile's firmwareGlobs, else the firmware profile's in the same
// file, else FIRMWARE_GLOBS.
// In a mixed repository each project of environment.firmware is firmware too: its folder and its paths join the list.
export const firmwareGlobsFor = (root, profile) => {
	let globs = FIRMWARE_GLOBS;
	for (const p of [profile, 'firmware']) {
		const own = p ? globListFor(p, 'firmwareGlobs', root) : [];
		if (own.length) {
			globs = own;
			break;
		}
	}
	let projects = [];
	try {
		projects = firmwareProjects(loadConfig(undefined, { from: root ?? process.cwd() }));
	} catch {
		/* unreadable settings: the globs of the profile alone */
	}
	return projects.length ? [...new Set([...globs, ...projects.flatMap((p) => [p.dir, `${p.dir}/**`, ...p.paths])])] : globs;
};
// The changed files of the ticket that are firmware. When the base cannot be read, every tracked file is taken as changed, so a
// firmware repository is still treated as one.
export function firmwareChanges(root, profile, base = baseFor(root)) {
	let files;
	try {
		files = git(root, 'diff', '--name-only', '--no-renames', `${base}...HEAD`);
	} catch {
		files = git(root, 'ls-files');
	}
	const globs = firmwareGlobsFor(root, profile).map(globToRegExp);
	return files
		.split('\n')
		.filter(Boolean)
		.filter((f) => globs.some((g) => g.test(f)));
}
const firmwareWhy = (files) =>
	`the diff changes firmware (${files.slice(0, 3).join(', ')}${files.length > 3 ? `, and ${files.length - 3} more` : ''}), so worker evidence does not count for any case: a build log shows it compiled, not that it ran. Write a .fw.md case and record the serial log (--serial) or the JUnit report (--junit) of pytest-embedded run in the fw container`;

// The profile names a run may use: those in the repository's own profiles file and the plugin's, so a repository's qa.yaml can
// add one and the shipped ones stay usable beside it.
export function knownProfiles(root) {
	const names = (file) => {
		try {
			return [...fs.readFileSync(file, 'utf8').matchAll(/^([A-Za-z][\w-]*):\s*$/gm)].map((m) => m[1]);
		} catch {
			return [];
		}
	};
	return [...new Set([...names(profilesFile(root)), ...names(profilesFile(null))])];
}
export const MIN_NA_REASON_CHARS = 8;

export { globToRegExp };

// "Not applicable" is a claim that nothing here can change behaviour: it is accepted only when EVERY changed file is one the
// profile lists in noBehaviourGlobs (documentation, tests, formatting rules). A change to code that runs, a UI file or not,
// needs its cases walked: a walk for a screen, api or worker cases for a service.
export function markNa({ root, key, profile, reason, base = baseFor(root) }) {
	if (!key || !profile || !reason) throw new QaError('mark-na needs --key, --profile and --reason');
	if (reason.trim().length < MIN_NA_REASON_CHARS)
		throw new QaError(`the reason needs at least ${MIN_NA_REASON_CHARS} characters saying why nothing here changes behaviour`);
	const globs = noBehaviourGlobsFor(root, profile).map(globToRegExp);
	if (!globs.length) throw new QaError(`profile ${profile} has no noBehaviourGlobs (or nonUiGlobs), so nothing can be declared not applicable`);
	const files = git(root, 'diff', '--name-only', '--no-renames', `${base}...HEAD`).split('\n').filter(Boolean);
	const behaviour = files.filter((f) => !globs.some((g) => g.test(f)));
	if (behaviour.length)
		throw new QaError(
			`the diff changes files that can alter behaviour, so QA is required (a walk for a screen, api or worker cases for a service): ${behaviour.slice(0, 5).join(', ')}${behaviour.length > 5 ? `, and ${behaviour.length - 5} more` : ''}`,
		);
	const out = {
		key,
		profile,
		reason: reason.trim(),
		head: git(root, 'rev-parse', 'HEAD'),
		diffHash: diffHash(root, 'HEAD', base),
		files: files.length,
		at: new Date().toISOString(),
		verdict: 'not_applicable',
	};
	writeJson(naPath(root, key), out);
	return out;
}

// ---- Two-step review -------------------------------------------------------------------------
// Step 1 (spec): does the diff do what the ticket asks, nothing more? Step 2 (standards): is it
// built the way this repository requires? Step 2 can only be recorded once step 1 is clean at the
// same commit. Counts are derived from the findings, never reported separately.
export const AXES = ['spec', 'standards'];
// Extra steps that run after standards when the diff touches matching paths (config review.specialistAxes).
export const SPECIALIST_AXES = ['data', 'infra', 'security', 'firmware', 'hardware'];
// The peer step (review.peer) runs after them and is its own axis, never a specialist one: nothing in the diff triggers it.
export const PEER_AXIS = 'peer';
const ALL_AXES = [...AXES, ...SPECIALIST_AXES, PEER_AXIS];
// The firmware axis also runs for a C or C++ source or header under the firmware QA profile's firmwareGlobs: most of its checklist
// (watchdog, esp_err_t, stack sizes, ISR safety) is about code, not the configuration files its own globs name. The QA globs are
// reused rather than copied so the review and the serial-evidence rule agree on what firmware is; setting the axis to [] turns
// both triggers off.
export const FIRMWARE_SOURCE = /\.(c|cc|cpp|cxx|h|hh|hpp|ino)$/i;

export function triggeredAxes({ root, head, specialistAxes = {}, base = baseFor(root) }) {
	const configured = SPECIALIST_AXES.filter((axis) => (specialistAxes[axis] ?? []).length > 0);
	let files;
	try {
		files = git(root, 'diff', '--name-only', '--no-renames', `${base}...${head ?? 'HEAD'}`)
			.split('\n')
			.filter(Boolean);
	} catch {
		// the diff cannot be read (the base is not resolvable): every configured axis is required rather than none
		return configured;
	}
	const firmwareSource = configured.includes('firmware') ? firmwareGlobsFor(root).map(globToRegExp) : [];
	const hit = (axis, f) =>
		specialistAxes[axis].map(globToRegExp).some((re) => re.test(f)) ||
		(axis === 'firmware' && FIRMWARE_SOURCE.test(f) && firmwareSource.some((re) => re.test(f)));
	return configured.filter((axis) => files.some((f) => hit(axis, f)));
}
export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];
const reviewDir = (root) => path.join(root, '.dev-factory', 'review');
const reviewFile = (root, head, axis) => path.join(reviewDir(root), `${head}-${axis}.json`);

export function parseFindings(raw) {
	let list;
	try {
		list = typeof raw === 'string' ? JSON.parse(raw) : raw;
	} catch {
		throw new QaError('--findings must be a JSON array (use [] for none)');
	}
	if (!Array.isArray(list)) throw new QaError('--findings must be a JSON array (use [] for none)');
	list.forEach((f, i) => {
		if (!SEVERITIES.includes(f.severity)) throw new QaError(`finding ${i}: severity must be one of ${SEVERITIES.join(', ')}`);
		if (typeof f.file !== 'string' || !f.file) throw new QaError(`finding ${i}: file is required`);
		if (!Number.isInteger(f.line) || f.line < 1) throw new QaError(`finding ${i}: line must be a positive integer`);
		if (typeof f.note !== 'string' || f.note.trim().length < 10) throw new QaError(`finding ${i}: note needs at least 10 characters`);
	});
	return list;
}

// A finding's fingerprint: the axis, the file, the severity and the note lowercased with spacing collapsed. The line is left out, so a
// finding the fix moved but did not settle still matches; a note reworded is a new finding (matching is by text, so it only flags).
export function findingFingerprint(axis, f) {
	const note = String(f?.note ?? '')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim();
	return createHash('sha256')
		.update(`${axis}\n${f?.file ?? ''}\n${f?.severity ?? ''}\n${note}`)
		.digest('hex');
}

// Marks each finding raised in an earlier round of this axis with `repeatOf`, the round it was first raised in. A record of the same change
// (the same diffHash: the review carried across a merge of the base) is not an earlier round. Only flags; nothing blocks on it.
function markRepeats(root, axis, full, hash, list) {
	const dir = reviewDir(root);
	if (!fs.existsSync(dir) || !list.length) return;
	const first = new Map();
	for (const f of fs.readdirSync(dir).filter((name) => name.endsWith(`-${axis}.json`))) {
		let r;
		try {
			r = readJson(path.join(dir, f));
		} catch {
			continue;
		}
		if (!r || r.head === full || (hash && r.diffHash === hash) || !Number.isInteger(r.round) || !Array.isArray(r.findings)) continue;
		for (const old of r.findings) {
			const fp = findingFingerprint(axis, old);
			const round = Number.isInteger(old.repeatOf) ? old.repeatOf : r.round;
			if (!first.has(fp) || first.get(fp) > round) first.set(fp, round);
		}
	}
	for (const f of list) {
		const round = first.get(findingFingerprint(axis, f));
		if (round !== undefined) f.repeatOf = round;
	}
}

const countBy = (findings) => Object.fromEntries(SEVERITIES.map((sv) => [sv.toLowerCase(), findings.filter((f) => f.severity === sv).length]));
const blocking = (c) => c.critical + c.high;

export function reviewRecord({ root, axis, head, summary, findings, by = null, stage = null, specialistAxes = {}, base = baseFor(root) }) {
	if (!ALL_AXES.includes(axis)) throw new QaError(`--axis must be one of ${ALL_AXES.join(', ')}`);
	const full = git(root, 'rev-parse', 'HEAD');
	if (!head || !(full.startsWith(head) || head.startsWith(full)))
		throw new QaError(`review head ${head ?? '(none)'} is not the current HEAD ${full.slice(0, 9)}`);
	if (!summary || summary.trim().length < 20) throw new QaError('summary needs at least 20 characters describing what was checked');
	const dirty = dirtyFiles(root);
	if (dirty.length) throw new QaError(`working tree is not clean, review reads committed code: ${dirty.slice(0, 5).join(', ')}`);
	let list = parseFindings(findings);
	if (axis === PEER_AXIS) list = peerFindings({ root, full, list, stage, specialistAxes, base });
	if (SPECIALIST_AXES.includes(axis)) {
		// a record made before a merge of the base stands for the same change (see diffHash), so it counts here too
		const std = reviewAt(root, full, 'standards', base, specialistAxes);
		if (!std) throw new QaError(`the standards step has not been recorded at this commit; run it before ${axis}`);
		if (blocking(std.record.counts) > 0)
			throw new QaError(`the standards step has open Critical or High findings at this commit; fix them before ${axis}`);
	}
	if (axis === 'standards') {
		const spec = reviewAt(root, full, 'spec', base);
		if (!spec) throw new QaError('step 1 (spec) has not been recorded at this commit; run it first');
		const c = spec.record.counts;
		if (blocking(c) > 0) throw new QaError('step 1 (spec) has open Critical or High findings at this commit; fix them before step 2');
	}
	const heads = new Set(
		fs.existsSync(reviewDir(root))
			? fs
					.readdirSync(reviewDir(root))
					.filter((f) => f.endsWith('-spec.json'))
					.map((f) => f.split('-')[0])
			: [],
	);
	heads.add(full);
	const hash = diffHash(root, full, base);
	markRepeats(root, axis, full, hash, list);
	const record = {
		axis,
		head: full,
		diffHash: hash,
		round: heads.size,
		by,
		summary: summary.trim(),
		// a peer record counts its confirmed findings only, so every reader of counts (blocking, the learnings rule, the run record)
		// treats an unconfirmed claim as the note it is; the unconfirmed ones are counted beside them
		counts: countBy(axis === PEER_AXIS ? list.filter((f) => f.confirmed) : list),
		...(axis === PEER_AXIS ? { unconfirmed: countBy(list.filter((f) => !f.confirmed)) } : {}),
		findings: list,
		at: new Date().toISOString(),
	};
	writeRecord(root, reviewFile(root, full, axis), record);
	return record;
}

// The peer record's checks and findings: made in the recheck stage, after the find and verify stages at this commit and after every
// earlier step is clean. A finding is confirmed only when it says so and cites runs that all exist in this commit's run log; any other
// is kept, unconfirmed, with the reason.
function peerFindings({ root, full, list, stage, specialistAxes, base }) {
	if (stage !== 'recheck') throw new QaError(`a peer record is made only in the recheck stage (run.json stage ${stage ?? 'none'})`);
	for (const s of PEER_STAGE_FILES)
		if (!fs.existsSync(peerStageFile(root, full, s))) throw new QaError(`the peer ${s} stage has not been recorded at this commit`);
	// the stage files and the run log are hashed into the ledger as qa.mjs writes them, like the records
	for (const file of [...PEER_STAGE_FILES.map((s) => peerStageFile(root, full, s)), peerRunsFile(root, full)].filter((f) => fs.existsSync(f))) {
		const wrong = ledgerProblem(root, file, null);
		if (wrong) throw new QaError(`the peer step cannot be recorded: ${wrong}`);
	}
	for (const prior of [...AXES, ...triggeredAxes({ root, head: full, specialistAxes, base })]) {
		// the same scope reviewStatus used to decide whether that axis needed a reviewer at this commit: a record carried across a
		// fix the axis is not about is the axis's answer, and the peer step must not ask for one the scheduler never dispatched
		const r = reviewAt(root, full, prior, base, specialistAxes);
		if (!r) throw new QaError(`the ${prior} step has not been recorded at this commit; the peer step comes after it`);
		if (blocking(r.record.counts) > 0)
			throw new QaError(`the ${prior} step has open Critical or High findings at this commit; fix them before the peer step`);
	}
	const ran = new Set(
		peerRuns(root, full)
			.filter((r) => r.head === full)
			.map((r) => r.id),
	);
	return list.map((f) => {
		const runs = Array.isArray(f.runs) ? f.runs.filter((n) => Number.isInteger(n)) : [];
		if (f.confirmed !== true) return { ...f, confirmed: false, runs };
		if (runs.length && runs.every((n) => ran.has(n))) return { ...f, confirmed: true, runs };
		return { ...f, confirmed: false, runs, unconfirmedWhy: 'marked confirmed but cites no run made at this commit through qa.mjs review run' };
	});
}

export const MIN_SKIP_REASON_CHARS = 20;

// The scheduler's record that the peer step did not run at this commit (its prompts could not be read): it stands in for the peer record,
// and verify accepts it only as the scheduler's, with a reason. A factory agent is refused the command (scripts/guard-lib.mjs).
export function reviewSkip({ root, axis, head, reason, base = baseFor(root) }) {
	if (axis !== PEER_AXIS) throw new QaError('only the peer step can be skipped (--axis peer)');
	const full = atHead(root, head);
	if (typeof reason !== 'string' || reason.trim().length < MIN_SKIP_REASON_CHARS)
		throw new QaError(`a skip needs a reason of at least ${MIN_SKIP_REASON_CHARS} characters saying why the peer step did not run`);
	if (fs.existsSync(reviewFile(root, full, axis))) throw new QaError('a peer record already exists at this commit');
	const record = {
		axis,
		head: full,
		diffHash: diffHash(root, full, base),
		by: 'scheduler',
		skipped: true,
		reason: reason.trim(),
		summary: `skipped: ${reason.trim()}`,
		counts: countBy([]),
		findings: [],
		at: new Date().toISOString(),
	};
	writeRecord(root, reviewFile(root, full, axis), record);
	return record;
}

// ---- The review ledger ------------------------------------------------------------------------
// Review records are plain files in the worktree: a committed script or a test run could write one. Every record qa.mjs writes is also
// hashed into a ledger in the state folder, which the guard keeps every agent's shell and edits away from, and verify checks each record it
// relies on against it. This raises the bar; a program that writes the ledger as well is not stopped by it (a key kept in the same folder
// would be just as reachable, so there is no signature).
// The ledger is the repository's own state folder, the one a scheduled pass exports as DF_STATE_DIR (scripts/tick.sh), so a review a
// pass recorded and a verify typed in a terminal (DF_STATE_DIR unset) read one ledger. A pin to the machine folder is dropped, as tick.sh
// drops it; any other DF_STATE_DIR is the pass's own and is used as it is. The folder is computed by runtime.sh df_state_dir, from the
// worktree's main repository, so a linked worktree shares it.
export function ledgerFile(env = process.env, root = null) {
	const machine = path.resolve(env.HOME || os.homedir(), '.dev-factory');
	const pinned = env.DF_STATE_DIR && path.resolve(env.DF_STATE_DIR) !== machine ? env.DF_STATE_DIR : null;
	let dir = pinned;
	if (!dir && root) {
		const { DF_STATE_DIR: _drop, ...rest } = env;
		const runtime = fileURLToPath(new URL('../scripts/runtime.sh', import.meta.url));
		const r = spawnSync('bash', ['-c', `DIR="$1"; . "$1/scripts/runtime.sh"; df_state_dir`, 'bash', path.dirname(path.dirname(runtime))], {
			cwd: root,
			encoding: 'utf8',
			env: rest,
		});
		if (r.status === 0 && r.stdout.trim()) dir = r.stdout.trim();
	}
	return path.join(dir || machineStateDir(env), 'review-ledger.jsonl');
}
const realRoot = (root) => {
	try {
		return fs.realpathSync(root);
	} catch {
		return path.resolve(root);
	}
};

// One line per write, appended in a single call (O_APPEND), so two reviewers in different worktrees writing at once each leave a whole line.
function appendLedger(line, root, env = process.env) {
	const file = ledgerFile(env, root);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, JSON.stringify(line) + '\n');
}

// The ledger line goes first, then the file: a record on disk always has its line, and a line whose file was never written matches nothing.
function writeRecord(root, file, record) {
	const text = JSON.stringify(record, null, 2) + '\n';
	try {
		appendLedger(
			{
				worktree: realRoot(root),
				file: path.relative(root, file).split(path.sep).join('/'),
				sha256: createHash('sha256').update(text).digest('hex'),
				at: new Date().toISOString(),
			},
			root,
		);
	} catch (e) {
		throw new QaError(`the review ledger ${ledgerFile(process.env, root)} cannot be written (${e.message}); the record was not made`);
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

function readLedger(root, env = process.env) {
	let text;
	try {
		text = fs.readFileSync(ledgerFile(env, root), 'utf8');
	} catch {
		return [];
	}
	const out = [];
	for (const l of text.split('\n'))
		try {
			if (l.trim()) out.push(JSON.parse(l));
		} catch {
			/* a torn or foreign line is no evidence of anything */
		}
	return out;
}

// When the ledger began: its earliest line. A machine with no ledger yet starts it now, with a line of its own, so the moment is fixed from
// the first verify or record made by this version on.
function ledgerSince(lines, root, env = process.env) {
	const times = lines.map((l) => Date.parse(l.since ?? l.at)).filter(Number.isFinite);
	if (times.length) return Math.min(...times);
	const now = new Date().toISOString();
	try {
		appendLedger({ since: now, at: now }, root, env);
	} catch {
		/* the start is still now for this check */
	}
	return Date.parse(now);
}

export const LEDGER_MIGRATION_DAYS = 14;
const LEDGER_MIGRATION_MS = LEDGER_MIGRATION_DAYS * 24 * 3600 * 1000;

// Seconds since the epoch at which `head` was committed, or null.
function commitTime(root, head) {
	try {
		return Number(git(root, 'show', '-s', '--format=%ct', head)) || null;
	} catch {
		return null;
	}
}

// Why a review record verify relies on cannot be trusted, or null. A line with the file's name and hash (any worktree: a moved worktree keeps
// its records) clears it. A line for this worktree and file with another hash means the file was changed after it was recorded. With no line,
// the migration rule: a record made by a version before the ledger is accepted when both its time and its commit's time fall before the
// ledger began (a review recorded before the upgrade of a task still in flight); anything else was not written by qa.mjs and is refused.
export function ledgerProblem(root, file, record = null, env = process.env) {
	const rel = path.relative(root, file).split(path.sep).join('/');
	let text;
	try {
		text = fs.readFileSync(file);
	} catch {
		return `${rel} cannot be read`;
	}
	const hash = createHash('sha256').update(text).digest('hex');
	const lines = readLedger(root, env);
	if (lines.some((l) => l.file === rel && l.sha256 === hash)) return null;
	const wt = realRoot(root);
	if (lines.some((l) => l.file === rel && l.worktree === wt)) return `${rel} changed since it was recorded; run the review again`;
	const since = ledgerSince(lines, root, env);
	const at = Date.parse(record?.at);
	const committed = record?.head ? commitTime(root, record.head) : null;
	// a committer time can be set by hand (git commit --date, rebase --committer-date-is-author-date), so the rule is open only for a
	// while after the ledger began: long enough for the tasks in flight at the upgrade to finish
	const open = Date.now() - since <= LEDGER_MIGRATION_MS;
	if (open && Number.isFinite(at) && at < since && committed !== null && (committed + 1) * 1000 <= since) return null;
	return `${rel} is not in the review ledger (only qa.mjs review record and review skip write it there): it predates the review ledger or was written by hand${open ? '' : `, and the ${LEDGER_MIGRATION_DAYS} days in which records made before it are accepted have passed`}; run the review again`;
}

// The files an axis is asked about, or null for one with no scope of its own (spec, standards and peer judge the change as a
// whole and are never carried this way). The firmware axis also triggers on a C or C++ source under the QA profile's
// firmwareGlobs, so those globs join its scope whole: matching more files than the trigger does can only stop a carry.
export function axisScope(root, axis, specialistAxes = {}) {
	if (!SPECIALIST_AXES.includes(axis)) return null;
	const globs = specialistAxes[axis] ?? [];
	if (!globs.length) return null;
	return axis === 'firmware' ? [...globs, ...firmwareGlobsFor(root)] : globs;
}

// Whether a record made at `record.head` still answers for `head` although the change has moved on: the head descends from it and
// nothing the commits between them touched is in `globs`, the axis's own scope. A specialist axis is asked a question about the
// files its globs name (migrations, workflows, firmware configuration), so a fix elsewhere cannot change its answer, and sending a
// fresh reviewer to read the same files again costs a whole context for the answer already on disk. An axis with no scope (spec,
// standards, peer) is never carried this way: their question is about the change as a whole.
export function carriedByScope(root, record, head, base, globs) {
	const list = (globs ?? []).filter(Boolean);
	if (!list.length || !record?.head || !head || record.head === head) return false;
	try {
		execFileSync('git', ['merge-base', '--is-ancestor', record.head, head], { cwd: root, stdio: 'ignore' });
	} catch {
		return false;
	}
	let changed;
	try {
		changed = git(root, 'diff', '--name-only', '--no-renames', `${record.head}..${head}`).split('\n').filter(Boolean);
	} catch {
		// the files the fix touched cannot be read: never a reason to skip a review
		return false;
	}
	const res = list.map(globToRegExp);
	return !changed.some((f) => res.some((re) => re.test(f)));
}

// The record of one axis valid at `head`: the one made at exactly that commit, else the newest made earlier on this branch for the
// same change (see diffHash), else - for an axis with globs of its own - the newest whose scope the commits since have not touched.
// -> { record, carriedFrom } or null
function reviewAt(root, head, axis, base, specialistAxes = {}) {
	const globs = axisScope(root, axis, specialistAxes);
	const exact = reviewFile(root, head, axis);
	if (fs.existsSync(exact)) return { record: readJson(exact), carriedFrom: null };
	const dir = reviewDir(root);
	if (!fs.existsSync(dir)) return null;
	const older = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(`-${axis}.json`))
		.map((f) => readJson(path.join(dir, f)))
		.filter((r) => r.head !== head && (carried(root, r, head, base) || carriedByScope(root, r, head, base, globs)))
		.sort((x, y) => String(y.at).localeCompare(String(x.at)));
	return older.length ? { record: older[0], carriedFrom: older[0].head } : null;
}

export function reviewStatus({ root, head, specialistAxes = {}, peer = null, base = baseFor(root) }) {
	const full = head ?? git(root, 'rev-parse', 'HEAD');
	const triggered = triggeredAxes({ root, head: full, specialistAxes, base });
	const out = { head: full, rounds: 0, triggered, axes: {} };
	const dir = reviewDir(root);
	if (fs.existsSync(dir))
		out.rounds = new Set(
			fs
				.readdirSync(dir)
				.filter((f) => f.endsWith('-spec.json'))
				.map((f) => f.split('-')[0]),
		).size;
	// the peer step is required only when the owner turned it on; off, a peer record is ignored as if it were not there
	const peerOn = peer?.enabled === true;
	const required = [...AXES, ...triggered, ...(peerOn ? [PEER_AXIS] : [])];
	for (const axis of ALL_AXES) {
		if (axis === PEER_AXIS && !peerOn) continue;
		const found = reviewAt(root, full, axis, base, specialistAxes);
		if (!required.includes(axis) && !found) continue;
		if (!found) {
			out.axes[axis] = null;
			continue;
		}
		const r = found.record;
		out.axes[axis] = {
			counts: r.counts,
			blocking: blocking(r.counts),
			by: r.by ?? null,
			at: r.at,
			...(found.carriedFrom ? { carriedFrom: found.carriedFrom } : {}),
			...(r.closedBy ? { closedBy: r.closedBy } : {}),
			...(r.skipped ? { skipped: true, reason: r.reason ?? null } : {}),
			...(!found.carriedFrom && (r.findings ?? []).some((f) => f.repeatOf) ? { repeated: r.findings.filter((f) => f.repeatOf).length } : {}),
		};
	}
	out.clean = required.every((a) => out.axes[a] && out.axes[a].blocking === 0);
	return out;
}

// ---- The peer step (review.peer) -------------------------------------------------------------
// One more axis after the specialist steps, made by three fresh reviewers in turn (scripts/peer-lib.mjs): `find` lists claims, `verify`
// runs each claim's command through reviewRun and says whether the run shows it, `recheck` records the axis. The first two write their
// output here, so the reviewer keeps no Write tool and .dev-factory/review/ stays guarded from every agent's own edits.
const PEER_STAGE_FILES = ['find', 'verify'];
// A claim's command is stopped after this long. Below the longest shell call an agent can make (ten minutes), so this limit is the one
// that fires and the run is logged as timed out instead of the call being cut off from outside.
export const PEER_RUN_TIMEOUT_MS = 540000;
// The most output kept in memory while a claim runs; the tail written to disk is cut further to MAX_LOG_BYTES after redaction.
const PEER_RUN_KEEP_BYTES = 64 * 1024;
const peerDir = (root) => path.join(reviewDir(root), 'peer');
const peerStageFile = (root, head, stage) => path.join(peerDir(root), `${head}-${stage}.json`);
const peerRunsFile = (root, head) => path.join(peerDir(root), `${head}-runs.json`);

// The full sha of HEAD when `head` names it (either may be the shorter), else refused.
function atHead(root, head) {
	const full = git(root, 'rev-parse', 'HEAD');
	if (!head || !(full.startsWith(head) || head.startsWith(full)))
		throw new QaError(`review head ${head ?? '(none)'} is not the current HEAD ${full.slice(0, 9)}`);
	return full;
}

function cleanTree(root, what) {
	const dirty = dirtyFiles(root);
	if (dirty.length) throw new QaError(`working tree is not clean, ${what} reads committed code: ${dirty.slice(0, 5).join(', ')}`);
}

// What the verify stage adds to each finding: whether a run showed it, and the ids of the runs that did.
function checkVerdicts(list) {
	list.forEach((f, i) => {
		if (typeof f.confirmed !== 'boolean') throw new QaError(`finding ${i}: confirmed must be true or false`);
		if (!Array.isArray(f.runs) || !f.runs.every((n) => Number.isInteger(n) && n > 0))
			throw new QaError(`finding ${i}: runs must be a list of run ids (numbers from qa.mjs review run)`);
	});
}

// -> { stage, head, file }: the find or verify stage's findings, written once per commit, verify only after find.
export function reviewStage({ root, stage, head, findings }) {
	if (!PEER_STAGE_FILES.includes(stage))
		throw new QaError('--stage must be find or verify (the recheck stage records with review record --axis peer)');
	const full = atHead(root, head);
	cleanTree(root, 'the peer step');
	const list = parseFindings(findings);
	if (stage === 'verify') {
		if (!fs.existsSync(peerStageFile(root, full, 'find')))
			throw new QaError('the find stage has not been recorded at this commit; it comes before verify');
		checkVerdicts(list);
	}
	const file = peerStageFile(root, full, stage);
	if (fs.existsSync(file)) throw new QaError(`the ${stage} stage is already recorded at this commit`);
	writeRecord(root, file, { stage, head: full, findings: list, at: new Date().toISOString() });
	// nothing claimed is nothing to verify and nothing to re-check: the axis is finished here, and the two reviewers those
	// stages would have cost are not dispatched
	const closed = stage === 'find' && !list.length ? Boolean(peerClose({ root, head: full })) : undefined;
	return { stage, head: full, file: path.relative(root, file), ...(closed ? { closed } : {}) };
}

// The peer record of a commit whose find stage claimed nothing. It carries the same fields a recheck record would, so every
// reader (reviewAt, reviewStatus, verify, the review ledger, the round count) treats it as the record it is; `closedBy` says no
// reviewer made it, and `by` is null because none did.
export function peerClose({ root, head, base = baseFor(root) }) {
	const heads = new Set(
		fs.existsSync(reviewDir(root))
			? fs
					.readdirSync(reviewDir(root))
					.filter((f) => f.endsWith('-spec.json'))
					.map((f) => f.split('-')[0])
			: [],
	);
	heads.add(head);
	const record = {
		axis: PEER_AXIS,
		head,
		diffHash: diffHash(root, head, base),
		round: heads.size,
		by: null,
		summary: 'The find stage claimed nothing at this commit, so there was nothing to verify or re-check.',
		counts: countBy([]),
		unconfirmed: countBy([]),
		findings: [],
		closedBy: 'find-empty',
		at: new Date().toISOString(),
	};
	writeRecord(root, reviewFile(root, head, PEER_AXIS), record);
	return record;
}

// A word as the reviewer's shell rules read it: plain, or in single quotes, where nothing is expanded.
const shellWord = (w) => (/^[A-Za-z0-9_\-.,/:=@%+]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);
const SHELL_SYNTAX = /[|&;<>()$`\\"'*?{}[\]~!#]/;

// The runs of one commit's peer step, in the order they were made.
export function peerRuns(root, head) {
	try {
		const log = readJson(peerRunsFile(root, head));
		return Array.isArray(log?.runs) ? log.runs : [];
	} catch {
		return [];
	}
}

// Runs one claim's command for the peer step and keeps what it did. The command is the program and its words, run without a shell (a
// word that looks like shell syntax is only text), in the worktree, judged first by the reviewer's own shell rules (scripts/guard-lib.mjs),
// with a time limit and a bounded output. The log keeps the command, the exit code and a redacted tail; a finding is confirmed only by
// citing such a run made at the same commit. -> { id, exitCode, ms, file, timedOut }
export async function reviewRun({ root, head, argv, timeoutMs = PEER_RUN_TIMEOUT_MS, patterns = [], secrets = [], stage = null, ctx = {} }) {
	let words = (Array.isArray(argv) ? argv : []).map(String);
	if (words.length === 1 && /\s/.test(words[0])) {
		if (SHELL_SYNTAX.test(words[0]))
			throw new QaError(
				'review run takes the program and its arguments as separate words, with no shell syntax (pipe, redirect, ;, &&, $, quotes): it runs without a shell',
			);
		words = words[0].trim().split(/\s+/);
	}
	if (!words.length || !words[0]) throw new QaError('review run needs a command after --');
	const full = atHead(root, head);
	cleanTree(root, 'a peer run');
	const command = words.map(shellWord).join(' ');
	if (words.some((w) => /(^|\/)qa\.mjs$/.test(w))) throw new QaError('review run does not run qa.mjs itself');
	const verdict = evaluate(command, { role: 'reviewer', cwd: root, root, ...ctx });
	if (verdict.deny) throw new QaError(verdict.reason);
	const started = Date.now();
	const ran = await runBounded(words, { cwd: root, timeoutMs });
	const ms = Date.now() - started;
	// the tree was clean before the run, so whatever is changed now the run did (a report a test writes, a file it touched): put it back,
	// or every later stage would be refused for a dirty tree that a read-only reviewer cannot clean
	const restored = restoreTree(root);
	const tail = logTail(ran.text, patterns, secrets);
	const id = peerRuns(root, full).reduce((n, r) => Math.max(n, Number(r.id) || 0), 0) + 1;
	const rel = path.join('.dev-factory', 'review', 'peer', `${full}-run-${id}.txt`);
	fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), tail.text, { flag: 'wx' });
	const entry = {
		id,
		head: full,
		stage,
		command,
		exitCode: ran.exitCode,
		ms,
		timedOut: ran.timedOut,
		bytes: ran.bytes,
		file: rel,
		sha256: createHash('sha256').update(tail.text).digest('hex'),
		redactions: tail.redactions,
		...(restored.length ? { restored } : {}),
		at: new Date().toISOString(),
	};
	writeRecord(root, peerRunsFile(root, full), { head: full, runs: [...peerRuns(root, full), entry] });
	return { id, exitCode: ran.exitCode, ms, file: rel, timedOut: ran.timedOut, restored };
}

// Puts the tree back to HEAD after a claim run: a changed or deleted tracked file is checked out again, a new file is removed. Only what
// dirtyFiles reports, so ignored files (build output, caches) and the factory's own folders stay. -> the paths put back
function restoreTree(root) {
	const left = dirtyFiles(root);
	for (const f of left) {
		const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', f], { cwd: root, stdio: 'ignore' }).status === 0;
		if (tracked) execFileSync('git', ['checkout', '--', f], { cwd: root, stdio: 'ignore' });
		else fs.rmSync(path.join(root, f), { force: true, recursive: true });
	}
	return left;
}

// Runs a program in its own process group, keeping the newest PEER_RUN_KEEP_BYTES of its output (stdout and stderr together). At the
// time limit, or when this process is told to stop, the whole group is killed, so a test runner's children do not outlive the run.
function runBounded(words, { cwd, timeoutMs }) {
	return new Promise((resolve) => {
		const chunks = [];
		let kept = 0;
		let bytes = 0;
		let timedOut = false;
		let finished = false;
		let child;
		const killGroup = () => {
			try {
				process.kill(-child.pid, 'SIGKILL');
			} catch {
				try {
					child.kill('SIGKILL');
				} catch {
					/* already gone */
				}
			}
		};
		const onSignal = (sig) => {
			killGroup();
			process.exit(sig === 'SIGINT' ? 130 : 143);
		};
		const finish = (exitCode, extra = '') => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeListener(s, onSignal);
			if (child?.pid) killGroup(); // anything the command left running in its group
			child?.unref(); // a kill the system refused leaves the command running: this process does not wait for it
			child?.stdout?.destroy();
			child?.stderr?.destroy();
			resolve({ exitCode, timedOut, bytes, text: Buffer.concat(chunks).toString('utf8') + extra });
		};
		const take = (b) => {
			bytes += b.length;
			chunks.push(b);
			kept += b.length;
			while (chunks.length > 1 && kept - chunks[0].length >= PEER_RUN_KEEP_BYTES) kept -= chunks.shift().length;
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
			// a process that escaped the group may hold the output open: give up waiting for it shortly after
			setTimeout(() => finish(124, `\n[stopped after ${timeoutMs} ms]\n`), 2000).unref();
		}, timeoutMs);
		try {
			child = spawn(words[0], words.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
		} catch (e) {
			finish(127, `${e.message}\n`);
			return;
		}
		for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(s, onSignal);
		child.stdout.on('data', take);
		child.stderr.on('data', take);
		child.on('error', (e) => finish(127, `${e.message}\n`));
		child.on('close', (code, signal) =>
			finish(timedOut ? 124 : code ?? (signal ? 137 : 1), timedOut ? `\n[stopped after ${timeoutMs} ms]\n` : ''),
		);
	});
}

// The newest finished run of this ticket made at the given head, so a caller never has to know the run number. With a base,
// a run made earlier on the branch for the same change also counts (reported as carriedFrom).
// lane 'hil' finds the flasher's walk on a board instead.
export function runForKey(root, key, head, base = null, lane = null) {
	const dir = stateDir(root);
	if (!fs.existsSync(dir)) return null;
	const runs = fs
		.readdirSync(dir)
		.map((f) => /^run-(\d+)\.json$/.exec(f))
		.filter(Boolean)
		.map((m) => ({ n: Number(m[1]), m: readJson(path.join(dir, m[0])) }))
		// a hil walk (the flasher's run on a board) proves the board, not the PR's QA: the builder's run is the one verified
		.filter(({ m }) => m.key === key && m.verdict && (m.lane ?? null) === lane)
		.sort((a, b) => b.n - a.n);
	const exact = runs.find(({ m }) => m.head.startsWith(head) || head.startsWith(m.head));
	if (exact) return exact.m;
	const older = base && runs.find(({ m }) => m.verdict === 'pass' && carried(root, m, head, base));
	return older ? { ...older.m, carriedFrom: older.m.head } : null;
}

// What stands between a builder's .dev-factory/build.done and a hand-off a reviewer can start on: the tree is committed, QA passed at
// HEAD (or the change is recorded as not applicable), and the file names the commit QA was made at. The file existing proves none of
// that, and a premature one costs review rounds and is caught only at ship. Returns the problems, empty when the build is ready.
// noAttribution is what ship checks too (git.agentAttribution off): a commit ship would refuse is not ready for review either.
export function buildReadiness({
	root,
	key,
	doneText = '',
	base = baseFor(root),
	noAttribution = false,
	sizeBudget = null,
	firmware = [],
	release = null,
}) {
	const problems = [];
	const dirty = dirtyFiles(root);
	if (dirty.length) problems.push(`working tree is not clean (commit first): ${dirty.slice(0, 5).join(', ')}`);
	const full = git(root, 'rev-parse', 'HEAD');
	let qaHead = null;
	if (key) {
		try {
			qaHead = verify({ root, head: full, key, base, noAttribution, headName: 'HEAD', sizeBudget, firmware, release }).head;
		} catch (e) {
			if (!(e instanceof QaError)) throw e;
			problems.push(e.message);
		}
	}
	const named = (String(doneText).match(/\b[0-9a-f]{7,40}\b/gi) ?? []).map((s) => s.toLowerCase());
	if (!named.length) problems.push('build.done names no commit: write the QA head (a commit sha) into it');
	else if (!named.some((s) => full.startsWith(s) || (qaHead && qaHead.startsWith(s))))
		problems.push(`build.done names ${named[0]}, which is not the QA head${qaHead ? ` ${qaHead.slice(0, 9)}` : ''} or HEAD ${full.slice(0, 9)}`);
	return problems;
}

// Whether the worktree's .dev-factory/build.done is a hand-off the stop gate accepts: the file exists, buildReadiness (with the key
// and base of run.json, and the attribution rule ship applies) finds nothing, and a bug ticket has a recorded root cause. The stop
// gate and `qa.mjs build-ready` (which the scheduler's wait loops run) both ask this, so the two cannot disagree. A check that
// breaks is a problem, never a pass. Returns the problems, empty when the build is ready.
export function buildReadyProblems({ root }) {
	const file = path.join(root, '.dev-factory', 'build.done');
	if (!fs.existsSync(file)) return ['no .dev-factory/build.done'];
	try {
		const run = readJson(path.join(root, '.dev-factory', 'run.json'));
		if (!run?.key) return ['.dev-factory/run.json names no ticket key, so the QA run behind build.done cannot be found'];
		let config = {};
		try {
			config = loadConfig(undefined, { from: root });
		} catch {
			/* unreadable settings: the strict default below */
		}
		const problems = buildReadiness({
			root,
			key: run.key,
			doneText: fs.readFileSync(file, 'utf8'),
			noAttribution: config.git?.agentAttribution !== true,
			sizeBudget: config.qa?.firmware?.sizeBudget ?? null,
			firmware: qaFirmwareProjects(config),
			release: releaseFromRun(root),
		});
		if (run.kind === 'bug' && !debugLib.status(root).hasRootCause)
			problems.push('this is a bug ticket and no root cause is recorded (qa.mjs debug status)');
		return problems;
	} catch (e) {
		return [`build.done could not be checked: ${e.message}`];
	}
}

// Commits of a run belong to the person who ran it: an author, committer or trailer naming an agent is refused.
export function attributionProblems(root, head, base) {
	let log = '';
	try {
		log = git(root, 'log', `${base}..${head}`, '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e');
	} catch {
		return [`the commits of ${head} could not be read against ${base}, so their authorship was not checked`];
	}
	const out = [];
	for (const entry of log
		.split('\x1e')
		.map((e) => e.trim())
		.filter(Boolean)) {
		const [sha, an, ae, cn, ce, body] = entry.split('\x1f');
		if (/claude|anthropic/i.test(`${an} ${ae} ${cn} ${ce}`))
			out.push(`commit ${sha} is authored or committed by an agent identity (${an} <${ae}>)`);
		else if (/co-authored-by[^\n]*(claude|anthropic)|noreply@anthropic\.com|generated with[^\n]{0,40}claude/i.test(body ?? ''))
			out.push(`commit ${sha} carries an agent attribution line`);
	}
	return out;
}

// headName says what `head` is in a problem: the PR head at ship, HEAD at build time (there is no PR yet).
export function verify({
	root,
	head,
	run,
	key,
	requireReview = false,
	specialistAxes = {},
	base = baseFor(root),
	noAttribution = false,
	headName = 'the PR head',
	prTitle,
	peer = null,
	sizeBudget = null,
	firmware = [],
	release = null,
}) {
	if (!head) throw new QaError('verify needs --head');
	// a draft opened for a blocked task (blocked.publishPartial) is not a finished PR, whatever its QA says
	if (typeof prTitle === 'string' && /^\s*\[wip\]/i.test(prTitle)) throw new QaError('the PR is a work-in-progress draft ([WIP] title)');
	if (run == null && !key) throw new QaError('verify needs --run or --key');
	const problems = [];
	let full = head;
	try {
		full = git(root, 'rev-parse', '--verify', `${head}^{commit}`);
	} catch {
		/* not a commit here: the prefix comparisons below report it */
	}
	let manifest;
	if (run != null) {
		manifest = loadRun(root, run);
	} else {
		manifest = runForKey(root, key, head, base);
		if (!manifest) {
			const na = naPath(root, key);
			if (!fs.existsSync(na)) throw new QaError(`no QA run at ${head.slice(0, 9)} and no not-applicable record for ${key}`);
			manifest = readJson(na);
		}
	}
	let carriedFrom = manifest.carriedFrom ?? null;
	if (!manifest.head.startsWith(head) && !head.startsWith(manifest.head)) {
		if (!carriedFrom && carried(root, manifest, full, base)) carriedFrom = manifest.head;
		if (!carriedFrom)
			problems.push(
				headName === 'the PR head'
					? `manifest head ${manifest.head.slice(0, 9)} is not the PR head ${head.slice(0, 9)}`
					: `QA was run at ${manifest.head.slice(0, 9)}, not at ${headName} ${head.slice(0, 9)}`,
			);
	}
	if (manifest.verdict !== 'pass' && manifest.verdict !== 'not_applicable') problems.push(`verdict is ${manifest.verdict ?? 'open'}`);
	try {
		checkCases(root, manifest);
	} catch (e) {
		if (!(e instanceof QaError)) throw e;
		problems.push(e.message);
	}
	// a run with a scope walked part of a hil task's cases: every case of the folder must have passed in it or in the flasher's walk
	// on a board at the same head, and that walk must still match its own cases
	if (Array.isArray(manifest.scope) && manifest.key) problems.push(...splitWalkProblems({ root, manifest, base }));
	// qa.firmware.sizeBudget set and the diff changing firmware: the run must hold a size check of this build within the budget, as
	// growth past it is invisible to every other check (the firmware still boots, until the day a partition is full)
	if (manifest.verdict !== 'not_applicable' && firmware.length) {
		// a mixed repository: each touched ESP-IDF project whose budget is set needs its own size check (a PlatformIO build has no
		// idf.py size --diff to judge)
		const fw = firmwareChanges(root, manifest.profile, base);
		for (const p of firmware) {
			if (p.toolchain !== 'idf' || !sizeBudgetSet(p.sizeBudget)) continue;
			const files = fw.filter((f) => inProject(f, p));
			if (files.length && !(manifest.evidence ?? []).some((e) => e.type === 'size' && e.ok && e.project === p.dir))
				problems.push(
					`the diff changes the firmware project ${p.dir} (${files.slice(0, 3).join(', ')}) and its size budget is set, so the run needs a size check of that project within the budget: record its idf.py size --diff output on a fw case of the project with --size`,
				);
		}
	} else if (manifest.verdict !== 'not_applicable' && sizeBudgetSet(sizeBudget)) {
		const fw = firmwareChanges(root, manifest.profile, base);
		if (fw.length && !(manifest.evidence ?? []).some((e) => e.type === 'size' && e.ok))
			problems.push(
				`the diff changes firmware (${fw.slice(0, 3).join(', ')}) and qa.firmware.sizeBudget is set, so the run needs a size check within the budget: record idf.py size --diff output on a fw case with --size`,
			);
	}
	// a firmware release: the release check at this head, and no secure-version bump without a person's label
	if (release) problems.push(...releaseProblems({ root, heads: [full, manifest.head], base, release }));
	for (const e of manifest.evidence ?? []) {
		const f = path.join(root, e.file);
		if (!fs.existsSync(f)) problems.push(`evidence missing: ${e.file}`);
		else if (sha256(f) !== e.sha256) problems.push(`evidence changed since recorded: ${e.file}`);
	}
	let peerSkipped = null;
	if (requireReview) {
		const peerOn = peer?.enabled === true;
		const st = reviewStatus({ root, head: carriedFrom ? full : manifest.head, specialistAxes, base, peer: peerOn ? peer : null });
		for (const axis of [...AXES, ...st.triggered, ...(peerOn ? [PEER_AXIS] : [])]) {
			const a = st.axes[axis];
			if (!a) problems.push(`review step ${axis} is not recorded at ${st.head.slice(0, 9)}`);
			else if (a.skipped) {
				// only the peer step is ever skipped, and only by the scheduler, saying why
				if (axis !== PEER_AXIS || a.by !== 'scheduler') problems.push(`review step ${axis} was skipped, and only the scheduler skips it`);
				else if (String(a.reason ?? '').trim().length < MIN_SKIP_REASON_CHARS)
					problems.push(`review step ${axis} was skipped without a reason`);
				else peerSkipped = a.reason;
			} else if (a.closedBy === 'find-empty') {
				// qa.mjs closed the peer axis itself because the find stage claimed nothing: there was nothing for the verify and
				// recheck reviewers to do, so no reviewer wrote this record and none should have
				if (axis !== PEER_AXIS) problems.push(`review step ${axis} cannot be closed by an empty find`);
			} else if (a.by !== 'reviewer') problems.push(`review step ${axis} was not recorded by a reviewer agent`);
			else if (a.blocking > 0) problems.push(`review step ${axis} has ${a.blocking} open Critical or High finding(s)`);
			if (a) {
				const file = reviewFile(root, a.carriedFrom ?? st.head, axis);
				const wrong = ledgerProblem(root, file, fs.existsSync(file) ? readJson(file) : null);
				if (wrong) problems.push(`review step ${axis}: ${wrong}`);
			}
		}
	}
	if (noAttribution) problems.push(...attributionProblems(root, carriedFrom ? full : manifest.head, base));
	if (problems.length) throw new QaError(`verify failed: ${problems.join('; ')}`);
	return {
		ok: true,
		verdict: manifest.verdict,
		head: manifest.head,
		...(manifest.cases ? { caseSummary: manifest.caseSummary ?? caseSummary(manifest.cases) } : {}),
		...(carriedFrom ? { carriedFrom, prHead: full } : {}),
		...(peerSkipped ? { peerSkipped } : {}),
	};
}

function splitWalkProblems({ root, manifest, base }) {
	const out = [];
	const passed = new Set((manifest.cases ?? []).filter((c) => c.status === 'pass').map((c) => c.slug));
	let rest = listCases(root, manifest.key).filter((s) => !passed.has(s));
	if (!rest.length) return out;
	const hil = runForKey(root, manifest.key, manifest.head, base, 'hil');
	if (!hil) return [`no hil walk at ${manifest.head.slice(0, 9)} for the cases this run did not cover: ${rest.join(', ')}`];
	if (hil.verdict !== 'pass') out.push(`the hil walk (run ${hil.run}) verdict is ${hil.verdict}`);
	try {
		checkCases(root, hil);
	} catch (e) {
		if (!(e instanceof QaError)) throw e;
		out.push(`hil walk: ${e.message}`);
	}
	for (const e of hil.evidence ?? []) {
		const f = path.join(root, e.file);
		if (!fs.existsSync(f)) out.push(`hil walk evidence missing: ${e.file}`);
		else if (sha256(f) !== e.sha256) out.push(`hil walk evidence changed since recorded: ${e.file}`);
	}
	const hilPassed = new Set((hil.cases ?? []).filter((c) => c.status === 'pass').map((c) => c.slug));
	rest = rest.filter((s) => !hilPassed.has(s));
	if (rest.length) out.push(`cases not passed in either walk: ${rest.join(', ')}`);
	return out;
}

export function learningsCheck({ root, key, bodyFile }) {
	if (!key) throw new QaError('learnings check needs --key');
	const dir = path.join(root, '.dev-factory');
	const reviewDir = path.join(dir, 'review');
	const counts = fs.existsSync(reviewDir)
		? fs
				.readdirSync(reviewDir)
				.filter((f) => f.endsWith('.json'))
				.map((f) => readJson(path.join(reviewDir, f)).counts)
		: [];
	const required = learningRequired({ debugRounds: debugLib.listRecords(root).length, reviewCounts: counts });
	const file = path.join(dir, 'learnings.md');
	if (!fs.existsSync(file)) {
		if (required) throw new QaError(`learnings check failed: .dev-factory/learnings.md is required because ${required}`);
		return { ok: true, required: false };
	}
	const text = fs.readFileSync(file, 'utf8');
	const problems = lintLearnings(text);
	const leaks = scrubFindings(text);
	if (leaks.length) problems.push(`holds raw data (${leaks[0].rule}); keep ids and aggregates only`);
	if (bodyFile) {
		const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
		const want = parseLearnings(text).map((e) => e.text);
		const have = parseLearnings(body).map((e) => e.text);
		if (!want.every((t) => have.includes(t)))
			problems.push('the PR body does not carry the "## Learnings" section from .dev-factory/learnings.md');
	}
	if (problems.length) throw new QaError(`learnings check failed: ${problems.join('; ')}`);
	return { ok: true, required: !!required };
}

// The repository's own check of its agent docs: the docsCheck setting when it names a command, else the package.json "docs:check"
// script when there is one; "off" runs nothing. It runs with PATH and HOME only, like report.command, and is read from the base
// branch's package.json so the branch under check cannot choose the command.
export function docsCheckCommand(root, setting, base) {
	if (setting === 'off') return null;
	if (typeof setting === 'string' && setting) return setting;
	let pkg;
	try {
		pkg = JSON.parse(git(root, 'show', `${base}:package.json`));
	} catch {
		return null;
	}
	if (typeof pkg?.scripts?.['docs:check'] === 'string') return 'npm run --silent docs:check';
	return null;
}

// The project-architecture standard's own checker, when the base branch follows the standard and has none of its own above.
function docsCheckFor(root, setting, base) {
	const own = docsCheckCommand(root, setting, base);
	if (own || setting === 'off') return own;
	try {
		git(root, 'cat-file', '-e', `${base}:agents-standard.json`);
		git(root, 'cat-file', '-e', `${base}:scripts/docs-check.mjs`);
		return 'node scripts/docs-check.mjs';
	} catch {
		return null;
	}
}

// Runs a docs check command in root with PATH and HOME only; returns the last lines of its output on failure, else null.
function runDocsCheck(root, command) {
	const r = spawnSync('sh', ['-c', command], {
		cwd: root,
		encoding: 'utf8',
		timeout: 300_000,
		env: { PATH: process.env.PATH, HOME: process.env.HOME },
	});
	if (r.status === 0) return null;
	const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-15).join('\n');
	return `the repository's docs check (${command}) failed${r.error ? `: ${r.error.message}` : ''}:\n${out}`;
}

// qa.mjs docs check: the repository's docs check on the worktree as it stands, the command chosen from the base branch.
export function docsCheck({ root, base = baseFor(root), setting = null }) {
	const command = docsCheckFor(root, setting, base);
	if (!command) return { ok: true, command: null };
	const failed = runDocsCheck(root, command);
	if (failed) throw new QaError(failed);
	return { ok: true, command };
}

export function promoteCheck({ root, base = baseFor(root), cap = 15, keys = true, docsCheck = null, patterns = [] }) {
	const names = git(root, 'diff', '--name-only', '--no-renames', `${base}...HEAD`).split('\n').filter(Boolean);
	const files = names.map((p) => {
		let before = '';
		let isNew = false;
		try {
			before = git(root, 'show', `${base}:${p}`);
		} catch {
			isNew = true;
		}
		return { path: p, before, isNew, after: fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), 'utf8') : '' };
	});
	// the index a feature doc must be named in: every AGENTS.md as the branch has it
	const indexText = git(root, 'ls-files')
		.split('\n')
		.filter((p) => isAgentsFile(p))
		.map((p) => fs.readFileSync(path.join(root, p), 'utf8'))
		.join('\n');
	const problems = checkPromotion(files, { cap, keys, indexText });
	// a promoted rule is read by every later run and by whoever reads the repository: the lines it adds are scrubbed like a PR body
	for (const f of files) {
		const had = new Set(f.before.split('\n'));
		const added = f.after
			.split('\n')
			.filter((l) => !had.has(l))
			.join('\n');
		for (const x of scrubFindings(added, patterns).slice(0, 10)) problems.push(`${f.path}: an added line holds a ${x.rule} (${x.sample})`);
	}
	// a repository that checks its own docs (budgets, banned task keys) fails its CI on a promotion that breaks them: run it here first
	const command = problems.length ? null : docsCheckFor(root, docsCheck, base);
	if (command) {
		const failed = runDocsCheck(root, command);
		if (failed) problems.push(failed);
	}
	if (problems.length) throw new QaError(`promote check failed: ${problems.join('; ')}`);
	return { ok: true, files: names.length, docsCheck: command };
}

// Learned rules whose named paths the repository at ref no longer has; read from git so it works on any ref without a checkout.
export function promoteAudit({ root, ref = 'HEAD' }) {
	const tracked = git(root, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
	const files = new Set(tracked);
	const dirs = new Set();
	for (const f of tracked) for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
	const docs = tracked.filter((p) => isAgentsFile(p) || isFeatureDoc(p)).map((p) => ({ path: p, text: git(root, 'show', `${ref}:${p}`) }));
	const stale = staleRules(docs, (p) => files.has(p) || dirs.has(p));
	return { ref, docs: docs.length, stale };
}

export function scrubFile({ file, patterns = [] }) {
	if (!file) throw new QaError('scrub needs --file');
	if (!fs.existsSync(file)) throw new QaError(`no such file: ${file}`);
	const findings = scrubFindings(fs.readFileSync(file, 'utf8'), patterns);
	if (findings.length) {
		const list = findings.slice(0, 10).map((f) => `line ${f.line}: ${f.rule} (${f.sample})`);
		throw new QaError(`scrub failed, ${findings.length} finding(s): ${list.join('; ')}`);
	}
	return { ok: true, file };
}

function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--') break;
		if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
		else out._.push(argv[i]);
	}
	return out;
}

function cfg() {
	try {
		return loadConfig(); // the defaults with the repository's dev-factory.config.json merged over them
	} catch {
		return {};
	}
}
// verify decides which review steps a branch needs from the settings: one it cannot read would drop the data, infra, security, firmware and hardware
// steps without a word, so verify refuses instead of passing on the defaults.
function cfgOrRefuse() {
	try {
		return loadConfig();
	} catch (e) {
		throw new QaError(
			`verify cannot read the settings (${e?.message ?? e}), so the data, infra, security, firmware and hardware steps cannot be known; fix the file and run it again`,
		);
	}
}
const scrubPatterns = () => cfg().telemetry?.scrubPatterns ?? [];
// every value of an option that may repeat (--header A --header B)
const multi = (argv, name) => argv.flatMap((x, i) => (x === `--${name}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
// Literal secrets to keep out of kept evidence: the values of the environment variables env.json names in `secretEnv`
// (the test account's password, a token the case sends). Their names are recorded, their values never.
function qaSecrets(root) {
	try {
		const names = readJson(path.join(root, '.dev-factory', 'env.json')).secretEnv;
		return (Array.isArray(names) ? names : []).map((n) => process.env[n]).filter(Boolean);
	} catch {
		return [];
	}
}

// The run.json the scheduler wrote for the agent now running in this worktree, or null.
function runJson(root) {
	try {
		return readJson(path.join(root, '.dev-factory', 'run.json'));
	} catch {
		return null;
	}
}

// Records are what the scheduler and the stop gate trust, so only the role dispatched for the job may write them.
function requireRole(root, role, what) {
	const run = runJson(root);
	if (run?.role !== role) throw new QaError(`only the ${role} the scheduler dispatched ${what} (run.json role ${run?.role ?? 'none'})`);
	return run;
}

// The peer step's stages and runs belong to the reviewer the scheduler dispatched for the peer axis.
function requirePeer(root, what) {
	const run = requireRole(root, 'reviewer', what);
	if (run.axis !== PEER_AXIS) throw new QaError(`only the peer reviewer ${what} (run.json axis ${run.axis ?? 'none'})`);
	return run;
}

function debugCommand({ root, args, a }) {
	const [sub] = a._;
	const caps = cfg().debug ?? {};
	if (['open', 'run', 'record', 'block', 'request-capture'].includes(sub))
		requireRole(root, 'debugger', `opens, runs, records or blocks a debug round (debug ${sub})`);
	switch (sub) {
		case 'open':
			return debugLib.open({
				root,
				trigger: a.trigger,
				command: a.command,
				output: a['output-file'] && fs.existsSync(a['output-file']) ? fs.readFileSync(a['output-file'], 'utf8') : '',
				caps,
			});
		case 'run': {
			const dash = args.indexOf('--');
			if (dash < 0) throw new QaError('debug run needs -- before the command');
			return debugLib.runLoop({ root, id: Number(a.id), command: args.slice(dash + 1).join(' '), branch: runJson(root)?.branch });
		}
		case 'record':
			return debugLib.record({
				root,
				id: Number(a.id),
				loop: a.loop,
				rootCause: a['root-cause'],
				evidence: a.evidence,
				fixPlan: a['fix-plan'],
				validationPlan: a['validation-plan'],
				caps,
				scrubPatterns: scrubPatterns(),
			});
		case 'request-capture': {
			// the settings of the worktree's own repository decide whether it has a board, whatever directory the agent's shell is in
			let conf = {};
			try {
				conf = loadConfig(undefined, { from: root });
			} catch {
				/* unreadable settings: no board known, refused below */
			}
			const key = runJson(root)?.key;
			return debugLib.requestCapture({
				root,
				id: Number(a.id),
				cases: multi(args, 'case'),
				reason: a.reason,
				app: a.app ?? '.',
				fwCases: key
					? listCaseFiles(root, key)
							.filter((c) => c.kind === 'fw')
							.map((c) => c.slug)
					: [],
				// a mixed repository with a hil project has a board to capture on, as a hil environment does
				envType: firmwareProjects(conf).some((p) => p.type === 'hil') ? 'hil' : conf.environment?.type ?? null,
				caps: conf.debug ?? caps,
			});
		}
		case 'status':
			return debugLib.status(root, caps);
		case 'block':
			return debugLib.block({ root, reason: a.reason });
		default:
			throw new QaError('usage: qa.mjs debug open|run|record|request-capture|status|block');
	}
}

// The sub-commands that read or write a tree (every one that uses `root` below); the others take a file and need no worktree.
const READS_TREE = new Set([
	'start',
	'retries',
	'bench',
	'build-ready',
	'record',
	'probe',
	'done',
	'mark-na',
	'verify',
	'learnings',
	'promote',
	'docs',
	'review',
	'debug',
	'show',
	'release',
]);

async function main() {
	const [cmd, ...rest] = process.argv.slice(2);
	const a = parseArgs(rest);
	const num = (v) => (v == null ? null : Number(v));
	try {
		// The tree is worked out only for a command that reads one: `scrub` and `ticket` read a file they are given, and the scheduling
		// session runs them while agents are bound to several worktrees, where naming one tree is impossible and not needed.
		const root = READS_TREE.has(cmd) ? (a.worktree ? repoRoot(a.worktree) : workRoot({ cwd: process.cwd() })) : null;
		let result;
		switch (cmd) {
			case 'start':
				result = start({
					root,
					key: a.key,
					profile: a.profile,
					lane: a.lane ?? null,
					maxFixAttempts: fixBudget(cfg().caps?.maxQaFixAttempts),
				});
				break;
			case 'retries':
				if (!a.key) throw new QaError('retries needs --key');
				result = qaRetries({ root, key: a.key, since: a.since ?? passStart(root) });
				break;
			case 'build-ready': {
				// read-only; one JSON line, exit 0 only when the hand-off is ready
				const problems = buildReadyProblems({ root });
				if (problems.length) {
					console.log(JSON.stringify({ ready: false, problems }));
					process.exit(1);
				}
				console.log(JSON.stringify({ ready: true, head: git(root, 'rev-parse', 'HEAD') }));
				process.exit(0);
			}
			case 'record':
				result = record({
					root,
					run: num(a.run),
					caseSlug: a.case,
					status: a.status,
					assertion: a.assertion,
					screenshot: a.screenshot,
					video: a.video,
					log: a.log,
					kind: a.kind,
					evidenceFile: a['evidence-file'],
					serial: a.serial,
					exitCode: a['exit-code'] ?? null,
					junit: a.junit,
					size: a.size,
					backtrace: a.backtrace,
					coredump: a.coredump,
					sizeBudget: cfg().qa?.firmware?.sizeBudget ?? null,
					heapMinFree: cfg().qa?.firmware?.heapMinFreeBytes ?? null,
					project: a.project ?? null,
					firmware: qaFirmwareProjects(cfg()),
					step: num(a.step) ?? 1,
					patterns: scrubPatterns(),
					secrets: qaSecrets(root),
				});
				break;
			case 'probe':
				result = await probe({
					root,
					run: num(a.run),
					caseSlug: a.case,
					url: a.url,
					method: a.method,
					headers: [].concat(multi(rest, 'header')),
					body: a.body ?? null,
					bodyFile: a['body-file'],
					expectStatus: a['expect-status'],
					step: num(a.step),
					patterns: scrubPatterns(),
					secrets: qaSecrets(root),
					hostMap: cfg().environment?.hosts ?? {},
				});
				break;
			case 'done': {
				result = done({ root, run: num(a.run) });
				// qa.bench: time the walk against the merge base and keep it with the run; it never fails the gate
				const q = cfg().qa ?? {};
				if (q.bench === true)
					try {
						result = { ...result, bench: bench({ root, run: num(a.run), threshold: q.benchThreshold ?? 1.25 }) };
					} catch (e) {
						process.stderr.write(`qa: bench skipped (${e?.message ?? e})\n`);
					}
				break;
			}
			case 'bench': {
				const q = cfg().qa ?? {};
				result = q.bench === true ? bench({ root, run: num(a.run), threshold: q.benchThreshold ?? 1.25 }) : { enabled: false };
				break;
			}
			case 'mark-na':
				result = markNa({ root, key: a.key, profile: a.profile, reason: a.reason });
				break;
			case 'verify': {
				const settings = cfgOrRefuse();
				result = verify({
					root,
					head: a.head,
					run: num(a.run),
					key: a.key,
					requireReview: a['require-review'] === 'true',
					specialistAxes: settings.review?.specialistAxes,
					noAttribution: settings.git?.agentAttribution !== true,
					prTitle: a['title-file'] !== undefined ? fs.readFileSync(a['title-file'], 'utf8') : a.title,
					peer: settings.review?.peer,
					sizeBudget: settings.qa?.firmware?.sizeBudget ?? null,
					firmware: qaFirmwareProjects(settings),
					release: releaseFromRun(root),
				});
				break;
			}
			case 'release': {
				if (a._[0] === 'record') {
					// the builder's, in its QA phase, or a person's outside a run; never a read-only role's
					const run = runJson(root);
					if (run?.role && run.role !== 'builder')
						throw new QaError(`only the builder records a release check (run.json role ${run.role})`);
					const files = cfg().release?.sdkconfig;
					result = releaseRecord({ root, sbomFile: a.sbom, files: Array.isArray(files) && files.length ? files : null });
					if (!result.ok) {
						console.log(JSON.stringify(result, null, 2));
						process.exit(1);
					}
				} else if (a._[0] === 'status') {
					result = releaseStatus({ root, head: a.head });
					if (!result.ok) {
						console.log(JSON.stringify(result, null, 2));
						process.exit(1);
					}
				} else throw new QaError('usage: qa.mjs release record --sbom FILE | release status [--head SHA]');
				break;
			}
			case 'learnings':
				if (a._[0] !== 'check') throw new QaError('usage: qa.mjs learnings check --key KEY');
				result = learningsCheck({ root, key: a.key, bodyFile: a['body-file'] });
				break;
			case 'docs':
				if (a._[0] !== 'check') throw new QaError('usage: qa.mjs docs check');
				result = docsCheck({ root, setting: cfg().improvement?.docsCheck ?? null });
				break;
			case 'promote':
				if (a._[0] === 'audit') {
					result = promoteAudit({ root, ref: a.ref ?? 'HEAD' });
					break;
				}
				if (a._[0] !== 'check') throw new QaError('usage: qa.mjs promote check|audit [--ref R]');
				{
					const imp = cfg().improvement ?? {};
					result = promoteCheck({
						root,
						cap: imp.agentsRuleCap ?? 15,
						keys: imp.ruleKeys !== false,
						docsCheck: imp.docsCheck ?? null,
						patterns: scrubPatterns(),
					});
				}
				break;
			case 'review': {
				const specialistAxes = cfg().review?.specialistAxes;
				if (a._[0] === 'record') {
					const run = requireRole(root, 'reviewer', `for the ${a.axis} axis records a review`);
					if (run.axis !== a.axis)
						throw new QaError(`only the ${a.axis} reviewer records a ${a.axis} review (run.json axis ${run.axis ?? 'none'})`);
					result = reviewRecord({
						root,
						axis: a.axis,
						head: a.head,
						summary: a.summary,
						findings: a.findings,
						by: run.role,
						stage: run.stage ?? null,
						specialistAxes,
					});
				} else if (a._[0] === 'status') result = reviewStatus({ root, head: a.head, specialistAxes, peer: cfg().review?.peer });
				else if (a._[0] === 'skip') {
					// the scheduler clears the run's role before it records a skip; a run that still names one has an agent in it
					const run = runJson(root);
					if (run?.role)
						throw new QaError(
							`review skip is the scheduler's, recorded when no agent holds the run: run.json names the role ${run.role} (the scheduler writes role null first)`,
						);
					result = reviewSkip({ root, axis: a.axis, head: a.head, reason: a.reason });
				} else if (a._[0] === 'stage') {
					const run = requirePeer(root, 'records a peer stage');
					if (run.stage !== a.stage)
						throw new QaError(`only the peer reviewer of the ${a.stage} stage records it (run.json stage ${run.stage ?? 'none'})`);
					result = reviewStage({ root, stage: a.stage, head: a.head, findings: a.findings });
				} else if (a._[0] === 'run') {
					const run = requirePeer(root, 'runs a claim (review run)');
					if (!['verify', 'recheck'].includes(run.stage))
						throw new QaError(`review run is for the verify and recheck stages (run.json stage ${run.stage ?? 'none'})`);
					const dash = rest.indexOf('--');
					result = await reviewRun({
						root,
						head: a.head,
						argv: dash >= 0 ? rest.slice(dash + 1) : [],
						stage: run.stage,
						patterns: scrubPatterns(),
						secrets: qaSecrets(root),
						ctx: { key: run.key, branch: run.branch },
					});
				} else throw new QaError('usage: qa.mjs review record|status|stage|run|skip');
				break;
			}
			case 'ticket': {
				if (a._[0] === 'base' && a.file) {
					result = { base: parseBase(fs.readFileSync(a.file, 'utf8')) };
					break;
				}
				if (a._[0] === 'criteria' && a.file) {
					// read-only: docs/plans/<KEY>/criteria.md parsed, and the run.json decisions the assume path records for it
					const c = parseCriteria(fs.readFileSync(a.file, 'utf8'));
					const label = a['confirm-label'] ?? 'tasks.confirmLabel';
					result = {
						...c,
						decisions: c.assumed.map((item) => ({
							option: `Assumed criterion: ${item}`,
							why: 'the task had no acceptance criteria (tasks.missingCriteria assume)',
							followup: `a person confirms or corrects it and removes the ${label} label`,
						})),
					};
					break;
				}
				if (a._[0] === 'areas' && a.file) {
					result = { areas: parseAreas(fs.readFileSync(a.file, 'utf8')) };
					break;
				}
				if (a._[0] === 'remote' && a.file) {
					result = { remote: parseRemoteQa(fs.readFileSync(a.file, 'utf8')) };
					break;
				}
				if (a._[0] === 'blocked-by' && a.file) {
					result = {
						blockedBy: parseBlockedBy(fs.readFileSync(a.file, 'utf8'))
							.map((r) => normaliseRef(r))
							.filter(Boolean),
					};
					break;
				}
				if (a._[0] !== 'lint' || !a.file)
					throw new QaError(
						'usage: qa.mjs ticket lint --file F [--strict true] [--criteria-file C] | ticket criteria --file C | ticket base --file F | ticket remote --file F | ticket blocked-by --file F',
					);
				const text = fs.readFileSync(a.file, 'utf8');
				// A criteria file stands in for the description's criteria only when the owner chose tasks.missingCriteria propose or
				// assume; with block (the default), or settings that cannot be read, the flag is refused and nothing is relaxed.
				let criteria = null;
				if (a['criteria-file'] !== undefined) {
					let mode;
					try {
						mode = getSetting('tasks.missingCriteria', { config: loadConfig() });
					} catch (e) {
						throw new QaError(`ticket lint cannot read the settings (${e?.message ?? e}), so --criteria-file is refused`);
					}
					if (mode !== 'propose' && mode !== 'assume')
						throw new QaError(
							`ticket lint --criteria-file is used only when tasks.missingCriteria is propose or assume (it is ${mode ?? 'unset'})`,
						);
					criteria = fs.readFileSync(a['criteria-file'], 'utf8');
				}
				const problems = lintTicket(text, { strict: a.strict === 'true', criteria });
				if (problems.length) throw new QaError(`ticket lint failed: ${problems.join('; ')}`);
				result = criteria === null ? { ok: true } : { ok: true, criteriaFrom: criteriaFrom(text, { criteria }) };
				break;
			}
			case 'debug':
				result = debugCommand({ root, args: rest, a });
				break;
			case 'scrub':
				result = scrubFile({ file: a.file, patterns: scrubPatterns() });
				break;
			case 'size': {
				// read-only: an idf.py size --diff report judged against qa.firmware.sizeBudget, the same judgement a fw case's --size gets
				if (!a.file || !fs.existsSync(a.file)) throw new QaError('size needs --file, the output of idf.py size --format raw --diff');
				// --project: the budget of that project of environment.firmware
				const p = a.project != null ? qaFirmwareProjects(cfg()).find((x) => x.dir === cleanDir(a.project)) : null;
				if (a.project != null && !p) throw new QaError(`${a.project} is not a firmware project of environment.firmware`);
				const budget = (p ? p.sizeBudget : cfg().qa?.firmware?.sizeBudget) ?? {};
				result = { ...judgeSize(parseSizeDiff(fs.readFileSync(a.file, 'utf8')), budget), budget };
				break;
			}
			case 'show':
				result = loadRun(root, num(a.run));
				break;
			default:
				console.error(
					'usage: qa.mjs start|retries|bench|record|done|mark-na|verify|build-ready|show|review|learnings|promote|docs|scrub|size|release|debug|ticket (see header of this file)',
				);
				process.exit(3);
		}
		console.log(JSON.stringify(result, null, 2));
	} catch (err) {
		console.error(`qa: ${err.message}`);
		process.exit(err instanceof QaError ? err.code : 1);
	}
}

if (isMain(import.meta.url)) main();
