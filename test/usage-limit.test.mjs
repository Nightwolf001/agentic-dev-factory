import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { clusters, passRecord } from '../scripts/run-record.mjs';
import { MARKER, checkMarker, cooldownUntil, isUsageLimit, recordLimit, resetAt } from '../scripts/usage-limit.mjs';

const SCRIPT = new URL('../scripts/usage-limit.mjs', import.meta.url).pathname;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-limit-'));
const LIMIT = "You've hit your 5-hour limit · resets 8pm (Africa/Johannesburg) · out of usage credits";
const refused = (result = LIMIT) => ({
	type: 'result',
	subtype: 'success',
	is_error: true,
	api_error_status: 429,
	num_turns: 1,
	total_cost_usd: 0,
	result,
});
const iso = (d) => (d ? d.toISOString() : d);

test('a usage limit is HTTP 429 or a result that says the limit was hit', () => {
	assert.equal(isUsageLimit({ apiErrorStatus: 429 }), true);
	assert.equal(isUsageLimit({ text: LIMIT }), true);
	assert.equal(isUsageLimit({ text: "You've hit your weekly limit · resets Dec 3, 5pm (Africa/Johannesburg)" }), true);
	assert.equal(isUsageLimit({ text: 'Claude AI usage limit reached|1798736400' }), true);
	assert.equal(isUsageLimit({ apiErrorStatus: 500, text: 'tick: claimed=1 shipped=1' }), false);
	assert.equal(isUsageLimit({}), false);
});

test('the reset time is the next occurrence of that wall time in the zone the message names', () => {
	// 19:00 in Johannesburg (UTC+2): 8pm is an hour away, the same day
	assert.equal(iso(resetAt(LIMIT, new Date('2026-11-27T17:00:00Z'))), '2026-11-27T18:00:00.000Z');
	// minutes and a morning time
	assert.equal(iso(resetAt('resets 5:50pm (Africa/Johannesburg)', new Date('2026-11-27T10:00:00Z'))), '2026-11-27T15:50:00.000Z');
	// 23:00 there: 10am has passed today, so it is tomorrow's
	assert.equal(iso(resetAt('resets 10am (Africa/Johannesburg)', new Date('2026-11-27T21:00:00Z'))), '2026-11-28T08:00:00.000Z');
	// 00:30 on the 28th there while it is still the 27th in UTC: the zone's date counts, not UTC's
	assert.equal(iso(resetAt('resets 5:50pm (Africa/Johannesburg)', new Date('2026-11-27T22:30:00Z'))), '2026-11-28T15:50:00.000Z');
	// 12am is midnight and 12pm is noon
	assert.equal(iso(resetAt('resets 12am (UTC)', new Date('2026-11-27T22:30:00Z'))), '2026-11-28T00:00:00.000Z');
	assert.equal(iso(resetAt('resets 12pm (UTC)', new Date('2026-11-27T10:30:00Z'))), '2026-11-27T12:00:00.000Z');
	// the day daylight saving starts in New York: 3am there is 07:00 UTC, not 08:00
	assert.equal(iso(resetAt('resets 3am (America/New_York)', new Date('2026-03-08T05:00:00Z'))), '2026-03-08T07:00:00.000Z');
	// a date in the message, and one in the next year
	assert.equal(iso(resetAt('resets Dec 3, 5pm (Africa/Johannesburg)', new Date('2026-11-30T10:00:00Z'))), '2026-12-03T15:00:00.000Z');
	assert.equal(iso(resetAt('resets Jan 2 at 9am (UTC)', new Date('2026-12-30T10:00:00Z'))), '2027-01-02T09:00:00.000Z');
	// the older form carries the epoch
	assert.equal(iso(resetAt('Claude AI usage limit reached|1798736400', new Date('2026-12-31T00:00:00Z'))), '2026-12-31T17:00:00.000Z');
	// nothing usable: an unknown zone, no time, or a time too far away to be a limit window
	assert.equal(resetAt('resets 8pm (Mars/Olympus)', new Date('2026-11-27T17:00:00Z')), null);
	assert.equal(resetAt("You've hit your limit", new Date()), null);
	assert.equal(resetAt('resets Jun 3, 5pm (UTC)', new Date('2026-11-30T10:00:00Z')), null);
});

test('without a reset time the passes wait an hour', () => {
	const now = new Date('2026-11-27T17:00:00Z');
	assert.equal(iso(cooldownUntil(LIMIT, now)), '2026-11-27T18:00:00.000Z');
	assert.equal(iso(cooldownUntil('rate limited', now)), '2026-11-27T18:00:00.000Z');
	assert.equal(iso(cooldownUntil('resets 7:15pm (Africa/Johannesburg)', now)), '2026-11-27T17:15:00.000Z');
	assert.equal(iso(cooldownUntil('', new Date('2026-11-27T17:30:00Z'))), '2026-11-27T18:30:00.000Z');
});

test('the marker is set by a refused pass, honoured while it is in the future and removed once it has expired', () => {
	const state = tmp();
	const now = new Date('2026-11-27T17:00:00Z');
	assert.equal(recordLimit({ is_error: false, result: 'tick: claimed=1' }, state, now), null);
	assert.equal(fs.existsSync(path.join(state, MARKER)), false, 'a normal pass sets nothing');
	assert.deepEqual(checkMarker(state, now), { skip: false, removed: false });
	const set = recordLimit(refused(), state, now);
	assert.equal(iso(set.until), '2026-11-27T18:00:00.000Z');
	assert.equal(JSON.parse(fs.readFileSync(path.join(state, MARKER), 'utf8')).until, '2026-11-27T18:00:00.000Z');
	const wait = checkMarker(state, new Date('2026-11-27T17:59:00Z'));
	assert.equal(wait.skip, true);
	assert.equal(iso(wait.until), '2026-11-27T18:00:00.000Z');
	assert.deepEqual(checkMarker(state, new Date('2026-11-27T18:00:00Z')), { skip: false, removed: true });
	assert.equal(fs.existsSync(path.join(state, MARKER)), false);
	// a damaged marker stops nothing and is removed
	fs.writeFileSync(path.join(state, MARKER), '{"until":');
	assert.deepEqual(checkMarker(state, now), { skip: false, removed: true });
});

test('the CLI records the marker from the result file and the check exits 10 with one log line while it holds', () => {
	const state = tmp();
	const rf = path.join(state, 'last-pass.json');
	const run = (...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });
	fs.writeFileSync(rf, JSON.stringify({ is_error: false, result: 'tick: claimed=0' }));
	assert.equal(run('record', '--result-file', rf, '--state', state).status, 0);
	assert.equal(fs.existsSync(path.join(state, MARKER)), false);
	assert.equal(run('check', '--state', state, '--label', 'pass').status, 0);
	// a reset an hour from now, written as a wall time in UTC
	const at = new Date(Date.now() + 3600_000);
	const h = at.getUTCHours();
	const text = `You've hit your 5-hour limit · resets ${h % 12 || 12}:${String(at.getUTCMinutes()).padStart(2, '0')}${h < 12 ? 'am' : 'pm'} (UTC)`;
	fs.writeFileSync(rf, JSON.stringify(refused(text)));
	const rec = run('record', '--result-file', rf, '--state', state);
	assert.equal(rec.status, 0, rec.stderr);
	assert.match(rec.stdout, /usage limit: passes wait until \d{4}-\d\d-\d\dT/);
	const chk = run('check', '--state', state, '--label', 'pass');
	assert.equal(chk.status, 10);
	assert.match(chk.stdout.trim(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ pass skipped: usage limit until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
	assert.match(run('check', '--state', state, '--label', 'improve').stdout, / improve skipped: usage limit until /);
	fs.writeFileSync(path.join(state, MARKER), JSON.stringify({ until: new Date(Date.now() - 1000).toISOString() }));
	assert.equal(run('check', '--state', state, '--label', 'pass').status, 0);
	assert.equal(fs.existsSync(path.join(state, MARKER)), false);
});

test('a pass record keeps the error, its HTTP status and a short scrubbed text of why the session failed', () => {
	const r = passRecord(refused(), { started: '2026-11-27T17:00:00Z', exit: 1, now: new Date('2026-11-27T17:01:00Z') });
	assert.equal(r.isError, true);
	assert.equal(r.apiErrorStatus, 429);
	assert.equal(r.error, LIMIT);
	assert.equal(r.result, null);
	assert.equal(r.costUsd, 0);
	const long = passRecord({ is_error: true, result: `${'x'.repeat(300)}\nsecond line` });
	assert.equal(long.error.length, 200);
	const secret = passRecord({ is_error: true, result: 'failed for ops@example.com with Bearer abcdefghijklmnop1234' });
	assert.doesNotMatch(secret.error, /ops@example\.com|abcdefghijklmnop1234/);
	assert.match(secret.error, /\[redacted:email address\]/);
	const ok = passRecord({ is_error: false, result: 'done\ntick: claimed=1' });
	assert.equal(ok.isError, false);
	assert.equal(ok.apiErrorStatus, null);
	assert.equal(ok.error, null);
	assert.equal(ok.result, 'tick: claimed=1');
	assert.equal(passRecord({}).isError, null);
});

test('usage-limit passes cluster by distinct limit window, not by ticket', () => {
	const pass = (at, result = LIMIT, extra = {}) => passRecord(refused(result), { now: new Date(at), ...extra });
	const records = [
		// two passes in the window that resets at 8pm on the 27th
		pass('2026-11-27T16:10:00Z'),
		pass('2026-11-27T16:16:00Z'),
		// the 8pm window of the next day
		pass('2026-11-28T15:00:00Z'),
		// a 429 whose text names no reset
		passRecord({ is_error: true, api_error_status: 429, result: 'rate limited' }, { now: new Date('2026-11-28T20:00:00Z') }),
		passRecord({ is_error: false, result: 'tick: claimed=1' }, { now: new Date('2026-11-28T21:00:00Z') }),
	];
	const c = clusters(records, 2).find((x) => x.kind === 'usage-limit');
	assert.ok(c, JSON.stringify(clusters(records, 2)));
	assert.equal(c.count, 3);
	assert.equal(c.passes, 4);
	assert.deepEqual(c.windows.slice(0, 2), ['2026-11-27T18:00:00.000Z', '2026-11-28T18:00:00.000Z']);
	assert.deepEqual(c.tickets, []);
	assert.equal(
		clusters(records, 4).find((x) => x.kind === 'usage-limit'),
		undefined,
	);
	// one window is one cause, however many passes it refused
	assert.equal(clusters(records.slice(0, 2), 2).length, 0);
});
