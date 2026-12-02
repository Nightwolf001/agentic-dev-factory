# Usage-aware scheduling and per-task consumption — design

Date: 2026-12-02. Status: approach A and the open questions decided by the owner; design awaiting approval.

## Intent and why

The factory runs on the owner's Claude **subscription** (Max), not an API key. Its only spending control today is `caps.maxBudgetUsd` (default 40), passed to `claude -p --max-budget-usd` per pass. That number is an API-price estimate and says nothing about the limits that actually stop work on a subscription: the **5-hour session window** and the **weekly** limits. All runs share those limits, whether they are the factory's passes in every repository, the owner's interactive Claude Code and the other Claude apps. Today the factory can use up the window and throttle the owner mid-session. It can also sit at `maxConcurrent` while the window is nearly empty, and nobody can see what a task cost.

The owner wants:

1. **The factory may use 85% of each limit. 15% is always left for the owner.**
2. **Scheduling driven by the real allowance:** whether to start a pass, and how many tasks to run in parallel, follow how much of the 85% is left. The dollar cap is no longer the control.
3. **Two pacing modes:** `standard` (the default) spends the allowance as tasks come in. `even` spreads the weekly allowance across the week until the reset.
4. **Per-task consumption logs:** what each task consumed, per role.
5. **Usage in `/dev-factory:status`.**

## Findings this design rests on

All verified on Claude Code 2.1.334 unless marked otherwise.

-   **`get_usage` control request.** Start `claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence`, write `{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true}}` to its stdin, read the `control_response`, then kill the process. It makes no model call and returns the same data as `/usage`:

    -   `subscription_type` and `rate_limits_available`;
    -   `rate_limits.five_hour` and `rate_limits.seven_day`, each with `utilization` (0–100), `utilization_precise` and `resets_at` (ISO);
    -   `limits[]`, one row per limit with `kind` (`session`, `weekly_all`, `weekly_scoped`), `percent`, `severity`, `resets_at` and `is_active`;
    -   `model_scoped[]` and `seven_day_breakdown`.

    Its catches:

    -   The binary marks it **experimental**, so the response shape may change.
    -   It runs the user-level SessionStart hooks.
    -   `--bare` cannot be used, because bare mode does not read the subscription login.

    A probe script exists at `docs/investigations/2026-12-02-get-usage-probe.mjs` (a throwaway probe; port it properly).

-   **The `result` message of `claude -p --output-format json|stream-json`** carries:

    -   `num_turns`, `duration_ms`, `duration_api_ms` and `total_cost_usd` (an API-price estimate, a "cost-equivalent" on a subscription);
    -   `modelUsage[model]`, with `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens` and `costUSD`.

    `modelUsage` and `total_cost_usd` **include subagents**. They are totals for the whole session, not split by subagent. The result carries no rate-limit fields.

-   **`rate_limit_event` stream-json message.** The binary's schema defines it as `{rate_limit_info:{status: allowed|allowed_warning|rejected, resetsAt, rateLimitType, utilization, unifiedWindows…}}`. It is emitted when rate-limit info changes. **Unverified:** whether it actually appears in a `-p` stream.
-   **Scheduled passes keep no transcripts.** `tick.sh` and `improve.sh` run with `--no-session-persistence`, so tools that read transcripts, such as ccusage, see nothing from them.
-   **The factory already knows which subagent belongs to which task:** `<state>/agents/<agentId>.json` holds `{worktree, role, at}`, and the worktree name is the task key.
-   **`runs.jsonl` records:**
    -   `pass` records carry `costUsd`, `turns`, `durationMs` and `wallMs` from `last-pass.json` (via `run-record.mjs pass`).
    -   `ticket` records have `costUsd` and `durationS`, which are always `null` today.
    -   Recent sa-weddings passes cost $22–32 cost-equivalent, with about 210 turns and about 1 hour each.
-   **Four repositories share one subscription.** Each has its own state folder (`~/.dev-factory/<repo>-<hash>/`) and its own scheduler. Usage is account-wide.
-   **Terms:** Anthropic says advertised subscription limits assume "ordinary, individual usage", and that headless runs on the login draw on the same limits (code.claude.com/docs/en/legal-and-compliance; support article 15036540). The 15% reserve protects the owner's own work. It does not change that position, and the docs say so plainly.

## Goals

-   **Gate before starting:** a scheduled pass starts only when the factory's share has room.
-   **Size parallel runs from headroom:** before each claim or resume, the tick sets the concurrency slots from the remaining headroom, never above `caps.maxConcurrent`.
-   **Machine-wide:** the reserve holds across all repositories on the machine.
-   **Two pacing modes,** `standard` (default) and `even`, set in config.
-   **Per-task ledger:** a record per task and per role of tokens (by model and cache type), cost-equivalent, turns and duration. The ticket record's `costUsd` and `durationS` are filled in.
-   **Visible state:** `/dev-factory:status` and `dev-factory doctor` show current usage, the mode, the reserve, the slots available now, and consumption per task and per repository.
-   **Throttling as a safety net:** a throttling signal (`rate_limit_event` `rejected` or `allowed_warning`, or a usage-limit error result) defers new work until the reported reset.

## Non-goals

-   Exact cost accounting. Numbers are cost-equivalents and tokens, not a bill.
-   Predicting the owner's own usage. The reserve is a fixed share, not a forecast.
-   Changing what a task does, or how the builder, reviewer and other roles work.
-   API-key or Console billing support (a possible later addition).

## Anti-goals: these count as failure even if everything else works

-   **No unofficial endpoint and no token extraction.** Never call `/api/oauth/usage`, and never read the OAuth token from the Keychain or `~/.claude/.credentials.json`. Usage comes only through the official `claude` binary.
-   **No killing tasks halfway.** A running task always finishes its current phase. The gate only controls starts and resumes.
-   **No polling storm.** There is at most one `get_usage` call per poll interval across the whole machine, however many repositories run.
-   **No guessing when blind.** If usage can't be read, the factory runs one task at a time. It never runs at full concurrency.
-   **Nothing that breaks if `get_usage` goes away.** If the call disappears or changes shape, the factory falls back to one task at a time with a warning. It does not crash the scheduler.

## Constraints

-   **Node scripts with no dependencies,** like the rest of `scripts/`. Tests run with `node --test test/*.test.mjs`. AGENTS.md requires tests for `config.mjs` changes and describes the steps for adding a setting:
    -   add the default to `config.json`;
    -   add the setting to the options file the settings page reads;
    -   document it in `docs/reference.md`.
-   **New read-only `config.mjs`/script subcommands** that agents may run must be added to `CONFIG_READS` (or the matching allowlist) in `scripts/guard-lib.mjs`.
-   **Sandbox:**
    -   `get_usage` spawns `claude`, so it runs from `tick.sh`/`improve.sh` or doctor, outside the agent sandbox, never from inside an agent.
    -   Agents only **read** the cached snapshot.
    -   `factory-settings.mjs` must let the read command run.
-   **Hooks:** the `get_usage` probe must run with user hooks disabled. Pass `--settings` with hooks off and verify it. If hooks can't be disabled, the probe still works, but doctor reports the side effect.
-   **The improver agent may not edit `config.json` or the guard files,** so this change is built in an interactive session. Its PR is opened as a draft, like every factory PR.
-   **Consumers stay on 0.26.1** until a release ships this.

## Approaches considered

|       | Approach                                                                                                                                                  | Trade-off                                                                                                                                                   | Verdict                         |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **A** | Built-in usage gate: a machine-wide `get_usage` poller and cache, a gate in `tick.sh` and the tick, a per-task ledger from stream-json, and status output | Uses the real numbers, so it is the only option that can enforce 85%. Depends on an experimental call, and falls back to one task at a time. The most work. | **Chosen by the owner**         |
| B     | Shell out to ccusage (`blocks --json`, `session --json`)                                                                                                  | Less code, but the limit is only estimated from past maximums. It needs the transcripts the factory doesn't keep, and adds an outside dependency.           | Rejected                        |
| C     | React only to throttling signals                                                                                                                          | Simplest, but acts only after the owner is already throttled, so it can't keep the 15% reserve                                                              | Kept as the safety net inside A |

## Design

### 1. Usage snapshot: `scripts/usage.mjs` (machine-wide)

**Location:** the snapshot lives in the **machine** state folder, `~/.dev-factory/usage.json`, never a per-repo folder. Every repository reads the same file.

**`usage.mjs refresh [--force]`:**

-   If the snapshot is newer than `usage.pollMinutes` (default 3), do nothing.
-   Otherwise, take a machine-wide lock (`~/.dev-factory/usage.lock`, the same stale-lock style as `lock.sh`), run the `get_usage` probe with hooks off and a 20 s timeout, validate the response shape, and write the snapshot atomically (temp file plus rename).
-   On any failure, keep the old snapshot and record `error` and `errorAt` in it.

The snapshot:

```json
{
	"fetchedAt": "ISO",
	"source": "get_usage",
	"subscription": "max",
	"fiveHour": { "pct": 11.0, "resetsAt": "ISO" },
	"week": { "pct": 45.0, "resetsAt": "ISO" },
	"scoped": [{ "kind": "weekly_scoped", "label": "…", "pct": 0, "resetsAt": "ISO" }],
	"activeLimit": "session",
	"throttle": null,
	"error": null,
	"errorAt": null
}
```

-   **`week`** is the `weekly_all` / `seven_day` limit.
-   **`scoped`** holds model-scoped weekly limits. If the model the factory uses has a scoped limit, the gate treats that limit the same way as `week`.
-   **`throttle`** is set by the safety net (section 4): `{status, resetsAt, at}`.

**`usage.mjs read`** prints the snapshot plus a derived `state`:

| `state`   | When                                                         |
| --------- | ------------------------------------------------------------ |
| `fresh`   | The snapshot is younger than 3 × pollMinutes                 |
| `stale`   | Older than that                                              |
| `unknown` | No snapshot, a shape error, or `rate_limits_available` false |

### 2. Policy and gate: `usage.mjs gate --repo <state dir>`

New config settings (defaults in `config.json`):

| Key                         | Default      | Meaning                                                                                                                |
| --------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `usage.enabled`             | `true`       | `false` keeps today's behaviour: the gate always allows `caps.maxConcurrent`                                           |
| `usage.factoryShare`        | `85`         | Percent of each limit the factory may use                                                                              |
| `usage.mode`                | `"standard"` | `standard` or `even`                                                                                                   |
| `usage.pollMinutes`         | `3`          | Minimum interval between `get_usage` calls                                                                             |
| `usage.taskEstimatePct`     | `8`          | Initial estimate of one task's use of the 5-hour window, used until the ledger has learned better (owner can override) |
| `usage.taskEstimateWeekPct` | `1.5`        | The same estimate for the weekly limit                                                                                 |

**Limits the factory may reach.** At time `t`:

-   `cap5h = factoryShare`.
-   `capWeek = factoryShare` in standard mode.
-   `capWeek = factoryShare × elapsed(t)` in even mode, where `elapsed(t) = (t − (week.resetsAt − 7d)) / 7d`, clamped to 0–1. Use the reset date in the snapshot; don't assume a fixed weekday.
-   **Even mode counts total account use, the owner's included** (owner decision). `week.pct` is the whole account. A busy owner early in the week holds the factory back until the pace line catches up. That is intended: spreading the allowance evenly is the point of even mode. There is no minimum daily allowance for the factory.
-   Model-scoped weekly limits use the same formula as `week`.

**Headroom and slots.** The 5-hour and weekly limits are converted to tasks separately, because one task uses a much larger share of the 5-hour window than of the week.

-   `perTask5h` = the learned median of one task's 5-hour % use. `perTaskWeek` = the same for the weekly limit. Both are learned as in section 3. Use `taskEstimatePct` and `taskEstimateWeekPct` until the ledger has at least 5 samples.
-   `fit5h = floor((cap5h − fiveHour.pct) / perTask5h)`. `fitWeek = floor((capWeek − week.pct) / perTaskWeek)`. Each model-scoped weekly limit gives its own `fitScoped`, computed like `fitWeek`.
-   `machineFit = min(fit5h, fitWeek, …fitScoped)`. This is the number of tasks the machine's remaining share can hold.
-   `inFlightMachine` = the tasks with an agent **running right now**, across every repository on the machine. A task waiting for review, for QA in a later pass, or for the next pass does not count. The builder chooses the source (the `agents/` records joined with live claims, or live markers) and documents it, but it must be machine-wide and tested.
-   **`slots` is the number of _new_ tasks this pass may start now:** `slots = max(0, min(machineFit − inFlightMachine, caps.maxConcurrent − inFlightThisRepo))`. Each repository keeps its own `caps.maxConcurrent` as its own ceiling. The machine-wide limit is the usage share, not a second concurrency setting.
-   `tick.md` uses `slots` directly. It does not subtract its own in-flight tasks again, because the gate already did.

**Gate output:** `{start, slots, state, reason, nextCheckAt}`.

| Condition                                                       | `start` | `slots`                                                           | `reason`                                                                  |
| --------------------------------------------------------------- | ------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `state` is `unknown` or `stale`                                 | `true`  | `1` if **no task is in flight anywhere on the machine**, else `0` | `usage unknown` (one task at a time machine-wide, not one per repository) |
| `throttle.status` is `rejected` and `resetsAt` is in the future | `false` | 0                                                                 | Deferred until `resetsAt`                                                 |
| `headroom <= 0`                                                 | `false` | 0                                                                 | `factory share used: 5h 86% / 85%, resets HH:MM`                          |

### 3. Per-task consumption ledger

**Spike first (plan step 1).** Run one small real `-p` session that dispatches one subagent, with `--output-format stream-json --verbose`. Confirm:

-   (a) subagent assistant messages appear in the stream with `parent_tool_use_id` and `message.usage`;
-   (b) the Agent `tool_use` input or result gives the `agentId`, or some other key that joins to `<state>/agents/<agentId>.json`;
-   (c) whether a `rate_limit_event` appears.

Record the result in the plan and in `docs/reference.md`. The spike is a billed run: keep it tiny, and the owner has approved the approach, which includes it.

**Primary path, if (a) and (b) hold:**

-   `tick.sh` (and `improve.sh`) switch from `--output-format json` to `stream-json --verbose`. The stream is written to `<state>/passes/<startedAt>.jsonl`, keeping the last N (default 20).
-   The final `result` line is still written to `last-pass.json`, so `run-record.mjs pass` and `frontier.mjs` keep working.
-   `scripts/usage-ledger.mjs ingest --stream <file> --state <dir>` reads the stream:
    -   It sums `message.usage` per subagent, keyed by `parent_tool_use_id`, then by agentId, then by `{key, role}`. Messages are deduplicated by `message.id`.
    -   Messages without a parent count as `role: "orchestrator"` with key `null`.
    -   Per-model tokens: input, output, cacheRead, cacheWrite.
    -   Cost-equivalent: tokens × a price table in `scripts/model-prices.json`, kept next to the code and covered by a test that its models match the model allowlist from the model-validation change. The per-subagent split is computed this way. The pass total comes from `result.total_cost_usd` and `modelUsage`, and per-subagent sums are reconciled against it: the difference is recorded as `unattributed`, never hidden.
    -   Turns: the count of assistant messages per subagent. Duration: from the first to the last timestamp per subagent.
-   `ingest` appends one `usage` record per `{key, role, agentId}` to `runs.jsonl`:

    ```json
    {
    	"type": "usage",
    	"at": "ISO",
    	"pass": "<startedAt>",
    	"key": "TASK-271",
    	"role": "builder",
    	"agentId": "…",
    	"models": { "claude-opus-…": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } },
    	"costEquivUsd": 0.0,
    	"turns": 0,
    	"durationMs": 0,
    	"usage5hDeltaPct": null
    }
    ```

-   `run-record.mjs ticket` fills `costUsd` and `durationS` by summing the task's `usage` records, and adds `tokens` (the total per type).
-   **Learning `perTask`:**
    -   At pass start and end, `tick.sh` records the snapshot's `fiveHour.pct` in the `pass` record (`usage5hStart`, `usage5hEnd`).
    -   `usage.mjs` estimates "% of the 5-hour window per cost-equivalent dollar" from passes whose start and end fall inside the same 5-hour window. This is noisy, because the owner's own use mixes in, so the median of the last 20 is used.
    -   `perTask` is the median task cost-equivalent multiplied by that ratio. This is an estimate, and status labels it as one.

**Fallback path, if (a) or (b) fails:**

-   The tick prompt (`commands/tick.md`) records each Agent tool result's usage summary (total tokens, tool uses, duration) against `{key, role}` through a new `usage-ledger.mjs record` command, registered in the guard.
-   Tokens are not split per model. Cost-equivalent is the pass total divided across agents in proportion to their tokens.
-   Status marks these figures as approximate.

### 4. Throttling safety net

**While a pass runs:**

-   `usage-ledger.mjs` watches the stream live; the builder chooses how (for example a tail process started by `tick.sh`).
-   On a `rate_limit_event`, or a result or error carrying `rate_limit_info`, it updates the window percentages in `usage.json` when the event carries them.
-   **Only `rejected` sets `throttle`.** The orchestrator's next gate call then returns 0 slots, so no new claims or resumes start. Running agents continue.
-   `allowed_warning` does **not** stop new work. It only refreshes the numbers, and the normal 85% headroom check decides. That way a weekly warning below the factory's share can't freeze it for days.

**After a pass:**

-   If the pass ended on a usage-limit error, `tick.sh` sets `throttle` from the result. Later passes exit early with a "deferred" log line until the reset.

### 5. Where the gate is applied

**Keeping the snapshot fresh during a pass.** A pass can run for about an hour, and the orchestrator's gate calls only read the cache. So `tick.sh` starts a **background refresher** for the life of the pass. It runs `usage.mjs refresh` every `pollMinutes` and is killed in the EXIT trap. `refresh` still takes the machine-wide lock and does nothing when the snapshot is fresh, so however many repositories have passes running, there is still at most one `get_usage` call per interval.

**`tick.sh`**, after the lock is taken and before `claude` starts:

1. Run `usage.mjs refresh`.
2. Run `usage.mjs gate`.
3. If `start` is false:
    - log `usage: deferred (<reason>)`;
    - record a `pass` record with `outcome: "deferred"`;
    - exit 0;
    - leave the frontier untouched.
4. Otherwise export `DF_USAGE_SLOTS=<slots>`.

`improve.sh` does the same, but uses at most 1 slot and requires 2× `perTask` of headroom, because improvement is lower priority than tasks.

**`commands/tick.md`:**

-   Before each claim or resume, the tick runs `node "${CLAUDE_PLUGIN_ROOT}/scripts/usage.mjs" gate` (read-only; it uses the cached snapshot and does not refresh).
-   It uses `slots` (new tasks it may start now) where it computes free slots from `DF_MAX_CONCURRENT` today. It does not subtract its own in-flight tasks a second time.
-   It also stops claiming when the pass's spend reaches 75% of its budget (below).
-   When slots reach 0, it stops claiming and resuming, finishes what is in flight, and ends with `tick: … deferred=<n> (usage)`.

**`caps.maxBudgetUsd` becomes a per-task budget for each pass** (owner decision). Recent passes already cost $22–32 at one task at a time, so a fixed $40 would stop parallel passes partway through, with agents mid-task.

-   `tick.sh` passes `--max-budget-usd` as `caps.maxBudgetUsd × caps.maxConcurrent`. With the default $40, a repository at `maxConcurrent` 4 gets $160 per pass.
-   The tick stops claiming and resuming once the pass's cost-equivalent reaches **75%** of that budget, read from the live stream through `usage-ledger.mjs`. It then finishes what is in flight, so the hard stop is only a runaway guard.
-   The default stays 40. `docs/reference.md` explains that the budget is a runaway guard and the usage gate is the scheduling control.
-   `improve.sh` keeps `caps.maxBudgetUsd` unscaled, since it runs at most 1 slot.

### 6. Status and doctor

`commands/status.md` gets a **Usage** section, which calls `usage.mjs report --json`. It shows:

-   **5-hour and weekly usage:** each with its percent, reset time (local), the factory cap (`cap5h` / `capWeek`, the even-mode pace line), and headroom.
-   **Pacing:** the mode, the reserve, the slots available now, and the snapshot's age and source (`get_usage`, `stale`, `unknown`).
-   **Throttle state.**
-   **Factory consumption,** for the last 5 hours, 24 hours and 7 days: cost-equivalent, tokens and task count, **for each repository on the machine** (reading each state folder's `runs.jsonl`).
-   **In-flight tasks:** each with consumption so far, per role.
-   **Top 5 tasks of the last 7 days** by cost-equivalent, each with turns, duration and review/QA rounds.

`dev-factory doctor` gains three checks:

-   `get_usage` reachable and `rate_limits_available`;
-   the hooks-off probe worked;
-   the snapshot's age.

It also prints one line: `usage: 5h 11% (resets 08:40) · week 45% (resets Sun 06:00) · factory share 85% · mode standard · slots 3`.

## Decided by the owner

-   Approach A.
-   The factory share is 85%, applied to both the 5-hour and the weekly limit; 15% is reserved.
-   Pacing modes are `standard` and `even`, with `standard` the default.
-   Usage appears in `/dev-factory:status`.
-   There is a per-task consumption log.
-   **Budget:** `caps.maxBudgetUsd` scales with `maxConcurrent`, and the tick stops claiming at 75% of the pass budget.
-   **Even mode** paces on total account use, the owner's included, with no minimum daily allowance.
-   **Interactive runs** (`/dev-factory:build`, `/dev-factory:quick`) are **excluded**. They are neither gated nor written to the ledger. The status totals cover scheduled passes (`tick.sh`, `improve.sh`) only, and status says so in a footnote.

## My calls (owner to check)

-   **Running tasks finish:** the gate controls only starts and resumes, so usage can pass 85% by up to the running tasks' remaining cost.
-   **One-task fallback:** when usage is unknown or stale, the factory runs 1 task, not 0. Only a known `rejected` throttle stops it entirely.
-   **Model-scoped weekly limits** count like the weekly limit.
-   **`improve.sh`** gets at most 1 slot and needs 2× headroom.
-   **Refreshing during a pass:** a background refresher in `tick.sh` keeps the snapshot fresh during long passes.
-   **`slots`** means new tasks that may start now: machine-wide usage fit, minus tasks running anywhere on the machine, and never above this repository's own `maxConcurrent`.
-   **The weekly limit** gets its own per-task estimate, and the gate takes the smaller of the two counts.
-   **The unknown-usage fallback** is one task across the whole machine, not one per repository.
-   **Only `rejected` stops new work.** `allowed_warning` just refreshes the numbers.
-   **Branch order:** this branch is built on `fix/model-effort-validation`, because the price-table test checks the model allowlist added there.
-   **Poll interval:** 3 minutes, machine-wide. Initial per-task estimate: 8% of the 5-hour window.
-   **Cost-equivalent** comes from a price table in the repo. Its difference from Claude Code's own `total_cost_usd` is shown as `unattributed`.
-   **Kept pass streams:** the last 20 per repository.

## Left to the builder

-   The exact stream-parsing details, and how the live watcher is started and stopped with the pass.
-   Where in-flight tasks across repositories are counted from (claims, live markers or agents files), as long as it is machine-wide and tested.
-   Lock and atomic-write helpers: reuse `lock.sh` patterns or a small Node equivalent.
-   How `report` formats its tables.
-   How the price table is structured, and its test.
-   Settings-page grouping for the `usage.*` keys (a new "Usage" group, or under "Caps and budgets").

## Risks

-   **`get_usage` is experimental.** Mitigations: validate the shape, fall back to one task at a time, show a doctor warning, and wrap the call in one function so a change touches one place.
-   **The stream-json subagent breakdown is unverified.** The plan's step 1 spike checks it, and the fallback path is defined above.
-   **The `perTask` estimate is noisy** because the owner's own usage mixes in. It is a median over many passes, it starts conservative, and it never goes above `caps.maxConcurrent`.
-   **Anthropic's policy on automated subscription use may tighten.** This design limits the factory's share but cannot make heavy unattended use "ordinary".
