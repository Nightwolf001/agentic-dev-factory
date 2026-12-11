import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const SCRIPT = new URL('../scripts/e2e-env.sh', import.meta.url).pathname;

// A fake docker that records every call; `compose ls` lists one df-* project and `config --services` one service.
// `labels` is what `ps -a --filter label=... --format ...` prints: the owner and worktree labels of the project's first container.
// `env` adds variables to every run.
function fixture(config = {}, { labels = '', env: more = {} } = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-e2e-'));
	const bin = path.join(base, 'bin');
	const state = path.join(base, 'state');
	const worktree = path.join(base, 'wt');
	for (const d of [bin, state, path.join(worktree, '.devcontainer'), path.join(worktree, '.dev-factory'), path.join(state, 'live')])
		fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(worktree, '.devcontainer/docker-compose.yml'), 'services: {}\n');
	fs.writeFileSync(path.join(worktree, '.dev-factory/run.json'), '{}');
	fs.writeFileSync(path.join(worktree, 'dev-factory.config.json'), JSON.stringify(config));
	fs.writeFileSync(
		path.join(bin, 'docker'),
		`#!/bin/bash
echo "$@" >> "${base}/docker.log"
case "$*" in
  *"compose ls"*) echo '[{"Name":"df-app-1"}]' ;;
  *"config --services"*) echo api ;;
  *"ps -a --filter"*"--format"*) cat "${base}/labels" ;;
  *"ps -aq"*) echo c1 ;;
  *" build"*|*" up -d"*|*" exec "*) exit 0 ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(base, 'labels'), labels);
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DF_STATE_DIR: state, DF_OWNER_PID: String(process.pid), ...more };
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: worktree });
	const log = () => (fs.existsSync(path.join(base, 'docker.log')) ? fs.readFileSync(path.join(base, 'docker.log'), 'utf8') : '');
	return { base, state, worktree, run, log };
}

test('--ports accepts direct and the error names all three values', () => {
	const f = fixture();
	const r = f.run('up', '--key', 'APP-1', '--ports', 'bogus');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--ports must be canonical, direct or none/);
	const ok = f.run('up', '--key', 'APP-1', '--ports', 'direct'); // no environment configured: only recorded
	assert.equal(ok.status, 0, ok.stderr);
	assert.doesNotMatch(ok.stderr, /--ports must be/);
});

test('the compose override strips host ports for --ports none and --ports direct, and keeps them for canonical', () => {
	const recorded = { none: '', canonical: 'https://login.app.local', direct: 'https://app.df-app-1.orb.local' };
	for (const [ports, strips] of [
		['none', true],
		['direct', true],
		['canonical', false],
	]) {
		// DF_READY_TIMEOUT=0: the start goes on to wait for the stack, and must not wait for an address this test never serves
		const f = fixture(
			{
				environment: {
					type: 'compose',
					composeFile: '.devcontainer/docker-compose.yml',
					service: 'app',
					webBaseUrl: 'https://login.app.local',
				},
			},
			{ env: { DF_READY_TIMEOUT: '0', DF_CHECK_INTERVAL: '0' } },
		);
		f.run('up', '--key', 'APP-1', '--ports', ports); // the override is written before anything starts
		const override = fs.readFileSync(path.join(f.worktree, '.dev-factory/compose.override.yml'), 'utf8');
		assert.equal(override.includes('ports: !reset []'), strips, ports);
		assert.match(override, /dev-factory: "1"/);
		const env = JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8'));
		assert.equal(env.ports, ports);
		assert.equal(env.webBaseUrl, recorded[ports], ports);
	}
});

test('sweep removes an orphan stack but spares one whose worktree is still being worked on', () => {
	const old = fixture();
	fs.writeFileSync(path.join(old.state, 'live/df-app-1'), `99999999\n${old.worktree}\n`);
	const past = new Date(Date.now() - 6 * 3600_000);
	fs.utimesSync(path.join(old.worktree, '.dev-factory/run.json'), past, past);
	old.run('sweep');
	assert.match(old.log(), /ps -aq --filter label=com.docker.compose.project=df-app-1/);

	const fresh = fixture();
	fs.writeFileSync(path.join(fresh.state, 'live/df-app-1'), `99999999\n${fresh.worktree}\n`);
	fresh.run('sweep');
	assert.doesNotMatch(fresh.log(), /ps -aq/);

	const gone = fixture();
	fs.writeFileSync(path.join(gone.state, 'live/df-app-1'), `99999999\n${gone.worktree}-missing\n`);
	gone.run('sweep');
	assert.match(gone.log(), /ps -aq/);
});

// a pid that has exited: a child that ran and was waited for
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;
const removed = (f) => /rm -f/.test(f.log());

test('the override labels every service with its owner and worktree', () => {
	const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
	f.run('up', '--key', 'APP-1', '--ports', 'none'); // fails at compose build on the fake docker; the override is already written
	const override = fs.readFileSync(path.join(f.worktree, '.dev-factory/compose.override.yml'), 'utf8');
	assert.match(override, /dev-factory: "1"/);
	assert.ok(override.includes(`dev-factory.owner: "${process.pid}"`), override);
	assert.ok(override.includes(`dev-factory.worktree: "${fs.realpathSync(f.worktree)}"`), override);
	assert.match(override, /ports: !reset \[\]/);
});

// The script records the worktree as `cd "$path" && pwd` prints it: the path as given, with a symlinked
// ancestor left in place. realpathSync would resolve it (macOS's temp folder /var is a link to
// /private/var), so the expectation asks the same shell builtin. The path travels as an argument, never
// inside the program text, so a quote, backslash or dollar sign in it stays inert.
const loggedPath = (dir) => spawnSync('bash', ['-c', 'cd "$1" && pwd', '_', dir], { encoding: 'utf8' }).stdout.replace(/\n$/, '');

test('a worktree path with a quote or a backslash stays valid YAML in the override labels', () => {
	const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
	const odd = path.join(f.base, 'we"ird\\wt');
	fs.mkdirSync(path.join(odd, '.devcontainer'), { recursive: true });
	fs.writeFileSync(path.join(odd, '.devcontainer/docker-compose.yml'), 'services: {}\n');
	fs.writeFileSync(path.join(odd, 'dev-factory.config.json'), fs.readFileSync(path.join(f.worktree, 'dev-factory.config.json')));
	const r = spawnSync('bash', [SCRIPT, 'up', '--worktree', odd, '--key', 'APP-1'], {
		env: { ...process.env, PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`, DF_STATE_DIR: f.state, DF_OWNER_PID: String(process.pid) },
		encoding: 'utf8',
		cwd: f.worktree,
	});
	assert.notEqual(r.status, null);
	const override = fs.readFileSync(path.join(odd, '.dev-factory/compose.override.yml'), 'utf8');
	assert.ok(override.includes(String.raw`dev-factory.worktree: "${loggedPath(odd).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`), override);
});

test('a dollar sign in the worktree path is doubled in the override label, as compose interpolates every value', () => {
	for (const name of ['a$NAME', 'a${NAME}b', 'a$-b', 'trail$', 'mix$"q\\b$X']) {
		const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
		const odd = path.join(f.base, name);
		fs.mkdirSync(path.join(odd, '.devcontainer'), { recursive: true });
		fs.writeFileSync(path.join(odd, '.devcontainer/docker-compose.yml'), 'services: {}\n');
		fs.writeFileSync(path.join(odd, 'dev-factory.config.json'), fs.readFileSync(path.join(f.worktree, 'dev-factory.config.json')));
		spawnSync('bash', [SCRIPT, 'up', '--worktree', odd, '--key', 'APP-1'], {
			env: {
				...process.env,
				PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`,
				DF_STATE_DIR: f.state,
				DF_OWNER_PID: String(process.pid),
			},
			encoding: 'utf8',
			cwd: f.worktree,
		});
		const override = fs.readFileSync(path.join(odd, '.dev-factory/compose.override.yml'), 'utf8');
		const want = loggedPath(odd).replace(/\$/g, '$$$$').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		assert.ok(override.includes(`dev-factory.worktree: "${want}"`), `${name}: ${override}`);
		assert.equal((override.match(/\$/g) ?? []).length, (name.match(/\$/g) ?? []).length * 2, name);
	}
});

test('a sweep from another state folder keeps a stack whose labelled owner is alive', () => {
	const f = fixture({}, { labels: `${process.pid}|/nonexistent\n` }); // no live/ file here: this sweep does not know the owner
	const r = f.run('sweep');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(removed(f), false, f.log());
});

test('a sweep keeps a stack whose worktree has a fresh run.json even when its owner is dead', () => {
	const f = fixture();
	fs.writeFileSync(path.join(f.base, 'labels'), `${deadPid()}|${f.worktree}\n`);
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/run.json'), '{}');
	f.run('sweep');
	assert.equal(removed(f), false, f.log());
});

test('a sweep removes a stack whose owner is dead and whose worktree is gone', () => {
	const f = fixture({}, { labels: `${deadPid()}|/nonexistent\n` });
	f.run('sweep');
	assert.match(f.log(), /ps -aq --filter label=com.docker.compose.project=df-app-1/);
	assert.ok(removed(f), f.log());
});

test('a sweep removes a stack whose owner is dead and whose run.json is old', () => {
	const f = fixture();
	fs.writeFileSync(path.join(f.base, 'labels'), `${deadPid()}|${f.worktree}\n`);
	const past = new Date(Date.now() - 6 * 3600_000);
	fs.utimesSync(path.join(f.worktree, '.dev-factory/run.json'), past, past);
	f.run('sweep');
	assert.ok(removed(f), f.log());
});

test('a stack with no labels is swept by the live-file rule as before', () => {
	const bare = fixture(); // started before this release: no labels, no live/ file
	bare.run('sweep');
	assert.ok(removed(bare), bare.log());

	const kept = fixture(); // no labels, but a live/ file whose pid is alive
	fs.writeFileSync(path.join(kept.state, 'live/df-app-1'), `${process.pid}\n/nonexistent\n`);
	kept.run('sweep');
	assert.equal(removed(kept), false, kept.log());
});

test('a stack whose labels cannot be read is swept by the live-file rule', () => {
	const f = fixture();
	// docker answers the label query with a failure
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		fs.readFileSync(path.join(f.base, 'bin/docker'), 'utf8').replace('cat "' + f.base + '/labels"', 'exit 1'),
		{ mode: 0o755 },
	);
	f.run('sweep');
	assert.ok(removed(f), f.log());
});

test('up refuses a key that is not a task key, since it reaches node -e snippets', () => {
	const f = fixture();
	for (const key of ["X-1'; touch /tmp/pwned; '", 'no-digits-', '../x-1', 'A B-1']) {
		const r = f.run('up', '--key', key);
		assert.equal(r.status, 1, key);
		assert.match(r.stderr, /--key must look like/);
	}
});

test('every shell script parses (bash -n), the scheduler scripts included', async () => {
	const dir = new URL('../scripts/', import.meta.url).pathname;
	for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.sh'))) {
		const r = spawnSync('bash', ['-n', path.join(dir, f)], { encoding: 'utf8' });
		assert.equal(r.status, 0, `${f}: ${r.stderr}`);
	}
});

test('with no environment configured, up only records that and down forgets it', () => {
	const f = fixture();
	const up = f.run('up', '--key', 'APP-1', '--ports', 'canonical');
	assert.equal(up.status, 0, up.stderr);
	const envFile = path.join(f.worktree, '.dev-factory/env.json');
	assert.equal(JSON.parse(fs.readFileSync(envFile, 'utf8')).mode, 'none');
	assert.equal(f.run('verify').status, 0);
	assert.equal(f.log(), '', 'docker is never called');
	assert.equal(f.run('down').status, 0);
	assert.equal(fs.existsSync(envFile), false);
});

test('a compose environment runs its configured setup commands inside the configured service and polls the ping URL', () => {
	const f = fixture({
		environment: {
			type: 'compose',
			composeFile: '.devcontainer/docker-compose.yml',
			service: 'web',
			user: 'dev',
			setup: ['npm ci'],
			pingUrl: 'http://app.local/ping',
		},
	});
	f.run('up', '--key', 'APP-1');
	const log = f.log();
	assert.match(log, /exec -T -u dev web bash -c npm ci/);
	assert.doesNotMatch(log, /startup|pm2|devcontainer exec/);
});

test('a canonical-ports start refuses, before building anything, when a published host port is already in use', async () => {
	const net = await import('node:net');
	const server = net.createServer();
	await new Promise((r) => server.listen(0, r));
	const port = server.address().port;
	try {
		const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
		// the fake docker answers `config --format json` with a service that publishes the busy port and a free one
		const dockerFile = path.join(f.base, 'bin/docker');
		fs.writeFileSync(
			dockerFile,
			`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --format json"*) echo '{"services":{"app":{"ports":[{"published":"${port}","target":3000},{"published":"1","target":1}]}}}' ;;
  *"config --services"*) echo app ;;
  *) exit 0 ;;
esac
`,
			{ mode: 0o755 },
		);
		const r = f.run('up', '--key', 'APP-1', '--ports', 'canonical');
		assert.equal(r.status, 75, r.stderr);
		assert.match(r.stderr, new RegExp(`host port\\(s\\) already in use: ${port}`));
		assert.doesNotMatch(f.log(), / build/, 'nothing was built');
		assert.equal(fs.existsSync(path.join(f.state, 'ports.lock')), false, 'the ports lock was not taken');
		// isolated mode publishes nothing, so a busy host port is not its business
		const iso = f.run('up', '--key', 'APP-2', '--ports', 'none');
		assert.doesNotMatch(iso.stderr, /already in use/);
	} finally {
		server.close();
	}
});

test('the wait for a fresh stack is a config setting, with an env override', () => {
	const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app', readyTimeout: 1234 } });
	const src = fs.readFileSync(SCRIPT, 'utf8');
	assert.match(src, /READY_TIMEOUT="\$\{DF_READY_TIMEOUT:-\$\(cfg readyTimeout\)\}"/);
	const out = spawnSync('node', [new URL('../scripts/config.mjs', import.meta.url).pathname, 'get', 'environment.readyTimeout'], {
		cwd: f.worktree,
		encoding: 'utf8',
	});
	assert.equal(out.stdout.trim(), '1234');
});

test('with takeover on, a canonical-ports start frees the busy host port instead of refusing, and without it still refuses', async () => {
	const { spawn } = await import('node:child_process');
	const child = spawn(
		process.execPath,
		['-e', "require('net').createServer().listen(0,function(){console.log(this.address().port)});setInterval(()=>{},1000)"],
		{ stdio: ['ignore', 'pipe', 'ignore'] },
	);
	try {
		const port = await new Promise((res) => child.stdout.once('data', (d) => res(Number(String(d).trim()))));
		const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
		fs.writeFileSync(
			path.join(f.base, 'bin/docker'),
			`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --format json"*) echo '{"services":{"app":{"ports":[{"published":"${port}","target":3000}]}}}' ;;
  *"config --services"*) echo app ;;
  *"ps --filter"*) exit 0 ;;
  *) exit 0 ;;
esac
`,
			{ mode: 0o755 },
		);
		const refused = f.run('up', '--key', 'APP-1', '--ports', 'canonical');
		assert.equal(refused.status, 75, refused.stderr);
		assert.match(refused.stderr, /DF_TAKEOVER/, 'the refusal names the toggle');
		assert.equal(child.exitCode, null, 'nothing was stopped');
		const env = {
			...process.env,
			PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`,
			DF_STATE_DIR: f.state,
			DF_OWNER_PID: String(process.pid),
			DF_TAKEOVER: '1',
		};
		const r = spawnSync('bash', [SCRIPT, 'up', '--key', 'APP-1', '--ports', 'canonical'], { env, encoding: 'utf8', cwd: f.worktree });
		assert.match(r.stderr, /takeover is on: freeing host port/, r.stderr);
		assert.doesNotMatch(r.stderr, /already in use/);
		await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once('exit', res)));
		assert.ok(child.exitCode !== null || child.signalCode, 'the process holding the port was stopped');
	} finally {
		child.kill('SIGKILL');
	}
});

// A docker whose `exec` reads standard input to its end, as the real `exec -T` does, and logs each call with its arguments.
function stdinReadingDocker(f) {
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo api ;;
  *" exec "*) cat > /dev/null; exit 0 ;;
  *" build"*|*" up -d"*) exit 0 ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
}

test('every setup step runs: exec -T reads standard input, which must not be the list of steps', () => {
	const f = fixture({
		environment: {
			type: 'compose',
			composeFile: '.devcontainer/docker-compose.yml',
			service: 'app',
			setup: ['echo one', 'echo two', 'echo three'],
		},
	});
	stdinReadingDocker(f);
	f.run('up', '--key', 'APP-1');
	const log = f.log();
	for (const s of ['echo one', 'echo two', 'echo three']) assert.ok(log.includes(`bash -c ${s}`), `${s} ran:\n${log}`);
});

test('a setup entry may run as another user, or span several lines', () => {
	const f = fixture({
		environment: {
			type: 'compose',
			composeFile: '.devcontainer/docker-compose.yml',
			service: 'app',
			user: 'dev',
			setup: ['echo plain', { run: 'chown -R dev /srv', user: 'root' }, 'echo first\necho second', { run: 'echo as-default-user' }],
		},
	});
	stdinReadingDocker(f);
	f.run('up', '--key', 'APP-1');
	const log = f.log();
	assert.match(log, /exec -T -u dev app bash -c echo plain/);
	assert.match(log, /exec -T -u root app bash -c chown -R dev \/srv/);
	assert.match(log, /exec -T -u dev app bash -c echo first\necho second/, 'a multi-line step is one command');
	assert.match(log, /exec -T -u dev app bash -c echo as-default-user/);
});

test('a failing setup step stops the start and names the step', () => {
	const f = fixture({
		environment: {
			type: 'compose',
			composeFile: '.devcontainer/docker-compose.yml',
			service: 'app',
			setup: ['echo ok', 'false-step', 'echo never'],
		},
	});
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo api ;;
  *"bash -c false-step"*) exit 7 ;;
  *" exec "*|*" build"*|*" up -d"*) exit 0 ;;
  *) exit 0 ;;
esac
`,
		{ mode: 0o755 },
	);
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /false-step/);
	assert.doesNotMatch(f.log(), /echo never/);
});

// ---- readiness: the process check's contract, and what a failure leaves behind ----

// fixture() with a healthy stack whose process check (`check-proc`) exits with the codes listed, one per run (the last one repeats),
// printing `check run <n>`. `cases` adds lines to the fake docker's case statement ahead of the defaults.
function readyFixture({ setup = [], codes = ['0'], cases = '', env: more = {} } = {}) {
	const f = fixture({
		environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app', processCheck: 'check-proc', setup },
	});
	fs.writeFileSync(path.join(f.base, 'codes'), codes.join('\n') + '\n');
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo app ;;
  *"ps -a --format json"*) echo '{"Service":"app","State":"running"}' ;;
${cases}
  *"bash -c check-proc"*)
    n=$(( $(cat "${f.base}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${f.base}/count"; echo "check run $n"
    code="$(sed -n "\${n}p" "${f.base}/codes")"; [ -n "$code" ] || code="$(tail -n 1 "${f.base}/codes")"; exit "$code" ;;
  *) exit 0 ;;
esac
`,
		{ mode: 0o755 },
	);
	const env = { ...process.env, PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`, DF_STATE_DIR: f.state, DF_OWNER_PID: String(process.pid) };
	Object.assign(env, { DF_READY_TIMEOUT: '30', DF_CHECK_INTERVAL: '0' }, more);
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: f.worktree });
	const count = () => Number(fs.existsSync(path.join(f.base, 'count')) ? fs.readFileSync(path.join(f.base, 'count'), 'utf8') : 0);
	const failure = () => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-failure.json'), 'utf8'));
	const failed = () => fs.existsSync(path.join(f.worktree, '.dev-factory/env-failure.json'));
	return { ...f, run, count, failure, failed };
}

test('a process check that exits 1 twice then 0 lets up succeed', () => {
	const f = readyFixture({ codes: ['1', '1', '0'] });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 0, r.stderr);
	assert.ok(f.count() >= 3, `the check ran until it passed (${f.count()} runs)`);
	assert.match(r.stderr, /ready: df-app-1/);
	assert.equal(f.failed(), false, 'no failure record');
});

test('a check that exits 100 stops the wait at once', () => {
	const f = readyFixture({ codes: ['100'], env: { DF_READY_TIMEOUT: '900' } });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1, r.stderr);
	assert.equal(f.count(), 1, 'one run: 100 means it will never come up');
	assert.match(r.stderr, /will never come up/);
	assert.match(r.stderr, /check run 1/, 'the output of the check is shown');
	assert.match(f.log(), /down -v/, 'the stack is taken down');
	const rec = f.failure();
	assert.equal(rec.step, 'process check');
	assert.equal(rec.exitCode, 100);
	assert.match(rec.tail, /check run 1/);
});

test('a check that is still starting when the wait runs out fails with its last output', () => {
	const f = readyFixture({ codes: ['3'], env: { DF_READY_TIMEOUT: '0' } });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /process check did not pass within 0s \(last: exit 3\)/);
	assert.equal(f.failure().step, 'process check');
	assert.equal(f.failure().exitCode, 3);
});

test('a setup step killed with 137 reports the meaning, the last 30 lines and compose ps -a', () => {
	const f = readyFixture({
		setup: ['echo fine', 'big-step --all'],
		cases: `  *"bash -c big-step"*) for i in $(seq 1 40); do echo "line $i"; done; exit 137 ;;
  *"ps -a"*) echo "app-1   exited (137)" ;;`,
	});
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /step 2 failed \(killed \(likely out of memory\)\): big-step --all/);
	assert.match(r.stderr, /app-1 {3}exited \(137\)/, 'compose ps -a is shown');
	const rec = f.failure();
	assert.equal(rec.step, 'setup 2');
	assert.equal(rec.exitCode, 137);
	assert.match(rec.reason, /killed \(likely out of memory\)/);
	const tail = rec.tail.split('\n');
	assert.equal(tail.length, 30);
	assert.equal(tail[0], 'line 11');
	assert.equal(tail.at(-1), 'line 40');
});

test('env-failure.json holds the failing step and reason, and a start that succeeds removes an old one', () => {
	const f = readyFixture({ cases: `  *" build"*) echo "no space left"; exit 3 ;;` });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1, r.stderr);
	const rec = f.failure();
	assert.deepEqual(Object.keys(rec).sort(), ['exitCode', 'reason', 'step', 'tail']);
	assert.equal(rec.step, 'build');
	assert.equal(rec.exitCode, 3);
	assert.match(rec.reason, /compose build failed \(exit 3\)/);
	assert.match(rec.tail, /no space left/);
	assert.doesNotMatch(rec.reason, /tearing down/, 'the teardown line is not the reason');

	const ok = readyFixture();
	fs.writeFileSync(path.join(ok.worktree, '.dev-factory/env-failure.json'), '{"step":"build"}');
	assert.equal(ok.run('up', '--key', 'APP-1').status, 0);
	assert.equal(ok.failed(), false);
});

test('the process check timeout is a setting: a positive number of seconds, 120 by default', async () => {
	const { load, validate } = await import('../scripts/config.mjs');
	const c = load();
	assert.equal(c.environment.checkTimeout, 120);
	for (const bad of [0, -1, 1.5, '60'])
		assert.ok(
			validate({ ...c, environment: { ...c.environment, checkTimeout: bad } }).includes('environment.checkTimeout must be a positive integer'),
			String(bad),
		);
	assert.deepEqual(validate({ ...c, environment: { ...c.environment, checkTimeout: 30 } }), []);
	assert.match(fs.readFileSync(SCRIPT, 'utf8'), /CHECK_TIMEOUT="\$\(cfg checkTimeout\)"/);
});

test('exit codes are named: 137 killed, 143 terminated, 130 interrupted, else the number', () => {
	const src = fs.readFileSync(SCRIPT, 'utf8');
	const fn = /^exit_meaning\(\) \{[\s\S]*?^\}$/m.exec(src)?.[0];
	assert.ok(fn, 'exit_meaning');
	const say = (code) => spawnSync('bash', ['-c', `${fn}\nexit_meaning ${code}`], { encoding: 'utf8' }).stdout;
	assert.equal(say(137), 'killed (likely out of memory)');
	assert.equal(say(143), 'terminated');
	assert.equal(say(130), 'interrupted');
	assert.equal(say(2), 'exit 2');
});

test('a stack started with fewer ports than this run needs is replaced; an equal or stronger one is reused', () => {
	const record = (f, mode) =>
		fs.writeFileSync(
			path.join(f.worktree, '.dev-factory/env.json'),
			JSON.stringify({ project: 'df-app-1', key: 'APP-1', worktree: f.worktree, mode }),
		);
	const cfg = { environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } };
	const healthy = (f) =>
		fs.writeFileSync(
			path.join(f.base, 'bin/docker'),
			`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo api ;;
  *"ps -a --format json"*) echo '{"Service":"api","State":"running"}' ;;
  *) exit 0 ;;
esac
`,
			{ mode: 0o755 },
		);
	// isolated -> canonical: replaced
	let f = fixture(cfg);
	healthy(f);
	record(f, 'isolated');
	let r = f.run('up', '--key', 'APP-1', '--ports', 'canonical');
	assert.match(r.stderr, /replacing df-app-1/, r.stderr);
	assert.match(f.log(), /down -v/);
	assert.ok(f.log().indexOf('down -v') < f.log().indexOf(' up -d'), 'taken down before the new start');
	assert.equal(JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8')).mode, 'canonical');
	// isolated -> device: replaced
	f = fixture(cfg);
	healthy(f);
	record(f, 'isolated');
	assert.match(f.run('up', '--key', 'APP-1', '--device').stderr, /replacing df-app-1/);
	// canonical -> canonical, canonical -> isolated, device -> canonical: reused, nothing rebuilt
	for (const [have, ports] of [
		['canonical', 'canonical'],
		['canonical', 'none'],
		['isolated', 'none'],
	]) {
		f = fixture(cfg);
		healthy(f);
		record(f, have);
		r = f.run('up', '--key', 'APP-1', '--ports', ports);
		assert.match(r.stderr, new RegExp(`ready \\(reused, ${have}\\): df-app-1`), `${have} -> ${ports}: ${r.stderr}`);
		assert.doesNotMatch(f.log(), / up -d| build/);
	}
});

// ---- --ports direct: the stack at its own address, reached from this machine ----

const DIRECT_CFG = {
	environment: {
		type: 'compose',
		composeFile: '.devcontainer/docker-compose.yml',
		service: 'app',
		pingUrl: 'http://localhost:3000/api/health?token=SECRET',
		webBaseUrl: 'http://localhost:3000',
	},
};

// fixture() with a docker whose stack is healthy (so `up` gets through verify) and a fake curl for the probe from this machine:
// it logs its arguments to curl.log and prints the HTTP status held in the file curl-answer, as `-w '%{http_code}'` does; 000 is
// no connection, which real curl also reports with a non-zero exit. `answers` is true (200), false (000) or a status.
// `state` shares one state folder between fixtures; `env` adds variables to every run.
function directFixture(config = DIRECT_CFG, { answers = true, ipAnswers, ip = '192.168.97.2', state, env: more = {} } = {}) {
	const f = fixture(config);
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"compose ls"*) echo '[{"Name":"df-app-1"}]' ;;
  *"config --services"*) echo api ;;
  *"ps -a --format json"*) echo '{"Service":"api","State":"running"}' ;;
  *"ps -aq"*) echo c1 ;;
  *"ps -q"*) echo c1 ;;
  *"inspect"*) printf '%s' "${ip ? ip + ' ' : ''}" ;;
  *) exit 0 ;;
esac
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(f.base, 'bin/curl'),
		`#!/bin/bash
echo "$@" >> "${f.base}/curl.log"
code="$(cat "${f.base}/curl-answer" 2>/dev/null)"
case "$*" in *"${ip}"*) [ -f "${f.base}/curl-answer-ip" ] && code="$(cat "${f.base}/curl-answer-ip")" ;; esac
printf '%s' "\${code:-000}"
[ "\${code:-000}" = 000 ] && exit 7
exit 0
`,
		{ mode: 0o755 },
	);
	const answer = (a) => fs.writeFileSync(path.join(f.base, 'curl-answer'), a === true ? '200' : a === false ? '000' : String(a));
	answer(answers);
	if (ipAnswers !== undefined)
		fs.writeFileSync(path.join(f.base, 'curl-answer-ip'), ipAnswers === true ? '200' : ipAnswers === false ? '000' : String(ipAnswers));
	const stateDir = state ?? f.state;
	const env = {
		...process.env,
		PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`,
		DF_STATE_DIR: stateDir,
		DF_OWNER_PID: String(process.pid),
		DF_READY_TIMEOUT: '0',
	};
	delete env.DF_PING_URL;
	Object.assign(env, more);
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: f.worktree });
	const record = () => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8'));
	const curlLog = () => (fs.existsSync(path.join(f.base, 'curl.log')) ? fs.readFileSync(path.join(f.base, 'curl.log'), 'utf8') : '');
	const locked = () => fs.existsSync(path.join(stateDir, 'ports.lock'));
	return { ...f, state: stateDir, env, run, record, curlLog, answer, locked };
}
const withEnv = (more) => ({ environment: { ...DIRECT_CFG.environment, ...more } });

// ---- --ports direct --device: the stack at its own address for a simulator and an emulator ----

const ROOT = path.resolve(path.dirname(SCRIPT), '..');

// directFixture() running a copy of the plugin whose mobile lane is a stub that logs its arguments to lane.log and exits with
// `laneExit`: the real lane needs a simulator or an emulator, and mobile.test.mjs covers it.
function deviceFixture(opts = {}) {
	const f = directFixture(opts.directCfg ?? DIRECT_CFG, opts);
	const plugin = path.join(f.base, 'plugin');
	fs.cpSync(ROOT, plugin, { recursive: true, filter: (src) => !/\/(\.git|node_modules|test|docs)(\/|$)/.test(src) });
	// `laneStderr`: lines the stub lane prints on its standard error before it exits
	const stderr = (opts.laneStderr ?? []).map((l) => `echo ${JSON.stringify(l)} >&2\n`).join('');
	fs.writeFileSync(
		path.join(plugin, 'scripts/mobile-env.sh'),
		`#!/bin/bash\necho "$@" >> "${f.base}/lane.log"\n${stderr}exit ${opts.laneExit ?? 0}\n`,
		{
			mode: 0o755,
		},
	);
	const run = (...args) => spawnSync('bash', [path.join(plugin, 'scripts/e2e-env.sh'), ...args], { env: f.env, encoding: 'utf8', cwd: f.worktree });
	const lane = () => (fs.existsSync(path.join(f.base, 'lane.log')) ? fs.readFileSync(path.join(f.base, 'lane.log'), 'utf8') : '');
	return { ...f, run, lane };
}

test('--ports direct with --device is accepted in either order and records the name and the container IP', () => {
	for (const args of [
		['--ports', 'direct', '--device'],
		['--device', '--ports', 'direct'],
	]) {
		const f = deviceFixture();
		const r = f.run('up', '--key', 'APP-1', ...args);
		assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
		const rec = f.record();
		assert.equal(rec.mode, 'device', 'the stack serves a device');
		assert.equal(rec.ports, 'direct', 'and publishes no host port');
		assert.equal(rec.webBaseUrl, 'http://app.df-app-1.orb.local:3000', 'the name: what the Mac and an iOS simulator use');
		assert.equal(rec.directIp, '192.168.97.2');
		assert.equal(rec.directIpUrl, 'http://192.168.97.2:3000', 'the address an Android emulator uses: its DNS cannot see the name');
		assert.deepEqual(rec.hosts, ['app.df-app-1.orb.local', '192.168.97.2'], 'a probe may reach both');
		assert.match(fs.readFileSync(path.join(f.worktree, '.dev-factory/compose.override.yml'), 'utf8'), /ports: !reset \[\]/);
		assert.equal(f.locked(), false, 'no ports.lock');
		assert.doesNotMatch(f.log(), /config --format json/, 'no busy-ports check');
		assert.match(f.curlLog(), /http:\/\/app\.df-app-1\.orb\.local:3000(\s|$)/, 'the name was probed');
		assert.match(f.curlLog(), /http:\/\/192\.168\.97\.2:3000(\s|$)/, 'and the IP');
		assert.match(f.lane(), /^up --worktree /m, 'the mobile lane ran');
	}
});

test('--device without direct ports keeps the canonical ports, the lock and no IP', () => {
	for (const args of [['--device'], ['--device', '--ports', 'none'], ['--ports', 'none', '--device']]) {
		const f = deviceFixture();
		const r = f.run('up', '--key', 'APP-1', ...args);
		assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
		const rec = f.record();
		assert.equal(rec.mode, 'device');
		assert.equal(rec.ports, 'canonical', args.join(' '));
		assert.equal('directIp' in rec, false);
		assert.equal(f.locked(), true);
	}
});

test('a device stack whose container IP does not answer fails, tears itself down and never starts the lane', () => {
	const f = deviceFixture({ ipAnswers: false });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /container address http:\/\/192\.168\.97\.2:3000 did not answer within 0s/);
	assert.match(r.stderr, /Android emulator/);
	assert.match(f.log(), /down -v/);
	assert.equal(f.lane(), '');
	assert.equal(f.locked(), false);
});

test('a device stack whose container has no IP fails and says so', () => {
	const f = deviceFixture({ ip: '' });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /could not read the IP address of the service app/);
	assert.match(f.log(), /down -v/);
});

test('a native build that fails in the lane exits 78 through up, records it and stops Metro before the stack goes down', () => {
	const f = deviceFixture({ laneExit: 78 });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 78, r.stderr);
	assert.match(r.stderr, /native build failed/);
	assert.match(f.lane(), /^up --worktree .*\ndown --worktree /m, 'the lane was taken down after it started');
	assert.match(f.log(), /down -v/);
	const rec = JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-failure.json'), 'utf8'));
	assert.equal(rec.step, 'mobile lane');
	assert.equal(rec.exitCode, 78);
});

test('any other lane failure is exit 1, and the teardown stops Metro too', () => {
	const f = deviceFixture({ laneExit: 1 });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 1, r.stderr);
	assert.match(f.lane(), /^down --worktree /m);
});

test('a lane refused with 75 (its Metro port held by something it did not start) is not taken down: the sweep could stop that Metro', () => {
	const f = deviceFixture({ laneExit: 75 });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 75, r.stderr);
	assert.match(r.stderr, /Metro port busy/);
	assert.match(f.lane(), /^up --worktree /m);
	assert.doesNotMatch(f.lane(), /^down/m, 'mobile-env.sh down never ran');
	assert.match(f.log(), /down -v/, 'the stack itself still goes down');
});

test('a failed lane records its own last log line as the reason, and its output as the tail', () => {
	const f = deviceFixture({
		laneExit: 1,
		laneStderr: [
			'mobile-env: starting Metro on 8081 from /app',
			'some tool output',
			'mobile-env: Metro did not come up (see metro.log)',
			'trailing noise',
		],
	});
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.equal(r.status, 1, r.stderr);
	const rec = JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-failure.json'), 'utf8'));
	assert.equal(rec.step, 'mobile lane');
	assert.equal(rec.exitCode, 1);
	assert.match(rec.reason, /Metro did not come up \(see metro\.log\)/);
	assert.doesNotMatch(rec.reason, /\n/, 'one line');
	assert.match(rec.tail, /starting Metro on 8081/);
	assert.match(rec.tail, /trailing noise/);
	assert.match(r.stderr, /some tool output/, 'the lane output is still shown as it runs');
});

test('a DF_CHECK_INTERVAL that is not a whole number of seconds falls back to 5', () => {
	const f = readyFixture({ codes: ['1', '0'], env: { DF_CHECK_INTERVAL: 'soon' } });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stderr, /sleep/);
	assert.ok(f.count() >= 2, `the check ran again after the pause (${f.count()} runs)`);
});

test('a direct web start does not look up or record an IP', () => {
	const f = deviceFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	assert.equal('directIp' in f.record(), false);
	assert.doesNotMatch(f.log(), /inspect/);
	assert.equal(f.lane(), '');
});

test('a direct device stack is reused by a direct device run, replaced by a canonical one, and never takes the lock', () => {
	const record = (f, ports) =>
		fs.writeFileSync(
			path.join(f.worktree, '.dev-factory/env.json'),
			JSON.stringify({
				project: 'df-app-1',
				mode: 'device',
				ports,
				...(ports === 'direct' ? { webBaseUrl: 'http://app.df-app-1.orb.local:3000' } : {}),
			}),
		);
	let f = deviceFixture();
	record(f, 'direct');
	let r = f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device');
	assert.match(r.stderr, /ready \(reused, device\): df-app-1/, r.stderr);
	assert.doesNotMatch(f.log(), / up -d| build/);
	assert.equal(f.locked(), false, 'a reused direct device stack takes no lock');
	assert.match(f.lane(), /^up --worktree /m, 'the lane runs again on a reused stack');
	// a canonical device stack is not what a direct device run asked for, and the other way round
	for (const [have, args, want] of [
		['canonical', ['--ports', 'direct', '--device'], 'direct'],
		['direct', ['--device'], 'canonical'],
	]) {
		f = deviceFixture();
		record(f, have);
		r = f.run('up', '--key', 'APP-1', ...args);
		assert.match(r.stderr, /replacing df-app-1/, `${have} -> ${want}: ${r.stderr}`);
		assert.equal(f.record().ports, want);
	}
});

test('taking a direct device stack down leaves a canonical ports lock the same owner holds, and stops the lane', () => {
	const f = deviceFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device').status, 0);
	fs.mkdirSync(path.join(f.state, 'ports.lock'), { recursive: true });
	fs.writeFileSync(path.join(f.state, 'ports.lock/owner'), String(process.pid));
	assert.equal(f.run('down').status, 0);
	assert.equal(f.locked(), true, "the lock is another stack's");
	assert.match(f.lane(), /^down --worktree /m);
});

test('verify of a direct device stack probes the name and the container address, and names the one that fails', () => {
	let f = deviceFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device').status, 0);
	fs.writeFileSync(path.join(f.base, 'curl.log'), '');
	assert.equal(f.run('verify').status, 0);
	assert.match(f.curlLog(), /app\.df-app-1\.orb\.local/);
	assert.match(f.curlLog(), /192\.168\.97\.2/);
	fs.writeFileSync(path.join(f.base, 'curl-answer-ip'), '000');
	const r = f.run('verify');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /container address does not answer: http:\/\/192\.168\.97\.2:3000/);
	assert.doesNotMatch(r.stderr, /direct address does not answer/);
});

test('--ports direct needs environment.webBaseUrl', () => {
	const f = directFixture(withEnv({ webBaseUrl: '' }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /--ports direct needs environment\.webBaseUrl \(the address a browser would use, with its port\)/);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/compose.override.yml')), false);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), false);
	// with no environment, up only records that, as before
	const none = directFixture({ environment: { type: 'none' } });
	const n = none.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(n.status, 0, n.stderr);
	assert.equal(none.record().mode, 'none');
});

test('--ports direct refuses a webBaseUrl that is not an http(s) address, before anything is written', () => {
	for (const webBaseUrl of ['ftp://localhost:3000', 'localhost:3000/app']) {
		const f = directFixture(withEnv({ webBaseUrl }));
		const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
		assert.equal(r.status, 1, `${webBaseUrl}: ${r.stderr}`);
		assert.match(r.stderr, /environment\.webBaseUrl must be an http\(s\) address for --ports direct/, webBaseUrl);
		assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/compose.override.yml')), false, webBaseUrl);
		assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), false, webBaseUrl);
	}
});

test('--ports direct refuses a service name that does not make a host name, naming environment.service and environment.directHost', () => {
	const f = directFixture(withEnv({ service: 'web_app' }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /environment\.service \(web_app\)/);
	assert.match(r.stderr, /environment\.directHost \(\{service\}\.\{project\}\.orb\.local\)/);
	assert.match(r.stderr, /makes web_app\.df-app-1\.orb\.local, which is not a valid host name/);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/compose.override.yml')), false);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), false);
	// the web served by another service: its name goes in directHost, and the address is valid again
	const g = directFixture(withEnv({ service: 'web_app', directHost: 'web.{project}.orb.local' }));
	const ok = g.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(g.record().webBaseUrl, 'http://web.df-app-1.orb.local:3000');
});

test("a direct start records the stack's own address, strips the published ports, takes no lock and asks the host to probe it", () => {
	const f = directFixture();
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	const rec = f.record();
	assert.equal(rec.mode, 'direct');
	assert.equal(rec.ports, 'direct');
	assert.equal(rec.webBaseUrl, 'http://app.df-app-1.orb.local:3000');
	assert.equal('directProbe' in rec, false, 'the address is the only thing recorded');
	const override = fs.readFileSync(path.join(f.worktree, '.dev-factory/compose.override.yml'), 'utf8');
	assert.ok(override.includes('ports: !reset []'), override);
	assert.match(f.curlLog(), /-w %\{http_code\} http:\/\/app\.df-app-1\.orb\.local:3000(\s|$)/, 'the host probes the web address itself');
	assert.equal(f.locked(), false, 'no ports.lock');
	assert.doesNotMatch(f.log(), /config --format json/, 'no busy-ports check');
});

test('a direct start on an engine that does not name containers logs the ports warning before the ping; on OrbStack it does not', () => {
	const concurrent = { ...DIRECT_CFG, caps: { maxConcurrent: 3 } };
	const other = directFixture(concurrent, { env: { DOCKER_CONTEXT: 'desktop-linux' } });
	const r = other.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	const at = r.stderr.search(/e2e-env: .*environment\.directHost.*unverified/i);
	assert.ok(at !== -1, r.stderr);
	assert.ok(at < r.stderr.indexOf('probing the direct address'), 'logged before the stack is waited on');
	const orb = directFixture(concurrent, { env: { DOCKER_CONTEXT: 'orbstack' } });
	const o = orb.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(o.status, 0, o.stderr);
	assert.doesNotMatch(o.stderr, /unverified/i);
});

test('the host probe never uses the pingUrl: neither its query nor DF_PING_URL reaches the output, env.json or the probe', () => {
	const f = directFixture(DIRECT_CFG, { env: { DF_PING_URL: 'http://localhost:3000/health?token=ENVSECRET' } });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	const text = fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8');
	assert.doesNotMatch(text, /SECRET|health/, text);
	assert.doesNotMatch(r.stdout + r.stderr, /SECRET/);
	assert.doesNotMatch(f.curlLog(), /SECRET|health/, 'the probe from this machine is the web address, not the ping URL');
	assert.match(f.log(), /sh -c .* ping http:\/\/localhost:3000\/health\?token=ENVSECRET/, 'the ping inside the service still runs');
});

// An image without curl (node:22-alpine) never became ready: the ping uses curl, else wget, else node's fetch, whichever the image has,
// and the address is an argument of the shell, never part of its script.
test('the ping inside the service works with curl, wget or node, and passes the address as an argument', () => {
	const sh = fs.readFileSync(path.join(ROOT, 'scripts/e2e-env.sh'), 'utf8');
	const script = /^PING_SH='(.*)'$/m.exec(sh)?.[1];
	assert.ok(script, 'PING_SH');
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ping-'));
	const run = (tools) => {
		for (const t of ['curl', 'wget', 'node']) fs.rmSync(path.join(bin, t), { force: true });
		for (const t of tools) fs.writeFileSync(path.join(bin, t), `#!/bin/sh\necho "${t} $*"\n`, { mode: 0o755 });
		return spawnSync('/bin/sh', ['-c', script, 'ping', 'http://h:1/x?a=1;touch /tmp/no'], {
			encoding: 'utf8',
			env: { PATH: bin },
		}).stdout;
	};
	assert.match(run(['curl', 'wget', 'node']), /^curl -ksf --max-time 30 -o \/dev\/null http:\/\/h:1\/x\?a=1;touch \/tmp\/no$/m);
	assert.match(run(['wget', 'node']), /^wget -q -O \/dev\/null http:\/\/h:1\/x/m);
	assert.match(run(['node']), /^node -e .*fetch.* http:\/\/h:1\/x/m);
	assert.doesNotMatch(sh, /curl -ksf -o \/dev\/null "\$PING_URL"/, 'no ping calls curl directly any more');
});

test('a hung ping is cut by --max-time 30', () => {
	const script = /^PING_SH='(.*)'$/m.exec(fs.readFileSync(SCRIPT, 'utf8'))?.[1];
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ping-'));
	// a curl that hangs unless it was given a time limit, and then stops as curl does after it (exit 28)
	fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\ncase "$*" in *"--max-time 30"*) exit 28 ;; esac\nexec sleep 600\n', { mode: 0o755 });
	const r = spawnSync('/bin/sh', ['-c', script, 'ping', 'http://h:1/x'], {
		encoding: 'utf8',
		env: { PATH: `${bin}:/bin:/usr/bin` },
		timeout: 10000,
	});
	assert.equal(r.status, 28, 'the ping returned instead of hanging');
});

test('the host probe counts any answer below 500 as reachable', () => {
	for (const code of ['200', '302', '401', '404']) {
		const f = directFixture(DIRECT_CFG, { answers: code });
		const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
		assert.equal(r.status, 0, `${code}: ${r.stderr}`);
	}
});

test('a direct address that does not answer ends up with exit 1 and no lock, naming the engine problem', () => {
	const f = directFixture(DIRECT_CFG, { answers: '000' });
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 1, r.stderr);
	assert.match(
		r.stderr,
		/the engine did not make the stack reachable from this machine: http:\/\/app\.df-app-1\.orb\.local:3000 did not answer within 0s/,
	);
	assert.match(r.stderr, /environment\.directHost is \{service\}\.\{project\}\.orb\.local/);
	assert.doesNotMatch(r.stdout + r.stderr, /SECRET/);
	assert.equal(f.locked(), false, 'no ports.lock');
	assert.match(f.log(), /down -v/, 'the stack is taken down');
});

test('a direct address that answers 5xx is reachable but not ready: exit 1, and the message says which', () => {
	for (const code of ['500', '503']) {
		const f = directFixture(DIRECT_CFG, { answers: code });
		const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
		assert.equal(r.status, 1, `${code}: ${r.stderr}`);
		assert.match(r.stderr, new RegExp(`http://app\\.df-app-1\\.orb\\.local:3000 still answered HTTP ${code} after 0s`), code);
		assert.doesNotMatch(r.stderr, /did not make the stack reachable/, code);
		assert.match(f.log(), /down -v/, code);
	}
});

test('a direct start that fails leaves alone a canonical ports lock the same owner holds', () => {
	const f = directFixture(DIRECT_CFG, { answers: '000' });
	fs.mkdirSync(path.join(f.state, 'ports.lock'));
	fs.writeFileSync(path.join(f.state, 'ports.lock/owner'), `${process.pid}\n`);
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 1, r.stderr);
	assert.match(f.log(), /down -v/);
	assert.equal(f.locked(), true, 'the lock of the canonical stack survives');
	// a direct stack's own down leaves it too
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/env.json'), JSON.stringify({ project: 'df-app-1', mode: 'direct' }));
	assert.equal(f.run('down').status, 0);
	assert.equal(f.locked(), true, 'a direct down does not release it');
	// the canonical stack's own down releases it
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/env.json'), JSON.stringify({ project: 'df-app-1', mode: 'canonical' }));
	const down = f.run('down');
	assert.equal(down.status, 0, down.stderr);
	assert.equal(f.locked(), false, 'a canonical down releases its lock');
});

test('environment.directHost changes the address', () => {
	const f = directFixture(withEnv({ directHost: '{project}.stack.test' }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.record().webBaseUrl, 'http://df-app-1.stack.test:3000');
	assert.match(f.curlLog(), /http:\/\/df-app-1\.stack\.test:3000/);
});

// ---- environment.directEnv: variables for the service of a direct stack, with the stack's own address in them ----

// the override of a direct start whose service is `api`, the one the fake docker lists
const overrideOf = (f) => fs.readFileSync(path.join(f.worktree, '.dev-factory/compose.override.yml'), 'utf8');
const DIRECT_ENV = { REACT_APP_API_ENDPOINT: 'http://{host}:1337', CORS_ORIGIN: '{origin}' };

test("a direct start puts environment.directEnv in the service's override, with {host} and {origin} filled in", () => {
	const f = directFixture(withEnv({ service: 'api', directEnv: DIRECT_ENV }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	const o = overrideOf(f);
	assert.match(
		o,
		/ports: !reset \[\]\n {4}environment:\n {6}REACT_APP_API_ENDPOINT: "http:\/\/api\.df-app-1\.orb\.local:1337"\n {6}CORS_ORIGIN: "http:\/\/api\.df-app-1\.orb\.local:3000"\n/,
		o,
	);
	assert.equal(f.record().webBaseUrl, 'http://api.df-app-1.orb.local:3000');
});

test('the same variables reach a direct device stack', () => {
	const f = deviceFixture({ directCfg: withEnv({ service: 'api', directEnv: DIRECT_ENV }) });
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct', '--device').status, 0);
	assert.match(overrideOf(f), /REACT_APP_API_ENDPOINT: "http:\/\/api\.df-app-1\.orb\.local:1337"/);
});

test('directEnv is for a direct stack only: canonical and isolated starts write no environment block', () => {
	for (const ports of ['canonical', 'none']) {
		const f = directFixture(withEnv({ service: 'api', directEnv: DIRECT_ENV }));
		f.run('up', '--key', 'APP-1', '--ports', ports);
		assert.doesNotMatch(overrideOf(f), /environment:|REACT_APP_API_ENDPOINT/, ports);
	}
	const none = directFixture();
	none.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.doesNotMatch(overrideOf(none), /environment:/, 'nothing configured, nothing written');
});

test('a directEnv value is written as text: $, \\ and " cannot reach compose or the YAML as syntax', () => {
	const f = directFixture(withEnv({ service: 'api', directEnv: { A: 'a$b"c\\d${X}' } }));
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	assert.ok(overrideOf(f).includes('      A: "a$$b\\"c\\\\d$${X}"\n'), overrideOf(f));
});

test('an invalid directEnv stops up before anything is written', () => {
	const f = directFixture(withEnv({ service: 'api', directEnv: { 'bad name': 'x' } }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /environment\.directEnv/);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/compose.override.yml')), false);
});

test('a url with no port keeps none', () => {
	const f = directFixture(withEnv({ webBaseUrl: 'https://login.app.local' }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.record().webBaseUrl, 'https://app.df-app-1.orb.local');
	assert.match(f.curlLog(), /https:\/\/app\.df-app-1\.orb\.local(\s|$)/);
});

test('with no pingUrl the probe is still the direct web address', () => {
	const f = directFixture(withEnv({ pingUrl: '' }));
	const r = f.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.record().webBaseUrl, 'http://app.df-app-1.orb.local:3000');
	assert.match(f.curlLog(), /http:\/\/app\.df-app-1\.orb\.local:3000/);
});

test('direct stacks still count against the cap: with DF_MAX_STACKS=1 a second direct up for another key is refused', () => {
	const one = directFixture(DIRECT_CFG, { env: { DF_MAX_STACKS: '1' } });
	const two = directFixture(DIRECT_CFG, { state: one.state, env: { DF_MAX_STACKS: '1' } });
	const a = one.run('up', '--key', 'APP-1', '--ports', 'direct');
	assert.equal(a.status, 0, a.stderr);
	const b = two.run('up', '--key', 'APP-2', '--ports', 'direct');
	assert.equal(b.status, 75, b.stderr);
	assert.match(b.stderr, /already live \(cap 1\)/);
	assert.doesNotMatch(two.log(), / up -d| build/, 'nothing was started');
});

test('the stack cap follows caps.maxConcurrent: three live stacks are allowed when it is 3', () => {
	const cfg = { ...DIRECT_CFG, caps: { maxConcurrent: 3 } };
	const first = directFixture(cfg);
	const rest = [2, 3, 4].map(() => directFixture(cfg, { state: first.state }));
	for (const [i, f] of [first, ...rest.slice(0, 2)].entries()) {
		const r = f.run('up', '--key', `APP-${i + 1}`, '--ports', 'direct');
		assert.equal(r.status, 0, `APP-${i + 1}: ${r.stderr}`);
	}
	const fourth = rest[2].run('up', '--key', 'APP-4', '--ports', 'direct');
	assert.equal(fourth.status, 75, fourth.stderr);
	assert.match(fourth.stderr, /3 environments already live \(cap 3\)/);
});

test('the stack cap stays 2 when caps.maxConcurrent is 1, and DF_MAX_STACKS still overrides it', () => {
	const cfg = { ...DIRECT_CFG, caps: { maxConcurrent: 1 } };
	const one = directFixture(cfg);
	const two = directFixture(cfg, { state: one.state });
	const three = directFixture(cfg, { state: one.state });
	assert.equal(one.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	assert.equal(two.run('up', '--key', 'APP-2', '--ports', 'direct').status, 0, 'a cap of 1 would refuse the second');
	const r = three.run('up', '--key', 'APP-3', '--ports', 'direct');
	assert.equal(r.status, 75, r.stderr);
	assert.match(r.stderr, /already live \(cap 2\)/);

	const many = { ...DIRECT_CFG, caps: { maxConcurrent: 4 } };
	const a = directFixture(many, { env: { DF_MAX_STACKS: '1' } });
	const b = directFixture(many, { state: a.state, env: { DF_MAX_STACKS: '1' } });
	assert.equal(a.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	const refused = b.run('up', '--key', 'APP-2', '--ports', 'direct');
	assert.equal(refused.status, 75, refused.stderr);
	assert.match(refused.stderr, /already live \(cap 1\)/);
});

test('two direct environments for different keys coexist with no lock', () => {
	const one = directFixture();
	const two = directFixture(DIRECT_CFG, { state: one.state });
	const a = one.run('up', '--key', 'APP-1', '--ports', 'direct');
	const b = two.run('up', '--key', 'APP-2', '--ports', 'direct');
	assert.equal(a.status, 0, a.stderr);
	assert.equal(b.status, 0, b.stderr);
	assert.doesNotMatch(a.stderr + b.stderr, /lock/);
	assert.equal(one.locked(), false, 'neither created ports.lock');
	assert.deepEqual(fs.readdirSync(path.join(one.state, 'live')).sort(), ['df-app-1', 'df-app-2']);
	assert.equal(two.record().webBaseUrl, 'http://app.df-app-2.orb.local:3000');
});

test('verify of a direct stack fails when the address stops answering', () => {
	const f = directFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	const ok = f.run('verify');
	assert.equal(ok.status, 0, ok.stderr);
	f.answer('404');
	assert.equal(f.run('verify').status, 0, 'a 404 is reachable');
	f.answer(false);
	const bad = f.run('verify');
	assert.equal(bad.status, 1, bad.stderr);
	assert.match(bad.stderr, /direct address does not answer: http:\/\/app\.df-app-1\.orb\.local:3000/);
	assert.doesNotMatch(bad.stderr, /SECRET/);
	f.answer('503');
	const sick = f.run('verify');
	assert.equal(sick.status, 1, sick.stderr);
	assert.match(sick.stderr, /direct address answered HTTP 503: http:\/\/app\.df-app-1\.orb\.local:3000/);
});

test('verify names the ping address by origin and path only: its query, which can carry a token, is never printed', () => {
	const f = directFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	// the same fake docker, but the ping inside the service fails
	const dockerFile = path.join(f.base, 'bin/docker');
	const failing = fs.readFileSync(dockerFile, 'utf8').replace('  *"compose ls"*)', '  *"curl -ksf"*) exit 22 ;;\n  *"compose ls"*)');
	assert.notEqual(failing, fs.readFileSync(dockerFile, 'utf8'), 'the fake docker was changed');
	fs.writeFileSync(dockerFile, failing, { mode: 0o755 });
	const bad = f.run('verify');
	assert.equal(bad.status, 1, bad.stderr);
	assert.match(bad.stderr, /ping failed: http:\/\/localhost:3000\/api\/health(\s|$)/, bad.stderr);
	assert.doesNotMatch(bad.stdout + bad.stderr, /SECRET|token/);
});

test('verify of a direct stack works out the address from the settings and never probes one read back from env.json', () => {
	const f = directFixture();
	assert.equal(f.run('up', '--key', 'APP-1', '--ports', 'direct').status, 0);
	const file = path.join(f.worktree, '.dev-factory/env.json');
	const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
	fs.writeFileSync(file, JSON.stringify({ ...rec, webBaseUrl: 'http://elsewhere.test:9/', directProbe: 'http://elsewhere.test:9/x' }));
	fs.writeFileSync(path.join(f.base, 'curl.log'), '');
	const v = f.run('verify');
	assert.equal(v.status, 0, v.stderr);
	assert.doesNotMatch(f.curlLog(), /elsewhere/);
	assert.match(f.curlLog(), /http:\/\/app\.df-app-1\.orb\.local:3000/);
	// a recorded project that this script cannot have made is not turned into an address
	fs.writeFileSync(file, JSON.stringify({ ...rec, project: 'df-app;x' }));
	fs.writeFileSync(path.join(f.base, 'curl.log'), '');
	const bad = f.run('verify');
	assert.equal(bad.status, 1, bad.stderr);
	assert.equal(f.curlLog(), '', 'nothing was probed');
});

test('reuse order: isolated < direct < canonical < device', () => {
	const record = (f, mode) =>
		fs.writeFileSync(
			path.join(f.worktree, '.dev-factory/env.json'),
			JSON.stringify({
				project: 'df-app-1',
				key: 'APP-1',
				worktree: f.worktree,
				mode,
				...(mode === 'direct' ? { webBaseUrl: 'http://app.df-app-1.orb.local:3000' } : {}),
			}),
		);
	// replaced: isolated -> direct, direct -> canonical, direct -> device
	for (const [have, args, mode] of [
		['isolated', ['--ports', 'direct'], 'direct'],
		['direct', ['--ports', 'canonical'], 'canonical'],
		['direct', ['--device'], null],
	]) {
		const f = directFixture();
		record(f, have);
		const r = f.run('up', '--key', 'APP-1', ...args);
		assert.match(r.stderr, /replacing df-app-1/, `${have} -> ${args.join(' ')}: ${r.stderr}`);
		assert.ok(f.log().indexOf('down -v') >= 0 && f.log().indexOf('down -v') < f.log().indexOf(' up -d'), 'taken down before the new start');
		if (mode) assert.equal(f.record().mode, mode);
	}
	// reused: direct -> direct, direct -> isolated; and no lock is written for a reused direct stack
	for (const ports of ['direct', 'none']) {
		const f = directFixture();
		record(f, 'direct');
		const r = f.run('up', '--key', 'APP-1', '--ports', ports);
		assert.match(r.stderr, /ready \(reused, direct\): df-app-1/, `direct -> ${ports}: ${r.stderr}`);
		assert.doesNotMatch(f.log(), / up -d| build/);
		assert.equal(f.locked(), false, `direct -> ${ports}: no ports.lock`);
	}
});

// ---- values are data, not code ----

test('down removes only a project this script started: env.json is written by the run and is not trusted to name one', () => {
	const f = fixture({ environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app' } });
	for (const project of ['myapp-prod', 'df-', 'df-A b', 'DF-app-1', 'df-app;rm', '$(touch x)']) {
		fs.writeFileSync(path.join(f.worktree, '.dev-factory/env.json'), JSON.stringify({ project, mode: 'isolated' }));
		const r = f.run('down');
		assert.equal(r.status, 1, `${project}: ${r.stderr}`);
		assert.match(r.stderr, /refusing to take down/);
	}
	assert.doesNotMatch(f.log(), /down -v/, 'docker was never asked to remove anything');
	assert.ok(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), 'and the record is left for a person to look at');
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/env.json'), JSON.stringify({ project: 'df-app-1', mode: 'isolated' }));
	assert.equal(f.run('down').status, 0, 'its own project goes');
	assert.match(f.log(), /-p df-app-1 down -v/);
});

test('a setting or a path with a quote in it is recorded as text and never runs', () => {
	const evil = "http://x/'+require('fs').writeFileSync('PWNED-SETTING','x')+'";
	const f = fixture({ environment: { type: 'none', webBaseUrl: evil } });
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8')).webBaseUrl, evil);
	assert.equal(fs.existsSync(path.join(f.worktree, 'PWNED-SETTING')), false);
	assert.equal(fs.existsSync(path.join(process.cwd(), 'PWNED-SETTING')), false);
	// a worktree whose folder name holds a quote
	const g = fixture({ environment: { type: 'none' } });
	const odd = path.join(g.base, "it's a wt");
	fs.mkdirSync(path.join(odd, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(odd, 'dev-factory.config.json'), JSON.stringify({ environment: { type: 'none' } }));
	const r2 = spawnSync('bash', [SCRIPT, 'up', '--key', 'APP-1', '--worktree', odd], {
		env: { ...process.env, DF_STATE_DIR: g.state },
		encoding: 'utf8',
		cwd: odd,
	});
	assert.equal(r2.status, 0, r2.stderr);
	assert.equal(
		JSON.parse(fs.readFileSync(path.join(odd, '.dev-factory/env.json'), 'utf8')).worktree.replace(/^\/private/, ''),
		fs.realpathSync(odd).replace(/^\/private/, ''),
	);
	const v = spawnSync('bash', [SCRIPT, 'verify', '--worktree', odd], {
		env: { ...process.env, DF_STATE_DIR: g.state },
		encoding: 'utf8',
		cwd: odd,
	});
	assert.equal(v.status, 0, v.stderr);
});

// ---- remote QA ----

function remoteFixture({ answer = '200', accounts = ['reviewer', 'admin'], extra = {} } = {}) {
	const f = fixture({
		environments: {
			dev: { source: 'local', sentry: null, axiomDatasets: [] },
			staging: { remote: { url: 'https://staging.example.test/app', accounts, defaultAccount: 'reviewer' } },
		},
		...extra,
	});
	fs.writeFileSync(path.join(f.base, 'bin/curl'), `#!/bin/bash\necho "curl $@" >> "${f.base}/curl.log"\nprintf '${answer}'\n`, { mode: 0o755 });
	// a person at the keyboard: inside a run the account values are read from the real home's state file only, which a test never reads
	fs.rmSync(path.join(f.worktree, '.dev-factory/run.json'));
	const env = (more = {}) => ({
		...process.env,
		PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`,
		DF_ACTIVE: '',
		DF_STATE_DIR: f.state,
		DF_OWNER_PID: String(process.pid),
		DF_REMOTE_STAGING_REVIEWER_USER: 'qa-reviewer@example.test',
		DF_REMOTE_STAGING_REVIEWER_PASSWORD: 'correct-horse-battery',
		...more,
	});
	const run = (args, more) => spawnSync('bash', [SCRIPT, ...args], { env: env(more), encoding: 'utf8', cwd: f.worktree });
	const record = () => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8'));
	return { ...f, run, record };
}

test('up --remote checks that the deployed address answers and records the environment with the names of the account variables, never their values', () => {
	const f = remoteFixture();
	const r = f.run(['up', '--key', 'APP-1', '--remote', 'staging']);
	assert.equal(r.status, 0, r.stderr);
	const rec = f.record();
	assert.equal(rec.mode, 'remote');
	assert.equal(rec.project, '');
	assert.equal(rec.webBaseUrl, 'https://staging.example.test/app');
	assert.deepEqual(rec.hosts, ['staging.example.test']);
	assert.deepEqual(rec.remote, {
		env: 'staging',
		url: 'https://staging.example.test/app',
		account: 'reviewer',
		userVar: 'DF_REMOTE_STAGING_REVIEWER_USER',
		passwordVar: 'DF_REMOTE_STAGING_REVIEWER_PASSWORD',
	});
	assert.deepEqual(rec.secretEnv, ['DF_REMOTE_STAGING_REVIEWER_PASSWORD'], 'so kept evidence is redacted of the password');
	const text = fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8');
	assert.doesNotMatch(text, /correct-horse-battery|qa-reviewer@example/, 'no value is written');
	assert.doesNotMatch(r.stdout + r.stderr, /correct-horse-battery|qa-reviewer@example/, 'and none is printed');
	assert.match(fs.readFileSync(path.join(f.base, 'curl.log'), 'utf8'), /https:\/\/staging\.example\.test\/app/);
	assert.equal(f.log(), '', 'a remote environment starts no stack');
});

test('another account is chosen with --account, and an account the settings do not list is refused', () => {
	const f = remoteFixture();
	const admin = f.run(['up', '--key', 'APP-1', '--remote', 'staging', '--account', 'admin'], {
		DF_REMOTE_STAGING_ADMIN_USER: 'root-qa',
		DF_REMOTE_STAGING_ADMIN_PASSWORD: 'another-secret-pw',
	});
	assert.equal(admin.status, 0, admin.stderr);
	assert.equal(f.record().remote.passwordVar, 'DF_REMOTE_STAGING_ADMIN_PASSWORD');
	const unknown = f.run(['up', '--key', 'APP-1', '--remote', 'staging', '--account', 'intern']);
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /intern is not one of environments\.staging\.remote\.accounts/);
});

test('up --remote refuses what it cannot rely on, naming variables and never values', () => {
	const f = remoteFixture();
	const missing = f.run(['up', '--key', 'APP-1', '--remote', 'staging', '--account', 'admin']);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /DF_REMOTE_STAGING_ADMIN_USER and DF_REMOTE_STAGING_ADMIN_PASSWORD/);
	const unset = f.run(['up', '--key', 'APP-1', '--remote', 'staging'], { DF_REMOTE_STAGING_REVIEWER_PASSWORD: '' });
	assert.equal(unset.status, 1);
	assert.match(unset.stderr, /DF_REMOTE_STAGING_REVIEWER_PASSWORD/);
	assert.doesNotMatch(unset.stderr, /qa-reviewer@example/);
	const nope = f.run(['up', '--key', 'APP-1', '--remote', 'nowhere']);
	assert.equal(nope.status, 1);
	assert.match(nope.stderr, /no remote environment called nowhere/);
	for (const bad of ['a b', 'x;rm', '$(x)', '../x']) assert.equal(f.run(['up', '--key', 'APP-1', '--remote', bad]).status, 1, bad);
	assert.equal(f.run(['up', '--key', 'APP-1', '--account', 'reviewer']).status, 1, 'an account needs a remote environment');
	const down = remoteFixture({ answer: '503' });
	const r = down.run(['up', '--key', 'APP-1', '--remote', 'staging']);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /does not answer/);
	assert.equal(fs.existsSync(path.join(down.worktree, '.dev-factory/env.json')), false, 'nothing is recorded for an environment that is down');
	for (const code of ['000', '502'])
		assert.equal(remoteFixture({ answer: code }).run(['up', '--key', 'APP-1', '--remote', 'staging']).status, 1, code);
	for (const code of ['200', '301', '401', '403'])
		assert.equal(remoteFixture({ answer: code }).run(['up', '--key', 'APP-1', '--remote', 'staging']).status, 0, code);
});

test('verify pings the recorded address again, and down only forgets the record', () => {
	const f = remoteFixture();
	f.run(['up', '--key', 'APP-1', '--remote', 'staging']);
	const v = f.run(['verify']);
	assert.equal(v.status, 0, v.stderr);
	assert.match(v.stderr, /verify ok: remote staging/);
	assert.ok(f.record().verifiedAt);
	fs.writeFileSync(path.join(f.base, 'bin/curl'), `#!/bin/bash\nprintf '503'\n`, { mode: 0o755 });
	const bad = f.run(['verify']);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /verify FAILED for the remote environment staging/);
	const down = f.run(['down']);
	assert.equal(down.status, 0, down.stderr);
	assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), false);
	assert.equal(f.log(), '', 'docker was never touched');
});

test('the remote settings are validated', async () => {
	const { load, merge, validate } = await import('../scripts/config.mjs');
	const with_ = (remote, name = 'staging') => merge(load(), { environments: { [name]: { remote } } });
	assert.deepEqual(validate(with_({ url: 'https://staging.example.test', accounts: ['reviewer'], defaultAccount: 'reviewer' })), []);
	for (const [remote, re] of [
		[{ url: 'ftp://x' }, /remote\.url/],
		[{ url: 'https://user:pw@x.test' }, /remote\.url/],
		[{ url: 'https://x.test', accounts: ['a b'] }, /accounts/],
		[{ url: 'https://x.test', accounts: ['a'], defaultAccount: 'b' }, /defaultAccount/],
		['https://x.test', /must be an object/],
	])
		assert.match(validate(with_(remote)).join('\n'), re, JSON.stringify(remote));
	assert.match(validate(with_({ url: 'https://x.test' }, 'bad name')).join('\n'), /environment name/);
});

test('a remote address with a user or password in it is refused, and what is logged is the origin and path, not the query', () => {
	for (const bad of [
		'https://qa:SECRETPW@staging.example.test/app',
		'https://:SECRETPW@staging.example.test',
		'ftp://staging.example.test',
		'staging.example.test/app',
	]) {
		const f = remoteFixture();
		fs.writeFileSync(
			path.join(f.worktree, 'dev-factory.config.json'),
			JSON.stringify({ environments: { staging: { remote: { url: bad, accounts: ['reviewer'] } } } }),
		);
		const r = f.run(['up', '--key', 'APP-1', '--remote', 'staging']);
		assert.equal(r.status, 1, bad);
		assert.match(r.stderr, /http\(s\) address with no user or password/);
		assert.doesNotMatch(r.stdout + r.stderr, /SECRETPW/, 'and the secret is not echoed back');
		assert.equal(fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')), false);
	}
	const ok = remoteFixture();
	fs.writeFileSync(
		path.join(ok.worktree, 'dev-factory.config.json'),
		JSON.stringify({
			environments: { staging: { remote: { url: 'https://staging.example.test/app?token=QUERYSECRET', accounts: ['reviewer'] } } },
		}),
	);
	const r = ok.run(['up', '--key', 'APP-1', '--remote', 'staging']);
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stderr, /QUERYSECRET/, 'the log names the address without its query');
});

test('up seals the build files a setup step rewrote, and leaves alone a file the ticket had already edited', () => {
	const f = fixture({
		environment: {
			type: 'compose',
			composeFile: '.devcontainer/docker-compose.yml',
			service: 'app',
			setup: ['npm ci'],
			buildFiles: ['package-lock.json', 'yarn.lock'],
		},
	});
	const git = (...a) => spawnSync('git', ['-C', f.worktree, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
	fs.writeFileSync(path.join(f.worktree, 'package-lock.json'), 'one\n');
	fs.writeFileSync(path.join(f.worktree, 'yarn.lock'), 'one\n');
	fs.writeFileSync(path.join(f.worktree, '.gitignore'), '.dev-factory/\n');
	git('init', '-q');
	git('add', '-A');
	git('commit', '-qm', 'init');
	// the ticket's own edit, made before the environment came up (an adopted worktree)
	fs.writeFileSync(path.join(f.worktree, 'yarn.lock'), 'the ticket changed this\n');
	// the setup step rewrites the lockfile
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"compose ls"*) echo '[{"Name":"df-app-1"}]' ;;
  *"config --services"*) echo app ;;
  *"ps -aq"*) echo c1 ;;
  *" exec "*) echo "refreshed" >> "${f.worktree}/package-lock.json"; exit 0 ;;
  *" build"*|*" up -d"*) exit 0 ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	f.run('up', '--key', 'APP-1');
	const sealed = JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-sealed.json'), 'utf8'));
	assert.deepEqual(Object.keys(sealed), ['package-lock.json'], 'the environment’s rewrite is sealed, the ticket’s edit is not');
});

// A firmware stack (environment.type idf or pio) on a fake docker that keeps a little state: whether the image is on this machine
// (`image inspect`, made true by `pull`), and whether fw runs (`up -d`, undone by `down`). The toolchain answers with `version`.
function firmware(
	environment,
	{
		hasImage = true,
		version = 'ESP-IDF v5.4.1',
		pullFails = false,
		qemuInImage = false,
		installFails = false,
		wokwiCli = 'Wokwi CLI v0.29.1 (1a2b3c)',
	} = {},
) {
	const f = fixture({ environment });
	const flag = (name) => path.join(f.base, name);
	if (hasImage) fs.writeFileSync(flag('image'), '');
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  "image inspect "*) [ -f "${flag('image')}" ] ;;
  "pull "*) ${pullFails ? 'echo "manifest unknown" >&2; exit 1' : `touch "${flag('image')}"`} ;;
  *"config -q"*) exit 0 ;;
  *" up -d"*) touch "${flag('running')}" ;;
  *" down "*) rm -f "${flag('running')}" ;;
  *"ps -a --format json"*) [ -f "${flag('running')}" ] && echo '{"Service":"fw","State":"running"}'; exit 0 ;;
  *"exec -T fw /opt/esp/entrypoint.sh idf.py --version"*) echo "Setting IDF_PATH... Done!"; echo ${JSON.stringify(version)} ;;
  *"exec -T fw pio --version"*) echo "PlatformIO Core, version 6.1.16" ;;
  *"exec -T fw /opt/esp/entrypoint.sh bash -c "*"idf_tools.py"*) ${installFails ? 'echo "download failed" >&2; exit 1' : `touch "${flag('qemu')}"`} ;;
  *"exec -T fw /opt/esp/entrypoint.sh qemu-system-"*" --version"*) [ -f "${flag('qemu')}" ] || exit 127; echo "QEMU emulator version 9.0.0 (esp_develop_9.0.0_20240606)" ;;
  *"exec -T -u 0 fw sh -c "*"wokwi-cli-linuxstatic"*) ${installFails ? 'echo "could not download" >&2; exit 1' : `touch "${flag('wokwi')}"`} ;;
  *"exec -T fw wokwi-cli --version"*) [ -f "${flag('wokwi')}" ] || exit 127; echo ${JSON.stringify(wokwiCli)} ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	if (qemuInImage) fs.writeFileSync(flag('qemu'), '');
	return f;
}
const envJson = (f) => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8'));
const fwFile = (f) => path.join(f.worktree, '.dev-factory/compose.fw.yml');

test('idf: up writes a one-service compose file on the pinned espressif/idf image, starts it, and verify checks the version', () => {
	const f = firmware({ type: 'idf', idf: { version: 'v5.4.1' } });
	const r = f.run('up', '--key', 'FW-1', '--ports', 'canonical');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /publishes no ports: --ports canonical is ignored/);
	const yml = fs.readFileSync(fwFile(f), 'utf8');
	assert.match(yml, /^ {2}fw:$/m);
	assert.match(yml, /image: "espressif\/idf:v5\.4\.1"/);
	assert.match(yml, /pull_policy: never/);
	assert.match(yml, /working_dir: \/project/);
	assert.match(yml, /target: \/project/);
	assert.ok(yml.includes(`source: "${loggedPath(f.worktree)}"`), yml);
	assert.match(yml, /dev-factory: "1"/);
	assert.ok(yml.includes(`dev-factory.owner: "${process.pid}"`), yml);
	assert.doesNotMatch(yml, /ports:/);
	const log = f.log();
	assert.doesNotMatch(log, / build/, 'nothing is built');
	assert.doesNotMatch(log, /^pull /m, 'an image already here is not pulled again');
	assert.match(log, /compose -f \S+compose\.fw\.yml -p df-fw-1 up -d/);
	assert.match(log, /exec -T fw \/opt\/esp\/entrypoint\.sh idf\.py --version/);
	const env = envJson(f);
	assert.equal(env.project, 'df-fw-1');
	assert.equal(env.ports, 'none');
	assert.equal(env.image, 'espressif/idf:v5.4.1');
	assert.match(env.exec, /^docker compose -f \S+compose\.fw\.yml -p df-fw-1 exec -T fw \/opt\/esp\/entrypoint\.sh$/);
	assert.ok(fs.existsSync(path.join(f.state, 'live/df-fw-1')), 'counted against the cap like any stack');
	assert.ok(!fs.existsSync(path.join(f.state, '..', 'ports.lock')) && !fs.existsSync(path.join(f.state, 'ports.lock')), 'no ports lock');

	const v = f.run('verify');
	assert.equal(v.status, 0, v.stderr);
	assert.match(v.stderr, /verify ok: df-fw-1/);

	const d = f.run('down');
	assert.equal(d.status, 0, d.stderr);
	assert.match(f.log(), /compose -f \S+compose\.fw\.yml -p df-fw-1 down -v --remove-orphans/);
	assert.ok(!fs.existsSync(path.join(f.worktree, '.dev-factory/env.json')));
	assert.ok(!fs.existsSync(fwFile(f)));
	assert.ok(!fs.existsSync(path.join(f.state, 'live/df-fw-1')));
});

test('idf: a missing image is pulled once; a failed pull names the image and tears down', () => {
	const f = firmware({ type: 'idf', idf: { version: '5.4.1' } }, { hasImage: false });
	const r = f.run('up', '--key', 'FW-2');
	assert.equal(r.status, 0, r.stderr);
	assert.match(f.log(), /^pull espressif\/idf:v5\.4\.1$/m, 'a version without the v still names the v-tagged image');

	const bad = firmware({ type: 'idf', idf: { version: 'v5.4.1' } }, { hasImage: false, pullFails: true });
	const b = bad.run('up', '--key', 'FW-3');
	assert.equal(b.status, 1);
	assert.match(b.stderr, /could not pull espressif\/idf:v5\.4\.1/);
	const failure = JSON.parse(fs.readFileSync(path.join(bad.worktree, '.dev-factory/env-failure.json'), 'utf8'));
	assert.equal(failure.step, 'pull');
	assert.doesNotMatch(bad.log(), / up -d/);
});

test('idf: verify fails, naming both versions, when the toolchain is not the pinned release', () => {
	const f = firmware({ type: 'idf', idf: { version: 'v5.4.1' } }, { version: 'ESP-IDF v5.3.2' });
	const r = f.run('up', '--key', 'FW-4');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /the toolchain in fw is ESP-IDF v5\.3\.2, but environment\.idf\.version pins v5\.4\.1/);
	assert.match(f.log(), / down -v/, 'a failed start is taken down');

	// a build suffix after the pinned release is the same release
	const dirty = firmware({ type: 'idf', idf: { version: '6.0' } }, { version: 'ESP-IDF v6.0-dirty' });
	assert.equal(dirty.run('up', '--key', 'FW-5').status, 0);
	// a stopped container is a failed verify, as for any stack
	fs.rmSync(path.join(dirty.base, 'running'));
	const v = dirty.run('verify');
	assert.equal(v.status, 1);
	assert.match(v.stderr, /no services found/);
});

test('idf: environment.idf.image replaces the espressif image, and a version that is not pinned starts nothing', () => {
	const f = firmware({ type: 'idf', idf: { version: 'v5.4.1', image: 'mirror.local:5000/espressif/idf:v5.4.1' } });
	assert.equal(f.run('up', '--key', 'FW-6').status, 0);
	assert.match(fs.readFileSync(fwFile(f), 'utf8'), /image: "mirror\.local:5000\/espressif\/idf:v5\.4\.1"/);

	const loose = firmware({ type: 'idf', idf: { version: 'latest' } });
	const r = loose.run('up', '--key', 'FW-7');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /environment\.idf\.version must be an ESP-IDF release/);
	assert.equal(loose.log(), '', 'docker is never asked');
});

test('pio: up runs the configured image as fw, verify asks pio --version, and --device is refused', () => {
	const f = firmware({ type: 'pio', pio: { image: 'example/platformio:6.1.16' } });
	const r = f.run('up', '--key', 'FW-8');
	assert.equal(r.status, 0, r.stderr);
	const yml = fs.readFileSync(fwFile(f), 'utf8');
	assert.match(yml, /image: "example\/platformio:6\.1\.16"/);
	assert.match(yml, /entrypoint: \["tail", "-f", "\/dev\/null"\]/, "the image's own entrypoint (often pio) would exit at once");
	assert.doesNotMatch(yml, /GIT_CONFIG|IDF_GIT_SAFE_DIR/);
	assert.match(f.log(), /exec -T fw pio --version/);
	assert.match(envJson(f).exec, / exec -T fw$/);
	assert.equal(f.run('verify').status, 0);
	assert.equal(f.run('down').status, 0);
	assert.ok(!fs.existsSync(fwFile(f)));

	const unpinned = firmware({ type: 'pio', pio: { image: 'example/platformio:latest' } });
	const u = unpinned.run('up', '--key', 'FW-9');
	assert.equal(u.status, 1);
	assert.match(u.stderr, /environment\.pio\.image must name a PlatformIO image with a tag that is not latest/);

	const dev = firmware({ type: 'pio', pio: { image: 'example/platformio:6.1.16' } });
	const d = dev.run('up', '--key', 'FW-10', '--device');
	assert.equal(d.status, 1);
	assert.match(d.stderr, /has no device lane/);
});

test('qemu: up runs the idf image, installs the QEMU of the target into fw, and verify checks it answers', () => {
	const f = firmware({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target: 'esp32s3' } });
	const r = f.run('up', '--key', 'FW-11');
	assert.equal(r.status, 0, r.stderr);
	const yml = fs.readFileSync(fwFile(f), 'utf8');
	assert.match(yml, /image: "espressif\/idf:v5\.4\.1"/, 'the same pinned idf image');
	// git is told through its own environment: with IDF_GIT_SAFE_DIR the image's entrypoint runs `git config` in the mounted worktree,
	// whose .git file points outside the mount, and git exits 128 before any command runs
	assert.match(yml, /GIT_CONFIG_COUNT: "1"\n +GIT_CONFIG_KEY_0: "safe\.directory"\n +GIT_CONFIG_VALUE_0: "\/project"/);
	assert.doesNotMatch(yml, /IDF_GIT_SAFE_DIR/);
	const log = f.log();
	// installed in the container, through the image's own idf_tools.py, after the container is up and before verify
	assert.match(log, /exec -T fw \/opt\/esp\/entrypoint\.sh bash -c .*idf_tools\.py.* qemu xtensa/);
	assert.ok(log.indexOf(' up -d') < log.indexOf('idf_tools.py'), 'installed in the running container');
	assert.match(log, /exec -T fw \/opt\/esp\/entrypoint\.sh qemu-system-xtensa --version/);
	const env = envJson(f);
	assert.equal(env.type, 'qemu');
	assert.equal(env.toolchain, 'idf');
	assert.equal(env.qemuTarget, 'esp32s3');
	assert.match(env.exec, / exec -T fw \/opt\/esp\/entrypoint\.sh$/);
	assert.equal(f.run('verify').status, 0);
	// the QEMU gone from fw (a container started again without it) fails verify, naming the target
	fs.rmSync(path.join(f.base, 'qemu'));
	const v = f.run('verify');
	assert.equal(v.status, 1);
	assert.match(v.stderr, /qemu-system-xtensa --version failed in fw .*environment\.qemu\.target esp32s3/);
	assert.equal(f.run('down').status, 0);
	assert.match(f.log(), /-p df-fw-11 down -v --remove-orphans/);
	assert.ok(!fs.existsSync(fwFile(f)));
	assert.ok(!fs.existsSync(path.join(f.state, 'live/df-fw-11')));

	// the C3 is RISC-V
	const c3 = firmware({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target: 'esp32c3' } }, { qemuInImage: true });
	assert.equal(c3.run('up', '--key', 'FW-12').status, 0);
	assert.match(c3.log(), /idf_tools\.py.* qemu riscv32/);
	assert.match(c3.log(), /qemu-system-riscv32 --version/);

	// a failed install is recorded as its own step and the stack is taken down
	const bad = firmware({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target: 'esp32' } }, { installFails: true });
	const b = bad.run('up', '--key', 'FW-13');
	assert.equal(b.status, 1);
	assert.match(b.stderr, /qemu install failed/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(bad.worktree, '.dev-factory/env-failure.json'), 'utf8')).step, 'qemu install');
	assert.match(bad.log(), / down -v/);

	const none = firmware({ type: 'qemu', idf: { version: 'v5.4.1' } });
	const n = none.run('up', '--key', 'FW-14');
	assert.equal(n.status, 1, 'no target, no start');
});

test('wokwi: up installs the pinned wokwi-cli into fw as root, keeps the token out of the stack, and verify checks the CLI and the token', () => {
	const f = firmware({ type: 'wokwi', idf: { version: 'v5.4.1' }, wokwi: { cliVersion: '0.29.1' } });
	const token = 'wok_' + 'x'.repeat(40);
	fs.writeFileSync(path.join(f.state, '.env.local'), `WOKWI_CLI_TOKEN=${token}\n`);
	const r = f.run('up', '--key', 'FW-15');
	assert.equal(r.status, 0, r.stderr);
	const log = f.log();
	assert.match(log, /exec -T -u 0 fw sh -c .*releases\/download\/v\$v\/wokwi-cli-linuxstatic-\$a/s);
	assert.match(log, / wokwi 0\.29\.1$/m, 'the pinned release is the argument');
	assert.match(log, /exec -T fw wokwi-cli --version/);
	const yml = fs.readFileSync(fwFile(f), 'utf8');
	assert.doesNotMatch(yml, /WOKWI/, 'the token is never in the compose file');
	assert.ok(!log.includes(token) && !r.stderr.includes(token), 'nor on any command line or in the output');
	assert.ok(!fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8').includes(token));
	assert.equal(envJson(f).wokwiCli, '0.29.1');
	assert.equal(f.run('verify').status, 0);

	// no token: verify says so, by name only
	fs.rmSync(path.join(f.state, '.env.local'));
	const v = f.run('verify');
	assert.equal(v.status, 1);
	assert.match(v.stderr, /WOKWI_CLI_TOKEN is not set: store it with dev-factory settings set secret:WOKWI_CLI_TOKEN/);
	assert.equal(f.run('down').status, 0);
	assert.ok(!fs.existsSync(fwFile(f)));

	// another release in fw than the pin
	const old = firmware({ type: 'wokwi', idf: { version: 'v5.4.1' }, wokwi: { cliVersion: '0.29.1' } }, { wokwiCli: 'Wokwi CLI v0.26.0 (ffff)' });
	fs.writeFileSync(path.join(old.state, '.env.local'), `WOKWI_CLI_TOKEN=${token}\n`);
	const o = old.run('up', '--key', 'FW-16');
	assert.equal(o.status, 1);
	assert.match(o.stderr, /wokwi-cli in fw is not 0\.29\.1/);

	// a pio toolchain: the pio image, no idf entrypoint
	const pio = firmware({ type: 'wokwi', pio: { image: 'example/platformio:6.1.16' }, wokwi: { toolchain: 'pio', cliVersion: '0.29.1' } });
	fs.writeFileSync(path.join(pio.state, '.env.local'), `WOKWI_CLI_TOKEN=${token}\n`);
	assert.equal(pio.run('up', '--key', 'FW-17').status, 0);
	assert.match(fs.readFileSync(fwFile(pio), 'utf8'), /image: "example\/platformio:6\.1\.16"/);
	assert.match(envJson(pio).exec, / exec -T fw$/);
	assert.match(pio.log(), /exec -T fw pio --version/);
});

// A hil stack claims a board of the bench before anything starts. The board is found by its serial through ioreg (macOS), which a
// fake on the PATH answers: one ESP32-S3 plugged in on /dev/cu.usbmodem1101.
const IOREG_ONE = `+-o USB JTAG/serial debug unit@01100000  <class IOUSBHostDevice>
    {
      "USB Serial Number" = "F4:12:FA:00:11:22"
    }
    +-o IOSerialBSDClient  <class IOSerialBSDClient>
        {
          "IOCalloutDevice" = "/dev/cu.usbmodem1101"
        }
`;
function hilBench(f, boards) {
	fs.writeFileSync(path.join(f.state, 'boards.json'), JSON.stringify({ boards }));
	fs.writeFileSync(path.join(f.base, 'ioreg.out'), IOREG_ONE);
	fs.writeFileSync(path.join(f.base, 'bin/ioreg'), `#!/bin/bash\ncat "${f.base}/ioreg.out"\n`, { mode: 0o755 });
}
const S3 = { id: 'cyd-1', chip: 'esp32s3', usbSerial: 'F4:12:FA:00:11:22', role: 'cyd', neverProvisioned: true };

test(
	'hil: up claims the plugged-in board of the chip under its lock and records it; a second worktree is refused 75; down gives it back',
	{ skip: process.platform !== 'darwin' && 'the board is found through ioreg on macOS' },
	() => {
		const hil = { type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32s3', board: 'cyd' } };
		const f = firmware(hil);
		hilBench(f, [S3, { ...S3, id: 'c3-1', chip: 'esp32c3', usbSerial: 'C3SERIAL' }]);
		const r = f.run('up', '--key', 'FW-21');
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /claimed board cyd-1 \(esp32s3, \/dev\/cu\.usbmodem1101\)/);
		const env = envJson(f);
		assert.equal(env.type, 'hil');
		assert.equal(env.toolchain, 'idf');
		assert.deepEqual(
			{ ...env.boardLock, lock: undefined },
			{ id: 'cyd-1', chip: 'esp32s3', role: 'cyd', port: '/dev/cu.usbmodem1101', usbSerial: 'F4:12:FA:00:11:22', lock: undefined },
		);
		const owner = JSON.parse(fs.readFileSync(path.join(f.state, 'boards', 'cyd-1.lock', 'owner.json'), 'utf8'));
		assert.equal(owner.worktree, fs.realpathSync(f.worktree));
		assert.equal(owner.key, 'FW-21');
		assert.equal(owner.pid, process.pid);
		assert.equal(f.run('verify').status, 0);

		// another worktree on the same machine folder finds the one board held: 75, nothing started
		const g = firmware(hil);
		const env2 = {
			...process.env,
			PATH: `${g.base}/bin:${f.base}/bin:${process.env.PATH}`,
			DF_STATE_DIR: f.state,
			DF_OWNER_PID: String(process.pid),
		};
		const second = spawnSync('bash', [SCRIPT, 'up', '--key', 'FW-22'], { env: env2, encoding: 'utf8', cwd: g.worktree });
		assert.equal(second.status, 75, second.stderr);
		assert.match(second.stderr, /no free board for chip esp32s3 and board cyd: 1 held by other runs/);
		assert.doesNotMatch(g.log(), / up -d/, 'nothing started');

		// the lock gone (another run took it over): verify says so
		fs.renameSync(path.join(f.state, 'boards', 'cyd-1.lock'), path.join(f.base, 'aside'));
		const v = f.run('verify');
		assert.equal(v.status, 1);
		assert.match(v.stderr, /holds no board of the bench/);
		fs.renameSync(path.join(f.base, 'aside'), path.join(f.state, 'boards', 'cyd-1.lock'));

		assert.equal(f.run('down').status, 0);
		assert.ok(!fs.existsSync(path.join(f.state, 'boards', 'cyd-1.lock')), 'down gives the board back');
		const third = spawnSync('bash', [SCRIPT, 'up', '--key', 'FW-22'], { env: env2, encoding: 'utf8', cwd: g.worktree });
		assert.equal(third.status, 0, third.stderr);
	},
);

test(
	'hil: no matching board registered fails naming boards add; a missing chip fails before anything; a failed start gives the board back',
	{ skip: process.platform !== 'darwin' && 'the board is found through ioreg on macOS' },
	() => {
		const f = firmware({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32c6' } });
		hilBench(f, [S3]);
		const r = f.run('up', '--key', 'FW-23');
		assert.equal(r.status, 1);
		assert.match(r.stderr, /no registered board matches chip esp32c6.*dev-factory boards add/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-failure.json'), 'utf8')).step, 'board');

		const nochip = firmware({ type: 'hil', idf: { version: 'v5.4.1' } });
		hilBench(nochip, [S3]);
		const n = nochip.run('up', '--key', 'FW-24');
		assert.equal(n.status, 1);
		assert.match(n.stderr, /environment\.hil\.chip is required/);
		assert.equal(nochip.log(), '', 'docker was never called');

		// the toolchain does not answer: the start fails and the teardown gives the board back
		const bad = firmware({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32s3' } }, { version: 'ESP-IDF v5.3.2' });
		hilBench(bad, [S3]);
		assert.equal(bad.run('up', '--key', 'FW-25').status, 1);
		assert.ok(!fs.existsSync(path.join(bad.state, 'boards', 'cyd-1.lock')));
	},
);

// ---- A mixed repository: environment.firmware beside type none or compose ----
// A fake docker for a mixed stack: each image present unless named in `missing`, the services running after `up -d`, each idf
// service answering with the pinned release and each pio service with its version; `config --services` is the compose stack's api.
const MIXED_PROJECTS = [
	{ dir: 'firmware/main-dfr1154', type: 'idf', paths: ['shared/screen_link/**'] },
	{ dir: 'firmware/screen-cyd', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
];
function mixedFixture(environment, { projects = MIXED_PROJECTS, missing = [], version = 'ESP-IDF v5.4.1', runJson = {} } = {}) {
	const f = fixture({ environment: { idf: { version: 'v5.4.1' }, ...environment, firmware: projects } });
	for (const p of projects) fs.mkdirSync(path.join(f.worktree, p.dir), { recursive: true });
	fs.writeFileSync(path.join(f.worktree, '.dev-factory/run.json'), JSON.stringify(runJson));
	const flag = (name) => path.join(f.base, name);
	fs.writeFileSync(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  "image inspect "*) case " ${missing.join(' ')} " in *" $3 "*) [ -f "${flag('pulled')}" ] ;; *) exit 0 ;; esac ;;
  "pull "*) touch "${flag('pulled')}" ;;
  *"config --services"*) echo api ;;
  *"config -q"*) exit 0 ;;
  *" build"*) exit 0 ;;
  *" up -d"*) touch "${flag('running')}" ;;
  *" down "*) rm -f "${flag('running')}" ;;
  *"ps -a --format json"*) [ -f "${flag('running')}" ] && echo '{"Service":"fw-firmware-main-dfr1154","State":"running"}' && echo '{"Service":"fw-firmware-screen-cyd","State":"running"}'; exit 0 ;;
  *"exec -T fw-firmware-main-dfr1154 /opt/esp/entrypoint.sh idf.py --version"*) echo ${JSON.stringify(version)} ;;
  *"exec -T fw-firmware-screen-cyd pio --version"*) echo "PlatformIO Core, version 6.1.16" ;;
  *" exec "*) exit 0 ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	return f;
}

test('mixed, type none: a task that touches no firmware project records only that, as before', () => {
	const f = mixedFixture({ type: 'none' });
	const r = f.run('up', '--key', 'DEV-1');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.log(), '', 'docker is never asked');
	assert.equal(envJson(f).mode, 'none');
	assert.equal(envJson(f).project, '');
	assert.equal(f.run('verify').status, 0);
	assert.equal(f.run('down').status, 0);
});

test('mixed, type none: up writes one toolchain service per touched project, records each exec, and verify and down handle them', () => {
	const f = mixedFixture({ type: 'none' }, { runJson: { key: 'DEV-2', firmwareProjects: ['firmware/main-dfr1154', 'firmware/screen-cyd'] } });
	const r = f.run('up', '--key', 'DEV-2', '--ports', 'direct');
	assert.equal(r.status, 0, r.stderr);
	const yml = fs.readFileSync(fwFile(f), 'utf8');
	assert.match(yml, /^ {2}fw-firmware-main-dfr1154:$/m);
	assert.match(yml, /^ {2}fw-firmware-screen-cyd:$/m);
	assert.doesNotMatch(yml, /^ {2}fw:$/m);
	assert.match(yml, /image: "espressif\/idf:v5\.4\.1"/);
	assert.match(yml, /image: "example\/platformio:6\.1\.16"/);
	assert.equal((yml.match(/GIT_CONFIG_COUNT/g) ?? []).length, 1, 'only the idf service needs git to read the mount');
	assert.doesNotMatch(yml, /IDF_GIT_SAFE_DIR/);
	assert.equal((yml.match(/target: \/project$/gm) ?? []).length, 2, 'each mounts the whole worktree');
	const log = f.log();
	assert.match(log, /compose -f \S+compose\.fw\.yml -p df-dev-2 up -d/);
	assert.doesNotMatch(log, / build/);
	assert.match(log, /exec -T fw-firmware-main-dfr1154 \/opt\/esp\/entrypoint\.sh idf\.py --version/);
	assert.match(log, /exec -T fw-firmware-screen-cyd pio --version/);
	const env = envJson(f);
	assert.equal(env.project, 'df-dev-2');
	assert.equal(env.mode, 'none');
	assert.equal(env.ports, 'none', 'type none publishes nothing, whatever --ports says');
	assert.equal(env.exec, undefined, 'no single exec: each project has its own');
	assert.match(
		env.firmware['firmware/main-dfr1154'].exec,
		/^docker compose -f \S+compose\.fw\.yml -p df-dev-2 exec -T fw-firmware-main-dfr1154 \/opt\/esp\/entrypoint\.sh$/,
	);
	assert.match(env.firmware['firmware/screen-cyd'].exec, / exec -T fw-firmware-screen-cyd$/);
	assert.equal(env.firmware['firmware/screen-cyd'].toolchain, 'pio');
	assert.equal(env.firmware['firmware/screen-cyd'].image, 'example/platformio:6.1.16');
	assert.ok(fs.existsSync(path.join(f.state, 'live/df-dev-2')));

	assert.equal(f.run('verify').status, 0);
	// a resumed task with the same projects reuses the stack
	const again = f.run('up', '--key', 'DEV-2');
	assert.equal(again.status, 0, again.stderr);
	assert.match(again.stderr, /ready \(reused/);

	const d = f.run('down');
	assert.equal(d.status, 0, d.stderr);
	assert.match(f.log(), /compose -f \S+compose\.fw\.yml -p df-dev-2 down -v --remove-orphans/);
	assert.ok(!fs.existsSync(fwFile(f)));
	assert.ok(!fs.existsSync(path.join(f.state, 'live/df-dev-2')));
});

test('mixed: --firmware picks the projects; one not declared or not in the checkout starts nothing', () => {
	const f = mixedFixture({ type: 'none' }, { runJson: { firmwareProjects: ['firmware/main-dfr1154'] } });
	const r = f.run('up', '--key', 'DEV-3', '--firmware', 'firmware/screen-cyd');
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(Object.keys(envJson(f).firmware), ['firmware/screen-cyd']);
	assert.doesNotMatch(fs.readFileSync(fwFile(f), 'utf8'), /fw-firmware-main-dfr1154/);

	const bad = mixedFixture({ type: 'none' });
	const b = bad.run('up', '--key', 'DEV-4', '--firmware', 'server');
	assert.equal(b.status, 1);
	assert.match(b.stderr, /not a firmware project of environment\.firmware: server/);
	assert.equal(bad.log(), '');

	const gone = mixedFixture({ type: 'none' });
	fs.rmSync(path.join(gone.worktree, 'firmware/screen-cyd'), { recursive: true });
	const g = gone.run('up', '--key', 'DEV-5', '--firmware', 'firmware/screen-cyd');
	assert.equal(g.status, 1);
	assert.match(g.stderr, /firmware\/screen-cyd of environment\.firmware is not a folder of this checkout/);
});

test('mixed: a missing project image is pulled; a resumed task that now touches another project gets a stack with both', () => {
	const f = mixedFixture({ type: 'none' }, { missing: ['example/platformio:6.1.16'] });
	assert.equal(f.run('up', '--key', 'DEV-6', '--firmware', 'firmware/screen-cyd').status, 0);
	assert.match(f.log(), /^pull example\/platformio:6\.1\.16$/m);
	const r = f.run('up', '--key', 'DEV-6', '--firmware', 'firmware/screen-cyd,firmware/main-dfr1154');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /recorded stack has the firmware projects \[firmware\/screen-cyd\], this run needs/);
	assert.deepEqual(Object.keys(envJson(f).firmware).sort(), ['firmware/main-dfr1154', 'firmware/screen-cyd']);
});

test('mixed: verify checks each project against its own pin and names the project', () => {
	const f = mixedFixture({ type: 'none' }, { version: 'ESP-IDF v5.3.2' });
	const r = f.run('up', '--key', 'DEV-7', '--firmware', 'firmware/main-dfr1154');
	assert.equal(r.status, 1);
	assert.match(
		r.stderr,
		/the toolchain in fw-firmware-main-dfr1154 is ESP-IDF v5\.3\.2, but environment\.idf\.version pins v5\.4\.1 for firmware\/main-dfr1154/,
	);
	assert.match(f.log(), / down -v/, 'a failed start is taken down');
});

test('mixed, type compose: the compose stack and the touched projects start as one project; a server-only task gets the stack alone', () => {
	const compose = { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'api' };
	const f = mixedFixture(compose, { runJson: { firmwareProjects: ['firmware/screen-cyd'] } });
	const r = f.run('up', '--key', 'DEV-8');
	assert.equal(r.status, 0, r.stderr);
	const log = f.log();
	assert.match(log, /compose -f \S+docker-compose\.yml -f \S+compose\.override\.yml -f \S+compose\.fw\.yml -p df-dev-8 up -d/);
	assert.match(log, /-p df-dev-8 build/, 'the compose stack is built as before');
	assert.match(log, /exec -T fw-firmware-screen-cyd pio --version/);
	assert.ok(fs.existsSync(path.join(f.worktree, '.dev-factory/compose.override.yml')), "the stack's override stays");
	const env = envJson(f);
	assert.equal(env.composeFile, path.join(loggedPath(f.worktree), '.devcontainer/docker-compose.yml'));
	assert.match(env.firmwareComposeFile, /compose\.fw\.yml$/);
	assert.deepEqual(Object.keys(env.firmware), ['firmware/screen-cyd']);
	assert.equal(f.run('verify').status, 0);
	assert.equal(f.run('down').status, 0);
	assert.match(f.log(), /-f \S+compose\.fw\.yml -p df-dev-8 down -v/);
	assert.ok(!fs.existsSync(fwFile(f)));

	const server = mixedFixture(compose);
	assert.equal(server.run('up', '--key', 'DEV-9').status, 0);
	assert.doesNotMatch(server.log(), /compose\.fw\.yml|fw-firmware/, 'a task with no firmware starts the stack alone');
	assert.equal(envJson(server).firmware, undefined);
});
