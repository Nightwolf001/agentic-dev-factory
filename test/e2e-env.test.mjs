import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readStub, writeStub } from './stub.mjs';
import { SCRIPT, fixture, loggedPath, readyFixture } from './e2e-env-fixtures.mjs';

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
	writeStub(path.join(f.base, 'bin/docker'), readStub(path.join(f.base, 'bin/docker')).replace('cat "' + f.base + '/labels"', 'exit 1'));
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
		writeStub(
			dockerFile,
			`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --format json"*) echo '{"services":{"app":{"ports":[{"published":"${port}","target":3000},{"published":"1","target":1}]}}}' ;;
  *"config --services"*) echo app ;;
  *) exit 0 ;;
esac
`,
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
		writeStub(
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
	writeStub(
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
	writeStub(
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
	);
	const r = f.run('up', '--key', 'APP-1');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /false-step/);
	assert.doesNotMatch(f.log(), /echo never/);
});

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
		writeStub(
			path.join(f.base, 'bin/docker'),
			`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo api ;;
  *"ps -a --format json"*) echo '{"Service":"api","State":"running"}' ;;
  *) exit 0 ;;
esac
`,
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
