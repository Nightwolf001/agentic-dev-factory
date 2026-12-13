// Cheap preflight for a scheduled pass. It asks the configured task source, from a script and without a model,
// whether a paid `claude -p` session has anything to do: a claimable task, an orphaned in-progress task, or an
// in-review task whose PR was approved, merged or has fresh requested changes, a fix comment or open Bugbot threads. When not, tick.sh logs one line and
// exits without spawning.
//
//   frontier.mjs check     exit 0 = run the session; 20 = nothing to do; anything else = could not tell, no session
//                          (it also looks for a person's answer to a question the factory asked, and for a fix request written on a ticket)
//   frontier.mjs commit    remember the frontier the session just looked at (tick.sh, after a clean session only)
//
// A source that needs a token the machine lacks (Jira, Notion) exits 21 (unknown); tick.sh then starts nothing
// unless DF_PREFLIGHT=off. The local and github sources need no token.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { findFixRequest, findReplies, isFixLine } from './comment-lib.mjs';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { scope as autoMergeScope } from './automerge-lib.mjs';
import { isStacked, planStack, parseStackNote, stackAction, stackSettings } from './stack-lib.mjs';
import { fingerprintOf, isBuildable, makeSource, missingCredentials } from './sources/index.mjs';
import { loadTrackerEnv } from './state-env.mjs';

export const SKIP = 20;
export const UNKNOWN = 21;

export { isBuildable, fingerprintOf };

// The settings prNeedsAction reads, from the merged config.
export function actionOptions(cfg) {
	const g = (k) => get(k, { config: cfg });
	return {
		reviewedOn: g('pr.reviewedOnMergeInto') ?? null,
		doneOn: g('pr.doneOnMergeInto') ?? null,
		fixComment: g('tasks.fixComment'),
		questionLabel: g('tasks.questionLabel') ?? null,
		// tasks built on assumed criteria (tasks.missingCriteria assume) are read for replies; with block nothing more is listed
		confirmLabel: (g('tasks.missingCriteria') ?? 'block') !== 'block' ? g('tasks.confirmLabel') ?? null : null,
		ignoreAuthors: g('tasks.ignoreCommentAuthors') ?? [],
		bugbot: g('review.bugbot') === true,
		bugbotAuthor: g('review.bugbotAuthor'),
		keepUpToDate: g('pr.keepUpToDate') !== false,
		fixFailedChecks: g('review.fixFailedChecks') === true,
		autoMerge: g('autoMerge.enabled') === true,
		...stackSettingsFor(cfg),
	};
}

// The stack settings under the names decide() reads. anyPr is kept as stackOnAnyPr so it reaches prStateFor only for a blocker's PR
// (stackable): a task's own PR is always found by its [KEY] title, so the factory never acts on a PR it only stacks on.
function stackSettingsFor(cfg) {
	const { anyPr, ...rest } = stackSettings(cfg);
	return { ...rest, stackOnAnyPr: anyPr };
}

// A comment asks for a fix pass when a line starts with the fix phrase, with or without the leading slash
// ("dev-factory fix", "/dev-factory fix rename the helper"). One matcher, shared with the session's reading of the ticket.
export const isFixComment = isFixLine;

// The checks GitHub reports on a PR's head (statusCheckRollup: check runs and status contexts) -> { failing: [{ name, conclusion, url }],
// pending }. A check run that completed FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED or STARTUP_FAILURE, and a status context in
// FAILURE or ERROR, is failing; NEUTRAL, SKIPPED and SUCCESS are not; a check run not yet completed, or a status context still
// PENDING or EXPECTED, is pending. Anything else (STALE, an unknown value) is neither.
const FAILED_RUN = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
export function checksOf(rollup) {
	const out = { failing: [], pending: 0 };
	for (const c of Array.isArray(rollup) ? rollup : []) {
		if (!c || typeof c !== 'object') continue;
		const isContext = c.__typename === 'StatusContext' || (c.status === undefined && c.state !== undefined);
		if (isContext) {
			const state = String(c.state ?? '').toUpperCase();
			if (state === 'PENDING' || state === 'EXPECTED') out.pending++;
			else if (state === 'FAILURE' || state === 'ERROR')
				out.failing.push({ name: String(c.context ?? ''), conclusion: state, url: c.targetUrl ?? null });
			continue;
		}
		if (String(c.status ?? '').toUpperCase() !== 'COMPLETED') {
			out.pending++;
			continue;
		}
		const conclusion = String(c.conclusion ?? '').toUpperCase();
		if (FAILED_RUN.includes(conclusion)) out.failing.push({ name: String(c.name ?? ''), conclusion, url: c.detailsUrl ?? null });
	}
	return out;
}

// What a task in review needs from the factory. pr: { state, reviewDecision, author, baseRefName, headCommittedAt,
// reviews: [{state, submittedAt, author}], comments: [{createdAt, author, body}], bugbotOpen, reachedDone }.
// Returns 'done' (merged into pr.doneOnMergeInto, or into something that has since reached it), 'advance' (merged
// into pr.reviewedOnMergeInto, or, when that is unset, merged or approved), 'fix' (a change request from someone
// other than the PR author after the latest commit, a comment with the fix phrase after it, or open Bugbot threads)
// or null. A PR stacked on a blocker's PR also answers 'retarget' (the blocker merged), 'restack' (the blocker has new
// commits) or 'abandoned' (the blocker was closed unmerged), all before a fix. With keepUpToDate, an open PR that GitHub
// reports as CONFLICTING, and that is not still on its blocker's branch (that base moves through the stack steps), answers 'conflict'
// after those and before an approval or a fix: the base moved under it, and an approved PR is settled all the same. An approval
// older than the PR's latest commit does not advance it: after a conflict or fix pass the PR is back in review at its new head. UNKNOWN, which GitHub
// answers for a while after a push, and a missing field are not conflicts. A stacked PR merged into its blocker's
// branch is neither reviewed nor done: only a later merge that reached pr.doneOnMergeInto counts. Any other comment is never a fix request: the text goes into a builder prompt, and a bot, CI, a question
// or an LGTM would all start a paid pass. With fixFailedChecks (review.fixFailedChecks), an open PR whose checks (pr.checks, from
// checksOf) have finished with at least one failing answers 'ci', after every other answer: a check still running waits.
export function prNeedsAction(
	pr,
	{ reviewedOn = null, doneOn = null, fixComment = null, bugbot = false, keepUpToDate = false, fixFailedChecks = false } = {},
) {
	if (!pr) return null;
	// a PR found only because it names a blocker (tasks.stackOnAnyPr) is a person's: the factory builds on it and never acts on it
	if (pr.own === false) return null;
	const stackStep = stackAction(pr);
	if (stackStep) return stackStep;
	if (pr.state === 'MERGED' && isStacked(pr)) return doneOn && pr.reachedDone ? 'done' : null;
	if (pr.state === 'MERGED') {
		if (doneOn && (pr.baseRefName === doneOn || pr.reachedDone)) return 'done';
		if (!reviewedOn || pr.baseRefName === reviewedOn) return 'advance';
		return null;
	}
	// a stacked PR still on its blocker's branch moves through the stack steps; one already retargeted onto the live base is ordinary
	if (keepUpToDate && pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && !isStacked(pr)) return 'conflict';
	const after = (at) => Date.parse(at) > Date.parse(pr.headCommittedAt);
	if (!reviewedOn && pr.reviewDecision === 'APPROVED' && !staleApproval(pr, after)) return 'advance';
	// each reviewer's latest decision stands: a change request the same person later approved, or that was dismissed, is over
	const latest = new Map();
	for (const r of pr.reviews ?? []) {
		if (r.author === pr.author || !['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(r.state)) continue;
		const prev = latest.get(r.author);
		if (!prev || Date.parse(r.submittedAt) >= Date.parse(prev.submittedAt)) latest.set(r.author, r);
	}
	const requested = [...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED' && after(r.submittedAt));
	const asked = (pr.comments ?? []).some((c) => !/\[bot\]$/.test(c.author ?? '') && after(c.createdAt) && isFixComment(c.body, fixComment));
	if (requested || asked || (bugbot && pr.bugbotOpen > 0)) return 'fix';
	if (fixFailedChecks && pr.state === 'OPEN' && pr.checks?.failing?.length > 0 && pr.checks.pending === 0) return 'ci';
	return null;
}

// An approval counts for the head it was given at: when no person approved the PR's current head (a conflict or fix pass pushed
// since), the PR is back in review at its new head. The review's commit is compared with headRefOid, not the clock: a rebase keeps
// old committer dates. A review without a commit (an older reader) falls back to its time. With no approvals to read, GitHub's
// reviewDecision stands.
function staleApproval(pr, after) {
	const approvals = (pr.reviews ?? []).filter((r) => r.state === 'APPROVED' && r.author !== pr.author);
	const current = (r) => (r.commit && pr.headRefOid ? r.commit === pr.headRefOid : after(r.submittedAt) || r.submittedAt === pr.headCommittedAt);
	return approvals.length > 0 && !approvals.some(current);
}

const ACTION_TEXT = {
	fix: 'has review feedback',
	conflict: 'conflicts with its base branch',
	retarget: 'is stacked on a PR that merged: retarget it',
	restack: 'is stacked on a PR that has new commits',
	abandoned: 'is stacked on a PR that was closed unmerged',
	ci: 'has failing checks',
};

// Whether a ready task whose blockers are not all done can be built on a blocker's open PR (tasks.unblockOnPr). The
// preflight skips the scope check, which needs the ticket text: the session applies it and may still leave the task.
// Returns { ok, token }: the token names each blocker's task state and PR head (`<key>:<state>:<headRefOid or ->`, joined
// by commas), so a blocker that moved or changed state is a new decision for the fingerprint. A PR that cannot be read
// counts as no PR: the task is not stacked on a guess, and the token stays the same from one pass to the next.
async function stackable(t, deps, opts, reviewing) {
	const blockers = [];
	const anyPr = opts.stackOnAnyPr === true;
	for (const b of t.blockedBy ?? []) {
		const taskState = b.done ? 'done' : reviewing.get(b.key) ?? 'other';
		let pr = null;
		if (!b.done && (anyPr || ['inReview', 'reviewed'].includes(taskState))) {
			try {
				pr = await deps.prState(b.key, { ...opts, anyPr });
			} catch {
				pr = null;
			}
		}
		blockers.push({ key: b.key, done: b.done, taskState, pr });
	}
	const token = blockers.map((b) => `${b.key}:${b.taskState}:${b.pr?.headRefOid ?? '-'}`).join(',');
	return { ok: planStack({ blockers, enabled: opts.enabled, maxDepth: opts.maxDepth, checkScope: false, anyPr }).action === 'stack', token };
}

// Answers to the factory's questions, fix requests written on the ticket, and the ready queue are one decision: the pass looks at
// them together and remembers the fingerprint of all three, so a pass that ended without acting on them (a fix pass that posted no
// marker, an answer that needed a person's second look) is not started again for the same thing within caps.frontierRepeatHours.
// A stacked task also carries its blockers' states and heads, so a blocker that moved is a new decision; a stack step and a
// conflicting PR carry the heads they were found at. With none of
// these the fingerprint is the ready queue's alone, which is what older versions stored, so a fingerprint written before
// this existed is still read.
export function decisionFingerprint({ queue, answers = [], fixes = [], stacks = [], steps = [], conflicts = [], cis = [], merges = [] }) {
	if (!answers.length && !fixes.length && !stacks.length && !steps.length && !conflicts.length && !cis.length && !merges.length) return queue;
	const rows = [
		`q|${queue}`,
		...answers.map((a) => `a|${a.key}|${a.ids.join(',')}`),
		...fixes.map((f) => `f|${f.key}|${f.id}`),
		...stacks.map((x) => `s|${x.key}|${x.token}`),
		...steps.map((x) => `st|${x.key}|${x.action}|${x.token}`),
		...conflicts.map((c) => `cf|${c.key}|${c.head}`),
		...cis.map((c) => `ci|${c.key}|${c.head}`),
		...merges.map((m) => `am|${m.key}|${m.head}|${m.draft ? 'draft' : 'ready'}`),
	].sort();
	return `v2:${createHash('sha1').update(rows.join('\n')).digest('hex')}`;
}

// autoMerge.enabled: whether an open PR of the factory's own is one the scheduler's auto-merge could take, as far as the preflight can
// tell from the PR it already read and the task's labels. Auto-merge needs two passes (one marks the draft ready, a later one
// merges), so such a PR is a row of the decision with its head and draft state: the draft made ready starts the second pass, and a
// PR auto-merge refused (QA, review, decisions: facts only the session reads) is not started again until it changes or
// caps.frontierRepeatHours passes. A draft is taken unless it conflicts; a ready PR only once GitHub calls its merge state CLEAN.
function autoMergeCandidate(cfg, t, pr) {
	if (!pr || pr.own === false || pr.state !== 'OPEN') return false;
	const norm = (x) =>
		String(x ?? '')
			.trim()
			.toLowerCase();
	const prLabels = (Array.isArray(pr.labels) ? pr.labels : []).map((l) => (typeof l === 'string' ? l : l?.name));
	const labels = [...(t.labels ?? []), ...prLabels];
	if (autoMergeScope({ cfg, labels, pr }) === null) return false;
	const have = new Set(labels.map(norm));
	const parked = ['tasks.blockedLabel', 'tasks.questionLabel', 'tasks.confirmLabel', 'blocked.partialLabel', 'plan.signOffLabel']
		.map((k) => norm(get(k, { config: cfg })))
		.filter(Boolean);
	if (parked.some((l) => have.has(l))) return false;
	if (String(pr.headRefName ?? '').startsWith('ai-tooling/') || pr.reviewDecision === 'CHANGES_REQUESTED') return false;
	// stacked on a blocker that is not merged yet: it waits for the blocker, and the stack steps move it afterwards
	if (pr.stack && pr.stack.state !== 'MERGED') return false;
	if (pr.isDraft) return pr.mergeable !== 'CONFLICTING' && pr.mergeStateStatus !== 'DIRTY';
	return pr.mergeStateStatus === 'CLEAN';
}

// What decide() reads, from a task source: its list, the PR state from GitHub, and its comments when the source can read them
// (local, github, jira and notion can; without them a reply is seen only when a pass runs for another reason).
// openPrs lists the repository's open PRs once, so a reviewed task without one is not read at all.
export function sourceDeps(
	source,
	{ prState = (k, o) => prStateFor(k, undefined, o), gh = (args) => execFileSync('gh', args, { encoding: 'utf8' }) } = {},
) {
	return {
		list: (f) => source.list(f),
		prState,
		openPrs: async () => JSON.parse(gh(['pr', 'list', '--state', 'open', '--json', 'number,title', '--limit', '1000'])),
		comments: typeof source.comments === 'function' ? (k) => source.comments(k) : undefined,
	};
}

// deps: { list({states, staleMinutes, label}) -> tasks[], prState(key) -> pr data for prNeedsAction, comments?(key) -> [{id, body}] }
// state: { fingerprint, at, ciHeads? } | null. ciHeads ('<key>|<head>') are the failing heads a clean session already looked at.
export async function decide({ cfg, deps, state, now = Date.now() }) {
	const repeatMs = get('caps.frontierRepeatHours', { config: cfg }) * 3600_000;
	const stall = get('caps.stallMinutes', { config: cfg });
	// openPrCache: tasks.stackOnAnyPr reads the open PRs once a preflight, however many blockers it looks up
	const opts = { ...actionOptions(cfg), openPrCache: {} };
	// Each task's comments are read at most once a pass (a task in review can also wait on a question), since every read is a
	// tracker call. Comments that cannot be read are no evidence of anything: the pass does not start on a guess, and the reason
	// names them, outside the fingerprint, as it names an unreadable PR.
	const commentsOf = new Map();
	const noComments = [];
	const readComments = (key) => {
		if (!commentsOf.has(key))
			commentsOf.set(
				key,
				(async () => {
					try {
						return deps.comments ? await deps.comments(key) : [];
					} catch {
						noComments.push(key);
						return [];
					}
				})(),
			);
		return commentsOf.get(key);
	};
	// one PR that cannot be read (a gh hiccup, a PR deleted under the task) is skipped and named in the reason; it does not
	// throw out of the preflight, which would start nothing for every other task. A failure of the check itself still does.
	const unreadable = [];
	const readPr = async (key) => {
		try {
			return await deps.prState(key, opts);
		} catch {
			unreadable.push(key);
			return null;
		}
	};
	const noted = (d) => {
		let reason = d.reason;
		if (d.fingerprint && failingHeads.length) d = { ...d, ciHeads: [...failingHeads].sort() };
		if (unreadable.length) reason += `; ${unreadable.length} PR unreadable (${unreadable.join(', ')})`;
		if (noComments.length) reason += `; comments unreadable for ${noComments.length} task(s) (${noComments.join(', ')})`;
		return { ...d, reason };
	};
	const strays = await deps.list({ states: ['inProgress'], staleMinutes: stall });
	if (strays.length) return { run: true, reason: `${strays.length} orphaned in-progress task(s)` };
	const fixes = [];
	// A stack step (retarget, restack, abandoned) is part of the decision, with the blocker's head (or merge commit) and
	// the dependent's head it was started for: a pass that ended without finishing it is not paid for again until one of
	// them moves or the repeat window passes. Every step is one row of the one fingerprint the state keeps, so two stuck
	// steps do not take turns starting a pass each.
	const steps = [];
	// A conflict is a row too, with the PR's own head: a pass that could not settle it (a clash of intents it turned into a
	// question) is not paid for again until someone pushes or the window passes, and it does not hide another PR's request.
	const conflicts = [];
	// A failing check (review.fixFailedChecks) is a row too, with the PR's head, and more: a head a clean session already looked at
	// is never started again by the preflight, whatever the window says, so a check that keeps failing at one head costs one pass
	// and a new push is a new item. The session caps the rounds (caps.maxCiFixRounds). failingHeads is every failing head seen
	// now, remembered with the fingerprint; a head that stopped failing drops out of it.
	const cis = [];
	// autoMerge.enabled: an open PR auto-merge could take, with its head and draft state (autoMergeCandidate)
	const merges = [];
	const mergeRow = (t, pr) => {
		if (opts.autoMerge && autoMergeCandidate(cfg, t, pr)) merges.push({ key: t.key, head: pr.headRefOid ?? '-', draft: pr.isDraft === true });
	};
	const failingHeads = [];
	const triedHeads = new Set(Array.isArray(state?.ciHeads) ? state.ciHeads : []);
	const STACK_STEPS = ['retarget', 'restack', 'abandoned'];
	const stepToken = (pr) => `${pr.stack?.headRefOid ?? pr.stack?.mergeOid ?? '-'}:${pr.headRefOid ?? '-'}`;
	for (const t of await deps.list({ states: ['inReview'] })) {
		const pr = await readPr(t.key);
		const action = prNeedsAction(pr, opts);
		if (STACK_STEPS.includes(action)) {
			steps.push({ key: t.key, action, token: stepToken(pr) });
			continue;
		}
		if (action === 'conflict') {
			conflicts.push({ key: t.key, head: pr.headRefOid ?? '-' });
			continue;
		}
		if (action === 'ci') {
			// no continue: a fix request written on the ticket is read below all the same, so a head already tried does not hide it
			const row = `${t.key}|${pr.headRefOid ?? '-'}`;
			failingHeads.push(row);
			if (!triedHeads.has(row)) cis.push({ key: t.key, head: pr.headRefOid ?? '-' });
		} else if (action) return noted({ run: true, reason: `${t.key} PR ${ACTION_TEXT[action] ?? 'is merged or approved'}` });
		// a fix request written on the ticket itself, while its PR is open and until the factory has answered it
		const ask = pr?.state === 'OPEN' ? findFixRequest(await readComments(t.key), { fixComment: opts.fixComment, prOpen: true }) : null;
		if (ask) fixes.push({ key: t.key, id: String(ask.id ?? ask.created ?? ask.body) });
		else if (!action) mergeRow(t, pr);
	}
	// reviewed is the people's stage unless a merge into a later branch is what finishes a task, its PR is stacked and its
	// blocker moved (an approved dependent is retargeted all the same), or its open PR starts to conflict (pr.keepUpToDate: an
	// approved PR gets the same conflict fix pass, once per head, and goes back to review at the new head)
	if (opts.doneOn || opts.enabled || opts.keepUpToDate || opts.autoMerge) {
		// without pr.doneOnMergeInto only an open PR can need anything: one list of open PRs, and a reviewed task without one in it
		// (merged long ago) is not read. A list that cannot be read reads every reviewed task, as before.
		let open = null;
		if (!opts.doneOn && typeof deps.openPrs === 'function') {
			try {
				open = (await deps.openPrs()).map((p) => String(p?.title ?? '').trimEnd());
			} catch {
				open = null;
			}
		}
		const hasOpen = (key) => !open || open.some((title) => title.endsWith(`[${key}]`));
		for (const t of await deps.list({ states: ['reviewed'] })) {
			if (!hasOpen(t.key)) continue;
			const pr = await readPr(t.key);
			if (!pr) continue; // an approved PR that cannot be read this time is looked at again next pass
			const action = prNeedsAction(pr, opts);
			if (STACK_STEPS.includes(action)) steps.push({ key: t.key, action, token: stepToken(pr) });
			else if (action === 'conflict') conflicts.push({ key: t.key, head: pr.headRefOid ?? '-' });
			else if (opts.doneOn && action === 'done') return noted({ run: true, reason: `${t.key} reached ${opts.doneOn}` });
			else if (pr.state === 'OPEN') mergeRow(t, pr);
		}
	}
	// a person answered a question the factory asked
	// or on the criteria it assumed for a task (the confirm label)
	const answers = [];
	if (deps.comments) {
		const seen = new Set();
		for (const label of [opts.questionLabel, opts.confirmLabel].filter(Boolean))
			for (const t of await deps.list({ label, notStates: ['done'] })) {
				if (seen.has(t.key)) continue;
				seen.add(t.key);
				const { replies } = findReplies(await readComments(t.key), { ignoreAuthors: opts.ignoreAuthors });
				if (replies.length) answers.push({ key: t.key, ids: replies.map((r) => String(r.id ?? r.created ?? r.body)) });
			}
	}
	const ready = await deps.list({ states: ['ready'] });
	const reviewing = new Map();
	if (opts.enabled && ready.some((t) => !isBuildable(t))) {
		for (const state of ['inReview', 'reviewed']) for (const t of await deps.list({ states: [state] })) reviewing.set(t.key, state);
		// a blocker that is itself ready is the factory's to claim: with stackOnAnyPr it is not stacked on (planStack)
		if (opts.stackOnAnyPr) for (const t of ready) if (!reviewing.has(t.key)) reviewing.set(t.key, 'ready');
	}
	const frontier = [];
	const stacks = [];
	for (const t of ready) {
		if (isBuildable(t)) {
			frontier.push(t);
			continue;
		}
		const s = opts.enabled ? await stackable(t, deps, opts, reviewing) : null;
		if (s?.ok) {
			frontier.push(t);
			stacks.push({ key: t.key, token: s.token });
		}
	}
	if (!frontier.length && !answers.length && !fixes.length && !steps.length && !conflicts.length && !cis.length && !merges.length)
		return noted({ run: false, reason: 'frontier empty' });
	const fp = decisionFingerprint({ queue: fingerprintOf(frontier), answers, fixes, stacks, steps, conflicts, cis, merges });
	const parts = [
		steps.length && `${steps.length} stack step(s) (${steps.map((x) => `${x.key} PR ${ACTION_TEXT[x.action]}`).join(', ')})`,
		conflicts.length &&
			`${conflicts.length} conflict(s) with the base (${conflicts.map((c) => `${c.key} PR ${ACTION_TEXT.conflict}`).join(', ')})`,
		cis.length && `${cis.length} failing check(s) (${cis.map((c) => `${c.key} PR ${ACTION_TEXT.ci}`).join(', ')})`,
		merges.length &&
			`${merges.length} PR(s) for auto-merge (${merges.map((m) => `${m.key} ${m.draft ? 'draft to mark ready' : 'ready to merge'}`).join(', ')})`,
		answers.length && `${answers.length} answered question(s) (${answers.map((a) => a.key).join(', ')})`,
		fixes.length && `${fixes.length} fix request(s) on the ticket (${fixes.map((f) => f.key).join(', ')})`,
		frontier.length && `${frontier.length} claimable task(s)`,
	].filter(Boolean);
	if (state?.fingerprint === fp && now - Date.parse(state.at) < repeatMs) {
		return noted({
			run: false,
			reason: `nothing new since the last session looked (${parts.join('; ')}; ${[...steps.map((x) => x.key), ...conflicts.map((c) => c.key), ...cis.map((c) => c.key), ...merges.map((m) => m.key), ...frontier.map((t) => t.key), ...answers.map((a) => a.key), ...fixes.map((f) => f.key)].join(', ')})`,
		});
	}
	return noted({ run: true, reason: parts.join('; '), fingerprint: fp });
}

export const stateDir = (env = process.env) => env.DF_STATE_DIR || path.join(os.homedir(), '.dev-factory');
const pendingFile = (dir) => path.join(dir, 'frontier.pending.json');
const committedFile = (dir) => path.join(dir, 'frontier.json');

// The fingerprint of a frontier a session is about to look at is only remembered once that session ended cleanly,
// so a crash or a budget stop never hides claimable tasks from the next pass.
// ciHeads (the failing heads that session looks at) go with it, and only when there are any, so the file keeps its older shape.
export function savePending(dir, fingerprint, now = new Date(), { ciHeads = [] } = {}) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(pendingFile(dir), JSON.stringify({ fingerprint, at: now.toISOString(), ...(ciHeads.length ? { ciHeads } : {}) }));
}

export function commitPending(dir) {
	if (!fs.existsSync(pendingFile(dir))) return false;
	fs.renameSync(pendingFile(dir), committedFile(dir));
	return true;
}

export function discardPending(dir) {
	fs.rmSync(pendingFile(dir), { force: true });
}

const cmp = (run, base, head) => run(['api', `repos/{owner}/{repo}/compare/${base}...${head}`, '--jq', '.status']).trim();

// The PR this one is stacked on (from its note) and the branches below it. containsHead and containsMerge come from
// GitHub's compare: the dependent contains a commit when it is ahead of it or level with it.
function readStack(pr, run) {
	const chain = pr.headRefName ? [pr.headRefName] : [];
	const note = parseStackNote(pr.body);
	if (!note) return { stack: undefined, chain };
	const view = (n) => JSON.parse(run(['pr', 'view', String(n), '--json', 'number,state,headRefName,headRefOid,baseRefName,mergeCommit,body']));
	const parent = view(note.number);
	const contains = (oid) => !!oid && ['ahead', 'identical'].includes(cmp(run, oid, pr.headRefOid));
	const stack = {
		number: note.number,
		branch: note.branch,
		state: parent.state,
		baseRefName: parent.baseRefName,
		headRefOid: parent.headRefOid,
		mergeOid: parent.mergeCommit?.oid,
		containsHead: parent.state === 'OPEN' ? contains(parent.headRefOid) : true,
		containsMerge: parent.state === 'MERGED' ? contains(parent.mergeCommit?.oid) : false,
	};
	for (let p = parent, i = 0; p && p.state === 'OPEN' && i < 10; i++) {
		chain.push(p.headRefName);
		const up = parseStackNote(p.body);
		p = up ? view(up.number) : null;
	}
	return { stack, chain };
}

// Whether a PR is a task's, for tasks.stackOnAnyPr: its title holds [KEY] (case-insensitive; every factory PR title ends in it), or
// its body closes the key (closes, fixes or resolves KEY, or #N for a GitHub key GH-N; APP-1 is not APP-12). A branch name or a bare
// mention is not enough, and a title that ends in another task's [OTHER-KEY] is that task's PR, whatever its body says.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function matchesTask(pr, key) {
	const k = String(key ?? '').trim();
	if (!k) return false;
	const title = String(pr?.title ?? '').trimEnd();
	const last = /\[([A-Za-z][A-Za-z0-9]*-\d+)\]$/.exec(title);
	if (last && last[1].toUpperCase() !== k.toUpperCase()) return false;
	if (title.toUpperCase().includes(`[${k.toUpperCase()}]`)) return true;
	const closing = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+`;
	const gh = /^GH-(\d+)$/i.exec(k);
	const target = gh ? `(?:${escapeRe(k)}|#${gh[1]})` : escapeRe(k);
	return new RegExp(`${closing}${target}(?![A-Za-z0-9])`, 'i').test(String(pr?.body ?? ''));
}

const THREADS_QUERY =
	'query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}';

// The PR a task produced, found by its key in the title (every factory PR title ends in [KEY]). opts adds the reads the
// review settings need: Bugbot's unresolved threads (bugbotAuthor) and whether a merge reached the done branch (doneOn).
export function prStateFor(
	key,
	run = (args) => execFileSync('gh', args, { encoding: 'utf8' }),
	{ doneOn = null, bugbot = false, bugbotAuthor = null, anyPr = false, openPrCache = null } = {},
) {
	// every factory PR title ends in [KEY]: the search is loose (KEY-1 also finds KEY-12), so the title is checked, and an open PR is
	// preferred when a task has had more than one
	const found = JSON.parse(run(['pr', 'list', '--state', 'all', '--search', `${key} in:title`, '--json', 'number,title,state', '--limit', '20']));
	const own = found.filter((p) =>
		String(p.title ?? '')
			.trimEnd()
			.endsWith(`[${key}]`),
	);
	let list = [...own.filter((p) => p.state === 'OPEN'), ...own.filter((p) => p.state !== 'OPEN')];
	// tasks.stackOnAnyPr, for a blocker only: with no open PR of the factory's own, an open PR from this repository that names the key
	let isOwn = true;
	// (more than one is ambiguous: the task waits rather than guess which one to build on)
	if (anyPr && !list.some((p) => p.state === 'OPEN')) {
		const cache = openPrCache ?? {};
		cache.open ??= JSON.parse(
			run(['pr', 'list', '--state', 'open', '--json', 'number,title,headRefName,body,isCrossRepository', '--limit', '100']),
		);
		const named = cache.open.filter((p) => p.isCrossRepository !== true && matchesTask(p, key));
		if (named.length > 1) return { ambiguous: named.map((p) => p.number), state: 'AMBIGUOUS', own: false, onOrigin: false };
		if (named.length) {
			list = named.map((p) => ({ ...p, state: 'OPEN' }));
			isOwn = false;
		}
	}
	if (!list.length) return null;
	const number = String(list[0].number);
	const pr = JSON.parse(
		run([
			'pr',
			'view',
			number,
			'--json',
			'number,state,reviewDecision,author,commits,reviews,comments,baseRefName,headRefName,headRefOid,isCrossRepository,mergeCommit,mergeable,mergeStateStatus,body,statusCheckRollup,isDraft,additions,deletions,labels',
		]),
	);
	const last = pr.commits?.[pr.commits.length - 1];
	let bugbotOpen = 0;
	if (bugbot && bugbotAuthor && pr.state === 'OPEN') {
		const repo = JSON.parse(run(['repo', 'view', '--json', 'owner,name']));
		const threads = JSON.parse(
			run([
				'api',
				'graphql',
				'-f',
				`query=${THREADS_QUERY}`,
				'-F',
				`owner=${repo.owner.login}`,
				'-F',
				`name=${repo.name}`,
				'-F',
				`n=${number}`,
			]),
		).data.repository.pullRequest.reviewThreads.nodes;
		bugbotOpen = threads.filter((t) => !t.isResolved && t.comments.nodes[0]?.author?.login === bugbotAuthor).length;
	}
	let reachedDone = false;
	if (doneOn && pr.state === 'MERGED' && pr.mergeCommit?.oid && pr.baseRefName !== doneOn) {
		// the merge is on the done branch when that branch is ahead of it or level with it
		const status = run(['api', `repos/{owner}/{repo}/compare/${doneOn}...${pr.mergeCommit.oid}`, '--jq', '.status']).trim();
		reachedDone = status === 'behind' || status === 'identical';
	}
	const { stack, chain } = readStack(pr, run);
	return {
		number: pr.number ?? Number(number),
		headRefName: pr.headRefName,
		headRefOid: pr.headRefOid,
		mergeable: pr.mergeable,
		mergeStateStatus: pr.mergeStateStatus,
		isDraft: pr.isDraft === true,
		additions: pr.additions,
		deletions: pr.deletions,
		labels: (pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean),
		checks: checksOf(pr.statusCheckRollup),
		onOrigin: pr.state === 'OPEN' && pr.isCrossRepository !== true,
		own: isOwn,
		stack,
		chain,
		state: pr.state,
		reviewDecision: pr.reviewDecision,
		author: pr.author?.login,
		baseRefName: pr.baseRefName,
		headCommittedAt: last?.committedDate ?? last?.authoredDate,
		reviews: (pr.reviews ?? []).map((r) => ({ state: r.state, submittedAt: r.submittedAt, author: r.author?.login, commit: r.commit?.oid })),
		comments: (pr.comments ?? []).map((c) => ({ createdAt: c.createdAt, author: c.author?.login, body: c.body })),
		bugbotOpen,
		reachedDone,
	};
}

async function main() {
	const dir = stateDir();
	if (process.argv[2] === 'commit') return console.log(`frontier: ${commitPending(dir) ? 'committed' : 'nothing pending'}`);
	if (process.argv[2] === 'discard') return discardPending(dir);
	if (process.argv[2] !== 'check') {
		console.error('usage: frontier.mjs check|commit|discard');
		process.exit(3);
	}
	discardPending(dir);
	// a scheduled pass has loaded .env.local already; a check run by hand has not
	loadTrackerEnv();
	const cfg = load();
	const missing = missingCredentials(cfg);
	if (missing) {
		console.log(`frontier: ${missing}, cannot preflight`);
		process.exit(UNKNOWN);
	}
	let state = null;
	try {
		state = JSON.parse(fs.readFileSync(committedFile(dir), 'utf8'));
	} catch {
		/* first pass */
	}
	const d = await decide({ cfg, deps: sourceDeps(makeSource(cfg)), state });
	if (d.run && d.fingerprint) savePending(dir, d.fingerprint, new Date(), { ciHeads: d.ciHeads ?? [] });
	console.log(`frontier: ${d.run ? 'run' : 'skip'}: ${d.reason}`);
	process.exit(d.run ? 0 : SKIP);
}

if (isMain(import.meta.url)) main().catch((e) => (console.error(`frontier: ${e.message}`), process.exit(1)));
