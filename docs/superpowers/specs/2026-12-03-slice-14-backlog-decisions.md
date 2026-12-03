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
-   An account may name `maestroSignInFlow`, its own Maestro sign-in flow (see 14.9). Its variables never start with `MAESTRO_`. `qa-env.sh login <name> --maestro --device <id>` signs in with the Maestro CLI and prints only pass or fail and the failing step; production accounts may sign in but are never seeded.
-   Inside a run the scripts read the settings as the owner keeps them (no `DF_CONFIG`, no user layer, no foreign `DF_STATE_DIR`, `environment.seedCommand` included) and refuse a `--worktree` outside the run, because a settings file the run wrote could map an account onto another account's variables or run a seed command of its own. "Inside a run" is decided from the disk: `DF_ACTIVE=1`, a `run.json` at the folder or above, or any agent's `run.json` in a worktree of the repository; the home comes from `os.userInfo()`, and git runs without the caller's `GIT_*`.
-   No process of a session holds an account value: the pass drops the account variables (and `DF_REMOTE_*`) from its environment before Claude starts, the sandbox denies the `.env.local` files and `~/.maestro`, and `qa-env.sh`, `qa-login.sh` and `e2e-env.sh --remote` read the two values from the state file when they use them. A web case signs in with `qa-env.sh login <name> --web`: a factory-owned Playwright script (or the account's `webSignInScript`, under the same remote-default-branch rule) runs in a clean process with the two values, and only the session is kept, in `<worktree>/.dev-factory/qa/auth/<name>.json` (mode 600), for the case to load. The page and selectors come from `qa.accounts[].web` only. The session cookies are reachable by the agent; the password is not.

### 14.9 Signing in for a Maestro walk

Owner: sign-in for Maestro where the agent never holds the value (revised after the security review).

-   The first design put the account's `MAESTRO_` variables into the Maestro MCP server's environment and let the agent's flow type them (`- inputText: ${MAESTRO_QA_PASSWORD}`), with the MCP guard reading flows to stop any other use. The review showed that guard cannot be complete: a flow can reach the value through sub-flow and script files, `env` remapping, obfuscated JavaScript (`this['MAES'+'TRO_...']`), `copiedText` after typing it, and cloud runs. Any flow the agent writes runs where a value in the server's environment is reachable, so the value must never be there.
-   Design: the Maestro MCP server gets no account variable (the `writePassConfig` injection is removed), and an account variable may not start with `MAESTRO_` (`config.mjs validate`), so a Maestro the agent drives never sees one even when the pass's environment holds it. Before a mobile walk the agent runs `qa-env.sh login <account> --maestro --device <id>`. It runs the Maestro CLI (`maestro --device <id> test <flow>`) on a sign-in flow the factory owns, with the values only in that child process's environment as `MAESTRO_QA_USER` and `MAESTRO_QA_PASSWORD`, and prints only pass or fail and, on failure, the failing step with the values masked; never Maestro's raw output, and no log. The agent then continues with the Maestro MCP on the signed-in app.
-   The flow is the plugin's `qa/maestro/login.yaml`, or `qa.accounts[].maestroSignInFlow`: under `.devfactory/` (guard-protected, beside the main checkout) or a repository file that, with its folder, is blob for blob the remote's default branch fetched at that moment, and names no file outside its folder. `qa-login.sh --flow` is removed. `ci` accounts are refused as before; production accounts may sign in, never seed.
-   Kept as defence in depth: the MCP guard refuses a `run` or `run_on_cloud` whose `env` holds a known secret or names an account variable, an inline flow holding a value, and any flow that names an account variable (the inputText exception is gone); the PostToolUse hook redacts the values from every Maestro tool's output.
-   Forged settings: inside a run the QA-account scripts ignore `DF_CONFIG`, the user layer and a `DF_STATE_DIR` outside the machine folder (the real home's `.dev-factory` or a folder in it), refuse a `--worktree` outside the run, and read `environment.seedCommand`, `mobile.appId`, `mobile.login` and `mobile.javaHome` only from the owner's layers; the shell guard refuses setting `DF_CONFIG` or `DF_STATE_DIR` in a run, and `CI`, `PATH`, `HOME`, `BASH_ENV`, `NODE_OPTIONS`, an exported function or `env -i` with a QA-account script.
-   Maestro for the sign-in starts with an empty environment and a fixed list (no `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `BASH_FUNC_*`, caller `MAESTRO_LOGIN_*`, `DF_APP_ID` or `--app-id`) and writes its artefacts to a private folder (mode 700) deleted on exit. An account's own flow must equal, file by file (`git hash-object`), the default branch fetched from the remote at that moment; no local ref, index flag or commit counts, and a `runFlow`/`runScript`/`file` path that climbs out of the folder however it is written is refused.
-   Residual risks, stated plainly: the sandbox does not cover hooks, local MCP servers or `excludedCommands`. Those are narrowed (git outside the sandbox only for push, fetch, pull and ls-remote with hooks off; `yarn` not excluded; plugin scripts by their own path), but `docker`, `gh`, `maestro` and `e2e-env.sh` still run repository-influenced code outside it, so a builder can still reach the state file through one of those; the app under test is built by the agent and a debug build can log typed input (visible through `adb logcat`, which stays allowed); a JVM attach (`jcmd`, `jmap`) or `lldb -p`/`gdb -p` during the sign-in can read Maestro's memory (refused by the guard, but a script file can run them). QA accounts are therefore dedicated low-privilege test accounts, never production administrators.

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
