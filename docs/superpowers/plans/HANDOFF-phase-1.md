# Phase 1 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-01-phase-1-reliability.md` (the plan) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Scope

Build **Phase 1 only** (slices 1 to 5, tasks 1 to 18). Phases 2 and 3 are plans, not work: `2026-12-02-phase-2-reporting-and-evidence.md`, `2026-12-02-phase-3a-guard-autonomy-events.md`, `2026-12-02-phase-3b-review-depth-and-backlog.md`. Do not start them.

## Rules the owner set

-   **No review while building.** The owner will review later. Do not dispatch reviewers per task. A whole-phase review is still owed before any PR is opened.
-   **One implementer per slice**, not per task, to save usage. Commit locally, one commit per task, naming files explicitly (never `git add -A`).
-   **Nothing is pushed or merged unless the owner asks.** The only push so far is `feat/stacking-in-scheduled-pass` at the plan commits.
-   **Do not run the whole test suite.** `test/e2e-env.test.mjs` hangs for over 13 minutes in this sandbox, and a few tests fail on a pristine `main` (`guard.test.mjs` run-context, two in `worktree.test.mjs`, one flaky `worktree.test.mjs`, an Android case in `mobile.test.mjs`). Run the focused files each task names, plus `docs`, `commands`, `agents`, `hygiene`, `packaging`, `config`, `settings-catalog`, `readme` and `preflight` tests, then `bash scripts/lint-vocabulary.sh`, `npx prettier@3.2.5 --check` on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker.
-   Each slice is its own branch cut from the previous slice. Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (0.27.0 for slice 1, 0.28.0 for slice 2, 0.29.0, 0.30.0, 0.31.0).

## Branch layout

| Slice | Branch                                 | Version | State                                                    |
| ----- | -------------------------------------- | ------- | -------------------------------------------------------- |
| 1     | `feat/stacking-in-scheduled-pass`      | 0.27.0  | Done, local, unreviewed (tasks 1 to 5)                   |
| 2     | `feat/keep-prs-mergeable` (cut from 1) | 0.28.0  | **In progress**: Task 6 partly done, 7 and 8 not started |
| 3     | `feat/env-readiness` (cut from 2)      | 0.29.0  | Not started (tasks 9 to 11)                              |
| 4     | `feat/blocked-comments` (cut from 3)   | 0.30.0  | Not started (tasks 12 to 14)                             |
| 5     | `feat/safe-parallelism` (cut from 4)   | 0.31.0  | Not started (tasks 15 to 18)                             |

Slice 1 commits: `c50b8c7` (stack.mjs pushes), `aac2226` (tick and reference wording), `857a586` (fingerprint blocker state and head), `ce21355` (auto-merge waits for the retarget), `6460515` (`caps.maxStackedPrs`, release 0.27.0). The worktree is `.claude/worktrees/stacking`.

## Slice 2, Task 6: exactly where it stopped

Committed as a WIP commit on `feat/keep-prs-mergeable`. In `scripts/frontier.mjs` already done: `prNeedsAction` takes `keepUpToDate` and answers `conflict` for an `OPEN` PR whose `mergeable` is `CONFLICTING` (after stack steps, before fix; `UNKNOWN` and missing are not conflicts), `ACTION_TEXT.conflict`, and `prStateFor` reads `mergeable` and `mergeStateStatus`. Seven new tests are in `test/frontier.test.mjs`; the first ones should pass, the rest were written first and are the red ones.

Still to do for Task 6:

1.  `actionOptions` must read `pr.keepUpToDate` and pass it to `prNeedsAction`.
2.  The new setting `pr.keepUpToDate` (boolean, default `true`) in `config.json`, validation in `scripts/config.mjs`, an entry in `settings/options.json`, and `docs/reference.md`. A test in `test/config.test.mjs`; `test/settings-catalog.test.mjs` asks for group, title and type.
3.  In `decide`, fingerprint a `conflict` answer as `cf|key|headRefOid`, like slice 1's stack steps (`st|key|action|headRefOid`), so one unresolved conflict starts one session per head. A conflicting PR already tried must not hide a change request on another PR.
4.  Make all seven new frontier tests pass.

Then Task 7 (builder settles a conflict in a fix pass: prose in `commands/tick.md`, `agents/factory-builder.md`, `skills/implement/SKILL.md`, `docs/reference.md`; check `stack.mjs`'s real flags and exit codes after slice 1) and Task 8 (`readPr(key)` wrapper in `decide` so one unreadable PR does not stop the preflight; `tick.sh` only if it treats exit 1 as "do not start"). Bump to 0.28.0.

## Rulings already made (keep them)

-   Task 2 skipped the sandbox exclusion for `stack.mjs` (not reproduced here). If a scheduled pass shows `gh` failing inside `stack.mjs`, the owner adds `node *stack.mjs*` to `sandbox.excludedCommands` in `settings.factory.json`; this is noted in `docs/reference.md`.
-   `caps.maxStackedPrs`: ten stacked PRs count as at the cap, not under it (the plan's wording reads differently).
-   The `reviewed` stack-step loop runs only when `pr.doneOnMergeInto` is set or `tasks.unblockOnPr` is on.

## Known gaps for the owner's review

-   Slices 1 and 2 are unreviewed. The plan's "Review Focus" lists what to look at first.
-   The plan files for phases 2 and 3 were not run through any test beyond Prettier, the vocabulary lint and the docs and hygiene tests; their line references came from reading files, and each notes what it could not verify.
-   Local-only working notes (not committed, git-ignored): `.superpowers/sdd/2026-12-01-phase-1-reliability/` holds the ledger `progress.md` and the reports for tasks 1 to 5.
