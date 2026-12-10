import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkPlan } from '../scripts/device-plan.mjs';
import {
	CHIPS,
	chipOf,
	chipOfBoard,
	componentValue,
	contextOfSdkconfig,
	lint,
	lintPins,
	looksLikePin,
	parseArgs,
	parseSdkconfig,
	parseSexpr,
	readHeader,
	readNetlist,
	readPinmux,
	readPlatformio,
} from '../scripts/pin-lint.mjs';

// The pin-map linter: Espressif's pin rules for the ESP32, ESP32-S3 and ESP32-C3 over a device plan's pinmux, PlatformIO -D pin
// flags, pin headers and a KiCad netlist. Each rule is seen to fire on the one pin it is about and to stay quiet on a free pin.
const ROOT = path.resolve(import.meta.dirname, '..');
const FIX = path.join(ROOT, 'test/fixtures/pins');
const SCRIPT = path.join(ROOT, 'scripts/pin-lint.mjs');
const EXAMPLE = path.join(ROOT, 'examples/firmware/docs/device');
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pin-lint-'));

const pin = (gpio, extra = {}) => ({
	gpio,
	name: `sig${gpio}`,
	function: 'GPIO',
	direction: 'out',
	pull: 'none',
	notes: '',
	file: 'pinmux.yaml',
	kind: 'pinmux',
	scope: '',
	...extra,
});
const define = (gpio, name, extra = {}) => ({
	gpio,
	name,
	function: '',
	direction: null,
	pull: null,
	notes: '',
	file: 'pins.h',
	kind: 'define',
	scope: '',
	...extra,
});
const rules = (findings) => findings.map((f) => `${f.rule}:${f.pin}:${f.severity}`).sort();

test('the chip data keeps the facts of the firmware review checklist', () => {
	assert.deepEqual(CHIPS.esp32.straps, [0, 2, 5, 12, 15]);
	assert.deepEqual(CHIPS.esp32.flash, [6, 7, 8, 9, 10, 11]);
	assert.deepEqual(CHIPS.esp32.quadPsram, [16, 17]);
	assert.deepEqual(CHIPS.esp32.inputOnly, [34, 35, 36, 37, 38, 39]);
	assert.equal(CHIPS.esp32.adc2Wifi, 'High');
	for (const n of [20, 24, 28, 29, 30, 31, 40]) assert.ok(!CHIPS.esp32.gpios.includes(n), `ESP32 GPIO${n}`);
	assert.deepEqual(CHIPS.esp32s3.straps, [0, 3, 45, 46]);
	assert.deepEqual(CHIPS.esp32s3.flash, [26, 27, 28, 29, 30, 31, 32]);
	assert.deepEqual(CHIPS.esp32s3.octal, [33, 34, 35, 36, 37]);
	assert.deepEqual(CHIPS.esp32s3.usb, [19, 20]);
	assert.deepEqual(CHIPS.esp32s3.adc1, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	assert.deepEqual(CHIPS.esp32s3.adc2, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
	for (const n of [22, 23, 24, 25, 49]) assert.ok(!CHIPS.esp32s3.gpios.includes(n), `S3 GPIO${n}`);
	assert.deepEqual(CHIPS.esp32c3.straps, [2, 8, 9]);
	assert.deepEqual(CHIPS.esp32c3.flash, [12, 13, 14, 15, 16, 17]);
	assert.deepEqual(CHIPS.esp32c3.usb, [18, 19]);
	assert.equal(CHIPS.esp32c3.gpios.length, 22);
	// the same pins are named in skills/review/firmware.md, which a reviewer applies by hand
	const checklist = fs.readFileSync(path.join(ROOT, 'skills/review/firmware.md'), 'utf8');
	for (const t of [
		'ESP32: GPIO0, 2, 5, 12 and 15',
		'ESP32-S3: GPIO0, 3, 45 and 46',
		'ESP32-C3: GPIO2, 8 and 9',
		'ESP32 GPIO6 to 11',
		'ESP32-S3 GPIO33 to 37',
	])
		assert.ok(checklist.includes(t), t);
});

test('chips are read from target names, module names and PlatformIO boards; others have no rules', () => {
	assert.equal(chipOf('esp32s3'), 'esp32s3');
	assert.equal(chipOf('ESP32-S3-WROOM-1-N16R8'), 'esp32s3');
	assert.equal(chipOf('ESP32-WROOM-32E'), 'esp32');
	assert.equal(chipOf('esp32c3'), 'esp32c3');
	assert.equal(chipOf('esp32c6'), null);
	assert.equal(chipOf('esp32s2'), null);
	assert.equal(chipOfBoard('esp32-s3-devkitc-1'), 'esp32s3');
	assert.equal(chipOfBoard('esp32dev'), 'esp32');
	assert.equal(chipOfBoard('esp32-c3-devkitm-1'), 'esp32c3');
	assert.equal(chipOfBoard('esp32-c6-devkitc-1'), null);
	assert.equal(chipOfBoard('uno'), null);
});

test('each rule fires on its pin, for the pinmux whose direction and pull are known', () => {
	const s3 = { chip: 'esp32s3', psram: 'octal', wifi: true, usb: true };
	assert.deepEqual(rules(lintPins([pin(0)], s3)), ['strap:0:High']);
	assert.deepEqual(rules(lintPins([pin(46, { direction: 'in', pull: 'up' })], s3)), ['strap:46:High'], 'a pull on a strap');
	assert.deepEqual(rules(lintPins([pin(3, { direction: 'in' })], s3)), ['strap:3:Low'], 'an input with no pull');
	assert.deepEqual(rules(lintPins([pin(0, { notes: 'held high by R5; the boot level stays right' })], s3)), ['strap:0:Low'], 'acknowledged');
	assert.deepEqual(rules(lintPins([pin(30)], s3)), ['flash-pins:30:High']);
	assert.deepEqual(rules(lintPins([pin(33)], s3)), ['octal-psram:33:High']);
	assert.deepEqual(rules(lintPins([pin(33)], { ...s3, psram: 'quad' })), [], 'quad PSRAM leaves 33-37');
	assert.deepEqual(rules(lintPins([pin(20)], s3)), ['usb-pins:20:High']);
	assert.deepEqual(rules(lintPins([pin(20)], { ...s3, usb: undefined })), ['usb-pins:20:Low'], 'gives up USB');
	assert.deepEqual(rules(lintPins([pin(19, { function: 'USB_D-' })], s3)), [], 'the USB itself');
	assert.deepEqual(rules(lintPins([pin(23)], s3)), ['gpio-missing:23:High']);
	assert.deepEqual(rules(lintPins([pin(14, { direction: 'analog' })], s3)), ['adc2-wifi:14:Medium']);
	assert.deepEqual(rules(lintPins([pin(14, { direction: 'analog' })], { ...s3, wifi: undefined })), [], 'no Wi-Fi');
	assert.deepEqual(rules(lintPins([pin(4, { direction: 'analog' })], s3)), [], 'ADC1');
	assert.deepEqual(rules(lintPins([pin(4), pin(4, { name: 'other' })], s3)), ['duplicate:4:High']);
	assert.deepEqual(rules(lintPins([pin(1), pin(2), pin(21), pin(48)], s3)), [], 'free pins');

	const esp32 = { chip: 'esp32', psram: 'quad', wifi: true };
	assert.deepEqual(rules(lintPins([pin(12)], esp32)), ['strap:12:High']);
	assert.deepEqual(rules(lintPins([pin(7)], esp32)), ['flash-pins:7:High']);
	assert.deepEqual(rules(lintPins([pin(16)], esp32)), ['psram-pins:16:High']);
	assert.deepEqual(rules(lintPins([pin(16)], { chip: 'esp32' })), [], 'no PSRAM');
	assert.deepEqual(rules(lintPins([pin(36)], esp32)), ['input-only:36:High']);
	assert.deepEqual(rules(lintPins([pin(36, { direction: 'in', pull: 'up' })], esp32)), ['input-only:36:High'], 'no internal pulls');
	assert.deepEqual(rules(lintPins([pin(36, { direction: 'in', pull: 'external-up' })], esp32)), []);
	assert.deepEqual(rules(lintPins([pin(25, { direction: 'analog' })], esp32)), ['adc2-wifi:25:High'], 'ADC2 unusable with Wi-Fi');
	assert.deepEqual(rules(lintPins([pin(20)], esp32)), ['gpio-missing:20:High']);

	const c3 = { chip: 'esp32c3', usb: true };
	assert.deepEqual(rules(lintPins([pin(9)], c3)), ['strap:9:High']);
	assert.deepEqual(rules(lintPins([pin(14)], c3)), ['flash-pins:14:High']);
	assert.deepEqual(rules(lintPins([pin(18)], c3)), ['usb-pins:18:High']);
	assert.deepEqual(rules(lintPins([pin(22)], c3)), ['gpio-missing:22:High']);
	assert.deepEqual(rules(lintPins([pin(4), pin(10)], c3)), []);

	// every finding carries what a review finding needs
	const [f] = lintPins([pin(0, { line: 12 })], s3);
	for (const k of ['rule', 'pin', 'severity', 'message', 'fix', 'file', 'line']) assert.ok(f[k] !== undefined, k);
	assert.match(f.message, /strapping/);
});

test('a define, whose direction is unknown, is judged from its name; shared bus signals are no clash', () => {
	const ctx = { chip: 'esp32', wifi: true };
	assert.deepEqual(rules(lintPins([define(0, 'BUTTON_PIN')], ctx)), ['strap:0:Medium']);
	assert.deepEqual(rules(lintPins([define(35, 'STATUS_LED')], ctx)), ['input-only:35:Medium']);
	assert.deepEqual(rules(lintPins([define(35, 'BTN_PIN')], ctx)), []);
	assert.deepEqual(rules(lintPins([define(26, 'VBAT_ADC')], ctx)), ['adc2-wifi:26:High']);
	assert.deepEqual(rules(lintPins([define(23, 'TFT_MOSI'), define(23, 'SD_MOSI')], ctx)), []);
	assert.deepEqual(rules(lintPins([define(23, 'TFT_MOSI'), define(23, 'LED_PIN')], ctx)), ['duplicate:23:High']);
	assert.deepEqual(rules(lintPins([define(23, 'A_PIN', { scope: '1' }), define(23, 'B_PIN', { scope: '2' })], ctx)), [], 'exclusive #if branches');
	assert.deepEqual(
		rules(lintPins([define(23, 'A_PIN', { scope: '1' }), define(23, 'B_PIN', { scope: '1.2' })], ctx)),
		['duplicate:23:High'],
		'nested',
	);
	// an unknown chip: only duplicates are checked
	assert.deepEqual(rules(lintPins([define(0, 'X_PIN'), define(0, 'Y_PIN'), define(99, 'Z_PIN')], {})), ['duplicate:0:High']);
});

test('only names that look like pins are read as GPIOs from a bare number', () => {
	for (const n of ['TFT_MOSI', 'PIN_X', 'BUTTON_PIN', 'I2C_SDA', 'LED', 'LED_BUILTIN', 'UART_TX_PIN', 'TOUCH_IO', 'BTN2', 'TFT_BL', 'GPIO_LED'])
		assert.ok(looksLikePin(n), n);
	for (const n of [
		'PIN_COUNT',
		'SPI_FREQUENCY',
		'LED_COUNT',
		'LED_BRIGHTNESS',
		'BAUD_RATE',
		'USER_SETUP_LOADED',
		'I2C_PORT',
		'TX_BUFFER',
		'TFT_RST_LEVEL',
	])
		assert.ok(!looksLikePin(n), n);
});

test('the bad S3 pinmux flags exactly its mistakes, each on its line', () => {
	const r = lint({ root: ROOT, pinmux: ['test/fixtures/pins/pinmux.bad.yaml'] });
	assert.equal(r.ok, false);
	assert.deepEqual(rules(r.findings), [
		'adc2-wifi:12:Medium',
		'duplicate:4:High',
		'gpio-missing:22:High',
		'octal-psram:35:High',
		'strap:0:High',
		'usb-pins:19:High',
	]);
	const text = fs.readFileSync(path.join(FIX, 'pinmux.bad.yaml'), 'utf8').split('\n');
	for (const f of r.findings) assert.match(text[f.line - 1], new RegExp(`^\\s+${f.pin}:`), `${f.rule} on the line of GPIO ${f.pin}`);
	assert.deepEqual(r.sources, [{ file: 'test/fixtures/pins/pinmux.bad.yaml', kind: 'pinmux', chip: 'esp32s3', pins: 8 }]);
});

test("the device plan example's pinmux files lint clean, and so does its plan check", () => {
	for (const f of ['pinmux.yaml', 'pinmux.display.yaml']) {
		const { ctx, assigns } = readPinmux(fs.readFileSync(path.join(EXAMPLE, f), 'utf8'), f);
		assert.ok(CHIPS[ctx.chip], f);
		assert.deepEqual(lintPins(assigns, ctx), [], f);
	}
	const main = readPinmux(fs.readFileSync(path.join(EXAMPLE, 'pinmux.yaml'), 'utf8')).ctx;
	assert.equal(main.psram, 'octal', 'the N16R8 module has octal PSRAM, so 33-37 are judged');
	const r = lint({ root: path.join(ROOT, 'examples/firmware') });
	assert.equal(r.ok, true, JSON.stringify(r.findings));
	assert.deepEqual(r.findings, []);
	assert.ok(r.sources.some((s) => s.file === 'docs/device/pinmux.yaml'));
	assert.deepEqual(checkPlan(EXAMPLE).summary.pinNotes, []);
});

test('the device plan check refuses a High pin finding and lists the lesser ones', () => {
	const dir = path.join(scratch(), 'device');
	fs.cpSync(EXAMPLE, dir, { recursive: true });
	const p = path.join(dir, 'pinmux.yaml');
	// GPIO 10 (amp_sd, an output) moved to GPIO 46, a strapping pin; button_b on 12 made analog (ADC2 beside Wi-Fi)
	fs.writeFileSync(
		p,
		fs
			.readFileSync(p, 'utf8')
			.replace('  10:\n    function: GPIO\n    signal: amp_sd', '  46:\n    function: GPIO\n    signal: amp_sd')
			.replace('signal: button_b\n    direction: in', 'signal: button_b\n    direction: analog'),
	);
	const r = checkPlan(dir);
	assert.ok(
		r.problems.some((x) => /^pinmux\.yaml: GPIO 46: .*strapping.*\(strap;/.test(x)),
		JSON.stringify(r.problems),
	);
	assert.ok(
		r.summary.pinNotes.some((x) => /Medium: .*ADC2/.test(x)),
		JSON.stringify(r.summary.pinNotes),
	);
});

test('PlatformIO -D pin flags are read per environment, with the chip from the board', () => {
	const r = lint({ root: ROOT, ini: ['test/fixtures/pins/platformio.ini'] });
	assert.deepEqual(rules(r.findings), ['duplicate:21:High', 'flash-pins:6:High', 'strap:12:Medium', 'strap:15:Medium', 'strap:2:Medium']);
	assert.equal(r.sources[0].chip, 'esp32');
	assert.equal(r.sources[0].file, 'test/fixtures/pins/platformio.ini [env:cyd]');
	const [env] = readPlatformio(fs.readFileSync(path.join(FIX, 'platformio.ini'), 'utf8'));
	const names = env.assigns.map((a) => a.name);
	for (const n of ['TFT_MISO', 'TOUCH_CS', 'SD_MOSI', 'BTN_PIN']) assert.ok(names.includes(n), n);
	for (const n of ['TFT_RST', 'SPI_FREQUENCY', 'LED_COUNT', 'USER_SETUP_LOADED']) assert.ok(!names.includes(n), n);
	assert.equal(env.assigns.find((a) => a.name === 'TOUCH_CS').gpio, 33, '-D NAME=VALUE with a space');
	// an octal memory type, PSRAM and the USB CDC console come from the section
	const [s3] = readPlatformio(
		'[env:s3]\nboard = esp32-s3-devkitc-1\nboard_build.arduino.memory_type = qio_opi\nbuild_flags = -DBOARD_HAS_PSRAM -DARDUINO_USB_CDC_ON_BOOT=1 -DLED_PIN=35 -D BTN_PIN=19\n',
	);
	assert.deepEqual(s3.ctx, { chip: 'esp32s3', chipText: 'esp32-s3-devkitc-1', psram: 'octal', usb: true });
	assert.deepEqual(rules(lintPins(s3.assigns, s3.ctx)), ['octal-psram:35:High', 'usb-pins:19:High']);
	// [env] flags reach an [env:x] that has none of its own, or names ${env.build_flags}
	const envs = readPlatformio(
		'[env]\nbuild_flags = -DLED_PIN=2\n[env:a]\nboard = esp32dev\n[env:b]\nboard = esp32dev\nbuild_flags = ${env.build_flags} -DBTN_PIN=4\n',
	);
	assert.deepEqual(
		envs.map((e) => e.assigns.map((a) => a.name)),
		[['LED_PIN'], ['LED_PIN', 'BTN_PIN']],
	);
});

test('pin headers: GPIO_NUM_n and pin-named numbers, the chip and Wi-Fi from the nearest sdkconfig', () => {
	const r = lint({ root: ROOT, header: ['test/fixtures/pins/header/main/include/board_pins.h'] });
	assert.equal(r.sources[0].chip, 'esp32s3');
	assert.deepEqual(rules(r.findings), ['adc2-wifi:11:Medium', 'duplicate:9:High', 'flash-pins:30:High', 'strap:0:Medium']);
	const { assigns } = readHeader(fs.readFileSync(path.join(FIX, 'header/main/include/board_pins.h'), 'utf8'));
	const names = assigns.map((a) => a.name);
	for (const n of ['LED_STATUS', 'BUTTON_PIN', 'I2C_SDA', 'DISPLAY_SDA', 'FLASH_LED', 'BUZZER_PIN', 'FAN_PIN', 'RELAY_PIN'])
		assert.ok(names.includes(n), n);
	for (const n of ['PIN_COUNT', 'BAUD_RATE', 'BOARD_PINS_H']) assert.ok(!names.includes(n), n);
	// --chip only fills in where nothing in the tree says; a header with no sdkconfig near it takes it
	const dir = scratch();
	fs.writeFileSync(path.join(dir, 'pins.h'), '#define LED_PIN 2\n#define ADC_BAT (gpio_num_t)25\n');
	assert.deepEqual(lint({ root: dir }).findings, []);
	assert.match(lint({ root: dir }).notes.join(), /chip is not known/);
	assert.deepEqual(rules(lint({ root: dir, chip: 'esp32', wifi: true }).findings), ['adc2-wifi:25:High', 'strap:2:Medium']);
});

test('sdkconfig gives the chip, octal PSRAM, Wi-Fi and the USB console', () => {
	const cfg = parseSdkconfig(
		'CONFIG_IDF_TARGET="esp32s3"\nCONFIG_SPIRAM=y\nCONFIG_SPIRAM_MODE_OCT=y\nCONFIG_ESP_WIFI_ENABLED=y\n# CONFIG_ESP_CONSOLE_UART_DEFAULT is not set\nCONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y\n',
	);
	assert.deepEqual(contextOfSdkconfig(cfg), { chip: 'esp32s3', psram: 'octal', wifi: true, usb: true });
	assert.deepEqual(contextOfSdkconfig(parseSdkconfig('CONFIG_IDF_TARGET="esp32"\nCONFIG_SPIRAM=y\nCONFIG_ESP32_WIFI_ENABLED=y\n')), {
		chip: 'esp32',
		psram: 'quad',
		wifi: true,
		usb: undefined,
	});
	assert.equal(contextOfSdkconfig(parseSdkconfig('CONFIG_TINYUSB_CDC_ENABLED=y\n')).usb, true);
	assert.equal(contextOfSdkconfig(parseSdkconfig('# CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG is not set\n')).usb, undefined);
});

test('a KiCad netlist: the GPIO nets of the ESP32 part, and the EN network with no capacitor', () => {
	const r = lint({ root: ROOT, netlist: ['test/fixtures/pins/board.bad-en.net'] });
	assert.equal(r.ok, false);
	assert.deepEqual(rules(r.findings), ['en-rc:EN:High', 'strap:0:Medium']);
	assert.match(r.findings.find((f) => f.rule === 'en-rc').message, /no capacitor/);
	const text = fs.readFileSync(path.join(FIX, 'board.bad-en.net'), 'utf8');
	const n = readNetlist(text);
	assert.equal(n.ctx.chip, 'esp32s3');
	assert.deepEqual(
		n.assigns.map((a) => [a.gpio, a.name]),
		[
			[0, 'BOOT'],
			[4, 'LED'],
		],
		'an unconnected pin is not an assignment',
	);
	// a 1 µF capacitor from EN to GND puts it right; a 100 nF one is too short a delay; no pull-up is High
	const good = text
		.replace('(comp (ref "C1")', '(comp (ref "C2") (value "1uF") (libsource (lib "Device") (part "C")))\n    (comp (ref "C1")')
		.replace(
			'(node (ref "R1") (pin "2") (pintype "passive")))',
			'(node (ref "R1") (pin "2") (pintype "passive"))\n      (node (ref "C2") (pin "1")))',
		)
		.replace(
			'(node (ref "SW1") (pin "2") (pintype "passive")))',
			'(node (ref "SW1") (pin "2") (pintype "passive"))\n      (node (ref "C2") (pin "2")))',
		);
	assert.deepEqual(readNetlist(good).findings, []);
	assert.deepEqual(rules(readNetlist(good.replace('(value "1uF")', '(value "100n")')).findings), ['en-rc:EN:Medium']);
	assert.deepEqual(rules(readNetlist(good.replace('(value "10k")', '(value "4k7")')).findings), ['en-rc:EN:Low']);
	assert.deepEqual(rules(readNetlist(good.replace(/\(node \(ref "R1"\) \(pin "2"\) \(pintype "passive"\)\)/, '')).findings), ['en-rc:EN:High']);
	assert.throws(() => readNetlist('(kicad_sch (version 1))'), /not a KiCad netlist/);
});

test('the s-expression reader and component values', () => {
	assert.deepEqual(parseSexpr('(a "b c" (d "e\\"f") g)'), ['a', 'b c', ['d', 'e"f'], 'g']);
	assert.throws(() => parseSexpr('(a (b)'), /unclosed/);
	assert.equal(componentValue('10k'), 10000);
	assert.equal(componentValue('4k7'), 4700);
	assert.equal(componentValue('10 kΩ'), 10000);
	assert.ok(Math.abs(componentValue('1uF') - 1e-6) < 1e-12);
	assert.ok(Math.abs(componentValue('1µ') - 1e-6) < 1e-12);
	assert.ok(Math.abs(componentValue('100n') - 1e-7) < 1e-12);
	assert.equal(componentValue('LED'), null);
});

test('a worktree is searched for pin maps; templates still to fill in are skipped', () => {
	const dir = scratch();
	fs.mkdirSync(path.join(dir, 'docs/device'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'firmware/main'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
	fs.copyFileSync(path.join(ROOT, 'templates/device-plan/pinmux.yaml'), path.join(dir, 'docs/device/pinmux.yaml'));
	fs.writeFileSync(path.join(dir, 'firmware/sdkconfig.defaults'), 'CONFIG_IDF_TARGET="esp32c3"\n');
	fs.writeFileSync(path.join(dir, 'firmware/main/board_pins.h'), '#define LED_PIN 8\n');
	fs.writeFileSync(path.join(dir, 'firmware/main/app.h'), '#define LED_PIN 8\n');
	fs.writeFileSync(path.join(dir, 'node_modules/x/pins.h'), '#define LED_PIN 99\n');
	const r = lint({ root: dir });
	assert.deepEqual(
		r.sources.map((s) => [s.file, s.chip]),
		[['firmware/main/board_pins.h', 'esp32c3']],
	);
	assert.deepEqual(rules(r.findings), ['strap:8:Medium']);
	assert.ok(r.notes.some((n) => /template still to fill in/.test(n)));
	assert.match(lint({ root: scratch() }).notes.join(), /no pin map found/);
});

test('the CLI prints JSON and exits 1 on a High finding, 0 when clean, 3 on bad usage', () => {
	const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
	const bad = run('--worktree', ROOT, '--pinmux', 'test/fixtures/pins/pinmux.bad.yaml');
	assert.equal(bad.status, 1, bad.stderr);
	assert.equal(JSON.parse(bad.stdout).findings.length, 6);
	const header = run('--worktree', ROOT, '--header', 'test/fixtures/pins/header/main/include/board_pins.h');
	assert.equal(header.status, 1);
	const ok = run('--worktree', path.join(ROOT, 'examples/firmware'));
	assert.equal(ok.status, 0, ok.stdout);
	assert.equal(JSON.parse(ok.stdout).ok, true);
	// a Medium finding alone does not fail it
	const dir = scratch();
	fs.writeFileSync(path.join(dir, 'pins.h'), '#define BUTTON_PIN 0\n');
	const medium = run('--worktree', dir, '--chip', 'esp32s3');
	assert.equal(medium.status, 0, medium.stdout);
	assert.equal(JSON.parse(medium.stdout).findings[0].severity, 'Medium');
	for (const args of [['--bogus'], ['--chip', 'esp32c6'], ['--psram', 'big'], ['--pinmux']]) assert.equal(run(...args).status, 3, args.join(' '));
	assert.deepEqual(parseArgs(['--worktree', '/w', '--netlist', 'a.net', '--wifi', '--usb', '--chip', 'esp32s3']), {
		pinmux: [],
		ini: [],
		header: [],
		netlist: ['a.net'],
		root: '/w',
		wifi: true,
		usb: true,
		chip: 'esp32s3',
	});
});
