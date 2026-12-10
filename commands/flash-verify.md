---
description: Flash a task's build to a dev board of the bench with the factory-flasher agent and check that it boots, with a verdict and a log path (usage /dev-factory:flash-verify TASK-12 [--app <dir>])
argument-hint: '<TASK-KEY> [--app <dir>]'
---

Flash the build of task $ARGUMENTS to a board of the bench and check that the firmware boots to `app_main`, in this session, visibly. Nothing is recorded in QA: this is a smoke test of the build on hardware. Only the `factory-flasher` agent touches the board; do not run `esptool`, a monitor or anything that opens a serial port yourself.

Every agent you dispatch with the Agent tool runs with the model and effort the settings name for its role: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" agent flasher`, which prints `{"model","effort"}`, and pass both as the tool's `model` and `effort`. When it exits non-zero the setting is invalid: stop, show its message, and never dispatch without `model` and `effort`.

1. Steps 1 and 2 of `commands/hil-test.md`: a `hil` repository, the task's worktree with an ESP-IDF build, and a board this worktree holds (`e2e-env.sh verify`, else `up`; exit 75 means none is free).
2. Read the run's current `role` from `<worktree>/.dev-factory/run.json` (none means `builder`) and `verdicts` from `node "${CLAUDE_PLUGIN_ROOT}/scripts/flasher.mjs" status --worktree <worktree>`. Write `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-context.mjs" write --worktree <absolute worktree path> --json '{"key":"<KEY>","role":"flasher","hilBefore":<verdicts>}'`, then dispatch the `factory-flasher` agent with the key, the absolute worktree path, the mode `flash` and `--app` (`.` when not given).
3. Wait with `node "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.mjs" wait --for <worktree>=hil:<verdicts>`, issued again while it prints `STILL_WAITING`.
4. Report `last` from `node "${CLAUDE_PLUGIN_ROOT}/scripts/flasher.mjs" status --worktree <worktree>`: the verdict (`pass`: it booted; `fail`: a panic, a reset loop or no `app_main` within 30 seconds; `timeout`; `infra_error`: the bench, say which), the summary and the log path. Never paste the whole log.
5. Put the run back as step 6 of `commands/hil-test.md` says.
