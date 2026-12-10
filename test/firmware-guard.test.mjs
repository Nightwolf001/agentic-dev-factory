import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../scripts/guard-lib.mjs';
import {
	EFUSE_WHY,
	FLASH_WHY,
	MONITOR_WHY,
	SECURE_WHY,
	SERIAL_WHY,
	SIGNING_WHY,
	classify,
	enablesSecurity,
	opensSerial,
} from '../scripts/firmware-guard.mjs';

const HOME = '/Users/dev';
const base = { role: 'builder', branch: 'task/APP-1-x', home: HOME, stateDir: `${HOME}/.dev-factory`, cwd: '/work/app', env: {} };
const run = (c, extra = {}) => evaluate(c, { ...base, ...extra });
const denied = (c, extra, why) => {
	const r = run(c, extra);
	assert.equal(r.deny, true, `should be refused: ${c}`);
	if (why) assert.ok(r.reason.includes(why), `${c}: ${r.reason}`);
};
const allowed = (c, extra) => assert.equal(run(c, extra).deny, false, `should be allowed: ${c} (${run(c, extra).reason ?? ''})`);
const ROLES = [undefined, 'builder', 'reviewer', 'debugger', 'researcher', 'improver', 'promoter', 'flasher'];

test('eFuse burns and protection are refused to every role, also the flasher holding a lock, naming the human gate', () => {
	for (const role of ROLES)
		for (const c of [
			'espefuse.py --port /dev/ttyUSB0 burn_efuse JTAG_DISABLE 1',
			'espefuse burn-key BLOCK_KEY0 key.bin XTS_AES_128_KEY',
			'espefuse.py burn_key_digest digest.pem',
			'espefuse.py --do-not-confirm burn_bit BLOCK3 0',
			'espefuse write-protect-efuse DIS_USB_JTAG',
			'espefuse.py read_protect_efuse BLOCK_KEY0',
			'python -m espefuse burn_efuse FLASH_CRYPT_CNT 1',
			'python3 $IDF_PATH/components/esptool_py/esptool/espefuse.py burn_custom_mac AA:BB:CC:DD:EE:FF',
			'espefuse.py execute_scripts burn.py',
			'idf.py efuse-burn --do-not-confirm',
			'idf.py efuse-burn-key BLOCK_KEY0 key.bin',
			'idf.py efuse-write-protect DIS_USB_JTAG',
			'cd fw && espefuse.py burn_efuse X 1',
			'timeout 60 espefuse.py burn_efuse X 1',
		])
			denied(c, { role, boardLock: 'b1' }, 'human gate G8');
	// nested in a shell string: a read-only role's own allowlist may refuse it first, with its own reason
	for (const role of ROLES) denied('bash -c "espefuse.py burn_efuse X 1"', { role, boardLock: 'b1' });
	denied('bash -c "espefuse.py burn_efuse X 1"', { role: 'builder' }, 'human gate G8');
});

test('signing and key generation are refused to every role', () => {
	for (const role of ROLES)
		for (const c of [
			'espsecure.py sign_data --version 2 --keyfile key.pem build/app.bin',
			'espsecure sign-data --keyfile k.pem app.bin',
			'espsecure.py generate_signing_key --version 2 key.pem',
			'espsecure generate-flash-encryption-key key.bin',
			'python -m espsecure generate_signing_key k.pem',
			'idf.py secure-generate-signing-key k.pem',
			'idf.py secure-sign-data --keyfile k.pem app.bin',
		])
			denied(c, { role, boardLock: 'b1' }, SIGNING_WHY.slice(0, 30));
});

test('secure tools that only work on files stay allowed; reading eFuses talks to a chip, so it is the flasher holding a lock', () => {
	for (const c of [
		'espsecure.py verify_signature --version 2 --keyfile pub.pem app.bin',
		'espefuse.py --virt summary',
		'grep -r burn_efuse docs',
		'cat notes/espefuse-burn.md',
	])
		allowed(c);
	for (const c of ['espefuse.py --port /dev/ttyUSB0 summary', 'espefuse summary --format json', 'espefuse.py dump', 'idf.py efuse-summary']) {
		for (const role of ROLES.filter((r) => r !== 'flasher')) denied(c, { role }, SERIAL_WHY.slice(0, 40));
		denied(c, { role: 'flasher' }, SERIAL_WHY.slice(0, 40));
		assert.equal(classify('espefuse.py', ['summary']), null, 'not an eFuse burn');
	}
});

test('flashing and erasing are refused to every role but the flasher holding a board lock', () => {
	const flashes = [
		'idf.py flash',
		'idf.py -p /dev/cu.usbserial-2140 -b 921600 flash monitor',
		'idf.py -C firmware/main build flash',
		'idf.py app-flash',
		'idf.py erase-flash',
		'idf.py erase_flash',
		'idf.py encrypted-flash',
		'esptool.py --chip esp32s3 write_flash 0x0 build/merged.bin',
		'esptool write-flash 0x10000 app.bin',
		'esptool.py erase_flash',
		'esptool erase-region 0x9000 0x6000',
		'python -m esptool --port /dev/ttyACM0 write_flash 0x0 a.bin',
		'pio run -t upload',
		'pio run -e cyd --target upload',
		'pio run --target=uploadfs',
		'platformio run -t erase',
		'pio run -e cyd --upload-port /dev/cu.usbserial-2140',
		'pio test -e cyd',
		'pio test',
		'pio debug',
		'pio pkg exec -p tool-esptoolpy -- esptool.py write_flash 0x0 a.bin',
		'openocd -f board/esp32s3-builtin.cfg -c "program_esp build/app.bin 0x10000 verify exit"',
		'xargs idf.py flash',
		'gtimeout 120 idf.py flash',
	];
	for (const role of ['builder', 'reviewer', 'debugger', 'improver', undefined])
		for (const c of flashes) denied(c, { role, boardLock: 'b1' }, 'flasher');
	for (const role of ['builder', 'improver', undefined]) denied('sh -c "idf.py flash"', { role }, 'flasher');
	// the flasher without a lock is refused too
	for (const c of flashes) denied(c, { role: 'flasher' }, 'flasher');
	// with the lock the firmware rule lets it through; the flasher's own shell still runs the board only through flasher.mjs
	const held = run('idf.py flash', { role: 'flasher', boardLock: 'b1', cwd: os.tmpdir() });
	assert.equal(held.deny, true);
	assert.doesNotMatch(held.reason, /flasher's alone, while it holds/);
	assert.match(held.reason, /through flasher\.mjs/);
});

test('builds, host tests and emulators are not flashing', () => {
	for (const c of [
		'idf.py build',
		'idf.py -C firmware/main set-target esp32s3 build',
		'idf.py size --diff ../base/build',
		'idf.py merge-bin',
		'idf.py qemu',
		'pio run',
		'pio run -e cyd',
		'pio test -e native',
		'pio test -e cyd --without-uploading',
		'esptool.py merge_bin -o out.bin 0x0 a.bin',
		'esptool.py image_info build/app.bin',
		'grep -n "idf.py flash" README.md',
	])
		allowed(c);
});

test('a serial monitor needs a timeout', () => {
	for (const c of [
		'idf.py monitor',
		'idf.py -p /dev/ttyUSB0 monitor',
		'pio device monitor',
		'platformio device monitor -b 115200',
		'pio run -t monitor',
		'idf.py qemu monitor',
		'nohup idf.py monitor',
	])
		denied(c, {}, MONITOR_WHY.slice(0, 30));
	// with a timeout a monitor ends, but a board's monitor opens its serial port: the flasher's alone, while it holds the lock
	for (const c of ['timeout 30 idf.py monitor', 'timeout -k 5 30 pio device monitor', 'gtimeout 30 idf.py -p /dev/ttyUSB0 monitor']) {
		denied(c, {}, SERIAL_WHY.slice(0, 40));
		assert.equal(run(c, { role: 'flasher', boardLock: 'b1', branch: undefined }).reason?.includes(SERIAL_WHY.slice(0, 40)) ?? false, false, c);
	}
	// QEMU's monitor and a simulator's serial over TCP are no board
	for (const c of ['timeout 20 idf.py qemu monitor', 'timeout 20 pio device monitor --port socket://localhost:4000']) allowed(c);
});

test('the flasher holding a lock is refused a build that enables Secure Boot or Flash Encryption', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-guard-'));
	const flasher = { role: 'flasher', boardLock: 'b1', cwd: dir };
	// past the firmware rules a flash still meets the flasher's own shell, which runs the board only through flasher.mjs (and
	// flasher.mjs refuses such a build itself): what matters here is which rule refuses it
	const pastFirmware = (c) => assert.match(run(c, flasher).reason ?? '', /through flasher\.mjs/, c);
	fs.writeFileSync(path.join(dir, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\n# CONFIG_SECURE_BOOT is not set\n');
	pastFirmware('idf.py flash');
	fs.writeFileSync(path.join(dir, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\nCONFIG_SECURE_BOOT=y\nCONFIG_SECURE_BOOT_V2_ENABLED=y\n');
	denied('idf.py flash', flasher, 'Secure Boot');
	fs.writeFileSync(path.join(dir, 'sdkconfig'), 'CONFIG_SECURE_FLASH_ENC_ENABLED=y\n');
	denied('idf.py flash', flasher, 'Secure Boot');
	// the build folder's sdkconfig.json counts as well, and so does esptool flashing an image of that build
	fs.rmSync(path.join(dir, 'sdkconfig'));
	fs.mkdirSync(path.join(dir, 'build', 'config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'build', 'config', 'sdkconfig.json'), JSON.stringify({ SECURE_BOOT: true }));
	denied('idf.py flash', flasher, 'Secure Boot');
	denied('esptool.py write_flash 0x10000 build/app.bin', flasher, 'Secure Boot');
	fs.writeFileSync(path.join(dir, 'build', 'config', 'sdkconfig.json'), JSON.stringify({ SECURE_BOOT: false }));
	pastFirmware('esptool.py write_flash 0x10000 build/app.bin');
	// a PlatformIO env's own sdkconfig
	fs.writeFileSync(path.join(dir, 'sdkconfig.cyd'), 'CONFIG_SECURE_FLASH_ENC_ENABLED=y\n');
	denied('pio run -e cyd -t upload', flasher, 'Secure Boot');
	fs.rmSync(dir, { recursive: true, force: true });
});

// The toolchain container is where firmware builds run (environment.type idf or pio): a flash, an eFuse burn or a monitor sent into it
// through docker compose exec is the same command, and is judged the same.
test('commands run in the toolchain container are judged as the command itself', () => {
	const idf = 'docker compose -f /w/.dev-factory/compose.fw.yml -p df-app-1 exec -T fw /opt/esp/entrypoint.sh';
	const pio = 'docker compose -f /w/.dev-factory/compose.fw.yml -p df-app-1 exec -T -u 1000 fw';
	for (const role of ROLES) {
		denied(`${idf} idf.py efuse-burn FLASH_CRYPT_CNT 1`, { role, boardLock: 'b1' }, 'eFuse');
		denied(`${idf} espefuse.py burn_efuse JTAG_DISABLE 1`, { role }, 'eFuse');
		denied(`${idf} idf.py secure-sign-data key.pem`, { role }, 'signing');
		denied(`docker exec df-app-1-fw-1 espsecure.py generate_signing_key k.pem`, { role }, 'signing');
	}
	for (const role of ROLES.filter((r) => r !== 'flasher')) {
		for (const c of [
			`${idf} idf.py flash`,
			`${idf} idf.py build flash`,
			`${idf} idf.py -p /dev/ttyUSB0 erase-flash`,
			`${pio} pio run -t upload`,
			`${pio} pio test -e cyd`,
			`${idf} python -m esptool write_flash 0x0 build/app.bin`,
			'docker-compose -p df-app-1 exec fw idf.py app-flash',
			`docker compose --project-name df-app-1 exec --user 0 --workdir /project fw idf.py flash`,
		])
			denied(c, { role }, 'flasher');
	}
	for (const c of [`${idf} idf.py monitor`, `${pio} pio device monitor`, `${pio} pio run -t monitor`]) denied(c, {}, MONITOR_WHY.slice(0, 30));
	for (const c of [`${idf} timeout 30 idf.py monitor`, `timeout 30 ${idf} idf.py monitor`, `${pio} timeout -k 5 20 pio device monitor`])
		denied(c, {}, SERIAL_WHY.slice(0, 40));
	allowed(`${idf} timeout 30 idf.py qemu monitor`);
	for (const c of [
		`${idf} idf.py build`,
		`${pio} pio run -e cyd`,
		`${pio} pio test -e native`,
		`${idf} idf.py qemu`,
		'docker compose -p df-app-1 ps',
	])
		allowed(c);
	assert.equal(classify('docker', ['compose', '-p', 'x', 'exec', '-T', 'fw', '/opt/esp/entrypoint.sh', 'idf.py', 'flash']).kind, 'flash');
	assert.equal(classify('docker', ['compose', '-p', 'x', 'logs', 'fw']), null);
	assert.equal(classify('docker', ['exec', 'c']), null);
});

test('classify and enablesSecurity read the forms they are given', () => {
	assert.equal(classify('idf.py', ['build']), null);
	assert.equal(classify('idf.py', ['flash']).kind, 'flash');
	assert.equal(classify('espefuse.py', ['summary']), null);
	assert.equal(classify('python3', ['-m', 'espefuse', 'burn_efuse', 'X']).kind, 'efuse');
	assert.equal(enablesSecurity('CONFIG_SECURE_BOOT=y'), true);
	assert.equal(enablesSecurity('CONFIG_SECURE_BOOT_V2_ENABLED=y'), false);
	assert.equal(enablesSecurity('# CONFIG_SECURE_FLASH_ENC_ENABLED is not set'), false);
	assert.equal(enablesSecurity(null), false);
	assert.ok(EFUSE_WHY.includes('G8') && FLASH_WHY.includes('lock') && SECURE_WHY.includes('G8'));
});

test('the fw capture a builder is told to run passes the guard; a real write to run state does not', () => {
	const fw = { role: 'builder', branch: 'task/FW-3-x', key: 'FW-3', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	const exec = 'docker compose -f /work/fw/.dev-factory/compose.fw.yml -p df-fw-3 exec -T fw /opt/esp/entrypoint.sh';
	allowed(
		`${exec} bash -c 'mkdir -p .dev-factory/fw && timeout 600 pytest test/pytest_boot.py --target qemu -s --junitxml=.dev-factory/fw/boot.xml 2>&1 | tee .dev-factory/fw/boot.log; exit \${PIPESTATUS[0]}'`,
		fw,
	);
	allowed(`${exec} idf.py build 2>&1 | tee .dev-factory/fw/build.log`, fw);
	// the compose file itself, and the protected QA records, stay out of reach
	denied(`${exec} cat /etc/hosts > /work/fw/.dev-factory/compose.fw.yml`, fw);
	denied(`${exec} bash -c 'pytest x --target qemu | tee .dev-factory/qa/boot.log'`, fw);
	denied(`cp x.yml .dev-factory/compose.fw.yml`, fw);
	denied(`${exec} idf.py flash`, fw, 'flasher');
});

// The commands the environment skill gives a builder for qemu and wokwi pass the guard; a Wokwi run any other way does not, as only the
// runner passes the token and logs the minutes it spends, and a QEMU on this machine is not the pinned one.
test('the documented qemu and wokwi commands pass for the builder; wokwi-cli outside the runner and a host QEMU do not', () => {
	const fw = { role: 'builder', branch: 'task/FW-3-x', key: 'FW-3', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	const exec = 'docker compose -f /work/fw/.dev-factory/compose.fw.yml -p df-fw-3 exec -T fw /opt/esp/entrypoint.sh';
	const runner = new URL('../scripts/wokwi-run.mjs', import.meta.url).pathname;
	allowed(
		`${exec} bash -c 'mkdir -p .dev-factory/fw && timeout 600 pytest test/pytest_boot.py --embedded-services idf,qemu --target esp32s3 -s --junitxml=.dev-factory/fw/boot.xml 2>&1 | tee .dev-factory/fw/boot.log; exit \${PIPESTATUS[0]}'`,
		fw,
	);
	allowed(
		`node "${runner}" run --worktree /work/fw -- wokwi-cli --timeout 30000 --expect-text 'app ready' --serial-log-file /project/.dev-factory/fw/boot.log`,
		fw,
	);
	allowed(`node "${runner}" run --worktree /work/fw -- pytest test/pytest_ui.py --embedded-services idf,wokwi`, fw);
	allowed(`node "${runner}" minutes`, fw);
	allowed('cat firmware/cyd/wokwi.toml && grep -rn wokwi-cli docs', fw);
	for (const c of [
		`${exec} wokwi-cli --timeout 30000`,
		`docker compose -p df-fw-3 exec -T fw bash -c 'cd firmware && wokwi-cli .'`,
		`${exec} pytest test/pytest_ui.py --embedded-services idf,wokwi`,
		`${exec} idf.py wokwi`,
		'wokwi-cli firmware/cyd',
		'timeout 60 wokwi-cli .',
	])
		denied(c, fw, 'wokwi-run.mjs');
	denied('qemu-system-xtensa -nographic -machine esp32s3', fw, 'toolchain container');
	allowed(`${exec} qemu-system-xtensa --version`, fw);
});

// The firmware review checklist (skills/review/firmware.md) tells the reviewer to read the pinned IDF version and grep the sdkconfig
// files; both must pass the reviewer's read-only shell, as must recording the axis.
test('the commands the firmware review checklist gives the reviewer pass its guard', async () => {
	const { PLUGIN_ROOT } = await import('../scripts/plugin-root.mjs');
	const reviewer = { role: 'reviewer', branch: 'task/FW-3-x', key: 'FW-3', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	allowed(`node "${PLUGIN_ROOT}/scripts/config.mjs" get environment.idf.version`, reviewer);
	allowed('grep -n "CONFIG_SPIRAM\\|CONFIG_ESP_CONSOLE\\|CONFIG_TINYUSB\\|CONFIG_ESP_TASK_WDT" /work/fw/sdkconfig*', reviewer);
	allowed('cd /work/fw && git diff origin/main...HEAD -- firmware/main/app_main.c', reviewer);
	allowed(
		`node "${PLUGIN_ROOT}/bin/qa.mjs" review record --worktree /work/fw --axis firmware --head abc1234 --summary "Checked the watchdog and ISR rules against IDF v5.4.1 on esp32s3" --findings '[]'`,
		reviewer,
	);
	const checklist = fs.readFileSync(new URL('../skills/review/firmware.md', import.meta.url), 'utf8');
	assert.ok(checklist.includes('scripts/config.mjs" get environment.idf.version'));
	assert.ok(checklist.includes('grep -n "CONFIG_SPIRAM\\|CONFIG_ESP_CONSOLE\\|CONFIG_TINYUSB\\|CONFIG_ESP_TASK_WDT" <worktree>/sdkconfig*'));
});

// ---- serial ports: the flasher's alone, while it holds the board's lock ----
const SERIAL = [
	// esptool talks to a chip with any sub-command but the offline ones, with or without --port (without it, it scans every port)
	'esptool.py --port /dev/cu.usbmodem1101 chip_id',
	'esptool.py read_mac',
	'esptool --chip esp32s3 flash_id',
	'python -m esptool -p /dev/ttyUSB0 read_flash 0 0x1000 dump.bin',
	'esptool.py --chip esp32s3 run',
	'espefuse.py summary',
	'python3 -m espefuse --port /dev/ttyACM0 dump',
	'idf.py -p /dev/cu.usbmodem1101 monitor',
	'timeout 30 idf.py monitor',
	'idf.py coredump-info',
	'idf.py openocd',
	'espcoredump.py info_corefile build/app.elf',
	'python -m esp_idf_monitor --port /dev/ttyUSB0 build/app.elf',
	'esp_rfc2217_server.py -p 4000 /dev/cu.usbmodem1101',
	'pio device list',
	'timeout 20 pio device monitor',
	'pio run -e cyd -t monitor',
	'python -m serial.tools.miniterm /dev/ttyUSB0 115200',
	'python3 -m serial.tools.list_ports -v',
	'picocom -b 115200 /dev/ttyUSB0',
	'minicom -D /dev/ttyACM0',
	'tio /dev/cu.usbmodem1101',
	'cu -l /dev/cu.usbserial-1 -s 115200',
	'screen /dev/cu.usbmodem1101 115200',
	'cat /dev/cu.usbmodem1101',
	'cat /dev/tty.usbserial-0001',
	'head -c 100 /dev/ttyUSB0',
	'stty -f /dev/cu.usbmodem1101 115200',
	'stty -F /dev/ttyUSB0 raw',
	'echo reset > /dev/ttyACM0',
	'cat < /dev/cu.usbmodem1101',
	'timeout 600 pytest test/pytest_link.py --target esp32s3 --port /dev/cu.usbmodem1101',
	'pytest test --embedded-services esp,idf --target esp32s3',
	'openocd -f board/esp32s3-builtin.cfg',
];
const NOT_SERIAL = [
	'esptool.py image_info build/app.bin',
	'esptool.py --chip esp32s3 merge_bin -o build/merged.bin @build/flash_args',
	'esptool.py elf2image build/app.elf',
	'esptool.py version',
	'esptool.py --help',
	'espefuse.py --virt summary',
	'idf.py build',
	'idf.py -p /dev/ttyUSB0 build',
	'timeout 20 idf.py qemu monitor',
	'idf.py coredump-info --core .dev-factory/fw/link.b64 --core-format b64',
	'esp-coredump info_corefile -c .dev-factory/fw/link.b64 -t b64 build/app.elf',
	'ls /dev/cu.*',
	'ls -l /dev/ttyUSB0',
	'pytest test --target linux',
	'pytest test --embedded-services idf,qemu --target esp32s3',
	'pio run -e cyd',
	'pio device monitor --port socket://localhost:4000',
	'screen -ls',
	'echo done > /dev/null',
	'grep -r /dev/ttyUSB0 docs',
];

test('every command that opens a serial port or talks to a chip is found; offline tools and simulators are not', () => {
	const inv = (c) => {
		const [cmd, ...args] = c.split(/\s+/);
		return { cmd, args };
	};
	for (const c of SERIAL) assert.equal(opensSerial(inv(c), c), true, c);
	for (const c of NOT_SERIAL.filter((c) => !c.startsWith('grep'))) assert.equal(opensSerial(inv(c), c), false, c);
});

test('a serial port is refused to every role but the flasher holding the board lock, and the flasher without it is refused', () => {
	for (const c of SERIAL) {
		for (const role of ROLES.filter((r) => r !== 'flasher')) {
			const r = run(c, { role, boardLock: 'b1' });
			assert.equal(r.deny, true, `${role}: ${c}`);
		}
		const r = run(c, { role: 'flasher' });
		assert.equal(r.deny, true, `flasher with no lock: ${c}`);
	}
	// the serial rule itself names the reason for a role whose shell would otherwise allow it
	for (const role of ['builder', 'improver', 'promoter', undefined]) denied('cat /dev/cu.usbmodem1101', { role }, SERIAL_WHY.slice(0, 40));
	for (const role of ['builder', 'reviewer', 'debugger']) denied('esptool.py read_mac', { role }, SERIAL_WHY.slice(0, 40));
	// holding the lock lifts the serial rule for the flasher alone (its own shell still runs the board only through flasher.mjs)
	assert.equal(
		run('esptool.py --port /dev/cu.usbmodem1101 chip_id', { role: 'flasher', boardLock: 'b1' }).reason?.includes(SERIAL_WHY.slice(0, 40)) ??
			false,
		false,
	);
	// (a monitor with no timeout is refused by its own rule, whatever port it names)
	for (const c of NOT_SERIAL.filter((x) => !x.includes('device monitor'))) allowed(c, { role: 'builder' });
});

test('in the toolchain container a serial command is the same command', () => {
	const exec = 'docker compose -f /w/.dev-factory/compose.fw.yml -p df-app-1 exec -T fw /opt/esp/entrypoint.sh';
	for (const role of ROLES.filter((r) => r !== 'flasher')) {
		denied(`${exec} esptool.py --port /dev/ttyUSB0 chip_id`, { role }, 'serial port');
		denied(`${exec} python -m serial.tools.miniterm /dev/ttyUSB0`, { role }, 'serial port');
	}
	allowed(`${exec} esptool.py image_info build/app.bin`, { role: 'builder' });
});

// The flasher's shell is read-only plus the board through flasher.mjs and its own QA run: exactly what agents/factory-flasher.md tells
// it to type, and nothing that opens a port directly, even with the lock.
test('the commands the flasher agent is told to run pass its guard; the board any other way, or without the lock, does not', async () => {
	const { PLUGIN_ROOT } = await import('../scripts/plugin-root.mjs');
	const w = '/work/fw';
	const flasher = {
		role: 'flasher',
		branch: 'task/FW-3-x',
		key: 'FW-3',
		containerOnly: true,
		service: 'fw',
		cwd: '/sched',
		boardLock: { id: 's3-1' },
	};
	const fl = `node "${PLUGIN_ROOT}/scripts/flasher.mjs"`;
	const qa = `node "${PLUGIN_ROOT}/bin/qa.mjs"`;
	for (const c of [
		`${fl} case --worktree ${w} --case link.fw --test test/pytest_link.py --app firmware`,
		`${fl} flash --worktree ${w} --app .`,
		`${fl} verdict --worktree ${w}`,
		`${fl} status --worktree ${w}`,
		`${fl} block --worktree ${w} --reason "hil walk: link.spec is not a .fw.md case"`,
		`node "${PLUGIN_ROOT}/scripts/boards.mjs" held --worktree ${w}`,
		`${qa} start --worktree ${w} --key FW-3 --profile firmware --lane hil`,
		`${qa} record --worktree ${w} --run 2 --case link.fw --status pass --assertion "app: ready seen after boot" --serial ${w}/.dev-factory/fw/link.fw.log --exit-code 0 --junit ${w}/.dev-factory/fw/link.fw.xml`,
		`${qa} done --worktree ${w} --run 2`,
		`cd ${w} && ls .devfactory/qa/cases/FW-3/`,
		`cat ${w}/.devfactory/qa/cases/FW-3/link.fw.md`,
		`grep -n "Guru Meditation" ${w}/.dev-factory/fw/link.fw.log`,
	])
		allowed(c, flasher);
	// the agent file names these commands
	const agent = fs.readFileSync(new URL('../agents/factory-flasher.md', import.meta.url), 'utf8');
	for (const sub of ['case', 'flash', 'verdict', 'block']) assert.ok(agent.includes(`scripts/flasher.mjs" ${sub} --worktree <worktree>`), sub);
	assert.ok(agent.includes('bin/qa.mjs" start --worktree <worktree> --key <KEY> --profile firmware --lane hil'));
	// the board directly, a write, a build, the bench's writers: refused, lock or not
	for (const c of [
		'esptool.py --port /dev/cu.usbmodem1101 write_flash @flash_args',
		'timeout 600 pytest test/pytest_link.py --target esp32s3 --port /dev/cu.usbmodem1101',
		'cat /dev/cu.usbmodem1101',
		`${fl} case --worktree ${w} --case link.fw --test x > ${w}/notes.txt`,
		'docker compose -p df-fw-3 exec -T fw idf.py build',
		`node "${PLUGIN_ROOT}/scripts/boards.mjs" release --worktree ${w}`,
		'git commit -am fix',
	])
		denied(c, flasher);
	// flasher.mjs runs the board for the flasher only; every other role may read its status and judge a capture
	for (const role of ['builder', 'reviewer', 'debugger', 'improver', 'promoter']) {
		denied(`${fl} case --worktree ${w} --case link.fw --test test/pytest_link.py`, { role, cwd: w }, 'flasher');
		denied(`${fl} flash --worktree ${w}`, { role, cwd: w });
	}
	allowed(`${fl} status --worktree ${w}`, { role: 'builder', cwd: w });
	allowed(`${fl} judge --worktree ${w} --case link.fw --log ${w}/.dev-factory/fw/link.fw.log --exit-code 0`, { role: 'builder', cwd: w });
});

// The debugger decodes a crash in the toolchain container: addr2line over the ELF and a stored core dump file, never the chip's flash.
test('the debugger may decode a panic and a stored core dump in the container, read-only; nothing that reads a chip', () => {
	const dbg = { role: 'debugger', branch: 'task/FW-3-x', key: 'FW-3', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	const exec = 'docker compose -f /work/fw/.dev-factory/compose.fw.yml -p df-fw-3 exec -T fw /opt/esp/entrypoint.sh';
	for (const c of [
		`${exec} xtensa-esp32s3-elf-addr2line -pfiaC -e firmware/build/app.elf 0x400d1234 0x40081a2c`,
		`${exec} xtensa-esp32-elf-addr2line -pfiaC -e build/app.elf 0x400d1234`,
		`${exec} riscv32-esp-elf-addr2line -pfiaC -e build/app.elf 0x42001234`,
		`${exec} idf.py -C firmware coredump-info --core .dev-factory/fw/link.b64 --core-format b64`,
		`${exec} esp-coredump info_corefile -c .dev-factory/fw/link.b64 -t b64 firmware/build/app.elf`,
		`${exec} python -m esp_coredump info_corefile --core .dev-factory/fw/link.elf --core-format elf build/app.elf`,
	])
		allowed(c, dbg);
	for (const c of [
		// from the chip, not a file
		`${exec} idf.py coredump-info`,
		`${exec} espcoredump.py info_corefile build/app.elf`,
		// writes, other sub-commands, other inputs
		`${exec} esp-coredump dbg_corefile -c .dev-factory/fw/link.b64 build/app.elf`,
		`${exec} xtensa-esp32s3-elf-addr2line -e build/app.elf 0x400d1234 > .dev-factory/fw/bt.txt`,
		`${exec} xtensa-esp32s3-elf-addr2line -e build/app.bin 0x400d1234`,
		`${exec} xtensa-esp32s3-elf-addr2line -e build/app.elf @addresses.txt`,
		`${exec} idf.py coredump-info --core x.b64 --core-format zip`,
		'xtensa-esp32s3-elf-addr2line -pfiaC -e build/app.elf 0x400d1234',
	])
		denied(c, dbg);
	// the reviewer is not given the decoder: a review reads the diff, it does not diagnose
	denied(`${exec} xtensa-esp32s3-elf-addr2line -pfiaC -e build/app.elf 0x400d1234`, { ...dbg, role: 'reviewer' });
	// the commands the diagnose skill gives pass, with the exec in front
	const skill = fs.readFileSync(new URL('../skills/diagnose/SKILL.md', import.meta.url), 'utf8');
	for (const m of skill.matchAll(/`<exec> ([^`]+)`/g))
		allowed(
			`${exec} ${m[1]
				.replace(/<dir>/g, 'firmware')
				.replace(/<app>/g, 'app')
				.replace(/<slug>/g, 'link')}`,
			dbg,
		);
});

// The pin-map linter and the hardware checklist's kicad-cli commands (skills/review/firmware.md, skills/review/hardware.md) must pass
// the reviewer's read-only shell, with every report going to the run's scratch folder and nothing written anywhere else.
test('the pin-lint and kicad-cli commands the review checklists give pass the reviewer guard, and only those', async () => {
	const { PLUGIN_ROOT } = await import('../scripts/plugin-root.mjs');
	const reviewer = { role: 'reviewer', branch: 'task/FW-3-x', key: 'FW-3', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	const lint = `node "${PLUGIN_ROOT}/scripts/pin-lint.mjs"`;
	for (const c of [
		`${lint} --worktree /work/fw`,
		`${lint} --worktree /work/fw --header firmware/main/include/io.h --chip esp32s3`,
		`${lint} --worktree /work/fw --netlist .dev-factory/fw/main.net --chip esp32s3 --psram octal --wifi --usb`,
		'kicad-cli version',
		'cd /work/fw && mkdir -p .dev-factory/fw',
		'cd /work/fw && kicad-cli sch erc --format json --severity-error --output .dev-factory/fw/main.erc.json hw/main/main.kicad_sch',
		'cd /work/fw && kicad-cli pcb drc --format json --severity-error --schematic-parity --output .dev-factory/fw/main.drc.json hw/main/main.kicad_pcb',
		'cd /work/fw && kicad-cli pcb drc --format json --severity-warning -o .dev-factory/fw/main.drc-warn.json hw/main/main.kicad_pcb',
		'cd /work/fw && kicad-cli sch export netlist --format kicadsexpr --output .dev-factory/fw/main.net hw/main/main.kicad_sch',
		'cd /work/fw && git diff --name-only origin/main...HEAD -- "*.kicad_*"',
	])
		allowed(c, reviewer);
	for (const c of [
		// no --output: kicad-cli writes the report beside the input, in the worktree
		'kicad-cli sch erc --format json --severity-error hw/main/main.kicad_sch',
		'kicad-cli sch erc --format json --output hw/main/erc.json hw/main/main.kicad_sch',
		'kicad-cli sch erc --format json --output .dev-factory/review/erc.json hw/main/main.kicad_sch',
		'kicad-cli sch erc --format json --output .dev-factory/fw/../run.json hw/main/main.kicad_sch',
		'kicad-cli sch erc --format json --output /tmp/erc.json hw/main/main.kicad_sch',
		'kicad-cli sch erc --format json --output .dev-factory/fw/a.json --output hw/b.json hw/main/main.kicad_sch',
		'kicad-cli pcb drc --save-board --refill-zones --output .dev-factory/fw/drc.json hw/main/main.kicad_pcb',
		'kicad-cli pcb drc --output .dev-factory/fw/drc.json hw/main/main.kicad_sch',
		'kicad-cli pcb export gerbers --output .dev-factory/fw/gerbers hw/main/main.kicad_pcb',
		'kicad-cli sch export netlist --format spice --output .dev-factory/fw/main.cir hw/main/main.kicad_sch',
		'kicad-cli sch erc --output .dev-factory/fw/erc.json hw/main/main.kicad_sch > hw/out.txt',
		'mkdir -p .dev-factory/review',
		'mkdir -p hw/out',
		`${lint} --worktree /work/fw > .dev-factory/fw/pins.json`,
		`${lint} --worktree $(pwd)`,
		`${lint} --worktree /work/fw --write x`,
		'node /work/fw/scripts/pin-lint.mjs --worktree /work/fw',
	])
		denied(c, reviewer);
	const firmware = fs.readFileSync(new URL('../skills/review/firmware.md', import.meta.url), 'utf8');
	assert.ok(firmware.includes('node "${CLAUDE_PLUGIN_ROOT}/scripts/pin-lint.mjs" --worktree <worktree>'));
	const hardware = fs.readFileSync(new URL('../skills/review/hardware.md', import.meta.url), 'utf8');
	for (const t of [
		'kicad-cli sch erc --format json --severity-error --output .dev-factory/fw/<name>.erc.json <path>.kicad_sch',
		'kicad-cli pcb drc --format json --severity-error --output .dev-factory/fw/<name>.drc.json <path>.kicad_pcb',
		'kicad-cli sch export netlist --format kicadsexpr --output .dev-factory/fw/<name>.net <path>.kicad_sch',
		'node "${CLAUDE_PLUGIN_ROOT}/scripts/pin-lint.mjs" --worktree <worktree> --netlist .dev-factory/fw/<name>.net',
		'mkdir -p .dev-factory/fw',
		'kicad-cli version',
	])
		assert.ok(hardware.includes(t), t);
	// each command exactly as the checklists write it, with the placeholders filled in
	const fill = (t) =>
		t
			.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, PLUGIN_ROOT)
			.replace(/<worktree>/g, '/work/fw')
			.replace(/<name>/g, 'main')
			.replace(/<path>/g, 'hw/main/main');
	for (const line of `${firmware}\n${hardware}`.split('\n'))
		for (const [, cmd] of line.matchAll(/`((?:cd <worktree> && )?(?:kicad-cli|mkdir|node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/pin-lint)[^`]*)`/g))
			allowed(fill(cmd), reviewer);
});

// A mixed repository (environment.firmware): each firmware project has its own toolchain service, fw-<folder slug>, in the one
// compose.fw.yml. The exec forms the skills and agent files give for each project pass the guard for the builder, the reviewer and
// the debugger; host firmware builds and tests are refused, and with type none the server's own tests stay on the host.
const MIXED_FW = [
	{ dir: 'firmware/main-dfr1154', service: 'fw-firmware-main-dfr1154' },
	{ dir: 'firmware/screen-cyd', service: 'fw-firmware-screen-cyd' },
];
const mixedCtx = (role, more = {}) => ({
	role,
	branch: 'task/DEV-3-x',
	key: 'DEV-3',
	containerOnly: false,
	service: 'app',
	firmwareProjects: MIXED_FW,
	cwd: '/work/dev',
	root: '/work/dev',
	...more,
});
const execOf = (service, idf) =>
	`docker compose -f /work/dev/.dev-factory/compose.fw.yml -p df-dev-3 exec -T ${service}${idf ? ' /opt/esp/entrypoint.sh' : ''}`;
const MAIN = execOf('fw-firmware-main-dfr1154', true);
const CYD = execOf('fw-firmware-screen-cyd', false);

test('mixed firmware: the per-project exec forms pass for the builder; host firmware is refused, host server tests are not', () => {
	const b = mixedCtx('builder');
	allowed(`${MAIN} idf.py -C firmware/main-dfr1154 build 2>&1 | tee .dev-factory/fw/main-build.log`, b);
	allowed(`${CYD} pio run -d firmware/screen-cyd -e cyd`, b);
	allowed(`${CYD} pio test -d firmware/screen-cyd -e native`, b);
	allowed(
		`${MAIN} bash -c 'mkdir -p .dev-factory/fw && timeout 600 pytest firmware/main-dfr1154/test_apps --target linux -s --junitxml=.dev-factory/fw/link.xml 2>&1 | tee .dev-factory/fw/link.log; exit \${PIPESTATUS[0]}'`,
		b,
	);
	allowed(`${MAIN} idf.py -C firmware/main-dfr1154 size --format raw --diff firmware/main-dfr1154/build-base > .dev-factory/fw/main.size`, b);
	// the server's tests on the host, where type none runs them
	allowed('pnpm --filter server test', b);
	allowed('cd server && pnpm test', b);
	allowed('npx jest server/test', b);
	allowed('pytest server/tests', b);
	// firmware on the host: the toolchain the person exported, not the project's pinned one
	for (const c of [
		'idf.py -C firmware/main-dfr1154 build',
		'pio run -d firmware/screen-cyd',
		'pytest firmware/main-dfr1154/test_apps --target linux',
		'python3 -m pytest --embedded-services idf,qemu',
		'ctest --test-dir firmware/main-dfr1154/build',
	])
		denied(c, b, 'fw-firmware-main-dfr1154 for firmware/main-dfr1154');
	denied('pytest', mixedCtx('builder', { cwd: '/work/dev/firmware/screen-cyd' }), 'toolchain container of their firmware project');
	// flashing stays refused in any service
	denied(`${MAIN} idf.py -C firmware/main-dfr1154 flash`, b, 'flasher');
	// reading the execs, and a Wokwi project run through the runner
	allowed('cat .dev-factory/env.json', b);
	const runner = new URL('../scripts/wokwi-run.mjs', import.meta.url).pathname;
	allowed(`node "${runner}" run --worktree /work/dev --project firmware/screen-cyd -- wokwi-cli --timeout 30000 --expect-text 'ready'`, b);
	denied(`${CYD} wokwi-cli --timeout 30000`, b, 'wokwi-run.mjs');
});

test('mixed firmware with a compose stack: host tests are refused as before, and host firmware names the project services', () => {
	const b = mixedCtx('builder', { containerOnly: true, service: 'api' });
	denied('pnpm test', b, 'docker compose exec ... api');
	denied('idf.py -C firmware/main-dfr1154 build', b, 'fw-firmware-screen-cyd for firmware/screen-cyd');
	allowed(`${MAIN} idf.py -C firmware/main-dfr1154 build`, b);
	allowed('docker compose -p df-dev-3 exec -T api pnpm test', b);
});

test('mixed firmware: the reviewer and the debugger run builds and host tests in each project service', () => {
	for (const role of ['reviewer', 'debugger']) {
		const r = mixedCtx(role);
		allowed(`cd /work/dev && ${MAIN} idf.py -C firmware/main-dfr1154 build`, r);
		allowed(`${CYD} pio run -d firmware/screen-cyd -e cyd`, r);
		allowed(`${CYD} pio test -d firmware/screen-cyd -e native`, r);
		allowed(`${MAIN} pytest firmware/main-dfr1154/test_apps --target linux`, r);
		allowed(`${MAIN} ctest --test-dir firmware/main-dfr1154/build/test --output-on-failure`, r);
		denied(`${CYD} pio run -d firmware/screen-cyd -t upload`, r);
		denied(`${MAIN} idf.py -C firmware/main-dfr1154 flash`, r);
	}
	const d = mixedCtx('debugger');
	allowed(`${MAIN} xtensa-esp32s3-elf-addr2line -pfiaC -e firmware/main-dfr1154/build/app.elf 0x40375a2c 0x4200d1e4`, d);
	// the reviewer reads the projects from the settings
	return import('../scripts/plugin-root.mjs').then(({ PLUGIN_ROOT }) => {
		allowed(`node "${PLUGIN_ROOT}/scripts/config.mjs" get environment.firmware`, mixedCtx('reviewer'));
	});
});
