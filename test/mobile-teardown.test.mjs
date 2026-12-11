import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { writeStub } from './stub.mjs';
import { MOBILE, cwdFromRealLsof, lane, withCalls } from './mobile-fixtures.mjs';

// ---- teardown, a failed native build, {environment}, the emulator's GPU ----

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const waitDead = (pid) => {
	for (let i = 0; i < 50 && alive(pid); i++) spawnSync('sleep', ['0.1']);
	return !alive(pid);
};

test("down stops Metro's grandchildren and frees the port", async () => {
	const { spawn } = await import('node:child_process');
	const l = lane({ platform: 'ios', mobile: { start: 'metro-tree' } });
	// a dev server that starts a child that starts its own child, as a package manager script does: the grandchild is the server
	writeStub(path.join(l.home, 'bin/metro-tree'), `#!/bin/bash\nbash -c 'sleep 61 & echo $! > "$HOME/grandchild.pid"; wait' &\nwait\n`);
	// lsof answers for the Metro port from the file "listener" (pids), and gives the working folder recorded for each pid
	writeStub(
		path.join(l.home, 'bin/lsof'),
		`#!/bin/bash
case "$*" in
  *"-d cwd"*) for a in "$@"; do [ "$prev" = -p ] && p="$a"; prev="$a"; done
    [ -f "${l.home}/cwd-$p" ] || ${cwdFromRealLsof}
    echo "p$p"; echo "n$(cat "${l.home}/cwd-$p")" ;;
  *"-iTCP:8081 -sTCP:LISTEN"*) cat "${l.home}/listener" 2>/dev/null ;;
esac
exit 0`,
	);
	const up = l.run('up');
	assert.equal(up.status, 0, up.stderr);
	const grandchild = Number(fs.readFileSync(path.join(l.home, 'grandchild.pid'), 'utf8'));
	assert.ok(alive(grandchild));
	// two listeners on the port this test started: one working inside the worktree (left over from this run), one outside it
	const inside = spawn('sleep', ['62'], { cwd: path.join(l.wt, 'app'), detached: true, stdio: 'ignore' });
	const outside = spawn('sleep', ['63'], { cwd: l.home, detached: true, stdio: 'ignore' });
	try {
		fs.writeFileSync(path.join(l.home, `cwd-${inside.pid}`), path.join(l.wt, 'app'));
		fs.writeFileSync(path.join(l.home, `cwd-${outside.pid}`), l.home);
		fs.writeFileSync(path.join(l.home, 'listener'), `${inside.pid}\n${outside.pid}\n`);
		const down = l.run('down');
		assert.equal(down.status, 0, down.stderr);
		assert.ok(waitDead(grandchild), 'the grandchild of Metro is stopped');
		// a child of this process stays a zombie until node reaps it, so wait for its exit event rather than polling its pid
		const exited = await new Promise((res) => {
			if (inside.exitCode !== null || inside.signalCode) return res(true);
			const t = setTimeout(() => res(false), 5000);
			inside.once('exit', () => (clearTimeout(t), res(true)));
		});
		assert.ok(exited, `the listener working inside the worktree is stopped:\n${down.stderr}`);
		assert.ok(alive(outside.pid), 'a listener working elsewhere is left alone');
		assert.match(down.stderr, /left alone/);
	} finally {
		for (const c of [inside, outside]) if (alive(c.pid)) process.kill(c.pid, 'SIGKILL');
		if (alive(grandchild)) process.kill(grandchild, 'SIGKILL');
	}
});

test('a failing native build exits 78', () => {
	for (const platform of ['ios', 'android']) {
		const l = lane({ platform, mobile: { build: 'echo broken >&2; exit 3', androidBuild: 'echo broken >&2; exit 3' } });
		const r = l.run('up');
		assert.equal(r.status, 78, `${platform}: ${r.stderr}`);
		assert.match(r.stderr, /native build failed/);
		l.run('down');
	}
});

test('{environment} is replaced by the remote environment’s name, else local', () => {
	const build = { build: `echo "ios-build {environment}" >> "$CALLS"` };
	const local = lane({ platform: 'ios', mobile: build });
	const r = spawnSync('bash', [MOBILE, 'up', '--worktree', local.wt], { encoding: 'utf8', env: withCalls(local), cwd: local.wt, timeout: 60000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(local.log(), /^ios-build local$/m);
	local.run('down');
	const remote = lane({ platform: 'ios', mobile: build });
	fs.writeFileSync(
		path.join(remote.wt, '.dev-factory/env.json'),
		JSON.stringify({ project: '', mode: 'remote', device: true, remote: { env: 'staging' } }),
	);
	const rr = spawnSync('bash', [MOBILE, 'up', '--worktree', remote.wt], {
		encoding: 'utf8',
		env: withCalls(remote),
		cwd: remote.wt,
		timeout: 60000,
	});
	assert.equal(rr.status, 0, rr.stderr);
	assert.match(remote.log(), /^ios-build staging$/m);
	remote.run('down');
});

test('the emulator starts with -gpu host unless DF_EMULATOR_GPU says otherwise', () => {
	const host = lane({ platform: 'android' });
	assert.equal(host.run('up').status, 0);
	assert.match(host.log(), /emulator -avd Pixel_API_34 .*-gpu host/);
	host.run('down');
	const other = lane({ platform: 'android', env: { DF_EMULATOR_GPU: 'swiftshader_indirect' } });
	assert.equal(other.run('up').status, 0);
	assert.match(other.log(), /emulator -avd Pixel_API_34 .*-gpu swiftshader_indirect/);
	assert.doesNotMatch(other.log(), /-gpu host/);
	other.run('down');
	const hyphen = lane({ platform: 'android', env: { DF_EMULATOR_GPU: 'auto-no-window' } });
	const h = hyphen.run('up');
	assert.equal(h.status, 0, h.stderr);
	assert.match(hyphen.log(), /emulator -avd Pixel_API_34 .*-gpu auto-no-window/);
	hyphen.run('down');
	const bad = lane({ platform: 'android', env: { DF_EMULATOR_GPU: 'host; touch /tmp/x' } });
	const r = bad.run('up');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /DF_EMULATOR_GPU/);
});

test('DF_EMULATOR_GPU is checked only where an emulator starts: iOS ignores it, and down still cleans up', () => {
	const ios = lane({ platform: 'ios', env: { DF_EMULATOR_GPU: 'not valid!' } });
	const up = ios.run('up');
	assert.equal(up.status, 0, up.stderr);
	assert.ok(fs.existsSync(path.join(ios.wt, '.dev-factory/metro.pid')));
	const down = ios.run('down');
	assert.equal(down.status, 0, down.stderr);
	assert.doesNotMatch(down.stderr, /DF_EMULATOR_GPU/);
	assert.equal(fs.existsSync(path.join(ios.wt, '.dev-factory/metro.pid')), false, 'Metro was stopped');
});

// ---- teardown trusts nothing it did not start ----

test('down leaves alone a metro.pid whose process works outside the worktree, and only removes the file', async () => {
	const { spawn } = await import('node:child_process');
	const l = lane({ platform: 'ios' });
	// a process tree this test started, working outside the worktree: what a pid reused by the system would look like
	const other = spawn('bash', ['-c', 'sleep 65 & wait'], { cwd: l.home, detached: true, stdio: 'ignore' });
	try {
		fs.writeFileSync(path.join(l.wt, '.dev-factory/metro.pid'), String(other.pid));
		const down = l.run('down');
		assert.equal(down.status, 0, down.stderr);
		// a child of this process stays a zombie until node reaps it, so watch for its exit event rather than polling its pid
		const exited = await new Promise((res) => {
			if (other.exitCode !== null || other.signalCode) return res(true);
			const t = setTimeout(() => res(false), 500);
			other.once('exit', () => (clearTimeout(t), res(true)));
		});
		assert.equal(exited, false, 'the unrelated process is left alone');
		assert.equal(fs.existsSync(path.join(l.wt, '.dev-factory/metro.pid')), false, 'the stale pid file is removed');
		assert.match(down.stderr, /stale metro\.pid/);
	} finally {
		try {
			process.kill(-other.pid, 'SIGKILL');
		} catch {}
	}
});

test('down never stops its own ancestors, even when metro.pid names one working inside the worktree', () => {
	const l = lane({ platform: 'ios' });
	const pidFile = path.join(l.wt, '.dev-factory/metro.pid');
	// a shell this test starts, inside the worktree, writes its own pid as Metro's and then runs down as its child
	const r = spawnSync('bash', ['-c', 'echo $$ > "$1"; bash "$2" down --worktree "$3"; echo "down exit $?"', 'x', pidFile, MOBILE, l.wt], {
		encoding: 'utf8',
		env: l.runEnv,
		cwd: l.wt,
		timeout: 60000,
	});
	assert.equal(r.signal, null, `the shell that ran down was killed:\n${r.stderr}`);
	assert.match(r.stdout, /down exit 0/);
	assert.match(r.stderr, /stale metro\.pid/);
	assert.equal(fs.existsSync(pidFile), false);
});

test("after a failed start, down sweeps the port this run's Metro had, not the configured one", () => {
	const l = lane({ platform: 'ios', mobile: { build: 'echo broken >&2; exit 3' } });
	// another live run holds 8081, so this run's Metro takes 8082
	fs.mkdirSync(path.join(l.state, 'metro-ports/8081'), { recursive: true });
	fs.writeFileSync(path.join(l.state, 'metro-ports/8081/worktree'), path.join(l.home, 'elsewhere'));
	const up = l.run('up');
	assert.equal(up.status, 78, up.stderr);
	assert.match(up.stderr, /starting Metro on 8082/);
	fs.writeFileSync(path.join(l.home, 'lsof.log'), '');
	const down = l.run('down');
	assert.equal(down.status, 0, down.stderr);
	const asked = fs.readFileSync(path.join(l.home, 'lsof.log'), 'utf8');
	assert.match(asked, /-iTCP:8082 -sTCP:LISTEN/, asked);
	assert.doesNotMatch(asked, /-iTCP:8081/, asked);
	assert.equal(fs.existsSync(path.join(l.state, 'metro-ports/8082')), false, "down gives this run's port claim back");
	assert.ok(fs.existsSync(path.join(l.state, 'metro-ports/8081')), "and leaves the other run's alone");
});
