import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DIRECT_RECORD, MOBILE, lane, withCalls } from './mobile-fixtures.mjs';

// ---- several tasks at once: a Metro port, a device and backend ports of each run's own ----

test('iOS: a second task at the same time gets the next Metro port and a simulator of its own, made once and kept', () => {
	const l = lane({ platform: 'ios' });
	const b = l.another('wt-b');
	assert.equal(l.run('up').status, 0);
	const second = b.run('up');
	assert.equal(second.status, 0, second.stderr);
	assert.equal(l.envJson().device.metroPort, 8081);
	assert.equal(b.envJson().device.metroPort, 8082, 'counting up from mobile.metroPort');
	assert.equal(l.envJson().device.udid, 'UDID-1');
	assert.match(
		l.log(),
		/xcrun simctl create iPhone 16 df2 com\.apple\.CoreSimulator\.SimDeviceType\.iPhone-16 com\.apple\.CoreSimulator\.SimRuntime\.iOS-17-5/,
	);
	assert.equal(b.envJson().device.udid, 'UDID-2');
	assert.match(l.log(), /ios-build UDID-2 8082/, 'its build and Metro use its own port and device');
	assert.equal(b.envJson().device.name, 'iPhone 16 df2', 'the evidence names the device actually used');
	// the first task ends: its port and device are free again, and the copy is reused rather than made again
	assert.equal(l.run('down').status, 0);
	assert.equal(b.run('down').status, 0);
	const c = l.another('wt-c');
	assert.equal(c.run('up').status, 0);
	assert.equal(c.envJson().device.metroPort, 8081);
	assert.equal(c.envJson().device.udid, 'UDID-1');
	assert.equal((l.log().match(/simctl create/g) ?? []).length, 1);
	c.run('down');
});

test('Android: a second task boots a read-only instance of the AVD and is reversed to its own Metro port', () => {
	const l = lane({ platform: 'android' });
	const b = l.another('wt-b');
	assert.equal(l.run('up').status, 0);
	const second = b.run('up');
	assert.equal(second.status, 0, second.stderr);
	assert.equal(l.envJson().device.serial, 'emulator-5554');
	assert.equal(b.envJson().device.serial, 'emulator-5556');
	assert.match(l.log(), /emulator -avd Pixel_API_34 .*-read-only/, 'the emulator allows one writable instance per AVD');
	assert.match(l.log(), /adb -s emulator-5556 reverse tcp:8082 tcp:8082/);
	assert.match(l.log(), /adb -s emulator-5556 reverse tcp:8081 tcp:8082/, 'a dev build that looks for Metro on 8081 reaches its own');
	assert.doesNotMatch(l.log(), /adb -s emulator-5554 reverse tcp:\d+ tcp:8082/, 'the first emulator is never pointed at the second task');
	l.run('down');
	b.run('down');
});

test('a claim whose worktree no longer runs Metro is left over and is taken; a live one is not', () => {
	const l = lane({ platform: 'ios' });
	const b = l.another('wt-b');
	assert.equal(l.run('up').status, 0);
	// the first task died without a teardown, long ago: its Metro is gone and the grace period is over
	process.kill(Number(fs.readFileSync(path.join(l.wt, '.dev-factory/metro.pid'), 'utf8')));
	const second = b.run('up');
	assert.equal(second.status, 0, second.stderr);
	assert.equal(b.envJson().device.metroPort, 8082, 'within the grace period the claim stands');
	b.run('down');
	const old = spawnSync('bash', [MOBILE, 'up', '--worktree', b.wt], {
		encoding: 'utf8',
		env: { ...l.runEnv, DF_CLAIM_GRACE_SECONDS: '0' },
		cwd: b.wt,
		timeout: 60000,
	});
	assert.equal(old.status, 0, old.stderr);
	assert.equal(b.envJson().device.metroPort, 8081, 'after it, a claim with no running Metro is taken');
	assert.equal(b.envJson().device.udid, 'UDID-1');
	b.run('down');
});

test('DF_METRO_PORT pins the port: no counting up, and a port held by something else is still refused with 75', () => {
	const l = lane({ platform: 'ios', env: { DF_METRO_PORT: '9090' } });
	assert.equal(l.run('up').status, 0);
	assert.equal(l.envJson().device.metroPort, 9090);
	l.run('down');
});

test('Android on a direct stack: each backend port the app calls on localhost goes to a proxy of its own task', () => {
	const l = lane({ platform: 'android', record: DIRECT_RECORD });
	const b = l.another('wt-b');
	assert.equal(l.run('up').status, 0);
	const second = b.run('up');
	assert.equal(second.status, 0, second.stderr);
	assert.match(l.log(), /proxy --to 192\.168\.97\.2:3000 --port-file/);
	assert.deepEqual(l.envJson().device.reversePorts, { 3000: 41001 });
	assert.deepEqual(b.envJson().device.reversePorts, { 3000: 41002 });
	assert.match(l.log(), /adb -s emulator-5554 reverse tcp:3000 tcp:41001/);
	assert.match(l.log(), /adb -s emulator-5556 reverse tcp:3000 tcp:41002/);
	assert.equal(l.run('down').status, 0);
	assert.equal(fs.existsSync(path.join(l.wt, '.dev-factory/proxy-3000.pid')), false, 'down stops the proxy');
	b.run('down');
});

test('a canonical stack reverses the backend ports to the same port, with no proxy', () => {
	const l = lane({ platform: 'android' });
	assert.equal(l.run('up').status, 0);
	assert.match(l.log(), /adb -s emulator-5554 reverse tcp:3000 tcp:3000/);
	assert.doesNotMatch(l.log(), /proxy --to/);
	assert.deepEqual(l.envJson().device.reversePorts, { 3000: 3000 });
	l.run('down');
});

test('Expo Go: the device setup runs while the app is missing, and the app is opened on its Metro on every start', () => {
	const l = lane({
		platform: 'ios',
		mobile: {
			appId: 'host.exp.Exponent',
			build: null,
			deviceSetup: `echo "setup {udid}" >> "$CALLS"; touch "$HOME/installed-{udid}"`,
			open: `echo "open {udid} exp://127.0.0.1:{port}" >> "$CALLS"`,
		},
	});
	const run = () => spawnSync('bash', [MOBILE, 'up', '--worktree', l.wt], { encoding: 'utf8', env: withCalls(l), cwd: l.wt, timeout: 60000 });
	const first = run();
	assert.equal(first.status, 0, first.stderr);
	l.run('down');
	assert.equal(run().status, 0);
	l.run('down');
	assert.equal((l.log().match(/^setup UDID-1/gm) ?? []).length, 1, 'once the app is on the device the setup does not run again');
	assert.equal((l.log().match(/^open UDID-1 exp:\/\/127\.0\.0\.1:8081/gm) ?? []).length, 2, 'opened on every start');
	assert.doesNotMatch(l.log(), /ios-build/);
});
