import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeStub } from './stub.mjs';
import { DOCTOR, machine } from './doctor-fixtures.mjs';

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
	writeStub(path.join(m.root, 'bin', 'docker'), `#!/bin/bash\n${body}\n`);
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
	writeStub(path.join(m.root, 'bin', 'docker'), `#!/bin/bash\n${body}\n`);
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
	writeStub(exec, '#!/bin/bash\n[ "$1 $2" = "idf.py --version" ] && echo "ESP-IDF v6.0" && exit 0\nexit 1\n');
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
	writeStub(exec, '#!/bin/bash\n[ "$1 $2" = "idf.py --version" ] && echo "ESP-IDF v6.0" && exit 0\nexit 1\n');
	fs.mkdirSync(path.join(m.repo, '.dev-factory'));
	fs.writeFileSync(path.join(m.repo, '.dev-factory', 'env.json'), JSON.stringify({ firmware: { 'firmware/main': { toolchain: 'idf', exec } } }));
	assert.match(m.run().stdout, /FAIL {2}firmware\/main: ESP-IDF v6\.0 \(idf\.py --version in the running fw container\) is not the v6\.0\.1/);
});
