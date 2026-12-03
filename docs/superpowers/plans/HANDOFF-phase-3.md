# Phase 3 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-02-phase-3a-guard-autonomy-events.md` and `docs/superpowers/plans/2026-12-02-phase-3b-review-depth-and-backlog.md` (the plans) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Rules the owner set

-   Slice 10 edits the files that enforce the factory's limits. It is made in an interactive session on the owner's behalf and is not merged without the owner's review. Every change there only tightens; a change that would loosen anything, or block the scheduler, the owner's sessions or a passing guard test, is not made and is recorded below.
-   Commit locally, one commit per task, files named explicitly (never `git add -A`). Nothing is pushed or merged unless the owner asks.
-   Do not run the whole test suite (`test/e2e-env.test.mjs` hangs here). Run the focused files, `bash scripts/lint-vocabulary.sh`, Prettier 3.2.5 on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker.
-   Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Branch layout

Versions were renumbered: phase 1 ends at 0.33.0 and phase 2 takes 0.34.0 to 0.37.0, so the plan's version numbers are behind; follow this table.

| Slice                    | Branch                                           | Version | State                                   |
| ------------------------ | ------------------------------------------------ | ------- | --------------------------------------- |
| 10 guard hardening       | `feat/guard-hardening` (cut from `main`)         | 0.38.0  | Done, local, unreviewed (tasks 1 to 7)  |
| 11 autonomy              | `feat/autonomy` (cut from 10, phase 2 merged in) | 0.39.0  | Done, local, unreviewed (tasks 8 to 12) |
| 12 events and unblocking | not started                                      | 0.40.0  | Not started                             |
| 13 (phase 3b)            | not started                                      | 0.41.0  | Not started                             |
| 14 (phase 3b)            | not started                                      | 0.42.0+ | Not started                             |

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
