import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
	addBoard,
	benchCount,
	boardLockFor,
	claim,
	efuseProblems,
	freeCount,
	heldBoard,
	listBoards,
	identifyBoard,
	parseIoreg,
	portResolver,
	serialPorts,
	release,
	removeBoard,
} from '../scripts/boards.mjs';
import { evaluate, evaluateEdit } from '../scripts/guard-lib.mjs';
import { boardCap } from '../scripts/usage.mjs';

const BOARDS = new URL('../scripts/boards.mjs', import.meta.url).pathname;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-boards-')));

// A machine folder of its own, with a registry file and a locks folder, and some worktrees.
function bench(boards = []) {
	const machine = tmp();
	const file = path.join(machine, 'boards.json');
	const dir = path.join(machine, 'boards');
	if (boards.length) fs.writeFileSync(file, JSON.stringify({ boards }));
	const wt = (name) => {
		const w = path.join(machine, 'wt', name);
		fs.mkdirSync(w, { recursive: true });
		return w;
	};
	return { machine, file, dir, wt };
}
const board = (id, over = {}) => ({ id, chip: 'esp32s3', usbSerial: `SN-${id}`, role: 'cyd', neverProvisioned: true, ...over });
const plugged =
	(...serials) =>
	(s) =>
		serials.includes(s) ? `/dev/cu.usbmodem-${s}` : null;
const everyPlugged = (s) => `/dev/cu.usbmodem-${s}`;
const live = { alive: () => true, startOf: () => null };
const dead = { alive: () => false, startOf: () => null };

// ---- the registry ----

test('a board joins the bench only with --never-provisioned, and its fields are checked', () => {
	const b = bench();
	const unflagged = addBoard({ id: 'cyd-1', chip: 'esp32', usbSerial: 'ABC123' }, { file: b.file });
	assert.equal(unflagged.ok, false);
	assert.match(unflagged.problems.join('\n'), /never security-provisioned.*--never-provisioned/);
	assert.equal(fs.existsSync(b.file), false, 'nothing is written');
	const bad = addBoard({ id: 'Bad Id', chip: 'esp8266', usbSerial: 'a b', port: '/tmp/x', role: 'X', neverProvisioned: true }, { file: b.file });
	assert.equal(bad.ok, false);
	for (const re of [/--id/, /--chip must be one of esp32,/, /--usb-serial/, /--port must be a serial device/, /--role/])
		assert.match(bad.problems.join('\n'), re);
	const ok = addBoard(
		{ id: 'cyd-1', chip: 'esp32', usbSerial: 'ABC123', role: 'cyd', port: '/dev/cu.usbserial-ABC123', neverProvisioned: true },
		{ file: b.file },
	);
	assert.equal(ok.ok, true, ok.problems?.join());
	assert.equal(ok.board.neverProvisioned, true);
	const again = addBoard({ id: 'cyd-1', chip: 'esp32', usbSerial: 'ABC123', neverProvisioned: true }, { file: b.file });
	assert.match(again.problems.join('\n'), /named cyd-1 is registered already/);
	assert.match(again.problems.join('\n'), /USB serial ABC123 is registered already/);
	const listed = listBoards({ file: b.file, dir: b.dir, ...live });
	assert.deepEqual(
		listed.map((x) => [x.id, x.chip, x.role, x.usbSerial, x.heldBy]),
		[['cyd-1', 'esp32', 'cyd', 'ABC123', null]],
	);
});

// The shape `espefuse summary --format json` prints: each eFuse an object with its value.
const summary = (over = {}) => {
	const base = {
		SECURE_BOOT_EN: false,
		SPI_BOOT_CRYPT_CNT: 'Disable',
		KEY_PURPOSE_0: 'USER',
		KEY_PURPOSE_1: 'USER',
		DIS_DOWNLOAD_MODE: false,
		ENABLE_SECURITY_DOWNLOAD: false,
		...over,
	};
	return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, { value: v, category: 'security', readable: true }]));
};

test('an eFuse summary that shows Secure Boot, Flash Encryption, a burned key or a locked download mode is refused', () => {
	assert.deepEqual(efuseProblems(summary()), [], 'a development S3');
	assert.deepEqual(
		efuseProblems({
			ABS_DONE_0: { value: false },
			ABS_DONE_1: { value: false },
			FLASH_CRYPT_CNT: { value: 0 },
			BLOCK1: { value: '00 00 00 00' },
			BLOCK2: { value: '00 00' },
		}),
		[],
		'a development classic ESP32',
	);
	for (const [over, re] of [
		[{ SECURE_BOOT_EN: true }, /SECURE_BOOT_EN is set: Secure Boot/],
		[{ SPI_BOOT_CRYPT_CNT: 'Enable' }, /SPI_BOOT_CRYPT_CNT.*Flash Encryption/],
		[{ SPI_BOOT_CRYPT_CNT: 1 }, /Flash Encryption/],
		[{ SPI_BOOT_CRYPT_CNT: 7 }, /Flash Encryption/],
		[{ KEY_PURPOSE_1: 'XTS_AES_128_KEY' }, /KEY_PURPOSE_1.*a key was burned/],
		[{ KEY_PURPOSE_0: 'SECURE_BOOT_DIGEST0' }, /KEY_PURPOSE_0/],
		[{ DIS_DOWNLOAD_MODE: true }, /download mode is locked/],
		[{ ENABLE_SECURITY_DOWNLOAD: 1 }, /download mode is locked/],
	])
		assert.match(efuseProblems(summary(over)).join('\n'), re, JSON.stringify(over));
	// a crypt count with an even number of bits set is encryption turned off again
	assert.deepEqual(efuseProblems(summary({ SPI_BOOT_CRYPT_CNT: 3 })), []);
	assert.match(efuseProblems({ ABS_DONE_1: { value: true } }).join(), /ABS_DONE_1/);
	assert.match(efuseProblems({ FLASH_CRYPT_CNT: { value: 1 } }).join(), /FLASH_CRYPT_CNT/);
	assert.match(efuseProblems({ BLOCK1: { value: '00 00 3a 00' } }).join(), /BLOCK1 holds a key/);
	assert.match(efuseProblems({ CHIP_VERSION: { value: 3 } }).join(), /names none of the security eFuses/);
	assert.match(efuseProblems([]).join(), /not the JSON object/);
});

test('add with an eFuse summary refuses a provisioned board even with --never-provisioned, and records a clean check', () => {
	const b = bench();
	const refused = addBoard(board('s3-1'), { file: b.file, efuse: summary({ SECURE_BOOT_EN: true }) });
	assert.equal(refused.ok, false);
	assert.match(refused.problems.join(), /eFuse summary shows a provisioned board: SECURE_BOOT_EN/);
	assert.equal(fs.existsSync(b.file), false);
	const ok = addBoard(board('s3-1'), { file: b.file, efuse: summary() });
	assert.equal(ok.ok, true);
	assert.ok(ok.board.efuseCheckedAt);
});

test('the CLI adds, lists and removes; add refuses an unflagged board and a provisioned summary', () => {
	const b = bench();
	const env = { ...process.env, DF_STATE_DIR: b.machine };
	const cli = (...args) => spawnSync(process.execPath, [BOARDS, ...args], { env, encoding: 'utf8' });
	const no = cli('add', '--id', 'cyd-1', '--chip', 'esp32', '--usb-serial', 'ABC');
	assert.equal(no.status, 1);
	assert.match(no.stderr, /--never-provisioned/);
	const efuse = path.join(b.machine, 'efuse.json');
	fs.writeFileSync(efuse, JSON.stringify(summary({ SPI_BOOT_CRYPT_CNT: 'Enable' })));
	const prov = cli('add', '--id', 'cyd-1', '--chip', 'esp32s3', '--usb-serial', 'ABC', '--never-provisioned', '--efuse-summary', efuse);
	assert.equal(prov.status, 1);
	assert.match(prov.stderr, /Flash Encryption/);
	const ok = cli(
		'add',
		'--id',
		'cyd-1',
		'--chip',
		'esp32s3',
		'--usb-serial',
		'ABC',
		'--role',
		'cyd',
		'--projects',
		'device-a, device-b',
		'--never-provisioned',
	);
	assert.equal(ok.status, 0, ok.stderr);
	const list = JSON.parse(cli('list', '--json').stdout);
	assert.deepEqual(list.boards[0].projects, ['device-a', 'device-b']);
	assert.match(cli('list').stdout, /cyd-1 {2}esp32s3 {2}cyd {2}ABC .*free/);
	assert.equal(cli('remove', '--id', 'cyd-1').status, 0);
	assert.deepEqual(JSON.parse(cli('list', '--json').stdout).boards, []);
});

test('a board a running task holds cannot be removed; once it is free it can', () => {
	const b = bench([board('a')]);
	const w = b.wt('one');
	assert.equal(claim({ worktree: w, key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged, ...live }).ok, true);
	const r = removeBoard('a', { file: b.file, dir: b.dir, ...live });
	assert.equal(r.ok, false);
	assert.match(r.problems.join(), /held by the run in .*FW-1/);
	assert.equal(removeBoard('a', { file: b.file, dir: b.dir, ...dead }).ok, true, 'its owner is gone');
	assert.equal(removeBoard('nope', { file: b.file, dir: b.dir }).ok, false);
});

// ---- finding the port by the USB serial number ----

const IOREG = `+-o USB JTAG/serial debug unit@01100000  <class IOUSBHostDevice, id 0x1000a1b2c, registered, matched, active, busy 0 (5 ms), retain 30>
    {
      "USB Product Name" = "USB JTAG/serial debug unit"
      "USB Serial Number" = "F4:12:FA:00:11:22"
      "idVendor" = 12346
    }
    +-o IOSerialBSDClient  <class IOSerialBSDClient>
        {
          "IOCalloutDevice" = "/dev/cu.usbmodem1101"
          "IODialinDevice" = "/dev/tty.usbmodem1101"
        }
+-o CP2102 USB to UART Bridge Controller@01200000  <class IOUSBHostDevice>
    {
      "kUSBSerialNumberString" = "0001"
    }
    +-o IOSerialBSDClient  <class IOSerialBSDClient>
        {
          "IOCalloutDevice" = "/dev/cu.usbserial-0001"
        }
+-o Keyboard@01300000  <class IOUSBHostDevice>
    {
      "USB Serial Number" = "KB1"
    }
`;

test('macOS: the port comes from ioreg, by the serial number of the device above it', () => {
	assert.deepEqual(
		[...parseIoreg(IOREG)],
		[
			['F4:12:FA:00:11:22', '/dev/cu.usbmodem1101'],
			['0001', '/dev/cu.usbserial-0001'],
		],
	);
	let calls = 0;
	const resolve = portResolver({
		platform: 'darwin',
		run: (cmd, args) => {
			calls++;
			assert.equal(cmd, 'ioreg');
			assert.deepEqual(args.slice(0, 3), ['-r', '-c', 'IOUSBHostDevice']);
			return { status: 0, stdout: IOREG };
		},
	});
	assert.equal(resolve('F4:12:FA:00:11:22'), '/dev/cu.usbmodem1101');
	assert.equal(resolve('0001'), '/dev/cu.usbserial-0001');
	assert.equal(resolve('KB1'), null, 'a device with no serial port');
	assert.equal(resolve('NOPE'), null);
	assert.equal(calls, 1, 'the system is read once');
});

// Two boards behind a hub beside a keyboard: the hub's whole tree is one block, so each port belongs to the nearest device above it.
const HUB_IOREG = `+-o USB2.0 Hub@01100000  <class IOUSBHostDevice, id 0x1, registered>
  | {
  |   "locationID" = 17825792
  | }
  |
  +-o USB2.0 Hub@01100000  <class AppleUSB20Hub, id 0x2, registered>
  | +-o AppleUSB20HubPort@01110000  <class AppleUSB20HubPort, id 0x3>
  | | +-o USB Keyboard@01110000  <class IOUSBHostDevice, id 0x4, registered>
  | |     {
  | |       "USB Serial Number" = "KB1"
  | |     }
  | |
  | +-o AppleUSB20HubPort@01120000  <class AppleUSB20HubPort, id 0x5>
  | | +-o USB Serial@01120000  <class IOUSBHostDevice, id 0x6, registered>
  | |   | {
  | |   |   "iSerialNumber" = 0
  | |   | }
  | |   |
  | |   +-o IOUSBHostInterface@0  <class IOUSBHostInterface, id 0x7>
  | |     +-o IOSerialBSDClient  <class IOSerialBSDClient, id 0x8>
  | |         {
  | |           "IOCalloutDevice" = "/dev/cu.usbserial-1120"
  | |         }
  | |
  | +-o AppleUSB20HubPort@01132000  <class AppleUSB20HubPort, id 0x9>
  |   +-o USB JTAG@01132000  <class IOUSBHostDevice, id 0xa, registered>
  |     | {
  |     |   "USB Serial Number" = "SN-jtag"
  |     | }
  |     |
  |     +-o IOSerialBSDClient  <class IOSerialBSDClient, id 0xb>
  |         {
  |           "IOCalloutDevice" = "/dev/cu.usbmodem11321"
  |         }
`;

test("macOS: behind a hub a port is its own device's, never matched to the serial of the device listed before it", () => {
	assert.deepEqual(
		[...parseIoreg(HUB_IOREG)],
		[['SN-jtag', '/dev/cu.usbmodem11321']],
		'the keyboard has no port, and the CH340 under it has no serial',
	);
	const opts = { platform: 'darwin', run: () => ({ status: 0, stdout: HUB_IOREG }) };
	assert.deepEqual(serialPorts(opts), [
		{ port: '/dev/cu.usbserial-1120', serial: null, location: '1-1.2' },
		{ port: '/dev/cu.usbmodem11321', serial: 'SN-jtag', location: '1-1.3.2' },
	]);
	const resolve = portResolver(opts);
	assert.equal(resolve('KB1'), null);
	assert.equal(resolve({ location: '1-1.2' }), '/dev/cu.usbserial-1120');
	assert.equal(resolve({ location: '1-1' }), null, 'the hub itself, not what is plugged into it');
	assert.equal(resolve({ location: '1-1.4' }), null);
});

test('Linux: a USB location resolves through sysfs, to the tty of that device and no other', () => {
	const tree = {
		'/sys/bus/usb/devices': ['usb1', '1-1', '1-1:1.0', '1-1.2', '1-1.2:1.0', '1-1.20', '1-1.20:1.0', '1-1.3', '1-1.3:1.0', '1-1.3:1.1'],
		'/sys/bus/usb/devices/1-1:1.0': ['driver'],
		'/sys/bus/usb/devices/1-1.2:1.0': ['driver', 'ttyUSB0'],
		'/sys/bus/usb/devices/1-1.20:1.0': ['ttyUSB7'],
		'/sys/bus/usb/devices/1-1.3:1.0': ['tty'],
		'/sys/bus/usb/devices/1-1.3:1.0/tty': ['ttyACM0'],
		'/sys/bus/usb/devices/1-1.3:1.1': [],
	};
	const opts = {
		platform: 'linux',
		readdir: (d) => {
			if (!tree[d]) throw new Error('ENOENT');
			return tree[d];
		},
		readFile: (f) => {
			if (f === '/sys/bus/usb/devices/1-1.3/serial') return 'SN-acm\n';
			throw new Error('ENOENT');
		},
	};
	const resolve = portResolver(opts);
	assert.equal(resolve({ location: '1-1.2' }), '/dev/ttyUSB0');
	assert.equal(resolve({ location: '1-1.3' }), '/dev/ttyACM0');
	assert.equal(resolve({ location: '1-1' }), null);
	assert.equal(resolve({ location: '1-9' }), null);
	assert.deepEqual(serialPorts(opts), [
		{ port: '/dev/ttyUSB0', serial: null, location: '1-1.2' },
		{ port: '/dev/ttyUSB7', serial: null, location: '1-1.20' },
		{ port: '/dev/ttyACM0', serial: 'SN-acm', location: '1-1.3' },
	]);
});

// ---- a board whose USB chip has no serial number: found by its USB socket, known by its MAC address ----

const MAC = '02:00:00:aa:bb:01';
const OTHER_MAC = '02:00:00:aa:bb:02';
const socketBoard = (id, over = {}) => ({ id, chip: 'esp32', usbSerial: null, usbLocation: '1-1.2', mac: MAC, neverProvisioned: true, ...over });
const atSocket = (u) => (u?.location ? `/dev/cu.usbserial-${u.location.replace(/\D/g, '')}` : null);

test('a board with no USB serial number joins by its USB location and MAC address, both checked and neither shared', () => {
	const b = bench();
	const base = { id: 'cyd-1', chip: 'esp32', neverProvisioned: true };
	const add = (o, opts = {}) => addBoard({ ...base, ...o }, { file: b.file, ...opts });
	assert.match(add({}).problems.join(), /--usb-serial.*--usb-location.*--mac/);
	assert.match(add({ usbLocation: '1-1.2' }).problems.join(), /--mac/);
	assert.match(add({ mac: MAC }).problems.join(), /--usb-location/);
	assert.match(add({ usbLocation: '/dev/cu.x', mac: 'zz' }).problems.join('\n'), /--usb-location must[^]*--mac must/);
	assert.match(add({ usbSerial: 'ABC', usbLocation: '1-1.2', mac: MAC }).problems.join(), /not both/);
	const classic = (mac) => ({ ABS_DONE_0: { value: false }, MAC: { value: `${mac} (CRC 0x64 OK)` } });
	assert.match(add({ usbLocation: '1-1.2', mac: MAC }, { efuse: classic(OTHER_MAC) }).problems.join(), /eFuse summary is of another chip/);
	const ok = add({ usbLocation: '1-1.2', mac: MAC.toUpperCase() }, { efuse: classic(MAC) });
	assert.equal(ok.ok, true, ok.problems?.join());
	assert.equal(ok.board.mac, MAC);
	assert.match(add({ id: 'cyd-2', usbLocation: '1-1.2', mac: OTHER_MAC }).problems.join(), /USB location 1-1\.2 is registered already/);
	assert.match(add({ id: 'cyd-2', usbLocation: '1-1.3', mac: MAC }).problems.join(), /MAC address .* is registered already/);
	assert.equal(add({ id: 'cyd-2', usbLocation: '1-1.3', mac: OTHER_MAC }).ok, true);
	assert.equal(add({ id: 'sn', usbSerial: 'ABC' }).ok, true, 'a board with a serial is not a duplicate of those without one');
});

test('the CLI registers a board by location and MAC and lists both', () => {
	const b = bench();
	const env = { ...process.env, DF_STATE_DIR: b.machine };
	const cli = (...args) => spawnSync(process.execPath, [BOARDS, ...args], { env, encoding: 'utf8' });
	const ok = cli('add', '--id', 'cyd-1', '--chip', 'esp32', '--usb-location', '1-1.2', '--mac', MAC, '--never-provisioned');
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /USB location 1-1\.2, MAC 02:00:00:aa:bb:01/);
	assert.match(cli('list').stdout, /cyd-1 {2}esp32 .*USB location 1-1\.2, MAC 02:00:00:aa:bb:01.*free/);
});

test('a claim of a board found by its socket checks the chip there: another chip is never claimed, and its lock is given back', () => {
	const b = bench([socketBoard('cyd-1')]);
	const args = { worktree: b.wt('one'), key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, resolve: atSocket, ...live };
	const wrong = claim({ ...args, identify: () => ({ state: 'wrong', mac: OTHER_MAC }) });
	assert.equal(wrong.ok, false);
	assert.equal(wrong.code, 75);
	assert.match(wrong.reason, /cyd-1.*another chip.*02:00:00:aa:bb:02/);
	assert.equal(fs.existsSync(path.join(b.dir, 'cyd-1.lock')), false, 'the lock is free again');
	const ok = claim({
		...args,
		identify: (board, port) => {
			assert.equal(port, '/dev/cu.usbserial-112');
			assert.ok(fs.existsSync(path.join(b.dir, 'cyd-1.lock')), 'the chip is reset only under the lock');
			return { state: 'ok', mac: MAC };
		},
	});
	assert.equal(ok.ok, true, ok.reason);
	assert.equal(heldBoard({ worktree: b.wt('one'), dir: b.dir, ...live }).mac, MAC, 'the walk gets the MAC to check');
	let asked = 0;
	const busy = claim({ ...args, worktree: b.wt('two'), identify: () => (asked++, { state: 'ok' }) });
	assert.equal(busy.ok, false);
	assert.equal(asked, 0, 'a board another run holds is never reset');
});

test('a board that does not answer is still claimed, so the walk can climb the recovery ladder; a board with a serial is not read at all', () => {
	const b = bench([socketBoard('cyd-1')]);
	const args = { key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, ...live };
	assert.equal(claim({ ...args, worktree: b.wt('one'), resolve: atSocket, identify: () => ({ state: 'unread' }) }).ok, true);
	const s = bench([board('a')]);
	const never = () => assert.fail('a board with a USB serial number is not reset by a claim');
	assert.equal(claim({ ...args, worktree: s.wt('one'), file: s.file, dir: s.dir, resolve: everyPlugged, identify: never }).ok, true);
});

test('identifyBoard asks esptool once and tells the right chip, another chip and no answer apart', () => {
	const calls = [];
	const answer = (status, stdout) => (cmd, args) => (calls.push([cmd, ...args]), { status, stdout, stderr: '' });
	const b = socketBoard('cyd-1');
	assert.equal(identifyBoard(b, '/dev/cu.x', { python: 'py', exec: answer(0, `Chip is ESP32\nMAC: ${MAC}\n`) }).state, 'ok');
	assert.deepEqual(calls[0], ['py', '-m', 'esptool', '--chip', 'esp32', '--port', '/dev/cu.x', 'chip_id']);
	// esptool 5 pads the value; a C6 prints its long address and then the base one
	assert.equal(identifyBoard(b, 'p', { exec: answer(0, `MAC:                ${MAC.toUpperCase()}\n`) }).state, 'ok');
	assert.equal(identifyBoard(b, 'p', { exec: answer(0, `MAC: 02:00:00:ff:fe:aa:bb:01\nBASE MAC: ${MAC}\n`) }).state, 'ok');
	const wrong = identifyBoard(b, 'p', { exec: answer(0, `MAC: ${OTHER_MAC}\n`) });
	assert.deepEqual([wrong.state, wrong.mac], ['wrong', OTHER_MAC]);
	assert.equal(identifyBoard(b, 'p', { exec: answer(2, 'Failed to connect to ESP32\n') }).state, 'unread');
	assert.equal(identifyBoard(b, 'p', { exec: answer(0, 'no address here\n') }).state, 'unread');
	assert.equal(identifyBoard(b, 'p', { exec: () => ({ status: null, error: { code: 'ENOENT' } }) }).state, 'unread');
});

test('Linux: the port is the /dev/serial/by-id name that carries the serial as a word of its own', () => {
	const names = [
		'usb-Espressif_USB_JTAG_serial_debug_unit_F4:12:FA:00:11:22-if00',
		'usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0',
		'usb-FTDI_FT232R_00012-if00-port0',
	];
	const resolve = portResolver({ platform: 'linux', readdir: () => names });
	assert.equal(resolve('F4:12:FA:00:11:22'), `/dev/serial/by-id/${names[0]}`);
	assert.equal(resolve('0001'), `/dev/serial/by-id/${names[1]}`, 'not the FTDI whose serial merely ends in 0001');
	assert.equal(resolve('00012'), `/dev/serial/by-id/${names[2]}`);
	assert.equal(resolve('9999'), null);
	assert.equal(
		portResolver({
			platform: 'linux',
			readdir: () => {
				throw new Error('ENOENT');
			},
		})('0001'),
		null,
		'no by-id folder: nothing plugged in',
	);
});

// ---- the lock ----

test('a claim takes a free board of the chip and label, lent to the project, and plugged in; the record names the worktree', () => {
	const b = bench([
		board('c3', { chip: 'esp32c3' }),
		board('other-label', { role: 'dfr1154' }),
		board('lent', { projects: ['someone-else'] }),
		board('unplugged'),
		board('good'),
	]);
	const w = b.wt('one');
	const r = claim({
		worktree: w,
		key: 'FW-1',
		pid: process.pid,
		chip: 'esp32s3',
		board: 'cyd',
		project: 'mine',
		file: b.file,
		dir: b.dir,
		resolve: plugged('SN-c3', 'SN-other-label', 'SN-lent', 'SN-good'),
		...live,
	});
	assert.equal(r.ok, true, r.reason);
	assert.equal(r.board.id, 'good');
	assert.equal(r.port, '/dev/cu.usbmodem-SN-good');
	const owner = JSON.parse(fs.readFileSync(path.join(b.dir, 'good.lock', 'owner.json'), 'utf8'));
	assert.equal(owner.worktree, w);
	assert.equal(owner.key, 'FW-1');
	assert.equal(owner.pid, process.pid);
	assert.equal(owner.usbSerial, 'SN-good');
	// a label may also be the board's id, and a board lent to the project is claimable by it
	const w2 = b.wt('two');
	assert.equal(
		claim({
			worktree: w2,
			key: 'FW-2',
			pid: process.pid,
			board: 'lent',
			project: 'someone-else',
			file: b.file,
			dir: b.dir,
			resolve: everyPlugged,
			...live,
		}).board.id,
		'lent',
	);
});

test('no free board is 75 with the reason; no matching board registered is 1', () => {
	const b = bench([board('a'), board('b')]);
	const one = claim({
		worktree: b.wt('one'),
		key: 'FW-1',
		pid: process.pid,
		chip: 'esp32s3',
		file: b.file,
		dir: b.dir,
		resolve: plugged('SN-a'),
		...live,
	});
	assert.equal(one.board.id, 'a');
	const two = claim({
		worktree: b.wt('two'),
		key: 'FW-2',
		pid: process.pid,
		chip: 'esp32s3',
		file: b.file,
		dir: b.dir,
		resolve: plugged('SN-a'),
		...live,
	});
	assert.equal(two.ok, false);
	assert.equal(two.code, 75);
	assert.match(two.reason, /1 held by other runs; b not plugged in/);
	const none = claim({
		worktree: b.wt('three'),
		key: 'FW-3',
		pid: process.pid,
		chip: 'esp32c6',
		file: b.file,
		dir: b.dir,
		resolve: everyPlugged,
		...live,
	});
	assert.equal(none.code, 1);
	assert.match(none.reason, /no registered board matches chip esp32c6.*dev-factory boards add/);
	// a board registered without the never-provisioned flag (written by hand) is never offered
	const hand = bench([{ ...board('x'), neverProvisioned: false }]);
	assert.equal(
		claim({ worktree: hand.wt('w'), key: 'FW-4', pid: process.pid, file: hand.file, dir: hand.dir, resolve: everyPlugged, ...live }).code,
		1,
	);
});

test('a resumed task takes its own board back first, renewed for its new owner; release gives every board back', () => {
	const b = bench([board('a'), board('b')]);
	const w = b.wt('one');
	assert.equal(claim({ worktree: w, key: 'FW-1', pid: 111, file: b.file, dir: b.dir, resolve: plugged('SN-b'), ...live }).board.id, 'b');
	const again = claim({ worktree: w, key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged, ...dead });
	assert.equal(again.board.id, 'b', 'its own board, not the first free one');
	assert.equal(again.renewed, true);
	assert.equal(JSON.parse(fs.readFileSync(path.join(b.dir, 'b.lock', 'owner.json'), 'utf8')).pid, process.pid);
	assert.equal(fs.existsSync(path.join(b.dir, 'a.lock')), false);
	assert.deepEqual(release({ worktree: w, dir: b.dir }), [{ id: 'b', port: '/dev/cu.usbmodem-SN-b' }]);
	assert.deepEqual(fs.readdirSync(b.dir), [], 'nothing left behind, no aside folder');
	assert.deepEqual(release({ worktree: w, dir: b.dir }), [], 'twice is harmless');
});

test("a stale lock is taken over only when its owner is dead or its pid now has another start time; a live owner's is not", () => {
	const b = bench([board('a')]);
	const first = b.wt('first');
	assert.equal(
		claim({
			worktree: first,
			key: 'FW-1',
			pid: 4242,
			start: 'Mon Dec  7 10:00:00 2026',
			file: b.file,
			dir: b.dir,
			resolve: everyPlugged,
			...live,
		}).ok,
		true,
	);
	const w = b.wt('second');
	const opts = { worktree: w, key: 'FW-2', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged };
	assert.equal(claim({ ...opts, alive: () => true, startOf: () => 'Mon Dec 7 10:00:00 2026' }).code, 75, 'same process, spacing aside');
	assert.equal(claim({ ...opts, alive: () => true, startOf: () => 'Tue Dec  8 09:00:00 2026' }).ok, true, 'the pid is another process now');
	assert.equal(JSON.parse(fs.readFileSync(path.join(b.dir, 'a.lock', 'owner.json'), 'utf8')).worktree, w);
	const third = claim({ worktree: b.wt('third'), key: 'FW-3', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged, ...dead });
	assert.equal(third.ok, true, 'a dead owner');
	assert.ok(!fs.readdirSync(b.dir).some((n) => /stale|reclaim/.test(n)), 'the stale lock and the mutex are gone');
	// a lock with no owner yet is a claim in progress, until it is older than the grace period
	const fresh = bench([board('a')]);
	fs.mkdirSync(path.join(fresh.dir, 'a.lock'), { recursive: true });
	const o = { worktree: fresh.wt('w'), key: 'FW-4', pid: process.pid, file: fresh.file, dir: fresh.dir, resolve: everyPlugged, ...dead };
	assert.equal(claim(o).code, 75);
	assert.equal(claim({ ...o, now: () => Date.now() + 60000 }).ok, true);
});

// Several claimers started at once against one lock folder, each its own process: exactly one wins a board, and with two boards
// exactly two win, each a different board.
async function race(boards, n) {
	const b = bench(boards);
	const url = pathToFileURL(BOARDS).href;
	const code = `import { claim } from ${JSON.stringify(url)};
const [file, dir, wt, pid] = process.argv.slice(1);
const r = claim({ worktree: wt, key: 'FW-1', pid: Number(pid), file, dir, resolve: (s) => '/dev/cu.usbmodem-' + s, alive: () => true, startOf: () => null });
console.log(JSON.stringify(r.ok ? { ok: true, id: r.board.id } : { ok: false }));`;
	const runs = Array.from(
		{ length: n },
		(_, i) =>
			new Promise((resolve) => {
				const c = spawn(process.execPath, ['--input-type=module', '-e', code, b.file, b.dir, b.wt(`w${i}`), String(process.pid)]);
				let out = '';
				c.stdout.on('data', (d) => (out += d));
				c.on('close', () => resolve(JSON.parse(out.trim() || '{"ok":false}')));
			}),
	);
	return (await Promise.all(runs)).filter((r) => r.ok);
}

test('eight claimers racing for one board: exactly one wins, every round', async () => {
	for (let round = 0; round < 4; round++) assert.equal((await race([board('a')], 8)).length, 1, `round ${round}`);
});

test('eight claimers racing for two boards: exactly two win, never the same board', async () => {
	for (let round = 0; round < 3; round++) {
		const won = await race([board('a'), board('b')], 8);
		assert.deepEqual(won.map((w) => w.id).sort(), ['a', 'b'], `round ${round}`);
	}
});

test('eight claimers racing to take over a dead owner’s board: exactly one wins', async () => {
	for (let round = 0; round < 3; round++) {
		const b = bench([board('a')]);
		fs.mkdirSync(path.join(b.dir, 'a.lock'), { recursive: true });
		const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
		fs.writeFileSync(path.join(b.dir, 'a.lock', 'owner.json'), JSON.stringify({ worktree: '/gone', key: 'FW-0', pid: deadPid }));
		const url = pathToFileURL(BOARDS).href;
		const code = `import { claim } from ${JSON.stringify(url)};
const [file, dir, wt, pid] = process.argv.slice(1);
const r = claim({ worktree: wt, key: 'FW-1', pid: Number(pid), file, dir, resolve: (s) => '/dev/cu.x' + s, startOf: () => null });
console.log(JSON.stringify({ ok: r.ok }));`;
		const results = await Promise.all(
			Array.from(
				{ length: 8 },
				(_, i) =>
					new Promise((resolve) => {
						const c = spawn(process.execPath, ['--input-type=module', '-e', code, b.file, b.dir, b.wt(`w${i}`), String(process.pid)]);
						let out = '';
						c.stdout.on('data', (d) => (out += d));
						c.on('close', () => resolve(JSON.parse(out.trim() || '{"ok":false}')));
					}),
			),
		);
		assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}`);
	}
});

// ---- who may flash, and what the bench offers ----

test('the guard gets a board lock only for the flasher, and only while the lock folder says its worktree holds a board', () => {
	const b = bench([board('a')]);
	const w = b.wt('one');
	const other = b.wt('two');
	// before any claim: a flasher whose env.json claims a board it does not hold gets nothing
	fs.mkdirSync(path.join(w, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(w, '.dev-factory', 'env.json'), JSON.stringify({ boardLock: { id: 'a', port: '/dev/cu.usbmodem-SN-a' } }));
	assert.equal(boardLockFor({ role: 'flasher', worktree: w, dir: b.dir, ...live }), null);
	claim({ worktree: w, key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged, ...live });
	const held = boardLockFor({ role: 'flasher', worktree: w, dir: b.dir, ...live });
	assert.equal(held.id, 'a');
	assert.equal(held.port, '/dev/cu.usbmodem-SN-a');
	for (const role of ['builder', 'reviewer', 'debugger', 'researcher', 'improver', undefined])
		assert.equal(boardLockFor({ role, worktree: w, dir: b.dir, ...live }), null, String(role));
	assert.equal(boardLockFor({ role: 'flasher', worktree: other, dir: b.dir, ...live }), null, 'another worktree holds no board');
	assert.equal(boardLockFor({ role: 'flasher', worktree: w, dir: b.dir, ...dead }), null, 'the owner died');
	assert.equal(heldBoard({ worktree: w, dir: b.dir, anyOwner: true, ...dead }).id, 'a', 'verify of a resumed task still sees its lock');
	// through the shell guard: the lock lifts the board rules for the flasher holding it, and nobody else (its own shell then runs
	// the board only through flasher.mjs, which bounds every run in time)
	const flash = 'esptool.py --chip esp32s3 --port /dev/cu.usbmodem-SN-a write_flash 0x0 build/app.bin';
	assert.match(evaluate(flash, { role: 'flasher', cwd: w, boardLock: held }).reason, /through flasher\.mjs/);
	assert.match(
		evaluate(flash, { role: 'flasher', cwd: w, boardLock: boardLockFor({ role: 'flasher', worktree: other, dir: b.dir, ...live }) }).reason,
		/flasher's alone, while it holds that board's lock/,
	);
	assert.equal(evaluate(flash, { role: 'builder', cwd: w, boardLock: held }).deny, true);
});

test('the Bash hook hands a flasher the lock from the lock folder: with the board held the board rules pass, without it they refuse', () => {
	const hookScript = path.join(import.meta.dirname, '..', 'scripts', 'guard-bash.mjs');
	const b = bench([board('a')]);
	const repo = b.wt('repo');
	fs.mkdirSync(path.join(repo, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-1', role: 'flasher', branch: 'task/FW-1-x' }));
	// the run writes its own env.json: a boardLock there alone opens nothing
	fs.writeFileSync(path.join(repo, '.dev-factory', 'env.json'), JSON.stringify({ boardLock: { id: 'a', port: '/dev/cu.usbmodem-SN-a' } }));
	const env = { ...process.env, DF_STATE_DIR: b.machine, HOME: path.join(b.machine, 'home') };
	const flash = 'esptool.py --port /dev/cu.usbmodem-SN-a write_flash 0x0 build/app.bin';
	const hook = () =>
		spawnSync(process.execPath, [hookScript], {
			input: JSON.stringify({ cwd: repo, tool_input: { command: flash } }),
			env,
			cwd: repo,
			encoding: 'utf8',
		});
	const before = hook();
	assert.equal(before.status, 2);
	assert.match(before.stderr, /flasher's alone, while it holds that board's lock/);
	assert.equal(claim({ worktree: repo, key: 'FW-1', pid: process.pid, file: b.file, dir: b.dir, resolve: everyPlugged }).ok, true);
	const after = hook();
	assert.equal(after.status, 2, 'its own shell still refuses a direct flash');
	assert.doesNotMatch(after.stderr, /flasher's alone, while it holds that board's lock/, 'the lock reached the guard');
	// a builder in the same worktree is still refused
	fs.writeFileSync(path.join(repo, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-1', role: 'builder', branch: 'task/FW-1-x' }));
	assert.equal(hook().status, 2);
});

test('free counts the matching boards no live run holds; a hil repository is offered no more tasks than that', () => {
	const b = bench([board('a'), board('b'), board('c3', { chip: 'esp32c3' })]);
	assert.equal(freeCount({ chip: 'esp32s3', file: b.file, dir: b.dir, ...live }), 2);
	claim({ worktree: b.wt('one'), key: 'FW-1', pid: process.pid, chip: 'esp32s3', file: b.file, dir: b.dir, resolve: everyPlugged, ...live });
	assert.deepEqual(benchCount({ chip: 'esp32s3', file: b.file, dir: b.dir, ...live }), { matching: 2, free: 1, offline: 0 });
	assert.equal(freeCount({ chip: 'esp32s3', file: b.file, dir: b.dir, ...dead }), 2, "a dead owner's board is free");
	const hil = { environment: { type: 'hil', hil: { chip: 'esp32s3', board: null } } };
	const decision = { start: true, slots: 3, reason: 'room for 3 new tasks' };
	const asked = [];
	const count = (q) => (asked.push(q), { matching: 2, free: 1 });
	const capped = boardCap(decision, { config: hil, env: {}, repo: '/src/device-a', count });
	assert.equal(capped.slots, 1);
	assert.equal(capped.start, true);
	assert.match(capped.reason, /1 free board/);
	assert.deepEqual(
		asked.map(({ chip, board, project }) => ({ chip, board, project })),
		[{ chip: 'esp32s3', board: undefined, project: 'device-a' }],
	);
	assert.equal(asked[0].file, path.join(os.homedir(), '.dev-factory', 'boards.json'), 'the machine folder of the env it is given');
	const none = boardCap(decision, { config: hil, env: {}, repo: '/src/device-a', count: () => ({ matching: 2, free: 0 }) });
	assert.equal(none.slots, 0);
	assert.equal(none.start, true, 'the pass still runs to finish what it has');
	assert.match(none.reason, /no free board/);
	assert.equal(boardCap(decision, { config: hil, env: {}, repo: '/r', count: () => ({ matching: 5, free: 5 }) }).slots, 3, 'never above the gate');
	assert.equal(boardCap(decision, { config: { environment: { type: 'qemu' } }, env: {}, count }).slots, 3, 'other types count worktrees');
});

test('the usage gate of a hil repository reads the free boards of the machine folder', async () => {
	const state = tmp();
	fs.writeFileSync(path.join(state, 'boards.json'), JSON.stringify({ boards: [board('a'), board('b')] }));
	const { gate } = await import('../scripts/usage.mjs');
	const config = { caps: { maxConcurrent: 4 }, usage: { enabled: false }, environment: { type: 'hil', hil: { chip: 'esp32s3' } } };
	const env = { ...process.env, DF_STATE_DIR: state };
	assert.equal(gate({ config, env, repo: '/src/device-a' }).slots, 2);
	claim({
		worktree: path.join(state, 'w'),
		key: 'FW-1',
		pid: process.pid,
		file: path.join(state, 'boards.json'),
		dir: path.join(state, 'boards'),
		resolve: everyPlugged,
	});
	assert.equal(gate({ config, env, repo: '/src/device-a' }).slots, 1);
	assert.equal(gate({ config: { ...config, environment: { type: 'idf' } }, env }).slots, 4);
});

// ---- the guard keeps the bench the person's ----

test('a run reads the bench but never adds, removes, claims or releases a board, nor writes the registry or a lock', () => {
	const HOME = '/Users/dev';
	const STATE = `${HOME}/.dev-factory`;
	const ctx = { role: 'builder', branch: 'task/FW-1-x', home: HOME, stateDir: STATE, cwd: '/work/app', env: {} };
	const run = (c, role = 'builder') => evaluate(c, { ...ctx, role });
	const plugin = path.resolve(import.meta.dirname, '..');
	for (const c of [
		'dev-factory boards add --id x --chip esp32 --usb-serial A --never-provisioned',
		'dev-factory boards remove --id x',
		'dev-factory boards add --id x --chip esp32 --usb-location 1-1.2 --mac 02:00:00:aa:bb:01 --never-provisioned',
		`node ${plugin}/scripts/boards.mjs add --id x --chip esp32 --usb-serial A --never-provisioned`,
		`node ${plugin}/scripts/boards.mjs claim --worktree /work/app --key FW-1`,
		`node ${plugin}/scripts/boards.mjs release --worktree /other`,
		`node ${plugin}/scripts/cli.mjs boards remove --id x`,
		'echo {} > ~/.dev-factory/boards.json',
		'rm -rf ~/.dev-factory/boards/a.lock',
		`mkdir ${STATE}/boards/a.lock`,
		'cp /tmp/x $HOME/.dev-factory/boards/a.lock/owner.json',
	])
		for (const role of ['builder', 'reviewer', 'debugger']) assert.equal(run(c, role).deny, true, `${role}: ${c}`);
	for (const c of [
		'dev-factory boards list',
		`node ${plugin}/scripts/boards.mjs held --worktree /work/app`,
		`node ${plugin}/scripts/boards.mjs free --chip esp32s3`,
		'cat ~/.dev-factory/boards.json',
	])
		assert.equal(run(c).deny, false, `${c}: ${run(c).reason ?? ''}`);
	for (const filePath of [`${STATE}/boards.json`, `${STATE}/boards/a.lock/owner.json`])
		assert.equal(
			evaluateEdit({ filePath, root: '/work/app', active: true, run: { role: 'builder', key: 'FW-1' }, home: HOME, stateDir: STATE }).deny,
			true,
			filePath,
		);
});
