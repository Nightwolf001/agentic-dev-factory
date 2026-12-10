// Firmware rules for the shell guard. Some ESP32 operations cannot be undone: an eFuse burn, a signing key made or used by an agent,
// a board flashed with Secure Boot or Flash Encryption switched on. They are refused here, in the guard every command of a run
// passes through, so that no role, budget or `blocked.agentDecides` can wait them out. A person runs them, outside a run.
//
// Flashing and erasing a board is allowed only to the flasher role while it holds that board's lock (ctx.boardLock): a board is one
// physical thing that two runs cannot share, and an upload port written in a project file would flash whatever sits on it.
// A serial monitor never ends on its own, so one without a `timeout` wrapper is refused.
import fs from 'node:fs';
import path from 'node:path';

const base = (t) =>
	String(t ?? '')
		.replace(/^\\/, '')
		.replace(/^.*\//, '');
const tool = (t) => base(t).toLowerCase().replace(/\.py$/, '');

// The human gates the refusals name, so the message says who runs the command instead.
export const EFUSE_WHY =
	"eFuse burns and read/write protection cannot be undone; provisioning a board (eFuses, Secure Boot, Flash Encryption) is a person's step (human gate G8), never a run's";
export const SIGNING_WHY =
	'signing keys are made and used only by a person, outside any run (human gate G8: production signing); a run never generates or signs with a key';
export const FLASH_WHY =
	"flashing or erasing a board is the flasher's alone, while it holds that board's lock; a board is one physical device that no two runs share, and an upload port in a project file would flash whatever is plugged in";
export const SECURE_WHY =
	"this build enables Secure Boot or Flash Encryption: flashing it to a board burns eFuses that cannot be undone, so it is a person's step (human gate G8)";
export const MONITOR_WHY = 'a serial monitor never ends on its own; wrap it in a timeout (timeout 30 idf.py monitor) so the run is not stuck';

const IDF_FLASH = new Set(
	[
		'flash',
		'app-flash',
		'bootloader-flash',
		'partition-table-flash',
		'encrypted-flash',
		'encrypted-app-flash',
		'erase-flash',
		'erase-otadata',
		'dfu-flash',
	].flatMap((a) => [a, a.replace(/-/g, '_')]),
);
const IDF_EFUSE = /^efuse[-_](burn|burn[-_]key|read[-_]protect|write[-_]protect)$/;
const IDF_SIGN = /^secure[-_](generate|sign)/;
const ESPEFUSE_DENY = /^(burn|write[-_]protect|read[-_]protect|execute[-_]scripts|set[-_]flash[-_]voltage)/;
const ESPSECURE_DENY = /^(sign|generate)/;
const ESPTOOL_FLASH = /^(write[-_]flash|erase[-_]flash|erase[-_]region)$/;
const PIO_FLASH_TARGET = /^(upload\w*|erase\w*|program\w*)$/;
const PIO_HOST_ENV = /native|host|linux|desktop/i;
const PYTHON = /^python[\d.]*$|^pypy[\d.]*$/;

// Options of `docker compose`, its `exec`, and `docker exec` that take a value, so the word after them is not the service or command.
const COMPOSE_VALUE = new Set([
	'-f',
	'--file',
	'-p',
	'--project-name',
	'--env-file',
	'--profile',
	'--project-directory',
	'--ansi',
	'--progress',
	'--parallel',
]);
const EXEC_VALUE = new Set(['-u', '--user', '-w', '--workdir', '-e', '--env', '--env-file', '--index', '--detach-keys']);
const pastOptions = (words, valued) => {
	let i = 0;
	while (i < words.length && words[i].startsWith('-')) i += valued.has(words[i]) ? 2 : 1;
	return i;
};

// The program a segment really runs past `python -m x`, `python path/x.py`, `uv run x`, `pio pkg exec -- x`, a container exec
// (`docker compose ... exec -T fw x`, `docker exec c x`), the idf image's entrypoint (`/opt/esp/entrypoint.sh x`) and a timeout
// inside them, and its words. timed: a timeout was among the wrappers, so a monitor there ends on its own.
function program(cmd, args) {
	let c = tool(cmd);
	let a = args;
	let timed = false;
	for (let i = 0; i < 8; i++) {
		if (PYTHON.test(c)) {
			const j = a.findIndex((w) => !w.startsWith('-'));
			if (a[0] === '-m' && a[1]) [c, a] = [tool(a[1]), a.slice(2)];
			else if (j >= 0 && /\.py$/i.test(a[j])) [c, a] = [tool(a[j]), a.slice(j + 1)];
			else break;
		} else if ((c === 'uv' || c === 'pipx' || c === 'uvx') && (a[0] === 'run' || c === 'uvx')) {
			const rest = c === 'uvx' ? a : a.slice(1);
			const j = rest.findIndex((w) => !w.startsWith('-'));
			if (j < 0) break;
			[c, a] = [tool(rest[j]), rest.slice(j + 1)];
		} else if ((c === 'pio' || c === 'platformio') && a[0] === 'pkg' && a[1] === 'exec' && a.includes('--')) {
			const rest = a.slice(a.indexOf('--') + 1);
			[c, a] = [tool(rest[0]), rest.slice(1)];
		} else if ((c === 'docker' && (a[0] === 'compose' || a[0] === 'exec')) || c === 'docker-compose') {
			// a command run in the toolchain container is the same command: the container is where the builds run
			let rest = c === 'docker' ? a.slice(1) : a;
			if (c === 'docker-compose' || a[0] === 'compose') {
				const sub = pastOptions(rest, COMPOSE_VALUE);
				if (rest[sub] !== 'exec') break;
				rest = rest.slice(sub + 1);
			}
			// past exec's options and the service (or container) name
			const inner = rest.slice(pastOptions(rest, EXEC_VALUE) + 1);
			if (!inner.length) break;
			[c, a] = [tool(inner[0]), inner.slice(1)];
		} else if (c === 'entrypoint.sh' && a.length) {
			[c, a] = [tool(a[0]), a.slice(1)];
		} else if ((c === 'timeout' || c === 'gtimeout') && a.length) {
			let j = pastOptions(a, new Set(['-k', '--kill-after', '-s', '--signal']));
			if (/^\d/.test(a[j] ?? '')) j++;
			if (j >= a.length) break;
			timed = true;
			[c, a] = [tool(a[j]), a.slice(j + 1)];
		} else break;
	}
	return { prog: c, words: a, timed };
}

// The value of an option written as `-x v`, `--long v` or `--long=v`.
function optionValue(words, names) {
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		for (const n of names) {
			if (w === n && i + 1 < words.length) return words[i + 1];
			if (n.startsWith('--') && w.startsWith(n + '=')) return w.slice(n.length + 1);
			if (!n.startsWith('--') && w.startsWith(n) && w.length > n.length) return w.slice(n.length);
		}
	}
	return null;
}

const readText = (p) => {
	try {
		return fs.readFileSync(p, 'utf8');
	} catch {
		return null;
	}
};
const SECURE_KEYS = ['SECURE_BOOT', 'SECURE_FLASH_ENC_ENABLED'];
// Whether an sdkconfig (text) or sdkconfig.json enables Secure Boot or Flash Encryption.
export function enablesSecurity(text) {
	if (typeof text !== 'string') return false;
	if (SECURE_KEYS.some((k) => new RegExp(`^\\s*CONFIG_${k}\\s*=\\s*y\\s*$`, 'm').test(text))) return true;
	try {
		const json = JSON.parse(text);
		return SECURE_KEYS.some((k) => json?.[k] === true);
	} catch {
		return false;
	}
}
// The build configurations a flash from this project would use: the project's sdkconfig (and a pio env's sdkconfig.<env>) and the
// build folder's config/sdkconfig.json.
function projectConfigs(dir, buildDir) {
	const out = [path.join(dir, 'sdkconfig'), path.join(dir, buildDir || 'build', 'config', 'sdkconfig.json')];
	try {
		for (const f of fs.readdirSync(dir)) if (/^sdkconfig\.(?!defaults|old|ci)/.test(f)) out.push(path.join(dir, f));
	} catch {
		/* no folder: nothing more to read */
	}
	try {
		const pioBuild = path.join(dir, '.pio', 'build');
		for (const env of fs.readdirSync(pioBuild)) out.push(path.join(pioBuild, env, 'config', 'sdkconfig.json'));
	} catch {
		/* not a PlatformIO project */
	}
	return out;
}
// For an image flashed by esptool: the configurations in its folder and up to three folders above it.
export function imageConfigs(image) {
	const out = [];
	let dir = path.dirname(image);
	for (let i = 0; i < 4; i++) {
		out.push(path.join(dir, 'config', 'sdkconfig.json'), path.join(dir, 'sdkconfig'));
		const up = path.dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	return out;
}

// -> { kind: 'efuse'|'sign'|'flash'|'monitor', configs: [paths], timed } for a firmware command that is gated, else null.
export function classify(cmd, args, cwd = process.cwd()) {
	const { prog, words, timed } = program(cmd, args);
	const at = (p) => path.resolve(cwd, p);
	const monitor = timed ? { kind: 'monitor', timed } : { kind: 'monitor' };
	if (prog === 'espefuse') {
		const sub = words.find((w) => !w.startsWith('-') && ESPEFUSE_DENY.test(w));
		return sub ? { kind: 'efuse' } : null;
	}
	if (prog === 'espsecure') {
		const sub = words.find((w) => !w.startsWith('-'));
		return sub && ESPSECURE_DENY.test(sub) ? { kind: 'sign' } : null;
	}
	if (prog === 'esptool') {
		const i = words.findIndex((w) => ESPTOOL_FLASH.test(w));
		if (i < 0) return null;
		// write_flash <addr> <file> ...: every word after the sub-command that is not an option or an address is an image
		const images = words.slice(i + 1).filter((w) => !w.startsWith('-') && !/^(0x[0-9a-f]+|\d+)$/i.test(w));
		return { kind: 'flash', configs: images.flatMap((f) => imageConfigs(at(f))) };
	}
	if (prog === 'idf') {
		const actions = words.filter((w) => !w.startsWith('-'));
		if (actions.some((a) => IDF_EFUSE.test(a))) return { kind: 'efuse' };
		if (actions.some((a) => IDF_SIGN.test(a))) return { kind: 'sign' };
		// qemu runs an emulator: its flash image is a file, and its monitor blocks like a board's
		const emulated = actions.includes('qemu');
		if (!emulated && actions.some((a) => IDF_FLASH.has(a))) {
			const dir = at(optionValue(words, ['-C', '--project-dir']) ?? '.');
			const build = optionValue(words, ['-B', '--build-dir']);
			return { kind: 'flash', configs: projectConfigs(dir, build) };
		}
		if (actions.includes('monitor')) return monitor;
		return null;
	}
	if (prog === 'pio' || prog === 'platformio') {
		const dir = at(optionValue(words, ['-d', '--project-dir']) ?? '.');
		if (words[0] === 'device' && words[1] === 'monitor') return monitor;
		if (words[0] === 'run') {
			const targets = [];
			for (let i = 1; i < words.length; i++) {
				if ((words[i] === '-t' || words[i] === '--target') && words[i + 1]) targets.push(words[++i]);
				else if (words[i].startsWith('--target=')) targets.push(words[i].slice(9));
				else if (/^-t\S/.test(words[i])) targets.push(words[i].slice(2));
			}
			if (targets.some((t) => PIO_FLASH_TARGET.test(t)) || words.some((w) => w === '--upload-port' || w.startsWith('--upload-port=')))
				return { kind: 'flash', configs: projectConfigs(dir) };
			if (targets.includes('monitor')) return monitor;
			return null;
		}
		// pio test uploads the test firmware to a board, unless it runs on the host or is told not to upload
		if (words[0] === 'test') {
			if (words.includes('--without-uploading')) return null;
			const envs = [];
			for (let i = 1; i < words.length; i++) {
				if ((words[i] === '-e' || words[i] === '--environment') && words[i + 1]) envs.push(words[++i]);
				else if (words[i].startsWith('--environment=')) envs.push(words[i].slice(14));
			}
			if (envs.length && envs.every((e) => PIO_HOST_ENV.test(e))) return null;
			return { kind: 'flash', configs: projectConfigs(dir) };
		}
		if (words[0] === 'debug') return { kind: 'flash', configs: projectConfigs(dir) };
		return null;
	}
	if (prog === 'openocd') {
		const text = words.join(' ');
		if (/\bprogram(_esp)?\b|\bflash\s+(write|erase)/.test(text)) return { kind: 'flash', configs: [] };
		return null;
	}
	return null;
}

// ---- Serial ports ----
// A board's serial port is the flasher's alone, while it holds that board's lock: what a builder or a reviewer read from a port, or
// wrote to it, would be whatever board is plugged in (maybe one another run holds), and esptool resets the chip it talks to. So any
// command that opens a serial port, or talks to a chip through one, is refused to every other role. esptool and espefuse without
// --port scan every port and talk to the first chip that answers, so a chip-talking sub-command is refused with or without a port.
export const SERIAL_WHY =
	"a board's serial port is the flasher's alone, while it holds that board's lock (scripts/flasher.mjs runs the board for it); a builder, reviewer or debugger never opens a port or talks to a chip: esptool and espefuse without --port scan every port and reset whatever answers";

// esptool sub-commands that work on files only; any other one talks to a chip.
const ESPTOOL_OFFLINE = /^(image[-_]info|merge[-_]bin|elf2image|make[-_]image|version)$/;
// The device files of serial ports: macOS /dev/cu.* and /dev/tty.*, Linux ttyUSB, ttyACM, ttyS, ttyAMA and /dev/serial/by-id.
export const SERIAL_DEVICE = /^\/dev\/(cu\.|tty\.|tty(USB|ACM|S|AMA)\d|serial\/)/;
const SERIAL_REDIRECT = /(^|[^\w-])\d?[<>]{1,2}&?\s*\/dev\/(cu\.|tty\.|tty(USB|ACM|S|AMA)\d|serial\/)/;
// Terminal programs that exist to open a serial port.
const SERIAL_TERMINALS = new Set(['picocom', 'minicom', 'tio', 'cu', 'miniterm', 'serial.tools.miniterm', 'pyserial-miniterm', 'putty', 'plink']);
// Listing or reading the metadata of a device file does not open it.
const LISTS_ONLY = new Set(['ls', 'stat', 'test', '[']);
const SEARCHES = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const word = (w) => String(w).toLowerCase().replace(/_/g, '-');
const isHelp = (words) => words.some((w) => w === '-h' || w === '--help');
// A port given as a network socket (QEMU's or Wokwi's serial over TCP) is not a board.
const socketPort = (v) => typeof v === 'string' && /^socket:\/\//.test(v);

// Whether one segment opens a serial port or talks to a chip through one. inv: the guard's invocation ({ cmd, args }); seg: the
// segment as written, for its redirects.
export function opensSerial(inv, seg = '') {
	const { cmd, args = [] } = inv;
	const { prog, words } = program(cmd, args);
	const p = word(prog);
	if (SERIAL_REDIRECT.test(String(seg).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''"))) return true;
	if (p === 'esptool') {
		if (isHelp(words)) return false;
		const sub = subCommand(words, new Set(['-p', '--port', '-b', '--baud', '-c', '--chip', '--before', '--after', '--connect-attempts']));
		return !(sub && ESPTOOL_OFFLINE.test(sub));
	}
	// espefuse reads the chip even for summary; --virt works on virtual eFuses in memory
	if (p === 'espefuse') return !isHelp(words) && !words.includes('--virt');
	if (p === 'esp-rfc2217-server' || p === 'esp-idf-monitor' || p === 'idf-monitor') return true;
	// espcoredump reads the core dump from the chip's flash unless it is given a file (-c / --core)
	if (p === 'espcoredump' || p === 'esp-coredump') {
		if (isHelp(words) || words[0] === 'version') return false;
		return !words.some((w) => w === '-c' || w === '--core' || w.startsWith('--core='));
	}
	if (p === 'idf') {
		const actions = words.filter((w) => !w.startsWith('-'));
		if (actions.includes('qemu')) return false;
		if (actions.some((a) => IDF_FLASH.has(a) || /^(monitor|efuse[-_]|openocd|gdb|gdbgui|gdbtui)/.test(a))) return true;
		// the core dump is read from the chip unless a file is given
		if (actions.some((a) => /^coredump[-_](info|debug)$/.test(a)))
			return !words.some((w) => w === '-c' || w === '--core' || w.startsWith('--core='));
		return false;
	}
	if (p === 'pio' || p === 'platformio') {
		if (words[0] === 'device') {
			if (words[1] !== 'monitor') return true; // list
			return !socketPort(optionValue(words, ['-p', '--port']));
		}
		if (words[0] === 'run') {
			const targets = words
				.map((w, i) => (words[i - 1] === '-t' || words[i - 1] === '--target' ? w : w.startsWith('--target=') ? w.slice(9) : null))
				.filter(Boolean);
			if (targets.some((t) => PIO_FLASH_TARGET.test(t) || t === 'monitor')) return true;
			return words.some((w) => /^--(upload|monitor)-port(=|$)/.test(w));
		}
		return false;
	}
	if (p === 'serial.tools.list-ports' || p === 'list-ports') return true;
	if (p === 'openocd') return true;
	if (SERIAL_TERMINALS.has(p)) return !isHelp(words);
	// pytest-embedded opens a port when it is given one, or when it runs the serial or esp service (which finds one itself)
	if (p === 'pytest' || p === 'py.test') {
		const port = optionValue(words, ['--port']);
		if (port !== null && !socketPort(port)) return true;
		const services = optionValue(words, ['--embedded-services']) ?? '';
		return services.split(',').some((s) => s === 'esp' || s === 'serial');
	}
	if (p === 'stty') return words.some((w) => SERIAL_DEVICE.test(w));
	if (LISTS_ONLY.has(p)) return false;
	// grep's first word is the pattern it searches for, not a file it opens (unless -e or -f names the pattern)
	if (SEARCHES.has(p) && !words.some((w) => /^-[a-zA-Z]*[ef]/.test(w) || w.startsWith('--regexp') || w.startsWith('--file'))) {
		const first = words.findIndex((w) => !w.startsWith('-'));
		return words.some((w, i) => i !== first && SERIAL_DEVICE.test(w));
	}
	return words.some((w) => SERIAL_DEVICE.test(w));
}

// The first word that is not an option or an option's value: a CLI's sub-command.
function subCommand(words, valued) {
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (valued.has(w)) i++;
		else if (!w.startsWith('-')) return w;
	}
	return null;
}

// ---- The bench's power and boot pins ----
// uhubctl switches the power of a hub port, and the owner's relay command drives a board's GPIO0 and EN pins. Both are the recovery
// ladder's (scripts/recovery.mjs, which flasher.mjs runs for the board its worktree holds, with the hub port and relay the registry
// names): uhubctl on another port would cut power to another run's board, a disk or a keyboard, and a relay is wired to one board.
export const BENCH_POWER_WHY =
	"power-cycling a hub port and driving a board's GPIO0/EN relay are the recovery ladder's alone (scripts/recovery.mjs, run by flasher.mjs for the board its worktree holds): uhubctl on another port would cut power to another run's board or a disk, and a relay is wired to one board";
// Programs that run a script named by their next word: a relay command run through one of them is matched by that script too, so
// `node relay.mjs {action}` refuses that script, not every node command.
const RUNTIME = /^(node|nodejs|bash|sh|zsh|dash|ksh|ruby|perl|env|sudo)$/;
// The refusal for a segment that runs uhubctl or a board's relay command (relayCommands: the registry's templates), or null.
export function denyBenchPower(inv, relayCommands = []) {
	const { prog, words } = program(inv.cmd, inv.args ?? []);
	if (prog === 'uhubctl') return BENCH_POWER_WHY;
	for (const t of relayCommands) {
		if (typeof t !== 'string' || !t.trim()) continue;
		const tw = t.trim().split(/\s+/);
		const at = tw.findIndex((w) => w.includes('{'));
		const fixed = tw.slice(0, at < 0 ? tw.length : Math.max(1, at));
		const own = program(tw[0], fixed.slice(1));
		if (own.prog !== prog) continue;
		if (!RUNTIME.test(prog)) return BENCH_POWER_WHY;
		const script = own.words.find((w) => !w.startsWith('-'));
		const ran = words.find((w) => !w.startsWith('-'));
		if (script && ran && base(script) === base(ran)) return BENCH_POWER_WHY;
	}
	return null;
}

// Whether the words before the program wrap it in a timeout (timeout or GNU coreutils' gtimeout on macOS).
const timed = (tokens) => tokens.some((t) => ['timeout', 'gtimeout'].includes(base(t)));

// The refusal for one segment, or null. inv: the guard's invocation of the segment ({ cmd, args, tokens }); ctx: role, boardLock;
// cwd: the folder the segment runs in. readFile is injectable for tests.
export function denyFirmware(inv, ctx = {}, cwd = process.cwd(), readFile = readText) {
	const { cmd, args, tokens = [] } = inv;
	const found = classify(cmd, args, cwd);
	if (!found) return null;
	if (found.kind === 'efuse') return EFUSE_WHY;
	if (found.kind === 'sign') return SIGNING_WHY;
	if (found.kind === 'monitor') {
		if (found.timed) return null;
		const at = tokens.findIndex((t) => base(t) === cmd || tool(t) === tool(cmd));
		return timed(tokens.slice(0, Math.max(at, 0))) ? null : MONITOR_WHY;
	}
	// flash: the flasher holding a board's lock, and never a build with Secure Boot or Flash Encryption on
	if (ctx.role !== 'flasher' || !ctx.boardLock) return FLASH_WHY;
	if ((found.configs ?? []).some((p) => enablesSecurity(readFile(p)))) return SECURE_WHY;
	return null;
}

// ---- Signing and encryption keys ----
// A key that signs firmware or encrypts flash, once read by a run, is in its transcript and every log after it: it cannot be taken
// back, and a leaked Secure Boot key signs images every device accepts. So no factory role reads, copies or names one, whatever the
// command (cat, cp, base64, git add, an archive). Keys are known by name: the file CONFIG_SECURE_BOOT_SIGNING_KEY names in the
// project's sdkconfig files, any `*key.pem` (secure_boot_signing_key.pem, a private_key.pem, key.pem), and the key binaries of
// Flash Encryption, NVS encryption, HMAC and the Digital Signature peripheral. A public key or a CA certificate is named otherwise
// (pub.pem, ca_cert.pem) and stays readable. The Read tool is kept off *.pem by settings.factory.json.
export const KEY_WHY =
	"signing and encryption keys are a person's (human gate G8: production signing); a run never reads, copies or names one, as whatever it reads stays in its transcript";
const KEY_NAME = /(^|[._-])key\.pem$|^(?:.*[_-])?(flash_encryption|flash_enc|nvs|hmac|ds)_keys?(?:[._-][\w.-]*)?\.bin$/i;
const KEY_SAMPLES = ['secure_boot_signing_key.pem', 'private_key.pem', 'flash_encryption_key.bin', 'nvs_keys.bin', 'hmac_key.bin'];
const hasGlob = (s) => /[*?[]/.test(s);

// The basenames of the signing keys the sdkconfig files under root name (CONFIG_SECURE_BOOT_SIGNING_KEY), read at most three folders
// deep. readFile is injectable for tests.
export function signingKeyNames(root, readFile = readText) {
	const out = new Set();
	if (!root) return [];
	const walk = (dir, depth) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.isFile() && /^sdkconfig/.test(e.name)) {
				const m = /^\s*CONFIG_SECURE_BOOT_SIGNING_KEY\s*=\s*"?([^"\n]+?)"?\s*$/m.exec(readFile(path.join(dir, e.name)) ?? '');
				if (m) out.add(path.basename(m[1]));
			} else if (e.isDirectory() && depth < 3 && !/^(\.git|node_modules|build.*|managed_components|\.pio|\.dev-factory)$/.test(e.name))
				walk(path.join(dir, e.name), depth + 1);
		}
	};
	walk(root, 0);
	return [...out];
}

// Whether one word names a key file: its last path part matches a key name, or is a glob that could match one (`*.pem`, `*key*`).
// globMatch: (pattern, text) -> boolean, the guard's own glob matcher.
export function namesKey(word, keyNames = [], globMatch = () => false) {
	const w = String(word ?? '')
		.replace(/^['"]|['"]$/g, '')
		.replace(/^--?[\w-]+=/, '');
	const last = w.split('/').pop();
	if (!last) return false;
	if (!hasGlob(last)) return KEY_NAME.test(last) || keyNames.includes(last);
	// A glob counts when its own letters point at a key (`*.pem`, `*key*`, `nvs_*.bin`; `build/*.bin` is the firmware images) or at a key the sdkconfig names (`prod-*`); a
	// bare `*` or `./dist/*` would match a key only by chance, and refusing it would refuse half the shell. That leaves `cat *` in a
	// folder that holds a key, which the Read deny in settings.factory.json and the key's place outside the tree are meant to cover.
	const literal = last.replace(/\[[^\]]*\]|[*?]/g, '');
	if (/pem|key|(?:enc|nvs|hmac|ds_).*\.bin/i.test(literal) && KEY_SAMPLES.some((n) => globMatch(last, n))) return true;
	return literal.length >= 3 && keyNames.some((n) => globMatch(last, n));
}

// ---- VEX files ----
// The statements that a CVE does not apply (an OpenVEX or CycloneDX VEX document, an sbom.yml cve-exclude-list, a repository's
// excluded_cves.yaml) are a person's judgement: written by a run, they would silence the SBOM check that is meant to judge it. The
// edit tools refuse them in a run, and so does any shell command that would write one.
export const VEX_WHY =
	"VEX files and CVE exclude lists (*.openvex.json, *.vex.json, *.vex.cdx.json, sbom.yml, excluded_cves.yaml) are a person's judgement of a vulnerability; a run reads them and never writes them";
export const VEX_NAME = /(^|[._-])(open)?vex(\.cdx)?\.json$|^sbom\.ya?ml$|^excluded_cves\.ya?ml$/i;
export function namesVex(word) {
	const last = String(word ?? '')
		.replace(/^['"]|['"]$/g, '')
		.replace(/^--?[\w-]+=/, '')
		.split('/')
		.pop();
	return Boolean(last) && VEX_NAME.test(last);
}
