# Phase 3 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-02-phase-3a-guard-autonomy-events.md` and `docs/superpowers/plans/2026-12-02-phase-3b-review-depth-and-backlog.md` (the plans) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Rules the owner set

-   Slice 10 edits the files that enforce the factory's limits. It is made in an interactive session on the owner's behalf and is not merged without the owner's review. Every change there only tightens; a change that would loosen anything, or block the scheduler, the owner's sessions or a passing guard test, is not made and is recorded below.
-   Commit locally, one commit per task, files named explicitly (never `git add -A`). Nothing is pushed or merged unless the owner asks.
-   Do not run the whole test suite (`test/e2e-env.test.mjs` hangs here). Run the focused files, `bash scripts/lint-vocabulary.sh`, Prettier 3.2.5 on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker.
-   Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Branch layout

Versions were renumbered: phase 1 ends at 0.33.0 and phase 2 takes 0.34.0 to 0.37.0, so the plan's version numbers are behind; follow this table.

| Slice                    | Branch                                   | Version | State                                  |
| ------------------------ | ---------------------------------------- | ------- | -------------------------------------- |
| 10 guard hardening       | `feat/guard-hardening` (cut from `main`) | 0.38.0  | Done, local, unreviewed (tasks 1 to 7) |
| 11 autonomy              | not started                              | 0.39.0  | Waits on phase 2 slice 6 (Tasks 9, 11) |
| 12 events and unblocking | not started                              | 0.40.0  | Not started                            |
| 13 (phase 3b)            | not started                              | 0.41.0  | Not started                            |
| 14 (phase 3b)            | not started                              | 0.42.0+ | Not started                            |

`feat/guard-hardening` was cut from `main` at 0.33.0 (phase 1 merged) and does not contain phase 2, which is on its own unmerged branches; nothing in slice 10 depends on it.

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

## Slice 10: skipped and why

-   Nothing was skipped. No task as built loosens a rule; the narrowings above keep the scheduler, the owner's sessions and the passing guard tests working.

## Slice 10: not verified

-   A real scheduled pass: whether any live agent prompt uses a form now refused (the prompts in `agents/` and `skills/` were read: the builder's `git -C`, `docker compose -p <project>` and the ship skill's `stack.mjs note` stay allowed).
-   That `CLAUDE_PLUGIN_ROOT` in a hook's environment names the plugin folder when loaded with `--plugin-dir`; the guard's own location is checked too, so either suffices.
-   `guard.test.mjs` still has its one failure from `main` (`a factory agent runs run-context.mjs in no form at all`, a `node -e` case); it is unrelated and was left.
