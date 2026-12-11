// On macOS /usr/bin/git is a shim: it asks xcrun for the real git on every call, and where xcrun cannot write its cache (a sandbox) that
// takes about 95 ms against the 4 ms of git itself. The suite calls git thousands of times, so it runs the git behind the shim.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SHIM = '/usr/bin/git';
const isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

// The git the shim would run, or null when the PATH already finds another git, or none is installed behind the shim. Found in the folders
// xcode-select uses, without starting a process.
export function realGit({ platform = process.platform, env = process.env, exists = isFile, link = (p) => fs.readlinkSync(p) } = {}) {
	if (platform !== 'darwin') return null;
	const first = (env.PATH ?? '')
		.split(path.delimiter)
		.map((d) => path.join(d, 'git'))
		.find((p) => exists(p));
	if (first !== SHIM) return null;
	let selected = null;
	try {
		selected = link('/var/db/xcode_select_link');
	} catch {
		/* never selected: the command line tools are the default */
	}
	for (const dir of [env.DEVELOPER_DIR, selected, '/Library/Developer/CommandLineTools']) {
		const git = dir && path.join(dir, 'usr/bin/git');
		if (git && exists(git)) return git;
	}
	return null;
}

// A copy of an environment whose PATH starts with a folder holding a link to the real git, and nothing else of Xcode's.
export function realGitEnv(env = process.env, opts = {}) {
	const git = realGit({ env, ...opts });
	if (!git) return { ...env };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-test-git-'));
	fs.symlinkSync(git, path.join(dir, 'git'));
	process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
	return { ...env, PATH: [dir, env.PATH].filter(Boolean).join(path.delimiter) };
}
