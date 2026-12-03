// The tick's tools for stacked PRs (see stack-lib.mjs for the rules).
//
//   stack.mjs plan --file TICKET --blockers KEY:state,KEY:state    print {action, base, pr, depth} or {action:'wait', reason}
//   stack.mjs note --pr N --branch B                               print the line a stacked PR's body carries
//   stack.mjs sync --worktree DIR --ref origin/BRANCH              merge the ref into the checked-out branch and push it; exit 4 on a conflict (aborted)
//   stack.mjs retarget --pr N --worktree DIR --to BRANCH           the blocker merged into BRANCH: rebase the dependent's own commits
//                                                                  onto origin/BRANCH, push with --force-with-lease, then gh pr edit --base
//
// A step changes only the dependent: sync refuses a ref that is the checked-out branch itself (merging a stack base into itself
// and pushing it would push someone else's branch), and retarget refuses a PR that is not the checked-out branch's own stacked PR
// (retargetable), so a PR the factory only stacks on (tasks.stackOnAnyPr: possibly a person's) is never pushed to or retargeted.
//
// sync and retarget refuse a protected or detached branch (protectedFrom adds the configured base and merge targets)
// before changing anything. sync prints {status, pushed}; a push that fails after the merge prints {status, pushed:false, error}
// and exits 5 with the merge committed locally. retarget prints {status, pushed, retargeted}; a rebase conflict is aborted, the PR
// is still pointed at BRANCH, and it prints {status:'conflict', files, retargeted} and exits 4; a push that fails (origin moved:
// the lease) prints {status, pushed:false, error}, exits 5 and leaves the PR on its old base. Only a dead branch is rebased away
// from: a live blocker's new commits are merged in by sync, never rebased, so nothing a person may have built on moves.
// plan is read-only. state is the blocker's logical task state (ready, inProgress, inReview, reviewed, done). The
// tick calls it only when tasks.unblockOnPr is on; the result is a decision, never a block: 'wait' leaves the task in ready.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { load } from './config.mjs';
import { prStateFor } from './frontier.mjs';
import { isMain } from './is-main.mjs';
import {
	parseStackNote,
	planStack,
	protectedFrom,
	pushableBranch,
	pushBranch,
	pushRebased,
	rebaseBranch,
	retargetable,
	stackNote,
	stackSettings,
	syncBranch,
} from './stack-lib.mjs';
import { validName } from './worktree.mjs';

export const CONFLICT = 4;
export const PUSH_FAILED = 5;

function args(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
		else out._.push(argv[i]);
	}
	return out;
}

const gh = (a) => execFileSync('gh', a, { encoding: 'utf8' });

export function livePlan({ cfg, text, blockers, run = gh }) {
	const { enabled, maxDepth, anyPr } = stackSettings(cfg);
	const openPrCache = {};
	const rows = blockers.map(({ key, state }) => {
		const done = state === 'done';
		if (done || (!anyPr && !['inReview', 'reviewed'].includes(state))) return { key, done, taskState: state, pr: null };
		const pr = prStateFor(key, run, { anyPr, openPrCache });
		let files = [];
		if (pr?.state === 'OPEN')
			files = run(['pr', 'diff', String(pr.number), '--name-only'])
				.split('\n')
				.filter(Boolean);
		return { key, done, taskState: state, pr, files };
	});
	return planStack({ blockers: rows, text, enabled, maxDepth, anyPr });
}

const gitIn = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hasCommit = (repo, oid) => {
	try {
		gitIn(repo, 'cat-file', '-e', `${oid}^{commit}`);
		return true;
	} catch {
		return false;
	}
};

// The retarget of a stacked PR whose blocker merged: rebase the dependent's own commits (those after the blocker's last head)
// onto origin/<to>, push them with a lease on the tip they replace, and only then point the PR at <to>, so nothing later (auto-merge,
// a review settling) ever acts on a PR whose base is a dead branch. A rebase that conflicts is aborted and the PR is still pointed at
// <to>, so the conflict fix pass works against the live base; a push that fails leaves the PR where it was.
// Returns { code: 0 | CONFLICT | PUSH_FAILED, out }; throws, before anything changes, on a protected or detached branch, a PR that
// is not the checked-out branch's own stacked PR, or a blocker that did not merge into <to>.
export function retargetFlow({ pr, worktree, to, cfg, gh: run = gh }) {
	if (!validName(to)) throw new Error(`'${to}' is not a usable branch name`);
	const also = protectedFrom(cfg);
	const branch = pushableBranch({ repo: worktree, also });
	if (to === branch) throw new Error(`${to} is the branch being stacked on, not the dependent's: nothing is rebased or pushed`);
	const view = JSON.parse(run(['pr', 'view', String(pr), '--json', 'headRefName,baseRefName,body']));
	retargetable({ pr: view, branch });
	const note = parseStackNote(view.body);
	const blocker = JSON.parse(run(['pr', 'view', String(note.number), '--json', 'state,headRefOid,baseRefName,body']));
	if (blocker.state !== 'MERGED') throw new Error(`blocker PR #${note.number} is ${blocker.state}, not merged: nothing to retarget`);
	if (blocker.baseRefName !== to) throw new Error(`blocker PR #${note.number} merged into ${blocker.baseRefName}, not ${to}`);
	const upstream = blocker.headRefOid;
	if (typeof upstream !== 'string' || !/^[0-9a-f]{7,64}$/i.test(upstream)) throw new Error(`blocker PR #${note.number} has no head commit`);
	// the blocker's branch may be gone; GitHub keeps its last head under refs/pull/<M>/head
	if (!hasCommit(worktree, upstream)) gitIn(worktree, 'fetch', '--quiet', 'origin', `refs/pull/${note.number}/head`);
	// the heads of the blockers below the blocker (a longer chain): commits reachable from them are theirs, not the dependent's.
	// A head that cannot be read or fetched is left out, which only makes the check below stricter.
	const blockerHeads = [];
	for (let n = parseStackNote(blocker.body), i = 0; n && i < 10; i++) {
		let lower;
		try {
			lower = JSON.parse(run(['pr', 'view', String(n.number), '--json', 'headRefOid,body']));
		} catch {
			break;
		}
		const oid = lower?.headRefOid;
		if (typeof oid === 'string' && /^[0-9a-f]{7,64}$/i.test(oid)) {
			if (!hasCommit(worktree, oid))
				try {
					gitIn(worktree, 'fetch', '--quiet', 'origin', `refs/pull/${n.number}/head`);
				} catch {
					/* not on origin */
				}
			if (hasCommit(worktree, oid)) blockerHeads.push(oid);
		}
		n = parseStackNote(lower?.body);
	}
	const r = rebaseBranch({ repo: worktree, onto: `origin/${to}`, upstream, branch, blockerHeads });
	const point = () => {
		if (view.baseRefName === to) return false;
		run(['pr', 'edit', String(pr), '--base', to]);
		return true;
	};
	// commits that would be left out and are not the blockers': nothing is rebased, and a person (or the conflict fix pass) decides
	if (r.unaccounted?.length) {
		const list = r.unaccounted.map((c) => c.slice(0, 12)).join(', ');
		return {
			code: CONFLICT,
			out: {
				status: 'conflict',
				files: [],
				unaccounted: r.unaccounted,
				message: `the rebase would drop ${list}, which are not the blocker's: nothing was rebased`,
				retargeted: point(),
			},
		};
	}
	if (r.status === 'conflict') return { code: CONFLICT, out: { status: 'conflict', files: r.files, retargeted: point() } };
	let pushed;
	try {
		({ pushed } = pushRebased({ repo: worktree, also, lease: r.lease }));
	} catch (e) {
		return { code: PUSH_FAILED, out: { status: r.status, pushed: false, error: String(e.message).split('\n')[0] } };
	}
	return { code: 0, out: { status: r.status, pushed, retargeted: point() } };
}

function main() {
	const a = args(process.argv.slice(2));
	const cmd = a._[0];
	if (cmd === 'plan' && a.file && typeof a.blockers === 'string') {
		const blockers = a.blockers
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => {
				const [key, state] = s.split(':');
				return { key, state };
			});
		console.log(JSON.stringify(livePlan({ cfg: load(), text: fs.readFileSync(a.file, 'utf8'), blockers })));
	} else if (cmd === 'note' && a.pr && validName(a.branch)) {
		console.log(stackNote({ number: Number(a.pr), branch: a.branch }));
	} else if (cmd === 'retarget' && a.pr && a.worktree && a.to) {
		const { code, out } = retargetFlow({ pr: a.pr, worktree: a.worktree, to: a.to, cfg: load() });
		console.log(JSON.stringify(out));
		process.exit(code);
	} else if (cmd === 'sync' && a.worktree && a.ref) {
		const ref = a.ref;
		if (!validName(ref.replace(/^origin\//, ''))) throw new Error(`'${ref}' is not a usable ref`);
		// a protected or detached branch fails here, before anything is merged
		const also = protectedFrom(load());
		const branch = pushableBranch({ repo: a.worktree, also });
		if (ref.replace(/^origin\//, '') === branch)
			throw new Error(`${ref} is the branch being stacked on, not the dependent's: nothing is merged or pushed`);
		const r = syncBranch({ repo: a.worktree, ref });
		if (r.status === 'conflict') {
			console.log(JSON.stringify(r));
			process.exit(CONFLICT);
		}
		// a merged branch is pushed here because a scheduled pass runs no agent that may `git push`; a current one
		// may still be unpushed after an earlier failed push, which pushBranch finds by commits ahead of origin
		let pushed;
		try {
			({ pushed } = pushBranch({ repo: a.worktree, also }));
		} catch (e) {
			console.log(JSON.stringify({ ...r, pushed: false, error: String(e.message).split('\n')[0] }));
			process.exit(PUSH_FAILED);
		}
		console.log(JSON.stringify({ ...r, pushed }));
	} else {
		throw new Error('usage: stack.mjs plan|note|sync|retarget (see the header of this file)');
	}
}

if (isMain(import.meta.url)) {
	try {
		main();
	} catch (e) {
		console.error(`stack: ${e.message}`);
		process.exit(1);
	}
}
