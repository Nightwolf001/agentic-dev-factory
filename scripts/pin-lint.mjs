// The pin-map linter: Espressif's schematic checklist for the ESP32, ESP32-S3 and ESP32-C3 as rules over a firmware pin map, so a
// strapping pin driven at reset, a pin the flash or PSRAM owns, a USB pin taken from a USB console or an ADC2 read beside Wi-Fi is
// caught before a board resets or never boots. It reads three kinds of pin map, plus a KiCad netlist:
//   - pinmux.yaml / pinmux.<board>.yaml of a device plan (scripts/device-plan.mjs), keyed by GPIO, with direction and pull;
//   - PlatformIO build_flags in platformio.ini (`-DTFT_MOSI=13`, `-D PIN_X=5`), one [env:...] section at a time;
//   - C headers (`#define LED GPIO_NUM_2`, `#define BUTTON_PIN 0`);
//   - a netlist exported by `kicad-cli sch export netlist --format kicadsexpr`: the GPIOs of the ESP32 part, and the EN network.
// The facts are those of skills/review/firmware.md, which a reviewer applies by hand; a pin the data here does not cover is left to
// the reviewer and the datasheet, never guessed. A define is read conservatively: a bare number only under a name that looks like a
// pin (TFT_MOSI, PIN_X, LED_BUILTIN), so a count or a baud rate is not taken for a GPIO.
//
//   pin-lint.mjs --worktree DIR                 lint every pin map found under DIR
//   pin-lint.mjs [--worktree DIR] --pinmux F | --ini F | --header F | --netlist F ...   lint only these (relative to DIR)
//     --sdkconfig F   read the chip, PSRAM, Wi-Fi and USB console from this file for the files given
//     --chip esp32|esp32s3|esp32c3, --psram octal|quad, --wifi, --usb   what to assume where a pin map does not say
//   Prints {"ok","findings","sources","notes"}. Exit 0 with no High finding, 1 with one, 3 on bad usage.
// It only reads: nothing is written anywhere, so a read-only reviewer may run it.
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './device-plan.mjs';
import { isMain } from './is-main.mjs';

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// One entry per chip. gpios: the GPIO numbers the chip has; straps: strapping pins; flash: pins the SPI flash (and on the S3 the
// in-package or module PSRAM) uses; quadPsram: taken while PSRAM is on (the ESP32's WROVER); octal: taken by octal PSRAM or flash;
// usb: D- and D+; inputOnly: no output and no internal pulls; adc1 / adc2: the ADC units' pins; adc2Wifi: how bad an ADC2 read is
// while Wi-Fi is on (on the ESP32 it cannot be read at all; elsewhere it needs the datasheet and the pinned IDF's ADC page).
export const CHIPS = {
	esp32: {
		label: 'ESP32',
		gpios: range(0, 39).filter((n) => ![20, 24, 28, 29, 30, 31].includes(n)),
		straps: [0, 2, 5, 12, 15],
		flash: range(6, 11),
		quadPsram: [16, 17],
		octal: [],
		usb: [],
		inputOnly: range(34, 39),
		adc1: range(32, 39),
		adc2: [0, 2, 4, 12, 13, 14, 15, 25, 26, 27],
		adc2Wifi: 'High',
	},
	esp32s3: {
		label: 'ESP32-S3',
		gpios: [...range(0, 21), ...range(26, 48)],
		straps: [0, 3, 45, 46],
		flash: range(26, 32),
		quadPsram: [],
		octal: range(33, 37),
		usb: [19, 20],
		inputOnly: [],
		adc1: range(1, 10),
		adc2: range(11, 20),
		adc2Wifi: 'Medium',
	},
	esp32c3: {
		label: 'ESP32-C3',
		gpios: range(0, 21),
		straps: [2, 8, 9],
		flash: range(12, 17),
		quadPsram: [],
		octal: [],
		usb: [18, 19],
		inputOnly: [],
		adc1: range(0, 4),
		adc2: [5],
		adc2Wifi: 'Medium',
	},
};

// 'ESP32-S3', 'esp32s3', 'ESP32-S3-WROOM-1-N16R8' -> 'esp32s3'; a chip with no rules here (an S2, a C6) -> null
export function chipOf(text) {
	const t = String(text ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '');
	if (/esp32s3/.test(t)) return 'esp32s3';
	if (/esp32c3/.test(t)) return 'esp32c3';
	if (/esp32(s2|c2|c5|c6|c61|h2|h4|p4)/.test(t)) return null;
	if (/^esp32/.test(t) || /esp32(wroom|wrover|pico|d0|u4|mini)/.test(t)) return 'esp32';
	return null;
}

// A PlatformIO board id or board_build.mcu: esp32-s3-devkitc-1 -> esp32s3, esp32dev -> esp32, esp32-c6-devkitc-1 -> null
export function chipOfBoard(board) {
	const b = String(board ?? '').toLowerCase();
	if (/esp32-?s3/.test(b)) return 'esp32s3';
	if (/esp32-?c3/.test(b)) return 'esp32c3';
	if (/esp32-?(s2|c2|c5|c6|h2|p4)/.test(b)) return null;
	if (/^esp32/.test(b) || /^(esp-wrover-kit|lolin32|lolin_d32|nodemcu-32s|featheresp32|m5stack-core-esp32|ttgo-)/.test(b)) return 'esp32';
	return null;
}

// ---- what a name tells about a pin ----

const ROLE = new Set([
	'PIN',
	'GPIO',
	'IO',
	'SDA',
	'SCL',
	'MOSI',
	'MISO',
	'SCLK',
	'SCK',
	'CLK',
	'CS',
	'DC',
	'RST',
	'RESET',
	'TX',
	'RX',
	'TXD',
	'RXD',
	'LED',
	'BTN',
	'BUTTON',
	'BL',
]);
const PREFIX = new Set(['PIN', 'GPIO', 'IO']);
// a last word that makes the name a property of a pin or a bus, not a pin (PIN_COUNT, LED_BRIGHTNESS is not caught by ROLE anyway)
const NOT_A_PIN =
	/^(COUNT|NUM|NUMBER|FREQ|FREQUENCY|SPEED|HZ|BAUD|BAUDRATE|SIZE|LEN|LENGTH|MS|US|TIMEOUT|BUF|BUFFER|ADDR|ADDRESS|CHANNEL|CH|PORT|MODE|LEVEL|INVERT|INVERTED|ACTIVE|ON|OFF|MAX|MIN|DELAY|BITS|HOST|UNIT|INDEX|IDX)$/;
// bus signals two devices share on purpose (an SPI or I2C bus, a common reset): the same GPIO under two such names is not a clash
const SHARED = new Set(['SDA', 'SCL', 'MOSI', 'MISO', 'SCLK', 'SCK', 'CLK', 'RST', 'RESET']);

const words = (name) =>
	String(name)
		.toUpperCase()
		.split('_')
		.filter(Boolean)
		.map((w) => w.replace(/\d+$/, '') || w);

// Whether a define with a bare number names a pin: its last word is a pin role (TFT_MOSI, BUTTON_PIN, LED), or its first word is
// PIN, GPIO or IO (PIN_X, GPIO_LED), and its last word is not a property (PIN_COUNT).
export function looksLikePin(name) {
	const w = words(name);
	if (!w.length || NOT_A_PIN.test(w[w.length - 1])) return false;
	if (String(name).toUpperCase() === 'LED_BUILTIN') return true;
	return ROLE.has(w[w.length - 1]) || PREFIX.has(w[0]);
}
const roleOf = (name) => {
	const w = words(name);
	return w[w.length - 1];
};
const OUTPUT_NAME = /(^|_)(TX|TXD|MOSI|SCLK|SCK|CLK|CS|DC|RST|RESET|LED|BL|PWM|EN)(\d*)(_|$)/i;
const ANALOG_NAME = /(^|_)(ADC|ANALOG|AIN|VBAT|BAT|BATT|BATTERY|POT|SENSE|LDR)(\d*)(_|$)/i;

// ---- inputs ----

// sdkconfig, sdkconfig.defaults: CONFIG_X=value, and `# CONFIG_X is not set` as n
export function parseSdkconfig(text) {
	const out = {};
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const set = /^(CONFIG_\w+)=(.*)$/.exec(line.trim());
		if (set) out[set[1]] = set[2].replace(/^"(.*)"$/, '$1');
		const unset = /^#\s*(CONFIG_\w+) is not set/.exec(line.trim());
		if (unset) out[unset[1]] = 'n';
	}
	return out;
}

// What a configuration says the pins depend on: the chip, the PSRAM mode, Wi-Fi in the build, a USB console or TinyUSB.
export function contextOfSdkconfig(cfg) {
	const on = (k) => cfg[k] === 'y';
	const octal = on('CONFIG_SPIRAM_MODE_OCT') || on('CONFIG_ESPTOOLPY_OCT_FLASH');
	return {
		chip: cfg.CONFIG_IDF_TARGET ? chipOf(cfg.CONFIG_IDF_TARGET) : undefined,
		psram: octal ? 'octal' : on('CONFIG_SPIRAM') || on('CONFIG_ESP32_SPIRAM_SUPPORT') ? 'quad' : undefined,
		wifi: on('CONFIG_ESP_WIFI_ENABLED') || on('CONFIG_ESP32_WIFI_ENABLED') || undefined,
		usb:
			['CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG', 'CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG', 'CONFIG_ESP_CONSOLE_USB_CDC'].some(on) ||
			Object.keys(cfg).some((k) => k.startsWith('CONFIG_TINYUSB') && on(k)) ||
			undefined,
	};
}

// The values of the first context that sets each one (a chip of null is set: a chip named but not covered here, which --chip does
// not overrule).
const merge = (...ctxs) => {
	const out = {};
	for (const c of ctxs) for (const [k, v] of Object.entries(c ?? {})) if (out[k] === undefined && v !== undefined) out[k] = v;
	return out;
};

// A pinmux keyed by GPIO cannot hold one GPIO twice as YAML, so a repeated key under `pins:` is renamed (`5~2`) before parsing and
// reported as a duplicate, instead of the whole file failing to parse.
function renameRepeatedPins(text) {
	const lines = String(text).split(/\r?\n/);
	const repeated = [];
	const seen = new Map();
	let inPins = false;
	let indent = null;
	for (const [i, line] of lines.entries()) {
		if (/^pins\s*:\s*(#.*)?$/.test(line)) {
			inPins = true;
			continue;
		}
		if (!inPins || /^\s*(#.*)?$/.test(line)) continue;
		const lead = /^ */.exec(line)[0].length;
		if (indent === null) indent = lead;
		if (lead < indent || lead === 0) {
			inPins = false;
			continue;
		}
		if (lead !== indent) continue;
		const m = /^( *)(["']?)(\d+)\2(\s*:.*)$/.exec(line);
		if (!m) continue;
		const n = Number(m[3]);
		const count = (seen.get(n) ?? 0) + 1;
		seen.set(n, count);
		if (count > 1) {
			lines[i] = `${m[1]}"${n}~${count}"${m[4]}`;
			repeated.push({ gpio: n, line: i + 1 });
		}
	}
	return { text: lines.join('\n'), repeated };
}

// A pinmux file: its context (chip, psram, wifi, usb keys) and one assignment per pin, with what the file says of it.
export function readPinmux(text, file = 'pinmux.yaml') {
	const { text: renamed, repeated } = renameRepeatedPins(text);
	const doc = parseYaml(renamed) ?? {};
	const psram = doc.psram === true ? 'quad' : typeof doc.psram === 'string' && /^(octal|quad)$/.test(doc.psram) ? doc.psram : undefined;
	const ctx = {
		chip: typeof doc.chip === 'string' && !/FILL-IN/.test(doc.chip) ? chipOf(doc.chip) ?? null : undefined,
		chipText: doc.chip,
		psram,
		wifi: doc.wifi === true || undefined,
		usb: doc.usb === true || undefined,
	};
	const assigns = [];
	const lineOf = (key) => {
		const at = String(text)
			.split(/\r?\n/)
			.findIndex((l) => new RegExp(`^\\s+["']?${key}["']?\\s*:`).test(l));
		return at >= 0 ? at + 1 : undefined;
	};
	for (const [key, p] of Object.entries(doc.pins && typeof doc.pins === 'object' ? doc.pins : {})) {
		const m = /^(\d+)(?:~(\d+))?$/.exec(key);
		if (!m) continue;
		const gpio = Number(m[1]);
		const again = m[2] ? repeated.find((r) => r.gpio === gpio) : null;
		assigns.push({
			gpio,
			name: (p?.signal || p?.function || `GPIO${gpio}`).toString(),
			function: String(p?.function ?? ''),
			direction: p?.direction ?? null,
			pull: p?.pull ?? null,
			notes: String(p?.notes ?? ''),
			file,
			line: again ? again.line : lineOf(gpio),
			kind: 'pinmux',
			scope: '',
		});
	}
	return { ctx, assigns };
}

function defineValue(name, value) {
	const v = value
		.trim()
		.replace(/^\((.*)\)$/, '$1')
		.trim();
	const typed = /^\(\s*gpio_num_t\s*\)\s*\(?\s*(\d+)\s*\)?$/.exec(v);
	if (typed) return Number(typed[1]);
	const num = /^GPIO_NUM_(\d+)$/.exec(v);
	if (num) return Number(num[1]);
	const bare = /^(\d+)[uU]?$/.exec(v);
	if (bare && looksLikePin(name) && Number(bare[1]) < 64) return Number(bare[1]);
	return null;
}

// C header: the GPIO defines, each with the chain of #if branches it sits in, so two defines in exclusive branches (#if BOARD_A ...
// #else ...) are never compared.
export function readHeader(text, file = 'pins.h') {
	const assigns = [];
	const stack = [];
	let next = 0;
	for (const [i, raw] of String(text ?? '')
		.split(/\r?\n/)
		.entries()) {
		const line = raw.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
		const d = /^\s*#\s*(\w+)\s*(.*)$/.exec(line);
		if (!d) continue;
		const [, directive, rest] = d;
		if (/^if(n?def)?$/.test(directive)) stack.push(++next);
		else if (directive === 'elif' || directive === 'else') {
			stack.pop();
			stack.push(++next);
		} else if (directive === 'endif') stack.pop();
		else if (directive === 'define') {
			const m = /^([A-Za-z_]\w*)\s+(.+?)\s*$/.exec(rest);
			if (!m) continue;
			const gpio = defineValue(m[1], m[2]);
			if (gpio === null) continue;
			assigns.push({
				gpio,
				name: m[1],
				direction: null,
				pull: null,
				notes: '',
				function: '',
				file,
				line: i + 1,
				kind: 'define',
				scope: stack.join('.'),
			});
		}
	}
	return { assigns };
}

// platformio.ini: its sections, each key's value with continuation lines joined, and the line each key starts on.
function iniSections(text) {
	const sections = new Map();
	let cur = null;
	let key = null;
	for (const [i, raw] of String(text ?? '')
		.split(/\r?\n/)
		.entries()) {
		const line = raw.replace(/\s;.*$/, '');
		if (/^\s*[;#]/.test(line) || line.trim() === '') continue;
		const sec = /^\[([^\]]+)\]/.exec(line);
		if (sec) {
			cur = { name: sec[1].trim(), keys: {}, lines: {} };
			sections.set(cur.name, cur);
			key = null;
			continue;
		}
		if (!cur) continue;
		const kv = /^([\w.]+)\s*=\s*(.*)$/.exec(line);
		if (kv && !/^\s/.test(line)) {
			key = kv[1];
			cur.keys[key] = kv[2].trim();
			cur.lines[key] = [{ n: i + 1, text: kv[2] }];
		} else if (key && /^\s/.test(line)) {
			cur.keys[key] += `\n${line.trim()}`;
			cur.lines[key].push({ n: i + 1, text: line });
		}
	}
	return sections;
}

const iniFlags = (value) => {
	const tokens = String(value ?? '')
		.split(/\s+/)
		.filter(Boolean)
		.map((t) => t.replace(/^['"]|['"]$/g, ''));
	const out = [];
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === '-D' && tokens[i + 1]) out.push(tokens[++i]);
		else if (tokens[i].startsWith('-D') && tokens[i].length > 2) out.push(tokens[i].slice(2));
	}
	return out.map((d) => {
		const eq = d.indexOf('=');
		return eq < 0 ? { name: d, value: '1' } : { name: d.slice(0, eq), value: d.slice(eq + 1) };
	});
};

// platformio.ini: one pin map per [env:...] section (with the [env] section's flags when it has none of its own or names
// ${env.build_flags}), its chip from board_build.mcu or the board id, octal PSRAM from an *_opi memory type, PSRAM from
// BOARD_HAS_PSRAM and the USB console from ARDUINO_USB_CDC_ON_BOOT=1.
export function readPlatformio(text, file = 'platformio.ini') {
	const sections = iniSections(text);
	const common = sections.get('env') ?? { keys: {}, lines: {} };
	const envs = [...sections.values()].filter((s) => s.name.startsWith('env:'));
	const out = [];
	for (const s of envs.length ? envs : [common]) {
		const own = s.keys.build_flags;
		const flagsText = own === undefined ? common.keys.build_flags ?? '' : own.replace(/\$\{env\.build_flags\}/g, common.keys.build_flags ?? '');
		const lines = [
			...(s.lines.build_flags ?? []),
			...(own === undefined || /\$\{env\.build_flags\}/.test(own) ? common.lines.build_flags ?? [] : []),
		];
		const flags = iniFlags(flagsText);
		const flag = (n) => flags.find((f) => f.name === n);
		const board = s.keys['board_build.mcu'] ?? common.keys['board_build.mcu'] ?? s.keys.board ?? common.keys.board;
		const memory = s.keys['board_build.arduino.memory_type'] ?? common.keys['board_build.arduino.memory_type'] ?? '';
		const ctx = {
			chip: board ? chipOfBoard(board) ?? null : undefined,
			chipText: board,
			psram: /_opi$/.test(memory) ? 'octal' : flag('BOARD_HAS_PSRAM') ? 'quad' : undefined,
			usb: flag('ARDUINO_USB_CDC_ON_BOOT')?.value === '1' || undefined,
		};
		const assigns = [];
		for (const f of flags) {
			const gpio = defineValue(f.name, f.value);
			if (gpio === null) continue;
			const at = lines.find((l) => new RegExp(`-D\\s*['"]?${f.name}=`).test(l.text));
			assigns.push({
				gpio,
				name: f.name,
				direction: null,
				pull: null,
				notes: '',
				function: '',
				file,
				line: at?.n,
				kind: 'define',
				scope: s.name,
			});
		}
		out.push({ env: s.name, ctx, assigns });
	}
	return out;
}

// ---- a KiCad netlist (s-expression) ----

// The s-expression as nested arrays of strings: ( ) lists, "quoted" strings with backslash escapes, and bare atoms.
export function parseSexpr(text) {
	const s = String(text ?? '');
	let i = 0;
	const skip = () => {
		while (i < s.length && /\s/.test(s[i])) i++;
	};
	function value() {
		skip();
		if (s[i] === '(') {
			i++;
			const list = [];
			for (;;) {
				skip();
				if (i >= s.length) throw new Error('unclosed (');
				if (s[i] === ')') {
					i++;
					return list;
				}
				list.push(value());
			}
		}
		if (s[i] === '"') {
			let out = '';
			i++;
			while (i < s.length && s[i] !== '"') {
				if (s[i] === '\\' && i + 1 < s.length) i++;
				out += s[i++];
			}
			if (i >= s.length) throw new Error('unclosed string');
			i++;
			return out;
		}
		const start = i;
		while (i < s.length && !/[\s()"]/.test(s[i])) i++;
		if (start === i) throw new Error(`unexpected ${s[i] ?? 'end of file'}`);
		return s.slice(start, i);
	}
	const v = value();
	skip();
	if (i < s.length) throw new Error('text after the end of the netlist');
	return v;
}

const kids = (list, head) => (Array.isArray(list) ? list.filter((x) => Array.isArray(x) && x[0] === head) : []);
const field = (list, head) => kids(list, head)[0]?.[1];

// '10k' '4k7' '10 kΩ' '1uF' '1µ' '100n' -> a number in ohms or farads; null when it is not a value
export function componentValue(text) {
	const t = String(text ?? '')
		.trim()
		.replace(/\s+/g, '')
		.replace(/(ohms?|Ω|F)$/i, '');
	const mult = { p: 1e-12, n: 1e-9, u: 1e-6, µ: 1e-6, μ: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, R: 1, r: 1 };
	const inner = /^(\d+)([pnuµμmkKMRr])(\d+)$/.exec(t);
	if (inner) return Number(`${inner[1]}.${inner[3]}`) * mult[inner[2]];
	const m = /^(\d+(?:\.\d+)?)([pnuµμmkKMRr]?)$/.exec(t);
	if (!m) return null;
	return Number(m[1]) * (m[2] ? mult[m[2]] : 1);
}

const ESP_PART = /ESP32/i;
const EN_FUNCTION = /^(EN|CHIP_PU|CHIP_EN)$/i;
const EN_NET = /^(EN|CHIP_PU|CHIP_EN|ESP_EN)$/i;
const netName = (n) => String(n ?? '').replace(/^.*\//, '');

// A netlist: the ESP32 part (its value or library part names an ESP32), its GPIO nets as assignments, the chip it names, and the
// EN network findings (Espressif's checklist: a 10 kΩ pull-up and a 1 µF capacitor to ground, an RC delay so the chip starts after
// its supply has settled).
export function readNetlist(text, file = 'board.net') {
	const root = parseSexpr(text);
	if (!Array.isArray(root) || root[0] !== 'export') throw new Error('not a KiCad netlist (no (export ...))');
	const comps = new Map();
	for (const c of kids(kids(root, 'components')[0], 'comp')) {
		const lib = kids(c, 'libsource')[0];
		comps.set(field(c, 'ref'), { ref: field(c, 'ref'), value: String(field(c, 'value') ?? ''), part: String(field(lib, 'part') ?? '') });
	}
	const esp = [...comps.values()].find((c) => ESP_PART.test(c.value) || ESP_PART.test(c.part));
	const nets = kids(kids(root, 'nets')[0], 'net').map((n) => ({
		name: String(field(n, 'name') ?? ''),
		nodes: kids(n, 'node').map((x) => ({ ref: field(x, 'ref'), pin: field(x, 'pin'), fn: String(field(x, 'pinfunction') ?? '') })),
	}));
	const ctx = { chip: esp ? chipOf(esp.part) ?? chipOf(esp.value) ?? null : undefined, chipText: esp ? esp.part || esp.value : undefined };
	const assigns = [];
	const findings = [];
	if (!esp) return { ctx, assigns, findings, esp: null };
	for (const n of nets) {
		if (/^unconnected-/i.test(netName(n.name)) || n.nodes.length < 2) continue;
		for (const node of n.nodes.filter((x) => x.ref === esp.ref)) {
			const g = /^(?:GPIO|IO)(\d+)\b/i.exec(node.fn);
			if (!g) continue;
			assigns.push({
				gpio: Number(g[1]),
				name: netName(n.name),
				function: node.fn,
				direction: null,
				pull: null,
				notes: '',
				file,
				kind: 'netlist',
				scope: '',
			});
		}
	}
	const en =
		nets.find((n) => n.nodes.some((x) => x.ref === esp.ref && EN_FUNCTION.test(x.fn.split('/')[0]))) ??
		nets.find((n) => EN_NET.test(netName(n.name)));
	const at = { rule: 'en-rc', pin: 'EN', file };
	if (!en) {
		findings.push({
			...at,
			severity: 'Medium',
			message: `${esp.ref} (${esp.value}): no EN net found, so its RC delay could not be checked`,
			fix: 'Name the net EN, or check by hand that EN has a 10 kΩ pull-up and a 1 µF capacitor to ground',
		});
		return { ctx, assigns, findings, esp };
	}
	const onEn = en.nodes.map((x) => comps.get(x.ref)).filter(Boolean);
	const resistors = onEn.filter((c) => /^R\d/i.test(c.ref));
	const caps = onEn.filter((c) => /^C\d/i.test(c.ref));
	const otherNet = (ref) => nets.find((n) => n !== en && n.nodes.some((x) => x.ref === ref));
	const grounded = caps.filter((c) => /GND|VSS/i.test(netName(otherNet(c.ref)?.name)));
	if (!resistors.length)
		findings.push({ ...at, severity: 'High', message: `EN (net ${en.name}) has no pull-up resistor`, fix: 'Add a 10 kΩ pull-up from EN to 3V3' });
	if (!caps.length)
		findings.push({
			...at,
			severity: 'High',
			message: `EN (net ${en.name}) has no capacitor: the chip can start before its supply settles`,
			fix: 'Add a 1 µF capacitor from EN to GND (the RC delay of the schematic checklist)',
		});
	else if (!grounded.length)
		findings.push({
			...at,
			severity: 'High',
			message: `EN (net ${en.name}): ${caps.map((c) => c.ref).join(', ')} does not go to ground`,
			fix: 'Connect the EN capacitor between EN and GND',
		});
	for (const r of resistors) {
		const ohms = componentValue(r.value);
		if (ohms !== null && Math.abs(ohms - 10e3) > 10e3 * 0.05)
			findings.push({
				...at,
				severity: 'Low',
				message: `EN pull-up ${r.ref} is ${r.value}; the checklist gives 10 kΩ`,
				fix: 'Use 10 kΩ, or note why this value',
			});
	}
	for (const c of grounded) {
		const farads = componentValue(c.value);
		if (farads !== null && farads < 1e-6 * 0.95)
			findings.push({
				...at,
				severity: 'Medium',
				message: `EN capacitor ${c.ref} is ${c.value}; the checklist gives 1 µF`,
				fix: 'Use 1 µF so the reset delay is long enough',
			});
	}
	return { ctx, assigns, findings, esp };
}

// ---- the rules ----

const span = (pins) => (pins.length > 1 ? `GPIO${pins[0]}–${pins[pins.length - 1]}` : `GPIO${pins[0]}`);
// notes that say the level at reset was looked at, as the firmware checklist asks of a strapping pin in use
const ACK = /\b(boot level|level at reset|strap(ping)? level)\b/i;

// The findings for one pin map: assigns as the readers give them, ctx {chip, psram, wifi, usb}.
export function lintPins(assigns, ctx = {}) {
	const findings = [];
	const chip = CHIPS[ctx.chip] ?? null;
	const add = (a, rule, severity, message, fix) =>
		findings.push({
			rule,
			pin: a.gpio,
			severity,
			message: `${a.name} on GPIO${a.gpio}: ${message}`,
			fix,
			file: a.file,
			...(a.line ? { line: a.line } : {}),
			name: a.name,
		});
	if (chip)
		for (const a of assigns) {
			const g = a.gpio;
			const known = a.kind === 'pinmux';
			const out = known ? a.direction === 'out' || a.direction === 'inout' : null;
			if (!chip.gpios.includes(g)) {
				add(a, 'gpio-missing', 'High', `the ${chip.label} has no GPIO${g}`, `Use a GPIO the ${chip.label} has`);
				continue;
			}
			if (chip.flash.includes(g)) {
				const what = ctx.chip === 'esp32s3' ? 'the in-package or module flash and PSRAM on most modules' : 'the SPI flash';
				add(
					a,
					'flash-pins',
					'High',
					`${span(chip.flash)} are ${what} on the ${chip.label}`,
					ctx.chip === 'esp32s3' ? 'Move it, unless the module datasheet frees this pin (and say so)' : 'Move it to a free GPIO',
				);
			}
			if (ctx.psram && chip.quadPsram.includes(g))
				add(
					a,
					'psram-pins',
					'High',
					`GPIO16 and 17 are the PSRAM while PSRAM is on (a WROVER module)`,
					'Move it, or confirm the module has no PSRAM',
				);
			if (ctx.psram === 'octal' && chip.octal.includes(g))
				add(a, 'octal-psram', 'High', `${span(chip.octal)} are taken by octal PSRAM or octal flash`, 'Move it to a GPIO outside 33–37');
			// a pin the map itself gives to USB (its function, or the net or signal name of a netlist or pinmux) is the USB, not a clash
			const usbItself = /USB/i.test(a.function) || (a.kind !== 'define' && /USB|^D[+-]$/i.test(a.name));
			if (chip.usb.includes(g) && !usbItself) {
				if (ctx.usb)
					add(
						a,
						'usb-pins',
						'High',
						`GPIO${chip.usb.join(' and ')} are USB D- and D+, and the USB console or TinyUSB is on`,
						'Move it, or turn the USB console and TinyUSB off',
					);
				else
					add(
						a,
						'usb-pins',
						'Low',
						`GPIO${chip.usb.join(' and ')} are USB D- and D+: using them gives up USB`,
						'Note that the board gives up USB, or move it',
					);
			}
			if (chip.straps.includes(g)) {
				const list = `the ${chip.label} strapping pins are GPIO${chip.straps.join(', ')}`;
				if (known && (out || (a.pull && a.pull !== 'none'))) {
					if (ACK.test(a.notes))
						add(
							a,
							'strap',
							'Low',
							`a strapping pin driven or pulled; its notes say the boot level was considered`,
							'Confirm the level at reset against the datasheet',
						);
					else
						add(
							a,
							'strap',
							'High',
							`a strapping pin used as an output or given a pull (${list}); its level at reset decides the boot mode`,
							'Move it, or note in the pin map why the level at reset stays right',
						);
				} else if (known)
					add(a, 'strap', 'Low', `an input on a strapping pin (${list})`, 'Make sure whatever drives it leaves the boot level at reset');
				else
					add(
						a,
						'strap',
						'Medium',
						`a strapping pin (${list}); its level at reset decides the boot mode`,
						'Check what holds this pin during reset, or move it',
					);
			}
			if (chip.inputOnly.includes(g)) {
				const internalPull = known && (a.pull === 'up' || a.pull === 'down');
				if (out || internalPull)
					add(
						a,
						'input-only',
						'High',
						`GPIO34–39 are input only, with no internal pulls`,
						'Use an external pull, or move an output to another GPIO',
					);
				else if (!known && OUTPUT_NAME.test(a.name))
					add(a, 'input-only', 'Medium', `GPIO34–39 are input only, and the name reads like an output`, 'Move an output to another GPIO');
			}
			const analog = known ? a.direction === 'analog' || /ADC/i.test(a.function) : ANALOG_NAME.test(a.name);
			if (analog && ctx.wifi && chip.adc2.includes(g)) {
				const adc1 = span(chip.adc1);
				if (chip.adc2Wifi === 'High')
					add(
						a,
						'adc2-wifi',
						'High',
						`an ADC2 pin, and the ${chip.label} cannot read ADC2 while Wi-Fi is on`,
						`Move it to an ADC1 pin (${adc1})`,
					);
				else
					add(
						a,
						'adc2-wifi',
						chip.adc2Wifi,
						`an ADC2 pin in a build with Wi-Fi: check the datasheet and the ADC page of the pinned IDF`,
						`Prefer an ADC1 pin (${adc1}), or handle ESP_ERR_TIMEOUT and ESP_ERR_INVALID_STATE on every read`,
					);
			}
		}
	// the same GPIO under two names in one pin map (in #if branches that can both be on); two names of one shared bus signal are fine
	const overlap = (x, y) => x.scope === y.scope || x.scope.startsWith(`${y.scope}.`) || y.scope.startsWith(`${x.scope}.`) || !x.scope || !y.scope;
	const byGpio = new Map();
	for (const a of assigns) byGpio.set(a.gpio, [...(byGpio.get(a.gpio) ?? []), a]);
	for (const [g, list] of byGpio) {
		const clash = list.filter((a, i) =>
			list.some(
				(b, j) =>
					j !== i &&
					b.name !== a.name &&
					overlap(a, b) &&
					!(a.kind !== 'pinmux' && roleOf(a.name) === roleOf(b.name) && SHARED.has(roleOf(a.name))),
			),
		);
		const pinmuxTwice = list.filter((a) => a.kind === 'pinmux').length > 1;
		if (clash.length || pinmuxTwice) {
			const names = [...new Set((pinmuxTwice ? list : clash).map((a) => a.name))];
			const a = (pinmuxTwice ? list : clash)[1] ?? list[0];
			findings.push({
				rule: 'duplicate',
				pin: g,
				severity: 'High',
				message: `GPIO${g} is assigned more than once: ${names.join(', ')}`,
				fix: 'Give each signal its own GPIO',
				file: a.file,
				...(a.line ? { line: a.line } : {}),
				name: names.join(', '),
			});
		}
	}
	return findings;
}

// ---- finding the pin maps ----

const SKIP_DIRS = new Set(['.git', 'node_modules', '.dev-factory', '.devfactory', 'build', '.pio', 'managed_components', '.venv', 'dist']);
const PIN_HEADER = /^(pins.*|.*_pins|board.*|pinmap.*)\.h$/i;
const PINMUX = /^pinmux(\.[\w-]+)?\.yaml$/;
const SDKCONFIG = /^sdkconfig(\.[\w.-]+)?$/;

function walk(root, rel = '', out = [], depth = 0) {
	if (depth > 12) return out;
	let entries;
	try {
		entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(root, p, out, depth + 1);
		else if (e.isFile()) out.push(p);
	}
	return out;
}

// The sdkconfig context nearest a file: the first folder from its own up to the root holding sdkconfig files, read defaults first
// and sdkconfig itself last, so the generated file wins.
function sdkconfigNear(root, rel) {
	let dir = path.dirname(path.join(root, rel));
	const top = path.resolve(root);
	for (;;) {
		let names = [];
		try {
			names = fs.readdirSync(dir).filter((n) => SDKCONFIG.test(n) && !/\.old$/.test(n));
		} catch {}
		if (names.length) {
			const order = (n) => (n === 'sdkconfig' ? 2 : /^sdkconfig\.defaults/.test(n) ? 0 : 1);
			names.sort((a, b) => order(a) - order(b) || a.localeCompare(b));
			const cfg = {};
			for (const n of names) Object.assign(cfg, parseSdkconfig(fs.readFileSync(path.join(dir, n), 'utf8')));
			return contextOfSdkconfig(cfg);
		}
		if (path.resolve(dir) === top || path.dirname(dir) === dir) return {};
		dir = path.dirname(dir);
	}
}

function platformioNear(root, rel) {
	let dir = path.dirname(path.join(root, rel));
	const top = path.resolve(root);
	for (;;) {
		const f = path.join(dir, 'platformio.ini');
		if (fs.existsSync(f)) return readPlatformio(fs.readFileSync(f, 'utf8'))[0]?.ctx ?? {};
		if (path.resolve(dir) === top || path.dirname(dir) === dir) return {};
		dir = path.dirname(dir);
	}
}

// Lint the pin maps: found under root, or the files given. opts: { root, pinmux, ini, header, netlist (lists), sdkconfig, chip,
// psram, wifi, usb }. Returns { ok, findings, sources, notes }.
export function lint(opts = {}) {
	const root = path.resolve(opts.root ?? '.');
	const given = ['pinmux', 'ini', 'header', 'netlist'].some((k) => (opts[k] ?? []).length);
	const files = { pinmux: opts.pinmux ?? [], ini: opts.ini ?? [], header: opts.header ?? [], netlist: opts.netlist ?? [] };
	if (!given) {
		for (const f of walk(root)) {
			const name = path.basename(f);
			if (PINMUX.test(name)) files.pinmux.push(f);
			else if (name === 'platformio.ini') files.ini.push(f);
			else if (PIN_HEADER.test(name)) files.header.push(f);
			else if (/\.net$/.test(name)) {
				const head = fs.readFileSync(path.join(root, f), 'utf8').slice(0, 200);
				if (/^\s*\(export\b/.test(head)) files.netlist.push(f);
			}
		}
	}
	const cli = {
		chip: opts.chip ? chipOf(opts.chip) ?? null : undefined,
		psram: opts.psram,
		wifi: opts.wifi || undefined,
		usb: opts.usb || undefined,
	};
	const forced = opts.sdkconfig ? contextOfSdkconfig(parseSdkconfig(fs.readFileSync(path.resolve(root, opts.sdkconfig), 'utf8'))) : null;
	const near = (rel) => forced ?? sdkconfigNear(root, rel);
	const findings = [];
	const sources = [];
	const notes = [];
	const read = (rel) => fs.readFileSync(path.resolve(root, rel), 'utf8');
	const show = (rel) => (path.isAbsolute(rel) ? path.relative(root, rel) || rel : rel);
	const run = (file, kind, ctx, assigns, extra = []) => {
		sources.push({ file, kind, chip: ctx.chip ?? null, pins: assigns.length });
		if (!ctx.chip)
			notes.push(
				`${file}: the chip is ${ctx.chipText ? `${ctx.chipText}, which has no rules here` : 'not known'}; only duplicates were checked (give --chip)`,
			);
		findings.push(...lintPins(assigns, ctx), ...extra);
	};
	const unreadable = (file, e) =>
		findings.push({
			rule: 'unreadable',
			pin: null,
			severity: 'High',
			message: `${file} cannot be read as a pin map: ${e.message}`,
			fix: 'Fix the file so its pins can be checked',
			file,
		});
	for (const rel of files.pinmux) {
		const file = show(rel);
		try {
			const { ctx, assigns } = readPinmux(read(rel), file);
			if (typeof ctx.chipText === 'string' && /FILL-IN/.test(ctx.chipText)) {
				notes.push(`${file}: a template still to fill in; skipped`);
				continue;
			}
			run(file, 'pinmux', merge(ctx, cli), assigns);
		} catch (e) {
			unreadable(file, e);
		}
	}
	for (const rel of files.ini) {
		const file = show(rel);
		try {
			for (const env of readPlatformio(read(rel), file)) {
				if (!env.assigns.length) continue;
				run(`${file} [${env.env}]`, 'platformio', merge(env.ctx, near(rel), cli), env.assigns);
			}
		} catch (e) {
			unreadable(file, e);
		}
	}
	for (const rel of files.header) {
		const file = show(rel);
		try {
			const { assigns } = readHeader(read(rel), file);
			if (assigns.length) run(file, 'header', merge(near(rel), platformioNear(root, rel), cli), assigns);
		} catch (e) {
			unreadable(file, e);
		}
	}
	for (const rel of files.netlist) {
		const file = show(rel);
		try {
			const r = readNetlist(read(rel), file);
			if (!r.esp) {
				notes.push(`${file}: no ESP32 part in the netlist; skipped`);
				continue;
			}
			run(file, 'netlist', merge(r.ctx, forced ?? {}, cli), r.assigns, r.findings);
		} catch (e) {
			unreadable(file, e);
		}
	}
	if (!sources.length)
		notes.push('no pin map found (pinmux*.yaml, platformio.ini -D pin flags, pins*.h / *_pins.h / board*.h / pinmap*.h, a KiCad .net)');
	return { ok: !findings.some((f) => f.severity === 'High'), findings, sources, notes };
}

function usage() {
	console.error(
		'usage: pin-lint.mjs [--worktree DIR] [--pinmux F] [--ini F] [--header F] [--netlist F] [--sdkconfig F] [--chip esp32|esp32s3|esp32c3] [--psram octal|quad] [--wifi] [--usb]',
	);
	process.exit(3);
}

export function parseArgs(argv) {
	const o = { pinmux: [], ini: [], header: [], netlist: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--wifi' || a === '--usb') o[a.slice(2)] = true;
		else if (['--pinmux', '--ini', '--header', '--netlist'].includes(a) && argv[i + 1] !== undefined) o[a.slice(2)].push(argv[++i]);
		else if (['--worktree', '--sdkconfig', '--chip', '--psram'].includes(a) && argv[i + 1] !== undefined)
			o[a === '--worktree' ? 'root' : a.slice(2)] = argv[++i];
		else return null;
	}
	if (o.chip !== undefined && !CHIPS[chipOf(o.chip)]) return null;
	if (o.psram !== undefined && !/^(octal|quad)$/.test(o.psram)) return null;
	return o;
}

if (isMain(import.meta.url)) {
	const o = parseArgs(process.argv.slice(2));
	if (!o) usage();
	try {
		const r = lint(o);
		console.log(JSON.stringify(r));
		process.exit(r.ok ? 0 : 1);
	} catch (e) {
		console.error(`pin-lint: ${e.message}`);
		process.exit(2);
	}
}
