import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const SCRIPTS = path.resolve(import.meta.dirname, '..', 'scripts');
const CONFIG = path.join(SCRIPTS, 'config.mjs');

function project(config) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-once-')));
	spawnSync('git', ['init', '-q'], { cwd: dir });
	fs.mkdirSync(path.join(dir, '.devfactory'));
	fs.writeFileSync(path.join(dir, '.devfactory', 'config.json'), JSON.stringify(config));
	return dir;
}
// runs a bash 3.2 script that sourced settings-once.sh; a `node` before the real one counts the starts
function shell(cwd, script, env = {}) {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'df-once-bin-'));
	const count = path.join(bin, 'starts');
	fs.writeFileSync(count, '');
	fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho x >> "${count}"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
	const r = spawnSync('/bin/bash', ['-uo', 'pipefail', '-c', `. "${SCRIPTS}/settings-once.sh"\n${script}`], {
		cwd,
		encoding: 'utf8',
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
	});
	assert.equal(r.stderr, '');
	return { out: r.stdout, starts: fs.readFileSync(count, 'utf8').length / 2 };
}

const ODD = [`it's "quoted" $HOME \`id\` $(id) \\ \\n %s !x`, 'two\nlines\n\n  indented', "'", "'; touch pwned; '", '-n', '', '  spaces  ', 'é 雪'];

test('settings read in one start are byte for byte what config.mjs get prints, and no value is run by the shell', () => {
	for (const value of ODD) {
		const dir = project({ environment: { processCheck: value, setup: [value, 'b'], hosts: { 'app.local': '127.0.0.1' }, readyTimeout: 7 } });
		const paths = ['processCheck', 'setup', 'hosts', 'readyTimeout', 'user', 'idf.version'].map((p) => `environment.${p}`);
		const { out, starts } = shell(
			dir,
			`settings_load ${paths.join(' ')}\nfor p in ${paths.join(' ')}; do v="$(setting $p)"; printf '%s\\0' "$v"; done`,
		);
		const want = paths.map((p) => spawnSync('node', [CONFIG, 'get', p], { cwd: dir, encoding: 'utf8' }).stdout.replace(/\n+$/, ''));
		assert.deepEqual(out.split('\0').slice(0, -1), want, JSON.stringify(value));
		assert.equal(starts, 1);
		assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
	}
});

test('a DF_ variable still overrides the setting, and a path that was not loaded is asked for', () => {
	const dir = project({ caps: { maxConcurrent: 2 }, environment: { service: 'web' } });
	const r = shell(dir, 'settings_load caps.maxConcurrent\nsetting caps.maxConcurrent; echo; setting environment.service', {
		DF_MAX_CONCURRENT: '5',
	});
	const get = spawnSync('node', [CONFIG, 'get', 'caps.maxConcurrent'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, DF_MAX_CONCURRENT: '5' },
	});
	assert.equal(r.out, `${get.stdout}web\n`);
	assert.equal(r.starts, 2);
	// a variable of that name in the environment is not a setting
	assert.equal(shell(dir, 'setting environment.service', { SETTING_environment_service: 'planted' }).out, 'web\n');
});

test('in another folder the settings are read there, not remembered', () => {
	const a = project({ environment: { service: 'one' } });
	const b = project({ environment: { service: 'two' } });
	assert.equal(shell(a, `settings_load environment.service\ncd "${b}"\nsetting environment.service`).out, 'two\n');
});

test('config.mjs vars refuses a path that could not be part of a variable name', () => {
	for (const p of ['a;b', 'a b', '$x', 'a..b', '']) assert.equal(spawnSync('node', [CONFIG, 'vars', p], { encoding: 'utf8' }).status, 3, p);
	assert.equal(spawnSync('node', [CONFIG, 'vars'], { encoding: 'utf8' }).status, 3);
});

test('every setting the scripts name is in the list they load, so none falls back to a start of its own', () => {
	for (const [file, prefix, also] of [
		['e2e-env.sh', 'environment.', ['wokwi.toolchain', 'hil.toolchain']],
		[
			'mobile-env.sh',
			'mobile.',
			['deviceSetup', 'androidDeviceSetup', 'build', 'androidBuild', 'open', 'androidOpen', 'nativeInputs', 'androidNativeInputs'],
		],
		['doctor.sh', '', []],
	]) {
		const text = fs.readFileSync(path.join(SCRIPTS, file), 'utf8');
		const list = /^(?:settings_load|MOBILE_SETTINGS=\()((?:.*\\\n)*[^\n]*(?:\n {2}[^\n]*\))?)/m.exec(text)[1];
		const loaded = new Set(
			list
				.split(/[\s\\()]+/)
				.filter(Boolean)
				.map((p) => (file === 'mobile-env.sh' ? `mobile.${p}` : p)),
		);
		const named = [...text.matchAll(/\$\((?:cfg|mobile_cmd) ([A-Za-z.]+)/g)].map((m) => prefix + m[1]);
		assert.ok(named.length > 4, file);
		for (const p of [...named, ...also.map((x) => prefix + x)]) assert.ok(loaded.has(p), `${file}: ${p}`);
	}
});
