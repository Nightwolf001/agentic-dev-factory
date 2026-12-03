// The peer review step (review.peer): three stages after the specialist steps, each a fresh reviewer dispatch. `find` lists
// candidate defects with the command that would show each; `verify` runs those commands through `qa.mjs review run` and marks a
// finding confirmed only when a run shows it; `recheck` reads the confirmed ones against the code and the run log and records once.
// Only an executed claim settles anything, so only a confirmed Critical or High blocks.
//
// The prompts are the plugin's own (skills/review/peer/) unless review.peer.promptsFrom names a folder inside the repository that
// holds all three. A folder that leaves the repository, or lacks a file, is a problem the scheduler records as a skip with the
// reason; it is never read and never a crash.
//
//   peer-lib.mjs prompts --worktree W    prints {ok, dir, files} or {ok: false, reason}; exit 0 when ok, 1 otherwise
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from './config.mjs';
import { isMain } from './is-main.mjs';

export const PEER_STAGES = ['find', 'verify', 'recheck'];

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const real = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
};
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);

// -> { ok: true, dir, files: { find, verify, recheck } } | { ok: false, reason }
export function peerPrompts({ config = {}, root, pluginRoot = PLUGIN }) {
	const from = config?.review?.peer?.promptsFrom ?? null;
	if (from === null) {
		const dir = path.join(pluginRoot, 'skills', 'review', 'peer');
		const missing = PEER_STAGES.filter((s) => !fs.existsSync(path.join(dir, `${s}.md`)));
		if (missing.length) return { ok: false, reason: `the plugin's peer prompts lack ${missing.map((s) => `${s}.md`).join(', ')} (${dir})` };
		return { ok: true, dir, files: Object.fromEntries(PEER_STAGES.map((s) => [s, path.join(dir, `${s}.md`)])) };
	}
	if (typeof from !== 'string' || !from || path.isAbsolute(from) || from.split(/[\\/]/).includes('..'))
		return { ok: false, reason: `review.peer.promptsFrom ${JSON.stringify(from)} is not a relative folder inside the repository (no ..)` };
	const top = real(root);
	if (!top) return { ok: false, reason: `the repository ${root} cannot be read` };
	const dir = real(path.join(top, from));
	if (!dir) return { ok: false, reason: `review.peer.promptsFrom ${from} does not exist in the repository` };
	if (!inside(dir, top)) return { ok: false, reason: `review.peer.promptsFrom ${from} leads outside the repository` };
	const files = {};
	const problems = [];
	for (const s of PEER_STAGES) {
		const f = real(path.join(dir, `${s}.md`));
		if (!f || !fs.statSync(f).isFile()) problems.push(`${s}.md is missing`);
		else if (!inside(f, top)) problems.push(`${s}.md leads outside the repository`);
		else files[s] = path.join(dir, `${s}.md`);
	}
	if (problems.length) return { ok: false, reason: `review.peer.promptsFrom ${from}: ${problems.join('; ')}` };
	return { ok: true, dir, files };
}

function main(argv) {
	const [cmd, ...rest] = argv;
	if (cmd !== 'prompts') {
		console.error('usage: peer-lib.mjs prompts --worktree W');
		process.exit(3);
	}
	const at = rest.indexOf('--worktree');
	const root = path.resolve(at >= 0 && rest[at + 1] ? rest[at + 1] : process.cwd());
	let config;
	try {
		config = load(undefined, { from: root });
	} catch (e) {
		const out = { ok: false, reason: `the settings cannot be read (${e?.message ?? e})` };
		console.log(JSON.stringify(out));
		process.exit(1);
	}
	const out = peerPrompts({ config, root });
	console.log(JSON.stringify(out));
	process.exit(out.ok ? 0 : 1);
}

if (isMain(import.meta.url)) main(process.argv.slice(2));
