# Phase 3, part B: review depth, hygiene and the long tail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the review chain a peer step whose findings only count once code has run, make review and QA records hard to forge or to repeat blindly, and turn the long-tail backlog into designed, ordered items.

**Architecture:** Slice 13 is one branch and one version bump, built test-first in nine tasks; most of it lives in `bin/qa.mjs`, the stop gate and the guard, so a person makes it in an interactive session. Slice 14 is a backlog of twelve items, each its own branch and bump; every item starts with a design note and its implementation tasks are an outline to refine after that note. Behaviour is ported from the source fork where the spec cites it, never its code.

**Tech Stack:** Node ESM (`node --test`, Prettier 3.2.5), bash 3.2, `git`, `gh`, docker compose behind the fake in `test/no-docker.mjs` (loaded by `test/isolate-state.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (slice 13 "review depth" and slice 14 "hygiene and the long tail"; also its Constraints, Non-goals, Anti-goals, Dependencies, Do not regress, Left to the builder). Read `AGENTS.md` first.

## Global Constraints

-   Nothing names a company, tracker site, project key or host; commit SHAs of the source fork may appear in commit messages, never in tracked files.
-   Every behavioural change in a file `AGENTS.md` lists ("needs a test in `test/`") has a failing test first, in the same task. A new script that holds behaviour is added to that list in `AGENTS.md`.
-   A new setting goes in all four places: `config.json`, `scripts/config.mjs` (validation), `settings/options.json` (group, title, type, scope hint), `docs/reference.md`.
-   `README.md` and `docs/reference.md` stay in step with commands and flow. At the end of every slice or item: `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `claude plugin validate .` all pass. Do not run `npm install`.
-   Shell scripts run on bash 3.2 (no `mapfile`, no associative arrays). A test imports `./isolate-state.mjs`, never reaches the real docker and never stops a process it did not start.
-   Enforcement files (`bin/qa.mjs`, `scripts/guard-lib.mjs`, `scripts/guard-paths.mjs`, `scripts/stop-gate*.mjs`, `hooks/`, `settings.factory.json`) change only in an interactive session by a person, never in a ticket run or by the improver.
-   New behaviour that changes what an existing user sees defaults off (`review.peer.enabled` is `false`).
-   Versions (`.claude-plugin/plugin.json`): phase 1 ends at 0.31.0, phase 2 takes 0.32.0 to 0.35.0, phase 3 part A takes 0.36.0 to 0.38.0. Slice 13 is **0.39.0**. Each slice 14 item takes the next minor **in the order it is actually executed** (0.40.0, 0.41.0, ...); the numbers in the recommended order below hold only if that order is kept. Nothing is committed or pushed until the owner asks; a worktree per slice or item, branch `feat/<name>`.

## Review Focus

-   A peer finding marked confirmed whose run id is missing, was made at another head, or never started counts as unconfirmed and does not block (Task 3).
-   `review.peer.promptsFrom` naming a folder outside the repository, a path with `..`, or a folder missing one of the three prompt files ends in a recorded skip naming the problem, never a crash or a silent pass (Task 1).
-   A review record from 0.38.x or earlier has no ledger line: `verify` says the record predates the ledger and the review must run again, instead of a bare hash mismatch; two reviewers in different worktrees appending at once both leave whole lines (Task 7).
-   Two QA failures whose assertions differ only in a port, a timestamp, a hex id, letter case or spacing have the same fingerprint; the same text on a different case slug does not (Task 8).
-   A finding that moved to another line between rounds, same file, severity and note, is still flagged as a repeat; a carried record (made before a base merge) is not counted as a new round (Task 9).

---

## Slice 13: review depth (0.39.0)

**Made by a person in an interactive session, never by a ticket run.** Tasks 2, 3, 4, 7, 8 and 9 change `bin/qa.mjs`, `scripts/guard-lib.mjs` and `scripts/stop-gate-lib.mjs`, which the improver may not edit (`guard-lib.mjs:1480-1482`) and no factory agent may touch.

Verified at 0.26.1: the reviewer's shell allows `qa.mjs review` and `learnings` plus git reads (`guard-lib.mjs:778-790`) and the repository's tests (`REVIEWER_EXTRA`, `:792-797`); reviewers and debuggers may not edit files (`:1465`); `.dev-factory/review` is run state no agent writes (`guard-paths.mjs:398`, `guard-lib.mjs:1496`). `review record` checks only that run.json names a reviewer for that axis (`bin/qa.mjs:1225-1235`); `verify --require-review` checks `by === 'reviewer'` and the blocking count (`:964-971`). The reviewer's stop condition is the file `review/<head>-<axis>.json` (`stop-gate-lib.mjs:39-45`) and `handoff.mjs` waits on the same file, accepting phases `review:[a-z]+` only (`handoff.mjs:27,66-69`). The axis is not validated by `run-context.mjs` (it only checks `key` and `role`). `skills/review/SKILL.md:50` is the line the spec cites. `docs/reference.md:769` says a reviewer never runs tests, which the guard and `agents/factory-reviewer.md:12` contradict; Task 5 corrects it.

Design calls made here (change any): the peer step runs after the last triggered specialist step and is one more axis, `peer`, in `bin/qa.mjs`; its find and verify stages write their output through `qa.mjs review stage`, so the reviewer stays without a Write tool and `.dev-factory/review/` stays guarded; claims are executed through `qa.mjs review run`, which logs each command, exit code and a redacted tail, and a confirmed finding must cite such a run made at the same head; a confirmed Critical counts like a confirmed High.

### Task 1: the `review.peer` setting and the prompts it points at

**Files:**

-   Create: `scripts/peer-lib.mjs`, `skills/review/peer/find.md`, `skills/review/peer/verify.md`, `skills/review/peer/recheck.md` (the plugin's own prompts, written fresh)
-   Modify: `config.json` (`review.peer: {"enabled": false, "promptsFrom": null}`), `scripts/config.mjs` (validate: `enabled` boolean; `promptsFrom` null or a non-empty relative path with no `..` segment), `settings/options.json` (two rows, group "Review and QA", scope hint `project`), `docs/reference.md` (Review table), `AGENTS.md` (add `scripts/peer-lib.mjs` to the test list)
-   Test: `test/peer.test.mjs` (new), `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Produces: `PEER_STAGES = ['find', 'verify', 'recheck']`; `peerPrompts({ config, root, pluginRoot }): { ok: true, dir, files: { find, verify, recheck } } | { ok: false, reason: string }`. `promptsFrom` null → `<pluginRoot>/skills/review/peer`; otherwise resolved against `root` and refused when it leaves `root`, is absolute, or lacks a stage file (the reason names the file). CLI: `node scripts/peer-lib.mjs prompts --worktree W` prints that object, exit 0 when `ok`, 1 otherwise.

-   [ ] **Step 1: Write failing tests** in `test/peer.test.mjs`: `with promptsFrom null the plugin's three prompts are used`, `a repository folder with all three files is used`, `a missing verify.md gives ok:false naming verify.md`, `promptsFrom with .. or an absolute path gives ok:false and reads nothing outside the repository`. In `test/config.test.mjs`: `review.peer.enabled must be true or false`, `review.peer.promptsFrom must be null or a relative path inside the repository`. In `test/settings-catalog.test.mjs`: the two new rows have group, title and type.
-   [ ] **Step 2:** `node --test test/peer.test.mjs test/config.test.mjs test/settings-catalog.test.mjs`. Expected: the new tests FAIL (`peer-lib.mjs` does not exist).
-   [ ] **Step 3: Implement** the setting in the four places, `peerPrompts` and the CLI. Write the three prompts: find (list candidate defects in the diff, each with file, line, the claim and the command that would show it), verify (run each claim's command through `qa.mjs review run`, mark it confirmed only when the run shows it, otherwise unconfirmed with the reason), recheck (re-read each confirmed finding against the code and the run log, drop any the run does not support, then record once).
-   [ ] **Step 4:** Same command. Expected: PASS.

### Task 2: peer stages and executed claims in `qa.mjs`

**Files:**

-   Modify: `bin/qa.mjs` (`ALL_AXES` gains `peer` as its own constant `PEER_AXIS`, not part of `SPECIALIST_AXES`; new `reviewStage`, `reviewRun`; `main` `review` branch; header usage lines)
-   Test: `test/qa.test.mjs`

**Interfaces:**

-   Consumes: `PEER_STAGES` from `scripts/peer-lib.mjs`.
-   Produces: `reviewStage({ root, stage, head, findings }): { stage, head, file }` writes `.dev-factory/review/peer/<head>-<stage>.json` (`stage` find or verify; `findings` parsed with the usual rules plus, for verify, `confirmed: boolean` and `runs: number[]`); refused when HEAD is not `head`, the tree is dirty, verify comes before find at that head, or a stage file already exists. `reviewRun({ root, head, command, timeoutMs = 600000, patterns, secrets }): { id, exitCode, ms, file }` runs the command with `bash -c` in `root`, keeps a redacted 8 KB tail (the existing `logTail`) and appends `{ id, head, command, exitCode, ms, sha256 }` to `.dev-factory/review/peer/<head>-runs.json`. CLI: `qa.mjs review stage --stage find|verify --head SHA --findings JSON` and `qa.mjs review run --head SHA -- CMD...`, both only for a reviewer whose run.json has `axis` `peer` and `stage` equal to the stage (run is allowed in `verify` and `recheck`).

-   [ ] **Step 1: Write failing tests** in `test/qa.test.mjs` with a temp repo and run.json `{role:'reviewer', axis:'peer', stage:'find'}`: `review stage find writes the find file at HEAD`, `review stage verify before find is refused`, `a second find at the same head is refused`, `review run records the exit code and a redacted tail and numbers runs from 1`, `review run is refused in the find stage`, `a non-reviewer or a reviewer of another axis cannot stage or run`.
-   [ ] **Step 2:** `node --test test/qa.test.mjs`. Expected: the new tests FAIL.
-   [ ] **Step 3: Implement** both functions and the CLI branches with the signatures above. The timeout is a constant in `qa.mjs`, not a setting.
-   [ ] **Step 4:** Same command. Expected: PASS.

### Task 3: only the re-check records, only a confirmed High blocks, only the scheduler skips

**Files:**

-   Modify: `bin/qa.mjs` (`reviewRecord` for axis `peer`; `blocking` reads confirmed findings for `peer`; new `reviewSkip`; `reviewStatus` and `verify` require `peer` when `review.peer.enabled` is true; `main` passes `cfg().review?.peer`)
-   Test: `test/qa.test.mjs`

**Interfaces:**

-   Consumes: the stage files and run log of Task 2.
-   Produces: `reviewRecord({ ..., axis: 'peer' })` is refused unless run.json `stage` is `recheck`, the find and verify files exist at that head, and the specialist steps `triggeredAxes` names are clean; each finding with `confirmed: true` must cite `runs` whose ids exist in that head's run log, otherwise it is stored as `confirmed: false`. `blocking(counts)` for `peer` = confirmed Critical + confirmed High (`counts.confirmedBlocking`). `reviewSkip({ root, axis: 'peer', head, reason }): record` writes `<head>-peer.json` with `{ skipped: true, reason, by: 'scheduler' }`; `qa.mjs review skip --axis peer --head SHA --reason TEXT` refuses any run.json role other than none or the one the scheduler left (the guard refusal in Task 4 is the real barrier). `reviewStatus({ ..., peer })` adds `peer` to the required axes when `peer.enabled`; `verify` accepts a peer record `by: 'reviewer'` or a skip `by: 'scheduler'` with a reason of at least 20 characters, and reports `peerSkipped: <reason>`.

-   [ ] **Step 1: Write failing tests**: `a peer record in the find or verify stage is refused`, `a peer record without the verify file is refused`, `an unconfirmed High does not block`, `a confirmed High citing a run made at this head blocks`, `a confirmed High citing a missing run id is stored unconfirmed and does not block`, `with review.peer.enabled off verify does not ask for a peer record`, `with it on verify fails without one and passes with a scheduler skip that gives a reason`, `a skip record written by a reviewer is not accepted by verify`.
-   [ ] **Step 2:** `node --test test/qa.test.mjs`. Expected: the new tests FAIL.
-   [ ] **Step 3: Implement** as specified; keep the record shape of the other axes unchanged.
-   [ ] **Step 4:** `node --test test/qa.test.mjs test/automerge.test.mjs`. Expected: PASS (auto-merge reads the same verify).

### Task 4: the guard, the stop gate and the hand-off know the stages

**Files:**

-   Modify: `scripts/guard-lib.mjs` (refuse `qa.mjs review skip` to every factory agent, beside the rule that refuses `run-context.mjs write`; judge the command after `qa.mjs review run --` by the reviewer's own rules, exported as `reviewerMayRun(command): boolean` from `REVIEWER_ALLOWED` and `REVIEWER_EXTRA`), `scripts/stop-gate-lib.mjs` (`decide` for `role reviewer, axis peer`: `find` and `verify` finish on their stage file, `recheck` on `<head>-peer.json`), `scripts/stop-gate.mjs` header comment, `scripts/handoff.mjs` (phase `peer:find|verify` done on the stage file; `review:peer` unchanged), `scripts/run-context.mjs` (nothing to change: `write` merges any field; document `stage` in its header)
-   Test: `test/guard.test.mjs`, `test/stop-gate.test.mjs`, `test/concurrent.test.mjs` (where `handedOff` cases live)

-   [ ] **Step 1: Write failing tests**: `review skip is refused for a builder, a reviewer and a debugger`, `review run -- npm test is allowed for a peer reviewer`, `review run -- git push is refused`, `review run -- rm -rf . is refused`; `a peer reviewer in the find stage may stop once the find file exists at HEAD`, `in the recheck stage only the peer record lets it stop`; `parseFor accepts peer:find and peer:verify`, `handedOff peer:verify is done when the verify file exists at HEAD`.
-   [ ] **Step 2:** `node --test test/guard.test.mjs test/stop-gate.test.mjs test/concurrent.test.mjs`. Expected: the new tests FAIL.
-   [ ] **Step 3: Implement** as listed. `mayRecordBlock` is not touched here (phase 1 Task 14 owns it).
-   [ ] **Step 4:** Same command plus `test/agent-binding.test.mjs`. Expected: PASS.

### Task 5: the scheduler runs the peer step, and the prose says how

**Files:**

-   Modify: `commands/tick.md` section 4 step 6 (after the specialist steps: when `review.peer.enabled` is true run `node "${CLAUDE_PLUGIN_ROOT}/scripts/peer-lib.mjs" prompts --worktree <worktree>`; `ok:false` → `qa.mjs review skip --axis peer --head <HEAD> --reason "<reason>"`; otherwise three dispatches of `factory-reviewer`, each preceded by `run-context.mjs write` with `axis` `peer` and `stage` find, verify, recheck, waited on with `peer:find`, `peer:verify`, `review:peer`; blocking peer findings go to the same fix step), `agents/factory-reviewer.md` (description and the peer method; read the stage's prompt file the dispatch names), `skills/review/SKILL.md` (table row for `peer`, the three rules), `commands/build.md` and `commands/quick.md` only if they dispatch reviewers (check), `docs/reference.md` (review section; correct line 769, reviewers may run the repository's tests), `README.md` if it lists the review steps
-   Test: `test/commands.test.mjs`, `test/agents.test.mjs`, `test/docs.test.mjs`

-   [ ] **Step 1: Write failing tests**: in `test/commands.test.mjs`, `tick runs the peer step only when review.peer.enabled is true and records a skip with the reason when the prompts are missing` (asserts `review skip --axis peer` and `peer-lib.mjs" prompts` appear in `commands/tick.md`); in `test/agents.test.mjs`, `the reviewer names the peer axis and its three stages`.
-   [ ] **Step 2:** `node --test test/commands.test.mjs test/agents.test.mjs`. Expected: FAIL.
-   [ ] **Step 3:** Write the prose. A skip comes only from the scheduler; a reviewer that cannot read its prompt says so in its final line and the scheduler skips.
-   [ ] **Step 4:** `node --test test/commands.test.mjs test/agents.test.mjs test/docs.test.mjs`. Expected: PASS.

### Task 6: a test-quality checklist for the standards step

**Files:**

-   Modify: `skills/review/SKILL.md` (a "Test quality (standards step)" section), `agents/factory-reviewer.md` step 4 (point at it)
-   Test: `test/agents.test.mjs` (reads `skills/review/SKILL.md` as well; no skills test file exists at 0.26.1)

-   [ ] **Step 1: Write the failing test** `the standards checklist rates a test that mocks the unit under test, or would pass with the change reverted, as High`: asserts the skill holds both phrases and the word `High` in that section, and the agent file names the section.
-   [ ] **Step 2:** `node --test test/agents.test.mjs`. Expected: FAIL.
-   [ ] **Step 3:** Write the checklist: a test that mocks the unit under test is High; a test that would pass with the change reverted is High (judged by reading the assertions against the diff; the standards reviewer cannot revert, so a claim that needs a run belongs to the peer step); an assertion that only checks a mock was called, a snapshot accepted without review, a skipped or focused test left in. Medium for missing edge cases that are not criteria, as today.
-   [ ] **Step 4:** Same command. Expected: PASS.

### Task 7: a ledger of review record hashes, checked by `verify`

**Files:**

-   Modify: `bin/qa.mjs` (`reviewRecord` and `reviewSkip` append to the ledger after writing; `reviewAt` returns the record's file; `verify` with `requireReview` checks each record it relies on), `docs/reference.md`
-   Test: `test/qa.test.mjs`

**Interfaces:**

-   Produces: `ledgerFile(env = process.env) = <stateDir(env)>/review-ledger.jsonl` (`stateDir` from `scripts/state-env.mjs`; the state folder is already refused to agents' shell and edits, `guard-paths.mjs:349-355`). One line per write, `{ worktree: <real path>, file: <path relative to the worktree>, sha256, at }`, appended with a single `fs.appendFileSync`. `ledgerProblem(root, file): string | null`: null when the newest line for that worktree and file has the file's hash; `"<file> predates the review ledger; run the review again"` when there is no line; `"<file> changed since it was recorded"` when the hash differs.

-   [ ] **Step 1: Write failing tests**: `verify passes for records written by review record`, `verify fails naming the file when a record is edited after recording`, `a record copied in by hand with no ledger line fails with "predates the review ledger"`, `two records appended from two worktrees at once leave two whole lines` (spawn two `qa.mjs review record` processes), `a carried record (made before a base merge) is checked under its own file name`.
-   [ ] **Step 2:** `node --test test/qa.test.mjs`. Expected: FAIL.
-   [ ] **Step 3: Implement.** The ledger raises the bar against a committed script or test that writes a record; it does not stop one that also writes the ledger, and the reference says so.
-   [ ] **Step 4:** Same command plus `test/automerge.test.mjs`. Expected: PASS.

### Task 8: a QA failure that repeats is refused the third time

**Files:**

-   Modify: `bin/qa.mjs` (`failureFingerprint`, `record` with `--status fail`, `start`), `skills/qa/SKILL.md` section 4, `commands/tick.md` section 6 (a reason starting `QA failure repeats` is a `factory` block, like `QA fix budget spent`), `scripts/run-record.mjs` (`qaFingerprints` in the ticket record), `docs/reference.md`
-   Test: `test/qa.test.mjs`, `test/improve.test.mjs` (run-record cases), `test/commands.test.mjs`

**Interfaces:**

-   Produces: `failureFingerprint(slug, assertion): string` = sha256 of `slug + '\n' + normalised`, where `normalised` lowercases, replaces runs of digits and hex ids of 7 or more characters with `#`, drops quotes and collapses whitespace (the same idea as the repeated-environment-failure rule, `tick.md:76`). A failed case stores `c.fingerprint`. `record --status fail` that makes the third run of the ticket with that fingerprint stores the result, then exits 4 with `QA failure repeats: <slug> failed the same way in 3 runs; write .dev-factory/blocked.json with a reason starting "QA failure repeats"`. `start` refuses (exit 4, same text) while any fingerprint appears in 3 runs of the key.

-   [ ] **Step 1: Write failing tests**: `two assertions that differ only in a port, a timestamp and case share a fingerprint`, `the same assertion on another slug does not`, `the third identical failure is kept on record and exits 4`, `start after it is refused with QA failure repeats`, `two identical failures and a different third do not trip it`, `the ticket record lists the fingerprints`, and in `test/commands.test.mjs` `tick blocks QA failure repeats as a factory block`.
-   [ ] **Step 2:** `node --test test/qa.test.mjs test/improve.test.mjs test/commands.test.mjs`. Expected: FAIL.
-   [ ] **Step 3: Implement.** `failedRunCount` and the fix budget are unchanged; the two limits are independent.
-   [ ] **Step 4:** Same command. Expected: PASS.

### Task 9: a finding that repeats across review rounds is flagged; the slice gate

**Files:**

-   Modify: `bin/qa.mjs` (`findingFingerprint`, `reviewRecord` marks repeats, `reviewStatus` reports them), `commands/tick.md` section 4 step 6.4 (the fix dispatch names repeated findings as "raised in round N and not fixed"; the block reason after the last round lists them), `scripts/run-record.mjs` (`reviewRepeats`), `docs/reference.md`, `.claude-plugin/plugin.json` (0.39.0)
-   Test: `test/qa.test.mjs`, `test/improve.test.mjs`, `test/commands.test.mjs`

**Interfaces:**

-   Produces: `findingFingerprint(axis, f): string` = sha256 of `axis`, `f.file`, `f.severity` and the note normalised as in Task 8 (the line is left out: it moves between rounds). `reviewRecord` sets `f.repeatOf = <earliest round>` on a finding whose fingerprint appears in an earlier round's record of the same axis at another head; `reviewStatus().axes[axis].repeated` = the count. Rounds are counted by distinct heads with a spec record, as today; a carried record is not a new round.

-   [ ] **Step 1: Write failing tests**: `a finding moved to another line with the same file, severity and note is flagged with repeatOf 1`, `a reworded note is not flagged` (documents the limit), `review status reports repeated per axis`, `a carried record does not count as a round`, `the ticket record carries reviewRepeats`, and in `test/commands.test.mjs` `the fix dispatch names repeated findings`.
-   [ ] **Step 2:** `node --test test/qa.test.mjs test/improve.test.mjs test/commands.test.mjs`. Expected: FAIL.
-   [ ] **Step 3: Implement.** Flag only; nothing new blocks.
-   [ ] **Step 4:** Bump to 0.39.0 and run the full gate (Global Constraints). Expected: all pass.

---

## Slice 14: hygiene and the long tail (0.40.0 onwards)

The spec calls this an unscheduled backlog whose items each get a design before they are planned (spec, "Calls made by the designer"). The owner asked for it to be planned anyway, so each item below has a **Design first** task whose deliverable is a design note under `docs/superpowers/specs/` and whose exit criterion is named; the tasks after it are an **outline, refine after the design note**, at the granularity the current code justifies. Where the spec gives only a noun phrase, what is unknown is listed rather than invented. The fork commit the spec cites for one item (`47ec5e7`) could not be read here: unverified.

### Groups and recommended order

Five groups: machine hygiene (14.1), agent harness (14.2 to 14.5), QA and its environment (14.6 to 14.9), measurement (14.10), docs and examples (14.11, 14.12). Recommended order, with the version each takes if the order is kept:

-   **0.40.0, 14.1 garbage collection and disk check.** Unattended passes fill the disk with images and worktrees; nothing else helps if a pass dies of a full disk.
-   **0.41.0, 14.2 binding liveness by pid and start time.** Small and enforcement-adjacent; bindings are judged by age alone today, and every later concurrent run benefits.
-   **0.42.0, 14.3 telemetry tools for every role.** Frontmatter plus guards that already exist; cheap.
-   **0.43.0, 14.4 builder effort and compaction window.** Settings work on the dispatch path only.
-   **0.44.0, 14.5 MCP config fidelity in `managed.json`.** Self-contained in `scripts/mcp-scope.mjs` once the design says what fidelity means.
-   **0.45.0, 14.6 per-pass QA retry counts.** Touches the counting slice 13 Task 8 just changed; do it while that is fresh.
-   **0.46.0, 14.7 `environment.hosts`.** Probe and `env.json` already carry `hosts`; the setting decides how much of that a repository controls.
-   **0.47.0, 14.8 QA accounts model and `qa-env.sh`.** Needs 14.7's host model; feeds 14.9.
-   **0.48.0, 14.9 Maestro-MCP sign-in.** Builds on the accounts model.
-   **0.49.0, 14.10 `qa.mjs bench`.** Slice 8 holds back its bench section until this exists; otherwise independent.
-   **0.50.0, 14.11 neutral `examples/` profiles.** Best written once hosts and accounts exist, so the examples show the final shape.
-   **0.51.0, 14.12 split `docs/reference.md`.** Last: every earlier item edits `docs/reference.md`, and a split while they are in flight conflicts with all of them.

These numbers assume this order. If an item is taken earlier or later, it takes the next free minor at the time it is executed.

### 14.1 Image, network and worktree garbage collection, and a disk check at pass start

**Purpose:** a machine that runs passes for weeks keeps enough disk to build.

**Files it would touch (verified):** `scripts/e2e-env.sh` (`do_sweep`, `:587-607`, already removes the containers, networks and volumes of orphan `df-*` projects, so network GC exists for those; images built per project are never removed), `scripts/cleanup.mjs` (400 lines; prunes nothing today), `scripts/tick.sh` (91 lines; the start of a pass is `:32-49`, doctor then `frontier.mjs check`, with no disk check), `scripts/worktree.mjs` (worktree root), `config.json` / `scripts/config.mjs` / `settings/options.json` / `docs/reference.md` (any threshold), `scripts/guard-lib.mjs:1381` (refuses `docker ... prune` to agents; GC must run from the scheduler's scripts by label and name, never as an agent's prune).

**Unknown:** which images count as the factory's (compose names them after the `df-<key>` project, but a repository's own base images are shared); how old a worktree must be, and in what state (merged, blocked, no PR), before it may go; the disk threshold and what a pass does below it (abort with `tick: aborted`, or only refuse new claims).

-   [ ] **Design first:** write `docs/superpowers/specs/<date>-gc-and-disk-check-design.md`. **Exit criterion:** it names the image selector, the worktree states that may be removed and the backup rule (the existing `~/.dev-factory/backups/` diff backup), the threshold setting and its default, the pass behaviour below it, and the tests; the owner approves it.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/e2e-env.test.mjs` with the fake docker that `sweep` removes `df-*` images whose project is gone and keeps a live project's; (b) failing tests in `test/cleanup.test.mjs` (injected `run`) for worktree removal of merged tickets only, never one with unpushed work; (c) a `disk` check in `tick.sh` before `frontier.mjs check`, with a test in `test/preflight.test.mjs`; (d) the setting in four places; (e) docs.

### 14.2 A pid-and-start-time check for binding liveness

**Purpose:** a binding of an agent that died stops counting at once, and a reused pid is never taken for the dead agent.

**Files it would touch (verified):** `scripts/run-context.mjs` (497 lines; a binding is `{ worktree, role, at }` and is live only by age, `MAX_BINDING_AGE_MS` twelve hours at `:94-99`; no pid is recorded), `scripts/guard-lib.mjs` (where the Bash hook records the binding), `scripts/e2e-env.sh:478,604` and `scripts/cleanup.mjs:140,367` (the ports lock is judged by `kill -0` alone), the walk lock from phase 1 Task 15.

**Unknown:** which pid stands for a subagent (a hook process's parent is the session, which every agent of that session shares, so pid liveness may say nothing about one subagent: unverified); whether `ps -o lstart=` is precise enough to tell a reused pid on macOS (second resolution); whether the locks should move to the same check in this item or later.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-binding-liveness-design.md`. **Exit criterion:** a reproduction on the owner's Mac shows which pid a hook can see for a subagent and whether it differs between two subagents of one session; the note says what is recorded, how start time is read, and which locks adopt it. If the pid is the shared session's, the note says the check applies to the session, not the agent, and the owner decides whether the item is still worth doing.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/agent-binding.test.mjs`: a binding whose pid is gone is not live; a binding whose pid is alive with another start time is not live; age still ends a binding; (b) record `pid` and `startedAt` at bind; (c) the same `alive({ pid, startedAt })` helper for the ports lock and walk lock, with tests in `test/cleanup.test.mjs` and `test/e2e-env.test.mjs`.

### 14.3 Telemetry tools for every role

**Purpose:** a builder, reviewer, researcher, improver or promoter can read telemetry when `telemetry.allowedRoles` lets it.

**Files it would touch (verified):** `agents/factory-builder.md`, `factory-reviewer.md`, `factory-researcher.md`, `factory-improver.md`, `factory-promoter.md` (at 0.26.1 only `agents/factory-debugger.md:4` lists the Sentry and Axiom tools), `scripts/mcp-guard-lib.mjs` (already applies `telemetry.allowedRoles`, documented at `docs/reference.md:610`), `skills/telemetry/`, `docs/reference.md`.

**Unknown:** whether the default for `telemetry.allowedRoles` (`[]`, every role the tools allow) stays, given that adding the tools widens who reads by default; that is an anti-goal question ("defaults that change what existing users see") for the design.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-telemetry-every-role-design.md`. **Exit criterion:** it fixes the default of `telemetry.allowedRoles` after the change (keep `[]`, or ship `["debugger"]` so nothing widens without a choice), the tool names per role, and the tests.
-   [ ] Outline, refine after the design note: (a) failing test in `test/agents.test.mjs` that each role lists the telemetry tools; (b) failing test in the MCP guard tests that a role outside `allowedRoles` is refused; (c) frontmatter and docs.

### 14.4 Builder effort and compaction window

**Purpose:** the builder's effort and context window are settings like the other roles'.

**Files it would touch (verified):** `config.json` (`models.effort` `"high"` and `models.efforts` for debugger, researcher and improver only, `:145-150`), `scripts/config.mjs` (`agentSettings`, `:286-292`, already reads `models.efforts.<role>`, so a builder effort works today if set), `settings/options.json`, `docs/reference.md`, `commands/tick.md:5` (passes `model` and `effort` to every dispatch).

**Unknown:** "compaction window" is a bare noun phrase: no setting, script or Agent-tool parameter in this plugin names one, and whether the Agent tool or `claude -p` accepts such a value is not verified. Without it the item is only a default for `models.efforts.builder`.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-builder-effort-design.md`. **Exit criterion:** it states, with a reference to the Claude Code documentation, whether a compaction or context window can be set per dispatch or per session; names the setting(s) and defaults; or records that compaction cannot be set and narrows the item to `models.efforts.builder`.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/config.test.mjs` (`agent builder` prints the builder effort; validation); (b) the setting(s) in four places; (c) `tick.md` passes any new value.

### 14.5 MCP config fidelity in `managed.json`

**Purpose:** what the factory added can be removed or repaired exactly as it was added.

**Files it would touch (verified):** `scripts/mcp-scope.mjs` (`managedFile` `:108`, atomic `writeManaged` `:153-159`, `applySync` writes it `:236-281`; the record holds id lists only, `{ mcp: { user: [ids], local: { [repo]: [ids] } }, plugins: {...} }`, `:137-149`), `scripts/mcp.mjs`, `scripts/factory-settings.mjs`, `test/` cases for both.

**Unknown:** what "fidelity" must cover: the full server config the factory wrote (command, arguments, variable names, never values), a hash of it to detect a person's later edit, or both; and whether a server a person changed after the factory added it still counts as the factory's to remove (the rule "never removes a server or plugin it did not add" in `AGENTS.md` applies).

-   [ ] **Design first:** `docs/superpowers/specs/<date>-managed-json-fidelity-design.md`. **Exit criterion:** it fixes the record shape (with a migration from id lists), what is compared before a removal, the behaviour when a person edited the entry, and the tests.
-   [ ] Outline, refine after the design note: (a) failing tests that the record keeps the added config without secret values and reads an old id-list file; (b) a removal of an entry a person changed is refused with a message; (c) implement and document.

### 14.6 Per-pass QA retry counts

**Purpose:** spec: "per-pass QA retry counts (`47ec5e7`)". The fork commit is unverified here.

**Files it would touch (verified):** `bin/qa.mjs` (`failedRunCount`, `:253-268`, counts failed runs per worktree, and `start` refuses past `caps.maxQaFixAttempts`, `:289-298`), `scripts/run-record.mjs` (`qaAttempts` is the number of run files, `:37,55`), `commands/tick.md:117` (the run comment carries `qa_attempts`).

**Unknown:** whether the item means counting QA retries per pass instead of per worktree (so a resumed ticket gets a fresh budget each pass), or reporting the count per pass in the run record; the fork commit would say, and it could not be read.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-qa-retry-counts-design.md`. **Exit criterion:** the fork commit is read and its behaviour stated in plain words; the note picks one meaning, says how it interacts with slice 13's repeated-failure fingerprint, and names the tests.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/qa.test.mjs` for the chosen count; (b) implement in `qa.mjs` (person, enforcement file); (c) record it in `run-record.mjs` with a test in `test/improve.test.mjs`.

### 14.7 `environment.hosts`

**Purpose:** a bare noun phrase in the spec.

**Files it would touch (verified):** `scripts/e2e-env.sh` (writes `hosts` into `env.json` for a direct device stack, `docs/reference.md:995`), `scripts/probe-lib.mjs` (probe may reach hosts `env.json` names, `docs/reference.md:1043`), `config.json` (`environment` has no `hosts` key today, `:152-168`).

**Unknown:** whether the setting lists extra hosts `qa.mjs probe` may reach, names hosts the stack must resolve (an `/etc/hosts`-style map for compose), or both.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-environment-hosts-design.md`. **Exit criterion:** it fixes the meaning, the shape and validation, that a host entry never widens probe to an address outside this machine without the owner writing it, and the tests.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/config.test.mjs` and the probe tests; (b) the setting in four places; (c) `e2e-env.sh` copies it into `env.json`, with a test in `test/e2e-env.test.mjs`.

### 14.8 The QA accounts model and `qa-env.sh`

**Purpose:** QA accounts are described once and handed to a walk without the password reaching a transcript.

**Files it would touch (verified):** `scripts/e2e-env.sh` (remote accounts: names of `DF_REMOTE_<ENV>_<ACCOUNT>_USER` and `_PASSWORD` recorded in `env.json`, `:27-30`; `environments.<env>.remote.accounts`, `docs/reference.md:975-985`), `scripts/qa-login.sh`, `scripts/doctor.sh` (checks each account's variables). No `qa-env.sh` exists at 0.26.1.

**Unknown:** what `qa-env.sh` does that `e2e-env.sh up --remote` and `qa-login.sh` do not (accounts for a local stack, seeding them, or exporting the account names to a case); how accounts are declared for a local stack; where seeding would run.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-qa-accounts-design.md`. **Exit criterion:** it defines the accounts model for local and remote stacks, the commands of `qa-env.sh`, that values never appear in arguments, output or evidence, and the tests; it confirms the factory still never creates accounts on a deployed environment.
-   [ ] Outline, refine after the design note: (a) failing tests for `qa-env.sh` with fakes; (b) the model's setting in four places; (c) the guard's refusal of `DF_REMOTE_*` names extended to the new variables, with a test in `test/guard.test.mjs` (person).

### 14.9 Maestro-MCP sign-in

**Purpose:** a mobile walk signs the QA account in through the Maestro MCP server, not only through `qa-login.sh`.

**Files it would touch (verified):** `scripts/qa-login.sh` and `qa/maestro/login.yaml` (`docs/reference.md:579`), `config.json` `mobile.login` (`:212-217`), `skills/qa/SKILL.md:35`.

**Unknown:** how the password reaches a flow run through the MCP server without entering the agent's transcript (the MCP `run` tool takes `env`, which the agent would write); this may make the item unsafe as stated.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-maestro-mcp-sign-in-design.md`. **Exit criterion:** it shows a path where the agent never holds the value, or concludes there is none and closes the item.
-   [ ] Outline, refine after the design note: (a) failing test that the skill never asks the agent to pass a password; (b) implement; (c) docs.

### 14.10 `qa.mjs bench`

**Purpose:** a bare noun phrase; slice 8 holds back its report's bench section until it exists.

**Files it would touch (verified):** `bin/qa.mjs` (command table `:1144-1276`, header `:5-29`), `docs/reference.md` (QA evidence table `:1026-1037`).

**Unknown:** what is benchmarked (page or endpoint timings during a walk, test-suite duration, before and after the change) and against what baseline.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-qa-bench-design.md`. **Exit criterion:** it defines the measurement, where results are stored, how a regression is judged, and what the slice 8 report shows.
-   [ ] Outline, refine after the design note: (a) failing tests in `test/qa.test.mjs`; (b) implement (person, enforcement file); (c) the report section.

### 14.11 Neutral `examples/` profiles with a test

**Purpose:** example `.devfactory/` settings and QA profiles a new repository can copy, free of any organisation.

**Files it would touch (verified):** no `examples/` folder at 0.26.1 (not listable from here: confirm); `qa/profiles.yaml` is the default profile set; `test/hygiene.test.mjs` sweeps tracked files for names that must not appear.

**Unknown:** which examples (web, mobile, service, compose stack), and whether they are settings only or also QA cases.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-examples-design.md`. **Exit criterion:** it lists the examples and the test that proves each one passes `config.mjs validate` and the QA profile reader.
-   [ ] Outline, refine after the design note: (a) failing test `test/examples.test.mjs` that every example validates and names no company, host or project key; (b) the files; (c) a link from `README.md`.

### 14.12 Split `docs/reference.md`

**Purpose:** the reference is 1,210 lines with 24 top-level sections (`## Contents` at line 13 to `## Known limits` at 1197); split it by section without breaking links.

**Files it would touch (verified):** `docs/reference.md`, `README.md` (`test/docs.test.mjs:86` requires a link to `docs/reference.md`), `test/docs.test.mjs` (`:36-46` reads only `README.md` and `docs/reference.md` for command lines in code blocks; `:48-72` checks relative links and anchors across all tracked docs), every doc that links an anchor in it.

**Unknown:** the cut (by audience, or one file per top-level section) and whether `docs/reference.md` stays as an index.

-   [ ] **Design first:** `docs/superpowers/specs/<date>-reference-split-design.md`. **Exit criterion:** it gives the file list with the sections each holds, keeps `docs/reference.md` as the index the README links, and says how `test/docs.test.mjs:38` reads all the parts.
-   [ ] Outline, refine after the design note: (a) failing test change in `test/docs.test.mjs` that reads every `docs/reference/*.md` part for command lines; (b) move the sections and fix every anchor; (c) `node --test test/docs.test.mjs test/hygiene.test.mjs` passes.

---

## Not in this plan, on purpose

-   Phase 1 Task 14's `mayRecordBlock` change for reviewers: owned there; slice 13 builds on whichever state it is in.
-   A sandboxed revert for the standards step ("passes with the change reverted"): the reviewer may not write, so such a claim is settled only by the peer step's executed runs; letting a reviewer create a throwaway worktree is a guard change the spec does not ask for.
-   Making a repeated review finding block: the spec says flag; blocking would change what users see.
-   An HMAC or signature for the review ledger: a key in the state folder is as reachable as the ledger itself, so it adds nothing over Task 7 without a secret the run cannot read.
-   Any slice 14 implementation detail beyond the outlines: each design note decides it, and the plan for that item is refined then.
