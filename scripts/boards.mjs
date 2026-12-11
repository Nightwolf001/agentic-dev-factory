// The hardware bench: the dev boards this machine lends to hil runs (environment.type hil), and the lock that keeps a board to one
// run at a time. A board is one physical thing: two runs that flashed or read the same one would each see the other's firmware.
//
//   boards.mjs list [--json]                                 the registry, with who holds each board now
//   boards.mjs add --id ID --chip CHIP --usb-serial SERIAL --never-provisioned [--role LABEL] [--port PATH] [--projects a,b]
//                  [--efuse-summary FILE] [--hub LOC --hub-port N] [--relay-command TEMPLATE] [--golden-image FILE [--golden-offset HEX]]
//                                                            a person registers a board (dev-factory boards add); the last four are what
//                                                            the recovery ladder (scripts/recovery.mjs) may use on it. A board
//                                                            whose USB chip has no serial number takes --usb-location LOC --mac MAC
//                                                            in place of --usb-serial
//   boards.mjs ports                                         the serial ports plugged in now, each with its USB serial and location
//   boards.mjs remove --id ID                                a person takes one off the bench (refused while a live run holds it)
//   boards.mjs online --id ID                                a person brings back a board the recovery ladder took offline
//   boards.mjs claim --worktree W --key KEY [--board LABEL] [--chip CHIP] [--project NAME] [--python PY]
//                                                            e2e-env.sh up: a free matching board that is plugged in, locked for W.
//                                                            Prints {ok, board, port, ...}; exit 0 held, 75 none free (retry on a
//                                                            later pass), 1 no registered board matches
//   boards.mjs release --worktree W                          e2e-env.sh down and cleanup.mjs: every lock W holds
//   boards.mjs held --worktree W [--any-owner]               the board W holds while its owner runs (with --any-owner: whose lock
//                                                            names W at all), as JSON ({} when none)
//   boards.mjs free [--board LABEL] [--chip CHIP] [--project NAME] [--json]   how many matching boards no live run holds
//                                                            (--json: {matching, free})
//
// The registry is boards.json in the machine folder (scripts/state-env.mjs machineDir): boards belong to the machine, not to one
// repository, like the ports lock. Only a board that was never security-provisioned is registered: `--never-provisioned` is the
// person's word for it, and `--efuse-summary` (the output of `espefuse summary --format json`) is checked when given, refusing a
// board whose eFuses show Secure Boot, Flash Encryption, a burned key or a disabled download mode. Flashing a provisioned board
// with a development build can brick it, and its keys are a product's, not a bench's.
//
// Each board's lock is the directory boards/<id>.lock in the machine folder, made with mkdir, which only one process can win. Its
// owner.json holds the worktree, the task key, the owner pid (DF_OWNER_PID, the pass, else the Claude session above, as the walk
// lock reads it) and that process's start time (`ps -o lstart=`), so a pid the system gave to another process does not keep the
// board. A lock is taken over only when its owner is dead (or its pid now has another start time), or when it has had no owner
// for longer than the winner of the mkdir needs to write one. Taking over is one process at a time, under boards/<id>.lock.reclaim,
// and the stale lock is renamed aside before it is removed, so two claimers that both saw a dead owner never both take it.
//
// A board the recovery ladder could not bring back is marked offline in the registry (`offline: {at, reason, log}`): no claim hands it
// out and no free count counts it until a person has looked at it and run `dev-factory boards online`.
//
// A board is found by its USB serial number, never by a port name alone: a port name is whatever the system gave the device plugged
// in last. Linux lists /dev/serial/by-id, whose names carry the serial; macOS has no such folder, so `ioreg` is read for the device
// with that serial and the /dev/cu.* port (IOCalloutDevice) under it.
//
// Some USB-serial chips (the CH340 of many cheap boards) have no serial number, and some carry the same one on every board. Such a
// board is registered by its USB location, the socket it is in (1-1.2: bus 1, port 1 of the machine, port 2 of the hub there), and
// its chip's MAC address. The location says where to look and the MAC proves which board is there: the claim reads it (esptool
// chip_id, under the lock, because reading resets the chip) and never hands out another chip, and the walk reads it again before
// every flash, because a socket can get another board at any time.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enablesSecurity, imageConfigs } from './firmware-guard.mjs';
import { isMain } from './is-main.mjs';
import { machineDir } from './state-env.mjs';
import { isAlive, ownerPid, startOf } from './walk-lock.mjs';

export const CHIPS = ['esp32', 'esp32s2', 'esp32s3', 'esp32c2', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32c61', 'esp32h2', 'esp32p4'];
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PORT = /^\/dev\/(cu\.[A-Za-z0-9._-]+|tty(USB|ACM)\d+|serial\/by-id\/[A-Za-z0-9._:+-]+)$/;
// a USB device's place, as Linux names it in sysfs and pyserial prints it: the bus, then the port of each hub on the way
const LOCATION = /^\d{1,3}-\d{1,2}(\.\d{1,2}){0,6}$/;
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const SYSFS_USB = '/sys/bus/usb/devices';
const IDENTIFY_SECONDS = 30;
const GRACE_MS = 10000;
// uhubctl's hub location (1-1, 20-2.1) and one port of it
const HUB = /^\d{1,3}(-\d{1,3}(\.\d{1,3}){0,6})?$/;
// A word of the relay command once its placeholders are filled: no quotes, globs, variables or shell syntax, because it is run
// without a shell, word by word, and a person reading the registry should see exactly what runs.
const RELAY_WORD = /^[A-Za-z0-9_./:=,@+%-]+$/;
const OFFSET = /^0x[0-9a-f]{1,8}$/i;

export const registryFile = (env = process.env) => path.join(machineDir(env), 'boards.json');
export const locksDir = (env = process.env) => path.join(machineDir(env), 'boards');
const lockOf = (dir, id) => path.join(dir, `${id}.lock`);

const runCmd = (cmd, args) => {
	const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
	return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const readJson = (file) => {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
};
// written beside and renamed over, so a reader sees the old file or the new one, never half of it
const writeJson = (file, value) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
	fs.renameSync(tmp, file);
};
const realOr = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};

// ---- the registry ----

export function readRegistry(file = registryFile()) {
	const j = readJson(file);
	// an id names a lock folder: one edited by hand into a path (../x) is no board
	return {
		boards: Array.isArray(j?.boards) ? j.boards.filter((b) => b && typeof b === 'object' && typeof b.id === 'string' && NAME.test(b.id)) : [],
	};
}

// A value of an espefuse JSON summary as a reading: { value } entries, or a bare value.
const valueOf = (entry) => (entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry);
const truthy = (v) => {
	if (typeof v === 'boolean') return v;
	if (typeof v === 'number') return v !== 0;
	if (typeof v !== 'string') return false;
	const s = v.trim().toLowerCase();
	if (/^(true|enable|enabled|yes|1)$/.test(s) || /^0x0*[1-9a-f]/.test(s)) return true;
	return /^\d+$/.test(s) && Number(s) !== 0;
};
// A *_CRYPT_CNT counts bits: an odd number of them set turns Flash Encryption on.
const cryptOn = (v) => {
	if (typeof v === 'string' && /enable/i.test(v) && !/disable/i.test(v)) return true;
	const n = typeof v === 'number' ? v : typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim()) ? Number(v.trim()) : NaN;
	if (!Number.isInteger(n)) return false;
	let bits = 0;
	for (let x = n; x; x >>= 1) bits += x & 1;
	return bits % 2 === 1;
};
// A key block of the classic ESP32 (BLOCK1 the Flash Encryption key, BLOCK2 the Secure Boot key) printed as hex bytes: any byte
// that is not zero is a burned key.
const keyBurned = (v) => typeof v === 'string' && /[0-9a-f]{2}/i.test(v) && /[1-9a-f]/i.test(v.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, ''));
const PURPOSE_FREE = /^(user|0|user \(0\)|0 \(user\))$/i;

// The reasons an `espefuse summary --format json` shows a security-provisioned chip, [] for a development board. A summary that
// names none of the security eFuses cannot show that, so it is a reason too.
export function efuseProblems(summary) {
	if (!summary || typeof summary !== 'object' || Array.isArray(summary))
		return ['the eFuse summary is not the JSON object espefuse summary --format json prints'];
	const out = [];
	let seen = 0;
	const at = (name) => {
		if (!Object.hasOwn(summary, name)) return undefined;
		seen++;
		return valueOf(summary[name]);
	};
	for (const name of ['SECURE_BOOT_EN', 'ABS_DONE_0', 'ABS_DONE_1']) if (truthy(at(name))) out.push(`${name} is set: Secure Boot is enabled`);
	for (const name of ['FLASH_CRYPT_CNT', 'SPI_BOOT_CRYPT_CNT']) {
		const v = at(name);
		if (v !== undefined && cryptOn(v)) out.push(`${name} is ${JSON.stringify(v)}: Flash Encryption is enabled`);
	}
	for (const name of ['DIS_DOWNLOAD_MODE', 'ENABLE_SECURITY_DOWNLOAD'])
		if (truthy(at(name))) out.push(`${name} is set: the download mode is locked`);
	for (const name of Object.keys(summary).filter((n) => /^KEY_PURPOSE_\d+$/.test(n))) {
		const v = at(name);
		if (v != null && !PURPOSE_FREE.test(String(v).trim())) out.push(`${name} is ${JSON.stringify(v)}: a key was burned for a purpose`);
	}
	for (const name of ['BLOCK1', 'BLOCK2']) if (keyBurned(at(name))) out.push(`${name} holds a key: a classic ESP32 key block was burned`);
	if (!seen)
		out.push(
			'the summary names none of the security eFuses (SECURE_BOOT_EN or ABS_DONE_*, *_CRYPT_CNT, KEY_PURPOSE_*), so it cannot show the board is unprovisioned',
		);
	return out;
}

// The words of a relay command template for a board and an action (download or run), or null when the template is not one.
export function relayWords(template, { board = 'board', action = 'download' } = {}) {
	if (typeof template !== 'string' || !template.trim() || template.length > 300) return null;
	const words = template
		.trim()
		.split(/\s+/)
		.map((w) => w.replaceAll('{board}', board).replaceAll('{action}', action));
	return words.every((w) => RELAY_WORD.test(w)) ? words : null;
}

// Why a golden image may not be written to a board, [] when it may: it must be a file, and the build configuration beside it (the
// sdkconfig or config/sdkconfig.json in its folder or up to three folders above, as the guard reads an esptool image) must be there
// and enable neither Secure Boot nor Flash Encryption. An image that cannot be shown to be a plain development build is refused,
// because writing one that turns either on burns eFuses that cannot be undone.
export function goldenProblems(golden, { readFile = (p) => fs.readFileSync(p, 'utf8'), isFile = (p) => fs.statSync(p).isFile() } = {}) {
	if (!golden) return [];
	const out = [];
	const { image, offset } = golden;
	if (!(typeof image === 'string' && path.isAbsolute(image))) return ['--golden-image must be an absolute path to a .bin image'];
	let file = false;
	try {
		file = isFile(image);
	} catch {
		/* not there */
	}
	if (!file) out.push(`the golden image ${image} is not a file`);
	if (!(typeof offset === 'string' && OFFSET.test(offset)))
		out.push('--golden-offset must be a flash address in hex, like 0x0 (a merged image) or 0x10000');
	let seen = 0;
	for (const p of imageConfigs(image)) {
		let text = null;
		try {
			text = readFile(p);
		} catch {
			continue;
		}
		seen++;
		if (enablesSecurity(text))
			out.push(
				`the golden image's build configuration ${p} enables Secure Boot or Flash Encryption: only a plain development build may be written to a bench board`,
			);
	}
	if (!seen)
		out.push(
			`no build configuration beside the golden image ${image} (sdkconfig or config/sdkconfig.json in its folder or the folders above): keep the image in its build folder, so it can be shown to enable neither Secure Boot nor Flash Encryption`,
		);
	return out;
}

// -> { board } or { problems: [...] }. `existing` is the registry the board would join; `efuse` a parsed summary, when given.
export function checkBoard(input, { existing = [], efuse, golden: goldenOpts } = {}) {
	const problems = [];
	const bySocket = input.usbLocation != null || input.mac != null;
	const b = {
		id: input.id,
		chip: input.chip,
		usbSerial: input.usbSerial ?? null,
		...(bySocket ? { usbLocation: input.usbLocation ?? null, mac: typeof input.mac === 'string' ? input.mac.toLowerCase() : null } : {}),
		role: input.role ?? null,
		port: input.port ?? null,
		projects: input.projects ?? [],
		neverProvisioned: input.neverProvisioned,
	};
	// what the recovery ladder may use: a hub port to power-cycle, a relay for GPIO0/EN, a golden image (each optional)
	if (input.hub != null || input.hubPort != null) {
		b.hub = input.hub ?? null;
		b.hubPort = input.hubPort == null || input.hubPort === '' ? null : Number(input.hubPort);
	}
	if (input.relay != null) b.relay = input.relay;
	if (input.goldenImage != null || input.goldenOffset != null) b.golden = { image: input.goldenImage ?? null, offset: input.goldenOffset ?? '0x0' };
	if (b.neverProvisioned !== true)
		problems.push(
			'only a board that was never security-provisioned joins the bench: say so with --never-provisioned (no Secure Boot, no Flash Encryption, no key burned), and check it with --efuse-summary',
		);
	if (!(typeof b.id === 'string' && NAME.test(b.id))) problems.push('--id must be a short name: lower-case letters, digits, - and _ (up to 40)');
	if (!CHIPS.includes(b.chip)) problems.push(`--chip must be one of ${CHIPS.join(', ')}`);
	if (bySocket) {
		if (b.usbSerial != null) problems.push('give --usb-serial, or --usb-location with --mac for a board without a serial number, not both');
		if (!(typeof b.usbLocation === 'string' && LOCATION.test(b.usbLocation)))
			problems.push('--usb-location must be the USB socket of the board, like 1-1.2, as dev-factory boards ports shows it, given with --mac');
		if (!(b.mac && MAC.test(b.mac)))
			problems.push(
				"--mac must be the MAC address of the board's chip, like 02:00:00:aa:bb:01, as esptool chip_id prints it, given with --usb-location",
			);
	} else if (!(typeof b.usbSerial === 'string' && SERIAL.test(b.usbSerial)))
		problems.push(
			'--usb-serial must be the USB serial number of the board (letters, digits, . _ : -), as dev-factory boards ports shows it; a board without one is registered with --usb-location and --mac',
		);
	if (b.role != null && !(typeof b.role === 'string' && NAME.test(b.role)))
		problems.push('--role must be a short label: lower-case letters, digits, - and _');
	if (b.port != null && !(typeof b.port === 'string' && PORT.test(b.port)))
		problems.push('--port must be a serial device: /dev/cu.*, /dev/ttyUSB<n>, /dev/ttyACM<n> or /dev/serial/by-id/*');
	if (!(Array.isArray(b.projects) && b.projects.every((p) => typeof p === 'string' && /^[\w.-]{1,100}$/.test(p))))
		problems.push('--projects must be repository folder names, separated by commas');
	if ('hub' in b) {
		if (!(typeof b.hub === 'string' && HUB.test(b.hub)))
			problems.push(
				'--hub must be the location of a hub that switches power per port, as uhubctl lists it (1-1, 20-2.1), given with --hub-port',
			);
		if (!(Number.isInteger(b.hubPort) && b.hubPort >= 1 && b.hubPort <= 32))
			problems.push('--hub-port must be the one port of the hub the board is on (1-32), given with --hub');
	}
	if ('relay' in b) {
		const words = relayWords(b.relay);
		if (!words)
			problems.push(
				'--relay-command must be a command template of plain words (no quotes, variables or shell syntax), up to 300 characters, run without a shell',
			);
		else if (!b.relay.includes('{action}'))
			problems.push('--relay-command must name {action}: it is run with download (GPIO0 low through an EN pulse) and run (an EN pulse alone)');
	}
	if ('golden' in b) problems.push(...goldenProblems(b.golden, goldenOpts));
	if (existing.some((e) => e.id === b.id)) problems.push(`a board named ${b.id} is registered already (remove it first)`);
	const taken = (field) => b[field] != null && existing.some((e) => e[field] === b[field]);
	if (taken('usbSerial')) problems.push(`the board with USB serial ${b.usbSerial} is registered already`);
	if (taken('usbLocation')) problems.push(`a board at USB location ${b.usbLocation} is registered already`);
	if (taken('mac')) problems.push(`the board with MAC address ${b.mac} is registered already`);
	const summaryMacs = macsIn(String(valueOf(efuse?.MAC) ?? ''));
	if (b.mac && summaryMacs.length && !summaryMacs.includes(b.mac))
		problems.push(`the eFuse summary is of another chip: its MAC address is ${summaryMacs[0]}, not ${b.mac}`);
	if (efuse !== undefined) for (const p of efuseProblems(efuse)) problems.push(`the eFuse summary shows a provisioned board: ${p}`);
	if (problems.length) return { problems };
	if (efuse !== undefined) b.efuseCheckedAt = new Date().toISOString();
	b.addedAt = new Date().toISOString();
	return { board: b };
}

export function addBoard(input, { file = registryFile(), efuse, golden } = {}) {
	const reg = readRegistry(file);
	const r = checkBoard(input, { existing: reg.boards, efuse, golden });
	if (r.problems) return { ok: false, problems: r.problems };
	writeJson(file, { boards: [...reg.boards, r.board] });
	return { ok: true, board: r.board };
}

export function removeBoard(id, { file = registryFile(), dir = locksDir(), alive = isAlive, startOf: start = startOf } = {}) {
	const reg = readRegistry(file);
	if (!reg.boards.some((b) => b.id === id)) return { ok: false, problems: [`no board named ${id} is registered`] };
	const owner = readOwner(lockOf(dir, id));
	if (owner && ownerAlive(owner, { alive, startOf: start }))
		return { ok: false, problems: [`${id} is held by the run in ${owner.worktree} (${owner.key}): take its environment down first`] };
	writeJson(file, { boards: reg.boards.filter((b) => b.id !== id) });
	return { ok: true };
}

// The recovery ladder could not bring the board back: no claim hands it out until a person brings it back.
export function setOffline(id, { reason, log = null, file = registryFile(), now = () => new Date() } = {}) {
	const reg = readRegistry(file);
	if (!reg.boards.some((b) => b.id === id)) return { ok: false, problems: [`no board named ${id} is registered`] };
	const offline = { at: now().toISOString(), reason: String(reason ?? 'recovery failed').slice(0, 500), ...(log ? { log } : {}) };
	writeJson(file, { boards: reg.boards.map((b) => (b.id === id ? { ...b, offline } : b)) });
	return { ok: true, offline };
}

// A person's word that an offline board works again.
export function setOnline(id, { file = registryFile() } = {}) {
	const reg = readRegistry(file);
	const b = reg.boards.find((x) => x.id === id);
	if (!b) return { ok: false, problems: [`no board named ${id} is registered`] };
	if (!b.offline) return { ok: false, problems: [`${id} is not offline`] };
	writeJson(file, { boards: reg.boards.map((x) => (x.id === id ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'offline')) : x)) });
	return { ok: true };
}

// ---- finding a board's port, by its USB serial number or its USB location ----

// What a port is looked up by: the board's serial number, or the socket it is in.
export const usbOf = (b) => b.usbSerial ?? (b.usbLocation ? { location: b.usbLocation } : null);
// The same for a person to read.
export const usbText = (b) => b.usbSerial ?? `USB location ${b.usbLocation}, MAC ${b.mac}`;

// macOS packs the location in 32 bits: the bus in the top byte, then one hex digit per hub port, ended by zeros.
const locationOf = (hex) => {
	const ports = hex.slice(2).replace(/0.*$/, '');
	return ports ? `${parseInt(hex.slice(0, 2), 16)}-${[...ports].map((d) => parseInt(d, 16)).join('.')}` : null;
};

// The USB devices with a serial port in `ioreg -r -c IOUSBHostDevice -l` text -> [{ port, serial, location }]. Devices behind a hub
// are nested in the hub's block, so a property belongs to the nearest USB device above it in the tree, by indentation: taken in
// reading order, the serial of one device would be given to the port of the next one that has none.
function ioregPorts(text) {
	const out = [];
	let above = [];
	for (const line of String(text ?? '').split('\n')) {
		const at = line.search(/\+-o /);
		if (at >= 0 && /^[\s|]*$/.test(line.slice(0, at))) {
			above = above.filter((d) => d.at < at);
			if (/<class IOUSBHostDevice\b/.test(line)) {
				const loc = /@([0-9a-f]{8})\s+<class/i.exec(line);
				above.push({ at, serial: null, location: loc ? locationOf(loc[1]) : null, found: false });
			}
			continue;
		}
		const dev = above.at(-1);
		if (!dev) continue;
		const s = /"(?:USB Serial Number|kUSBSerialNumberString)"\s*=\s*"([^"]*)"/.exec(line);
		if (s) dev.serial ??= s[1] || null;
		const c = /"IOCalloutDevice"\s*=\s*"(\/dev\/cu\.[^"]+)"/.exec(line);
		if (c && !dev.found) {
			dev.found = true;
			out.push({ port: c[1], serial: dev.serial, location: dev.location });
		}
	}
	return out;
}

// The /dev/cu.* port of each USB device that has a serial number, by that number.
export function parseIoreg(text) {
	const out = new Map();
	for (const d of ioregPorts(text)) if (d.serial && !out.has(d.serial)) out.set(d.serial, d.port);
	return out;
}

// The tty of the USB device at a location, through sysfs: its interfaces are folders named <location>:<config>.<interface>, holding
// ttyUSB<n> (a USB-serial chip) or tty/ttyACM<n> (a chip's own USB port).
function sysfsPort(location, readdir) {
	const ls = (d) => {
		try {
			return readdir(d);
		} catch {
			return [];
		}
	};
	for (const i of ls(SYSFS_USB)
		.filter((n) => n.startsWith(`${location}:`))
		.sort()) {
		const inside = ls(`${SYSFS_USB}/${i}`);
		const tty = [...inside, ...(inside.includes('tty') ? ls(`${SYSFS_USB}/${i}/tty`) : [])].find((n) => /^tty(USB|ACM)\d+$/.test(n));
		if (tty) return `/dev/${tty}`;
	}
	return null;
}

// A /dev/serial/by-id name carries the serial as a word of its own: usb-<vendor>_<product>_<serial>-if00[-port0].
const byIdHas = (name, serial) => {
	const esc = serial.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(^|[_-])${esc}(-if\\d+|-port\\d+|$)`).test(name);
};
const readIoreg = (run) => ioregPorts(run('ioreg', ['-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0']).stdout);

// Every USB serial port plugged in now -> [{ port, serial, location }]: what a person registering a board reads. Opens none of them.
export function serialPorts({
	platform = process.platform,
	run = runCmd,
	readdir = fs.readdirSync,
	readFile = (f) => fs.readFileSync(f, 'utf8'),
} = {}) {
	if (platform === 'darwin') return readIoreg(run);
	let names = [];
	try {
		names = readdir(SYSFS_USB);
	} catch {
		/* no USB here */
	}
	const serialOf = (location) => {
		try {
			return readFile(`${SYSFS_USB}/${location}/serial`).trim() || null;
		} catch {
			return null;
		}
	};
	return names
		.filter((n) => LOCATION.test(n))
		.map((location) => ({ port: sysfsPort(location, readdir), serial: serialOf(location), location }))
		.filter((d) => d.port);
}

// -> (usbOf(board)) => port | null. The system is read once per resolver.
export function portResolver({ platform = process.platform, run = runCmd, readdir = fs.readdirSync } = {}) {
	let ports = null;
	return (usb) => {
		const serial = typeof usb === 'string' && usb ? usb : null;
		const location = typeof usb?.location === 'string' && LOCATION.test(usb.location) ? usb.location : null;
		if (!serial && !location) return null;
		if (platform === 'darwin') {
			if (!ports) ports = readIoreg(run);
			const p = ports.find((d) => (serial ? d.serial === serial : d.location === location))?.port;
			return p && PORT.test(p) ? p : null;
		}
		if (location) return sysfsPort(location, readdir);
		if (!ports) {
			try {
				ports = readdir('/dev/serial/by-id');
			} catch {
				ports = [];
			}
		}
		const name = ports.find((n) => byIdHas(n, serial));
		return name ? `/dev/serial/by-id/${name}` : null;
	};
}

// The MAC addresses in esptool or espefuse text, lower case. Some chips print a long address and then the base one.
function macsIn(text) {
	return [...String(text ?? '').matchAll(/(?<![0-9a-f:])(?:[0-9a-f]{2}:){5}[0-9a-f]{2}(?![0-9a-f:])/gi)].map((m) => m[0].toLowerCase());
}
// Whether esptool's output is of the board: 'ok', 'wrong' (another chip answered), or 'unread' (it names no MAC address).
export function macState(board, output) {
	const macs = macsIn(output);
	if (!macs.length) return { state: 'unread', mac: null };
	return macs.includes(board.mac) ? { state: 'ok', mac: board.mac } : { state: 'wrong', mac: macs[0] };
}
// environment.hil.python as a path: a leading ~/ is the home folder.
const hostPython = (setting) => (setting?.startsWith('~/') ? path.join(os.homedir(), setting.slice(2)) : setting || 'python3');
// Reads which chip is on `port`, for a board registered by its USB location. It resets the chip, so only the holder of the board's
// lock calls it. -> { state: ok|wrong|unread, mac, output, exitCode }
export function identifyBoard(board, port, { python = 'python3', exec = spawnSync } = {}) {
	const r = exec(python, ['-m', 'esptool', '--chip', board.chip, '--port', port, 'chip_id'], {
		encoding: 'utf8',
		timeout: IDENTIFY_SECONDS * 1000,
		killSignal: 'SIGKILL',
	});
	const missing = r.error?.code === 'ENOENT';
	const output = `${r.stdout ?? ''}${r.stderr ?? ''}${missing ? `\n[${python} could not be started]\n` : ''}`;
	const exitCode = missing ? 127 : r.status ?? 124;
	return { ...(exitCode === 0 ? macState(board, output) : { state: 'unread', mac: null }), output, exitCode };
}

// ---- the lock ----

function readOwner(lock) {
	const j = readJson(path.join(lock, 'owner.json'));
	return j && Number.isInteger(j.pid) && typeof j.worktree === 'string' ? j : null;
}
const squash = (s) =>
	String(s ?? '')
		.trim()
		.replace(/\s+/g, ' ');
const ownerAlive = (owner, { alive, startOf: start }) => {
	if (!alive(owner.pid)) return false;
	if (!owner.start) return true;
	const seen = start(owner.pid);
	return !seen || squash(seen) === squash(owner.start);
};
const ageMs = (p, now) => {
	try {
		return now() - fs.statSync(p).mtimeMs;
	} catch {
		return 0;
	}
};
const ownerText = (lock) => {
	try {
		return fs.readFileSync(path.join(lock, 'owner.json'), 'utf8');
	} catch {
		return null;
	}
};
// Nobody holds it: its owner is not running, or it has had no owner for longer than the winner of the mkdir needs to write one.
const abandoned = (lock, opts) => {
	const owner = readOwner(lock);
	if (!owner) return ageMs(lock, opts.now) > opts.graceMs;
	return !ownerAlive(owner, opts);
};

function writeOwner(lock, owner) {
	const tmp = path.join(lock, `owner.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(owner) + '\n');
	fs.renameSync(tmp, path.join(lock, 'owner.json'));
}

// Removes the lock when it is still exactly what was seen and still abandoned: one reclaimer at a time (a reclaimer that died
// leaves its mutex, cleared once it is a minute old), the stale lock renamed aside first.
function takeOver(lock, seen, opts) {
	const mutex = `${lock}.reclaim`;
	try {
		fs.mkdirSync(mutex);
	} catch {
		if (ageMs(mutex, opts.now) > 60000) fs.rmSync(mutex, { recursive: true, force: true });
		return false;
	}
	try {
		if (ownerText(lock) !== seen || !fs.existsSync(lock) || !abandoned(lock, opts)) return false;
		const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
		try {
			fs.renameSync(lock, aside);
		} catch {
			return false;
		}
		// a release and a fresh mkdir slipped in between the read and the rename: that lock is someone's, put it back
		if (ownerText(aside) !== seen) {
			try {
				fs.renameSync(aside, lock);
			} catch {
				/* the place is taken again: the newer lock stands */
			}
			return false;
		}
		fs.rmSync(aside, { recursive: true, force: true });
		return true;
	} finally {
		fs.rmSync(mutex, { recursive: true, force: true });
	}
}

// One attempt at a board's lock for `owner`. -> 'taken' | 'mine' (the worktree held it already: its owner is renewed) | 'busy'
function tryLock(lock, owner, opts) {
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	for (let i = 0; i < 2; i++) {
		try {
			fs.mkdirSync(lock);
			writeOwner(lock, owner);
			return 'taken';
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
		}
		const seen = ownerText(lock);
		const held = readOwner(lock);
		if (held && realOr(held.worktree) === realOr(owner.worktree)) {
			writeOwner(lock, { ...owner, claimedAt: held.claimedAt ?? owner.claimedAt });
			return 'mine';
		}
		if (!(abandoned(lock, opts) && takeOver(lock, seen, opts))) return 'busy';
	}
	return 'busy';
}

const lockOptions = ({ alive = isAlive, startOf: start = startOf, now = Date.now, graceMs = GRACE_MS } = {}) => ({
	alive,
	startOf: start,
	now,
	graceMs,
});

// The boards a run may use: the chip and the label (or id) it asks for, and the projects a board is lent to.
export function matching(boards, { board, chip, project } = {}) {
	return boards.filter(
		(b) =>
			b.neverProvisioned === true &&
			(!chip || b.chip === chip) &&
			(!board || b.role === board || b.id === board) &&
			(!(Array.isArray(b.projects) && b.projects.length) || (project && b.projects.includes(project))),
	);
}
const wanted = ({ board, chip }) => [chip && `chip ${chip}`, board && `board ${board}`].filter(Boolean).join(' and ') || 'any board';

// Claims a free matching board that is plugged in, for `worktree`. A board the worktree holds already comes first (a resumed task
// keeps its board). -> { ok: true, board, port, lock, owner } | { ok: false, code: 75|1, reason }
export function claim({
	worktree,
	key,
	pid,
	start = null,
	board,
	chip,
	project,
	file = registryFile(),
	dir = locksDir(),
	resolve = portResolver(),
	identify = identifyBoard,
	...rest
} = {}) {
	if (!worktree || !path.isAbsolute(worktree)) throw new Error('an absolute --worktree is required');
	if (!(Number.isInteger(pid) && pid > 0)) throw new Error('an owner pid is required');
	const opts = lockOptions(rest);
	const registered = matching(readRegistry(file).boards, { board, chip, project });
	if (!registered.length)
		return {
			ok: false,
			code: 1,
			reason: `no registered board matches ${wanted({ board, chip })}${project ? ` for ${project}` : ''}: a person adds one with dev-factory boards add (see the Hardware bench section of docs/reference/environments.md)`,
		};
	// a board the recovery ladder took offline waits for a person, whoever held it before
	const candidates = registered.filter((b) => !b.offline);
	if (!candidates.length)
		return {
			ok: false,
			code: 75,
			reason: `every board that matches ${wanted({ board, chip })} is offline (${registered.map((b) => b.id).join(', ')}): a person checks it and runs dev-factory boards online --id <id>`,
		};
	const wt = realOr(worktree);
	const mineFirst = [...candidates].sort(
		(a, b) => Number(readOwner(lockOf(dir, b.id))?.worktree === wt) - Number(readOwner(lockOf(dir, a.id))?.worktree === wt),
	);
	const unplugged = [];
	const wrong = [];
	let busy = 0;
	for (const b of mineFirst) {
		const port = resolve(usbOf(b));
		if (!port) {
			unplugged.push(b.id);
			continue;
		}
		const owner = {
			worktree: wt,
			key: key ?? null,
			pid,
			...(start ? { start: squash(start) } : {}),
			board: b.id,
			port,
			usbSerial: b.usbSerial ?? null,
			...(b.mac ? { usbLocation: b.usbLocation, mac: b.mac } : {}),
			chip: b.chip,
			claimedAt: new Date().toISOString(),
		};
		const lock = lockOf(dir, b.id);
		const got = tryLock(lock, owner, opts);
		if (got === 'busy') {
			busy++;
			continue;
		}
		// Another chip in the board's socket is not the board. One that does not answer may be: it is claimed, so the walk can climb the
		// recovery ladder for it, and the walk flashes nothing before the MAC address matches.
		if (b.mac) {
			const id = identify(b, port);
			if (id.state === 'wrong') {
				dropLock(lock);
				wrong.push(`${b.id} has another chip in its socket ${b.usbLocation} (MAC ${id.mac}, not ${b.mac})`);
				continue;
			}
		}
		// a board it held before and could not keep (unplugged since) is given back: a run holds one board
		for (const h of heldLocks(wt, dir)) if (h.id !== b.id) dropLock(h.lock);
		return { ok: true, board: b, port, lock, owner, renewed: got === 'mine' };
	}
	const parts = [
		busy && `${busy} held by other runs`,
		unplugged.length && `${unplugged.join(', ')} not plugged in (no USB device with its serial, or none in its socket)`,
		...wrong,
	].filter(Boolean);
	return { ok: false, code: 75, reason: `no free board for ${wanted({ board, chip })}: ${parts.join('; ')}` };
}

// The locks `worktree` holds -> [{ id, lock, owner }]
function heldLocks(worktree, dir) {
	const wt = realOr(worktree);
	let names = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.filter((n) => /^[a-z0-9][a-z0-9_-]*\.lock$/.test(n))
		.map((n) => ({ id: n.slice(0, -5), lock: path.join(dir, n), owner: readOwner(path.join(dir, n)) }))
		.filter((h) => h.owner && realOr(h.owner.worktree) === wt);
}

// Renamed aside before it is removed, so a claimer never sees half a lock. -> whether this call removed it
function dropLock(lock) {
	const aside = `${lock}.released-${process.pid}-${Date.now()}`;
	try {
		fs.renameSync(lock, aside);
	} catch {
		return false;
	}
	fs.rmSync(aside, { recursive: true, force: true });
	return true;
}

// Gives back every board `worktree` holds, whatever its owner pid: the run is going down. -> [{ id, port }]
export function release({ worktree, dir = locksDir() } = {}) {
	return heldLocks(worktree, dir)
		.filter((h) => dropLock(h.lock))
		.map((h) => ({ id: h.id, port: h.owner.port ?? null }));
}

// After the recovery ladder power-cycled a board its port can have a new name: the lock's record follows it, so the retry and the
// guard see where the board is now. Only the lock `worktree` holds is changed.
export function repoint({ worktree, port, dir = locksDir() } = {}) {
	if (!(typeof port === 'string' && PORT.test(port))) return false;
	const h = heldLocks(worktree, dir)[0];
	if (!h) return false;
	writeOwner(h.lock, { ...h.owner, port });
	return true;
}

// The board `worktree` holds while its owner is running -> { id, port, usbSerial, chip, key, mac? } | null. Read from the lock folder,
// which a run cannot write (the machine folder), never from env.json, which it can.
// anyOwner: the lock names the worktree, whether or not its owner still runs (e2e-env.sh verify of a resumed task, whose pass ended:
// up takes the lock back for the new owner, and only another claim could have taken it meanwhile).
export function heldBoard({ worktree, dir = locksDir(), anyOwner = false, ...rest } = {}) {
	if (!worktree) return null;
	const opts = lockOptions(rest);
	const h = heldLocks(worktree, dir).find((x) => anyOwner || ownerAlive(x.owner, opts));
	if (!h) return null;
	const { port = null, usbSerial = null, chip = null, key = null, mac = null } = h.owner;
	return { id: h.id, port, usbSerial, chip, key, ...(mac ? { mac } : {}), lock: h.lock };
}

// The lock the shell guard hands to firmware-guard.mjs: only for the flasher role, and only when the lock folder says the run's own
// worktree holds a board now. Any other role, or a run that only wrote a boardLock into its env.json, gets none.
export function boardLockFor({ role, worktree, dir = locksDir(), ...rest } = {}) {
	if (role !== 'flasher' || !worktree) return null;
	return heldBoard({ worktree, dir, ...rest });
}

// How many matching boards no live run holds: what a hil repository may start at once.
export function freeCount(args = {}) {
	return benchCount(args).free;
}
// -> { matching, free, offline }: the boards the run may use, how many of them are online and no live run holds, and how many the
// recovery ladder took offline
export function benchCount({ board, chip, project, file = registryFile(), dir = locksDir(), ...rest } = {}) {
	const opts = lockOptions(rest);
	const boards = matching(readRegistry(file).boards, { board, chip, project });
	const free = boards.filter((b) => {
		if (b.offline) return false;
		const lock = lockOf(dir, b.id);
		return !fs.existsSync(lock) || abandoned(lock, opts);
	}).length;
	return { matching: boards.length, free, offline: boards.filter((b) => b.offline).length };
}

// The registry with each board's holder, for list.
export function listBoards({ file = registryFile(), dir = locksDir(), ...rest } = {}) {
	const opts = lockOptions(rest);
	return readRegistry(file).boards.map((b) => {
		const lock = lockOf(dir, b.id);
		const owner = fs.existsSync(lock) ? readOwner(lock) : null;
		const live = owner && ownerAlive(owner, opts);
		return { ...b, heldBy: live ? { worktree: owner.worktree, key: owner.key, pid: owner.pid } : null };
	});
}

if (isMain(import.meta.url)) {
	const [verb, ...argv] = process.argv.slice(2);
	const val = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
	const out = (o) => console.log(JSON.stringify(o));
	const fail = (problems) => {
		for (const p of problems) console.error(`boards: ${p}`);
		process.exit(1);
	};
	try {
		if (verb === 'list') {
			const boards = listBoards();
			if (argv.includes('--json')) out({ boards });
			else if (!boards.length) console.log(`no boards registered (${registryFile()}); a person adds one with dev-factory boards add`);
			else
				for (const b of boards)
					console.log(
						[
							b.id,
							b.chip,
							b.role ?? '-',
							usbText(b),
							b.port ?? '-',
							b.projects?.length ? b.projects.join(',') : 'all projects',
							b.offline
								? `offline since ${b.offline.at} (${b.offline.reason})`
								: b.heldBy
									? `held by ${b.heldBy.key ?? b.heldBy.worktree}`
									: 'free',
						].join('  '),
					);
		} else if (verb === 'ports') {
			const ports = serialPorts();
			if (argv.includes('--json')) out({ ports });
			else if (!ports.length) console.log('no USB serial port is plugged in (a charge-only cable shows none)');
			else for (const p of ports) console.log(`${p.port}  USB serial ${p.serial ?? 'none'}  USB location ${p.location ?? 'unknown'}`);
		} else if (verb === 'add') {
			let efuse;
			if (val('efuse-summary') !== undefined) {
				try {
					efuse = JSON.parse(fs.readFileSync(val('efuse-summary'), 'utf8'));
				} catch (e) {
					fail([`could not read the eFuse summary ${val('efuse-summary')}: ${e.message}`]);
				}
			}
			const projects =
				val('projects') === undefined
					? []
					: val('projects')
							.split(',')
							.map((s) => s.trim())
							.filter(Boolean);
			const r = addBoard(
				{
					id: val('id'),
					chip: val('chip'),
					usbSerial: val('usb-serial'),
					usbLocation: val('usb-location'),
					mac: val('mac'),
					role: val('role'),
					port: val('port'),
					projects,
					neverProvisioned: argv.includes('--never-provisioned') ? true : undefined,
					hub: val('hub'),
					hubPort: val('hub-port'),
					relay: val('relay-command'),
					goldenImage: val('golden-image') === undefined ? undefined : path.resolve(val('golden-image')),
					goldenOffset: val('golden-offset'),
				},
				{ efuse },
			);
			if (!r.ok) fail(r.problems);
			console.log(
				`boards: added ${r.board.id} (${r.board.chip}, ${r.board.usbSerial ? 'USB serial ' : ''}${usbText(r.board)})${r.board.efuseCheckedAt ? ', eFuse summary checked' : ''}`,
			);
		} else if (verb === 'remove') {
			const r = removeBoard(val('id'));
			if (!r.ok) fail(r.problems);
			console.log(`boards: removed ${val('id')}`);
		} else if (verb === 'online') {
			const r = setOnline(val('id'));
			if (!r.ok) fail(r.problems);
			console.log(`boards: ${val('id')} is back on the bench`);
		} else if (verb === 'claim') {
			if (!val('worktree')) fail(['claim needs --worktree']);
			const pid = ownerPid();
			const r = claim({
				worktree: path.resolve(val('worktree') ?? ''),
				key: val('key'),
				pid,
				start: startOf(pid),
				board: val('board') || undefined,
				chip: val('chip') || undefined,
				project: val('project') || undefined,
				identify: (b, port) => identifyBoard(b, port, { python: hostPython(val('python')) }),
			});
			if (!r.ok) {
				out({ ok: false, reason: r.reason });
				process.exit(r.code);
			}
			out({
				ok: true,
				id: r.board.id,
				chip: r.board.chip,
				role: r.board.role ?? null,
				usbSerial: r.board.usbSerial ?? null,
				...(r.board.mac ? { usbLocation: r.board.usbLocation, mac: r.board.mac } : {}),
				port: r.port,
				lock: r.lock,
				renewed: r.renewed,
			});
		} else if (verb === 'release') {
			if (!val('worktree')) fail(['release needs --worktree']);
			out({ released: release({ worktree: path.resolve(val('worktree')) }) });
		} else if (verb === 'held') {
			if (!val('worktree')) fail(['held needs --worktree']);
			out(heldBoard({ worktree: path.resolve(val('worktree')), anyOwner: argv.includes('--any-owner') }) ?? {});
		} else if (verb === 'free') {
			const n = benchCount({ board: val('board') || undefined, chip: val('chip') || undefined, project: val('project') || undefined });
			console.log(argv.includes('--json') ? JSON.stringify(n) : String(n.free));
		} else {
			console.error(
				'usage: boards.mjs list [--json] | ports [--json] | add --id ID --chip CHIP (--usb-serial SERIAL | --usb-location LOC --mac MAC) --never-provisioned [--role LABEL] [--port PATH] [--projects a,b] [--efuse-summary FILE] [--hub LOC --hub-port N] [--relay-command TEMPLATE] [--golden-image FILE [--golden-offset HEX]] | remove --id ID | online --id ID | claim --worktree W --key KEY [--board LABEL] [--chip CHIP] [--project NAME] [--python PY] | release --worktree W | held --worktree W [--any-owner] | free [--board LABEL] [--chip CHIP] [--project NAME] [--json]',
			);
			process.exit(3);
		}
	} catch (e) {
		console.error(`boards: ${e.message}`);
		process.exit(1);
	}
}
