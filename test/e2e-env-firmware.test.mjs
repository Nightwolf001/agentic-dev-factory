import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { writeStub } from './stub.mjs';
import { SCRIPT, fixture, loggedPath } from './e2e-env-fixtures.mjs';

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
	writeStub(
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
	writeStub(path.join(f.base, 'bin/ioreg'), `#!/bin/bash\ncat "${f.base}/ioreg.out"\n`);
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
	writeStub(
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
