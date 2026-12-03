---
name: qa
description: Author QA cases for a ticket and walk them through Playwright or Maestro MCP, recording each result with bin/qa.mjs. Use after the build is green and committed.
---

# QA

`<worktree>` in the commands below is the absolute worktree path your prompt names, the one you bound to. Every `qa.mjs` command takes it as `--worktree`, because more than one agent can be bound at once.

Repository skills: `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get repoSkills.qa` prints the skills this repository adds to this phase (an error or `[]` means none). Invoke each one with the Skill tool before you start; they are the repository's own rules for qa, and they add to the steps below, never replace them.

Your code is committed before you start. `qa.mjs start` refuses a dirty tree and binds the run to HEAD; a later commit invalidates it. The cases are the exception: they are scratch work in the git-ignored `.devfactory/qa/cases/<KEY>/`, never committed, and the run is bound to their content instead (below).

## 1. Decide

Run `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" mark-na --worktree <worktree> --key KEY --profile web|mobile|service --reason "..."` (at least 8 characters saying why). It is accepted only when every changed file is one the profile lists in `noBehaviourGlobs`: documentation, tests, formatting rules. A change to code that runs needs QA whether or not it is a screen: a backend or worker change is not "no UI", it is a `service` change. If the tool refuses, the ticket needs its cases walked.

## 2. Author cases

For each acceptance criterion write one case under `.devfactory/qa/cases/<KEY>/`. The file name says what kind of case it is:

-   web: `<slug>.spec.ts` (Playwright steps with the assertion each step checks)
-   mobile: `<slug>.yaml` (Maestro flow; use the repository's own testID conventions, and add stable testIDs to the screens you touch)
-   api: `<slug>.api.md` (the request, the answer it must get, and what must be true of the body)
-   worker: `<slug>.worker.md` (the job or message that starts it, what it must have done afterwards, and where to see that)

One run covers every case of the ticket, so a change with a screen and an endpoint lists both kinds; use `--profile service` when there is no screen.

Each case names its assertions up front (a testID, a text, an element). The walk checks those, not an impression. Never `git add` or commit a case: the folder keeps itself out of git. `start` records a sha256 of every case file, and `done` and `verify` compute them again, so a case you change, add or remove after `start` fails the run with `cases_changed`: write all the cases first, then start.

## 3. Walk

1. `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" start --worktree <worktree> --key KEY --profile web` prints the run number and the case list.
2. Web: before the first `browser_*` call of the walk, take the walk lock. Tasks that run at once share the session's one browser and its current tab, so a second walk would navigate or close the first one's page. First run `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get caps.maxConcurrent`: when it prints `1`, no other task walks beside this one, so skip the lock (no acquire here, no release in step 6) and walk as you would without it. Otherwise run `node "${CLAUDE_PLUGIN_ROOT}/scripts/walk-lock.mjs" acquire --key KEY`. It waits about 90 seconds at most while another walk holds the lock, so one call ends well inside a Bash tool call, and takes over a lock whose owner is no longer running. Exit 0: the browser is yours until you release it. Exit 75: another walk still holds it; run the same command again, and keep doing so until it exits 0 or 15 minutes have passed since your first call (about ten calls), and only then block naming the holder it printed last. Any other failure (it could not write the lock): block with the error. Then use the `playwright` MCP tools; the first call is `browser_navigate` to `webBaseUrl` from `.dev-factory/env.json` (the profile's `baseUrl` when absent) (a relative `goto` has nothing to resolve against). Mobile: use the `maestro` MCP tools with the device from `.dev-factory/env.json` (`device.udid` or `device.serial`: this run's own, never another one that is booted, since other tasks may be walking theirs at the same time), and name the device in the evidence by `device.name`, the device actually used, not the profile's `deviceProfile`.
3. QA accounts: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/qa-env.sh" list` names the accounts of `qa.accounts` (never their values); `qa-env.sh seed <name> --worktree <worktree>` creates a `local` one on the local stack when the case needs it (production accounts are read-only and never seeded), and `qa-env.sh login <name> --worktree <worktree>` signs one in on a device. Never name an account's variable in a command: the guard refuses it. To sign in through the Maestro MCP server instead, write the sign-in steps of the flow with the account's `MAESTRO_` variables, such as `- inputText: ${MAESTRO_QA_USER}` and `- inputText: ${MAESTRO_QA_PASSWORD}` (an account whose `userVar` and `passwordVar` start with `MAESTRO_`): Maestro reads them from the server's own environment, where the factory put them when it started the server. Never put a user name or a password in the `run` tool's `env`, and never write a value into the flow: the guard refuses either. The variable may only be the whole text of an `inputText` step: not in a script, a link, an assertion or a longer text, and never in a cloud run; and take no screenshot of a filled-in password field. Remote ticket (`.dev-factory/env.json` has `mode` `remote`): sign the QA account in with `bash "${CLAUDE_PLUGIN_ROOT}/scripts/qa-login.sh" --worktree <worktree>` on a device, or, for a web case, have the `.spec.ts` read `process.env[<remote.userVar>]` and `process.env[<remote.passwordVar>]` (the names are in `env.json`; the values are never printed, typed into a command or put in a screenshot's filename). Never name a `DF_REMOTE_*` variable in a command: the guard refuses it.
    - 3b. For each case, follow its declared steps and check its declared assertions. Take a screenshot of the state the case asserts (Playwright: `filename` under `.playwright-mcp/`; Maestro: `xcrun simctl io <udid> screenshot /tmp/<name>.png`). Screenshots live outside tracked paths.
4. Record: `qa.mjs record --worktree <worktree> --run N --case SLUG --status pass|fail --assertion "what you observed in this walk" --screenshot <file>`.
   A pass needs an assertion of 8 or more characters and evidence of the case's own kind. A **ui** case needs a fresh PNG or JPEG of at least 1 KB that is not byte-identical to another case's. An **api** case needs a probe or a screenshot: `qa.mjs probe --worktree <worktree> --run N --case SLUG --url URL [--method POST] [--header 'Name: value'] [--body-file F] --expect-status 201` sends the request itself (only to this machine, a host `.dev-factory/env.json` names, or a name `environment.hosts` maps to a private address, never following a redirect) and keeps the answer, with the names of the headers sent and not their values, a short redacted excerpt of the body and the status; a probe that did not get the expected answer cannot pass the case. A **worker** case needs the worker's own output: `qa.mjs record ... --worktree <worktree> --kind worker --evidence-file <file>` (what the job logged, the rows it wrote, the message it sent; at least 32 characters, redacted when kept). `--video <file>` (MP4, MOV or WebM) and `--log <file>` (the newest 8 KB, redacted) can be added to any case as support, but a video or a log alone never passes a case. If a capture is refused as a duplicate, frame a different state; never copy or edit a file to get past the check.
5. `qa.mjs done --worktree <worktree> --run N` closes the run and counts the cases per kind (`caseSummary`). Every case must be recorded, HEAD unmoved, tree clean. With `qa.bench` on it also times the walk's probes and cases against a run at the merge base (`bench` in its output); a slower step is shown in the QA report and never fails the run, so do not walk again for it.
6. Close what the walk opened: call `browser_close` on the `playwright` MCP, then, when step 2 took the walk lock, give it back with `node "${CLAUDE_PLUGIN_ROOT}/scripts/walk-lock.mjs" release --key KEY` (also when the walk ends early: a failed case, a block), and let a Maestro flow finish (do not leave `maestro studio` or a recording running). A browser or flow left open holds the next run's ports and devices; `scripts/cleanup.mjs` stops any that remain, but the walk ends cleanly first.

## 4. Failures

-   App bug: fix the code, commit, start a new run.
-   Case bug (wrong selector, stale assertion): fix the case (no commit), start a new run.
-   Environment (device or browser unreachable, expired login, stale build): `bash "${CLAUDE_PLUGIN_ROOT}/scripts/e2e-env.sh" verify --worktree <worktree>`; one restart of the MCP server or service is allowed; then block.
-   At most `caps.maxQaFixAttempts` fix attempts per ticket (five unless the project sets another). Every run that found a failure counts, whether it closed as a fail or was left open when you fixed and started again; the count is per worktree and runs across passes (`qa.mjs retries --worktree <worktree> --key <KEY>` prints `{pass, total}`, the failed runs since this pass started and in all). `qa.mjs start` refuses a run past that (exit 4), and you write `.dev-factory/blocked.json` with a reason starting `QA fix budget spent` that names the case, step and evidence. A person grants more attempts by raising `caps.maxQaFixAttempts` or by clearing the ticket's old runs.

## 5. Hand-off

Once the run passed (or `mark-na` was accepted) and everything is committed, write `.dev-factory/build.done` with the QA head and run `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" build-ready --worktree <worktree>`. It exits 0 only for a hand-off the stop gate accepts; otherwise it prints what is missing. The gate moves a refused `build.done` to `build.refused`, so fix what it names and write the file again.
