import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../scripts/guard-lib.mjs';
import { EFUSE_WHY, FLASH_WHY, MONITOR_WHY, SECURE_WHY, SIGNING_WHY, classify, enablesSecurity } from '../scripts/firmware-guard.mjs';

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

test('read-only eFuse and secure tools that only print stay allowed', () => {
	for (const c of [
		'espefuse.py --port /dev/ttyUSB0 summary',
		'espefuse summary --format json',
		'espefuse.py dump',
		'espsecure.py verify_signature --version 2 --keyfile pub.pem app.bin',
		'idf.py efuse-summary',
		'grep -r burn_efuse docs',
		'cat notes/espefuse-burn.md',
	])
		allowed(c);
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
	assert.equal(run('idf.py flash', { role: 'flasher', boardLock: 'b1', cwd: os.tmpdir() }).deny, false);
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
	for (const c of [
		'timeout 30 idf.py monitor',
		'timeout -k 5 30 pio device monitor',
		'gtimeout 30 idf.py -p /dev/ttyUSB0 monitor',
		'timeout 20 idf.py qemu monitor',
	])
		allowed(c);
});

test('the flasher holding a lock is refused a build that enables Secure Boot or Flash Encryption', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-guard-'));
	const flasher = { role: 'flasher', boardLock: 'b1', cwd: dir };
	fs.writeFileSync(path.join(dir, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\n# CONFIG_SECURE_BOOT is not set\n');
	allowed('idf.py flash', flasher);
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
	allowed('esptool.py write_flash 0x10000 build/app.bin', flasher);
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
	for (const c of [`${idf} timeout 30 idf.py monitor`, `timeout 30 ${idf} idf.py monitor`, `${pio} timeout -k 5 20 pio device monitor`]) allowed(c);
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
