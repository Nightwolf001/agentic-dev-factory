import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addBoard, benchCount, claim, goldenProblems, heldBoard, listBoards, readRegistry, setOffline, setOnline } from '../scripts/boards.mjs';
import { denyBenchPower } from '../scripts/firmware-guard.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';
import { RUNGS, climb, driver, readLog, recoverBoard } from '../scripts/recovery.mjs';

const BOARDS = new URL('../scripts/boards.mjs', import.meta.url).pathname;
const RECOVERY = new URL('../scripts/recovery.mjs', import.meta.url).pathname;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-recovery-')));
const live = { alive: () => true, startOf: () => null };
const PORT = '/dev/cu.usbmodem-SN-a';

// A golden image in a build folder, with the sdkconfig beside it.
function golden(sdkconfig = 'CONFIG_IDF_TARGET="esp32s3"\n') {
	const dir = path.join(tmp(), 'golden', 'build');
	fs.mkdirSync(dir, { recursive: true });
	const image = path.join(dir, 'golden.bin');
	fs.writeFileSync(image, Buffer.alloc(64));
	if (sdkconfig !== null) fs.writeFileSync(path.join(path.dirname(dir), 'sdkconfig'), sdkconfig);
	return image;
}

// A machine folder with one board (every recovery field unless `over` takes some away), and a worktree of a flasher holding it.
function heldBench(over = {}, role = 'flasher') {
	const machine = tmp();
	const file = path.join(machine, 'boards.json');
	const dir = path.join(machine, 'boards');
	const full = {
		id: 'a',
		chip: 'esp32s3',
		usbSerial: 'SN-a',
		neverProvisioned: true,
		hub: '1-1',
		hubPort: 3,
		relay: '/usr/local/bin/relayctl --board {board} {action}',
		golden: { image: golden(), offset: '0x0' },
	};
	const b = Object.fromEntries(Object.entries({ ...full, ...over }).filter(([, v]) => v !== undefined));
	fs.writeFileSync(file, JSON.stringify({ boards: [b] }));
	const wt = path.join(machine, 'wt');
	fs.mkdirSync(path.join(wt, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(wt, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-3', role }));
	const got = claim({ worktree: wt, key: 'FW-3', pid: process.pid, file, dir, resolve: () => PORT, ...live });
	assert.equal(got.ok, true, got.reason);
	return { machine, file, dir, wt };
}

// A bench that heals at one rung: every command is recorded, none runs. A chip_id with a reset answers once the board is healed.
function fakeBench(healAt = null) {
	const calls = [];
	const st = { healed: false };
	const heal = (rung) => {
		if (rung === healAt) st.healed = true;
	};
	const exec = (cmd, args) => {
		calls.push([cmd, ...args]);
		const ok = { status: 0, stdout: 'ok\n', stderr: '' };
		if (cmd === 'uhubctl') return heal('power_cycle'), ok;
		if (cmd.endsWith('relayctl')) {
			if (args.includes('download')) heal('force_download');
			return ok;
		}
		if (args[1] === 'esptool') {
			const sub = args.at(-1) === 'chip_id' ? 'chip_id' : args.find((a) => /^(erase_flash|write_flash)$/.test(a));
			if (sub === 'write_flash') return heal('erase_golden'), ok;
			if (sub === 'erase_flash') return ok;
			const before = args[args.indexOf('--before') + 1];
			// the soft reset is the first chip_id with a reset; in download mode the ROM always answers a chip_id
			if (before === 'default_reset' && healAt === 'soft_reset' && !calls.slice(0, -1).some((c) => c[2] === 'esptool')) heal('soft_reset');
			if (before === 'no_reset') return ok;
			return st.healed
				? { status: 0, stdout: 'Chip is ESP32-S3\n', stderr: '' }
				: { status: 2, stdout: '', stderr: 'A fatal error occurred: Failed to connect to ESP32-S3: No serial data received.\n' };
		}
		return { status: 127, stdout: '', stderr: `unexpected ${cmd}` };
	};
	return { exec, calls, st };
}
const opts = (b, exec, extra = {}) => ({
	worktree: b.wt,
	file: b.file,
	dir: b.dir,
	exec,
	resolve: () => PORT,
	sleep: () => {},
	...live,
	...extra,
});

test('each rung, when it brings the board back, ends the ladder: later rungs never run, and the lock stays', () => {
	for (const [i, rung] of RUNGS.entries()) {
		const b = heldBench();
		const f = fakeBench(rung);
		const r = recoverBoard(opts(b, f.exec, { problem: 'esptool could not connect' }));
		assert.equal(r.recovered, true, rung);
		assert.equal(r.by, rung);
		assert.deepEqual(
			r.rungs.map((x) => x.rung),
			RUNGS.slice(0, i + 1),
			`${rung}: stops at the first rung after which the probe answers`,
		);
		assert.equal(r.rungs.at(-1).probe, 'ok');
		assert.equal(r.offline, undefined);
		assert.equal(heldBoard({ worktree: b.wt, dir: b.dir, ...live }).id, 'a', 'the board is still held for the retry');
		assert.equal(readRegistry(b.file).boards[0].offline, undefined);
		const log = readLog('a', { dir: b.dir });
		assert.deepEqual(
			log.filter((e) => e.rung).map((e) => [e.rung, e.result, e.probe]),
			// the soft reset is a chip_id itself: it fails while the board does not answer
			RUNGS.slice(0, i + 1).map((x) => [x, x === 'soft_reset' && rung !== x ? 'failed' : 'ok', x === rung ? 'ok' : 'failed']),
		);
		for (const e of log.filter((x) => x.rung)) for (const k of ['at', 'started', 'ended', 'tail', 'worktree']) assert.ok(k in e, `${k} logged`);
		assert.equal(log.at(-1).event, 'recovered');
		assert.equal(log[0].key, 'FW-3');
		if (i < 1) assert.ok(!f.calls.some((c) => c[0] === 'uhubctl'), 'no power cycle after a soft reset that worked');
	}
});

test('the board driver runs esptool, uhubctl and the relay with the registered values only', () => {
	const b = heldBench();
	const board = readRegistry(b.file).boards[0];
	const f = fakeBench(null);
	const drv = driver({ exec: f.exec, python: '/venv/bin/python', resolve: () => PORT, sleep: () => {} });
	drv.softReset(board);
	assert.deepEqual(f.calls.at(-1), [
		'/venv/bin/python',
		'-m',
		'esptool',
		'--chip',
		'esp32s3',
		'--port',
		PORT,
		'--before',
		'default_reset',
		'--after',
		'hard_reset',
		'chip_id',
	]);
	drv.powerCycle(board);
	assert.deepEqual(f.calls.at(-1), ['uhubctl', '-l', '1-1', '-p', '3', '-a', 'cycle', '-d', '2']);
	f.calls.length = 0;
	drv.forceDownload(board);
	assert.deepEqual(f.calls[0], ['/usr/local/bin/relayctl', '--board', 'a', 'download']);
	assert.equal(f.calls[1].at(-1), 'chip_id');
	assert.equal(f.calls[1][f.calls[1].indexOf('--before') + 1], 'no_reset');
	assert.deepEqual(f.calls[2], ['/usr/local/bin/relayctl', '--board', 'a', 'run']);
	f.calls.length = 0;
	assert.equal(drv.eraseAndGolden(board).result, 'ok');
	assert.deepEqual(
		f.calls.map((c) => (c[0].endsWith('relayctl') ? `relay ${c.at(-1)}` : c.slice(c.indexOf('--after') + 2).join(' '))),
		['relay download', 'erase_flash', `write_flash 0x0 ${board.golden.image}`, 'relay run'],
	);
	// not plugged in: the esptool rungs fail without running anything
	const gone = driver({ exec: f.exec, resolve: () => null });
	f.calls.length = 0;
	assert.equal(gone.softReset(board).result, 'failed');
	assert.equal(gone.probe(board).result, 'failed');
	assert.equal(f.calls.length, 0);
});

test('a rung the board has nothing registered for is logged as skipped and not probed', () => {
	const b = heldBench({ hub: undefined, hubPort: undefined, relay: undefined, golden: undefined });
	const f = fakeBench(null);
	const r = recoverBoard(opts(b, f.exec, { notify: () => {} }));
	assert.deepEqual(
		r.rungs.map((x) => [x.rung, x.result, x.probe]),
		[
			['soft_reset', 'failed', 'failed'],
			['power_cycle', 'skipped', null],
			['force_download', 'skipped', null],
			['erase_golden', 'skipped', null],
		],
	);
	assert.ok(!f.calls.some((c) => c[0] === 'uhubctl' || c[0].endsWith('relayctl')), 'no hub or relay was touched');
	const skipped = readLog('a', { dir: b.dir }).filter((e) => e.result === 'skipped');
	assert.equal(skipped.length, 3);
	assert.match(skipped[0].tail, /no hub and hubPort registered/);
});

test('when the last rung fails the board goes offline, its lock is released and a person is alerted', () => {
	const b = heldBench();
	const f = fakeBench(null);
	const alerts = [];
	const r = recoverBoard(
		opts(b, f.exec, { problem: 'chip stopped responding', notifyEnabled: true, notify: (text, subtitle) => alerts.push({ text, subtitle }) }),
	);
	assert.equal(r.recovered, false);
	assert.equal(r.offline, true);
	assert.equal(r.alerted, true);
	assert.deepEqual(
		r.rungs.map((x) => x.rung),
		RUNGS,
	);
	// the alert names the board, the last error and the log
	assert.equal(alerts.length, 1);
	assert.match(alerts[0].text, /Board a is offline: erase_golden: the board did not answer afterwards/);
	assert.ok(alerts[0].text.includes(path.join(b.dir, 'a.recovery.jsonl')));
	assert.match(alerts[0].subtitle, /board a taken offline/);
	const entry = readRegistry(b.file).boards[0];
	assert.match(entry.offline.reason, /recovery failed after soft_reset failed, power_cycle ok, force_download ok, erase_golden ok/);
	assert.equal(entry.offline.log, path.join(b.dir, 'a.recovery.jsonl'));
	assert.equal(heldBoard({ worktree: b.wt, dir: b.dir, ...live }), null, 'the lock is released');
	assert.equal(fs.existsSync(path.join(b.dir, 'a.lock')), false);
	assert.equal(readLog('a', { dir: b.dir }).at(-1).event, 'offline');
	// with alerts.notify off there is no notification, and the offline record still stands
	const quiet = heldBench();
	const r2 = recoverBoard(opts(quiet, fakeBench(null).exec, { notify: () => assert.fail('no notification') }));
	assert.equal(r2.offline, true);
	assert.equal(r2.alerted, false);
	// an offline board is not climbed again
	assert.equal(recoverBoard(opts(b, f.exec)).attempted, false);
});

test('an offline board is never handed out, counted free or listed as free; boards online brings it back', () => {
	const b = heldBench();
	recoverBoard(opts(b, fakeBench(null).exec));
	const other = path.join(b.machine, 'wt2');
	fs.mkdirSync(other);
	const c = claim({ worktree: other, key: 'FW-4', pid: process.pid, file: b.file, dir: b.dir, resolve: () => PORT, ...live });
	assert.equal(c.ok, false);
	assert.equal(c.code, 75, 'the task waits for a person, as when every board is busy');
	assert.match(c.reason, /every board that matches any board is offline \(a\): a person checks it and runs dev-factory boards online/);
	assert.deepEqual(benchCount({ file: b.file, dir: b.dir, ...live }), { matching: 1, free: 0, offline: 1 });
	assert.ok(listBoards({ file: b.file, dir: b.dir, ...live })[0].offline);
	// the CLI shows it, and online is a person's command
	const env = { ...process.env, DF_STATE_DIR: b.machine };
	const cli = (...a) => spawnSync(process.execPath, [BOARDS, ...a], { env, encoding: 'utf8' });
	assert.match(cli('list').stdout, /^a .* offline since \S+ \(recovery failed after/m);
	assert.equal(cli('online', '--id', 'a').status, 0);
	assert.equal(readRegistry(b.file).boards[0].offline, undefined);
	assert.match(cli('online', '--id', 'a').stderr, /a is not offline/);
	assert.match(cli('online', '--id', 'zz').stderr, /no board named zz/);
	assert.equal(claim({ worktree: other, key: 'FW-4', pid: process.pid, file: b.file, dir: b.dir, resolve: () => PORT, ...live }).ok, true);
	// the functions directly
	assert.equal(setOffline('a', { reason: 'x', file: b.file }).ok, true);
	assert.equal(setOnline('a', { file: b.file }).ok, true);
	assert.equal(setOffline('nope', { reason: 'x', file: b.file }).ok, false);
});

test('a golden image is refused unless its build configuration is beside it and enables neither Secure Boot nor Flash Encryption', () => {
	assert.deepEqual(goldenProblems({ image: golden(), offset: '0x0' }), []);
	assert.match(goldenProblems({ image: golden('CONFIG_SECURE_BOOT=y\n'), offset: '0x0' }).join(), /enables Secure Boot or Flash Encryption/);
	assert.match(goldenProblems({ image: golden('CONFIG_SECURE_FLASH_ENC_ENABLED=y\n'), offset: '0x0' }).join(), /enables Secure Boot/);
	assert.match(goldenProblems({ image: golden(null), offset: '0x0' }).join(), /no build configuration beside the golden image/);
	assert.match(goldenProblems({ image: 'rel/golden.bin', offset: '0x0' }).join(), /absolute path/);
	assert.match(goldenProblems({ image: golden(), offset: '65536' }).join(), /--golden-offset must be a flash address in hex/);
	// the rung refuses it (logged as refused) and writes nothing
	const b = heldBench({ golden: { image: golden('CONFIG_SECURE_BOOT=y\n'), offset: '0x0' } });
	const f = fakeBench(null);
	const r = recoverBoard(opts(b, f.exec));
	assert.deepEqual(r.rungs.at(-1), { rung: 'erase_golden', result: 'refused', probe: 'failed' });
	assert.ok(!f.calls.some((c) => c.includes('erase_flash') || c.includes('write_flash')), 'nothing erased or written');
	assert.match(readLog('a', { dir: b.dir }).find((e) => e.rung === 'erase_golden').tail, /Secure Boot/);
	// and boards add refuses it too
	const machine = tmp();
	const file = path.join(machine, 'boards.json');
	const base = { id: 'g', chip: 'esp32s3', usbSerial: 'SN-g', neverProvisioned: true };
	assert.match(
		addBoard({ ...base, goldenImage: golden('CONFIG_SECURE_BOOT=y\n') }, { file }).problems.join(),
		/golden image's build configuration .* enables Secure Boot/,
	);
});

test('boards add takes the recovery fields and checks each', () => {
	const machine = tmp();
	const file = path.join(machine, 'boards.json');
	const base = { id: 'r', chip: 'esp32s3', usbSerial: 'SN-r', neverProvisioned: true };
	const bad = addBoard({ ...base, hub: '1-1; rm', hubPort: '0', relay: 'relay "$(x)" {action}' }, { file });
	for (const re of [/--hub must be the location/, /--hub-port must be/, /--relay-command must be a command template of plain words/])
		assert.match(bad.problems.join('\n'), re);
	assert.match(addBoard({ ...base, hub: '1-1' }, { file }).problems.join(), /--hub-port must be/);
	assert.match(addBoard({ ...base, relay: 'relayctl on' }, { file }).problems.join(), /must name \{action\}/);
	// through the CLI, as a person types it
	const image = golden();
	const env = { ...process.env, DF_STATE_DIR: machine };
	const r = spawnSync(
		process.execPath,
		[
			BOARDS,
			'add',
			'--id',
			'r',
			'--chip',
			'esp32s3',
			'--usb-serial',
			'SN-r',
			'--never-provisioned',
			'--hub',
			'20-2.1',
			'--hub-port',
			'4',
			'--relay-command',
			'usbrelay {board}_{action}',
			'--golden-image',
			image,
			'--golden-offset',
			'0x10000',
		],
		{ env, encoding: 'utf8' },
	);
	assert.equal(r.status, 0, r.stderr);
	const b = readRegistry(file).boards[0];
	assert.deepEqual([b.hub, b.hubPort, b.relay, b.golden], ['20-2.1', 4, 'usbrelay {board}_{action}', { image, offset: '0x10000' }]);
});

test('climb probes after every rung that ran and records the last error', () => {
	const drv = {
		softReset: () => ({ result: 'failed', output: 'Failed to connect' }),
		powerCycle: () => ({ result: 'skipped', output: 'none' }),
		forceDownload: () => ({ result: 'skipped', output: 'none' }),
		eraseAndGolden: () => ({ result: 'failed', output: 'chip stopped responding' }),
		probe: () => ({ result: 'failed', output: 'no answer', port: PORT }),
	};
	const logged = [];
	const r = climb({ id: 'x' }, { drv, log: (e) => logged.push(e) });
	assert.equal(r.recovered, false);
	assert.match(r.lastError, /^erase_golden: chip stopped responding/);
	assert.deepEqual(
		logged.map((e) => [e.rung, e.result, e.probe]),
		[
			['soft_reset', 'failed', 'failed'],
			['power_cycle', 'skipped', null],
			['force_download', 'skipped', null],
			['erase_golden', 'failed', 'failed'],
		],
	);
});

// ---- who may run it ----

test('only the flasher holding the board recovers it; the guard refuses uhubctl, relay commands and recovery.mjs run to every factory role', () => {
	// a run of another role, or a worktree that holds no board, climbs nothing
	const b = heldBench({}, 'builder');
	assert.throws(() => recoverBoard(opts(b, fakeBench(null).exec)), /for the builder role: only the flasher holding the board recovers it/);
	const free = tmp();
	assert.equal(recoverBoard({ worktree: free, file: b.file, dir: b.dir, exec: () => assert.fail('nothing runs'), ...live }).attempted, false);
	// the guard
	const plugin = path.resolve(import.meta.dirname, '..');
	const relayCommands = ['/usr/local/bin/relayctl --board {board} {action}', 'node /opt/bench/relay.mjs {action}'];
	const ctx = { branch: 'task/FW-3-x', home: '/Users/dev', stateDir: '/Users/dev/.dev-factory', cwd: '/work/app', env: {}, relayCommands };
	const refused = [
		'uhubctl -l 1-1 -p 3 -a cycle',
		'uhubctl',
		'sudo uhubctl -a off -p 1',
		'/opt/homebrew/bin/uhubctl -l 2 -p 1 -a 0',
		'relayctl --board a download',
		'/usr/local/bin/relayctl --board b run',
		'node /opt/bench/relay.mjs download',
		`node ${plugin}/scripts/recovery.mjs run --worktree /work/app`,
	];
	for (const role of ['builder', 'reviewer', 'debugger', 'researcher', 'flasher', 'improver'])
		for (const c of refused) assert.equal(evaluate(c, { ...ctx, role }).deny, true, `${role}: ${c}`);
	assert.match(evaluate('uhubctl -a cycle -p 2', { ...ctx, role: 'builder' }).reason, /recovery ladder's alone/);
	assert.match(evaluate(`node ${plugin}/scripts/recovery.mjs run --worktree /work/app`, { ...ctx, role: 'builder' }).reason, /recovery\.mjs log/);
	// reading the log is fine; another node script is not a relay
	for (const c of [`node ${plugin}/scripts/recovery.mjs log --id a`, 'node scripts/build.mjs', 'ls build'])
		assert.equal(evaluate(c, { ...ctx, role: 'builder' }).deny, false, `${c}: ${evaluate(c, { ...ctx, role: 'builder' }).reason ?? ''}`);
	// boards online is a person's, like add and remove
	for (const c of ['dev-factory boards online --id a', `node ${plugin}/scripts/boards.mjs online --id a`])
		for (const role of ['builder', 'flasher']) assert.equal(evaluate(c, { ...ctx, role }).deny, true, `${role}: ${c}`);
	// a person's own shell is not a factory run
	assert.equal(denyBenchPower({ cmd: 'ls', args: [] }, relayCommands), null);
	assert.equal(evaluate('uhubctl', { ...ctx, role: undefined }).deny, false);
});

test('the Bash hook reads the relay commands from the registry', () => {
	const hookScript = path.join(import.meta.dirname, '..', 'scripts', 'guard-bash.mjs');
	const b = heldBench();
	const repo = b.wt;
	fs.writeFileSync(path.join(repo, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-3', role: 'builder', branch: 'task/FW-3-x' }));
	const env = { ...process.env, DF_STATE_DIR: b.machine, HOME: path.join(b.machine, 'home') };
	const hook = (command) =>
		spawnSync(process.execPath, [hookScript], {
			input: JSON.stringify({ cwd: repo, tool_input: { command } }),
			env,
			cwd: repo,
			encoding: 'utf8',
		});
	const r = hook('relayctl --board a download');
	assert.equal(r.status, 2);
	assert.match(r.stderr, /recovery ladder's alone/);
});

test('recovery.mjs log reads the last entries; run refuses another role', () => {
	const b = heldBench();
	recoverBoard(opts(b, fakeBench('soft_reset').exec));
	const env = { ...process.env, DF_STATE_DIR: b.machine };
	const log = spawnSync(process.execPath, [RECOVERY, 'log', '--id', 'a', '--lines', '2'], { env, encoding: 'utf8' });
	assert.equal(log.status, 0, log.stderr);
	const lines = log.stdout.trim().split('\n').map(JSON.parse);
	assert.deepEqual(
		lines.map((e) => e.event ?? e.rung),
		['soft_reset', 'recovered'],
	);
	fs.writeFileSync(path.join(b.wt, '.dev-factory', 'run.json'), JSON.stringify({ key: 'FW-3', role: 'reviewer' }));
	const run = spawnSync(process.execPath, [RECOVERY, 'run', '--worktree', b.wt], { env, encoding: 'utf8' });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /for the reviewer role/);
});

test('a board known by its MAC address: the ladder never erases another chip found on its socket', () => {
	const MAC = '02:00:00:aa:bb:01';
	const bySocket = { usbSerial: undefined, usbLocation: '1-1.2', mac: MAC, relay: undefined };
	const bench = (mac, heals) => {
		const calls = [];
		let healed = !heals;
		const exec = (cmd, args) => {
			calls.push([cmd, ...args]);
			if (args.includes('write_flash')) healed = true;
			if (args.at(-1) === 'chip_id' && !healed && args.includes('hard_reset')) return { status: 2, stdout: '', stderr: 'Failed to connect' };
			return { status: 0, stdout: args.at(-1) === 'chip_id' ? `MAC: ${mac}\n` : 'ok\n', stderr: '' };
		};
		return { exec, calls };
	};
	const seen = [];
	const resolve = (u) => (seen.push(u), PORT);
	const b = heldBench(bySocket);
	const other = bench('02:00:00:aa:bb:02', false);
	const r = recoverBoard(opts(b, other.exec, { resolve }));
	assert.equal(r.recovered, false);
	assert.equal(r.offline, true);
	assert.match(r.lastError, /another chip/);
	assert.equal(
		other.calls.some((c) => c.includes('erase_flash') || c.includes('write_flash')),
		false,
		'nothing was erased or written',
	);
	assert.deepEqual(seen[0], { location: '1-1.2' }, 'found by its socket');
	// the board itself is erased and written as any other
	const own = heldBench(bySocket);
	const mine = bench(MAC, true);
	const ok = recoverBoard(opts(own, mine.exec, { resolve }));
	assert.equal(ok.by, 'erase_golden', JSON.stringify(ok));
	assert.equal(mine.calls.filter((c) => c.includes('erase_flash')).length, 1);
});
