# Fork parity and autonomy: design

Design, 2026-12-01. Replaces the stale `gap report` of 2026-11-18 as the list of what to port. It records a code-level comparison of this plugin (0.26.1) with a downstream fork of it (0.9.1, branch `develop`, called "the source fork" below; commit SHAs are from that fork), reviewed once adversarially. Every item was read in both trees; items marked _not run_ were read, not executed.

## Intent

The fork kept evolving after this plugin took its first port (0.8 to 0.14). It has fixes and features this plugin lacks, and this plugin has built things the fork lacks (run binding, auto-merge, a stricter guard, concurrent tasks). The aim is for this plugin to end up better than the fork: first by taking its fixes, then by building what neither has.

The owner wants three things:

1. **Better task reporting and evidence.** A person reading a ticket or PR sees what was done, what was proved, and what is needed from them, without opening files.
2. **A smarter, stronger agent harness.** Fewer silent skips, fewer stalls, no way for an agent to leave its box.
3. **Decisions without a person, and an agile queue.** One unmerged PR must not stall ten tasks: stack on it. A task with missing acceptance criteria does what it can and posts updates. The factory reacts to GitHub comments and PR state changes instead of only polling.

## Goals

-   Fix what stalls or corrupts the queue under default settings (phase 1).
-   Make tickets and PRs tell the whole story on every tracker (phase 2).
-   Close the enforcement gaps, then add autonomy neither fork has (phase 3).
-   Stay tracker-neutral and company-neutral, with a test for every behaviour change in a guarded file.

## Non-goals

-   Qmetry, Confluence, the fork's private agent toolkit, pm2 fixes and its repository-specific example profiles. Where they point at a real need, this plugin gets a generic hook (`report.publish`, a configurable peer-review prompt source), not the integration.
-   Copying the fork's code. Port behaviour; this plugin has re-implemented many modules differently and often better.
-   Replacing this plugin's in-session concurrency with the fork's detached ticket sessions. Take only what fixes a concrete hazard (a walk lock, a per-ticket resume charge).

## Anti-goals

-   Any change that lets a factory agent edit enforcement files (`guard-lib.mjs`, `stop-gate*.mjs`, `bin/qa.mjs`, `hooks/`, `settings.factory.json`) in a ticket run. Those slices are made by a person or an interactive session, which is how every slice here is made.
-   Defaults that change what existing users see without a reason. New autonomy is opt-in until it has run on a real repository.
-   Auto-merging a PR that carries a decision or an assumption nobody read.

## Constraints

From `AGENTS.md`: tests for every guarded file; `bash scripts/lint-vocabulary.sh`; Prettier; `claude plugin validate .`; bash 3.2; a new setting goes in `config.json`, `scripts/config.mjs`, `settings/options.json` and `docs/reference.md`; `README.md` and `docs/reference.md` stay in step; one version bump per PR; tests never touch the machine's real docker (`test/no-docker.mjs`).

## Approaches

1.  **Port behaviour in slices (picked).** One reviewable PR per slice to `develop`, each with tests, docs and a version bump, as the 0.8 to 0.14 port did. Ordered by blast radius. Costs: many PRs, and a person must make the guarded-file edits.
2.  **Merge the fork's branch.** Fast, but the two have diverged for 5 weeks, the fork names its company and tracker throughout, and its guard is built around `concurrency.mjs`, which this plugin does not have. Rejected.
3.  **Have the factory build its own improvements as tickets.** Good for the unguarded slices later. Rejected as the main route because phase 1 and 3 touch files the improver may not edit, and phase 1 fixes the very machinery that route would run on.

## Decisions taken with the owner

-   Three phases in this order: (1) reliability and safe parallelism, (2) reporting and evidence, (3) enforcement and beyond-parity autonomy. Beyond-parity work does not jump ahead of the fixes.
-   Direction is fork to this plugin; the fork's private pieces become hooks.

## Calls made by the designer (change any)

-   `pr.keepUpToDate` defaults on (a conflict is a fix item). Everything that changes the factory's autonomy (`tasks.missingCriteria`, partial-build PRs, `scheduler.wake`, CI-failure fix rounds) defaults off.
-   `tasks.unblockOnPr` stays off in 0.x until slice 1 has run against a real stack of PRs; flipping it is a separate decision.
-   `pr.reviewedOnApproval` is an option that keeps today's behaviour (approved counts as reviewed). It is not part of any slice unless asked for.
-   `report.publish` defaults to a PR comment updated in place, so the default has no new dependency.
-   **Work on a block.** The builder pushes its own branch before it records a block. It holds the ticket branch, so the guard already allows this and the scheduler pushes nothing; slice 4 therefore does not depend on slice 1. A WIP draft PR stays the opt-in `blocked.publishPartial` of slice 11.
-   **Status comment first.** Slice 7 (one status comment per run, edited in place) is built before slice 6. The `summary`, `coverage` and `evidence` kinds that slice 6 starts to post are sections of that comment, not new standalone comments, so a GitHub watcher is not notified for each. Slice 6's decision kind, evidence names and auto-merge refusal do not depend on it and may land first.
-   **Missing criteria, in detail (slice 11).** A lint failure with `tasks.missingCriteria` other than `block` dispatches the researcher, whatever its labels. It writes `docs/plans/<KEY>/criteria.md`; `qa.mjs ticket lint` accepts that file in place of the description's criteria. Only a person removes the confirm label (or edits the description); a reply on the ticket becomes a fix pass, as today.
-   **Real environments.** The owner works on a Mac with OrbStack, the iOS simulator, the Android emulator and the `factory-rnd` test repository (see `2026-11-24-concurrent-tasks-scope.md`), so reproduction runs there. Docker Desktop is not available to reproduce on: for that item ship a clear refusal or engine check with a unit test, and mark the behaviour unverified.
-   **When a reproduction fails to reproduce.** Drop the fix and record that in the slice's PR. In particular, widen the sandbox's excluded commands for `stack.mjs` only if a scheduled `gh` call from it really fails; that exclusion lets an unsandboxed script push, so it is the owner's review decision in the PR.
-   **Slice 14 is an unscheduled backlog.** Each item gets its own design before it is planned; none is planned in detail now.

## Phase 1: reliability and safe parallelism

### Slice 1: stacking that works in a scheduled pass

Why first: stacking is the headline of the agile queue, and in a scheduled pass it likely never completes.

-   `tick.md` tells the scheduler to `git push` after `stack.mjs retarget|sync`. The scheduler's hook resolves no run, so `guard-lib.mjs:340` refuses every push, and `test/agent-binding.test.mjs:181-184` pins that. `stack-lib.mjs:3` says no function pushes. Fix: `stack.mjs` pushes the branch itself through a `pushBranch` that allows only a plain push of the checked-out, non-protected branch.
-   `stack.mjs` is not in the sandbox's excluded commands (`settings.factory.json`) while the `gh` and `ssh` config are unreadable there, so its `gh` and `git fetch` calls may fail in a scheduled pass. _Not run._ Exempt it, as the fork does, after confirming.
-   `frontier.mjs` starts a paid session for retarget, restack and advance without fingerprinting them, so a step that cannot finish starts a session every interval.
-   `automerge-lib.mjs:85-94` stops waiting once the blocker merged but never checks the PR was retargeted: it can merge into a dead branch.
-   An approved stacked PR moves to `reviewed`; `tick.md:119` and `frontier.mjs:139-144` only look at `inReview` for stack steps, so it is never retargeted.
-   Fingerprint the blocker's state and PR head (`sources/common.mjs:65-67`, `frontier.mjs:101,158-160`; fork `dfa3834`) so a blocker back from a fix round does not leave its dependents skipped for `caps.frontierRepeatHours` (6 h).
-   Check a chain (A, B on A, C on B) and a fan-out of ten on one blocker: `maxOpenPrs` 3 counts stacked PRs, so only two dependents ship; each fix round on the blocker means ten syncs plus ten QA and review reruns. Add a separate stacked-PR cap and one coalesced sync per blocker change.
-   Files: `stack.mjs`, `stack-lib.mjs`, `frontier.mjs`, `automerge-lib.mjs`, `commands/tick.md`, `settings.factory.json` (person). Tests: `stack.test.mjs`, `frontier.test.mjs`, `automerge.test.mjs`, a guard test that a protected branch is still refused.

### Slice 2: keep PRs mergeable

-   Conflicts are read only at ship (`tick.md:115`); `frontier.mjs` never reads `mergeable`. A fix pass that meets a conflict ends in a block (`tick.md:61`), and an open PR that falls behind waits forever under auto-merge (`automerge-lib.mjs:71,94`). This hits any repository where someone merges to the base, even at `maxConcurrent` 1.
-   Port the fork's every-pass check (`6a7d025`): a conflicting PR becomes a fix item fingerprinted by head, the builder merges the base and settles mechanical conflicts, and only a real semantic clash becomes a question. Setting: `pr.keepUpToDate`.
-   One unreadable PR makes `frontier.mjs check` exit 1 and `tick.sh:55-57` then starts no session for the repository. Wrap the reads (fork `90ce5b1`).
-   Needs builder-prompt and stop-gate care (person).

### Slice 3: environment readiness and clean teardown

-   `e2e-env.sh` waits for the ping only (`:502`), runs the process check once with output to `/dev/null` (`:304-305`), has no exit-100 contract, logs a setup failure as "step N failed" (`:384`), and the ping has no time limit (`:188`). Port `wait_verified` with `environment.readyTimeout`, exit 100 for "will never come up", exit meanings (137, 143, 130), the tail of the output and `compose ps -a`, `curl --max-time` (fork `ce432f0`, `7398066`, `628e9df`, `487b338`).
-   The failure line the tick compares is always the teardown line, because the EXIT trap prints last (`e2e-env.sh:492`, `tick.md:76`): different failures look identical. Write `.dev-factory/env-failure.json` (step, exit code, reason, tail) and compare that (needs `guard-paths.mjs`: person).
-   `DF_MAX_STACKS` defaults to 2 (`e2e-env.sh:42`, enforced `:463`): with `caps.maxConcurrent` of 3 or more, the third task is claimed and requeued every pass. Tie the cap to `maxConcurrent`.
-   Metro teardown kills the pid and direct children only (`mobile-env.sh:388`); grandchildren keep the port. Kill the tree and sweep the recorded port by working directory (fork `b9beb08`). Keep Metro caches per run (`ffed40a`).
-   Exit 78 for a failed native build so the tick blocks at once; `{environment}` placeholder; emulator `-gpu host` (fork `3782e82`, `6b9fabd`).
-   Tests with `test/no-docker.mjs` fakes; `e2e-env.sh` and `mobile-env.sh` have no processCheck or teardown tests today.

### Slice 4: blocked and ask comments that work

-   `paragraph()` cuts at 280 characters with an ellipsis (`comment-lib.mjs:33-40`) and the text is `"<reason>. Decision needed: <decision>"` (`tasks.mjs:125-133`), so the ask is what gets cut. A realistic "QA fix budget spent" block ended mid-sentence. Put a headline that may be cut and a `Decision needed` line that never is.
-   A block says nothing about work done. Add a "Done so far" block (branch, last commit, QA cases, review counts) and push the branch, or open a WIP draft PR, so the work is visible.
-   `tick.md:51` names no kind for "needs acceptance criteria"; on Jira and Notion the model may choose `factory`, so a reply never wakes it and two such blocks trip the breaker. Make it an explicit `question` that asks for the description to be edited (lint reads the description, so a reply alone loops).
-   A reviewer that gives up gets no `blocked.json` (`stop-gate-lib.mjs:10`) although `handoff.mjs:58` reads it for every phase, so the pass idles for `caps.stallMinutes` (90). Write it for reviewers (person).
-   An agent that ends with no hand-off is noticed only after the stall window (`handoff.mjs:55-72`): run one `handoff check` when an agent's task returns, re-dispatch once, then block.

### Slice 5: safe parallelism

For `caps.maxConcurrent` above 1.

-   Two web builders share the session's one Playwright server, one browser and one current tab; each walk's `browser_close` (`skills/qa/SKILL.md:40`) closes the other's page. Add a walk lock QA takes before its first navigation and releases after closing.
-   Parallel iOS walks share one Maestro XCTest driver (port 22087). This plugin already claims devices and Metro ports per run; what is missing is the driver. Port the bound-simulator check, the dead-driver clear and the capability probe (`maestro-driver.mjs`; fork `4f7eae5`, `832683b`, `322cc26`), and serialise iOS device tasks until per-run driver ports exist.
-   One pass budget covers every ticket, and a budget stop is charged as a resume, pushing innocent tickets toward "stalled after 2 resumes". Do not charge a resume after a budget stop; scale the budget with slots in use; record cost per ticket.
-   `ports-mode.mjs:47` picks direct whenever `maxConcurrent` is above 1, even where the engine does not name containers (documented, `:7`). On Docker Desktop a web task may wait out `readyTimeout` and fail. _Not run:_ confirm, then require an engine check or a clear message.
-   Fix the docs that still say concurrent dispatch is not built (`docs/reference.md:486,999,1203,1209`; `:534`; `skills/environment/SKILL.md:26`).

## Phase 2: reporting and evidence

### Slice 6: comment kinds, decisions and evidence names

-   `summary`, `coverage` and `evidence` are documented comment kinds (`comment-lib.mjs:15-26`, `reference.md:831`) that nothing posts. Post them, so coverage reaches the ticket and not only the PR body.
-   Add a typed `decision {option, why, followup}` kind (fork `cfb2430`). Pass decisions to the spec reviewer (`tick.md:104` passes none), fix rounds and the ship dispatch (`tick.md:108`; `skills/ship/SKILL.md:20` writes the "Decisions made without a person" section only "if the prompt passed" one, so a fresh ship agent probably drops it, _not run_). Add `autoMerge.allowDecisions` (default false) so auto-merge refuses a PR that carries one.
-   Name uploaded evidence `KEY-run-N-case-step.ext` with a "shows" line per file (`evidence-lib.mjs`; fork `3121a21`), so a same-size screenshot from a later run is not skipped as already attached (`jira-mcp.mjs:208`). Keep the on-disk layout. Choose the key hunks (skip lockfiles, snapshots, minified files) for the evidence comment.

### Slice 7: one status comment per run

-   Phase comments are bare machine lines, about nine per run, each notifying watchers on GitHub. Keep one status comment per run, edited in place, and keep the phase marker as its last line so resume still works. Add optional `comment(key, body, {parentId})` and `editComment` to the source interface; sources without them ignore threading. Links for keys, PRs and SHAs, and tables and fences in the HTML renderer (fork `316a5df`).

### Slice 8: QA report and TL;DR

-   One report per ticket: verdict, cases, API request and response, before and after, tests and coverage, review findings as a list, decisions, previous runs (fork `3121a21`, `cb1b6ad`). A `tldr` comment kind with a 280-character verdict, three to five short bullets, a numbers line and a link.
-   Generic publishing through `report.publish`: `pr-comment` (default, updated in place), `attachment` (Jira), `notion-page`, `command` (prints `{url}`; the hook for any wiki or test-management system). Drop the fork's bench section until `qa.mjs bench` exists.

### Slice 9: coverage and Notion

-   `coverage.lcovPath` takes a list or globs and merges hits, with totals (`coverage-lib.mjs`, `coverage.mjs`; fork `3121a21`); keep the suffix matcher `lcovEntryFor`.
-   The Notion source has no `people()` or `comments()` (`frontier.mjs:123`, `skills/task-source/notion.md:39`): a block tags nobody and a reply is seen only when a pass runs for another reason.

## Phase 3: enforcement and beyond parity

### Slice 10: guard hardening (person only)

Fed realistic payloads to the real hook scripts in both trees, the results hold for both:

-   An agent bound to one ticket can Edit or Write another ticket's worktree and the main checkout (`edit-guard.mjs`, `guard-paths.mjs:362-405`). Refuse paths outside the bound worktree.
-   The live plugin is editable when loaded with `--plugin-dir` (`tick.sh:70-71`); only `.claude/plugins` paths are protected (`guard-paths.mjs:372`). Protect the plugin root from the guard's own location.
-   A builder can start a nested `claude -p` (including with hooks disabled) and run `tick.sh`, `scheduler.sh`, `install.sh`, `frontier.mjs commit`, `run-record.mjs` and `stack.mjs`. Refuse them for every factory role. Do not copy the fork's pass-control rule: it targets `concurrency.mjs` and `ticket-pass.sh`, which this plugin lacks.
-   `docker compose -p <other project> down -v`, `docker volume rm` and `cleanup.mjs --worktree <other>` are allowed: limit them to the run's own project.
-   `GH_HOST` and `GH_TOKEN` per-command overrides are allowed (fork refuses, `guard-lib.mjs:984`). Low risk, since `gh auth token` is already refused.
-   `qa.mjs verify` swallows a config error and drops the data, infra and security steps (`bin/qa.mjs:1051-1057`, `:1213`); the trigger is rare (`config.mjs:155-163` throws only on invalid JSON or a non-object layer). Refuse with the reason (fork `151b70c`).
-   One assertion per case, last one wins (`qa.mjs:531`): keep one per capture. Scrub passwords from PR bodies and promoted learned rules.
-   Extend the improver's enforcement list (`guard-lib.mjs:1480-1482`) to `run-context.mjs`, `factory-settings.mjs`, `automerge*.mjs`, `handoff.mjs`, `takeover.mjs` and `mcp-scope.mjs`.

### Slice 11: autonomy

None of this exists in either tree.

-   **Assume when criteria are missing.** `tasks.missingCriteria`: `block` (default, today), `propose` (post drafted criteria as a question, build nothing), `assume`. For `assume` the researcher drafts criteria and questions into `docs/plans/<KEY>/research.md` under `ASSUMED:` and `QUESTIONS:`; the factory posts them as a question without blocking or labelling the task; it builds against them; the PR stays a draft with a confirm label and a "Decisions made without a person" section; auto-merge refuses while the label is present; a reply becomes a fix pass. Capped by `caps.maxAssumed`. `qa.mjs ticket lint` must accept the criteria file (person).
-   **Partial-build draft PR.** `blocked.publishPartial`: on a block, a `[WIP]` draft PR labelled so that auto-merge and `verify` refuse it.
-   **Lane classifier.** Decide device or web from the QA cases, the touched files and the positive text, with the reason in `run.json` (fork `5f37498`, `kind-lib.mjs`); today only keyword hints in `config.json:192`.

### Slice 12: events and unblocking

-   **Event-driven wake-ups** (`scheduler.wake`, opt-in). The factory acts through the owner's own login, so the actor cannot tell its events from a person's; filter comment events on the existing `[dev-factory]` marker (which `comment-lib` already writes and defangs), and treat label and edit events as harmless: a wake only runs the preflight, which creates no events and fingerprints what it has already seen, so a wake caused by the factory's own action ends at once. This needs no change to `comment-lib`. Both trees only poll (`launchd` interval, a cron workflow). The preflight `frontier.mjs check` is cheap and idempotent, so events only need to wake it: workflow triggers on `pull_request`, `pull_request_review`, `issue_comment`, `check_suite` and `issues` with the existing concurrency group (it coalesces bursts), ignoring the factory's own events; locally `launchd WatchPaths` on a wake file, or `gh webhook forward` (needs repository admin, _not checked_). It pays off only after slices 1 and 2 and the CI item below, because the frontier cannot see those events yet.
-   **CI failure as a fix item** (`review.fixFailedChecks`, `caps.maxCiFixRounds`): read `statusCheckRollup` in `prStateFor`, fingerprint by head, scrub log excerpts.
-   **Stack on any PR** (`tasks.stackOnAnyPr`): today only factory blockers can be stacked on (found by a `[KEY]` title suffix, `frontier.mjs:155,235-241`), so a human PR that unblocks ten tickets is invisible.

### Slice 13: review depth

-   A peer step in the review chain: find, verify, re-check; only a confirmed High blocks; only the re-check stage records; a skip can come only from the scheduler; only executing code settles a claim (fork `51cee99`, `b37ae07`, `c703a43`, `f7bacd3`). The prompts are written into this plugin (`review.peer = {enabled, promptsFrom}`); when the source is missing the lead records a skip with the reason. It matters more here: under auto-merge the reviews are all the checking a PR gets (`skills/review/SKILL.md:50`).
-   A test-quality checklist for the standards step (a test that mocks the unit under test or passes with the change reverted is High).
-   Review records are plain files a committed script or a test run could forge. Keep a ledger of record hashes in the state folder and have `verify` check it.
-   Retries repeat failures: fingerprint a failing QA case (slug plus normalised assertion) and refuse the third identical attempt; flag a finding that repeats across review rounds.

### Slice 14: hygiene and the long tail

Image, network and worktree garbage collection and a disk check at pass start; split `docs/reference.md` (1,210 lines); neutral `examples/` profiles with a test; the QA accounts model and `qa-env.sh`; Maestro-MCP sign-in; MCP config fidelity in `managed.json`; telemetry tools for every role; builder effort and compaction window; per-pass QA retry counts (`47ec5e7`); `environment.hosts`; `qa.mjs bench`; a pid-and-start-time check for binding liveness.

## Do not regress

Per-agent run binding with exclusive claims (it already avoids the stale-`run.json` bug the fork fixed in `a5e801d`); the guard's quoting and `-X` handling; auto-merge (the fork has none); the MCP guard's connector handling; the stop gate's `build-ready` and `build.refused`; worktree diff backup and the per-repository worktree root; hermetic tests and owner labels; `valid_project` in `e2e-env.sh`; `findReplies` with ignored authors and withdrawn questions; comment defanging; settings refresh on worktree reuse; the default `question` kind for blocks on local and GitHub sources; per-repository state folders and locks.

## Not verified

The sandbox's behaviour for `stack.mjs` (`gh`, `git fetch`); direct ports on Docker Desktop; taps landing on another simulator under the shared driver; a nested `claude` from a builder; whether the ship agent drops decisions; a PR stacked on a branch that merge auto-deletes; fan-out of ten. Each is the first step of its slice: reproduce, then fix.

## Left to the builder

Setting names beyond those above; exact wording of comments; the order of slices inside a phase where nothing depends on another (3 and 4 are independent of 1 and 2); whether slice 5's driver work waits for a real device run.

## Dependencies

Slice 2 and 11 share `stop-gate` and builder-prompt changes. Slice 12's wake-ups need slices 1, 2 and the CI item. Slice 8 needs 6, 7 and 9. Slice 6's posting of `summary`, `coverage` and `evidence` needs slice 7. Slice 11 `assume` needs slice 4 (the question kind) and the auto-merge refusal from slice 6. Slices 3, 4 and 5 are independent of 1 and 2.
