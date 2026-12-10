---
description: Run a small change through the factory with no task in any tracker, or fix the review comments on an open PR (usage /dev-factory:quick "<change>" [--base <branch>] or /dev-factory:quick --pr 1234 ["<extra instruction>"])
argument-hint: '"<change>" [--base <branch>] | --pr <number> ["<extra instruction>"]'
---

Run one small change through the factory in this session, visibly, without a task. Same worktree, environment, test-first build, QA walk and two-step review as `/dev-factory:build`; only the task is missing.

Every agent you dispatch with the Agent tool runs with the model and effort the settings name for its role: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" agent <role>` (role: `builder`, `reviewer`, `debugger`, `researcher`, `improver`, `promoter` or `flasher`), which prints `{"model","effort"}`, and pass both as the tool's `model` and `effort`. When it exits non-zero the setting is invalid: stop, show its message (it names the role, the key, the value and where it came from), and never dispatch without `model` and `effort`. The agent's own frontmatter is only the fallback.

`<worktrees>` below is the folder worktrees live in: the output of `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" root` (`git.worktreeRoot`, by default `../.worktrees/{repo}`, a folder of this repository's own beside it, so repositories in the same parent folder never share worktrees; point it at a writable folder in a cloud environment). `<worktrees>/<KEY>`, a task's worktree, is always the output of `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" path --key <KEY>`: it finds a worktree an older version made in the shared `../.worktrees/<KEY>`, so work in flight is resumed where it is.

Arguments: $ARGUMENTS. Two forms:

-   New change: a description, optionally `--base <branch>` to build on a branch you have pushed instead of the default branch (the PR then targets it). The branch and PR title carry the placeholder key `tasks.placeholderKey` (default `TASK-000`), so branch and title patterns that expect a key keep working; set it to a key your CI accepts.
-   `--pr <number>` with an optional instruction: fix the review feedback on that open PR and push to its branch. No new PR is opened.

If a new change is larger than one demoable slice (several areas, a schema or API contract change, needs a design decision), say so and suggest `/dev-factory:plan`; do not start.

## 1. Frame it

New change: write 2 to 5 checkable acceptance criteria and one Out of scope bullet from the request, show them, and continue unless the person objects. Write them to a temp file and run `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" ticket lint --file <file>`.

`--pr`:

1. `gh pr view <N> --json state,headRefName,baseRefName,isCrossRepository,author,url,title`. Stop if it is not OPEN, comes from a fork, or the head branch is the base branch, `main` or `master`. If the PR author is not the person running this (`gh api user --jq .login`), ask before going on: this pushes to their branch.
2. Read the feedback verbatim and keep only what is still open: unresolved, non-outdated review threads (`gh api graphql` over `pullRequest.reviewThreads { isResolved isOutdated comments { path line body author { login } } }`), plus `gh pr view <N> --json reviews,comments` for change requests. Bot comments count; the person asked for this run.
3. Show the person the numbered list plus their extra instruction and let them drop items. The remaining list is the acceptance criteria: one checkable bullet per item.

## 2. Branch and worktree

New change: `type` is one of `fix`, `feature`, `improvement`, `task`, `refactor`, `docs`; `slug` is up to 6 lowercase words. Branch `<type>/<placeholderKey>-<slug>`, checked against any branch-name pattern the repository's CI enforces (look under `.github/workflows`). `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" add --branch <branch> --path <worktrees>/quick-<slug> [--base <name>]` (it branches off `origin/<base>`, default: the repository's default branch, and keeps `.dev-factory/` out of git; exit 2 means the base is unknown, not on origin, or behind your local copy: tell the person to push it and stop; exit 3 means the path holds unpushed work or is not a worktree: tell the person and stop).

`--pr`: `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" attach --branch <head> --path <worktrees>/pr-<N>`, then `git -C <worktree> merge --no-edit origin/<base>` (the PR's own base). A conflict is not resolved here: `git merge --abort`, report the conflicting files, and stop.

KEY is `tasks.placeholderKey`, or for `--pr` the task key in the branch name (`[A-Za-z]+-[0-9]+`) when it has one. Do not `cd` into the worktree: run every command from this session's directory and pass `--worktree <absolute worktree path>` to `qa.mjs` and `e2e-env.sh` (the scripts live in the plugin directory, so they run the same from any directory).

## 3. Run it

1. Write `.dev-factory/run.json` with `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-context.mjs" write --worktree <absolute worktree path> --json '{"key","branch","base":"<name>","startedAt","mode":"interactive","quick":true,"pr":<N or null>,"kind":"task","role":"builder","until":"build"}'`; `base` is the branch the worktree was cut from (for `--pr`, the PR's `baseRefName`). The session was started elsewhere, so `cwd` does not reveal the worktree: each agent you dispatch binds itself to this run first (its prompt gives it the absolute worktree path, and `commands/tick.md` section 4 step 2 says how the binding works), and every dispatch is preceded by a `run-context.mjs write` of `role`, even when unchanged, which is what clears the previous agent's binding.
2. `bash "${CLAUDE_PLUGIN_ROOT}/scripts/e2e-env.sh" up --worktree <worktree> --key <KEY> --ports <mode>`, `<mode>` from `node "${CLAUDE_PLUGIN_ROOT}/scripts/ports-mode.mjs"` (exit 75: retry later; exit 78, a mobile change's native build failed: stop at once and tell the person it is a factory problem (this machine's toolchain or the build settings, not the change), with the step and reason from `.dev-factory/env-failure.json`, and do not retry; `--device` for a mobile change, to both commands; settle the platform first (`node "${CLAUDE_PLUGIN_ROOT}/scripts/mobile-platform.mjs" resolve --worktree <worktree> --text-file <file> --record`, as `commands/tick.md` section 4 step 3 says); a `Remote-QA:` line is walked with `--remote <env>` and the QA account signed in by `qa-login.sh` (mobile), never by typing its password; for a web case with `qa-env.sh login <account> --web`, which signs in with Playwright in a process of its own and leaves only the session in `.dev-factory/qa/auth/<account>.json` for the case to load (`storageState`)).
3. Dispatch `factory-builder` with the key, the absolute worktree path, branch, the criteria, any open PR feedback verbatim, and `.dev-factory/env.json`; environment, implement and qa phases only. Say that QA cases for a placeholder-key run go under `.devfactory/qa/cases/<placeholderKey>/`, are never committed, and that anything already in that directory must be replaced by this run's cases, because `qa.mjs start` walks every case in it. Wait with the build wait loop of `commands/tick.md` section 4 step 5: `blocked.json` (which wins when both exist) or `needs_debug.json` ends the wait, and a `build.done` ends it only once `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" build-ready --worktree <worktree>` exits 0 (the stop gate's own check; a file that fails it is not a hand-off).
4. Review in two steps with fix rounds up to `caps.maxFixRounds`, exactly as `commands/build.md` step 5b. Show the findings after each step.
5. Write `role` `builder`, `until` `ship` and dispatch the builder for the ship phase (its prompt gives the absolute worktree path). It follows the Quick runs section of `skills/ship`: a new change opens a draft PR with the evidence attached, `--pr` pushes and posts one evidence comment with the screenshots. Wait for `.dev-factory/ship.done` or `blocked.json`.

## 4. Report

Read the result from files and GitHub, not the builder's narrative: `ship.done` or `blocked.json`, `gh pr view <branch> --json url,headRefOid,state`, and `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" verify --head <headRefOid> --key <KEY> --require-review true --worktree <worktree>`.

Tell the person the PR URL, the QA verdict, blockers, and for `--pr` which feedback items were fixed, with the commit. The evidence comment (QA run, verdict, screenshots) is already on the PR from the ship phase; confirm it landed (`gh pr view <N> --json comments`) and report the link. Offer to post the fixed-items summary as one more PR comment (scrub it first with `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" scrub --file <file>`); never post anything else, resolve threads, mark ready or merge on your own. No task source is touched.

Finally, whatever the outcome, tear down with `node "${CLAUDE_PLUGIN_ROOT}/scripts/cleanup.mjs" --worktree <worktree>` (stack, dev server, simulator this run booted, Playwright and Maestro sessions) and report anything it lists under `left`.
