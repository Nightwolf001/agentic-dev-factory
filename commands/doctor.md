---
description: Check this machine and the dev-factory configuration, and explain every failure
---

Run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.sh"` and `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" validate`. Show the model and effort lines (one per operation, with where each value comes from) as a table. Report each `FAIL` and `warn` line with the exact command that fixes it (docs/reference/scheduling.md, Set up for unattended passes, has them): missing plugin, missing `.env.local`, stale login, Docker down, `/etc/hosts` entries, simulator runtime. Then check that `~/.dev-factory/.env.local` is not tracked by git and that `~/.dev-factory` has no stale `tick.lock` or `ports.lock` (a lock whose pid is not alive). Do not change anything; print a short checklist.
