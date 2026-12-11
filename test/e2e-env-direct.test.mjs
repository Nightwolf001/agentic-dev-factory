import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readStub, writeStub } from './stub.mjs';
import { DIRECT_CFG, ROOT, SCRIPT, deviceFixture, directFixture, withEnv } from './e2e-env-fixtures.mjs';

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
		for (const t of tools) writeStub(path.join(bin, t), `#!/bin/sh\necho "${t} $*"\n`);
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
	writeStub(path.join(bin, 'curl'), '#!/bin/sh\ncase "$*" in *"--max-time 30"*) exit 28 ;; esac\nexec sleep 600\n');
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
	const failing = readStub(dockerFile).replace('  *"compose ls"*)', '  *"curl -ksf"*) exit 22 ;;\n  *"compose ls"*)');
	assert.notEqual(failing, readStub(dockerFile), 'the fake docker was changed');
	writeStub(dockerFile, failing);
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
