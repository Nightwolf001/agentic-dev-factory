import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge } from '../scripts/config.mjs';
import { statusReport, statusText, tldrFor } from '../scripts/status-report.mjs';
import { snapshotPath } from '../scripts/usage.mjs';

// The report a person reads. It is all script output, so none of it needs a model; what a section cannot read it says so about,
// and the rest of the report still prints.
const cfg = (over = {}) => merge(load(), over);
const compose = cfg({ environment: { type: 'compose' } });

const task = (key, over = {}) => ({
	key,
	title: `the work of ${key}`,
	state: 'ready',
	updated: new Date().toISOString(),
	labels: ['dev-factory'],
	type: 'task',
	blockedBy: [],
	...over,
});

// A source as frontier.mjs injects one: list() answers by the first state of the filter, and an unlabelled list from `untagged`.
const source = (byState = {}, extra = {}) => ({
	list: async ({ states, unlabelled } = {}) => (unlabelled ? byState.untagged ?? [] : byState[states?.[0]] ?? []),
	...extra,
});

const stubRun = (cmd, args = []) => {
	if (cmd === 'gh') return JSON.stringify([{ number: 7, title: 'APP-1 the work', headRefName: 'task/APP-1', isDraft: true, body: '' }]);
	if (cmd === 'docker') return 'df-app-APP-1  running(2)\nother-stack  running(1)\n';
	if (cmd === 'node' && args.some((a) => /boards\.mjs/.test(a))) return 'esp32s3-01  free\n';
	if (cmd === 'node' && args.some((a) => /wokwi-run\.mjs/.test(a))) return '12 of 50 minutes used in the last 30 days\n';
	return '';
};
const failingRun = (cmd, args = []) => {
	if (cmd === 'gh') throw new Error('gh: not logged in');
	if (cmd === 'docker') throw new Error('docker: daemon not running');
	return stubRun(cmd, args);
};

const claudeSettings = (doc) => {
	fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify(doc));
};

test('every section prints, each with its own numbers', async () => {
	const text = statusText(
		await statusReport({
			config: compose,
			run: stubRun,
			source: source({ ready: [task('APP-1')], inProgress: [task('APP-2', { state: 'inProgress' })] }),
		}),
	);
	for (const heading of [/^Now$/m, /^Up next$/m, /^Last pass /m, /^PRs /m, /^usage: /m, /^Environments /m]) assert.match(text, heading, text);
	assert.match(text, /APP-1/, 'the ready task is named');
	assert.match(text, /APP-2/, 'the task in flight is named');
	assert.match(text, /df-app-APP-1/, 'only the factory stacks are listed');
	assert.doesNotMatch(text, /other-stack/, "another project's stack is not the factory's");
});

test('a section whose command fails prints as unavailable with its reason, and the others still print', async () => {
	const text = statusText(await statusReport({ config: compose, run: failingRun, source: source({ ready: [task('APP-1')] }) }));
	assert.match(text, /^PRs: unavailable \(.*not logged in.*\)/m, text);
	assert.match(text, /^Environments: unavailable \(.*daemon.*\)/m, text);
	assert.match(text, /^Up next/m, 'a failure in one section does not stop the report');
	assert.match(text, /APP-1/);
});

test('a tracker the machine has no token for is unavailable, never an empty queue', async () => {
	const text = statusText(await statusReport({ config: cfg({ tasks: { source: 'notion' } }), run: stubRun, env: {} }));
	assert.match(text, /^Up next: unavailable \(no Notion token/m, text);
	assert.match(text, /^Now: unavailable \(no Notion token/m, 'an empty list would be a wrong answer, not an empty queue');
});

test('fast mode on in the user settings is reported with what it means', async () => {
	claudeSettings({ fastMode: true });
	const on = statusText(await statusReport({ config: compose, run: stubRun, source: source() }));
	assert.match(on, /^Fast mode: on in your Claude settings/m, on);
	assert.match(on, /credits/, 'the line says why it matters');
	assert.match(on, /scheduled passes/, 'and that the passes themselves are safe');

	claudeSettings({ fastMode: false });
	const off = statusText(await statusReport({ config: compose, run: stubRun, source: source() }));
	assert.doesNotMatch(off, /^Fast mode:/m, 'the usual case stays quiet');
});

test('a stray task older than the stall cap is flagged, and a blocked one carries its last comment', async () => {
	const old = new Date(Date.now() - 1000 * 60 * 60 * 4).toISOString();
	const text = statusText(
		await statusReport({
			config: compose,
			run: stubRun,
			source: source(
				{
					inProgress: [
						task('APP-3', { state: 'inProgress', updated: old }),
						task('APP-4', { state: 'inProgress', labels: ['dev-factory', 'factory-blocked'] }),
					],
				},
				{ comments: async () => [{ body: 'first' }, { body: 'needs a decision on the quote flow' }] },
			),
		}),
	);
	assert.match(text, /^APP-3 .*looks stalled for 2\d\d min$/m, text);
	assert.match(text, /APP-4.*blocked/, text);
	assert.match(text, /needs a decision on the quote flow/, 'the newest comment of a blocked task is what a person needs');
});

test('the open-PR list is the factory’s own PRs; another person’s open PR is neither listed nor counted', async () => {
	const prs = [
		{ number: 7, title: 'APP-2 the work', headRefName: 'task/APP-2', baseRefName: 'main', isDraft: true, body: '' },
		{ number: 9, title: 'bump a dependency', headRefName: 'chore/bump', baseRefName: 'main', isDraft: false, body: '' },
	];
	const text = statusText(
		await statusReport({
			config: compose,
			run: (cmd, args) => (cmd === 'gh' ? JSON.stringify(prs) : stubRun(cmd, args)),
			source: source({ inReview: [task('APP-2', { state: 'inReview' })] }),
		}),
	);
	assert.match(text, /^PRs {2}1 of 3/m, text);
	assert.match(text, /^APP-2 {2}in review {2}#7 \(draft\)/m, 'the factory PR is named on its task');
	assert.doesNotMatch(text, /#9/, "a PR that carries no in-flight key is not the factory's");
	assert.match(text, /1 other open PR/, 'but the person is told it is there');
});

// The usage tables are /dev-factory:usage; the status keeps one line of them and says where the rest is.
test('the usage is one line that names /dev-factory:usage, with the two windows when the snapshot is fresh', async () => {
	const rep = await statusReport({ config: compose, run: stubRun, source: source() });
	const text = statusText(rep);
	assert.match(text, /^usage: unknown \(.+\) · details in \/dev-factory:usage$/m, text);
	assert.doesNotMatch(text, /^Usage: snapshot /m, 'the tables are not printed here');

	const now = new Date();
	const inHours = (h) => new Date(now.getTime() + h * 3600000).toISOString();
	fs.mkdirSync(path.dirname(snapshotPath()), { recursive: true });
	fs.writeFileSync(
		snapshotPath(),
		JSON.stringify({ fetchedAt: now.toISOString(), fiveHour: { pct: 42, resetsAt: inHours(2) }, week: { pct: 18, resetsAt: inHours(48) } }),
	);
	try {
		const fresh = statusText(await statusReport({ now, config: compose, run: stubRun, source: source() }));
		assert.match(fresh, /^usage: 5h 42% · 7d 18% · details in \/dev-factory:usage$/m, fresh);
	} finally {
		fs.rmSync(snapshotPath(), { force: true });
	}
});

test('ready tasks without the factory label get a line of their own with their keys, and no line when there are none', async () => {
	const untagged = [task('TASK-592', { labels: [] }), task('TASK-600', { labels: ['other'] })];
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: source({ ready: [task('APP-1')], untagged }) }));
	assert.match(text, /^Ready, not tagged \(no pass picks these up\): TASK-592, TASK-600$/m, text);
	const none = statusText(await statusReport({ config: compose, run: stubRun, source: source({ ready: [task('APP-1')] }) }));
	assert.doesNotMatch(none, /not tagged/);
});

test('the untagged line says so when the source cannot answer', async () => {
	const src = source({}, { list: async ({ unlabelled } = {}) => (unlabelled ? Promise.reject(new Error('tracker down')) : []) });
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: src }));
	assert.match(text, /^Ready, not tagged \(no pass picks these up\): unavailable \(.*tracker down.*\)$/m, text);
	const off = statusText(await statusReport({ config: cfg({ tasks: { source: 'notion' } }), run: stubRun, env: {} }));
	assert.match(off, /^Ready, not tagged \(no pass picks these up\): unavailable \(no Notion token/m, off);
});

// The last pass: the newest pass record of runs.jsonl as one line; the tick log only supplies the reason a pass failed.
const runsDir = () => path.join(process.env.DF_STATE_DIR, 'runs');
const writePasses = (...recs) => {
	fs.mkdirSync(runsDir(), { recursive: true });
	fs.writeFileSync(path.join(runsDir(), 'runs.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const tickLog = (lines) => {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-ticklog-')), 'tick.log');
	fs.writeFileSync(file, lines.join('\n') + '\n');
	return file;
};
const pass = (over = {}) => ({
	type: 'pass',
	at: '2026-12-18T09:05:00.000Z',
	startedAt: '2026-12-18T08:53:00.000Z',
	exit: 0,
	durationMs: 12 * 60000,
	wallMs: 12 * 60000,
	sessions: 2,
	result: 'tick: claimed=1 resumed=0 shipped=1 blocked=0 merged=0 skipped=0 left=0',
	...over,
});
const withLog = (file) => ({ ...process.env, DF_LOG: file });

test('a last pass whose log holds a large JSON result prints one summary line and no raw JSON or log line', async () => {
	writePasses(pass());
	const big = JSON.stringify({ type: 'result', subtype: 'success', result: 'x'.repeat(4000), usage: { input_tokens: 1 } });
	const log = tickLog(['2026-12-18T08:53:00Z pass start', big, '2026-12-18T09:05:00Z pass end rc=0 sessions=2']);
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: source(), env: withLog(log) }));
	const passLines = text.split('\n').filter((l) => /^Last pass /.test(l));
	assert.equal(passLines.length, 1, text);
	assert.match(passLines[0], /^Last pass {2}\d\d:\d\d, 12 min, ok: 1 claimed, 0 resumed, 1 shipped, 0 blocked, 0 merged$/, text);
	assert.doesNotMatch(text, /\{/, 'no raw JSON');
	assert.doesNotMatch(text, /pass end rc=/, 'no raw log line');
});

test('a failed pass says why from the tick log, and only then names the log', async () => {
	writePasses(pass({ exit: 1, result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0' }));
	const log = tickLog(['2026-12-18T08:00:00Z pass end: an older reason', '{"type":"result"}', '2026-12-18T09:05:00Z pass end: session timed out']);
	const rep = await statusReport({ config: compose, run: stubRun, source: source(), env: withLog(log) });
	const text = statusText(rep);
	assert.match(text, /^Last pass .*, failed: 0 claimed/m, text);
	assert.match(text, new RegExp(`session timed out {2}\\(log: ${log.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\)`), text);
	assert.doesNotMatch(text, /older reason/);
	assert.equal(rep.lastPass.ok, false);
	assert.deepEqual(rep.lastPass.counts.claimed, 0);
});

test('with five ready tasks, two in review and one in progress the report is at most 40 lines and no title is cut mid-word', async () => {
	writePasses(pass());
	const long = 'a very long title that keeps on going well past what fits on one line of the status report screen';
	const ready = [1, 2, 3, 4, 5].map((n) => task(`APP-1${n}`, { title: `${long} ${n}` }));
	const text = statusText(
		await statusReport({
			config: compose,
			run: stubRun,
			source: source({
				ready,
				inProgress: [task('APP-1', { state: 'inProgress', title: long })],
				inReview: [task('APP-2', { state: 'inReview' }), task('APP-3', { state: 'inReview' })],
			}),
			env: withLog(tickLog(['x pass end rc=0 sessions=1'])),
		}),
	);
	const lines = text.split('\n');
	assert.ok(lines.length <= 40, `${lines.length} lines:\n${text}`);
	assert.equal(lines.filter((l) => /^APP-1 /.test(l)).length, 1, 'a task in flight is listed once');
	for (const l of lines.filter((x) => x.includes('…')))
		assert.match(l, /(going|well|past|what|fits|on|one|line|of|the|status|report|keeps|title|long|very)…/, l);
	assert.match(text, /^APP-2 {2}in review/m);
	assert.match(text, /^APP-11 /m);
});

test('nothing in progress is one line', async () => {
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: source({ ready: [task('APP-1')] }) }));
	assert.match(text, /^Now\nnothing in progress$/m, text);
});

test('a ready task names only the blockers still open; a closed or unlisted blocker is left out', async () => {
	const ready = [
		task('APP-20', { blockedBy: [{ key: 'APP-21', done: false }, { key: 'APP-22', done: true }, { key: 'APP-99', done: false }, 'APP-30'] }),
		task('APP-21'),
	];
	const text = statusText(
		await statusReport({ config: compose, run: stubRun, source: source({ ready, inProgress: [task('APP-30', { state: 'inProgress' })] }) }),
	);
	assert.match(text, /^APP-20 .*waits for APP-21, APP-30$/m, text);
	assert.doesNotMatch(text, /APP-22|APP-99/, 'a done blocker and one the source no longer lists are closed');
	assert.doesNotMatch(text, /^APP-21 .*waits/m);
});

test('an in-progress row carries a tldr field, printed under its row when set', async () => {
	const rep = await statusReport({ config: compose, run: stubRun, source: source({ inProgress: [task('APP-5', { state: 'inProgress' })] }) });
	assert.equal(rep.inFlight[0].tldr, 'claimed, no phase recorded yet', 'no worktree here and no comments to read');
	rep.inFlight[0].tldr = 'writing the quote form tests';
	assert.match(statusText(rep), /^APP-5 .*\n {4}writing the quote form tests$/m);
});

// The TL;DR under each task in progress: built from what the factory records, no model call.
const NOW = new Date('2026-12-18T12:00:00Z');
const ago = (min) => new Date(NOW.getTime() - min * 60000).toISOString();
const mtime = (min) => NOW.getTime() - min * 60000;
const phaseLines = [];
const tl = (input) => {
	const line = tldrFor({ now: NOW, ...input });
	phaseLines.push(line);
	return line;
};

test('the TL;DR names each phase in plain words, with what is known about it and how long it has been in it', () => {
	assert.equal(tl({ run: { role: 'builder', until: 'ship', dispatch: 'build' }, runMtime: mtime(30) }), 'shipping · 30 min');
	assert.equal(tl({ run: { role: 'builder', until: 'build', dispatch: 'build' }, runMtime: mtime(8) }), 'building · 8 min');
	assert.equal(
		tl({
			run: { role: 'builder', until: 'build', dispatch: 'build' },
			runMtime: mtime(40),
			qa: { run: 2, startedAt: ago(12), cases: [{ status: 'pass' }, { status: 'pass' }, { status: 'pass' }, { status: 'pending' }] },
		}),
		'QA · run 2, 3 of 4 cases passed · 12 min',
	);
	assert.equal(
		tl({ run: { role: 'builder', until: 'build' }, runMtime: mtime(8), qa: { run: 1, verdict: 'pass', cases: [] } }),
		'building · 8 min',
		'a finished QA run is not the phase',
	);
	assert.equal(tl({ run: { role: 'flasher', hilMode: 'walk' }, runMtime: mtime(3) }), 'board test · walk on the bench · 3 min');
	assert.equal(
		tl({ run: { role: 'reviewer', axis: 'security' }, runMtime: mtime(30), review: { round: 2, at: ago(4) }, maxRound: 2 }),
		'review · security axis, round 2 · 4 min',
	);
	assert.equal(
		tl({ run: { role: 'builder', until: 'build', dispatch: 'fix' }, runMtime: mtime(20), maxRound: 1 }),
		'fixing · fix round 1 after review · 20 min',
	);
	assert.equal(tl({ run: { role: 'researcher' }, runMtime: mtime(5) }), 'research · 5 min');
	assert.equal(tl({ run: { role: 'debugger' }, runMtime: mtime(5) }), 'triage · 5 min');
});

test('no phase on record says so; a task with no worktree here reads the newest phase comment', () => {
	assert.equal(tl({}), 'claimed, no phase recorded yet');
	assert.equal(tl({ history: [] }), 'claimed, no phase recorded yet');
	assert.equal(tl({ history: [{ text: 'claim started run=3' }, { text: 'fix started reason=conflict run=3' }] }), 'fixing · conflict');
});

test('every TL;DR line is at most 120 characters', () => {
	const long = 'x'.repeat(300);
	tl({ run: { role: 'reviewer', axis: long, stage: long }, runMtime: mtime(1) });
	tl({ history: [{ text: `${long} started reason=${long}` }] });
	for (const line of phaseLines) assert.ok(line.length <= 120, line);
});

const worktreeWith = (files) => {
	const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'df-tldr-'));
	for (const [rel, body] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
		fs.writeFileSync(path.join(wt, rel), typeof body === 'string' ? body : JSON.stringify(body));
	}
	return wt;
};

test('the report reads a real worktree, falls back to comments for a cloud run, and a broken run.json breaks only its row', async () => {
	const wts = {
		'APP-40': worktreeWith({
			'.dev-factory/run.json': { role: 'builder', until: 'build', dispatch: 'build' },
			'.dev-factory/qa/run-1.json': { run: 1, verdict: 'fail', cases: [{ status: 'fail' }] },
			'.dev-factory/qa/run-2.json': { run: 2, startedAt: new Date().toISOString(), cases: [{ status: 'pass' }, { status: 'fail' }] },
		}),
		'APP-41': worktreeWith({ '.dev-factory/run.json': '{ not json' }),
	};
	const rep = await statusReport({
		config: compose,
		run: stubRun,
		worktreeFor: (key) => wts[key] ?? path.join(os.tmpdir(), 'df-tldr-none', key),
		source: source(
			{ inProgress: ['APP-40', 'APP-41', 'APP-42'].map((k) => task(k, { state: 'inProgress' })) },
			{
				comments: async (key) => {
					if (key === 'APP-41') throw new Error('tracker down');
					return [{ body: '[dev-factory] phase: fix started reason=conflict run=9' }];
				},
			},
		),
	});
	const by = Object.fromEntries(rep.inFlight.map((t) => [t.key, t.tldr]));
	assert.equal(by['APP-40'], 'QA · run 2, 1 of 2 cases passed · 0 min');
	assert.equal(by['APP-41'], 'claimed, no phase recorded yet', 'a broken run.json and an unreadable tracker fall back');
	assert.equal(by['APP-42'], 'fixing · conflict', 'no worktree on this machine: the newest phase comment');
	const text = statusText(rep);
	assert.match(text, /^APP-40 .*\n {4}QA · run 2, 1 of 2 cases passed · 0 min$/m, text);
	for (const line of text.split('\n')) assert.ok(line.length <= 120, line);
});
