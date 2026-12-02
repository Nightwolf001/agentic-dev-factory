# Phase 1: reliability and safe parallelism Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make stacked PRs, conflicts, environment start-up, blocked comments and parallel runs work under default settings, with a test for each.

**Architecture:** Five slices, one branch and one version bump each, in the order below. Every change is made in an interactive session (several touch files a ticket run may not edit). Behaviour is ported from the source fork, not its code; each task names the plugin file that changes.

**Tech Stack:** Node ESM (`node --test`, Prettier 3.2.5), bash 3.2, `gh`, `git`, docker compose behind the fake in `test/no-docker.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (phase 1 = slices 1 to 5). Read `AGENTS.md` first.

## Global Constraints

-   Nothing names a company, tracker site, project key or host; commit SHAs of the source fork may appear in commit messages, not in tracked files.
-   Every behavioural change in a file listed in `AGENTS.md` ("needs a test in `test/`") has a test in the same task. A new setting goes in `config.json`, `scripts/config.mjs` (validation), `settings/options.json`, `docs/reference.md`.
-   `README.md` and `docs/reference.md` stay in step with commands and flow; `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"` and `claude plugin validate .` pass at the end of every slice. Do not run `npm install`.
-   Shell scripts run on bash 3.2 (no `mapfile`, no associative arrays). A test never talks to the real docker or stops a process it did not start (`import './isolate-state.mjs'`).
-   New autonomy-changing settings default off; `pr.keepUpToDate` is the one new default-on.
-   One version bump per slice (`.claude-plugin/plugin.json`, currently 0.26.1: slices take 0.27.0 to 0.31.0). Nothing is committed or pushed until the owner asks; work in a worktree per slice (`superpowers:using-git-worktrees`), branch `feat/<slice-name>`.

## Review Focus

-   A push of `main`, `master`, `develop` or a detached HEAD through `stack.mjs` is refused, and nothing is merged first (Task 1).
-   A blocker whose PR cannot be read, or has no `headRefOid`, does not throw out of the preflight and does not fingerprint as "changed" every pass (Tasks 3, 6, 8).
-   `mergeable` is `UNKNOWN` or missing right after a push: not a conflict (Task 6).
-   A block whose `decision` is longer than 280 characters keeps all of it; a headline with the marker spelled oddly is still defanged (Task 11).
-   A walk lock whose owner pid is dead is taken over, and a lock held by a live pid is never (Task 15).
-   `caps.maxConcurrent` of 1 behaves exactly as before in every task that reads it (Tasks 9, 17).

---

## Slice 1: stacking that works in a scheduled pass (0.27.0)

### Task 1: `stack.mjs` pushes the branch it merged into

**Files:**

-   Modify: `scripts/stack-lib.mjs` (add after `syncBranch`), `scripts/stack.mjs` (`main`, the `sync|retarget` branch)
-   Test: `test/stack.test.mjs`

**Interfaces:**

-   Produces: `pushableBranch({ repo }): string` (the checked-out branch; throws if detached, not `validName`, or in `PROTECTED` = `main, master, develop, trunk, release/*`) and `pushBranch({ repo }): { pushed: boolean, branch: string }` (plain `git push origin HEAD:refs/heads/<branch>`, no force; `pushed:false` when `origin/<branch>..HEAD` is empty). `stack.mjs sync|retarget` call `pushableBranch` before merging and `pushBranch` after a `merged` result, and print `{...result, pushed}`.

-   [ ] **Step 1: Write failing tests** in `test/stack.test.mjs` using a bare origin and two clones in a temp dir: `pushBranch pushes a merged branch and reports pushed:true`, `pushBranch reports pushed:false when origin has everything`, `pushableBranch refuses main, develop and a detached HEAD`, `pushBranch never force-pushes (a diverged origin makes it throw)`.
-   [ ] **Step 2:** Run `node --test test/stack.test.mjs`. Expected: the four new tests FAIL (`pushBranch` is not exported).
-   [ ] **Step 3: Implement** both functions in `stack-lib.mjs` with the signatures above (reuse the file's `git` helper; `PROTECTED` is a `Set` plus a `release/` prefix test). Update the file header comment, which says no function pushes.
-   [ ] **Step 4: Wire `stack.mjs`**: in the `sync|retarget` branch call `pushableBranch({ repo: a.worktree })` before `gh pr edit` / `syncBranch`, so a protected branch fails with nothing changed; push only when `status === 'merged'` (a `current` branch may still be unpushed after an earlier failed push: push when `pushBranch` finds commits ahead). Exit code stays `CONFLICT` (4) on conflict.
-   [ ] **Step 5:** `node --test test/stack.test.mjs test/agent-binding.test.mjs` PASS (the guard test that a scheduler `git push` is refused stays green: the push happens inside the script, never as a Bash command).

### Task 2: let `stack.mjs` out of the sandbox, and tell the tick it pushes

**Files:**

-   Modify: `settings.factory.json` (`sandbox.excludedCommands`: add `"node *stack.mjs*"` beside `open-prs.mjs` and `automerge.mjs`, which are excluded because they call `gh`), `commands/tick.md:125-126` (retarget and sync no longer say "same push"; say the script pushes), `docs/reference.md` (stack section)
-   Test: `test/mcp.test.mjs:266` list, `test/automerge-cli.test.mjs:568` style assertion

-   [ ] **Step 1: Reproduce.** On the owner's Mac, in `factory-rnd` with `tasks.unblockOnPr` on, run a scheduled pass dry run where `stack.mjs plan` is the first `gh` caller, or run `claude -p` with the factory settings and `node scripts/stack.mjs plan ...`. Record whether `gh` fails reading `~/.config/gh`. **If `gh` works, skip Steps 2 to 4 and record that in the PR**; widening the exclusion lets an unsandboxed script push, so the owner reviews this change.
-   [ ] **Step 2: Write the failing test**: `the sandbox excludes stack.mjs like the other gh-calling scripts` asserting `excludedCommands.includes('node *stack.mjs*')` in the built settings.
-   [ ] **Step 3:** Add the entry; run `node --test test/mcp.test.mjs test/automerge-cli.test.mjs` PASS.
-   [ ] **Step 4:** Edit `tick.md` and `docs/reference.md`; `node --test test/docs.test.mjs test/commands.test.mjs` PASS.

### Task 3: fingerprint the blocker's state and head; stack steps are not paid sessions forever

**Files:**

-   Modify: `scripts/frontier.mjs` (`decisionFingerprint`, `stackable`, `decide`)
-   Test: `test/frontier.test.mjs`

**Interfaces:**

-   Produces: `decisionFingerprint({ queue, answers = [], fixes = [], stacks = [] })` where `stacks` is `[{ key, token }]` (`token` = `<blockerKey>:<taskState>:<headRefOid or ->` joined by `,`), adding rows `s|key|token`; with no `stacks`, answers or fixes the output is unchanged. `stackable(t, deps, opts, reviewing)` returns `{ ok: boolean, token: string }` instead of a boolean.

-   [ ] **Step 1: Write failing tests**: `a stackable task whose blocker came back with a new head is claimable again within frontierRepeatHours` (same queue, state fingerprint from the old head, new head in the fake `prState` → `run:true`); `an unchanged blocker head stays skipped`; `a blocker with no PR yields a stable token`.
-   [ ] **Step 2:** Run `node --test test/frontier.test.mjs`; the first test FAILS.
-   [ ] **Step 3: Implement** `stackable` returning `{ ok, token }` (token from each blocker's `taskState` and `pr?.headRefOid`; `prStateFor` already reads `headRefOid`, add it to the returned object), collect tokens of frontier tasks that were stacked, pass them to `decisionFingerprint`.
-   [ ] **Step 4: Failing test** `an in-review stack step that already started a pass is not started again for the same head`: `decide` with a PR answering `retarget` and `state.fingerprint` equal to the fingerprint of that step, within the repeat window → `run:false`. Implement: for any `prNeedsAction` answer that is a stack step (`retarget`, `restack`, `abandoned`) build `st|key|action|headRefOid`, compare with `state`, and return `{ run:true, reason, fingerprint }` only when it differs. Other actions are unchanged.
-   [ ] **Step 5: Failing test** `an approved stacked PR (state reviewed) whose blocker merged answers retarget`: `deps.list({states:['reviewed']})` returns a task whose PR has `stack.state === 'MERGED'` and an old base → `run:true`, reason names retarget. Implement: in the existing `reviewed` loop, also call `stackAction(pr)` regardless of `opts.doneOn`. Update `tick.md:119` text to read `inReview` and `reviewed` for stack steps.
-   [ ] **Step 6:** Full `node --test test/frontier.test.mjs test/stack.test.mjs` PASS.

### Task 4: auto-merge waits until a merged blocker's dependent is retargeted

**Files:**

-   Modify: `scripts/automerge-lib.mjs` (`decide`, the `if (stack)` block), `scripts/automerge.mjs:166-176` (fill `blocker.base`)
-   Test: `test/automerge.test.mjs`

**Interfaces:**

-   Consumes: `input.blocker = { pr, state, base? }`, where `base` is the branch the blocker's PR merged into (`gh pr view <M> --json state,baseRefName`).

-   [ ] **Step 1: Failing test** `a stacked PR whose blocker merged but which still targets the blocker's branch waits` (`blocker.state 'MERGED'`, `blocker.base 'develop'`, `pr.baseRefName 'task/A-1-x'` → `action 'wait'`, a reason containing `retarget`); and `a retargeted PR (base equals blocker.base) merges`.
-   [ ] **Step 2:** Run `node --test test/automerge.test.mjs`; first FAILS.
-   [ ] **Step 3: Implement** the reason `its base is still the blocker's branch; the tick retargets it first` when `state === 'MERGED'` and `blocker.base` is set and differs from `pr.baseRefName`; extend the `gh pr view` call to `state,baseRefName`.
-   [ ] **Step 4:** `node --test test/automerge.test.mjs test/automerge-cli.test.mjs` PASS.

### Task 5: a cap for stacked PRs

**Files:**

-   Modify: `config.json` (`caps.maxStackedPrs`, default 10), `scripts/config.mjs` (validate as a positive integer, env name `DF_MAX_STACKED_PRS`), `settings/options.json`, `docs/reference.md`, `scripts/open-prs.mjs` (count PRs whose body parses with `parseStackNote` against `caps.maxStackedPrs`, all others against `caps.maxOpenPrs`)
-   Test: `test/open-prs.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

-   [ ] **Step 1: Failing tests**: `ten stacked PRs and two ordinary PRs are under the caps (10 and 3)`; `an eleventh stacked PR is over`; `an invalid value is refused by config validation`; the catalog test asks for the new option's group, title and type.
-   [ ] **Step 2:** Run the three test files; FAIL.
-   [ ] **Step 3: Implement** the setting in the four places and the split count in `open-prs.mjs` (its existing `--max` flag keeps meaning the ordinary cap).
-   [ ] **Step 4:** Tests PASS; bump `plugin.json` to 0.27.0; run the full gate (Global Constraints).

---

## Slice 2: keep PRs mergeable (0.28.0)

### Task 6: read `mergeable`, answer `conflict`

**Files:**

-   Modify: `config.json`, `scripts/config.mjs`, `settings/options.json`, `docs/reference.md` (new `pr.keepUpToDate`, boolean, default `true`); `scripts/frontier.mjs` (`prStateFor` adds `mergeable`, `mergeStateStatus` to the `--json` list and the returned object; `prNeedsAction` option `keepUpToDate`; `actionOptions` reads it; `ACTION_TEXT.conflict`)
-   Test: `test/frontier.test.mjs`, `test/config.test.mjs`

**Interfaces:**

-   Produces: `prNeedsAction(pr, { ..., keepUpToDate = false })` returns `'conflict'` for an `OPEN` PR with `pr.mergeable === 'CONFLICTING'`, after stack steps and before `fix`. `UNKNOWN`, `MERGEABLE` and a missing field are not conflicts.

-   [ ] **Step 1: Failing tests**: `an open PR whose mergeable is CONFLICTING answers conflict`; `UNKNOWN and a missing field do not`; `with pr.keepUpToDate off it answers nothing`; `a stack step outranks a conflict`; `a merged PR is never a conflict`.
-   [ ] **Step 2:** Run; FAIL. **Step 3:** implement. **Step 4:** In `decide`, a `conflict` answer is fingerprinted like Task 3's stack steps (`cf|key|headRefOid`) so one unresolved conflict starts one session per head.
-   [ ] **Step 5:** `node --test test/frontier.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS.

### Task 7: the builder settles a conflict in a fix pass

**Files:**

-   Modify: `commands/tick.md` (section 6 line about conflicts, the in-review bullets, the ship line 115 keeps its check), `agents/factory-builder.md`, `skills/implement/SKILL.md`, `docs/reference.md`
-   Test: `test/commands.test.mjs`, `test/agents.test.mjs` (the prose invariants they already pin)

-   [ ] **Step 1:** Write the instruction: a `conflict` answer dispatches a fix pass; the builder runs `node "${CLAUDE_PLUGIN_ROOT}/scripts/stack.mjs" sync --worktree <worktree> --ref origin/<base>` (the existing merge-not-rebase tool), and on exit 4 reads the files, settles them only when both sides are mechanical (imports, lockfiles, adjacent edits), reruns QA, pushes; a semantic clash becomes `blocked.json` kind `question` naming the files and both intents. Never a force push.
-   [ ] **Step 2:** `node --test test/commands.test.mjs test/agents.test.mjs test/docs.test.mjs` PASS.

### Task 8: one unreadable PR does not stop the preflight

**Files:**

-   Modify: `scripts/frontier.mjs` (`decide`: wrap each `deps.prState` call), `scripts/tick.sh` only if it reads exit 1 as "do not start" (`tick.sh:55-57`: keep exit 1 for a failure of the check itself, not of one PR)
-   Test: `test/frontier.test.mjs`, `test/preflight.test.mjs`

-   [ ] **Step 1: Failing test** `a task whose PR cannot be read is skipped and the rest are still decided` (the fake `prState` throws for one key; another key's PR needs a fix → `run:true`, reason mentions the readable one and notes `1 PR unreadable`). Also `if nothing else needs a pass and a PR was unreadable, run:false` with the reason naming it.
-   [ ] **Step 2:** FAIL; implement a `readPr(key)` helper in `decide` that returns `null` on a throw and records the key. **Step 3:** PASS; bump to 0.28.0; full gate.

---

## Slice 3: environment readiness and teardown (0.29.0)

### Task 9: the stack cap follows `caps.maxConcurrent`

**Files:**

-   Modify: `scripts/e2e-env.sh:42` (`MAX_STACKS`), `docs/reference.md`
-   Test: `test/e2e-env.test.mjs`

-   [ ] **Step 1: Failing test** with the fake docker: `three live stacks are allowed when caps.maxConcurrent is 3` and `the cap stays 2 when it is 1` (DF_MAX_STACKS still overrides).
-   [ ] **Step 2:** FAIL. **Step 3:** `MAX_STACKS="${DF_MAX_STACKS:-$(node "$SELF_DIR/config.mjs" get caps.maxConcurrent 2>/dev/null)}"` clamped to a minimum of 2 with a shell arithmetic test (no `max` builtin in bash 3.2). **Step 4:** PASS.

### Task 10: wait for the stack to be healthy, and say why a step failed

**Files:**

-   Modify: `scripts/e2e-env.sh` (`ping_in_service`, `wait_ping`, `do_verify`, `run_setup`, `do_up`), `config.json` + `scripts/config.mjs` + `settings/options.json` + `docs/reference.md` (`environment.checkTimeout`, positive integer seconds, default 120), `scripts/guard-paths.mjs` (protect `.dev-factory/env-failure.json` as run state, beside `env.json`)
-   Test: `test/e2e-env.test.mjs`, `test/guard-paths` cases in `test/guard-writers.test.mjs`

**Interfaces:**

-   Produces: process-check contract: exit 0 healthy, 100 will never come up, other non-zero still starting. `exit_meaning CODE` prints `killed (likely out of memory)` for 137, `terminated` for 143, `interrupted` for 130, else `exit CODE`. `.dev-factory/env-failure.json` = `{ step, exitCode, reason, tail }` written by `die` paths in `do_up`.

-   [ ] **Step 1: Failing tests** (fake docker whose `exec` outputs and exit codes are scripted): `a process check that exits 1 twice then 0 lets up succeed`; `a check that exits 100 stops the wait at once`; `a setup step killed with 137 reports the meaning, the last 30 lines and compose ps -a`; `env-failure.json holds the failing step and reason`; `a hung ping is cut by --max-time 30`.
-   [ ] **Step 2:** FAIL. **Step 3: Implement** `wait_verified` (re-run the process check every 5 s until `READY_TIMEOUT`, each run bounded by `timeout "$CHECK_TIMEOUT"` when `timeout` exists, stop on 0 or 100; run it before the mobile lane), keep the output (last 20 lines in the failure reason), add `--max-time 30` to the curl branch of `PING_SH`, write `env-failure.json` from the failure paths, keep the index-based `run_setup </dev/null`.
-   [ ] **Step 4:** Add the `guard-paths.mjs` entry and its test (an agent write to `env-failure.json` is refused). **Step 5:** `node --test test/e2e-env.test.mjs test/guard-writers.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS.
-   [ ] **Step 6:** `tick.md:76`: compare `env-failure.json`'s `step` and `reason` for a repeated failure, not the last log line (which is always the teardown line).

### Task 11: Metro teardown, exit 78, `{environment}`, host GPU

**Files:**

-   Modify: `scripts/mobile-env.sh` (`do_down`; native build failure path near `:350`; `mobile_cmd` placeholders near `:222-236`; emulator start near `:191`), `scripts/e2e-env.sh` (the EXIT trap in `do_up` also runs the Metro stop; pass 78 through `mobile_up`), `commands/tick.md` and `commands/quick.md` (exit 78 blocks at once as a factory problem), `docs/reference.md`
-   Test: `test/mobile.test.mjs`

-   [ ] **Step 1: Failing tests** with fakes in `test/mobile.test.mjs`: `down stops Metro's grandchildren and frees the port`; `a failing native build exits 78`; `{environment} is replaced by the remote environment's name, else local`; `the emulator starts with -gpu host unless DF_EMULATOR_GPU says otherwise`.
-   [ ] **Step 2:** FAIL. **Step 3:** implement: collect descendants with `pgrep -P` recursively, `kill` them, then sweep the recorded port's listener only if its cwd is inside the worktree (`lsof -a -p PID -d cwd -Fn`); the other three as named. **Step 4:** PASS; bump to 0.29.0; full gate.

---

## Slice 4: blocked and ask comments that work (0.30.0)

### Task 12: the ask is never cut, and a block says what was done

**Files:**

-   Modify: `scripts/comment-lib.mjs` (`compose`: options `ask`, `progress`), `scripts/tasks.mjs` (`block`: headline from `--reason`, `ask` from `--decision`, optional `--progress-file`), `scripts/progress-lib.mjs` (new), `docs/reference.md`
-   Test: `test/comment.test.mjs`, `test/tasks.test.mjs`, `test/progress.test.mjs` (new)

**Interfaces:**

-   Produces: `compose({ kind, text, ask, progress = [], assignee, reporter, format })`: `text` still goes through `paragraph()` (cut at 280); `ask` is defanged and whitespace-collapsed but never cut, rendered as its own line `Decision needed: <ask>` after the headline; `progress` lines render under `Done so far:`. `progressLines({ worktree, base }): string[]` = up to 5 commit subjects since `base`, `QA: <n> case(s), <verdict>` from the newest `.dev-factory/qa` run record if any, `Review: spec <state>, standards <state>`; empty array when nothing exists.

-   [ ] **Step 1: Failing tests**: `a 600-character decision survives intact in a question comment`; `the headline still ends in an ellipsis when over 280`; `the marker in the ask is defanged`; `progress lines appear under Done so far`; `progressLines reads commits and the QA verdict from a temp repo`; `tasks block passes reason and decision as headline and ask`.
-   [ ] **Step 2:** FAIL. **Step 3:** implement; keep the old `text`-only behaviour for other kinds. **Step 4:** PASS.

### Task 13: missing criteria become an explicit question; the builder pushes before it blocks

**Files:**

-   Modify: `commands/tick.md:51` (block with `--kind question`, decision asks the person to edit the description and reply), `agents/factory-builder.md` and `skills/implement/SKILL.md` (push the ticket branch before writing `blocked.json`), `docs/reference.md`
-   Test: `test/commands.test.mjs`, `test/agents.test.mjs`

-   [ ] **Step 1:** Make the edits; the tick line names the question kind and the label so a reply wakes the task. **Step 2:** `node --test test/commands.test.mjs test/agents.test.mjs test/docs.test.mjs` PASS.

### Task 14: a reviewer that gives up writes `blocked.json`; an agent that returns with nothing is re-checked once

**Files:**

-   Modify: `scripts/stop-gate-lib.mjs:10` (`mayRecordBlock`), `scripts/stop-gate.mjs:84-93` (the give-up path), `commands/tick.md` (after any dispatched agent returns with no hand-off: run `handoff.mjs check` once, re-dispatch once, then block as a factory problem)
-   Test: `test/stop-gate.test.mjs`, `test/commands.test.mjs`

-   [ ] **Step 1: Failing tests**: `a reviewer refused MAX times leaves blocked.json naming the unmet review record`; `the existing builder and debugger cases are unchanged`.
-   [ ] **Step 2:** FAIL. **Step 3:** `mayRecordBlock = () => true`; update the comment that said nothing reads it (`handoff.mjs:58` reads it for every phase). **Step 4:** PASS; bump to 0.30.0; full gate.

---

## Slice 5: safe parallelism (0.31.0)

### Task 15: a walk lock for the shared browser

**Files:**

-   Create: `scripts/walk-lock.mjs`; Modify: `skills/qa/SKILL.md` (take the lock before the first `browser_*` call of a walk, release after `browser_close`), `scripts/cleanup.mjs` (release a lock whose owner is dead), `docs/reference.md`; add `walk-lock.mjs` to the `AGENTS.md` test list
-   Test: `test/walk-lock.test.mjs` (new, `import './isolate-state.mjs'`)

**Interfaces:**

-   Produces: `acquire({ dir, key, pid, timeoutMs, now }): { ok: true } | { ok: false, holder }` and `release({ dir, key, pid })`; the lock is a directory under the machine state folder with an `owner` file (`pid key`); a lock whose pid is not alive (`process.kill(pid, 0)` throws) is taken over; a live holder is waited on until `timeoutMs`. CLI: `walk-lock.mjs acquire|release --key K`.

-   [ ] **Step 1: Failing tests**: `two keys never hold it at once`; `a dead owner's lock is taken over`; `a live owner's lock is not`; `release by a non-owner is refused`; `timeout returns ok:false with the holder`.
-   [ ] **Step 2:** FAIL. **Step 3:** implement with `mkdir` for atomicity. **Step 4:** PASS.

### Task 16: a budget stop is not a resume

**Files:**

-   Modify: `commands/tick.md` (resume counting near `:35-41`: a session that ended on the budget, the `subtype` `scripts/run-record.mjs:67-79` records, does not add to `maxResumes`; the resume comment says "budget" in that case), `scripts/run-record.mjs` (export `endedOnBudget(record): boolean`)
-   Test: `test/improve.test.mjs` (run-record cases), `test/commands.test.mjs`

-   [ ] **Step 1: Failing test** `endedOnBudget is true only for the budget-stop subtype`. **Step 2:** FAIL; implement; update `tick.md`. **Step 3:** PASS.

### Task 17: direct ports on an engine that does not name containers

**Files:**

-   Modify: `scripts/ports-mode.mjs` (add `portsReport({ cfg, device, namesContainers }): { mode, warning }`; `portsMode` returns `portsReport(...).mode`), `scripts/e2e-env.sh` (log the warning before `wait_ping`)
-   Test: `test/e2e-env.test.mjs` or `test/ports-mode` cases where they live

-   [ ] **Step 1: Failing test** `direct picked only because caps.maxConcurrent is above 1, on an engine that does not name containers, carries a warning that names environment.directHost`; `OrbStack carries none`; `maxConcurrent 1 is unchanged`. Docker Desktop cannot be reproduced here: the behaviour stays unverified and the warning says so.
-   [ ] **Step 2:** FAIL; implement; PASS.

### Task 18: docs that contradict concurrency, and the slice gate

**Files:**

-   Modify: `docs/reference.md:486,999,1203,1209,534`, `skills/environment/SKILL.md:26` (concurrent dispatch is built; device runs may use direct ports)
-   Test: `test/docs.test.mjs`, `test/readme.test.mjs`

-   [ ] **Step 1:** Edit the lines to match `tick.md:65` and `reference.md:789`. **Step 2:** Bump to 0.31.0; run the full gate: `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `claude plugin validate .`. Expected: all pass.

---

## Not in this plan, on purpose

-   One coalesced sync per blocker change (slice 1 in the spec): needs a real ten-PR stack on `factory-rnd` to design; do it after Task 3 has run for real.
-   The per-ticket budget, the iOS Maestro driver and the per-run Metro cache (slice 5 and 3 in the spec): the driver needs a real iOS run; the cache is Task 11's follow-up once teardown is proven.
-   Phases 2 and 3 get their own plans after phase 1 has run.
