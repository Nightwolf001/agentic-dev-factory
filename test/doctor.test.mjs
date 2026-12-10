import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const PLUGIN = path.resolve(import.meta.dirname, '..');
const DOCTOR = path.join(PLUGIN, 'scripts/doctor.sh');
const OPTIONAL = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'plugins.json'), 'utf8'))
	.plugins.filter((p) => !p.required)
	.map((p) => p.id);

// A machine for doctor.sh to look at: a repository, a home, and stand-ins for `claude` and `gh` that answer from files.
function machine({ installed = [], ghFailures = 0, usage = null, help = '' } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-doctor-')));
	const repo = path.join(root, 'repo');
	const home = path.join(root, 'home');
	const bin = path.join(root, 'bin');
	for (const d of [repo, home, bin, path.join(home, 'Library/LaunchAgents')]) fs.mkdirSync(d, { recursive: true });
	for (const a of [
		['init', '-q'],
		['config', 'user.name', 'Dev Person'],
		['config', 'user.email', 'dev@example.test'],
	])
		execFileSync('git', ['-C', repo, ...a]);
	const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
	const plugins = path.join(root, 'plugins.txt');
	fs.writeFileSync(plugins, installed.join('\n') + '\n');
	// the usage probe speaks stream-json: it answers the get_usage request with the payload given, or not at all
	const usageFile = path.join(root, 'usage-payload.json');
	if (usage)
		fs.writeFileSync(
			usageFile,
			JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'u1', response: usage } }) + '\n',
		);
	const probe = usage ? `read -r _; cat "${usageFile}"` : 'exit 0';
	stub(
		'claude',
		`case "$*" in "--version") echo "2.1.0 (Claude Code)" ;; "--help") printf "%s\\n" ${JSON.stringify(help)} ;; "plugin list") cat "${plugins}" ;; *stream-json*) ${probe} ;; *) exit 0 ;; esac`,
	);
	const ghCalls = path.join(root, 'gh-calls');
	stub('gh', `n=$(cat "${ghCalls}" 2>/dev/null || echo 0); echo $((n+1)) > "${ghCalls}"; [ "$n" -ge ${ghFailures} ]`);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		HOME: home,
		DF_STATE_DIR: path.join(home, '.dev-factory'),
		DF_GH_RETRY_SECONDS: '0',
		DF_REPO: repo,
		TZ: 'UTC',
	};
	delete env.DF_TAKEOVER;
	const slug = execFileSync('bash', ['-c', `DIR="${PLUGIN}"; . "${PLUGIN}/scripts/runtime.sh"; df_slug "${repo}"`], { encoding: 'utf8' });
	const run = (...a) => spawnSync('bash', [DOCTOR, ...a], { encoding: 'utf8', env, cwd: repo });
	return { root, repo, home, slug, run, env, ghCalls: () => Number(fs.readFileSync(ghCalls, 'utf8')) };
}

test('gh is asked a second time before doctor calls it unauthenticated, and a lasting failure is a FAIL', () => {
	const blip = machine({ ghFailures: 1 });
	assert.match(blip.run().stdout, /ok {4}gh authenticated/);
	assert.equal(blip.ghCalls(), 2);
	const down = machine({ ghFailures: 99 });
	assert.match(down.run().stdout, /FAIL {2}gh not authenticated/);
	assert.equal(down.ghCalls(), 2, 'one retry, not a loop');
});

test('an optional plugin that is missing is a warning that says how to add it, and one that is installed is ok', () => {
	if (!OPTIONAL.length) return;
	const none = machine({ installed: ['superpowers@claude-plugins-official'] });
	const out = none.run().stdout;
	for (const id of OPTIONAL)
		assert.match(
			out,
			new RegExp(`warn {2}optional plugin ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not installed \\(dev-factory install --apply`),
		);
	const all = machine({ installed: ['superpowers@claude-plugins-official', ...OPTIONAL] });
	for (const id of OPTIONAL) assert.match(all.run().stdout, new RegExp(`ok {4}optional plugin ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test(
	'an installed scheduled job without TERM, LANG, LC_ALL and the state folder as working directory is a warning',
	{ skip: process.platform !== 'darwin' },
	() => {
		const m = machine();
		const plist = path.join(m.home, 'Library/LaunchAgents', `com.dev-factory.${m.slug}.tick.plist`);
		fs.writeFileSync(plist, '<plist><dict><key>Label</key><string>x</string></dict></plist>\n');
		assert.match(m.run().stdout, /warn {2}the installed tick job lacks: TERM LANG LC_ALL WorkingDirectory/);
		const state = path.join(m.home, '.dev-factory');
		fs.writeFileSync(
			plist,
			`<plist><dict><key>EnvironmentVariables</key><dict><key>TERM</key><string>xterm</string><key>LANG</key><string>en_US.UTF-8</string><key>LC_ALL</key><string>en_US.UTF-8</string></dict><key>WorkingDirectory</key>\n<string>${state}</string></dict></plist>\n`,
		);
		assert.match(m.run().stdout, /ok {4}scheduled job tick has TERM, LANG, LC_ALL and the state folder as working directory/);
	},
);

test(
	'--ci is recognised in any position: it skips the checks of the installed jobs, which a CI machine does not have',
	{ skip: process.platform !== 'darwin' },
	() => {
		const m = machine();
		fs.writeFileSync(path.join(m.home, 'Library/LaunchAgents', `com.dev-factory.${m.slug}.tick.plist`), '<plist><dict></dict></plist>\n');
		assert.match(m.run('--lenient').stdout, /the installed tick job lacks/, 'without --ci the job is checked');
		assert.doesNotMatch(m.run('--ci').stdout, /installed tick job lacks/);
		assert.doesNotMatch(m.run('--lenient', '--ci').stdout, /installed tick job lacks/, '--ci as the second argument counts too');
	},
);

// ---- the secrets the enabled servers need ----

const SECRETS = ['GITHUB_PERSONAL_ACCESS_TOKEN', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'CONTEXT7_API_KEY'];

function withServers(m, servers) {
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ mcp: { servers } }));
	for (const k of SECRETS) delete m.env[k];
}

test('doctor prints one line per secret the enabled servers read, and never a value', () => {
	const m = machine();
	withServers(m, { jira: true, github: true });
	const empty = m.run().stdout;
	assert.match(empty, /warn {2}JIRA_API_TOKEN empty: needed by jira/);
	assert.match(empty, /warn {2}JIRA_EMAIL empty: needed by jira/);
	assert.match(empty, /warn {2}GITHUB_PERSONAL_ACCESS_TOKEN empty: needed by github/);
	Object.assign(m.env, { JIRA_API_TOKEN: 'sekrit-value', JIRA_EMAIL: 'a@example.test', GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_sekrit' });
	const set = m.run();
	assert.match(set.stdout, /ok {4}JIRA_API_TOKEN set \(jira\)/);
	assert.match(set.stdout, /ok {4}GITHUB_PERSONAL_ACCESS_TOKEN set \(github\)/);
	assert.doesNotMatch(set.stdout + set.stderr, /sekrit/);
});

test('doctor warns that a token Claude reads itself must be exported when it is only in .env.local', () => {
	const m = machine();
	withServers(m, { jira: true, github: true });
	const state = m.env.DF_STATE_DIR;
	fs.mkdirSync(state, { recursive: true });
	fs.writeFileSync(
		path.join(state, '.env.local'),
		'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_stored\nJIRA_API_TOKEN=jira_stored\nJIRA_EMAIL=a@example.test\n',
		{
			mode: 0o600,
		},
	);
	const out = m.run();
	assert.match(out.stdout, /warn {2}GITHUB_PERSONAL_ACCESS_TOKEN is set only in .*\.env\.local.*export it in the shell that starts claude/);
	assert.match(out.stdout, /ok {4}JIRA_API_TOKEN set \(jira\)/, 'the Jira launcher reads .env.local itself');
	assert.doesNotMatch(out.stdout + out.stderr, /ghp_stored|jira_stored/);
	m.env.GITHUB_PERSONAL_ACCESS_TOKEN = 'ghp_stored';
	assert.match(m.run().stdout, /ok {4}GITHUB_PERSONAL_ACCESS_TOKEN set \(github\)/);
});

test('doctor shows the notes config validate prints', () => {
	const m = machine();
	fs.writeFileSync(path.join(m.repo, 'dev-factory.config.json'), '{}\n');
	assert.match(m.run().stdout, /warn {2}.*dev-factory\.config\.json is the old location/);
});

// ---- the container engine ----

// environment.type must be compose, or the doctor skips every docker check and a test of them would pass for nothing.
function withCompose(m) {
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ environment: { type: 'compose' } }));
}

// A docker whose daemon answers `info`, whose `compose version` is current and whose `context show` runs `contextShow`.
function fakeDocker(m, contextShow) {
	const body = [
		'case "$1 $2" in',
		'"info "*) exit 0 ;;',
		`"context show") ${contextShow} ;;`,
		'"compose version") [ "$3" = "--short" ] && echo v2.30.0 || echo "Docker Compose version v2.30.0"; exit 0 ;;',
		'esac',
		'exit 1',
	].join('\n');
	fs.writeFileSync(path.join(m.root, 'bin', 'docker'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

test('doctor names the engine context when the docker daemon answers', () => {
	const m = machine();
	withCompose(m);
	fakeDocker(m, 'echo orbstack; exit 0');
	const out = m.run().stdout;
	assert.match(out, /ok {4}docker reachable \(context orbstack\)/);
	assert.match(out, /ok {4}docker compose 2\.30\.0/, 'the docker checks ran');
});

test('doctor says the context is unknown when docker context show fails or prints nothing', () => {
	for (const contextShow of ['exit 1', 'exit 0']) {
		const m = machine();
		withCompose(m);
		fakeDocker(m, contextShow);
		const out = m.run().stdout;
		assert.match(out, /ok {4}docker reachable \(context unknown\)/, contextShow);
		assert.match(out, /ok {4}docker compose 2\.30\.0/, 'the docker checks ran');
	}
});

test('doctor says which engines to start when the docker daemon does not answer', () => {
	const m = machine();
	withCompose(m);
	const out = m.run().stdout;
	assert.match(out, /FAIL {2}docker daemon unreachable: start OrbStack or Docker Desktop/);
	assert.match(out, /FAIL {2}docker compose missing/, 'the docker checks ran');
});

// A firmware environment (idf, pio) builds in its pinned toolchain image: the doctor needs docker to answer and the image to be here.
function withFirmware(m, environment) {
	fs.mkdirSync(path.join(m.repo, '.devfactory'), { recursive: true });
	fs.writeFileSync(path.join(m.repo, '.devfactory', 'config.json'), JSON.stringify({ environment }));
}
// A docker that answers `info` and `compose version`, and has the images listed in `images` (one per line) for `image inspect`.
function firmwareDocker(m, images = []) {
	const list = path.join(m.root, 'images.txt');
	fs.writeFileSync(list, images.join('\n') + '\n');
	const body = [
		'case "$1 $2" in',
		'"info "*) exit 0 ;;',
		'"context show") echo orbstack ;;',
		'"compose version") echo "Docker Compose version v2.30.0" ;;',
		`"image inspect") grep -qxF "$3" "${list}" ;;`,
		'*) exit 1 ;;',
		'esac',
	].join('\n');
	fs.writeFileSync(path.join(m.root, 'bin', 'docker'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

test('doctor checks the pinned toolchain image of an idf environment and gives the pull command when it is missing', () => {
	const missing = machine();
	withFirmware(missing, { type: 'idf', idf: { version: 'v5.4.1' } });
	firmwareDocker(missing);
	const out = missing.run();
	assert.match(out.stdout, /ok {4}docker reachable \(context orbstack\)/);
	assert.match(out.stdout, /FAIL {2}toolchain image espressif\/idf:v5\.4\.1 is not on this machine: docker pull espressif\/idf:v5\.4\.1/);
	assert.notEqual(out.status, 0);

	const here = machine();
	withFirmware(here, { type: 'idf', idf: { version: '5.4.1' } });
	firmwareDocker(here, ['espressif/idf:v5.4.1']);
	assert.match(here.run().stdout, /ok {4}toolchain image espressif\/idf:v5\.4\.1 present/);
});

test('doctor fails a firmware environment clearly when docker is missing, its daemon is down, or no image is pinned', () => {
	// the suite's own docker refuses every call, as a stopped daemon does
	const down = machine();
	withFirmware(down, { type: 'pio', pio: { image: 'example/platformio:6.1.16' } });
	assert.match(down.run().stdout, /FAIL {2}docker daemon unreachable: start OrbStack or Docker Desktop \(environment\.type pio/);

	// no docker on the PATH at all: only the folders that hold node, bash and git
	const none = machine();
	withFirmware(none, { type: 'pio', pio: { image: 'example/platformio:6.1.16' } });
	const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'df-doctor-path-'));
	for (const tool of ['node', 'git'])
		fs.symlinkSync(execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), path.join(bare, tool));
	const r = spawnSync('bash', [DOCTOR], {
		encoding: 'utf8',
		env: { ...none.env, PATH: `${path.join(none.root, 'bin')}:${bare}:/usr/bin:/bin` },
		cwd: none.repo,
	});
	assert.match(r.stdout, /FAIL {2}docker not installed: environment\.type pio builds in a toolchain container/);

	const loose = machine();
	withFirmware(loose, { type: 'pio', pio: { image: 'example/platformio:latest' } });
	firmwareDocker(loose);
	assert.match(loose.run().stdout, /FAIL {2}no toolchain image: environment\.pio\.image must name a PlatformIO image/);
});

// hil: the toolchain container as for idf, and a board of the bench that matches the chip and label
test('doctor fails a hil environment with no matching board of the bench, and counts the free ones when there are', () => {
	const none = machine();
	withFirmware(none, { type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32s3', board: 'cyd' } });
	firmwareDocker(none, ['espressif/idf:v5.4.1']);
	const out = none.run().stdout;
	assert.match(out, /ok {4}toolchain image espressif\/idf:v5\.4\.1 present/);
	assert.match(
		out,
		/FAIL {2}no board of the bench matches environment\.hil\.chip esp32s3 and environment\.hil\.board cyd: a person registers one with dev-factory boards add/,
	);

	const some = machine();
	withFirmware(some, { type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32s3' } });
	firmwareDocker(some, ['espressif/idf:v5.4.1']);
	fs.mkdirSync(some.env.DF_STATE_DIR, { recursive: true });
	const b = (id) => ({ id, chip: 'esp32s3', usbSerial: `SN-${id}`, neverProvisioned: true });
	fs.writeFileSync(path.join(some.env.DF_STATE_DIR, 'boards.json'), JSON.stringify({ boards: [b('a'), b('b'), { ...b('c'), chip: 'esp32c3' }] }));
	const fine = some.run().stdout;
	assert.match(fine, /ok {4}hardware bench: 2 board\(s\) match, 2 free/);
	assert.doesNotMatch(fine, /offline/);
	// a board the recovery ladder took offline is not free, and the doctor says a person must look at it
	const offline = { at: '2026-12-10T10:00:00.000Z', reason: 'recovery failed' };
	fs.writeFileSync(path.join(some.env.DF_STATE_DIR, 'boards.json'), JSON.stringify({ boards: [b('a'), { ...b('b'), offline }] }));
	const out2 = some.run().stdout;
	assert.match(out2, /ok {4}hardware bench: 2 board\(s\) match, 1 free/);
	assert.match(out2, /warn {2}hardware bench: 1 board\(s\) offline after a failed recovery: .*dev-factory boards online --id <id>/);
});

// idf: the release the toolchain has against environment.idf.version, and Espressif's support for the pinned release
test('doctor compares the idf release of the image with the pin and fails a mismatch with the fix', () => {
	const match = machine();
	withFirmware(match, { type: 'idf', idf: { version: 'v6.0.1' } });
	firmwareDocker(match, ['espressif/idf:v6.0.1']);
	assert.match(match.run().stdout, /ok {4}ESP-IDF v6\.0\.1 \(the tag of espressif\/idf:v6\.0\.1\) matches environment\.idf\.version v6\.0\.1/);

	const mirror = machine();
	withFirmware(mirror, { type: 'idf', idf: { version: 'v6.0.1', image: 'mirror.example/idf:v5.5.1' } });
	firmwareDocker(mirror, ['mirror.example/idf:v5.5.1']);
	const out = mirror.run();
	assert.match(
		out.stdout,
		/FAIL {2}ESP-IDF v5\.5\.1 \(the tag of mirror\.example\/idf:v5\.5\.1\) is not the v6\.0\.1 environment\.idf\.version pins/,
	);
	assert.notEqual(out.status, 0);
});

test('doctor reads the release from the running fw container of the checkout when there is one', () => {
	const m = machine();
	withFirmware(m, { type: 'idf', idf: { version: 'v6.0.1' } });
	firmwareDocker(m, ['espressif/idf:v6.0.1']);
	// a recorded exec whose container answers with another release than the pin
	const exec = path.join(m.root, 'bin', 'fw-exec');
	fs.writeFileSync(exec, '#!/bin/bash\n[ "$1 $2" = "idf.py --version" ] && echo "ESP-IDF v6.0" && exit 0\nexit 1\n', { mode: 0o755 });
	fs.mkdirSync(path.join(m.repo, '.dev-factory'));
	fs.writeFileSync(path.join(m.repo, '.dev-factory', 'env.json'), JSON.stringify({ type: 'idf', exec }));
	assert.match(m.run().stdout, /FAIL {2}ESP-IDF v6\.0 \(idf\.py --version in the running fw container\) is not the v6\.0\.1/);
});

test('doctor fails an idf pin that is out of Espressif support, and only warns before a pass', () => {
	const m = machine();
	withFirmware(m, { type: 'idf', idf: { version: 'v4.4.8' } });
	firmwareDocker(m, ['espressif/idf:v4.4.8']);
	assert.match(m.run().stdout, /FAIL {2}ESP-IDF v4\.4 \(environment\.idf\.version v4\.4\.8\) is out of support since 2024-07-31/);
	assert.match(m.run('--ci').stdout, /warn {2}ESP-IDF v4\.4 \(environment\.idf\.version v4\.4\.8\) is out of support/);
	// a pio environment has no IDF pin to check
	const pio = machine();
	withFirmware(pio, { type: 'pio', pio: { image: 'example/platformio:6.1.16' } });
	firmwareDocker(pio, ['example/platformio:6.1.16']);
	assert.doesNotMatch(pio.run().stdout, /ESP-IDF/);
});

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

// A mixed repository: a server on the host (type none) and firmware projects, each with its own pinned toolchain image
test('doctor checks each firmware project of environment.firmware: its folder, its image and its own ESP-IDF pin', () => {
	const m = machine();
	withFirmware(m, {
		type: 'none',
		idf: { version: 'v5.4.1' },
		firmware: [
			{ dir: 'firmware/main', type: 'idf', idf: { version: 'v6.0.1' } },
			{ dir: 'firmware/cyd', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
		],
	});
	fs.mkdirSync(path.join(m.repo, 'firmware', 'main'), { recursive: true });
	firmwareDocker(m, ['espressif/idf:v6.0.1']);
	const out = m.run().stdout;
	assert.match(
		out,
		/ok {4}environment\.type is none: tests run on the host, the firmware projects of environment\.firmware in their toolchain containers/,
	);
	assert.match(out, /ok {4}docker reachable \(context orbstack\)/);
	assert.match(out, /ok {4}firmware project firmware\/main \(idf\) is a folder of the repository/);
	assert.match(out, /FAIL {2}firmware project firmware\/cyd of environment\.firmware is not a folder of/);
	assert.match(out, /ok {4}firmware project firmware\/main: toolchain image espressif\/idf:v6\.0\.1 present/);
	assert.match(
		out,
		/FAIL {2}firmware project firmware\/cyd: toolchain image example\/platformio:6\.1\.16 is not on this machine: docker pull example\/platformio:6\.1\.16/,
	);
	// the project's own pin, not the repository's v5.4.1
	assert.match(out, /ok {4}firmware\/main: ESP-IDF v6\.0\.1 \(the tag of espressif\/idf:v6\.0\.1\) matches environment\.idf\.version v6\.0\.1/);
	assert.doesNotMatch(out, /v5\.4\.1/);

	// the release of the project's running service, from env.json's firmware record
	const exec = path.join(m.root, 'bin', 'fw-exec');
	fs.writeFileSync(exec, '#!/bin/bash\n[ "$1 $2" = "idf.py --version" ] && echo "ESP-IDF v6.0" && exit 0\nexit 1\n', { mode: 0o755 });
	fs.mkdirSync(path.join(m.repo, '.dev-factory'));
	fs.writeFileSync(path.join(m.repo, '.dev-factory', 'env.json'), JSON.stringify({ firmware: { 'firmware/main': { toolchain: 'idf', exec } } }));
	assert.match(m.run().stdout, /FAIL {2}firmware\/main: ESP-IDF v6\.0 \(idf\.py --version in the running fw container\) is not the v6\.0\.1/);
});
