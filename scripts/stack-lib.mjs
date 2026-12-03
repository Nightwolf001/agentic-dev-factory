// Stacked PRs: building a task whose blockers are not done yet, on top of the branch of a blocker that already has
// an open PR. Everything here is a pure decision over data the caller gathered (planStack, stackAction) except
// syncBranch (which merges a live blocker's new commits), pushBranch (which pushes the checked-out branch, never forced),
// rebaseBranch (which moves a dependent off a blocker that merged) and pushRebased (which pushes that rebase with a lease).
// None of them touches a protected branch, and no function here resolves a conflict.
//
// Vocabulary: the blocker is the task being built on; its PR is the stack base; the dependent is the task built on it.
// A PR carries one line (stackNote) naming the PR it was stacked on, which is how every later pass finds the stack.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { get } from './config.mjs';
import { normaliseRef, parseBlockedBy } from './sources/common.mjs';
import { parseBase, validName } from './worktree.mjs';

export const DEFAULT_MAX_DEPTH = 3;

// anyPr (tasks.stackOnAnyPr) lets a blocker's open PR be any PR that names it (frontier.mjs matchesTask), a person's included, and
// the blocker be in any state but done. It is on only together with tasks.unblockOnPr.
export function stackSettings(cfg) {
	const enabled = get('tasks.unblockOnPr', { config: cfg }) === true;
	return {
		enabled,
		maxDepth: get('caps.maxStackDepth', { config: cfg }) ?? DEFAULT_MAX_DEPTH,
		anyPr: enabled && get('tasks.stackOnAnyPr', { config: cfg }) === true,
	};
}

export const stackNote = ({ number, branch }) => `This PR is stacked on PR #${number} (branch \`${branch}\`): review only the commits after it.`;

export function parseStackNote(body) {
	const m = /stacked on PR #(\d+) \(branch `([^`\s]+)`\)/i.exec(String(body ?? ''));
	return m ? { number: Number(m[1]), branch: m[2] } : null;
}

// File paths a ticket mentions: something with a directory part and an extension, not a URL.
export function pathsIn(text) {
	const out = [];
	const clean = String(text ?? '').replace(/https?:\/\/\S+/g, ' ');
	for (const m of clean.matchAll(/(?:^|[\s`'"(\[])((?:[\w.-]+\/)+[\w.-]+\.\w+)(?=$|[\s`'")\],:;])/g)) if (!out.includes(m[1])) out.push(m[1]);
	return out;
}

const linked = (text, key) => parseBlockedBy(text).some((r) => normaliseRef(r) === key.toUpperCase());

// Whether the task's scope depends on the blocker's code: the ticket names the blocker in a `Blocked by:` line, or
// mentions a file the blocker's PR changes. A blocker that is only ordering (a native link, no shared files) is
// not stacked on.
export function dependsOn({ text, key, files = [] }) {
	if (linked(text, key)) return true;
	const mine = pathsIn(text);
	return files.some((f) => mine.includes(f));
}

// With anyPr a blocker in any state but done or ready: a ready blocker is the factory's to claim, and building it would race the PR.
const stateOk = (b, anyPr) => (anyPr ? !b.done && !['done', 'ready'].includes(b.taskState) : ['inReview', 'reviewed'].includes(b.taskState));
const stackable = (b, anyPr) => stateOk(b, anyPr) && b.pr?.state === 'OPEN' && b.pr.onOrigin === true;

const why = (b, anyPr) => {
	if (anyPr && b.taskState === 'ready') return `${b.key} is ready: the factory would build it itself, so it is not stacked on`;
	if (!stateOk(b, anyPr)) return `${b.key} is ${b.taskState ?? 'not started'}`;
	if (b.pr?.ambiguous) return `${b.key} has more than one open PR naming it (${b.pr.ambiguous.map((n) => `#${n}`).join(', ')})`;
	if (!b.pr) return `${b.key} has no PR`;
	if (b.pr.state === 'MERGED') return `${b.key} is merged but not done yet`;
	if (b.pr.state !== 'OPEN') return `${b.key} has a closed PR`;
	return `${b.key}'s branch is not on origin`;
};

// blockers: [{ key, done, taskState, pr: { number, state, headRefName, baseRefName, onOrigin, chain } | null, files? }]
// chain is the PR's head branch followed by the branches it is stacked on, lowest last ([self] when it is on the base).
// Returns { action: 'build', base: null } (nothing unmerged: the default base),
// { action: 'stack', base, pr, depth } or { action: 'wait', reason }. Waiting never blocks the task. With anyPr a blocker in any
// state but done may be stacked on, when it has an open PR on origin (which may be a person's: the factory only builds on it).
export function planStack({ blockers = [], text = '', enabled = false, maxDepth = DEFAULT_MAX_DEPTH, checkScope = true, anyPr = false }) {
	const open = blockers.filter((b) => !b.done);
	if (!open.length) return { action: 'build', base: null };
	if (!enabled) return { action: 'wait', reason: `${open.map((b) => b.key).join(', ')} not done and tasks.unblockOnPr is off` };
	const bad = open.filter((b) => !stackable(b, anyPr));
	if (bad.length) return { action: 'wait', reason: bad.map((b) => why(b, anyPr)).join('; ') };
	const override = parseBase(text);
	if (override) {
		const named = open.find((b) => b.pr.headRefName === override);
		if (!named) return { action: 'wait', reason: `Base branch ${override} is not the branch of a blocker with an open PR` };
	} else if (checkScope) {
		const off = open.filter((b) => !dependsOn({ text, key: b.key, files: b.files ?? [] }));
		if (off.length) return { action: 'wait', reason: `scope does not depend on ${off.map((b) => b.key).join(', ')}, so it is not stacked on it` };
	}
	const tip = [...open].sort((a, b) => b.pr.chain.length - a.pr.chain.length)[0];
	const loose = open.filter((b) => b !== tip && !tip.pr.chain.includes(b.pr.headRefName));
	if (loose.length)
		return {
			action: 'wait',
			reason: `independent blockers ${[tip, ...loose].map((b) => b.key).join(', ')}: no single branch contains them all`,
		};
	const depth = tip.pr.chain.length + 1;
	if (depth > maxDepth) return { action: 'wait', reason: `stack would be ${depth} PRs deep, over caps.maxStackDepth ${maxDepth}` };
	return { action: 'stack', base: tip.pr.headRefName, pr: tip.pr.number, depth };
}

// What an open stacked dependent needs, from the stack data prStateFor read:
// pr.stack = { number, branch, state, baseRefName, containsHead, containsMerge }. baseRefName is where the blocker's PR was
// merged, containsHead whether the dependent contains the blocker's current head, containsMerge whether it contains the merge.
// 'abandoned' (blocker closed unmerged: block the dependent), 'retarget' (blocker merged: point the PR at where it
// merged and merge that in), 'restack' (blocker has new commits: merge them in before building further), or null.
export function stackAction(pr) {
	if (!pr?.stack || pr.state !== 'OPEN') return null;
	const s = pr.stack;
	if (s.state === 'CLOSED') return 'abandoned';
	if (s.state === 'MERGED') return pr.baseRefName === s.baseRefName && s.containsMerge === true ? null : 'retarget';
	if (s.state === 'OPEN' && s.containsHead === false) return 'restack';
	return null;
}

// A stack step changes only the factory's own dependent PR, never the PR it is stacked on (which may be a person's): retarget only
// the PR whose head is the branch checked out in the dependent's worktree and whose body carries the stack note. Throws otherwise.
export function retargetable({ pr, branch }) {
	if (!pr || pr.headRefName !== branch)
		throw new Error(`PR is not the PR of the checked-out branch ${branch}: the factory retargets only its own stacked PR`);
	if (!parseStackNote(pr.body)) throw new Error(`the PR of ${branch} carries no stack note: it is not a stacked PR the factory made`);
	return true;
}

// Whether a PR still targets its blocker's branch.
export const isStacked = (pr) => !!pr?.stack && pr.baseRefName === pr.stack.branch;

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Brings the checked-out branch up to date with `ref` (origin/<trunk> after the blocker merged, origin/<blocker> after
// it gained commits) with a merge, never a rebase: the factory never force-pushes, and after a squash merge the
// blocker's original commits and its one squashed commit make the same change, so git applies the merge cleanly and
// the PR diff shrinks to the dependent's own work. A conflict is never resolved: the merge is aborted and the files named.
// Returns { status: 'current' | 'merged' | 'conflict', files? }.
export function syncBranch({ repo, ref, fetch = true }) {
	if (fetch) git(repo, 'fetch', '--quiet', 'origin');
	try {
		git(repo, 'merge-base', '--is-ancestor', ref, 'HEAD');
		return { status: 'current' };
	} catch {
		/* not contained */
	}
	try {
		git(repo, 'merge', '--no-edit', ref);
		return { status: 'merged' };
	} catch {
		let files = [];
		try {
			files = git(repo, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
		} catch {
			/* no index to read */
		}
		try {
			git(repo, 'merge', '--abort');
		} catch {
			/* nothing to abort */
		}
		return { status: 'conflict', files };
	}
}

// The guard's protected branches (guard-lib.mjs) and trunk; `also` adds the repository's own (protectedFrom).
const PROTECTED = new Set(['main', 'master', 'develop', 'preprod', 'trunk']);

// The branches a repository's configuration treats as shared: its base branch, the branches a merge into marks a task reviewed
// or done, and pr.sharedBranches (long-lived ones such as a QA branch). None of them is a ticket branch, so the factory never
// pushes one, and auto-merge never calls one a dead base.
export function protectedFrom(cfg) {
	const shared = Array.isArray(cfg?.pr?.sharedBranches) ? cfg.pr.sharedBranches : [];
	return [cfg?.git?.baseBranch, cfg?.pr?.reviewedOnMergeInto, cfg?.pr?.doneOnMergeInto, ...shared].filter((b) => typeof b === 'string' && b);
}

// A trunk, release or configured shared branch (`also`, from protectedFrom): never a ticket branch.
export const isProtectedBranch = (branch, also = []) => PROTECTED.has(branch) || also.includes(branch) || String(branch).startsWith('release/');

// The checked-out branch, when it is one the factory may push: not detached, a usable name, not a trunk, release or
// configured shared branch. Throws otherwise, so a caller asks before it merges anything.
export function pushableBranch({ repo, also = [] }) {
	let branch;
	try {
		branch = git(repo, 'symbolic-ref', '--quiet', '--short', 'HEAD');
	} catch {
		throw new Error('HEAD is detached: there is no branch to push');
	}
	if (!validName(branch)) throw new Error(`'${branch}' is not a usable branch name`);
	if (isProtectedBranch(branch, also)) throw new Error(`branch ${branch} is protected: the factory does not push it`);
	return branch;
}

// Pushes the checked-out branch to the branch of the same name on origin: a plain push, never forced, so an origin
// that moved on makes it throw rather than lose anyone's commits. Pushes nothing when origin already has every commit.
// This runs inside the script because a scheduled pass runs no agent that may `git push`.
// Returns { pushed, branch }.
export function pushBranch({ repo, also = [] }) {
	const branch = pushableBranch({ repo, also });
	let ahead = true;
	try {
		ahead = git(repo, 'rev-list', '--count', `refs/remotes/origin/${branch}..HEAD`) !== '0';
	} catch {
		/* origin has no such branch yet */
	}
	if (!ahead) return { pushed: false, branch };
	git(repo, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
	return { pushed: true, branch };
}

const isAncestor = (repo, a, b) => {
	try {
		git(repo, 'merge-base', '--is-ancestor', a, b);
		return true;
	} catch {
		return false;
	}
};

const originTip = (repo, branch) => {
	try {
		return git(repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`) || null;
	} catch {
		return null;
	}
};

const lines = (s) => s.split('\n').filter(Boolean);

// The patch ids of the non-merge commits in a rev-list range: { patchId -> commit }.
function patchIds(repo, range) {
	const log = execFileSync('git', ['-C', repo, 'log', '-p', '--no-merges', '--format=commit %H', ...range], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 256 * 1024 * 1024,
	});
	if (!log.trim()) return new Map();
	const out = execFileSync('git', ['-C', repo, 'patch-id', '--stable'], { input: log, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
	return new Map(lines(out).map((l) => l.split(' ')));
}

// The dependent's own commits, oldest first: the non-merge commits of HEAD that are neither on the new base nor in the blocker's
// last head, nor below an older copy of a blocker commit. That older copy is how a chain is read: when the blocker was itself
// rebased (a stack of three, its own blocker merged first) and its new head merged in, HEAD still carries the blocker's original
// commits and those of the blocker's blocker; a commit with the same patch as one of the blocker's own marks where they end.
// Merge commits are left out: what they brought in is the blocker's or the base's.
// Every other commit left out must be accounted for: the same patch as one of the blocker's own, or reachable from a blocker head
// (`blockerHeads`: the heads of the blockers below it in the chain). One that is not (the dependent's own work beneath a blocker
// commit someone cherry-picked into it) is returned in `unaccounted`, and nothing is replayed: dropping it would lose work silently.
// Returns { own, unaccounted }.
function ownCommits(repo, { onto, upstream, blockerHeads = [] }) {
	const theirs = new Set(patchIds(repo, [upstream, `^${onto}`]).keys());
	const candidates = patchIds(repo, ['HEAD', `^${upstream}`, `^${onto}`]);
	const marks = [...candidates].filter(([pid]) => theirs.has(pid)).map(([, c]) => `^${c}`);
	const own = lines(git(repo, 'rev-list', '--reverse', '--no-merges', 'HEAD', `^${upstream}`, `^${onto}`, ...marks));
	const kept = new Set(own);
	const unaccounted = [...candidates]
		.filter(([pid, c]) => !kept.has(c) && !theirs.has(pid) && !blockerHeads.some((h) => isAncestor(repo, c, h)))
		.map(([, c]) => c);
	return { own, unaccounted };
}

// Whether origin's tip of the branch was in this worktree's hands: reachable from HEAD, or from an earlier tip of the branch (the
// branch's reflog: a rebase whose push failed rewrote it on purpose). Anything else, a person's merge commit included, would be lost.
function held(repo, branch, tip) {
	if (isAncestor(repo, tip, 'HEAD')) return true;
	let tips = [];
	try {
		tips = lines(git(repo, 'reflog', 'show', '--format=%H', '-n', '200', `refs/heads/${branch}`));
	} catch {
		/* no reflog */
	}
	return tips.some((t) => isAncestor(repo, tip, t));
}

// Moves the dependent's own commits (ownCommits) onto `onto` (origin/<where the blocker merged>), once the blocker's PR has merged
// and its branch is dead. A rebase, not a merge: merging the new base into a branch that still carries the blocker's original
// commits would keep a dead branch's history in the PR. A conflict is never resolved: the rebase is aborted, the branch is left
// as it was and the files are named. Before anything changes, origin's copy of `branch` must have been in this worktree's hands
// (held), because the rebased branch replaces it: commits this worktree never had would be lost. A retry after a failed push
// works the same way, whether or not the base moved since: only the own commits are replayed.
// A commit that would be left out unaccounted for (ownCommits) is a conflict too, before anything changes: { unaccounted }.
// Returns { status: 'current' | 'rebased' | 'conflict', files?, unaccounted?, lease }, lease being origin's tip of the branch the rebase replaces
// (the --force-with-lease value for pushRebased).
export function rebaseBranch({ repo, onto, upstream, branch, fetch = true, blockerHeads = [] }) {
	if (fetch) git(repo, 'fetch', '--quiet', 'origin');
	git(repo, 'rev-parse', '--verify', '--quiet', `${upstream}^{commit}`);
	const lease = originTip(repo, branch);
	if (lease && !held(repo, branch, lease))
		throw new Error(`origin has commits on ${branch} that this worktree lacks: nothing is rebased or pushed`);
	const { own, unaccounted } = ownCommits(repo, { onto, upstream, blockerHeads });
	if (unaccounted.length) return { status: 'conflict', files: [], unaccounted, lease };
	const between = lines(git(repo, 'rev-list', '--reverse', 'HEAD', `^${onto}`));
	if (isAncestor(repo, onto, 'HEAD') && between.join() === own.join()) return { status: 'current', lease };
	// the rebase replays exactly the own commits: its todo list is replaced by ours
	const todo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-rebase-')), 'todo');
	fs.writeFileSync(todo, own.length ? own.map((c) => `pick ${c}\n`).join('') : 'noop\n');
	try {
		execFileSync(
			'git',
			[
				'-C',
				repo,
				'-c',
				'rebase.autoSquash=false',
				'-c',
				'rebase.updateRefs=false',
				'rebase',
				'--quiet',
				'-i',
				'--empty=drop',
				'--onto',
				onto,
				onto,
			],
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_SEQUENCE_EDITOR: `cp "${todo}"`, GIT_EDITOR: 'true' } },
		);
		return { status: 'rebased', lease };
	} catch {
		let files = [];
		try {
			files = git(repo, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
		} catch {
			/* no index to read */
		}
		try {
			git(repo, 'rebase', '--abort');
		} catch {
			/* nothing to abort */
		}
		return { status: 'conflict', files, lease };
	} finally {
		fs.rmSync(path.dirname(todo), { recursive: true, force: true });
	}
}

// Pushes a rebased branch with --force-with-lease pinned to `lease`, the tip rebaseBranch replaced: a branch someone moved on
// origin since then makes the push fail instead of losing their commits. The same branch rules as pushBranch: never a protected
// or detached branch. Pushes nothing when origin is already at HEAD. Returns { pushed, branch }.
export function pushRebased({ repo, also = [], lease }) {
	const branch = pushableBranch({ repo, also });
	if (typeof lease !== 'string' || !/^[0-9a-f]{7,64}$/i.test(lease))
		throw new Error(`no lease for ${branch}: a rebased branch is only pushed over the tip it replaced`);
	if (git(repo, 'rev-parse', 'HEAD') === lease) return { pushed: false, branch };
	git(repo, 'push', '--quiet', `--force-with-lease=refs/heads/${branch}:${lease}`, 'origin', `HEAD:refs/heads/${branch}`);
	return { pushed: true, branch };
}
