import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { realGit, realGitEnv } from './real-git.mjs';
import { readStub, writeStub } from './stub.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const XCODE = '/Applications/Xcode.app/Contents/Developer';
const TOOLS = '/Library/Developer/CommandLineTools';
const having =
	(...files) =>
	(p) =>
		files.includes(p);

test('the git behind the macOS shim is found without asking the shim, and only when the shim is the git on PATH', () => {
	const env = { PATH: '/x:/usr/bin:/bin' };
	const mac = { platform: 'darwin', env, link: () => XCODE };
	assert.equal(realGit({ ...mac, exists: having('/usr/bin/git', `${XCODE}/usr/bin/git`, `${TOOLS}/usr/bin/git`) }), `${XCODE}/usr/bin/git`);
	assert.equal(
		realGit({
			...mac,
			env: { ...env, DEVELOPER_DIR: '/dev-dir' },
			exists: having('/usr/bin/git', '/dev-dir/usr/bin/git', `${XCODE}/usr/bin/git`),
		}),
		'/dev-dir/usr/bin/git',
	);
	const never = () => {
		throw new Error('ENOENT');
	};
	assert.equal(realGit({ ...mac, link: never, exists: having('/usr/bin/git', `${TOOLS}/usr/bin/git`) }), `${TOOLS}/usr/bin/git`);
	// the fallbacks: the PATH stays as it was
	assert.equal(realGit({ ...mac, exists: having('/usr/bin/git') }), null, 'nothing behind the shim');
	assert.equal(realGit({ ...mac, exists: having('/x/git', '/usr/bin/git', `${XCODE}/usr/bin/git`) }), null, 'another git comes first');
	assert.equal(realGit({ ...mac, platform: 'linux', exists: having('/usr/bin/git', `${XCODE}/usr/bin/git`) }), null);
	assert.deepEqual(realGitEnv(env, { platform: 'linux' }), env);
});

test('git in a test is not the macOS shim when there is a real one behind it', { skip: process.platform !== 'darwin' && 'macOS only' }, (t) => {
	const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
	const behind = realGit({ env: { ...process.env, PATH: '/usr/bin' } });
	if (!behind) return t.skip('no git behind the shim here');
	assert.notEqual(git, '/usr/bin/git');
	assert.match(execFileSync('git', ['--version'], { encoding: 'utf8' }), /^git version/);
});

test('review run ends when the kill of a command past its time limit is refused: the command left over never holds the process open', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-refused-'));
	const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
	g('init', '-q');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	fs.writeFileSync(path.join(root, 'notes.txt'), 'a line\n');
	g('add', '-A');
	g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
	fs.mkdirSync(path.join(root, '.dev-factory'));
	fs.writeFileSync(path.join(root, '.dev-factory', 'run.json'), JSON.stringify({ key: 'APP-1', role: 'reviewer', axis: 'peer', stage: 'verify' }));
	const script = `
		import { ChildProcess } from 'node:child_process';
		import { reviewRun } from ${JSON.stringify(path.join(ROOT, 'bin/qa.mjs'))};
		let group = null;
		process.kill = (pid) => { group = -pid; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
		ChildProcess.prototype.kill = () => false;
		const r = await reviewRun({ root: ${JSON.stringify(root)}, head: ${JSON.stringify(g('rev-parse', 'HEAD'))}, argv: ['tail', '-f', 'notes.txt'], timeoutMs: 300 });
		console.log(JSON.stringify({ timedOut: r.timedOut, group }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });
	const out = JSON.parse(r.stdout || '{}');
	try {
		assert.equal(out.timedOut, true, r.stderr);
		assert.equal(r.signal, null, 'it was still waiting for the command after 20 s');
		assert.equal(r.status, 0, r.stderr);
	} finally {
		if (Number.isInteger(out.group) && out.group > 1) process.kill(-out.group, 'SIGKILL');
	}
});

const canary = Number(process.env.SUITE_CANARY);
test(
	'the suite sandbox lets a test stop its own detached child, and refuses a signal to a process outside',
	{ skip: !(canary > 1) && 'only inside test/sandboxed.sh' },
	async () => {
		const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
		const ended = new Promise((res) => child.once('exit', (_, signal) => res(signal)));
		process.kill(-child.pid, 'SIGKILL');
		assert.equal(await ended, 'SIGKILL');
		assert.throws(() => process.kill(canary, 'SIGTERM'), { code: 'EPERM' });
		assert.throws(() => process.kill(-canary, 'SIGTERM'), { code: 'EPERM' });
	},
);

test('a stand-in is a link to a shared script and behaves as a script of its own; rewriting one leaves the shared script alone', () => {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'df-stub-'));
	const file = path.join(bin, 'tool');
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
	const shared = ['sh', 'bash'].map((s) => path.join(ROOT, 'test/stubs', s));
	const before = shared.map((f) => fs.readFileSync(f, 'utf8'));
	for (const shell of ['sh', 'bash']) {
		writeStub(file, `#!/bin/${shell}\necho "$0|$#|$2"\ncat\nexit 7\n`);
		assert.ok(fs.lstatSync(file).isSymbolicLink());
		const r = spawnSync('tool', ['a', 'b c'], { env, encoding: 'utf8', input: 'in\n' });
		assert.deepEqual([r.status, r.stdout], [7, `${file}|2|b c\nin\n`]);
	}
	writeStub(file, readStub(file).replace('exit 7', 'exit 8'));
	assert.equal(spawnSync('tool', [], { env }).status, 8);
	writeStub(file, '#!/usr/bin/env node\nprocess.exit(9);\n');
	assert.equal(spawnSync('tool', [], { env }).status, 9, 'another interpreter: a file of its own');
	assert.deepEqual(
		shared.map((f) => fs.readFileSync(f, 'utf8')),
		before,
	);
});
