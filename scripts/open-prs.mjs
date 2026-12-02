// How many open PRs belong to the factory, for the cap on open PRs (caps.maxOpenPrs). `gh pr list --author @me` counts every
// PR the person has open, their own work included, so the factory would stop claiming whenever its owner was busy. A PR is
// the factory's when its title or branch carries, as a whole word, the key of a task that is in flight (in progress or in
// review): `X-390` is not in `X-3901`.
//
//   open-prs.mjs [--max N]    prints {"open": n, "keys": [...], "stacked": n, "stackedKeys": [...], "max": N, "maxStacked": M};
//                             exit 0 under both caps, 20 at or over either (do not claim), 21 when it could not be counted (do not
//                             claim either: unknown is not zero). `open` counts the ordinary PRs against --max (caps.maxOpenPrs),
//                             `stacked` the PRs that carry a stack note against caps.maxStackedPrs.
//
// It runs as the scheduler, outside the agents' sandbox, where `gh` and the task source are reachable.
import { execFileSync } from 'node:child_process';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { makeSource } from './sources/index.mjs';
import { parseStackNote } from './stack-lib.mjs';
import { loadTrackerEnv, sandboxNote } from './state-env.mjs';

export const AT_CAP = 20;
export const UNKNOWN = 21;

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The word-boundary test for a key. A key is not part of a longer one on either side: `-` before it would make `12` match `APP-12`.
export const mentionsKey = (text, key) => !!key && new RegExp(`(?<![A-Za-z0-9-])${escapeRe(key)}(?![A-Za-z0-9])`).test(String(text ?? ''));

// -> the open PRs (number, title, branch) that carry one of `keys`
export function factoryPrs(prs, keys) {
	return prs.filter((pr) => keys.some((k) => mentionsKey(pr.title, k) || mentionsKey(pr.headRefName, k)));
}

// A PR whose body carries the stack note and still targets that blocker's branch is stacked; every other PR is ordinary.
// The note stays in the body after a retarget (the frontier reads it), so the base decides: a retargeted PR is ordinary.
export function splitStacked(prs) {
	const stacked = prs.filter((pr) => {
		const note = parseStackNote(pr.body);
		return !!note && (pr.baseRefName === undefined || pr.baseRefName === note.branch);
	});
	return { stacked, ordinary: prs.filter((pr) => !stacked.includes(pr)) };
}

// open and keys count the ordinary PRs, so a stack of dependent PRs does not use up caps.maxOpenPrs; stacked and stackedKeys
// count the stacked ones, which have their own cap (caps.maxStackedPrs).
export async function countOpen({ cfg = load(), list, prs } = {}) {
	const tasks = [...(await list({ states: ['inProgress'] })), ...(await list({ states: ['inReview'] }))];
	const keys = [...new Set(tasks.map((t) => t.key).filter(Boolean))];
	const { ordinary, stacked } = splitStacked(factoryPrs(await prs(), keys));
	return {
		open: ordinary.length,
		keys: ordinary.map((p) => p.number),
		stacked: stacked.length,
		stackedKeys: stacked.map((p) => p.number),
		inFlight: keys.length,
	};
}

// At the cap means a pass stops claiming, the same rule for both counts: an ordinary PR at `max`, or stacked PRs at `maxStacked`.
export function atCap({ open, stacked }, { max, maxStacked }) {
	const o = open >= max;
	const s = stacked >= maxStacked;
	return { open: o, stacked: s, any: o || s };
}

const ghPrs = () =>
	JSON.parse(
		execFileSync('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title,headRefName,baseRefName,body'], {
			encoding: 'utf8',
		}),
	);

if (isMain(import.meta.url)) {
	// run by hand (the status command) nothing has loaded .env.local: without this a Notion count fails with a 401
	loadTrackerEnv();
	const argv = process.argv.slice(2);
	const cfg = load();
	const max = Number(argv.includes('--max') ? argv[argv.indexOf('--max') + 1] : get('caps.maxOpenPrs', { config: cfg }));
	try {
		const source = makeSource(cfg);
		const r = await countOpen({ cfg, list: (f) => source.list(f), prs: ghPrs });
		const maxStacked = Number(get('caps.maxStackedPrs', { config: cfg }) ?? 10);
		console.log(JSON.stringify({ ...r, max, maxStacked }));
		process.exit(atCap(r, { max, maxStacked }).any ? AT_CAP : 0);
	} catch (e) {
		const note = sandboxNote('open-prs.mjs');
		console.log(JSON.stringify({ open: 'unknown', error: String(e.message).split('\n')[0], ...(note ? { note } : {}) }));
		process.exit(UNKNOWN);
	}
}
