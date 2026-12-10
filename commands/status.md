---
description: Show the dev-factory frontier, in-flight issues, open factory PRs and environment state
---

Report, read-only. Read `skills/task-source/SKILL.md` and the file for the active source (`node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get tasks.source`) first.

0. Usage: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/usage.mjs" report --json` and print what it returns as compact tables. When it fails or prints no JSON, print one line, `Usage: unavailable (<msg>)` with the error in place of `<msg>`, and go on: do not stop the rest of the report for it. The fields:
    - Windows: one row each for `5h` and `week` from `snapshot.fiveHour` and `snapshot.week`: used percent (`pct`), the factory cap (`caps.cap5h`, `caps.capWeek`), the headroom (the cap minus the used percent, never below 0) and when it resets (local time; the weekday as well for the week). When `state` is `stale` or `unknown`, say so and give the reason (`snapshot.error`, or no rate limits). List each of `ignoredScoped` (model-scoped weekly limits of a model the factory does not run, which the gate leaves out) with its label and percent. When `snapshot.throttle.status` is `rejected` and `resetsAt` is in the future, say the account is throttled until then.
    - Pacing: `mode`, `share` (the factory's percent of each limit), `slots` (new tasks that may start now), the snapshot's age (minutes since `snapshot.fetchedAt`) and source (`snapshot.source`, `get_usage`, or `stale` or `unknown` when `state` says so) and `perTask` (the percent of the 5-hour window and of the week one task uses; `learned: false` means a starting estimate).
    - Consumption: a table of `byRepo`, one row per repository, with cost-equivalent USD, tokens and task count for `last5h`, `last24h` and `last7d`.
    - In flight: each of `inFlight` with the cost and turns so far per role.
    - Top tasks: the first 5 of `top`, with cost, turns, duration, `reviewRounds` and `qaAttempts` (`-` for null).
    - Spend by phase: a table of `byPhase.phases` (`phase`, cost, tokens, `agents`), then, when `byPhase.builderSplit.records` is above 0, one line with its `implement` and `qa` cost and tokens.
    - End with the `note` line ("Scheduled passes only; interactive builds are not counted.").
1. Frontier: LIST `ready`, with each task's blockers and whether they are done.
2. In flight: LIST `inProgress`, `inReview` and `reviewed`. Flag any `inProgress` task older than `caps.stallMinutes` as a stray, and any task carrying `tasks.blockedLabel` with its last comment.
3. Open factory PRs: `node "${CLAUDE_PLUGIN_ROOT}/scripts/open-prs.mjs"` for the count against the cap (only PRs carrying the key of an in-flight task), then `gh pr list --state open --json number,title,headRefName,isDraft` for the list.
4. Environments (only when `environment.type` is `compose`, `idf`, `pio`, `qemu`, `wokwi` or `hil`): `docker compose ls -a | grep '^df-'` and `ls ~/.dev-factory/live 2>/dev/null`; ports lock: `ls ~/.dev-factory/ports.lock 2>/dev/null`. For `wokwi`, also `node "${CLAUDE_PLUGIN_ROOT}/scripts/wokwi-run.mjs" minutes` and print its line: the Wokwi minutes of the last 30 days against `environment.wokwi.monthlyMinutes`, flagged when near or past it. For `hil`, also `node "${CLAUDE_PLUGIN_ROOT}/scripts/boards.mjs" list` and print it: each board of the bench and the task holding it, or free.
5. Last tick: tail `~/Library/Logs/dev-factory-tick.log`.

Print one compact table per section.
