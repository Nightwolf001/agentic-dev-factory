// The QA report of a ticket's newest finished QA run, and where it goes. See scripts/report-lib.mjs for its shape.
//
//   report.mjs build --worktree W --key K [--pr URL] [--task-url URL] [--base REF] [--limit N]
//        writes .dev-factory/evidence/<KEY>/run-<N>/report.md (redacted, checked against the scrub rule, within --limit characters,
//        default 30000) and tldr.json beside summary.md, and prints {file, run, head, upload, tldr}: `upload` is the name a tracker
//        attaches it under (<KEY>-run-<N>-report.md), `head` the QA run's head cut to seven, which keys the TL;DR
//   report.mjs publish --worktree W --key K [--comments-file F] [--self LOGIN]
//        prints one JSON line saying what the scheduler does with report.md, by report.publish:
//          pr-comment   {action: 'pr-comment', edit, file}: edit is the id of the factory's own PR comment whose marker is `report`
//                       (from F, what `gh pr view <N> --json comments` printed, written by --self), or null to create one; without
//                       --self nothing is edited, so a person's look-alike comment is never rewritten
//          attachment   {action: 'attach', run, fileName: 'report.md', upload, file}
//          notion-page  {action: 'notion-page', title: '<KEY> QA report, run <N>', file}
//          command      runs report.command with sh -c in the main checkout (the repository the scheduler runs in, never the
//                       ticket's worktree, whose branch could change what it resolves), with only PATH, HOME, the variables
//                       report.commandEnv names and DF_REPORT_FILE (absolute), DF_REPORT_KEY and DF_REPORT_RUN in its environment
//                       (nothing is put into the command's text, and the scheduler's tokens are not passed), reads a {"url": "https://..."} line from what it prints and
//                       prints {action: 'command', url}, or exits 1 with the reason
//
// It writes no comment and calls no network itself: the scheduler is the only writer to the tracker and GitHub.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { baseFor, repoRoot } from '../bin/qa.mjs';
import { markerOf } from './comment-lib.mjs';
import { get, load } from './config.mjs';
import { build as coverageBuild } from './coverage.mjs';
import { runDir, uploadName } from './evidence-lib.mjs';
import { isMain } from './is-main.mjs';
import { buildReport, tldr as tldrOf } from './report-lib.mjs';
import { scrubFindings } from './scrub-lib.mjs';

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const tryJson = (f) => {
	try {
		return readJson(f);
	} catch {
		return null;
	}
};
const rel = (root, f) => path.relative(root, f).split(path.sep).join('/');

// The key's finished QA runs, oldest first
function finishedRuns(root, key) {
	const dir = path.join(root, '.dev-factory', 'qa');
	const runs = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
		.filter((f) => /^run-\d+\.json$/.test(f))
		.map((f) => tryJson(path.join(dir, f)))
		.filter((m) => m && m.key === key && m.verdict && Number.isInteger(m.run))
		.sort((a, b) => a.run - b.run);
	if (!runs.length) throw new Error(`no finished QA run for ${key} in ${root}`);
	return runs;
}

// The probes of a run, from the answers qa.mjs kept (redacted when they were kept; the report redacts them again)
function probesOf(root, m) {
	const out = [];
	for (const e of m.evidence ?? []) {
		if (e?.type !== 'probe') continue;
		const p = tryJson(path.join(root, e.file));
		if (!p) continue;
		out.push({
			case: e.case,
			step: e.step,
			method: p.method,
			// the record keeps the host and path, never the scheme or the query
			url: `${p.host ?? ''}${p.path ?? ''}`,
			expect: p.expectStatus ?? null,
			status: p.status,
			ok: !!p.ok,
			body: p.bodyExcerpt ?? '',
		});
	}
	return out;
}

// Each axis's findings: the record made at the run's head, else the newest one
function reviewOf(root, head) {
	const dir = path.join(root, '.dev-factory', 'review');
	const byAxis = new Map();
	for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.json')) : []) {
		const r = tryJson(path.join(dir, f));
		if (!r?.axis) continue;
		const have = byAxis.get(r.axis);
		const better = !have || (r.head === head && have.head !== head) || (have.head !== head && String(r.at) > String(have.at));
		if (better) byAxis.set(r.axis, r);
	}
	return [...byAxis.values()].flatMap((r) => (Array.isArray(r.findings) ? r.findings : []).map((f) => ({ axis: r.axis, ...f })));
}

// The values of the variables env.json names as secrets (the test account's password): removed wherever they appear
function secretsOf(root, env) {
	const names = tryJson(path.join(root, '.dev-factory', 'env.json'))?.secretEnv;
	return (Array.isArray(names) ? names : []).map((n) => env[n]).filter(Boolean);
}

export function build({ root, key, pr = null, taskUrl = null, base, limit = 30000, cfg = load(), env = process.env, coverageImpl = coverageBuild }) {
	const runs = finishedRuns(root, key);
	const m = runs.at(-1);
	const patterns = cfg.telemetry?.scrubPatterns ?? [];
	const secrets = secretsOf(root, env);
	let coverage = null;
	try {
		coverage = coverageImpl({ root, base: base ?? baseFor(root), cfg });
	} catch {
		/* no diff or no coverage data to read: the section says none */
	}
	const review = reviewOf(root, m.head);
	const decisions = tryJson(path.join(root, '.dev-factory', 'run.json'))?.decisions;
	const decs = Array.isArray(decisions) ? decisions : [];
	const text = buildReport({
		key,
		runs,
		probes: probesOf(root, m),
		review,
		coverage,
		decisions: decs,
		links: { pr, task: taskUrl },
		secrets,
		patterns,
		maxBody: limit,
	});
	// redaction uses the same rules, so this holds unless a value slipped past it; then nothing is written
	const found = scrubFindings(text, patterns);
	if (found.length) throw new Error(`the report fails the scrub rule: ${found.map((f) => `line ${f.line}: ${f.rule} (${f.sample})`).join('; ')}`);
	const t = tldrOf({ key, runs, coverage, review, decisions: decs, url: pr });
	const dir = runDir(root, key, m.run);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'report.md');
	fs.writeFileSync(file, text);
	fs.writeFileSync(path.join(dir, 'tldr.json'), JSON.stringify(t, null, 2) + '\n');
	return {
		file: rel(root, file),
		run: m.run,
		head: String(m.head ?? '').slice(0, 7),
		upload: uploadName({ key, run: m.run, name: 'report.md' }),
		tldr: t,
	};
}

// The PR comment that holds the report: the newest whose marker line (its last line) is `report`. -> the id to PATCH, or null.
// gh's own `id` is a node id; the REST id is the number in the comment's URL.
function reportComment(comments, self) {
	const list = Array.isArray(comments) ? comments : Array.isArray(comments?.comments) ? comments.comments : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const c = list[i];
		const author = c?.author?.login ?? c?.author ?? null;
		if (self == null || String(author) !== String(self)) continue;
		const last =
			String(c?.body ?? '')
				.trimEnd()
				.split('\n')
				.at(-1) ?? '';
		if (!/^\s*\[dev-factory\]/i.test(last) || markerOf(last)?.name !== 'report') continue;
		const id = /#issuecomment-(\d+)$/.exec(String(c?.url ?? ''))?.[1] ?? (Number.isInteger(c?.databaseId) ? String(c.databaseId) : null);
		if (id) return id;
	}
	return null;
}

// The repository the scheduler runs in: the folder that holds the git directory shared by every worktree of the ticket's repository
function mainCheckout(root) {
	const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore'],
	}).trim();
	return fs.realpathSync(path.dirname(common));
}

const runCommand = (cmd, env, cwd) => spawnSync('sh', ['-c', cmd], { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 20 });

export function publish({ root, key, comments = null, self = null, cfg = load(), env = process.env, run = null }) {
	const m = finishedRuns(root, key).at(-1);
	const file = path.join(runDir(root, key, m.run), 'report.md');
	if (!fs.existsSync(file)) throw new Error(`no report for ${key} run ${m.run}: run report.mjs build first`);
	const mode = get('report.publish', { config: cfg }) ?? 'pr-comment';
	if (mode === 'pr-comment') return { action: 'pr-comment', edit: reportComment(comments, self), file: rel(root, file) };
	if (mode === 'attachment')
		return {
			action: 'attach',
			run: m.run,
			fileName: 'report.md',
			upload: uploadName({ key, run: m.run, name: 'report.md' }),
			file: rel(root, file),
		};
	if (mode === 'notion-page') return { action: 'notion-page', title: `${key} QA report, run ${m.run}`, file: rel(root, file) };
	if (mode !== 'command') throw new Error(`report.publish ${JSON.stringify(mode)} is not one this script knows`);
	const cmd = get('report.command', { config: cfg });
	if (typeof cmd !== 'string' || !cmd.trim()) throw new Error('report.command is required when report.publish is command');
	const childEnv = {};
	for (const n of ['PATH', 'HOME', ...(get('report.commandEnv', { config: cfg }) ?? [])]) if (typeof env[n] === 'string') childEnv[n] = env[n];
	Object.assign(childEnv, { DF_REPORT_FILE: path.resolve(file), DF_REPORT_KEY: key, DF_REPORT_RUN: String(m.run) });
	const cwd = mainCheckout(root);
	const r = (run ?? runCommand)(cmd, childEnv, cwd);
	if (r?.error) throw new Error(`report.command could not run: ${r.error.code ?? r.error.message}`);
	if (r?.status !== 0)
		throw new Error(
			`report.command exited ${r?.status ?? 'without a status'}: ${
				String(r?.stderr ?? '')
					.trim()
					.split('\n')
					.at(-1) || 'no message'
			}`,
		);
	for (const line of String(r.stdout ?? '')
		.split('\n')
		.reverse()) {
		let j;
		try {
			j = JSON.parse(line.trim());
		} catch {
			continue;
		}
		if (typeof j?.url === 'string' && /^https:\/\/[^\s]+$/.test(j.url)) return { action: 'command', url: j.url };
	}
	throw new Error('report.command printed no {"url": "https://..."} line');
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const val = (n) => {
		const i = argv.indexOf(`--${n}`);
		const v = i >= 0 ? argv[i + 1] : undefined;
		return typeof v === 'string' && !v.startsWith('--') ? v : undefined;
	};
	try {
		const cmd = argv[0];
		if (cmd !== 'build' && cmd !== 'publish')
			throw new Error(
				'usage: report.mjs build --worktree W --key K [--pr URL] [--task-url URL] | publish --worktree W --key K [--comments-file F]',
			);
		const key = val('key');
		if (!key) throw new Error(`${cmd} needs --key`);
		const root = repoRoot(path.resolve(val('worktree') ?? process.cwd()));
		let out;
		if (cmd === 'build') {
			const limit = val('limit') === undefined ? 30000 : Number(val('limit'));
			if (!Number.isInteger(limit) || limit < 1000) throw new Error('--limit must be a whole number of characters, at least 1000');
			out = build({ root, key, pr: val('pr') ?? null, taskUrl: val('task-url') ?? null, base: val('base'), limit });
		} else {
			const f = val('comments-file');
			out = publish({ root, key, comments: f ? readJson(f) : null, self: val('self') ?? null });
		}
		console.log(JSON.stringify(out));
	} catch (e) {
		console.error(`report: ${e.message}`);
		process.exit(1);
	}
}
