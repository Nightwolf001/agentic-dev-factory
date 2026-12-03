# Phase 3 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-02-phase-3a-guard-autonomy-events.md` and `docs/superpowers/plans/2026-12-02-phase-3b-review-depth-and-backlog.md` (the plans) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Rules the owner set

-   Slice 10 edits the files that enforce the factory's limits. It is made in an interactive session on the owner's behalf and is not merged without the owner's review. Every change there only tightens; a change that would loosen anything, or block the scheduler, the owner's sessions or a passing guard test, is not made and is recorded below.
-   Commit locally, one commit per task, files named explicitly (never `git add -A`). Nothing is pushed or merged unless the owner asks.
-   Do not run the whole test suite (`test/e2e-env.test.mjs` hangs here). Run the focused files, `bash scripts/lint-vocabulary.sh`, Prettier 3.2.5 on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker.
-   Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Branch layout

Versions were renumbered: phase 1 ends at 0.33.0 and phase 2 takes 0.34.0 to 0.37.0, so the plan's version numbers are behind; follow this table.

| Slice                    | Branch                                                     | Version | State                                    |
| ------------------------ | ---------------------------------------------------------- | ------- | ---------------------------------------- |
| 10 guard hardening       | `feat/guard-hardening` (cut from `main`)                   | 0.38.0  | Done, local, unreviewed (tasks 1 to 7)   |
| 11 autonomy              | `feat/autonomy` (cut from 10, phase 2 merged in)           | 0.39.0  | Done, local, unreviewed (tasks 8 to 12)  |
| 12 events and unblocking | `feat/events-unblocking` (cut from 11)                     | 0.40.0  | Done, local, unreviewed (tasks 13 to 16) |
| 13 review depth          | `feat/review-depth` (cut from 12, main merged)             | 0.41.0  | Done, pushed, unreviewed (tasks 1 to 9)  |
| 14 (phase 3b)            | `feat/stack-rebase`, `feat/ops-backlog`, `feat/qa-backlog` | 0.42.0+ | Design calls made; being built           |

`feat/guard-hardening` was cut from `main` at 0.33.0 (phase 1 merged) and does not contain phase 2, which is on its own unmerged branches; nothing in slice 10 depends on it. `feat/autonomy` was cut from it and has `origin/feat/qa-report` (all of phase 2) merged in: the merge had conflicts only in the two version files (taken as 0.39.0); `guard-lib.mjs` merged on its own and keeps slice 10's hardening and phase 2's `tasks.mjs status` and `report.mjs publish` refusals. The gate files were green after the merge alone, apart from the known `guard.test.mjs` failure.

## Slice 10: what was built

-   Task 1 (`evaluateEdit`): an agent with a run edits only its own worktree, or scratch in the system temp folder (`os.tmpdir()`, `/tmp`, `/private/tmp`), judged on the path as written and as it resolves. The plugin that runs the pass is refused to every role, found by `CLAUDE_PLUGIN_ROOT` and by the guard's own location, unless the run's own worktree lives inside it (a worktree root inside the repository). Sessions with no run are unchanged.
-   Task 2 (`denySchedulerTools`): every factory role is refused `claude` in any form except `claude plugin validate` (also `npx`/`bunx @anthropic-ai/claude-code`), the plugin's `tick.sh`, `scheduler.sh`, `install.sh`, `frontier.mjs`, `run-record.mjs`, `open-prs.mjs`, `stack.mjs`, `dev-factory tick|scheduler|install`, the installer's dry run, and a shell script whose name is built at run time. `guard-bash.mjs` passes `root`.
-   Task 3 (`denyOtherProject`, `ownProject`): `docker compose`/`docker-compose` naming a project other than `df-<key>` (`-p`, `-p<name>`, `--project-name`, `--project-name=`, `COMPOSE_PROJECT_NAME=` leading or exported) is refused for the commands that start, stop, enter or remove containers; `docker volume rm` outside `df-<key>_`; `cleanup.mjs` unless `--worktree <own worktree>` (with `--dry-run` at most). Applies to read-only roles too.
-   Task 4 (`GH_ENV`): setting `GH_HOST`, `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_CONFIG_DIR` or `GH_REPO` is refused to factory roles (prefix, `env`, `export`, `declare`, `+=`, `read`, `printf -v`).
-   Task 5 (`cfgOrRefuse`): `qa.mjs verify` refuses, naming the file and the parse error, when the settings cannot be read.
-   Task 6: `qa.mjs record` appends `{ step, assertion, at }` to `c.assertions` (`c.assertion` is still the newest). The scrub has a `password` rule; `qa.mjs promote check` scrubs the lines a promotion adds. New `test/scrub.test.mjs`.
-   Task 7: the improver's list adds `run-context`, `factory-settings`, `automerge`, `automerge-lib`, `handoff`, `takeover` and `mcp-scope` (`guard-lib.mjs`, `agents/factory-improver.md`, `docs/reference.md`). Version 0.38.0.

## Slice 10: deviations

-   Task 1: the temp-folder exemption does not cover a folder there that holds `.git` or `.dev-factory/run.json`. Without that, the plan's own tests (the fixture worktrees live in the temp folder) would pass, and a checkout or run in the temp folder would be writable. The plugin root is also taken from the guard's location, beside `CLAUDE_PLUGIN_ROOT`.
-   Task 2: `stack.mjs note` stays allowed for every role (the ship skill prints the stacked-PR line with it; it only prints). A built script word is refused for shells only when the script's own name is built (`bash $X`); `bash "$DIR/scripts/qa-login.sh"` is judged by its name, since an existing guard test runs exactly that.
-   Task 3: with no `key` (or no `root`) given, the compose and volume checks (or the clean-up check) are not made, where the plan says refuse. The hook always passes both for a run; existing `guard.test.mjs` cases call `evaluate` without a key and expect `docker compose -p df-x down` and `cleanup.mjs --worktree .` to pass. `--worktree` is resolved against the directory a `cd` moved to. More compose sub-commands are judged than listed (`start`, `create`, `unpause`, `cp`).
-   Task 4: the plan's regex was widened to `GITHUB_ENTERPRISE_TOKEN`, `+=`, `read` and `printf -v`.
-   Task 6: the password rule leaves out bare `pass` as a key (QA text reads `pass: login screen ...`) and matches only the value, so redaction keeps the key; it covers `passphrase` too. A literal secret keeps its `secret` label where the rule finds the same span. Two `mcp-guard.test.mjs` assertions that stated the old gap (a JSON password not redacted) were changed to the new behaviour, and `docs/reference.md` no longer names that gap.

## Slice 10: review fixes

-   Blocker: a run's own worktree is judged by the real path of the file (its deepest existing folder resolved), so a worktree under `/tmp`, `/var` or a linked parent no longer refuses its own edits; the written path is still checked for the plugin.
-   `GH_*` and `COMPOSE_PROJECT_NAME` are found only where the shell assigns them (`assignedVariables`: leading words, `env` and `env -S`, `export`/`declare`/`typeset`/`local`/`readonly` however quoted, `read`/`mapfile`/`readarray` targets, `printf -v`, nested commands), so a commit message, an echo or a grep pattern naming them passes.
-   The password rule: keys ending in `password`, `passwd` or `passphrase` with any prefix (`DB_PASSWORD`, `db_password`); `pwd` dropped; the value must follow `=`, a quoted key, or be the one word ending a `key: value` line; placeholders, variables, `process.env.`, dotted references, calls and type names are not values.
-   Also refused: `source`/`.` of the scheduler's shell scripts, `find -exec claude`, `npx claude`, a built command word in a command naming `claude`; compose `scale`, `watch`, `attach`, `build`, `pull`, `push`, and every changing compose command without an explicit `-p` (or an own `COMPOSE_PROJECT_NAME=`); docker commands on another run's `df-<key>-...` containers and networks; `e2e-env.sh` and `mobile-env.sh` for another worktree or key; `gh --hostname`; `gh -R`/`--repo` other than the worktree's own github.com origin (read with `git remote get-url origin`, once per worktree). The prompts were checked: every compose change in them names `-p <project>`, and none uses `-R`.
-   `config.mjs setIn` writes beside the file and renames it into place, keeping its mode, so `qa.mjs verify` never reads half a settings file.

## Slice 10: best-effort, left as they are

-   A nested `claude -p` started by a program the agent writes, by an npm or make script, or by a command word built without naming `claude` (`$(printf cl)aude`) is not seen: the hook reads command strings. The real separation is the builder's missing tracker and GitHub tools and the scheduler's credentials.
-   `P=df-app-1; docker compose -p "$P" down` is refused (the project cannot be read from a variable the guard does not know); the run writes its project out.
-   A key that is another key plus a suffix (`APP-1` and `APP-1-X`) cannot be told apart by container name prefix (`df-app-1-x-web-1` starts with `df-app-1-`).
-   With no key or root (a direct `evaluate` call), the compose, volume, clean-up, environment-script and `-R` checks are not made; the hook always passes both.
-   An owner's interactive session started inside a run's worktree takes that run's role from its `run.json` (the guard judges the folder, not who sits in it). This predates slice 10; the owner works from the main checkout or removes `run.json` first.
-   An improver cannot run its own worktree's copy of `frontier.mjs`, `stack.mjs` and the other scheduler scripts directly (they count as the factory's by their folder); it tests them with `node --test`, which runs them in child processes the hook does not see.

## Slice 10: skipped and why

-   Nothing was skipped. No task as built loosens a rule; the narrowings above keep the scheduler, the owner's sessions and the passing guard tests working.

## Slice 10: not verified

-   A real scheduled pass: whether any live agent prompt uses a form now refused (the prompts in `agents/` and `skills/` were read: the builder's `git -C`, `docker compose -p <project>` and the ship skill's `stack.mjs note` stay allowed).
-   That `CLAUDE_PLUGIN_ROOT` in a hook's environment names the plugin folder when loaded with `--plugin-dir`; the guard's own location is checked too, so either suffices.
-   `guard.test.mjs` still has its one failure from `main` (`a factory agent runs run-context.mjs in no form at all`, a `node -e` case); it is unrelated and was left.

## Slice 11: what was built

Every new behaviour is behind a setting that defaults off (`tasks.missingCriteria` `block`, `blocked.publishPartial` `false`, `mobile.lane` `hints`); with those, each changed path is the old one, and tests say so.

-   Task 8: `tasks.missingCriteria` (`block|propose|assume`, `DF_MISSING_CRITERIA`), `tasks.confirmLabel` (`factory-confirm`, distinct from the task, blocked, question and auto-merge labels, case-insensitive) and `caps.maxAssumed` (2, non-negative, `DF_MAX_ASSUMED`) in the four settings places. `ticket-lib.mjs` gains `parseCriteria` and `criteriaFrom`; `lintTicket(text, { strict, criteria })` drops only the "needs acceptance criteria" problem, and only for a complete criteria file (both headings, at least one ASSUMED list item). `qa.mjs ticket lint --criteria-file C` prints `{ok, criteriaFrom}`; without the flag the output and refusal are byte-for-byte as before (tested).
-   Task 9: `evaluateEdit`: a researcher with run.json `purpose` `criteria` writes only `docs/plans/<KEY>/criteria.md` (not `research.md`); no purpose is judged as before. Stop gate: that researcher stops only on `criteria.md` or `blocked.json`. `run-context.mjs write` accepts `purpose` only as `criteria`, only with role `researcher`. `handoff.mjs` gained the `criteria:<KEY>` phase. `tick.md` section 3 (gated on the setting; the block paragraph kept word for word), section 0 answers (confirm-labelled tasks), the researcher agent, ship skill, reference and README. Assumed criteria reach the spec reviewer, fix rounds and ship as run.json `decisions` (`Assumed criterion: <item>`), so slice 6's machinery carries them. Test: `unblock leaves the confirm label`.
-   Task 10: `frontier.mjs` lists confirm-labelled tasks for replies (same `a|key|ids` rows, a task with both labels read once); `automerge-lib.mjs` refuses `it carries assumed criteria nobody confirmed (label <confirmLabel>)` whatever `autoMerge.allowDecisions` says.
-   Task 11: `scripts/partial-pr.mjs` (`partialTitle`, `partialBody`, CLI `title` and `body`), `blocked.publishPartial` / `blocked.partialLabel`, `qa.mjs verify --title|--title-file` refuses a `[WIP]` title, auto-merge refuses a `[WIP]` title or the partial label, `tick.md` section 6 (gated) and section 5 (verify reads the title, the label is removed after verify), ship skill retitles an existing WIP PR, `AGENTS.md` test list.
-   Task 12: `scripts/lane.mjs` (`classifyLane`, CLI `resolve ... [--record]`), `mobile.lane` (`hints|classify`) in the four settings places, `tick.md` section 4 step 3, `AGENTS.md` test list. Version 0.39.0 (set in the merge commit).

## Slice 11: deviations

-   Task 8: `qa.mjs ticket lint --criteria-file` is refused unless `tasks.missingCriteria` is `propose` or `assume` (and when the settings cannot be read), so the relaxation exists only when the owner turns the setting on. The plan did not ask for this gate. `caps.maxAssumed` is a non-negative integer (0 means never assume) rather than positive, as the other caps are. `tasks.missingCriteria` and `mobile.lane` are `string` options with the values in the title: the settings catalogue has no enum type.
-   Task 9: `run-context.mjs` and `handoff.mjs` were changed (not in the plan's file list): a purpose check (tightening) and a `criteria:<KEY>` wait phase. The guard does not read `tasks.missingCriteria` itself: the purpose is the gate, and only the scheduler can write run.json (agents are refused `run-context.mjs` and the file).
-   Task 10: the preflight lists the confirm label only while `tasks.missingCriteria` is not `block`, so the default makes no extra tracker read. If the owner turns it back to `block` while confirm-labelled tasks exist, their replies are no longer seen by the preflight (auto-merge still refuses them).
-   Task 11: `verify` also takes `--title-file` (the tick writes the title with its file tool, as it does for decisions). Auto-merge reads `title` and `labels` of the PR (two more `gh pr view` fields) and checks the partial label on the PR as well as on the task. The `[WIP]` refusals in `verify` and auto-merge are unconditional, since they only tighten. `partialBody` defangs markers and quiets mentions, as the block comment does.
-   Task 12: hints mode matches hints as whole words, case-insensitively (`biOS` is not `iOS`); the tick used to apply that rule by reading. QA cases are recognised by the formats `skills/qa/SKILL.md` names (`.yaml` Maestro flows with `appId`/`launchApp`, `.spec.ts` Playwright); api and worker cases give no signal. Cases normally do not exist yet when the environment starts, so signal 1 mostly applies on a resume.

## Slice 11: skipped and why

-   Nothing was skipped. No task as built loosens enforcement by default: the one relaxation (a criteria file standing in for the description's criteria, and a criteria researcher writing `criteria.md`) exists only once the owner sets `tasks.missingCriteria` to `propose` or `assume`, and is narrow and tested.

## Slice 11: review fixes

-   Guard (tightening): `tasks.mjs` writes (`set-state`, `comment`, `status`, `label`, `link`, `block`, `unblock`, `create`, `init`; `unblock` was not refused before), `report.mjs publish` and the new `partial-pr.mjs open` are factory writers, so node options, `--`, an environment prefix, `bash -c`, `dev-factory tasks` and a script named at run time followed by a write are all refused to factory agents; reads (`list`, `get`, `comments`, `people`) and `report.mjs build` stay allowed. `tasks.mjs assumed` is not in the read list, so agents are refused it too. `criteria.md` is refused to every role but a criteria researcher (Edit and Write tools; a shell redirect into it is not specially caught).
-   Lane: hints match with a hyphen around them or for their space (`iOS-only`, `Android-specific`, `mobile-app`) in both modes; on a fresh run, paths the text names decide only `device` (all under `mobile.appDir`), never `web`.
-   Re-claim: the tick deletes a stale `criteria.md` before dispatching the criteria researcher, unless the task carries the confirm label (then the file is reused and no researcher runs). `tasks.mjs assumed --except KEY --pass N` counts the open confirm-labelled tasks for the cap, leaving the claimed task out; `--pass` (tasks sent to a criteria researcher this pass) makes `caps.maxAssumed` bound a pass's researchers in `propose` mode too. `run-context.mjs write` keeps each decision once. `parseCriteria` keeps at most 20 items, each at most 480 characters, and `qa.mjs ticket criteria` prints the decisions to record, so the 500-character limit never throws.
-   `partial-pr.mjs` takes `--summary-file` and `--reason-file`, and `open` runs `gh pr create --draft` with `execFile` (title and body from files), retries without a missing label and exits 1 with the reason otherwise.
-   Nits: section 0's confirm-label listing is gated on `tasks.missingCriteria` like the preflight; the docs and the tick say the `[WIP]` and partial-label refusals hold whatever `blocked.publishPartial` says; the builder gets the assumed criteria as a fenced `json` data block.
-   Not verified: `partial-pr.mjs open` calls `gh` from inside `node`, which a sandboxed scheduled pass may not let reach GitHub (as `automerge.mjs` needed a sandbox exclusion); if it fails there, the owner adds `node *partial-pr.mjs*` to `sandbox.excludedCommands`.

## Slice 11: not verified

-   No scheduled pass ran: the propose and assume flows, the confirm-label replies, the WIP draft PR (`partial-pr.mjs open` against a real repository) and the lane step were checked only by the wording tests in `test/commands.test.mjs`.
-   That a builder's ship phase finds and retitles an existing WIP PR rather than failing on a second `gh pr create`.
-   That an answered confirm-labelled task is not picked up twice: it relies on the factory writing a comment after the reply (`answer received`), as questions do.
-   `guard.test.mjs` still has its one known failure (`a factory agent runs run-context.mjs in no form at all`).

## Slice 12: what was built

Phase 3a is complete: slices 10, 11 and 12 (tasks 1 to 16) are built, each on its own local branch, all unreviewed.

Every new behaviour is behind a setting that defaults off (`scheduler.wake`, `review.fixFailedChecks`, `tasks.stackOnAnyPr`); with those, each changed path is the old one, and tests say so (the workflow and plist render as before, a failing check starts nothing, only the `[KEY]` title suffix finds a PR).

-   Task 13: `scripts/wake.mjs` (`shouldWake`, `wakeFile`; CLI `touch` and `filter --event --event-file`, exit 0 or 20), `dev-factory wake`, `scheduler.wake` (`DF_SCHEDULER_WAKE`) in the four settings places, `AGENTS.md` test list. A comment or review with a `[dev-factory]` marker line (read by `markerOf`), an unfinished or passing check suite and an unknown event do not wake; a defanged marker a person quotes does. `touch` says when the setting is off; nothing deletes the wake file.
-   Task 14 (templates only): `templates/dev-factory-tick.yml` has three placeholder lines (`__WAKE_EVENTS__`, `__WAKE_IF__`, `__WAKE_REF__`); `renderWorkflow(..., { wake })` fills them from `scheduler.wake` or removes the lines, so the off workflow is the old one (tested against the template). `launchd/tick.plist.template` has `__WATCH__`; `install.sh` renders `WatchPaths` on `<job state>/wake` for the tick job only, or deletes the line. Nothing was installed, loaded or run with `launchctl` on this machine; the tests run `install.sh` in the existing fixture with stubbed `launchctl`, `claude` and `plutil`, and lint the result with the real `plutil -lint` (read-only).
-   Task 15: `checksOf(rollup)` and `prStateFor` reading `statusCheckRollup` (`checks`); `prNeedsAction` answers `ci` with `fixFailedChecks`, last, only when no check is pending; `decide` adds `ci|key|head` rows and remembers each failing head a clean session looked at (`ciHeads` in `frontier.json`, written with the pending fingerprint), so one head never starts a second pass, even after `caps.frontierRepeatHours`. `scripts/ci-logs.mjs` (`failingRuns`, `excerpt`; CLI `runs --rollup-file`, `excerpt --log-file ... --out`), `review.fixFailedChecks` (`DF_FIX_FAILED_CHECKS`) and `caps.maxCiFixRounds` (2, positive, `DF_MAX_CI_FIX_ROUNDS`), `tick.md` (a Failing checks bullet: one fix pass per head via `fix started reason=ci`, `ci fix round=<n>`, a block at the cap, the excerpt passed as data; "CI is not a request" now says unless the setting is on).
-   Task 16: `matchesTask(pr, key)` (exported from `frontier.mjs`), `prStateFor(..., { anyPr })` (only when no open `[KEY]` PR exists: open, non-fork PRs, marked `own: false`), `stackSettings` returns `anyPr` (true only with `tasks.unblockOnPr`), `planStack({ anyPr })` accepts any non-done blocker with an open PR on origin, `stack.mjs plan` reads the setting, `tasks.stackOnAnyPr` (`DF_STACK_ON_ANY_PR`) refused by validation without `tasks.unblockOnPr`, `tick.md` stacking paragraph, reference. Version 0.40.0.

## Slice 12: deviations

-   Task 14: the workflow also checks out the default branch for every event (`ref: ${{ github.event.repository.default_branch }}`, the third placeholder), because a `pull_request` event would otherwise run the pass on the PR's merge commit; and its `if` skips a pull request or review from a fork, which runs without the secrets. The GitHub expression skips a comment holding `[dev-factory]` anywhere, coarser than `shouldWake` (a line of its own); such a comment waits for the interval.
-   Task 15: `settings.factory.json` was not changed. The plan added `node *ci-logs.mjs*` to `sandbox.excludedCommands`; instead `ci-logs.mjs` runs no `gh` (it reads log files) and the tick reads the logs with `gh run view <id> --log-failed`, which `gh *` already lets out of the sandbox. Adding the exclusion would only have loosened the sandbox. A test checks the script spawns nothing and is not excluded. The CLI is `runs` plus `excerpt --log-file` rather than `excerpt --pr N`. Beyond the plan, the preflight remembers tried heads (`ciHeads`) so a head is never started twice, not only within the window.
-   Task 16: `stack.mjs plan` has no `--any-pr` flag: the setting decides, so a command line cannot turn it on without the owner's setting. Beyond the plan (tightening): `stack.mjs sync` and `retarget` refuse a ref that is the checked-out branch itself, and `retarget` reads the PR first and refuses unless its head is the checked-out branch and its body carries the stack note (`retargetable`). In `decide`, `anyPr` reaches `prStateFor` only for a blocker's PR (`stackOnAnyPr` in the options, renamed so a task's own PR read never gets it), so a fix, conflict, CI or auto-merge step never finds a person's PR.

## Slice 12: review fixes

-   Workflow (wake on): `pull_request` and `pull_request_review` are no longer triggers (they run on the PR merge ref, where the cached state would go backwards; a PR change is seen on the interval). `workflow_run` (`completed`) is added for the CI workflows a new `scheduler.wakeWorkflows` list names (empty by default, never `dev-factory tick`), since `check_suite` is not sent for Actions' own suites. The commit identity falls back to the repository owner, never `github.actor`. The job `if` and `shouldWake` skip comments whose `author_association` is not `OWNER`, `MEMBER` or `COLLABORATOR`; `shouldWake` reads `workflow_run` too. `actions: read` is granted with wake or `review.fixFailedChecks`. With both off the workflow is unchanged.
-   Preflight: a `ci` answer no longer skips the ticket fix-request read. `prNeedsAction` answers nothing for a PR marked `own: false`. The wider match needs `[KEY]` in the title or a closing keyword in the body (no branch or bare mention), refuses a title ending in another `[KEY]`, and two or more matches make the task wait with both PRs named. A blocker still `ready` is not stacked on with `stackOnAnyPr` (the factory would claim it itself). The open-PR list is read once per preflight (and once per `stack.mjs plan`).
-   `ci-logs.mjs` cuts the excerpt to its last 8 KB and the CLI writes it in a fence longer than any backtick run in it.

## Slice 12: skipped and why

-   Nothing was skipped. Auto-merge was not given a title check: a person's PR has no QA record at its head, so `automerge-lib` already refuses it (`QA has not passed at this commit`), and a title rule would have broken the many tests whose PRs carry no title.

## Slice 12: not verified

-   No real workflow run: whether GitHub accepts the rendered `if` (folded `${{ }}` expression), whether `check_suite` fires for the repository's CI (GitHub does not send it for suites GitHub Actions created, so only another CI service's failures wake the workflow), and whether the factory's own comments, made with the owner's token, are skipped in practice.
-   No real launchd run: `WatchPaths` firing on `dev-factory wake touch`, and a wake while a pass holds the lock (expected: `tick.sh` exits 75 and the interval picks it up).
-   `gh webhook forward` (needs repository admin and the extension), documented as unverified.
-   No scheduled pass ran the Failing checks bullet: `gh run view --log-failed` output shape (the excerpt groups `job<TAB>step<TAB>time text` lines and keeps other lines under the file name), the round count from the phase history, and the builder's handling of the excerpt.
-   No real person's PR was stacked on: `gh pr list --state open --limit 100` misses an older PR in a repository with more than 100 open PRs (the blocker then waits); readStack of a person's PR whose body happens to hold a stack-note line.
-   Test notes: `cloud.test.mjs` fails one test in this linked worktree (`the worktree folder is configurable...`: it expects the folder beside this checkout, `worktree.mjs` resolves the main repository's), which no change here touches; `guard.test.mjs` still has its one known failure.

## Slice 13: what was built

Phases 1, 2 and 3a were merged to `main` (0.40.0) and `main` was merged into `feat/review-depth` before task 4. The peer step is behind `review.peer.enabled` (default false): with it off, `review status`, `verify`, the stop gate, the guard and the tick take the old paths, and tests say so. The ledger, the repeated-QA-failure refusal and the repeated-finding flag are not behind the setting; they only tighten or flag.

-   Task 1: `review.peer` (`enabled`, `promptsFrom`) in `config.json`, `config.mjs`, `settings/options.json` and the reference; `scripts/peer-lib.mjs` (`PEER_STAGES`, `peerPrompts`: a `promptsFrom` folder must resolve inside the repository, links included, and hold `find.md`, `verify.md`, `recheck.md`; CLI `prompts --worktree`); the plugin's own prompts in `skills/review/peer/`.
-   Task 2: `qa.mjs review stage --stage find|verify` (written once per commit, at HEAD, on a clean tree; verify needs find; confirmed is a boolean and runs a list of run ids) and `review run -- <program> <args>`: no shell (one word is split only when it holds no shell syntax), the claim passes the guard's own `evaluate` as a reviewer, runs in its own process group killed at 540 s or on a signal, and logs `{id, stage, command, exitCode, ms, timedOut, bytes, sha256, redactions}` in `<head>-runs.json` with a redacted 8 KB tail beside it.
-   Task 3: `review record --axis peer` only at stage `recheck`, after both stage files and with spec, standards and triggered axes clean; a confirmed finding must cite runs in that head's log, else it is kept as unconfirmed. Peer `counts` count confirmed findings only, with `unconfirmed` beside them. `review skip --axis peer --reason` (20 characters at least, only the peer axis, never over a record). `verify` requires a peer record (or the scheduler's skip with a reason) only when the setting is on.
-   Task 4: the guard refuses `review skip` to every factory role and refuses a `review run` claim a reviewer could not run itself (`reviewerMayRun`); the stop gate finishes the find and verify stages on their stage files; `handoff.mjs` waits on `peer:find` and `peer:verify`.
-   Task 5: `tick.md` sub-step 2b (gated on `config.mjs get review.peer.enabled`), the reviewer agent's peer step, the review skill and the reference.
-   Task 6: a Test quality (standards step) checklist in `skills/review/SKILL.md` (a test that mocks the unit under test, or would pass with the change reverted, is High), named by the reviewer agent.
-   Task 7: the review ledger, `<state folder>/review-ledger.jsonl`: every `review record` and `review skip` appends `{worktree, file, sha256, at}` before writing the file; `verify --require-review` checks every record it relies on (a carried one under its own name).
-   Task 8: `failureFingerprint`; a failed case stores it; the fail that makes a fingerprint's third run is stored and then exits 4 with `QA failure repeats`, and `start` refuses while one stands; a factory block in `tick.md`; `qaFingerprints` in the ticket record.
-   Task 9: `findingFingerprint` (axis, file, severity, normalised note); `review record` marks `repeatOf` (the round first raised); `review status` counts `repeated`; the fix dispatch names them; `reviewRepeats` in the ticket record. Version 0.41.0.

## Slice 13: review fixes

An independent review found these; each was fixed test-first.

-   A peer skip with its options first (`qa.mjs review --worktree W --axis peer ... skip`) passed the guard, which read only the word after `review`. The guard now reads the command words as qa.mjs parses them (for `skip` and for `review run` claims), and `qa.mjs review skip` is refused while run.json names a role; the tick writes `role`, `axis` and `stage` null before it records a skip.
-   The repeated-QA-failure refusal wedged a resumed ticket. run.json gains `qaSince` (written by the tick's resume step and by `worktree.mjs add` when it clears a `blocked.json`); only QA runs started after it count.
-   The ledger depended on `DF_STATE_DIR`, which a pass sets and a terminal does not. It is now the repository's own state folder however qa.mjs is run (`runtime.sh df_state_dir` from the worktree's main repository; a pin to the machine folder is dropped, as `tick.sh` does).
-   The migration rule trusted a committer time, which can be set by hand; it now closes 14 days after the ledger began.
-   The verify prompt and the reviewer give the Bash tool `timeout` 600000 for `review run`; the reference says a killed tool call leaves the run's process group behind.
-   A claim run that left files made every later stage fail on a dirty tree; what a run leaves is now put back (`restored` in its log entry).
-   The peer stage files and run log are hashed into the ledger, and the re-check record checks them.
-   Not changed: digit runs still collapse to one `#` in a QA fingerprint, as the plan says; the reference now says so.

## Slice 13: migration rules

-   Ledger: the ledger (one per repository) begins at its first line (the first `review record`, `review skip` or `verify` of this version, which writes a `since` line if there is none), and the rule below holds only for 14 days after that. A record with no line is accepted when its own `at` and its commit's committer time both fall before that moment, so a task reviewed before the upgrade is not stopped; a record for a commit made after it needs its line. A line with the same file name and hash clears a record from any worktree, so a re-created or moved worktree keeps its records. A record edited after recording fails as `changed`; recording again at the same commit puts it right.
-   QA fingerprints: failures recorded before fingerprints existed carry none and are not counted; a resume (`qaSince`) starts the count again.
-   Repeated findings: records without `round` or `findings` are skipped; only flags.

## Slice 13: deviations

-   Peer `counts` hold confirmed findings only (the plan had `counts.confirmedBlocking`), so every existing reader of `counts` (blocking, the learnings rule, the run record, the report) treats an unconfirmed claim as non-blocking without change.
-   The stage files are in `review/peer/`, so readers that list `review/*.json` ignore them; the run tail is a file of its own, not inline in the log.
-   `review run` times out at 540 s, not 600 s, so it ends before the 10-minute Bash tool limit kills the reviewer's call.
-   The ledger's missing-line message says `not in the review ledger ... predates the review ledger or was written by hand; run the review again`. The ledger line is written before the file, and a ledger that cannot be written refuses the record.
-   The repeated-QA-failure limit is 3 runs of the same fingerprint, independent of `caps.maxQaFixAttempts`, and not a setting.

## Slice 13: skipped and why

-   Nothing was skipped. Not done (narrowed): `qa.mjs review skip` has no role check of its own (the guard is the barrier, as for the other scheduler-only commands); the ledger carries no signature, because a key would sit in the same state folder the ledger does.

## Slice 13: not verified

-   No real pass ran with `review.peer.enabled` on: the three dispatches, the reviewer actually running claims through `review run` under the pass sandbox, and the cost and duration of the extra step.
-   That the pass sandbox lets `qa.mjs` append to the ledger in the state folder (`factory-settings.mjs` adds the state folder to the sandbox's `allowWrite`; not run under a real sandbox). A job that pins `DF_STATE_DIR` to a folder of its own other than the repository's still has a ledger of its own.
-   `review run`'s group kill with a claim that starts its own process group or daemon (it escapes the kill).
-   Fingerprint normalisation on real assertions (both fingerprints match by text, so a reworded failure or note is new).
-   Test notes: the known `guard.test.mjs` and `cloud.test.mjs` failures remain.

## Slice 14: design calls made

Slice 14 (garbage collection and disk check and the long tail in the phase 3b plan) was a backlog awaiting the owner's design calls. Those calls are now made in `docs/superpowers/specs/2026-12-03-slice-14-backlog-decisions.md`, and the items are being built on `feat/stack-rebase`, `feat/ops-backlog` and `feat/qa-backlog`.
