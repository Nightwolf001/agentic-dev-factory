// The tick's tools for stacked PRs (see stack-lib.mjs for the rules).
//
//   stack.mjs plan --file TICKET --blockers KEY:state,KEY:state    print {action, base, pr, depth} or {action:'wait', reason}
//   stack.mjs note --pr N --branch B                               print the line a stacked PR's body carries
//   stack.mjs sync --worktree DIR --ref origin/BRANCH              merge the ref into the checked-out branch and push it; exit 4 on a conflict (aborted)
//   stack.mjs retarget --pr N --worktree DIR --to BRANCH           point the PR at BRANCH (gh pr edit --base), then sync with origin/BRANCH
//
// A step changes only the dependent: sync refuses a ref that is the checked-out branch itself (merging a stack base into itself
// and pushing it would push someone else's branch), and retarget refuses a PR that is not the checked-out branch's own stacked PR
// (retargetable), so a PR the factory only stacks on (tasks.stackOnAnyPr: possibly a person's) is never pushed to or retargeted.
//
// sync and retarget refuse a protected or detached branch (protectedFrom adds the configured base and merge targets)
// before changing anything, and print {status, pushed}. A push that fails after the merge prints
// {status, pushed:false, error} and exits 5: the merge is committed locally and the PR may already point at its new base.
// plan is read-only. state is the blocker's logical task state (ready, inProgress, inReview, reviewed, done). The
// tick calls it only when tasks.unblockOnPr is on; the result is a decision, never a block: 'wait' leaves the task in ready.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { load } from './config.mjs';
import { prStateFor } from './frontier.mjs';
import { isMain } from './is-main.mjs';
import { planStack, protectedFrom, pushableBranch, pushBranch, retargetable, stackNote, stackSettings, syncBranch } from './stack-lib.mjs';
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
	} else if ((cmd === 'sync' && a.worktree && a.ref) || (cmd === 'retarget' && a.pr && a.worktree && a.to)) {
		const ref = cmd === 'sync' ? a.ref : `origin/${a.to}`;
		if (!validName(ref.replace(/^origin\//, ''))) throw new Error(`'${ref}' is not a usable ref`);
		// a protected or detached branch fails here, before the PR is retargeted or anything is merged
		const also = protectedFrom(load());
		const branch = pushableBranch({ repo: a.worktree, also });
		if (ref.replace(/^origin\//, '') === branch)
			throw new Error(`${ref} is the branch being stacked on, not the dependent's: nothing is merged or pushed`);
		if (cmd === 'retarget') {
			retargetable({ pr: JSON.parse(gh(['pr', 'view', String(a.pr), '--json', 'headRefName,body'])), branch });
			gh(['pr', 'edit', String(a.pr), '--base', a.to]);
		}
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
