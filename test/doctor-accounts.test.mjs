import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { DOCTOR, machine, withServers } from './doctor-fixtures.mjs';

// ---- the Context7 key ----

// A stand-in for Context7 on 127.0.0.1 that answers every request with `status` and `body` and records the Authorization header.
async function context7(status, body) {
	const seen = [];
	const server = http.createServer((req, res) => {
		seen.push({ url: req.url, auth: req.headers.authorization });
		res.writeHead(status, { 'content-type': 'application/json' });
		res.end(body);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}
// doctor.sh while the test's own server answers: spawnSync would block the event loop the server runs on
const runAsync = (m, ...a) =>
	new Promise((resolve) => {
		const p = spawn('bash', [DOCTOR, ...a], { env: m.env, cwd: m.repo });
		let stdout = '';
		let stderr = '';
		p.stdout.on('data', (d) => (stdout += d));
		p.stderr.on('data', (d) => (stderr += d));
		p.on('close', (status) => resolve({ status, stdout, stderr }));
	});

test('doctor proves the Context7 key with one search: a refused key is a FAIL with the fix, a good one ok', async () => {
	const refused = await context7(401, '{"message":"Invalid API key. Please check your API key."}');
	try {
		const m = machine();
		withServers(m, { context7: true });
		Object.assign(m.env, { CONTEXT7_API_KEY: 'ctx7sk-sekrit', DF_CONTEXT7_URL: refused.url });
		const out = await runAsync(m);
		assert.match(out.stdout, /FAIL {2}context7: Context7 refuses CONTEXT7_API_KEY \(HTTP 401: invalid API key\).*context7\.com\/dashboard/);
		assert.notEqual(out.status, 0);
		assert.doesNotMatch(out.stdout + out.stderr, /sekrit/);
		assert.equal(refused.seen.length, 1, 'one request');
		assert.equal(refused.seen[0].auth, 'Bearer ctx7sk-sekrit');
		assert.match(refused.seen[0].url, /^\/api\/v2\/libs\/search\?/);
		// before a pass a refused key is asked about every time and is a warning: the pass still runs
		const ci = await runAsync(m, '--ci');
		assert.match(ci.stdout, /warn {2}context7: Context7 refuses CONTEXT7_API_KEY/);
		await runAsync(m, '--ci');
		assert.equal(refused.seen.length, 3, 'a refused key is not remembered');
	} finally {
		await refused.close();
	}
	const good = await context7(200, JSON.stringify({ results: [{ id: '/espressif/esp-idf', title: 'ESP-IDF' }] }));
	try {
		const m = machine();
		withServers(m, { context7: true });
		Object.assign(m.env, { CONTEXT7_API_KEY: 'ctx7sk-sekrit', DF_CONTEXT7_URL: good.url });
		assert.match((await runAsync(m)).stdout, /ok {4}context7: CONTEXT7_API_KEY works \(a library search answered with 1 result\)/);
		// before a pass the good answer is reused: one request for the first pass, none for the passes after it
		assert.match((await runAsync(m, '--ci')).stdout, /ok {4}context7: CONTEXT7_API_KEY works/);
		await runAsync(m, '--ci');
		assert.equal(good.seen.length, 2, 'a good key is checked once by the passes, then remembered');
		// a new key is checked again
		m.env.CONTEXT7_API_KEY = 'ctx7sk-other';
		await runAsync(m, '--ci');
		assert.equal(good.seen.length, 3);
	} finally {
		await good.close();
	}
});

test('doctor only warns when Context7 cannot be reached, and asks nothing when context7 is off', async () => {
	const m = machine();
	withServers(m, { context7: true });
	// a closed port on loopback: the connection is refused at once, as offline
	Object.assign(m.env, { CONTEXT7_API_KEY: 'ctx7sk-sekrit', DF_CONTEXT7_URL: 'http://127.0.0.1:9' });
	const out = await runAsync(m);
	assert.match(out.stdout, /warn {2}context7: could not reach Context7 to check CONTEXT7_API_KEY/);
	assert.doesNotMatch(out.stdout, /FAIL {2}context7/);
	const off = machine();
	withServers(off, { jira: true });
	Object.assign(off.env, { CONTEXT7_API_KEY: 'ctx7sk-sekrit', DF_CONTEXT7_URL: 'http://127.0.0.1:9' });
	assert.doesNotMatch((await runAsync(off)).stdout, /context7:/);
});

// ---- models ----

test('doctor prints the model and effort of every operation with their sources, and warns where effort may be lowered', () => {
	const m = machine();
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ models: { reviewer: 'opus', efforts: { reviewer: 'max' } } }));
	const r = m.run();
	assert.match(r.stdout, /ok {4}scheduled pass: model sonnet \(default\), effort high \(default\)/);
	assert.match(r.stdout, /ok {4}reviewer: model opus \(project\), effort max \(project\)/);
	assert.match(r.stdout, /ok {4}blocked-task decision: model sonnet \(default\), effort low \(default\)/);
	assert.match(r.stdout, /warn {2}reviewer: effort max .*Claude Code/);
	assert.doesNotMatch(r.stdout, /FAIL {2}.*(model|effort)/);
});

test('a bad model is a doctor FAIL whose first line names the key, its value and its layer', () => {
	const m = machine();
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ models: { builder: 'fabel' } }));
	const r = m.run('--ci');
	assert.equal(r.status, 1);
	assert.match(r.stdout, /FAIL {2}config\.json invalid: models\.builder is "fabel" \(project\)/);
	m.env.DF_EFFORT = 'ultra';
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), '{}');
	assert.match(m.run('--ci').stdout, /FAIL {2}config\.json invalid: DF_EFFORT=ultra \(models\.effort\)/);
});

test('a bad models.effort is reported by exactly one FAIL line', () => {
	const m = machine();
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ models: { effort: 'ultra' } }));
	const r = m.run('--ci');
	assert.equal(r.status, 1);
	const fails = r.stdout.split('\n').filter((l) => l.startsWith('FAIL') && /ultra|models\.effort/.test(l));
	assert.equal(fails.length, 1, fails.join('\n'));
	assert.match(fails[0], /config\.json invalid: models\.effort is "ultra" \(project\)/);
	assert.match(r.stdout, /ok {4}debugger: model sonnet \(default\), effort high \(default\)/, 'the rows that are fine are still shown');
});

// ---- subscription usage ----

const hours = (h) => new Date(Date.now() + h * 3600000);
const usagePayload = (over = {}) => ({
	subscription_type: 'max',
	rate_limits_available: true,
	rate_limits: {
		five_hour: { utilization: 11, resets_at: hours(1).toISOString() },
		seven_day: { utilization: 45, resets_at: hours(72).toISOString() },
	},
	limits: [],
	...over,
});
const hhmm = (d) => d.toISOString().slice(11, 16);
const weekday = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
const usageLines = (out) => out.split('\n').filter((l) => /usage/i.test(l) && /^(ok|warn|FAIL) /.test(l));

test('doctor prints the usage line and warns, not fails, without rate limits', () => {
	const five = hours(1);
	const week = hours(72);
	const payload = usagePayload({
		rate_limits: { five_hour: { utilization: 11, resets_at: five.toISOString() }, seven_day: { utilization: 45, resets_at: week.toISOString() } },
	});
	const good = machine({ usage: payload }).run().stdout;
	assert.match(
		good,
		new RegExp(
			`ok {4}usage: 5h 11% \\(resets ${hhmm(five)}\\) · week 45% \\(resets ${weekday(week)} ${hhmm(week)}\\) · factory share 85% · mode standard · slots 1`,
		),
	);
	assert.match(good, /ok {4}usage: hooks-off probe works/);
	assert.match(good, /ok {4}usage: get_usage reachable/);
	assert.equal(usageLines(good).filter((l) => /^(warn|FAIL)/.test(l)).length, 0, good);

	// no rate limits in the account: a warning, never a FAIL
	const none = machine({ usage: { subscription_type: 'pro', rate_limits_available: false } }).run().stdout;
	assert.match(none, /warn {2}usage: get_usage reports no rate limits \(rate_limits_available is false\)/);
	assert.match(none, /usage: unknown \(no rate limits reported\)/);
	assert.doesNotMatch(none, /FAIL {2}usage/);

	// claude gives no answer: unreachable, a warning
	const down = machine().run().stdout;
	assert.match(down, /warn {2}usage: get_usage unreachable \(no get_usage response\)/);
	assert.match(down, /usage: unknown \(no get_usage response\)/);
	assert.doesNotMatch(down, /ok {4}usage: hooks-off probe works/);
	assert.doesNotMatch(down, /FAIL {2}usage/);
});

test('doctor warns when the usage snapshot is older than 3 poll intervals', () => {
	const m = machine();
	fs.mkdirSync(m.env.DF_STATE_DIR, { recursive: true });
	const old = new Date(Date.now() - 3600000).toISOString();
	fs.writeFileSync(
		path.join(m.env.DF_STATE_DIR, 'usage.json'),
		JSON.stringify({
			fetchedAt: old,
			source: 'get_usage',
			fiveHour: { pct: 5, resetsAt: hours(1).toISOString() },
			week: { pct: 5, resetsAt: hours(70).toISOString() },
			scoped: [],
			throttle: null,
		}),
	);
	const out = m.run().stdout;
	assert.match(out, /warn {2}usage: snapshot is 60 minutes old \(older than 3 x usage\.pollMinutes\)/);
	assert.doesNotMatch(out, /FAIL {2}usage/);
});

test('doctor skips the usage probe when usage.enabled is false', () => {
	const m = machine({ usage: usagePayload() });
	m.env.DF_USAGE_ENABLED = 'false';
	const out = m.run().stdout;
	assert.match(out, /ok {4}usage: scheduling is off \(usage\.enabled is false\)/);
	assert.equal(fs.existsSync(path.join(m.env.DF_STATE_DIR, 'usage.json')), false, 'nothing was probed');
});

test('doctor says whether claude takes --autocompact for models.builderContextWindow, and warns when the variable overrides it', () => {
	const old = machine({ help: '  --model <model>' });
	assert.match(old.run().stdout, /warn {2}this claude has no --autocompact: models\.builderContextWindow is not applied/);
	const current = machine({ help: '  --autocompact <auto|tokens>   Auto-compact window size' });
	assert.match(current.run().stdout, /ok {4}claude takes --autocompact \(models\.builderContextWindow 400000\)/);
	current.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '200000';
	assert.match(current.run().stdout, /warn {2}CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000 is set and overrides models\.builderContextWindow/);
});
