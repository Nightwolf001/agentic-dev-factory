# Slice 14: backlog decisions

Date: 2026-12-03. Each item below is a ruling: the owner's answer or, where the owner said "you decide", the factory's choice and the reason. These close the "Design first" step of each item in `docs/superpowers/plans/2026-12-02-phase-3b-review-depth-and-backlog.md`. Every new behaviour that changes what an existing user sees is behind a setting, unless the owner ruled otherwise below.

## 14a: stacks (two known gaps)

### Gap A: a chained stack must rebase, never merge into a dead branch

Owner: "must rebase".

-   When a PR's base is a branch whose own PR has merged (or the branch is gone), the PR is first moved: its branch is rebased onto the new base (the branch the blocker merged into), force-pushed with `--force-with-lease`, and the PR retargeted. Only then may any later step (auto-merge, review settle) act on it.
-   Auto-merge refuses a PR whose base branch belongs to a merged PR or no longer exists ("base is a merged branch; rebase first"). This only tightens.
-   A rebase that conflicts is aborted and goes to the same conflict path as gap B (one fix pass per head, then a person).
-   The rebase runs in the task's own worktree with the same push guard as `stack.mjs` (`pushableBranch`, protected list from `protectedFrom`).

### Gap B: an approved PR that starts to conflict must be resolved

Owner: "must resolve conflicts".

-   A PR that is reviewed or approved and becomes `CONFLICTING` gets the same conflict fix pass an unreviewed PR gets (fetch base, merge, resolve, re-run the gate), once per head. Because the head changes, the approval no longer counts: the PR goes back to review at its new head (the QA and review records are per head already).
-   A conflict still there after one fix pass goes to a person, as today.

## 14b: operations

### 14.1 Clean-up and disk check

Owner: remove worktrees "when work has been merged".

-   A worktree may be removed only when its PR is merged (or its task is done and its branch is merged into the base). Blocked, open, draft and PR-less worktrees are never removed automatically.
-   Before removal: the existing diff backup to `~/.dev-factory/backups/` if the tree has any uncommitted change.
-   Images: only images whose compose project label is `df-<key>` for a key whose worktree is removed; never base images, never images without the label. Networks and volumes: only `df-<key>` ones, same condition.
-   Disk check at pass start: free space on the volume that holds the worktrees. Below `cleanup.minFreeGb` (default 10) the pass runs the merged-only clean-up first, and if still below, claims no new task and says so in the pass result. Setting `cleanup.mergedWorktrees` (default true, since it only removes merged work).
-   Tests never call the real docker (`test/isolate-state.mjs`).

### 14.2 Binding liveness by pid and start time

Owner: "test".

-   First reproduce on this Mac: a small script run as a hook from two subagents of one session records `process.ppid`, the parent chain and `ps -o lstart=`. Commit the reproduction script and its result under `docs/superpowers/specs/`.
-   If the two subagents show distinct pids, add the pid-and-start-time check (a binding is dead when its pid is gone or its start time differs). If they share the session's pid, record that, close the item, and keep the twelve-hour expiry. Either outcome is acceptable; the spec records which.

### 14.3 Telemetry tools for every role

Owner: approve `["debugger"]`.

-   Add the telemetry tools to every role's tool list, and change the default of `telemetry.allowedRoles` to `["debugger"]`, so who can read does not widen without a choice. A user who already set the value keeps it. Document the change in the release note.

### 14.4 Builder effort and context window

Owner: "include 400k".

-   Add `models.builderContextWindow` (default 400000 tokens) next to `models.effort`. Verify in the Claude Code documentation (use the claude-code-guide agent or context7) how a context or auto-compact window is set for a subagent or a `claude -p` session (setting, environment variable or flag). Apply it through whichever mechanism exists. If none exists per dispatch, apply it per session where the pass starts `claude`, and say so in `docs/reference.md`. Never invent a flag: a test checks only what the documentation names.

### 14.5 MCP config fidelity in `managed.json`

Decision (owner: "you decide"): record both the full entry and a hash.

-   Each server the factory adds is recorded as `{ id, scope, command, args, envNames, hash }`, where `envNames` lists variable names only, never values, and `hash` is a sha256 of the canonical entry as written.
-   Before removing, the factory recomputes the hash of the current entry. If it differs (a person edited it), the factory does not remove it and prints what changed and how to remove it by hand.
-   Migration: an old record that is a bare id list is read as `{ id }` with no hash; such an entry is removed only if it still matches the catalogue's entry exactly, otherwise left with a note. The new shape is written on the next change.
-   _Why:_ the factory already promises never to remove what it did not add. The hash extends that to what a person changed after the factory added it.

## 14c: QA

### 14.6 QA retry counts

Decision (owner: "you decide"): the budget stays per worktree, and the count is reported per pass.

-   The retry budget is not reset by a new pass. A fresh budget each pass would let a failing task retry forever, and slice 13's repeated-failure fingerprint relies on the count running across passes.
-   Each pass adds `qaRetries` (count this pass, total so far) to the run record and to the status comment's phase line, so a reader sees how a ticket is spending its budget.

### 14.7 `environment.hosts`

Decision (owner: "you decide"): a host-name map that does both jobs, loopback only.

-   `environment.hosts`: an object of `name -> address`, for example `{"api.local": "127.0.0.1"}`. The stack gets each entry as an `extra_hosts` line (in the factory's generated compose override), and `qa.mjs probe` may reach a listed name.
-   Validation: a name is a hostname, and the address must be a loopback or private address (127.0.0.0/8, ::1, 10/8, 172.16/12, 192.168/16). Anything else is refused by `config.mjs validate`, so a setting can never widen the probe to the internet.

### 14.8 QA accounts and `qa-env.sh`

Owner: consolidate. One accounts model holds accounts for local, staging and production environments. CI test accounts are server-only.

-   One declaration, `qa.accounts`: a list of `{ name, env: "local"|"staging"|"production"|"ci", role?, userVar, passwordVar }`. Values live only in `.env.local` or the CI secrets, named by `userVar`/`passwordVar`, and never in arguments, output or evidence.
-   `qa-env.sh` is the one entry point: `qa-env.sh list` (names and environments, never values), `qa-env.sh login <name>` (the existing `qa-login.sh` flow, which it now wraps), and `qa-env.sh seed <name>` (local stack only: runs the repository's seed command from `environment.seedCommand` with the account's variables in its environment).
-   `ci` accounts are refused outside CI (`CI` unset) and are never offered to an agent. `production` accounts are read-only: `seed` refuses them.
-   `e2e-env.sh up --remote` and `qa-login.sh` keep working and call into the same model. The old variable names are read for one release.

### 14.9 Signing in through the Maestro MCP

Owner: do it as the plan says.

-   Build sign-in for Maestro flows run through the Maestro MCP using the `qa.accounts` model. The agent writes a flow that references the account's variables (for example `${MAESTRO_QA_PASSWORD}`) and never the values. The values reach the Maestro MCP server's own environment from `.env.local` when the factory starts the server (Maestro reads `MAESTRO_`-prefixed variables from its environment). The agent never passes a password in the `run` tool's `env`.
-   The MCP guard refuses a `run` call whose `env` holds a value that matches a known secret (the existing scrub rules). Verify against the Maestro documentation that `MAESTRO_*` variables from the server's environment resolve inside a flow. If they do not, record that in `docs/reference.md` and fall back to the `qa-login.sh` path for mobile.

### 14.10 `qa.mjs bench`

Decision (owner: "not sure"): small, off by default.

-   `qa.mjs bench` times the steps the QA walk already runs: each probe and each case, recorded per head in the QA record. The baseline is the same measurement at the merge base, run when the walk runs there or read from an earlier record at that commit.
-   A step more than `qa.benchThreshold` (default 1.25, that is 25% slower) over the baseline, and slower by at least 200 ms, is shown as a regression in the QA report. It never fails the gate. Setting `qa.bench` (default false).

## 14d: docs

### 14.11 Neutral `examples/` profiles

Owner: all stacks, future-proof against every factory release.

-   `examples/` holds a profile per stack: web (Playwright), mobile (Maestro), service (API only), compose stack, monorepo. Each has a `.devfactory/config.json` and QA cases.
-   `test/examples.test.mjs` runs `config.mjs validate` and the QA profile reader on every example. It also fails when a setting in `settings/options.json` is not set or explained in at least one example, so a new setting cannot ship without an example. No company, tracker site or host is named.

### 14.12 Splitting `docs/reference.md`

Decision (owner: "what is better for agent context?"): split by topic, and keep an index.

-   An agent loads only the topic it needs, so one file per top-level section is better than one file per audience. Split into `docs/reference/<topic>.md` (settings, commands, tasks, stacking, QA, environments, guards, MCP, cloud, troubleshooting). `docs/reference.md` stays as the index the README links, with a one-line summary per topic.
-   `test/docs.test.mjs` and every skill or agent that links a section of `reference.md` are updated to the new paths. No link is left broken (the hygiene test).
