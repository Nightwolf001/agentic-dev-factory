import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEVICE_TELEMETRY_SOURCES, merge, validate } from '../scripts/config.mjs';
import * as debugLib from '../scripts/debug-lib.mjs';
import {
	decide,
	decideFile,
	describe,
	doctorLines,
	fetchBoth,
	rate,
	readSecret,
	settings,
	snapshotFile,
	windows,
} from '../scripts/device-telemetry.mjs';
import { accountScriptExclusions } from '../scripts/factory-settings.mjs';
import { evaluate, evaluateEdit } from '../scripts/guard-lib.mjs';
import { secretsReport } from '../scripts/mcp-scope.mjs';
import { PLUGIN_ROOT } from '../scripts/plugin-root.mjs';
import { scrubFindings } from '../scripts/scrub-lib.mjs';
import { SOURCES } from '../scripts/telemetry/index.mjs';
import { fetchWindow, reasonClass, reasonCode, signatureMatcher } from '../scripts/telemetry/memfault.mjs';

// Invented values only: no real token, device serial or project.
const TOKEN = 'oat_TESTTOKENtesttoken0123456789';
const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'device-telemetry.mjs');
const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const OPTS = { crashRateThreshold: 0.25, crashRateFloor: 1, minDevices: 20, minHours: 200 };

// A fake Memfault: events by type, filtered by release, served 100 to a page. Records every request it saw.
function fakeMemfault({ heartbeats = {}, traces = {}, status = 200 } = {}) {
	const seen = [];
	const fetch = async (url, init) => {
		const u = new URL(url);
		seen.push({ url: u, auth: init?.headers?.Authorization });
		if (status !== 200) return { ok: false, status, json: async () => ({ error: `bad token ${TOKEN}` }) };
		const release = u.searchParams.get('release') ?? 'any';
		const all = (u.searchParams.get('type') === 'heartbeat' ? heartbeats : traces)[release] ?? [];
		const page = Number(u.searchParams.get('page'));
		const per = Number(u.searchParams.get('per_page'));
		return { ok: true, status: 200, json: async () => ({ data: all.slice((page - 1) * per, page * per), paging: {} }) };
	};
	return { fetch, seen };
}
const beats = (n, devices, hours = 1) =>
	Array.from({ length: n }, (_, i) => ({
		type: 'heartbeat',
		device: { device_serial: `TESTDEV-${i % devices}` },
		event_info: { metrics: { operational_hours: hours } },
	}));
const reboots = (n, reason, devices = 5, pc) =>
	Array.from({ length: n }, (_, i) => ({
		type: 'trace',
		device: { device_serial: `TESTDEV-${i % devices}` },
		event_info: { reason, pc: pc ?? 0x400d0000 },
	}));

function worktree() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-devtel-'));
	fs.mkdirSync(path.join(dir, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(dir, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-9', role: 'debugger', kind: 'bug' }));
	return dir;
}
const cfg = (device) => merge(defaults, { telemetry: { device: { source: 'memfault', project: 'test-org/test-device', ...device } } });

// ---- reboot reasons and signatures ----

test('reboot reason ids map to the classes a crash rate is broken down by', () => {
	assert.equal(reasonClass(0x0002), 'expected');
	assert.equal(reasonClass(0x0007), 'expected');
	assert.equal(reasonClass(0x8008), 'panic');
	assert.equal(reasonClass(0x8001), 'panic');
	assert.equal(reasonClass(0x9400), 'panic');
	assert.equal(reasonClass(0x800c), 'watchdog');
	assert.equal(reasonClass(0x8005), 'watchdog');
	assert.equal(reasonClass(0x8003), 'brownout');
	assert.equal(reasonClass(0x8009), 'other');
	assert.equal(reasonClass(null), 'unknown');
	assert.equal(reasonCode('0x800C'), 0x800c);
	assert.equal(reasonCode({ value: 32771 }), 0x8003);
	assert.equal(reasonCode('watchdog'), null);
	assert.equal(signatureMatcher('task_watchdog')({ reason: 0x800c }), true);
	assert.equal(signatureMatcher('watchdog')({ reason: 0x8006 }), true);
	assert.equal(signatureMatcher('0x8003')({ reason: 0x8003 }), true);
	assert.equal(signatureMatcher('pc:0x400d1234')({ reason: 0x8008, pc: 0x400d1234 }), true);
	assert.equal(signatureMatcher('pc:0x400d1234')({ reason: 0x8008, pc: 0x400d0000 }), false);
	assert.throws(() => signatureMatcher('crashed'), /not a reboot reason/);
});

// ---- the Memfault adapter ----

test('one window: device-hours from heartbeats, crashes from unexpected reboots, distinct devices, and counts alone', async () => {
	const { fetch, seen } = fakeMemfault({
		heartbeats: { '1.4.0': [...beats(240, 30, 1), { type: 'heartbeat', device: 'TESTDEV-99', event_info: { metrics: {} } }] },
		traces: { '1.4.0': [...reboots(3, 0x800c), ...reboots(2, 0x8008), ...reboots(4, 0x0002), ...reboots(1, 0x8003)] },
	});
	const w = await fetchWindow({
		fetch,
		token: TOKEN,
		project: 'test-org/test-device',
		cohort: 'beta',
		release: '1.4.0',
		since: '2026-12-01T00:00:00.000Z',
		until: '2026-12-08T00:00:00.000Z',
		signature: 'task_watchdog',
	});
	assert.equal(w.devices, 31);
	assert.equal(w.hours, 241);
	assert.equal(w.hoursEstimated, 1, 'a heartbeat without operational_hours counts as one hour, and says so');
	assert.equal(w.crashes, 6);
	assert.deepEqual(w.reboots, { panic: 2, watchdog: 3, brownout: 1, other: 0, expected: 4, unknown: 0 });
	assert.equal(w.signatureCount, 3);
	assert.equal(w.truncated, false);
	assert.doesNotMatch(JSON.stringify(w), /TESTDEV/, 'no device serial leaves the adapter');
	// read-only requests to the events of that project, with the filters and the token as a bearer
	for (const r of seen) {
		assert.equal(r.url.origin, 'https://api.memfault.com');
		assert.equal(r.url.pathname, '/api/v0/organizations/test-org/projects/test-device/events');
		assert.equal(r.url.searchParams.get('release'), '1.4.0');
		assert.equal(r.url.searchParams.get('cohort'), 'beta');
		assert.equal(r.url.searchParams.get('since'), '2026-12-01T00:00:00.000Z');
		assert.equal(r.auth, `Bearer ${TOKEN}`);
		assert.doesNotMatch(r.url.href, new RegExp(TOKEN), 'the token is never in a URL');
	}
	assert.deepEqual([...new Set(seen.map((r) => r.url.searchParams.get('type')))], ['heartbeat', 'trace']);
	assert.equal(seen.filter((r) => r.url.searchParams.get('type') === 'heartbeat').length, 3, 'every page: 100, 100, 41');
});

test('a window past telemetry.device.maxEvents is cut and marked truncated', async () => {
	const { fetch } = fakeMemfault({ heartbeats: { any: beats(450, 10) } });
	const w = await fetchWindow({ fetch, token: TOKEN, project: 'test-org/test-device', since: '2026-12-01', until: '2026-12-02', maxEvents: 200 });
	assert.equal(w.truncated, true);
	assert.equal(w.events, 200);
});

// ---- windows, rates and the verdict ----

test('the windows: after from the release for windowDays (cut at now), before as long just before it', () => {
	const now = new Date('2026-12-10T00:00:00Z');
	assert.deepEqual(windows({ since: '2026-12-01T00:00:00Z', windowDays: 7, now }), {
		before: { since: '2026-11-24T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z' },
		after: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-08T00:00:00.000Z' },
	});
	assert.equal(windows({ since: '2026-12-08T00:00:00Z', windowDays: 7, now }).before.since, '2026-12-06T00:00:00.000Z');
	assert.throws(() => windows({ since: '2026-12-11', windowDays: 7, now }), /future/);
	assert.throws(() => windows({ since: 'yesterday', windowDays: 7, now }), /ISO/);
});

const win = (devices, hours, crashes, extra = {}) => ({ devices, hours, crashes, signatureCount: null, truncated: false, ...extra });

test('the verdict: a crash-rate rise past the threshold and the floor fails, anything less passes', () => {
	assert.equal(rate(5, 1000), 5);
	assert.equal(rate(1, 0), null);
	// 2 -> 4 per 1000 device-hours: +100%, +2
	let v = decide({ before: win(50, 5000, 10), after: win(50, 5000, 20), opts: OPTS });
	assert.equal(v.verdict, 'fail');
	assert.match(v.why, /rose from 2 to 4/);
	// 2 -> 2.4: +20%, under the threshold
	assert.equal(decide({ before: win(50, 5000, 10), after: win(50, 5000, 12), opts: OPTS }).verdict, 'pass');
	// 0.2 -> 0.6: +200% but only +0.4, under the floor
	assert.equal(decide({ before: win(50, 5000, 1), after: win(50, 5000, 3), opts: OPTS }).verdict, 'pass');
	// falling passes
	assert.equal(decide({ before: win(50, 5000, 20), after: win(50, 5000, 2), opts: OPTS }).verdict, 'pass');
});

test('too little data is inconclusive, never a pass', () => {
	for (const [before, after] of [
		[win(50, 5000, 10), win(5, 5000, 0)],
		[win(50, 5000, 10), win(50, 100, 0)],
		[win(3, 5000, 10), win(50, 5000, 0)],
		[win(50, 5000, 10, { truncated: true }), win(50, 5000, 0)],
	]) {
		const v = decide({ before, after, opts: OPTS });
		assert.equal(v.verdict, 'inconclusive', JSON.stringify({ before, after }));
	}
});

test('a named crash signature passes only when it stopped after the release', () => {
	const before = win(50, 5000, 30, { signatureCount: 25 });
	assert.equal(decide({ before, after: win(50, 5000, 5, { signatureCount: 0 }), signature: 'task_watchdog', opts: OPTS }).verdict, 'pass');
	const still = decide({ before, after: win(50, 5000, 5, { signatureCount: 2 }), signature: 'task_watchdog', opts: OPTS });
	assert.equal(still.verdict, 'fail');
	assert.match(still.why, /task_watchdog occurred 2 times/);
	// little data before: the signature's absence decides; little data after: inconclusive
	assert.equal(decide({ before: win(2, 10, 3), after: win(50, 5000, 1, { signatureCount: 0 }), signature: 'panic', opts: OPTS }).verdict, 'pass');
	assert.equal(decide({ before, after: win(2, 10, 0, { signatureCount: 0 }), signature: 'panic', opts: OPTS }).verdict, 'inconclusive');
	// gone, yet the crash rate rose: still a regression
	assert.equal(
		decide({ before: win(50, 5000, 5), after: win(50, 5000, 40, { signatureCount: 0 }), signature: 'brownout', opts: OPTS }).verdict,
		'fail',
	);
});

// ---- fetch, decide and the secret ----

test('fetch keeps both windows in the run state, reads the token from the state folder, and nothing it writes or prints holds the token or a serial', async () => {
	const dir = worktree();
	const env = { ...process.env, DF_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-devtel-state-')) };
	fs.writeFileSync(path.join(env.DF_STATE_DIR, '.env.local'), `MEMFAULT_ORG_TOKEN="${TOKEN}"\n`);
	assert.equal(readSecret('MEMFAULT_ORG_TOKEN', env), TOKEN);
	const { fetch, seen } = fakeMemfault({
		heartbeats: { '1.3.2': beats(3000, 40, 1), '1.4.0': beats(3000, 40, 1) },
		traces: { '1.3.2': reboots(30, 0x800c), '1.4.0': reboots(2, 0x8008) },
	});
	const r = await fetchBoth({
		worktree: dir,
		version: '1.4.0',
		previous: '1.3.2',
		since: '2026-12-01T00:00:00Z',
		signature: 'task_watchdog',
		cfg: cfg(),
		env,
		fetch,
		now: new Date('2026-12-10T00:00:00Z'),
	});
	assert.equal(r.file, snapshotFile(dir));
	const text = fs.readFileSync(r.file, 'utf8');
	assert.doesNotMatch(text, /oat_|TESTDEV/);
	assert.equal(new Set(seen.map((s) => s.url.searchParams.get('release'))).size, 2);
	const { verdict, snap } = decideFile({ worktree: dir, cfg: cfg() });
	assert.equal(verdict.verdict, 'pass');
	const out = describe(snap, verdict);
	assert.match(out, /before: 1\.3\.2/);
	assert.match(out, /signature 0/);
	assert.doesNotMatch(out, /oat_|TESTDEV/);
	assert.deepEqual(scrubFindings(out), [], 'the summary passes the scrub rule as it is');
	// a refusal from the source names the status, never the token or the body that echoed it
	await assert.rejects(
		fetchBoth({
			worktree: dir,
			version: '1.4.0',
			since: '2026-12-01',
			cfg: cfg(),
			env,
			fetch: fakeMemfault({ status: 401 }).fetch,
			now: new Date('2026-12-10'),
		}),
		(e) => /HTTP 401/.test(e.message) && !e.message.includes(TOKEN),
	);
	// no token: a clear refusal before any request
	const bare = { ...process.env, DF_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-devtel-none-')) };
	await assert.rejects(
		fetchBoth({ worktree: dir, version: '1.4.0', since: '2026-12-01', cfg: cfg(), env: bare, fetch }),
		/MEMFAULT_ORG_TOKEN is not set/,
	);
	// only the run state of a run worktree
	await assert.rejects(fetchBoth({ worktree: os.tmpdir(), version: '1.4.0', since: '2026-12-01', cfg: cfg(), env, fetch }), /run\.json/);
});

test('decide exits 0 pass, 1 fail and 3 inconclusive, so the debug round records the verdict', () => {
	const run = (before, after) => {
		const dir = worktree();
		fs.mkdirSync(path.dirname(snapshotFile(dir)), { recursive: true });
		const w = (x) => ({
			since: '2026-12-01',
			until: '2026-12-08',
			release: '1.4.0',
			hoursEstimated: 0,
			events: 1,
			reboots: { panic: x.crashes, watchdog: 0, brownout: 0, other: 0, expected: 0, unknown: 0 },
			...x,
		});
		fs.writeFileSync(
			snapshotFile(dir),
			JSON.stringify({
				source: 'memfault',
				project: 'test-org/test-device',
				cohort: null,
				version: '1.4.0',
				previous: null,
				signature: null,
				windows: { before: w(before), after: w(after) },
			}),
		);
		fs.mkdirSync(path.join(dir, '.devfactory'));
		fs.writeFileSync(
			path.join(dir, '.devfactory', 'config.json'),
			JSON.stringify({ telemetry: { device: { source: 'memfault', project: 'test-org/test-device' } } }),
		);
		return spawnSync(process.execPath, [SCRIPT, 'decide', '--worktree', dir], { cwd: dir, encoding: 'utf8', env: process.env });
	};
	const pass = run(win(50, 5000, 10), win(50, 5000, 10));
	assert.equal(pass.status, 0, pass.stderr);
	assert.match(pass.stdout, /verdict: pass/);
	assert.equal(run(win(50, 5000, 10), win(50, 5000, 40)).status, 1);
	assert.equal(run(win(50, 5000, 10), win(2, 5000, 0)).status, 3);
});

// ---- doctor ----

test('doctor: nothing without a source, the token checked when one is set, a live read only when asked', async () => {
	assert.deepEqual(await doctorLines({ cfg: defaults, env: {} }), []);
	const env = { DF_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'df-devtel-doc-')) };
	assert.match((await doctorLines({ cfg: cfg(), env }))[0], /^FAIL MEMFAULT_ORG_TOKEN not set/);
	assert.match((await doctorLines({ cfg: cfg(), env, lenient: true }))[0], /^warn MEMFAULT_ORG_TOKEN not set/);
	let calls = 0;
	const fetch = async () => {
		calls++;
		return { ok: false, status: 401 };
	};
	const withToken = { ...env, MEMFAULT_ORG_TOKEN: TOKEN };
	assert.deepEqual(await doctorLines({ cfg: cfg(), env: withToken, fetch }), ['ok MEMFAULT_ORG_TOKEN set (telemetry.device.source memfault)']);
	assert.equal(calls, 0, 'no request unless --live');
	const live = await doctorLines({ cfg: cfg(), env: withToken, fetch, live: true });
	assert.equal(calls, 1);
	assert.match(live[1], /^FAIL memfault refused test-org\/test-device with HTTP 401/);
	assert.doesNotMatch(live.join('\n'), /oat_/);
	// a pass's doctor (--ci) never asks for the live read
	const doctor = fs.readFileSync(path.join(ROOT, 'scripts', 'doctor.sh'), 'utf8');
	assert.match(doctor, /\[ "\$CI" = 0 \] && DT_ARGS\+=\(--live\)/);
});

// ---- the guard, the sandbox and the session ----

test("the debugger's shell runs exactly the documented fetch and decide, and the round's loop", () => {
	const W = '/work/.worktrees/app/validate-FW-9';
	const fw = {
		role: 'debugger',
		branch: 'validate-FW-9',
		key: 'FW-9',
		containerOnly: true,
		service: 'fw',
		cwd: W,
		home: '/Users/dev',
		stateDir: '/Users/dev/.dev-factory',
		env: {},
	};
	const plain = { role: 'debugger', branch: 'validate-FW-9' };
	const script = `"${PLUGIN_ROOT}/scripts/device-telemetry.mjs"`;
	const ok = [
		`node ${script} fetch --worktree ${W} --version 1.4.0 --previous 1.3.2 --since 2026-12-01T10:00:00Z --signature task_watchdog`,
		`node ${script} fetch --worktree ${W} --version v1.4.0+build.7 --since 2026-12-01 --signature pc:0x400d1234`,
		`node "${PLUGIN_ROOT}/bin/qa.mjs" debug run --worktree ${W} --id 1 -- node ${script} decide --worktree ${W}`,
	];
	for (const c of ok) for (const ctx of [fw, plain]) assert.equal(evaluate(c, ctx).deny, false, `${c}: ${evaluate(c, ctx).reason ?? ''}`);
	// what qa.mjs debug run itself judges: the command after --, quotes gone
	assert.equal(evaluate(`node ${PLUGIN_ROOT}/scripts/device-telemetry.mjs decide --worktree ${W}`, plain).deny, false);
	for (const c of [
		`node ${script} token`,
		`node ${script} doctor --live`,
		`node ${script} fetch --worktree ${W} --version 1.4.0 --since 2026-12-01 > ${W}/out.json`,
		`node ${script} fetch --worktree $(pwd) --version 1.4.0 --since 2026-12-01`,
		`node ${script} fetch --worktree ${W} --version 1.4.0 --since 2026-12-01; rm -rf ${W}`,
		`node ${script} decide --worktree ${W} --snapshot /tmp/forged.json`,
		`node /tmp/evil/device-telemetry.mjs decide --worktree ${W}`,
		`curl -s https://api.memfault.com/api/v0/organizations/test-org/projects/test-device/events`,
	])
		assert.equal(evaluate(c, fw).deny, true, `should be refused: ${c}`);
});

test('the token stays out of the session: a secret of the settings page, dropped by the pass, read by the reader outside the sandbox', () => {
	const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'catalog.json'), 'utf8'));
	assert.deepEqual(cat.secrets.MEMFAULT_ORG_TOKEN.neededWhen, { 'telemetry.device.source': 'memfault' });
	const row = secretsReport({ want: [], config: cfg(), env: {} }).find((r) => r.name === 'MEMFAULT_ORG_TOKEN');
	assert.deepEqual({ ...row }, { name: 'MEMFAULT_ORG_TOKEN', state: 'empty', neededBy: ['telemetry.device.source memfault'], optional: false });
	assert.ok(!secretsReport({ want: [], config: defaults, env: {} }).some((r) => r.name === 'MEMFAULT_ORG_TOKEN'));
	assert.ok(
		accountScriptExclusions().some((c) => /^node ".*\/scripts\/device-telemetry\.mjs" \*$/.test(c)),
		'the reader runs outside the pass sandbox',
	);
	assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'runtime.sh'), 'utf8'), /WOKWI_CLI_TOKEN MEMFAULT_ORG_TOKEN; do/);
	assert.ok(
		scrubFindings(`token ${TOKEN}`).some((f) => f.rule === 'API key'),
		'an Organization Auth Token is refused by the scrub rule',
	);
});

test('an improver cannot edit the reader or a source', () => {
	for (const f of ['scripts/device-telemetry.mjs', 'scripts/telemetry/memfault.mjs', 'scripts/telemetry/index.mjs'])
		for (const prefix of [undefined, '']) {
			const v = evaluateEdit({
				filePath: `${prefix ?? 'dev-factory/'}${f}`,
				root: '/r',
				active: true,
				run: { role: 'improver', key: 'APP-5', factoryPrefix: prefix },
			});
			assert.equal(v.deny, true, f);
		}
});

// ---- the record ----

test('a validation round records a device evidence item', () => {
	const dir = worktree();
	const rec = debugLib.open({ root: dir, trigger: 'validate', command: 'device-telemetry.mjs fetch' });
	const file = path.join(dir, '.dev-factory', 'debug', '001.json');
	const loop = `node ${PLUGIN_ROOT}/scripts/device-telemetry.mjs decide --worktree ${dir}`;
	fs.writeFileSync(file, JSON.stringify({ ...rec, loops: [{ command: loop, exitCode: 0 }] }));
	const done = debugLib.record({
		root: dir,
		id: 1,
		loop,
		rootCause: 'validated: crash rate fell from 6 to 0.7 per 1000 device-hours and task_watchdog stopped after 1.4.0',
		evidence: [
			{
				kind: 'device',
				ref: 'memfault test-org/test-device 1.4.0',
				summary: 'crash rate 6 -> 0.7 per 1000 device-hours, 3000 device-hours each',
			},
		],
		fixPlan: 'none: post-merge validation',
	});
	assert.equal(done.status, 'recorded');
	assert.equal(done.loop.exitCode, 0);
});

// ---- settings ----

test('the device settings: defaults valid, each value checked, and the sources list matches the files', () => {
	assert.deepEqual(DEVICE_TELEMETRY_SOURCES, Object.keys(SOURCES));
	assert.deepEqual(validate(defaults, { env: {} }), []);
	assert.deepEqual(validate(cfg({ cohort: 'beta' }), { env: {} }), []);
	const problems = (device) => validate(merge(defaults, { telemetry: { device } }), { env: {} }).join('\n');
	assert.match(problems({ source: 'insights', project: 'a/b' }), /telemetry\.device\.source must be one of memfault/);
	assert.match(problems({ source: 'memfault' }), /telemetry\.device\.project is not/);
	assert.match(problems({ project: 'just-one' }), /telemetry\.device\.project must be/);
	assert.match(problems({ cohort: 'two words' }), /telemetry\.device\.cohort/);
	assert.match(problems({ crashRateThreshold: -1 }), /crashRateThreshold/);
	assert.match(problems({ crashRateFloor: 'one' }), /crashRateFloor/);
	assert.match(problems({ minDevices: 0 }), /minDevices/);
	assert.match(problems({ minHours: 1.5 }), /minHours/);
	assert.match(problems({ windowDays: 0 }), /windowDays/);
	assert.match(problems({ maxEvents: 5 }), /maxEvents/);
	// the window never exceeds the longest telemetry read
	const s = merge(defaults, { telemetry: { maxWindowDays: 3, device: { windowDays: 10 } } });
	assert.equal(settings(s).windowDays, 3);
	assert.equal(settings(defaults).windowDays, 7);
});
