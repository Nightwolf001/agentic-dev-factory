import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { deviceFixture, directFixture, readyFixture, withEnv } from './e2e-env-fixtures.mjs';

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
