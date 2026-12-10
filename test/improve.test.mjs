import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QaError, learningsCheck, promoteAudit, promoteCheck } from '../bin/qa.mjs';
import { entriesFromPrs, indexIsStale, learningRequired, lintLearnings, preload, promotionCandidates } from '../scripts/learnings-lib.mjs';
import { checkPromotion, pathsIn, staleRules } from '../scripts/promote-lib.mjs';
import * as debugLib from '../scripts/debug-lib.mjs';
import { append, buildTicketRecord, clusters, indexLearnings, readRuns } from '../scripts/run-record.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-imp-'));
const wt = (run) => {
	const root = tmp();
	fs.mkdirSync(path.join(root, '.dev-factory/review'), { recursive: true });
	fs.writeFileSync(path.join(root, '.dev-factory/run.json'), JSON.stringify(run));
	return root;
};
const review = (root, head, axis, counts) =>
	fs.writeFileSync(
		path.join(root, `.dev-factory/review/${head}-${axis}.json`),
		JSON.stringify({ axis, head, counts: { critical: 0, high: 0, medium: 0, low: 0, ...counts } }),
	);

const GOOD = `## Learnings
- A retry loop that keeps the connection open exhausts the api pool under load.
  scope: services/api
- Fixtures use invented device serials, never ones from production telemetry.
  scope: .
`;

test('learnings lint wants short scoped entries', () => {
	assert.deepEqual(lintLearnings(GOOD), []);
	assert.match(lintLearnings('- a lesson that is long enough to count\n')[0], /missing the indented "scope:"/);
	assert.match(lintLearnings('just prose')[0], /no entries/);
	assert.match(lintLearnings('- too short\n  scope: .\n').join(), /at least 20/);
	assert.match(lintLearnings(`- ${'x'.repeat(301)}\n  scope: .\n`).join(), /cap is 300/);
	assert.match(lintLearnings('- a lesson that is long enough to count\n  scope: ../etc\n').join(), /relative path prefix/);
	const four = Array.from({ length: 4 }, (_, i) => `- lesson number ${i} is long enough here\n  scope: .`).join('\n');
	assert.match(lintLearnings(four).join(), /at most 3/);
	assert.equal(learningRequired({ debugRounds: 1 }) !== null, true);
	assert.equal(learningRequired({ reviewCounts: [{ high: 1 }] }) !== null, true);
	assert.equal(learningRequired({ reviewCounts: [{ medium: 3 }] }), null);
});

test('learnings are required after a debug round or a High finding, validated, and must reach the PR body', () => {
	const root = wt({ key: 'APP-7' });
	assert.equal(learningsCheck({ root, key: 'APP-7' }).required, false);
	review(root, 'a1', 'spec', { high: 1 });
	assert.throws(
		() => learningsCheck({ root, key: 'APP-7' }),
		(e) => e instanceof QaError && /is required because a review round/.test(e.message),
	);
	const f = path.join(root, '.dev-factory/learnings.md');
	fs.writeFileSync(f, '- only a lesson without scope here\n');
	assert.throws(() => learningsCheck({ root, key: 'APP-7' }), /missing the indented "scope:"/);
	fs.writeFileSync(f, GOOD);
	assert.equal(learningsCheck({ root, key: 'APP-7' }).ok, true);
	const body = path.join(root, 'body.md');
	fs.writeFileSync(body, '## Description\nx\n');
	assert.throws(() => learningsCheck({ root, key: 'APP-7', bodyFile: body }), /PR body does not carry/);
	fs.writeFileSync(body, '## Description\nx\n\n' + GOOD);
	assert.equal(learningsCheck({ root, key: 'APP-7', bodyFile: body }).ok, true);
	fs.writeFileSync(f, '- user a@b.co hit the pool exhaustion bug\n  scope: .\n');
	assert.throws(() => learningsCheck({ root, key: 'APP-7' }), /raw data/);
});

test("merged PR bodies yield entries, candidates need two tickets or a person's promote comment", () => {
	const body = (t, scope = 'services/api') => `## Description\nx\n\n## Learnings\n- ${t}\n  scope: ${scope}\n\n## Deployment\nnone\n`;
	const prs = [
		{
			title: 'Fix: pool [APP-1]',
			body: body('Release the connection before the retry loop sleeps in the api pool'),
			mergedAt: '2026-10-01',
			comments: [],
		},
		{
			title: 'Fix: pool again [APP-2]',
			body: body('The api pool is exhausted when the retry loop keeps its connection open', 'services/api/lib'),
			mergedAt: '2026-10-05',
			comments: [],
		},
		{
			title: 'Feat: other [APP-3]',
			body: body('Mobile locale files need the Italian plural keys added together', 'clients/mobile'),
			mergedAt: '2026-10-06',
			comments: [],
		},
		{
			title: 'Feat: confirmed [APP-4]',
			body: body('Run the key parity scan after touching any locale file in mobile', 'clients/mobile/src/locales'),
			mergedAt: '2026-10-07',
			comments: [{ body: '/dev-factory promote' }],
		},
		{ title: 'no key in the title', body: body('This one is ignored because the title has no key at all'), mergedAt: '2026-10-08', comments: [] },
	];
	const entries = entriesFromPrs(prs);
	assert.equal(entries.length, 4);
	const c = promotionCandidates(entries, 2);
	assert.equal(c.length, 2);
	assert.deepEqual(c.find((x) => x.scope.startsWith('services/api')).tickets.sort(), ['APP-1', 'APP-2']);
	assert.equal(c.find((x) => x.scope.startsWith('clients/mobile')).confirmed, true);
});

test('preload picks the few learnings whose scope matches the ticket text', () => {
	const entries = [
		{ at: '2026-10-01', key: 'A-1', scope: 'services/api', text: 'Bound the retry loop in api handlers' },
		{ at: '2026-10-02', key: 'A-2', scope: 'clients/mobile', text: 'Add testIDs to every tappable' },
		{ at: '2026-10-03', key: 'A-3', scope: '.', text: 'Use invented identifiers in fixtures' },
	];
	const lines = preload({ entries, ticketText: 'Change services/api/lib/pool.ts so it releases connections' });
	assert.equal(lines.length, 2);
	assert.match(lines[0], /invented identifiers/);
	assert.ok(!lines.join().includes('testIDs'));
	assert.equal(preload({ entries, ticketText: 'x', max: 1 }).length, 1);
	assert.equal(preload({ entries, ticketText: 'services/api/x', maxChars: 30 }).length, 0);
});

// A branch that appends one rule to an AGENTS.md, as the promoter leaves it. extra: more files on the base; change(root) edits the
// branch instead of appending the rule.
function promotedBranch(rule, { extra = {}, change } = {}) {
	const root = tmp();
	const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
	g('init', '-q', '-b', 'develop');
	g('config', 'user.email', 't@example.com');
	g('config', 'user.name', 't');
	fs.writeFileSync(path.join(root, 'AGENTS.md'), '# App\n\nSome guidance.\n\n## Learned rules\n- Keep fixtures invented (APP-1)\n');
	for (const [f, text] of Object.entries(extra)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	g('add', '-A');
	g('commit', '-qm', 'base');
	g('checkout', '-qb', 'ai-tooling/promote');
	if (change) change(root);
	else fs.appendFileSync(path.join(root, 'AGENTS.md'), `${rule}\n`);
	g('add', '-A');
	g('commit', '-qm', 'promote');
	return root;
}

test('promote check refuses a rule that holds a password, and passes an ordinary one', () => {
	assert.throws(
		() => promoteCheck({ root: promotedBranch('- Log in to staging with password=hunter22 before the walk (APP-2)'), base: 'develop' }),
		(e) => e instanceof QaError && /password/.test(e.message) && !e.message.includes('hunter22'),
	);
	assert.equal(promoteCheck({ root: promotedBranch('- Log in through the password field by its testID (APP-2)'), base: 'develop' }).ok, true);
});

test('a promotion may change only the Learned rules section of AGENTS.md files', () => {
	const before = '# Mobile\n\nSome guidance.\n\n## Testing\nrun tests\n';
	const rule = '- Add a testID to every tappable before writing the e2e flow (APP-1, APP-2)';
	const add = (t) => ({ path: 'clients/mobile/AGENTS.md', before, after: t });
	assert.deepEqual(checkPromotion([add(`${before}\n## Learned rules\n${rule}\n`)]), []);
	assert.match(checkPromotion([add(before.replace('Some guidance', 'Other guidance') + `\n## Learned rules\n${rule}\n`)]).join(), /outside/);
	assert.match(checkPromotion([add(`${before}\n## Learned rules\n- no evidence on this rule line\n`)]).join(), /evidence/);
	assert.match(checkPromotion([{ path: 'CLAUDE.md', before: 'x', after: 'y' }]).join(), /only AGENTS\.md/);
	assert.match(checkPromotion([{ path: 'dev-factory/AGENTS.md', before: 'x', after: 'y' }]).join(), /only AGENTS\.md/);
	assert.match(checkPromotion([add(before)]).join(), /section is missing/);
	const many = Array.from({ length: 3 }, (_, i) => `- Rule number ${i} that is long enough to count (APP-${i + 1})`).join('\n');
	assert.match(checkPromotion([add(`${before}\n## Learned rules\n${many}\n`)], { cap: 2 }).join(), /cap is 2/);
	const withSection = `${before}\n## Learned rules\n${rule}\n\n## Later\ntext\n`;
	const grown = `${before}\n## Learned rules\n${rule}\n- Another rule that is long enough to count (APP-9)\n\n## Later\ntext\n`;
	assert.deepEqual(checkPromotion([{ path: 'clients/mobile/AGENTS.md', before: withSection, after: grown }]), []);
	const tampered = grown.replace('text\n', 'changed\n');
	assert.match(checkPromotion([{ path: 'clients/mobile/AGENTS.md', before: withSection, after: tampered }]).join(), /outside/);
});

test('a promotion never creates a file, and a feature doc must be named by an AGENTS.md', () => {
	const rule = '- Add a testID to every tappable before writing the e2e flow (APP-1)';
	const doc = '# Payments\n\nHow payments work.\n';
	assert.match(
		checkPromotion([{ path: 'clients/AGENTS.md', before: '', isNew: true, after: `## Learned rules\n${rule}\n` }]).join(),
		/never creates a file/,
	);
	const feature = { path: 'docs/agents/payments.md', before: doc, after: `${doc}\n## Learned rules\n${rule}\n` };
	assert.match(checkPromotion([feature], { indexText: '# App' }).join(), /no AGENTS\.md names this feature doc/);
	assert.deepEqual(checkPromotion([feature], { indexText: '- [Payments](docs/agents/payments.md)' }), []);
	assert.deepEqual(checkPromotion([feature], { indexText: '| payments | agents/payments.md |' }), []);
	assert.match(checkPromotion([{ path: 'docs/other.md', before: doc, after: doc }]).join(), /only AGENTS\.md files/);
	const root = promotedBranch('', {
		change: (r) => {
			fs.mkdirSync(path.join(r, 'clients'), { recursive: true });
			fs.writeFileSync(path.join(r, 'clients/AGENTS.md'), `# Clients\n\n## Learned rules\n${rule}\n`);
		},
	});
	assert.throws(() => promoteCheck({ root, base: 'develop' }), /never creates a file/);
});

test('a repository that keeps task keys out of its docs gets rules without them', () => {
	const before = '# App\n';
	const keyed = { path: 'AGENTS.md', before, after: `${before}\n## Learned rules\n- Run the docs check before pushing a docs change (APP-1)\n` };
	const bare = { path: 'AGENTS.md', before, after: `${before}\n## Learned rules\n- Run the docs check before pushing a docs change\n` };
	assert.deepEqual(checkPromotion([keyed]), []);
	assert.match(checkPromotion([bare]).join(), /evidence ticket/);
	assert.deepEqual(checkPromotion([bare], { keys: false }), []);
	assert.match(checkPromotion([keyed], { keys: false }).join(), /keeps task keys out/);
});

test("promote check runs the repository's own docs check and fails with its output", () => {
	const rule = '- Log in through the password field by its testID (APP-2)';
	const pkg = (script) => JSON.stringify({ name: 'x', scripts: { 'docs:check': script } });
	const failing = promotedBranch(rule, { extra: { 'package.json': pkg('echo "AGENTS.md: 151 lines, the budget is 150" && exit 1') } });
	assert.throws(
		() => promoteCheck({ root: failing, base: 'develop' }),
		(e) => e instanceof QaError && /docs check \(npm run --silent docs:check\) failed/.test(e.message) && /budget is 150/.test(e.message),
	);
	assert.equal(promoteCheck({ root: failing, base: 'develop', docsCheck: 'off' }).ok, true);
	const passing = promotedBranch(rule, { extra: { 'package.json': pkg('exit 0') } });
	assert.equal(promoteCheck({ root: passing, base: 'develop' }).docsCheck, 'npm run --silent docs:check');
	assert.throws(() => promoteCheck({ root: passing, base: 'develop', docsCheck: 'exit 3' }), /docs check \(exit 3\) failed/);
	assert.equal(promoteCheck({ root: promotedBranch(rule), base: 'develop' }).docsCheck, null);
});

test('the audit lists learned rules whose named paths are all gone', () => {
	assert.deepEqual(pathsIn('- Run `yarn test` in `services/api/` and read `src/auth.ts` or `docs/<area>.md` (APP-1)'), [
		'services/api',
		'src/auth.ts',
	]);
	const text = (rules) => `# X\n\n## Learned rules\n${rules.join('\n')}\n`;
	const docs = [
		{
			path: 'AGENTS.md',
			text: text([
				'- Seed data with `scripts/seed.mjs` first (APP-1)',
				'- Mock the clock in `old/clock.ts` tests (APP-2)',
				'- Keep fixtures invented (APP-3)',
			]),
		},
		{
			path: 'clients/web/AGENTS.md',
			text: text(['- Wrap routes in `src/router.tsx` (APP-4)', '- Use `src/gone.tsx` or `scripts/seed.mjs` (APP-5)']),
		},
	];
	const have = new Set(['scripts/seed.mjs', 'clients/web/src/router.tsx']);
	const stale = staleRules(docs, (p) => have.has(p));
	assert.deepEqual(
		stale.map((s) => [s.path, s.missing]),
		[['AGENTS.md', ['old/clock.ts']]],
	);
	const root = promotedBranch('- Mock the clock in `old/clock.ts` tests (APP-2)', { extra: { 'scripts/seed.mjs': '' } });
	const audit = promoteAudit({ root, ref: 'HEAD' });
	assert.equal(audit.stale.length, 1);
	assert.match(audit.stale[0].rule, /old\/clock\.ts/);
	assert.equal(promoteAudit({ root, ref: 'develop' }).stale.length, 0);
});

test('the learnings index is stale when missing or older than the limit', () => {
	const now = Date.parse('2026-12-10T12:00:00Z');
	assert.equal(indexIsStale({ exists: false, now }), true);
	assert.equal(indexIsStale({ exists: true, mtimeMs: now - 3_600_000, now, hours: 24 }), false);
	assert.equal(indexIsStale({ exists: true, mtimeMs: now - 25 * 3_600_000, now, hours: 24 }), true);
});

test('a ticket record summarises the run state', () => {
	const root = wt({ key: 'APP-8', kind: 'bug' });
	review(root, 'h1', 'spec', { high: 1 });
	review(root, 'h2', 'spec', {});
	review(root, 'h2', 'standards', {});
	fs.writeFileSync(path.join(root, '.dev-factory/build.done'), 'x');
	fs.writeFileSync(path.join(root, '.dev-factory/ship.done'), 'x');
	debugLib.open({ root, trigger: 'triage', command: 'curl x', output: 'Error: boom' });
	const r = buildTicketRecord({ worktree: root, env: 'staging', costUsd: 3.2 });
	assert.equal(r.key, 'APP-8');
	assert.equal(r.reviewRounds, 2);
	assert.equal(r.reviewHigh, 1);
	assert.equal(r.debugRounds, 1);
	assert.equal(r.outcome, 'shipped');
	assert.equal(r.fingerprints.length, 1);
	assert.ok(r.learningRequired);
});

test('a ticket record carries the QA retries of this pass and the total so far', () => {
	const root = wt({ key: 'APP-8', kind: 'feature', startedAt: '2026-01-01T00:00:00.000Z', passStartedAt: '2026-02-01T00:00:00.000Z' });
	const qa = path.join(root, '.dev-factory/qa');
	fs.mkdirSync(qa, { recursive: true });
	const run = (n, startedAt, verdict) =>
		fs.writeFileSync(path.join(qa, `run-${n}.json`), JSON.stringify({ run: n, key: 'APP-8', startedAt, verdict, cases: [] }));
	run(1, '2026-01-02T00:00:00.000Z', 'fail');
	run(2, '2026-02-02T00:00:00.000Z', 'fail');
	run(3, '2026-02-03T00:00:00.000Z', 'pass');
	const r = buildTicketRecord({ worktree: root, file: path.join(tmp(), 'runs.jsonl') });
	assert.equal(r.qaAttempts, 3);
	assert.deepEqual(r.qaRetries, { pass: 1, total: 2 });
});

const usageRec = (key, over = {}) => ({
	type: 'usage',
	at: '2026-12-02T08:00:00Z',
	key,
	role: 'builder',
	model: 'opus',
	tokens: { input: 10, output: 20, cacheRead: 100, cacheWrite: 5, total: 135 },
	costEquivUsd: 1.5,
	durationMs: 60_000,
	...over,
});

test("a ticket record sums the task's usage records, and only that task's", () => {
	const root = wt({ key: 'TASK-7', kind: 'feature' });
	const file = path.join(tmp(), 'runs.jsonl');
	append(usageRec('TASK-7'), file);
	append(usageRec('TASK-7', { costEquivUsd: 2.25, durationMs: 30_000 }), file);
	append(usageRec('TASK-7', { role: 'reviewer', costEquivUsd: 0.75, durationMs: 15_000 }), file);
	append(usageRec('TASK-8', { costEquivUsd: 50 }), file);
	append(usageRec(null, { role: 'orchestrator', costEquivUsd: 40 }), file);
	append(usageRec(null, { role: 'unattributed', costEquivUsd: -3 }), file);
	const r = buildTicketRecord({ worktree: root, file });
	assert.equal(r.costUsd, 4.5);
	assert.equal(r.durationS, 105);
	assert.deepEqual(r.tokens, { input: 30, output: 60, cacheRead: 300, cacheWrite: 15 });
	assert.equal(r.approx, undefined);
});

test('an approx usage record adds nothing to the token split and marks the ticket record approx', () => {
	const root = wt({ key: 'TASK-7' });
	const file = path.join(tmp(), 'runs.jsonl');
	append(usageRec('TASK-7'), file);
	append(usageRec('TASK-7', { approx: true, tokens: { total: 999 }, costEquivUsd: 0.5, durationMs: 1000 }), file);
	const r = buildTicketRecord({ worktree: root, file });
	assert.deepEqual(r.tokens, { input: 10, output: 20, cacheRead: 100, cacheWrite: 5 });
	assert.equal(r.costUsd, 2);
	assert.equal(r.approx, true);
});

test('a ticket with no usage record keeps the cost it was given, and null otherwise', () => {
	const root = wt({ key: 'TASK-9' });
	const file = path.join(tmp(), 'runs.jsonl');
	append(usageRec('TASK-1'), file);
	assert.equal(buildTicketRecord({ worktree: root, file }).costUsd, null);
	assert.equal(buildTicketRecord({ worktree: root, file }).tokens, null);
	assert.equal(buildTicketRecord({ worktree: root, file, costUsd: 3.2 }).costUsd, 3.2);
	assert.equal(buildTicketRecord({ worktree: root, file: path.join(tmp(), 'none.jsonl') }).costUsd, null);
});

const snapshot = (five, week, resets = '2026-12-02T12:00:00.000Z') => ({
	fiveHour: { pct: five, resetsAt: resets },
	week: { pct: week, resetsAt: '2026-12-07T04:00:00.000Z' },
	state: 'fresh',
});

test('pass record keeps usage start and end, with the 5-hour window each was read in', async () => {
	const { passRecord } = await import('../scripts/run-record.mjs');
	const r = passRecord({ total_cost_usd: 2 }, { usageStart: snapshot(10, 40), usageEnd: snapshot(18, 41, '2026-12-02T13:00:00.000Z') });
	assert.equal(r.usage5hStart, 10);
	assert.equal(r.usage5hEnd, 18);
	assert.equal(r.usageWeekStart, 40);
	assert.equal(r.usageWeekEnd, 41);
	assert.equal(r.usage5hResetsAtStart, '2026-12-02T12:00:00.000Z');
	assert.equal(r.usage5hResetsAtEnd, '2026-12-02T13:00:00.000Z');
});

test('a missing or unusable usage snapshot omits the fields and never loses the pass record', async () => {
	const { passRecord } = await import('../scripts/run-record.mjs');
	for (const bad of [undefined, null, 'garbage', 42, {}, { fiveHour: null, week: 'x' }]) {
		const r = passRecord({ total_cost_usd: 2 }, { usageStart: bad, usageEnd: bad });
		assert.equal(r.costUsd, 2);
		for (const k of ['usage5hStart', 'usage5hEnd', 'usageWeekStart', 'usageWeekEnd', 'usage5hResetsAtStart', 'usage5hResetsAtEnd'])
			assert.equal(k in r, false, k);
	}
});

test('a deferred pass is recorded with outcome deferred and no cost', async () => {
	const { passRecord } = await import('../scripts/run-record.mjs');
	const r = passRecord({}, { outcome: 'deferred' });
	assert.equal(r.outcome, 'deferred');
	assert.equal(r.costUsd, null);
	assert.equal('outcome' in passRecord({}, {}), false);
});

test('the CLI writes usage start, end and outcome on a pass record; a bad snapshot is ignored', () => {
	const dir = tmp();
	const rf = path.join(dir, 'r.json');
	fs.writeFileSync(rf, '{}');
	const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'run-record.mjs');
	const run = (...extra) =>
		JSON.parse(
			execFileSync('node', [script, 'pass', '--result-file', rf, '--started', '2026-12-02T08:00:00Z', ...extra], {
				env: { ...process.env, DF_STATE_DIR: dir },
				encoding: 'utf8',
			}),
		);
	const out = run('--usage-start', JSON.stringify(snapshot(10, 40)), '--usage-end', JSON.stringify(snapshot(12, 41)), '--outcome', 'deferred');
	assert.equal(out.usage5hStart, 10);
	assert.equal(out.usageWeekEnd, 41);
	assert.equal(out.outcome, 'deferred');
	const bad = run('--usage-start', '{not json', '--usage-end', 'x');
	assert.equal('usage5hStart' in bad, false);
	assert.equal(readRuns(path.join(dir, 'runs', 'runs.jsonl')).length, 2);
});

test('records append as lines and cluster across different tickets only', () => {
	const file = path.join(tmp(), 'runs.jsonl');
	const base = { type: 'ticket', reviewAxes: ['spec'], qaAttempts: 1 };
	append({ ...base, at: '2026-10-01', key: 'A', fingerprints: ['f1'], blockedReason: 'environment busy 12' }, file);
	append({ ...base, at: '2026-10-02', key: 'B', fingerprints: ['f1'], blockedReason: 'environment busy 7' }, file);
	append({ ...base, at: '2026-10-03', key: 'B', fingerprints: ['f2'], reviewHigh: 1 }, file);
	assert.equal(readRuns(file).length, 3);
	assert.equal(readRuns(file, '2026-10-01').length, 2);
	const c = clusters(readRuns(file), 2);
	assert.deepEqual(c.map((x) => `${x.kind}:${x.count}`).sort(), ['blocked:2', 'fingerprint:2']);
	assert.equal(clusters(readRuns(file), 3).length, 0);
});

test('the CLI writes a pass record from a claude result file', () => {
	const dir = tmp();
	const rf = path.join(dir, 'r.json');
	fs.writeFileSync(rf, JSON.stringify({ total_cost_usd: 1.5, duration_ms: 1000, num_turns: 4, result: 'ok\ntick: claimed=1 shipped=1' }));
	const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'run-record.mjs');
	const out = JSON.parse(
		execFileSync('node', [script, 'pass', '--result-file', rf, '--started', '2026-10-15T00:00:00Z'], {
			env: { ...process.env, DF_STATE_DIR: dir },
			encoding: 'utf8',
		}),
	);
	assert.equal(out.costUsd, 1.5);
	assert.equal(out.result, 'tick: claimed=1 shipped=1');
	assert.equal(readRuns(path.join(dir, 'runs', 'runs.jsonl')).length, 1);
});

test('a pass record carries the wall-clock time and how the session ended, since duration_ms covers only the last session', async () => {
	const { passRecord } = await import('../scripts/run-record.mjs');
	const r = passRecord(
		{ total_cost_usd: 2, duration_ms: 60_000, subtype: 'error_max_turns', num_turns: 90, result: 'x\ntick: claimed=1' },
		{ started: '2026-10-15T00:00:00Z', exit: 1, now: new Date('2026-10-15T00:42:00Z') },
	);
	assert.equal(r.wallMs, 42 * 60_000);
	assert.equal(r.durationMs, 60_000);
	assert.equal(r.subtype, 'error_max_turns');
	assert.equal(r.exit, 1);
	assert.equal(r.result, 'tick: claimed=1');
	const none = passRecord({}, { now: new Date() });
	assert.equal(none.wallMs, null);
	assert.equal(none.subtype, null);
	assert.equal(passRecord({}, { started: 'garbage' }).wallMs, null);
});

test('endedOnBudget is true only for the budget-stop subtype', async () => {
	const { endedOnBudget, passRecord } = await import('../scripts/run-record.mjs');
	assert.equal(endedOnBudget(passRecord({ subtype: 'error_max_budget_usd' })), true);
	for (const subtype of ['success', 'error_max_turns', 'error_during_execution', null, undefined])
		assert.equal(endedOnBudget(passRecord({ subtype })), false, String(subtype));
	assert.equal(endedOnBudget({ type: 'ticket', subtype: 'error_max_budget_usd' }), false, 'only a pass record says how a session ended');
	assert.equal(endedOnBudget(null), false);
	assert.equal(endedOnBudget(undefined), false);
});

test('a pass record holds how many tasks had an agent running when the pass ended, when that is known', async () => {
	const { passRecord } = await import('../scripts/run-record.mjs');
	assert.equal(passRecord({ subtype: 'error_max_budget_usd' }, { inFlight: 3 }).inFlight, 3);
	assert.equal(passRecord({ subtype: 'error_max_budget_usd' }, { inFlight: 0 }).inFlight, 0);
	assert.equal('inFlight' in passRecord({}), false, 'unknown: no field');
	assert.equal('inFlight' in passRecord({}, { inFlight: 'x' }), false);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-runs-'));
	const result = path.join(dir, 'result.json');
	fs.writeFileSync(result, JSON.stringify({ subtype: 'error_max_budget_usd' }));
	const cli = (...extra) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[
					new URL('../scripts/run-record.mjs', import.meta.url).pathname,
					'pass',
					'--result-file',
					result,
					'--started',
					'2026-10-15T00:00:00Z',
					...extra,
				],
				{ env: { ...process.env, DF_STATE_DIR: dir }, encoding: 'utf8' },
			),
		);
	assert.equal(cli('--in-flight', '2').inFlight, 2);
	assert.equal(cli().inFlight, 0, 'counted from the live agent bindings of the state folder: none here');
});

test('budgetStopAt names the pass that was running at a time, whether it ended on the budget, and whether that stop was shared', async () => {
	const { budgetStopAt } = await import('../scripts/run-record.mjs');
	const runs = [
		{ type: 'pass', startedAt: '2026-10-15T00:00:00Z', at: '2026-10-15T01:00:00Z', subtype: 'error_max_budget_usd', inFlight: 3 },
		{ type: 'ticket', at: '2026-10-15T01:30:00Z', key: 'APP-1' },
		{ type: 'pass', startedAt: '2026-10-15T02:00:00Z', at: '2026-10-15T03:00:00Z', subtype: 'success', inFlight: 3 },
		{ type: 'pass', startedAt: '2026-10-15T04:00:00Z', at: '2026-10-15T05:00:00Z', subtype: 'error_max_budget_usd', inFlight: 1 },
		{ type: 'pass', startedAt: '2026-10-15T06:00:00Z', at: '2026-10-15T07:00:00Z', subtype: 'error_max_budget_usd' },
	];
	const none = { budget: false, shared: false };
	assert.deepEqual(
		budgetStopAt(runs, '2026-10-15T00:30:00Z'),
		{ budget: true, shared: true },
		'three tasks in flight: the stop was the pass budget',
	);
	assert.deepEqual(budgetStopAt(runs, '2026-10-15T04:30:00Z'), { budget: true, shared: false }, 'one task in flight: the stop was its own');
	assert.deepEqual(budgetStopAt(runs, '2026-10-15T06:30:00Z'), { budget: true, shared: false }, 'nothing recorded about tasks: it counts');
	assert.deepEqual(budgetStopAt(runs, '2026-10-15T02:30:00Z'), none, 'left by a pass that ended otherwise');
	assert.deepEqual(budgetStopAt(runs, '2026-10-15T01:30:00Z'), none, 'between passes: no pass was stopped on it');
	assert.deepEqual(budgetStopAt(runs, 'garbage'), none);
	assert.deepEqual(budgetStopAt([], '2026-10-15T00:30:00Z'), none);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-runs-'));
	const file = path.join(dir, 'runs', 'runs.jsonl');
	for (const r of runs) append(r, file);
	const cli = (at) =>
		execFileSync(process.execPath, [new URL('../scripts/run-record.mjs', import.meta.url).pathname, 'budget-stop', '--at', at], {
			env: { ...process.env, DF_STATE_DIR: dir },
			encoding: 'utf8',
		}).trim();
	assert.equal(cli('2026-10-15T00:30:00Z'), 'shared');
	assert.equal(cli('2026-10-15T04:30:00Z'), 'own');
	assert.equal(cli('2026-10-15T06:30:00Z'), 'own');
	assert.equal(cli('2026-10-15T02:30:00Z'), 'none');
});

test('one damaged line in runs.jsonl does not stop the readings that follow, and indexing learnings twice adds them once', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-runs-'));
	const file = path.join(dir, 'runs.jsonl');
	fs.writeFileSync(file, '{"type":"ticket","key":"A-1","at":"2026-01-01"}\n{"type":"tick');
	fs.appendFileSync(file, '\n{"type":"ticket","key":"A-2","at":"2026-01-02"}\n');
	assert.deepEqual(
		readRuns(file).map((r) => r.key),
		['A-1', 'A-2'],
	);
	const idx = path.join(dir, 'learnings.jsonl');
	const rows = [
		{ at: 't', key: 'A-1', scope: 'src/api', text: 'check the cursor' },
		{ at: 't', key: 'A-1', scope: 'src/db', text: 'wrap in a transaction' },
	];
	assert.deepEqual(indexLearnings(idx, rows), { indexed: 2, skipped: 0 });
	assert.deepEqual(indexLearnings(idx, rows), { indexed: 0, skipped: 2 }, 'a rerun repeats nothing');
	assert.deepEqual(indexLearnings(idx, [...rows, { at: 't', key: 'A-2', scope: 'src/api', text: 'check the cursor' }]), { indexed: 1, skipped: 2 });
	fs.appendFileSync(idx, '{"key":"A-3","scope":\n');
	assert.deepEqual(indexLearnings(idx, rows), { indexed: 0, skipped: 2 }, 'a damaged line is ignored');
	assert.equal(fs.readFileSync(idx, 'utf8').split('\n').filter(Boolean).length, 4);
});

test('the ticket record lists the QA failure fingerprints and in how many runs each failed', () => {
	const root = wt({ key: 'APP-8' });
	const qa = path.join(root, '.dev-factory', 'qa');
	fs.mkdirSync(qa, { recursive: true });
	const fail = (slug, fingerprint) => ({ slug, status: 'fail', fingerprint });
	fs.writeFileSync(path.join(qa, 'run-1.json'), JSON.stringify({ run: 1, key: 'APP-8', cases: [fail('login', 'f1'), fail('arm', 'f2')] }));
	fs.writeFileSync(
		path.join(qa, 'run-2.json'),
		JSON.stringify({ run: 2, key: 'APP-8', cases: [fail('login', 'f1'), { slug: 'arm', status: 'pass' }] }),
	);
	fs.writeFileSync(path.join(qa, 'run-3.json'), JSON.stringify({ run: 3, key: 'APP-9', cases: [fail('login', 'f1')] }));
	const r = buildTicketRecord({ worktree: root });
	assert.deepEqual(r.qaFingerprints, [
		{ slug: 'login', fingerprint: 'f1', runs: 2 },
		{ slug: 'arm', fingerprint: 'f2', runs: 1 },
	]);
});

test('the ticket record carries reviewRepeats: the findings raised again in a later round', () => {
	const root = wt({ key: 'APP-8' });
	const dir = path.join(root, '.dev-factory', 'review');
	fs.mkdirSync(dir, { recursive: true });
	const f = { severity: 'High', file: 'src/a.js', line: 3, note: 'the empty list returns undefined' };
	fs.writeFileSync(path.join(dir, 'h1-spec.json'), JSON.stringify({ axis: 'spec', head: 'h1', round: 1, counts: { high: 1 }, findings: [f] }));
	fs.writeFileSync(
		path.join(dir, 'h2-spec.json'),
		JSON.stringify({ axis: 'spec', head: 'h2', round: 2, counts: { high: 1 }, findings: [{ ...f, line: 9, repeatOf: 1 }] }),
	);
	assert.deepEqual(buildTicketRecord({ worktree: root }).reviewRepeats, [
		{ axis: 'spec', round: 2, repeatOf: 1, file: 'src/a.js', severity: 'High' },
	]);
});
