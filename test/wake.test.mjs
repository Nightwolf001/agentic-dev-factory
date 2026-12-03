import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defang, markerLine } from '../scripts/comment-lib.mjs';
import { get, load } from '../scripts/config.mjs';
import { SKIP, shouldWake, wakeFile } from '../scripts/wake.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'wake.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const comment = (body) => ({ action: 'created', comment: { body } });

test("a person's PR comment wakes", () => {
	assert.equal(shouldWake('issue_comment', comment('Please rename the helper.')).wake, true);
	assert.equal(shouldWake('pull_request_review_comment', comment('nit: spacing')).wake, true);
	assert.equal(shouldWake('pull_request_review', { action: 'submitted', review: { body: 'Looks wrong', state: 'changes_requested' } }).wake, true);
});

test('a comment that carries a [dev-factory] marker line does not wake', () => {
	const own = `review started\n\n${markerLine('phase', 'review started')}`;
	const r = shouldWake('issue_comment', comment(own));
	assert.equal(r.wake, false);
	assert.match(r.why, /factory/);
	assert.equal(shouldWake('issue_comment', comment(`${markerLine('phase', 'fix started')}\nmore`)).wake, false, 'first line');
	assert.equal(shouldWake('pull_request_review', { review: { body: markerLine('phase', 'x') } }).wake, false);
});

test("a defanged marker quoted inside a person's comment still wakes", () => {
	const quoted = `> ${defang(markerLine('question'))}\nYes, use the second option.`;
	assert.equal(shouldWake('issue_comment', comment(quoted)).wake, true);
	assert.equal(shouldWake('issue_comment', comment(`I saw "${defang('[dev-factory]')} phase" above, please retry`)).wake, true);
	assert.equal(shouldWake('issue_comment', comment('')).wake, true, 'an empty body is a person');
});

test('a successful check suite does not wake and a failed one does', () => {
	const suite = (action, conclusion) => ({ action, check_suite: { conclusion, status: action === 'completed' ? 'completed' : 'in_progress' } });
	for (const c of ['success', 'neutral', 'skipped']) assert.equal(shouldWake('check_suite', suite('completed', c)).wake, false, c);
	for (const c of ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'])
		assert.equal(shouldWake('check_suite', suite('completed', c)).wake, true, c);
	assert.equal(shouldWake('check_suite', suite('requested', null)).wake, false, 'not completed yet');
	assert.equal(shouldWake('check_suite', {}).wake, false);
});

test('a label, an edit, a schedule and a dispatch wake: the preflight decides what is new', () => {
	for (const e of ['pull_request', 'issues', 'schedule', 'workflow_dispatch']) assert.equal(shouldWake(e, { action: 'labeled' }).wake, true, e);
});

test('an unknown event does not wake', () => {
	for (const e of ['push', 'star', 'fork', 'release', '', undefined]) assert.equal(shouldWake(e, {}).wake, false, String(e));
	assert.equal(shouldWake('issue_comment', null).wake, true, 'a comment event with no payload is read as a person');
});

test('scheduler.wake is off by default, a boolean, and DF_SCHEDULER_WAKE overrides it', async () => {
	assert.equal(load().scheduler.wake, false);
	assert.equal(get('scheduler.wake', { config: load(), env: {} }), false);
	assert.equal(get('scheduler.wake', { config: load(), env: { DF_SCHEDULER_WAKE: 'true' } }), true);
	const { validate } = await import('../scripts/config.mjs');
	const withWake = (v) => validate({ ...load(), scheduler: { ...load().scheduler, wake: v } });
	assert.deepEqual(withWake(true), []);
	for (const bad of ['yes', 1, null])
		assert.ok(
			withWake(bad).some((p) => /scheduler\.wake must be true or false/.test(p)),
			JSON.stringify(bad),
		);
});

test('wake touch writes the wake file in the state folder, and never deletes it', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-wake-'));
	assert.equal(wakeFile({ DF_STATE_DIR: dir }), path.join(dir, 'wake'));
	const r = run(['touch'], { DF_STATE_DIR: dir });
	assert.equal(r.status, 0, r.stderr);
	const first = fs.readFileSync(path.join(dir, 'wake'), 'utf8');
	assert.ok(!Number.isNaN(Date.parse(first.trim())), first);
	assert.match(r.stdout, /scheduler\.wake is off/, 'says the scheduler does not watch it while the setting is off');
	const on = run(['touch'], { DF_STATE_DIR: dir, DF_SCHEDULER_WAKE: 'true' });
	assert.equal(on.status, 0);
	assert.doesNotMatch(on.stdout, /is off/);
	assert.ok(fs.existsSync(path.join(dir, 'wake')));
});

test('wake filter exits 0 to wake and 20 to skip, reading the event payload from a file', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-wake-'));
	const file = path.join(dir, 'event.json');
	fs.writeFileSync(file, JSON.stringify(comment('please fix')));
	assert.equal(run(['filter', '--event', 'issue_comment', '--event-file', file]).status, 0);
	fs.writeFileSync(file, JSON.stringify(comment(markerLine('phase', 'review started'))));
	const skip = run(['filter', '--event', 'issue_comment', '--event-file', file]);
	assert.equal(skip.status, SKIP);
	assert.equal(SKIP, 20);
	assert.match(skip.stdout, /skip/);
	fs.writeFileSync(file, 'not json');
	assert.notEqual(run(['filter', '--event', 'issue_comment', '--event-file', file]).status, 0, 'an unreadable payload is not a wake');
	assert.equal(run(['nonsense']).status, 3);
});

test('a comment or review by someone outside the repository (author_association) does not wake', () => {
	const by = (author_association, body = 'please fix') => ({ action: 'created', comment: { body, author_association } });
	for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR']) assert.equal(shouldWake('issue_comment', by(a)).wake, true, a);
	for (const a of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', 'MANNEQUIN']) {
		const r = shouldWake('issue_comment', by(a));
		assert.equal(r.wake, false, a);
		assert.match(r.why, /not an owner, member or collaborator/);
	}
	assert.equal(shouldWake('pull_request_review', { review: { body: 'x', author_association: 'NONE' } }).wake, false);
	assert.equal(shouldWake('issue_comment', by('OWNER', markerLine('phase', 'x'))).wake, false, 'the marker still wins');
});

test('a completed workflow run wakes on failure, never for the factory’s own tick workflow', () => {
	const wr = (conclusion, name = 'CI') => ({ action: 'completed', workflow_run: { name, conclusion, status: 'completed' } });
	for (const c of ['failure', 'timed_out', 'cancelled', 'startup_failure']) assert.equal(shouldWake('workflow_run', wr(c)).wake, true, c);
	for (const c of ['success', 'neutral', 'skipped']) assert.equal(shouldWake('workflow_run', wr(c)).wake, false, c);
	assert.equal(shouldWake('workflow_run', wr('failure', 'dev-factory tick')).wake, false, 'its own failure would wake itself');
	assert.equal(shouldWake('workflow_run', { action: 'requested', workflow_run: { name: 'CI', status: 'queued' } }).wake, false);
});
