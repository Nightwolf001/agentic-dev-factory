# Usage-aware scheduling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Scheduled passes start and size their parallel work from the real subscription allowance, keeping 85% for the factory and 15% for the owner. Every task gets a consumption record, and `/dev-factory:status` shows both.

**Architecture:**

-   **`scripts/usage-lib.mjs`** holds the pure functions: parse, state, caps, slots, estimates.
-   **`scripts/usage.mjs`** is the CLI: `refresh` (the `get_usage` probe, behind a machine lock), `read`, `gate` and `report`. It writes the machine snapshot `~/.dev-factory/usage.json`.
-   **`scripts/usage-ledger.mjs`** turns a pass's stream-json into `usage` records in `runs.jsonl` and watches the live stream for throttles and pass spend.
-   **`tick.sh` and `improve.sh`** gate before starting and refresh in the background.
-   **`commands/tick.md`** asks the gate before each claim or resume.

**Tech Stack:** Node 20 ESM scripts with no dependencies, bash 3.2, and `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-02-usage-aware-scheduling-design.md`. Read it first, because every task argues from it.

## Global Constraints

-   **Settings:**
    -   `usage.enabled` true, `usage.factoryShare` 85, `usage.mode` `"standard"` or `"even"` (default `"standard"`), `usage.pollMinutes` 3, `usage.taskEstimatePct` 8, `usage.taskEstimateWeekPct` 1.5.
    -   The snapshot counts as stale after 3 × `pollMinutes`. The probe times out after 20 s.
    -   Keep the last 20 pass streams per repository.
    -   The pass budget is `caps.maxBudgetUsd × caps.maxConcurrent`, and the tick stops claiming at 75% of it. `improve.sh` keeps the unscaled budget and at most 1 slot, and needs 2 × `perTask5h` of headroom.
-   **Never call `/api/oauth/usage`, and never read an OAuth token.** Usage comes only from `claude` itself, through `get_usage`.
-   **Rules from AGENTS.md:**
    -   Each new setting goes in `config.json`, is validated in `scripts/config.mjs`, gets an entry in `settings/options.json`, and is documented in `docs/reference.md`.
    -   Every `config.mjs` and `guard-lib.mjs` behaviour change needs a test.
    -   bash must work on 3.2.
    -   Tests never use the real docker or real `claude`. Inject the runner, and import `test/isolate-state.mjs`.
    -   Prettier 3.2.5, `bash scripts/lint-vocabulary.sh` and `claude plugin validate .` must all pass.
-   **Machine-wide state** (`usage.json`, `usage.lock`) lives in `~/.dev-factory` (the machine folder, `df_machine_dir` or its Node equivalent), never in a repository's state folder.
-   **Interactive `/dev-factory:build` and `/dev-factory:quick` are excluded:** no gate and no ledger.
-   **Prerequisite:** the PR for `fix/model-effort-validation` is merged into `main`. This branch is then rebased on `main`, because Task 4's price-table test uses its model allowlist.

## Review Focus

1. **`get_usage` answers without rate limits** (`rate_limits_available: false` or `rate_limits: null`, for example on a plan without them). Expected: `state: "unknown"`, 1 slot across the whole machine, and status says why. The test is in Task 2.
2. **A window has already reset but the snapshot still shows its old percent** (`resetsAt` is in the past). Expected: that window reads 0%, not the stale high number, so the factory isn't idle after a reset. The test is in Task 2.
3. **Four repositories refresh at the same moment.** Expected: exactly one probe runs, and the others reuse its snapshot. The test is in Task 3.
4. **The probe hangs** (expired login, a hook that waits). Expected: it is killed at 20 s, the old snapshot is kept with `error` set, and the tick is never blocked longer than that. The test is in Task 3.
5. **Even mode right after the weekly reset** (elapsed ≈ 0). Expected: 0 slots, the reason names the pace line and when the next work fits, and there is no division by zero or NaN. The test is in Task 2.

---

### Task 0: Rebase on the merged model-validation change

-   [ ] **Step 1:** Confirm that the `fix/model-effort-validation` PR is merged: `gh pr list --state merged --head fix/model-effort-validation`. If it isn't merged, finish and merge it first (the owner approved merging).
-   [ ] **Step 2:** In this worktree, run `git fetch origin && git rebase origin/main`. Expected: a clean rebase, with `scripts/config.mjs` exporting the model allowlist (note its exported name for Task 4).
-   [ ] **Step 3:** Run `node --test test/*.test.mjs`. Expected: all pass. This is the baseline.

### Task 1: Spike: can stream-json split usage per subagent? (billed, keep it tiny)

**Files:**

-   Create: `docs/investigations/2026-12-02-stream-json-spike.md`
-   Reference: `docs/investigations/2026-12-02-get-usage-probe.mjs`

-   [ ] **Step 1:** In a scratch folder outside the repo, run one session:

    ```
    claude -p "Use the Agent tool once with subagent_type general-purpose and model haiku to answer: what is 2+2? Then reply done." --output-format stream-json --verbose --no-session-persistence --model haiku --max-budget-usd 0.5 > spike.jsonl
    ```

-   [ ] **Step 2:** From `spike.jsonl`, record in the investigation doc (field names and shapes only, no content):
    -   (a) whether assistant messages carry `parent_tool_use_id` and `message.usage` for the subagent;
    -   (b) where the Agent `tool_use` id appears and what links it to the agent id (the `tool_result` content, a `system` message, or something else);
    -   (c) whether any `rate_limit_event` appeared;
    -   (d) the `result` line's `modelUsage` and `total_cost_usd`.
-   [ ] **Step 3:** Run the get_usage probe once with hooks off: `claude -p … --settings '{"disableAllHooks":true}'` (adapt the probe). Record whether the `hook_started` events disappear.
-   [ ] **Step 4:** Write the verdict in the doc: **PRIMARY** if (a) and (b) hold, otherwise **FALLBACK**, plus the hooks-off flag to use. Task 5 follows the verdict.
-   [ ] **Step 5:** Commit the doc: `git commit -m "Spike: what stream-json reports per subagent"`.

### Task 2: Pure usage policy (`scripts/usage-lib.mjs`)

**Files:**

-   Create: `scripts/usage-lib.mjs`
-   Test: `test/usage.test.mjs` (imports `./isolate-state.mjs`)
-   Modify: `AGENTS.md` (add `scripts/usage-lib.mjs`, `scripts/usage.mjs` and `scripts/usage-ledger.mjs` to the list of scripts that need tests)

**Interfaces (produced):**

-   `parseGetUsage(response: object, now: Date) -> Snapshot`.
    -   `Snapshot = {fetchedAt, source:'get_usage', subscription, fiveHour:{pct,resetsAt}|null, week:{pct,resetsAt}|null, scoped:[{kind,label,pct,resetsAt}], activeLimit, throttle:null, error:null, errorAt:null}`.
    -   It throws `UsageShapeError` on a missing `rate_limits` object or on non-numeric `utilization` when `rate_limits_available` is true.
    -   When `rate_limits_available` is false, it returns a snapshot with `fiveHour` and `week` set to null.
-   `snapshotState(snap: Snapshot|null, now: Date, pollMinutes: number) -> 'fresh'|'stale'|'unknown'`.
-   `effectivePct(win: {pct,resetsAt}, now: Date) -> number`: returns 0 when `resetsAt <= now`.
-   `factoryCaps({share, mode, week, now}) -> {cap5h, capWeek}`. Even mode is `share × clamp((now − (week.resetsAt − 7d)) / 7d, 0, 1)`.
-   `estimatePerTask(passes: PassRecord[], tasks: TicketRecord[], defaults:{pct5h, pctWeek}) -> {perTask5h, perTaskWeek, samples, learned:boolean}`:
    -   It uses the median of `(usage5hEnd − usage5hStart) / costUsd` over passes whose start and end fall in the same 5-hour window and that had `costUsd > 0`, taking the last 20. The weekly figure is learned the same way.
    -   It multiplies that ratio by the median ticket `costUsd`.
    -   It returns the defaults when there are fewer than 5 samples.
-   `gateDecision({snap, state, caps, perTask, inFlightMachine, inFlightRepo, maxConcurrent, now}) -> {start:boolean, slots:number, state, reason:string, nextCheckAt:string|null}`, following the condition table and slot formula in spec section 2.

-   [ ] **Step 1: Write the failing tests** in `test/usage.test.mjs`:
    -   `parseGetUsage maps five_hour and seven_day`:
        -   input `{subscription_type:'max', rate_limits_available:true, rate_limits:{five_hour:{utilization:11, resets_at:'2026-12-02T08:40:00Z'}, seven_day:{utilization:45, resets_at:'2026-12-07T04:00:00Z'}}, limits:[{kind:'session', is_active:true}]}`;
        -   expect `fiveHour.pct === 11`, `week.resetsAt === '2026-12-07T04:00:00.000Z'` and `activeLimit === 'session'`.
    -   `parseGetUsage without rate limits gives an unknown snapshot`: `rate_limits_available:false` gives a null `fiveHour`, and `snapshotState` of it is `'unknown'`.
    -   `parseGetUsage rejects a changed shape`: `rate_limits:{five_hour:{utilization:'x'}}` throws `UsageShapeError`.
    -   `snapshotState` with `pollMinutes` 3: 5 minutes old is `fresh`, 10 minutes old is `stale`, and null is `unknown`.
    -   `effectivePct is 0 once the window has reset`.
    -   `factoryCaps standard`: `{cap5h:85, capWeek:85}`.
    -   `factoryCaps even` at elapsed 0 gives capWeek 0; at 3.5 days it gives 42.5. It is never NaN when `week` is null (capWeek then equals the share).
    -   `gateDecision`:
        -   `cap5h:85`, fiveHour 60, week 45, perTask5h 8, perTaskWeek 1.5, inFlightMachine 1, inFlightRepo 0, maxConcurrent 4: expect `slots === 2` (fit5h = 3, then 3 − 1 = 2).
        -   Same, but fiveHour 86: `{start:false, slots:0}`, and the reason matches `/5h 86% \/ 85%/`.
        -   `state:'unknown'`, inFlightMachine 0: `slots === 1`. With inFlightMachine 1: `slots === 0`.
        -   `throttle:{status:'rejected', resetsAt: future}`: `start:false`, and `nextCheckAt` equals that `resetsAt`.
        -   `throttle:{status:'allowed_warning'}`: ignored, and the slots come from headroom.
        -   Even mode at elapsed 0: `slots === 0`, and the reason matches `/pace/`.
    -   `estimatePerTask` with 4 samples returns the defaults and `learned:false`. With 6 consistent samples (ratio 0.5%/$ and median ticket $16) it returns `perTask5h === 8`.
-   [ ] **Step 2:** Run `node --test test/usage.test.mjs`. Expected: FAIL, module not found.
-   [ ] **Step 3:** Implement the functions above in `scripts/usage-lib.mjs`.
-   [ ] **Step 4:** Run `node --test test/usage.test.mjs`. Expected: PASS.
-   [ ] **Step 5:** Commit: `git commit -m "Usage policy: snapshot parsing, factory caps and slots"`.

### Task 3: Settings and the usage CLI (`scripts/usage.mjs`)

**Files:**

-   Modify: `config.json` (add a `"usage"` block with the Global Constraints defaults), `scripts/config.mjs` (validate `usage.*`, with env overrides `DF_USAGE_ENABLED`, `DF_USAGE_SHARE` and `DF_USAGE_MODE`), `settings/options.json` (a new group `"Usage"`, added to `groups`), `docs/reference.md` (a new "Usage-aware scheduling" section under Configuration, plus the settings table rows)
-   Create: `scripts/usage.mjs`
-   Modify: `scripts/guard-lib.mjs` (agents may run `usage.mjs read|gate|report`; `refresh` is refused to agents)
-   Modify: `settings.factory.json` (no exclusion needed for read/gate/report; confirm that `~/.dev-factory/usage.json` is readable in the sandbox)
-   Test: `test/config.test.mjs`, `test/usage.test.mjs`, `test/guard.test.mjs`, `test/settings-catalog.test.mjs` (fails if options.json misses a key)

**Interfaces:**

-   Consumes: everything in Task 2.
-   Produces:

    -   CLI `node scripts/usage.mjs refresh [--force]`, `read`, `gate [--improve]` and `report [--json]`. Each prints JSON on stdout. Exit codes: 0 on success, 2 on usage errors.
    -   `gate` exits 0 even when `start` is false, so the caller reads the JSON.
    -   Exports `machineDir()`, `snapshotPath()`, `refresh({run, now, force}) -> Snapshot` (`run` is an injectable `(args, stdinLine, timeoutMs) -> Promise<{lines:object[], timedOut:boolean}>`), and `countInFlight({machineDir, now}) -> {machine:number, byRepo:{[slug]:number}}`.
    -   `countInFlight` counts the `agents/*.json` bindings in every `~/.dev-factory/<slug>/` folder whose agent is still running. Use the same liveness rule the stop gate and claims use. Read `scripts/run-context.mjs` and the `agents/claims` handling, reuse that rule, and document which one in reference.md.

-   [ ] **Step 1: Write the failing tests:**
    -   `config validate rejects usage.mode "fast"`, naming `usage.mode`.
    -   `config validate rejects usage.factoryShare 120 and -1`.
    -   `DF_USAGE_MODE=even` resolves to `even`.
    -   `refresh writes one snapshot` (stubbed `run` returns a `control_response` with the Task 2 sample): the file exists in a temp `HOME/.dev-factory`, and `read` prints the same `fiveHour.pct` and `state:'fresh'`.
    -   `refresh does nothing while fresh`: the stub is called once across two calls; `--force` calls it again.
    -   Review Focus 3, `four concurrent refreshes call the probe once`: four `refresh()` calls with `Promise.all` on one stale snapshot (the stub delays 200 ms) call the stub exactly once.
    -   Review Focus 4, `a hanging probe is cut at the timeout and keeps the old snapshot`: the stub never answers, with the timeout injected at 50 ms. The old `fiveHour.pct` is kept, and `error` matches `/timeout/`.
    -   `gate --improve needs twice the per-task headroom and caps at 1 slot`.
    -   `guard lets an agent run usage.mjs gate and refuses usage.mjs refresh`.
    -   The settings catalog test passes with the new keys.
-   [ ] **Step 2:** Run `node --test test/usage.test.mjs test/config.test.mjs test/guard.test.mjs test/settings-catalog.test.mjs`. Expected: the new tests FAIL.
-   [ ] **Step 3: Implement.**
    -   The probe arguments are `['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence', <hooks-off flag from Task 1>]`.
    -   The probe writes `{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true}}` and returns the matching `control_response` (`response.response`). It kills the child at the timeout.
    -   The machine lock uses a `mkdir`-style lock with a stale-after of 60 s.
    -   Writes are atomic (a temp file plus `renameSync`).
-   [ ] **Step 4:** Run the same tests. Expected: PASS. Also run `node --test test/*.test.mjs`. Expected: all pass.
-   [ ] **Step 5:** Commit: `git commit -m "Usage snapshot CLI and settings: refresh, read, gate"`.

### Task 4: The pass ledger (`scripts/usage-ledger.mjs` + `scripts/model-prices.json`)

**Files:**

-   Create: `scripts/usage-ledger.mjs`, `scripts/model-prices.json`, `test/fixtures/usage/pass-stream.jsonl` (synthetic, in the shape Task 1 recorded)
-   Test: `test/usage-ledger.test.mjs`

**Interfaces:**

-   Consumes: the Task 1 verdict (PRIMARY or FALLBACK), `<state>/agents/<agentId>.json` (`{worktree, role}`; the task key is `path.basename(worktree)`), and the model allowlist from Task 0.
-   Produces:
    -   `ingest({streamFile, stateDir, passId}) -> UsageRecord[]`, which also appends them to `runs.jsonl` through `run-record.mjs`'s `runsFile()`.
    -   `UsageRecord = {type:'usage', at, pass, key|null, role, agentId|null, models:{[model]:{input,output,cacheRead,cacheWrite}}, costEquivUsd, turns, durationMs}`, plus one record `{role:'unattributed', costEquivUsd}` when the reconciliation differs by more than $0.01.
    -   `watch({streamFile, stateDir, budgetUsd, onThrottle, onBudget75})` tails a growing file.
        -   It calls `onThrottle(info)` for `rate_limit_event` with status `rejected` (writing `throttle` into the machine snapshot) and updates the snapshot percents when an event carries them.
        -   It writes `<state>/pass-spend.json` `{costEquivUsd, budgetUsd, reached75:boolean}`, which tick.md reads.
    -   CLI: `ingest --stream F --state D --pass ID` and `watch --stream F --state D --budget N`.
    -   FALLBACK only: `record --key K --role R --tokens N --turns N --duration-ms N`, registered in the guard as a factory writer.
-   `model-prices.json` holds `{ "<alias or id prefix>": {input, output, cacheRead, cacheWrite} }` in USD per 1M tokens. Values from the current Anthropic price list:

    -   `claude-opus-5-5`: 4 / 20 / 0.20 / 5 (5-minute write);
    -   `claude-fable-5-2`: 8 / 40 / 0.20 / 10;
    -   `claude-sonnet-5-5`: 2 / 10 / 0.10 / 2.5;
    -   `claude-haiku-5-5`: 0.10 / 0.50 / 0.01 / 0.125.

    The builder confirms the cache-write and Haiku cache-read figures against the live pricing page and fixes them if they differ. The source is the claude-api skill's model table.

-   [ ] **Step 1: Write the failing tests:**
    -   `ingest attributes a subagent to its task and role`: from the fixture (one orchestrator message and two builder messages under one `parent_tool_use_id` joined to agent `a1`, where `agents/a1.json` is `{worktree:'/w/TASK-7', role:'builder'}`), expect one record `{key:'TASK-7', role:'builder', turns:2}` whose token sums equal the fixture's, and one `{role:'orchestrator', key:null}`.
    -   `ingest de-duplicates by message.id`: a repeated line is counted once.
    -   `ingest reconciles with the result total`: when the fixture's `total_cost_usd` is $0.05 above the computed sum, there is one `unattributed` record with `costEquivUsd ≈ 0.05`.
    -   `price table covers every model in the allowlist`.
    -   `watch sets throttle on rejected and ignores allowed_warning`.
    -   `watch flags reached75 at 75% of the budget`: with budget 10 and computed spend crossing 7.5, `pass-spend.json` has `reached75:true`.
-   [ ] **Step 2:** Run `node --test test/usage-ledger.test.mjs`. Expected: FAIL.
-   [ ] **Step 3:** Implement. Follow the Task 1 verdict for the join between a subagent's messages and its agent id. Under FALLBACK, `ingest` writes only the orchestrator and `unattributed` records, and the `record` command supplies the per-task ones.
-   [ ] **Step 4:** Run it again. Expected: PASS. Then run the full suite.
-   [ ] **Step 5:** Commit: `git commit -m "Pass ledger: per-task usage records from the pass stream"`.

### Task 5: Run records learn from usage (`scripts/run-record.mjs`)

**Files:**

-   Modify: `scripts/run-record.mjs`
-   Test: `test/ticket.test.mjs` (or the existing run-record test file)

**Interfaces:**

-   Consumes: `UsageRecord`.
-   Produces:

    -   `buildTicketRecord` fills `costUsd` (the sum of the task's usage `costEquivUsd`), `durationS` (the sum of `durationMs` / 1000) and `tokens:{input,output,cacheRead,cacheWrite}`.
    -   `run-record.mjs pass` accepts `--usage-start <json> --usage-end <json> --outcome deferred` and writes `usage5hStart`, `usage5hEnd`, `usageWeekStart`, `usageWeekEnd` and `outcome`.
    -   These are the inputs `estimatePerTask` (Task 2) reads. `usage.mjs gate` reads them from `runs.jsonl` across every repository's state folder.

-   [ ] **Step 1: Write the failing tests:**
    -   `ticket record sums the task's usage records`: two builder records and one reviewer record for TASK-7 give `costUsd` equal to their sum and `durationS` equal to the sum of the durations.
    -   `pass record keeps usage start and end`.
    -   `a deferred pass is recorded with outcome deferred and no cost`.
-   [ ] **Step 2:** Run the tests. Expected: FAIL.
-   [ ] **Step 3:** Implement.
-   [ ] **Step 4:** Run the tests and the full suite. Expected: PASS.
-   [ ] **Step 5:** Commit: `git commit -m "Ticket records carry their usage; pass records carry the window at start and end"`.

### Task 6: Wire the gate, the stream and the budget into `tick.sh` and `improve.sh`

**Files:**

-   Modify: `scripts/tick.sh`, `scripts/improve.sh`
-   Test: `test/scheduler.test.mjs`. Follow its fake-`claude` pattern: a stub on `PATH` that prints a canned stream and answers `get_usage`.

**Required behaviour (spec sections 4 and 5):**

-   **Before starting `claude`, after the preflight:**
    1. Run `usage.mjs refresh`, then `usage.mjs gate` (`--improve` in improve.sh), and parse the result with `node -e`.
    2. If `start` is false:
        - log `usage: deferred (<reason>)`;
        - run `run-record.mjs pass --outcome deferred …`;
        - discard the pending frontier;
        - exit 0.
    3. Otherwise `export DF_USAGE_SLOTS`.
-   **Background refresher:** run `while sleep $((pollMinutes*60)); do node usage.mjs refresh; done &`, store its PID, and kill it in the EXIT trap next to the lock release.
-   **Stream:**
    -   Use `--output-format stream-json --verbose`, writing to `$STATE/passes/$STARTED.jsonl`.
    -   Start `usage-ledger.mjs watch … --budget <passBudget> &` alongside, and kill it in the trap.
    -   Afterwards, write the last `{"type":"result"}` line to `$STATE/last-pass.json`, so `frontier.mjs` and `run-record.mjs pass` keep working, then run `usage-ledger.mjs ingest`.
    -   Prune `passes/` to the 20 newest files.
-   **Budget:** `--max-budget-usd` is `maxBudgetUsd × maxConcurrent` in tick.sh, and unscaled in improve.sh.
-   **Usage at start and end:** read the snapshot before the pass and again at its end, and pass both to `run-record.mjs pass`.
-   **Usage-limit stop:** if the result is an error carrying `rate_limit_info` with status `rejected`, write `throttle` into the snapshot (through `usage.mjs`; add a `throttle --status S --resets-at T` subcommand for scripts only).
-   **Disabled:** with `usage.enabled` false, skip the refresh and the gate, and set `DF_USAGE_SLOTS` to `caps.maxConcurrent`.

-   [ ] **Step 1: Write the failing tests** in `test/scheduler.test.mjs`:
    -   `a pass is deferred when the factory share is used`: the stub's get_usage reports 5h 90%. Expect exit 0, a log line matching `/usage: deferred/`, no session started (the stub's session marker is absent), and a `pass` record with `outcome:'deferred'`.
    -   `a pass exports the slots and writes the stream and last-pass.json`: at 5h 10%, `passes/*.jsonl` exists, `last-pass.json` parses, `runs.jsonl` has the `usage` records, and the stub saw `DF_USAGE_SLOTS`.
    -   `the pass budget scales with maxConcurrent`: the stub records its args, and `--max-budget-usd 160` is expected with maxConcurrent 4.
    -   `the refresher and watcher are gone after the pass`: no child process remains (check the recorded PIDs).
    -   `passes/ keeps 20`.
    -   `usage.enabled false starts the pass without a probe`.
-   [ ] **Step 2:** Run `node --test test/scheduler.test.mjs`. Expected: the new tests FAIL.
-   [ ] **Step 3:** Implement in bash 3.2, with no `mapfile`.
-   [ ] **Step 4:** Run the tests and the full suite. Expected: PASS.
-   [ ] **Step 5:** Commit: `git commit -m "Passes start only within the factory share, refresh usage while running, and record their stream"`.

### Task 7: The tick asks the gate before every claim or resume (`commands/tick.md`)

**Files:**

-   Modify: `commands/tick.md`. In the claim and resume steps, replace the `DF_MAX_CONCURRENT` slot arithmetic.
-   Test: `test/commands.test.mjs`

**Required wording (exact):**

-   Before each claim or resume, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/usage.mjs" gate` and read `slots`. That number is how many new tasks this pass may start now, and it already counts the tasks running in every repository. Do not subtract your own in-flight tasks from it.
-   Also read `<state>/pass-spend.json`. When `reached75` is true, start nothing more.
-   When either says no, finish what is in flight and end the result line with `deferred=<n> (usage)` or `deferred=<n> (budget)`.
-   Under FALLBACK only: after each Agent tool result, run `usage-ledger.mjs record` with that result's usage summary.

-   [ ] **Step 1: Write the failing test** `tick.md asks the usage gate before claims and resumes`: assert that tick.md matches `/usage\.mjs" gate/`, `/pass-spend\.json/` and `/deferred=<n> \(usage\)/`, and no longer computes free slots from `DF_MAX_CONCURRENT` alone. Keep the resume sentence's meaning: a resume counts against the same slots.
-   [ ] **Step 2:** Run it. Expected: FAIL.
-   [ ] **Step 3:** Edit tick.md.
-   [ ] **Step 4:** Run the test and the full suite. Expected: PASS.
-   [ ] **Step 5:** Commit: `git commit -m "The tick sizes each claim from the usage gate and stops claiming at 75% of the pass budget"`.

### Task 8: Status and doctor show usage

**Files:**

-   Modify: `scripts/usage.mjs` (`report`), `commands/status.md` (a new section 0, "Usage", that runs `usage.mjs report --json` and prints its tables), `scripts/doctor.sh` (three checks and the summary line)
-   Test: `test/usage.test.mjs`, `test/doctor.test.mjs`, `test/commands.test.mjs`

**`report --json` shape:**

```json
{"snapshot":{…}, "state":"fresh", "caps":{"cap5h":85,"capWeek":85}, "mode":"standard", "share":85, "slots":2,
 "perTask":{"perTask5h":8,"perTaskWeek":1.5,"learned":false},
 "byRepo":[{"repo":"<slug>","last5h":{"costEquivUsd":0,"tokens":0,"tasks":0},"last24h":{…},"last7d":{…}}],
 "inFlight":[{"repo","key","roles":{"builder":{"costEquivUsd","turns"}}}],
 "top":[{"repo","key","costEquivUsd","turns","durationS","reviewRounds","qaAttempts"}],
 "note":"Scheduled passes only; interactive builds are not counted."}
```

**Doctor:**

-   a `warn` (never a `FAIL`) when `get_usage` is unreachable or `rate_limits_available` is false, or when the snapshot is older than 3 × `pollMinutes`;
-   an `ok` when the hooks-off probe works;
-   the line `usage: 5h 11% (resets 08:40) · week 45% (resets Sun 06:00) · factory share 85% · mode standard · slots 3`.

-   [ ] **Step 1: Write the failing tests:**
    -   `report groups consumption by repository and window`: two temp repository state folders with usage records at known times give the expected `last5h`/`last24h`/`last7d` sums, and the `top` order is by `costEquivUsd`.
    -   `status.md runs the usage report first`.
    -   `doctor prints the usage line and warns, not fails, without rate limits`.
-   [ ] **Step 2:** Run them. Expected: FAIL.
-   [ ] **Step 3:** Implement.
-   [ ] **Step 4:** Run the tests and the full suite. Expected: PASS.
-   [ ] **Step 5:** Commit: `git commit -m "Status and doctor show subscription usage and per-task consumption"`.

### Task 9: Docs, checks, ship, release

**Files:**

-   Modify: `docs/reference.md` (the "Usage-aware scheduling" section; the budget explained as a runaway guard and the gate as the control; the Anthropic terms note from the spec; the ledger record shapes), `README.md` (one paragraph under "At a glance" or "Set up for unattended passes"), `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (version `0.27.0`)

-   [ ] **Step 1:** Run every check:

    ```
    node --test test/*.test.mjs
    bash scripts/lint-vocabulary.sh
    npx prettier@3.2.5 --check "**/*.{md,json,mjs}"
    claude plugin validate .
    ```

    Expected: all pass, with no new failures against the Task 0 baseline.

-   [ ] **Step 2:** Commit the docs and version bump: `git commit -m "Usage-aware scheduling. Release 0.27.0"`.
-   [ ] **Step 3:** Push and open the PR (the owner approved merging):
    -   `git push -u origin docs/usage-aware-scheduling`;
    -   `gh pr create --base main --title "Usage-aware scheduling and per-task consumption" --body …`. The body links the spec, this plan and the spike, includes the test output, and ends with the 🤖 line.
-   [ ] **Step 4:** Wait for the PR checks: `gh pr checks --watch`. Fix any failures. Then merge in the repo's style (merge commits, as with #43/#44): `gh pr merge --merge --delete-branch`.
-   [ ] **Step 5:** Release:
    -   `git fetch origin && git tag v0.27.0 origin/main && git push origin v0.27.0`;
    -   `gh release create v0.27.0 --title "0.27.0: the factory schedules by your subscription allowance" --notes …`. The notes cover the usage gate, the 85% share, the modes, the per-task ledger, status, the budget change and the model/effort validation from the earlier PR.
-   [ ] **Step 6:** Update the installed plugin the way the owner normally does: `claude plugin update dev-factory@dev-factory`, or `dev-factory update` if that command exists (check `docs/reference.md`). Confirm with `node ~/.claude/plugins/cache/dev-factory/dev-factory/0.27.0/scripts/usage.mjs read`.
