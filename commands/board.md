---
description: Show the hardware bench - every registered dev board, which task holds it and how many are free (usage /dev-factory:board [--chip <chip>])
argument-hint: '[--chip <chip>]'
---

Show the bench of this machine, read-only. Change nothing: a board is registered and removed by a person with `dev-factory boards add` and `remove`, and claimed and given back only by `e2e-env.sh` and `dev-factory cleanup`.

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/boards.mjs" list --json`. Print one table row per board: id, label (`role`), chip, USB serial, port, the projects it is lent to (all when none), and who holds it now (`heldBy`: the task key and worktree) or `free`. An empty list means no board is registered: say so, and that `dev-factory boards add --id <id> --chip <chip> --usb-serial <serial> --never-provisioned` registers one (only a board that was never security-provisioned).
2. Free boards: `node "${CLAUDE_PLUGIN_ROOT}/scripts/boards.mjs" free --json` with `$ARGUMENTS` (for example `--chip esp32s3`; add `--board <label>` and `--project <name>` when the person names them) prints `{matching, free}`: how many registered boards match and how many no live run holds. A hil repository starts at most that many tasks at once.
3. When this repository's `environment.type` is `hil` (`node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get environment.type`), also name its `environment.hil.chip` and `environment.hil.board`, and for each worktree of an in-flight task (`node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" path --key <KEY>`) the last walk on its board: `node "${CLAUDE_PLUGIN_ROOT}/scripts/flasher.mjs" status --worktree <worktree>` (`last.verdict`, `last.log`, and `infraErrors` against `maxInfraErrors`).
