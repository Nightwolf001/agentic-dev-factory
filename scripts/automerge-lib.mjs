// The decision behind scheduler auto-merge, as pure functions: every fact comes in through `decide`'s input and nothing is read
// or run here. The rule is `autoMerge.enabled` AND (small OR labelled): a small PR merges with no label, and the label
// authorises a larger one. A PR that is neither is a PR for a person, so it is `off`, not refused.
//
//   off      the feature is off, or the PR is not for the scheduler to merge
//   refused  a permanent reason (one string each, all collected so one comment explains everything)
//   wait     a transient reason: the bots are still looking, or the merge state is not CLEAN yet
//   ready    eligible, but still a draft: mark it ready for review first
//   merge    eligible and ready: merge it at exactly this commit
//
// A stacked PR is never refused for being stacked; it produces a note, and waits until its blocker PR is merged (the caller passes
// the blocker as `blocker: { pr, state, base? }`, base being the branch the blocker's PR targets). Once the blocker merged, a PR
// still targeting the blocker's branch is refused ("base is a merged branch; rebase first") until the tick has rebased and
// retargeted it, and so is any PR whose base branch is gone or is the head of a merged PR (`base: { name, exists, mergedPr }`). A PR that carries decisions an agent made without a person (a "Decisions made without a
// person" section in the body, or `decisions`, the count in the run's run.json, above 0) is refused unless
// `autoMerge.allowDecisions` is true, and then it produces a note: nobody read the decision before the merge. A task carrying
// `tasks.confirmLabel` (criteria an agent assumed) is refused whatever that setting says, and so is a work-in-progress draft (a
// `[WIP]` title, or `blocked.partialLabel` on the task or the PR), and so is a PR waiting for a person's sign-off
// (`plan.signOffLabel` on the task or the PR: a device plan's architecture, which only a person approves).
//
// Firmware release gates: a PR that changes CONFIG_BOOTLOADER_APP_SECURE_VERSION in any sdkconfig* (`secureVersion`, read from the
// PR's diff: { changed, files } or { unknown }) is refused unless `release.secureVersionLabel` is on the task or the PR, because the
// bump burns an eFuse bit on every device that installs it; an unknown answer waits. A release PR (`release.label` on the task or the
// PR) is refused unless `release`, the release check recorded at its head (qa.mjs release status: { passed, reasons }), passed.

export const EXIT = { DONE: 0, WAIT: 10, REFUSED: 11, OFF: 12, UNKNOWN: 21 };

const norm = (s) =>
	String(s ?? '')
		.trim()
		.toLowerCase();

export const changedLines = (pr) => (Number(pr?.additions) || 0) + (Number(pr?.deletions) || 0);

// A bound below 1 (validation does not forbid one) means nothing counts as small.
export function sizeBound(cfg) {
	const n = Number(cfg?.pr?.sizeLabels?.[cfg?.autoMerge?.maxSize]);
	return Number.isFinite(n) && n >= 1 ? n : 0;
}

const labelSet = (labels) => new Set((Array.isArray(labels) ? labels : []).map(norm));

// Whether the PR is the scheduler's to merge at all, from the config, the labels and the PR's size alone: 'label', 'small' or null
// (off). It needs no evidence, so the caller can answer `off` before asking qa or GitHub anything more.
export function scope({ cfg, labels, pr } = {}) {
	if (cfg?.autoMerge?.enabled !== true) return null;
	const want = norm(cfg.autoMerge.label);
	// a blank label authorises nothing, and neither does the factory's own task label, which every factory task carries
	const labelled = want !== '' && want !== norm(cfg.tasks?.label) && labelSet(labels).has(want);
	const bound = sizeBound(cfg);
	// at or below the bound, 0 included: an empty PR must reach the refusal in `decide` instead of being ignored
	const small = bound > 0 && changedLines(pr) <= bound;
	return labelled ? 'label' : small ? 'small' : null;
}

export function decide(input = {}) {
	const { cfg, labels, verified, readiedHead = null } = input;
	// a fact that is missing or null is treated as missing, never as a throw: unknown input must fail closed
	const pr = input.pr ?? {};
	const review = input.review ?? {};
	const bugbot = input.bugbot ?? null;
	const result = (action, via = null, reasons = [], notes = []) => ({ action, via, reasons, notes });
	const via = scope({ cfg, labels, pr });
	if (via === null) return result('off');

	const have = labelSet(labels);
	const lines = changedLines(pr);
	const bound = sizeBound(cfg);
	const labelled = via === 'label';
	const body = String(pr.body ?? '');
	const stack = /stacked on PR #(\d+)/i.exec(body);
	// the heading as markdown (## ...) or as a bold line (**...** or __...__)
	const decided = /^\s*(?:#{1,6}\s*|\*\*\s*|__\s*)decisions made without a person\b/im.test(body) || Number(input.decisions) > 0;
	const allowDecisions = cfg.autoMerge.allowDecisions === true;

	const refused = [];
	if (lines === 0) refused.push('no changed lines');
	if (pr.state !== 'OPEN') refused.push('the PR is not open');
	if (String(pr.headRefName ?? '').startsWith('ai-tooling/')) refused.push("the branch is for the factory's own changes");
	if (!verified) refused.push('QA has not passed at this commit');
	// A triggered specialist step (security, data, infra, firmware) passes when the review status at this head shows that axis clean,
	// recorded here or carried to it. One recorded only for an older commit waits for a review again (input.staleReviews names the
	// commit the newest record covers, by axis). Hardware never passes: schematic and layout review stay a person's.
	const triggered = review.triggered ?? [];
	const axes = review.axes ?? {};
	const staleReviews = input.staleReviews ?? {};
	const headSha = String(pr.headRefOid ?? '');
	const short = (sha) => String(sha).slice(0, 7);
	const needed = [];
	const stale = [];
	for (const axis of triggered) {
		if (axis === 'hardware') continue;
		const st = axes[axis];
		if (st && st.blocking === 0) continue;
		if (st == null && typeof staleReviews[axis] === 'string' && staleReviews[axis] !== '' && staleReviews[axis] !== headSha) stale.push(axis);
		else needed.push(axis);
	}
	// not clean only because of specialist records made for an older commit: that waits, it is not refused
	const failing = Object.entries(axes).filter(([, st]) => st == null || !(st.blocking === 0));
	const onlyStale = failing.length > 0 && failing.every(([axis]) => stale.includes(axis));
	if (!review.clean && !onlyStale) refused.push('review not clean');
	if (triggered.includes('hardware')) refused.push('a hardware review is required, which only a person gives (schematic and layout)');
	if (needed.length > 0) refused.push(`a specialist review step is required (${needed.join(', ')})`);
	if (pr.reviewDecision === 'CHANGES_REQUESTED') refused.push('changes were requested');
	if (have.has(norm(cfg.tasks?.blockedLabel)) || have.has(norm(cfg.tasks?.questionLabel))) refused.push('the task is parked');
	if (pr.mergeStateStatus === 'DIRTY') refused.push('the branch has conflicts');
	if (pr.isDraft && readiedHead && readiedHead === pr.headRefOid) refused.push('it was made a draft again by a person');
	if (decided && !allowDecisions) refused.push('carries decisions made without a person (autoMerge.allowDecisions is off)');
	// criteria an agent assumed for the task (tasks.missingCriteria assume) are refused whatever allowDecisions says, until a person
	// confirms them by removing the label
	const confirm = norm(cfg.tasks?.confirmLabel);
	if (confirm !== '' && have.has(confirm)) refused.push(`it carries assumed criteria nobody confirmed (label ${cfg.tasks.confirmLabel})`);
	// a draft opened for a blocked task (blocked.publishPartial): its [WIP] title, or the partial label on the task or the PR
	const partial = norm(cfg.blocked?.partialLabel);
	const prLabels = labelSet((Array.isArray(pr.labels) ? pr.labels : []).map((l) => (typeof l === 'string' ? l : l?.name)));
	if (/^\s*\[wip\]/i.test(String(pr.title ?? '')) || (partial !== '' && (have.has(partial) || prLabels.has(partial))))
		refused.push('it is a work-in-progress draft');
	// a plan that waits for a person's sign-off (a device plan's requirements, ADRs and threat model): only a person approves it, so
	// neither the label nor a small size makes it the scheduler's to mark ready or merge
	const signOff = norm(cfg.plan?.signOffLabel);
	if (signOff !== '' && (have.has(signOff) || prLabels.has(signOff)))
		refused.push(`it waits for a person's sign-off (label ${cfg.plan.signOffLabel})`);
	// a secure-version bump burns an eFuse bit on every device that installs it: only a person's label lets it through, and the
	// factory never adds that label
	const approval = norm(cfg.release?.secureVersionLabel);
	const approved = approval !== '' && (have.has(approval) || prLabels.has(approval));
	const sv = input.secureVersion;
	if (sv?.changed === true && !approved)
		refused.push(
			`it changes the app's secure version (${(sv.files ?? []).map((f) => f.file).join(', ') || 'CONFIG_BOOTLOADER_APP_SECURE_VERSION'}), which burns an eFuse bit on every device, without the label ${cfg.release?.secureVersionLabel || 'release.secureVersionLabel'} a person adds`,
		);
	// a release PR: its sdkconfig security lint and SBOM check must have passed at this head
	const releaseLabel = norm(cfg.release?.label);
	if (releaseLabel !== '' && (have.has(releaseLabel) || prLabels.has(releaseLabel)) && input.release?.passed !== true) {
		const why = (input.release?.reasons ?? []).slice(0, 3).join('; ');
		refused.push(`it is a release (label ${cfg.release.label}) and its release check has not passed at this commit${why ? `: ${why}` : ''}`);
	}
	// a base that is a dead branch: merged now, the PR would land where nobody reads. The tick rebases it onto the live base first.
	// base is { name, exists, mergedPr } for a base that is not a trunk (the caller reads it), or { name, unknown } when that failed.
	const baseFact = input.base;
	if (baseFact?.exists === false) refused.push(`base branch ${baseFact.name} no longer exists; rebase first`);
	else if (baseFact?.mergedPr) refused.push(`base is a merged branch (PR #${baseFact.mergedPr}); rebase first`);
	else if (stack && input.blocker?.pr === Number(stack[1]) && input.blocker.state === 'MERGED') {
		// the blocker merged, but this PR still targets the blocker's branch. Both bases must be known to say so.
		const b = input.blocker;
		if (b.base && pr.baseRefName && b.base !== pr.baseRefName) refused.push('base is a merged branch; rebase first');
	}
	if (refused.length > 0) return result('refused', via, refused);

	const waiting = [];
	// With Bugbot off the caller passes { unresolved: 0, pending: false }; only a missing or non-numeric count is unknown. With it on
	// and no Bugbot check at this commit yet (the trigger failed, the bot has not started, its quota ran out), `notRun` is set: a
	// person who turned Bugbot on expects it to have looked at the head, so that waits too.
	if (!Number.isFinite(bugbot?.unresolved)) waiting.push('bot review state unknown');
	if (bugbot?.notRun) waiting.push('the bot review has not run at this commit');
	else if (bugbot?.pending) waiting.push('the bot review is still running');
	if (bugbot?.unresolved > 0) waiting.push(`${bugbot.unresolved} bot review thread(s) unresolved`);
	// A stacked PR targets its blocker's branch: merged now, it would land there and change the blocker's head, so its QA and review
	// would no longer match. It waits for the blocker to merge; the tick's retarget then moves it onto the real base.
	if (stack) {
		const m = Number(stack[1]);
		const b = input.blocker;
		const state = b && b.pr === m ? b.state : null;
		if (state === 'OPEN') waiting.push(`its blocker PR #${m} is not merged yet`);
		else if (state === 'CLOSED') waiting.push(`its blocker PR #${m} was closed without merging`);
		else if (state !== 'MERGED') waiting.push(`its blocker PR #${m} state is unknown`);
	}
	if (baseFact?.unknown) waiting.push(`base branch ${baseFact.name} state unknown`);
	if (sv?.unknown && !approved) waiting.push(`whether it changes the secure version is unknown (${sv.unknown})`);
	for (const axis of stale) waiting.push(`the ${axis} review covers ${short(staleReviews[axis])}, not ${short(headSha)}: review again`);
	// The head must hold the tip of its base: one merged before its latest base merge was tested is never merged. Unknown waits too.
	const baseName = pr.baseRefName || 'the base';
	if (input.behindBase === true) waiting.push(`the branch is behind ${baseName}: merge ${baseName} and test again`);
	else if (input.behindBase !== false) waiting.push(`whether the branch holds the tip of ${baseName} is unknown`);
	if (!pr.isDraft && pr.mergeStateStatus !== 'CLEAN') waiting.push(`the merge state is ${pr.mergeStateStatus || 'unknown'}, not CLEAN`);
	if (waiting.length > 0) return result('wait', via, waiting);

	const notes = [];
	if (stack) notes.push(`stacked on PR #${stack[1]}`);
	if (decided) notes.push('carries decisions made without a person');
	if (labelled && lines > bound) notes.push(`labelled task, ${lines} changed lines`);
	return result(pr.isDraft ? 'ready' : 'merge', via, [], notes);
}

// The whole of the merge command: the method, pinned to the commit that was checked. Never --admin, never --auto.
// It refuses to build anything else: an unknown method (admin, auto) or an empty head (no pin) throws.
export function mergeArgs({ pr, head, method } = {}) {
	if (!['squash', 'merge', 'rebase'].includes(method))
		throw new Error(`mergeArgs: method must be squash, merge or rebase, got ${JSON.stringify(method)}`);
	if (typeof head !== 'string' || head.trim() === '') throw new Error('mergeArgs: a head commit is required to pin the merge');
	if (!Number.isInteger(pr) || pr < 1) throw new Error(`mergeArgs: pr must be a positive integer, got ${JSON.stringify(pr)}`);
	return ['pr', 'merge', String(pr), `--${method}`, '--match-head-commit', head];
}
