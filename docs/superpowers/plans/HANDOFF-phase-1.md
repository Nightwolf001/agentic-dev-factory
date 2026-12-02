# Phase 1 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-01-phase-1-reliability.md` (the plan) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Scope

Build **Phase 1 only** (slices 1 to 5, tasks 1 to 18). Phases 2 and 3 are plans, not work: `2026-12-02-phase-2-reporting-and-evidence.md`, `2026-12-02-phase-3a-guard-autonomy-events.md`, `2026-12-02-phase-3b-review-depth-and-backlog.md`. Do not start them.

## Rules the owner set

-   **No review while building.** The owner will review later. Do not dispatch reviewers per task. A whole-phase review is still owed before any PR is opened.
-   **One implementer per slice**, not per task, to save usage. Commit locally, one commit per task, naming files explicitly (never `git add -A`).
-   **Nothing is pushed or merged unless the owner asks.** The only push so far is `feat/stacking-in-scheduled-pass` at the plan commits.
-   **Do not run the whole test suite.** `test/e2e-env.test.mjs` hangs for over 13 minutes in this sandbox, and a few tests fail on a pristine `main` (`guard.test.mjs` run-context, two in `worktree.test.mjs`, one flaky `worktree.test.mjs`, an Android case in `mobile.test.mjs`). Run the focused files each task names, plus `docs`, `commands`, `agents`, `hygiene`, `packaging`, `config`, `settings-catalog`, `readme` and `preflight` tests, then `bash scripts/lint-vocabulary.sh`, `npx prettier@3.2.5 --check` on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker.
-   Each slice is its own branch cut from the previous slice. Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (renumbered: see the table below).

## Branch layout

| Slice | Branch                                 | Version | State                                    |
| ----- | -------------------------------------- | ------- | ---------------------------------------- |
| 1     | `feat/stacking-in-scheduled-pass`      | 0.29.0  | Done, local, unreviewed (tasks 1 to 5)   |
| 2     | `feat/keep-prs-mergeable` (cut from 1) | 0.30.0  | Done, local, unreviewed (tasks 6 to 8)   |
| 3     | `feat/env-readiness` (cut from 2)      | 0.31.0  | Done, local, unreviewed (tasks 9 to 11)  |
| 4     | `feat/blocked-comments` (cut from 3)   | 0.32.0  | Done, local, unreviewed (tasks 12 to 14) |
| 5     | `feat/safe-parallelism` (cut from 4)   | 0.33.0  | Not started (tasks 15 to 18)             |

Versions were renumbered: `main` shipped 0.27.0 and 0.28.0 itself (usage-aware scheduling) while slice 1 was built, so slice 1 became 0.29.0 when `origin/main` was merged into it, slice 2 is 0.30.0, and slices 3 to 5 take 0.31.0 to 0.33.0. The plan's version numbers are one step behind for each slice; follow this table.

Slice 1 commits: `c50b8c7` (stack.mjs pushes), `aac2226` (tick and reference wording), `857a586` (fingerprint blocker state and head), `ce21355` (auto-merge waits for the retarget), `6460515` (`caps.maxStackedPrs`, release 0.27.0). The worktree is `.claude/worktrees/stacking`.

## Slice 2: what was built

-   Task 6: `pr.keepUpToDate` (boolean, default `true`, the one new default-on setting) in `config.json`, `scripts/config.mjs`, `settings/options.json` and `docs/reference.md`. `actionOptions` passes it to `prNeedsAction`, which answers `conflict` for an open `CONFLICTING` PR after stack steps and before an approval or fix request. `decide` adds each conflict as a `cf|key|head` row of the one decision fingerprint (beside slice 1's `st|...` stack-step rows, no early return), so one unresolved conflict starts one session per head and two conflicting PRs do not take turns.
-   Task 7: a conflict is a fix pass. The tick's fix-pass merge of the base no longer blocks on a conflict while `pr.keepUpToDate` is on: it aborts and hands the builder the files. The builder merges `origin/<base>` itself with a bare `git -C` (not `stack.mjs sync`, which aborts on exit 4 and pushes from inside `node`, where a builder's push has no credentials), settles mechanical clashes, runs QA again and ships with a plain push; a clash of intents is a `blocked.json` with `kind` `question`.
-   Task 8: `decide` reads each PR through `readPr(key)`; one unreadable PR is skipped and named (`1 PR unreadable (<KEY>)`). `scripts/tick.sh` is unchanged: its exit 1 is still a failure of the check itself.

## Slice 3: what was built

-   Task 9: the stack cap is `caps.maxConcurrent`, never below 2. `DF_MAX_STACKS` still overrides it and is used as given (not clamped), so an owner can still set 1.
-   Task 10: `wait_verified` waits for the ping and then the process check (0 healthy, 100 never, other still starting) until `environment.readyTimeout`; each check run is bounded by `environment.checkTimeout` (default 120) only where `timeout` or `gtimeout` exists, which a stock macOS lacks. A failed `up` writes `.dev-factory/env-failure.json` `{step, exitCode, reason, tail}`; the tick compares step and reason. `guard-lib.mjs`'s two path regexes needed `env-failure` as well as `guard-paths.mjs`. `DF_CHECK_INTERVAL` (default 5 s) exists so tests need not sleep.
-   Task 11: `mobile-env.sh down` kills Metro's whole tree (`pgrep -P`, recursive) and then a listener on the recorded port only when its cwd is inside the worktree; native build failure exits 78, passed through `e2e-env.sh up`, which blocks at once in `tick.md` and stops in `quick.md`; `{environment}`; emulator `-gpu host` unless `DF_EMULATOR_GPU`. `e2e-env.sh up`'s EXIT trap runs `mobile-env.sh down` only once the lane was started.

## Slice 4: what was built

-   Task 12: `compose({ kind, text, ask, progress })`: the headline is still `paragraph()` (cut at 280); the ask is defanged and kept to one line but never cut, on its own line `Decision needed: <ask>` after the headline; progress lines go under `Done so far:`. `composeHtml` and `composeAdf` take the same two options, and `comment.mjs compose`/`compose-adf` take `--ask` and `--progress-file`, so blocks posted through an MCP server (Jira, Notion) keep the whole decision too; this is beyond the plan's file list. `scripts/progress-lib.mjs` (new, in the `AGENTS.md` test list) has `progressLines({ worktree, base })` and a CLI the tick's blocked path runs. The review line reads the newest record of each axis, not only the one at HEAD.
-   Task 13: the readiness block is `--kind question` and asks the person to edit the description and reply. The guard (`denyGit`) lets a bound builder push its own ticket branch in any phase (plain, no force), and the scheduler cannot push at all, so the builder pushes before it writes `blocked.json` (`skills/implement` 5b, `agents/factory-builder.md`). A block the stop gate writes is still not pushed by anyone; that case is unchanged.
-   Task 14: `mayRecordBlock` is true for every role (`handoff.mjs` `handedOff` reads `blocked.json` first for every phase). The tick's review wait now names `blocked.json`, and an agent that returns with no hand-off gets one `handoff.mjs check`, one re-dispatch, then a factory block (`returned twice without a hand-off`).

## Rulings already made (keep them)

-   Task 2 skipped the sandbox exclusion for `stack.mjs` (not reproduced here). If a scheduled pass shows `gh` failing inside `stack.mjs`, the owner adds `node *stack.mjs*` to `sandbox.excludedCommands` in `settings.factory.json`; this is noted in `docs/reference.md`.
-   `caps.maxStackedPrs`: ten stacked PRs count as at the cap, not under it (the plan's wording reads differently).
-   The `reviewed` stack-step loop runs only when `pr.doneOnMergeInto` is set or `tasks.unblockOnPr` is on.

## Known gaps for the owner's review

-   Slices 1 and 2 are unreviewed. The plan's "Review Focus" lists what to look at first.
-   The plan files for phases 2 and 3 were not run through any test beyond Prettier, the vocabulary lint and the docs and hygiene tests; their line references came from reading files, and each notes what it could not verify.
-   Local-only working notes (not committed, git-ignored): `.superpowers/sdd/2026-12-01-phase-1-reliability/` holds the ledger `progress.md` and the reports for tasks 1 to 5.
