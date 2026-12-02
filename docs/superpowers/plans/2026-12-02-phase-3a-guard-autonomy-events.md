# Phase 3, part A: guard hardening, autonomy, events and unblocking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the enforcement gaps a bound agent can still use, let the factory build when criteria are missing and show partial work, and wake the preflight on GitHub events, CI failures and human PRs it can stack on, all opt-in.

**Architecture:** Three slices, one branch and one version bump each, in the order below. Slice 10 edits only enforcement files and is made by a person in an interactive session; slices 11 and 12 add settings (all default off) and pure helpers with a CLI each, and wire them into `commands/tick.md`. Behaviour is ported from the source fork where it has it (`kind-lib.mjs`, its config refusal in `verify`); everything else is new here.

**Tech Stack:** Node ESM (`node --test`, Prettier 3.2.5), bash 3.2, `gh`, `git`, launchd, GitHub Actions; docker only behind the fake in `test/isolate-state.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (slices 10, 11, 12; Anti-goals; Calls made by the designer; Dependencies; Do not regress; Not verified). Read `AGENTS.md` first, then `docs/superpowers/plans/2026-12-01-phase-1-reliability.md` for the tasks this plan depends on.

## Global Constraints

-   Nothing names a company, tracker site, project key or host; commit SHAs of the source fork appear in commit messages only, never in tracked files.
-   Every behavioural change in a file listed in `AGENTS.md` ("needs a test in `test/`") has a failing test first, in the same task. A new setting goes in `config.json`, `scripts/config.mjs` (validation), `settings/options.json` (group, title, type, scope hint), `docs/reference.md`.
-   Every autonomy setting defaults off: `tasks.missingCriteria` `block`, `blocked.publishPartial` `false`, `scheduler.wake` `false`, `review.fixFailedChecks` `false`, `tasks.stackOnAnyPr` `false`, `mobile.lane` `hints`.
-   Anti-goal: nothing in this plan lets a factory agent edit `guard-lib.mjs`, `guard-paths.mjs`, `stop-gate*.mjs`, `bin/qa.mjs`, `hooks/` or `settings.factory.json`. Slice 10 makes the improver's list longer, never shorter. A task that touches one of these files is marked **(person)**.
-   Do not regress (spec): per-agent run binding and exclusive claims; the guard's quoting and `-X` handling; auto-merge; the stop gate's `build-ready` and `build.refused`; comment defanging; `findReplies` with ignored authors and withdrawn questions; the default `question` kind for blocks on local and GitHub sources.
-   `README.md` and `docs/reference.md` stay in step; `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"` and `claude plugin validate .` pass at the end of every slice. Do not run `npm install`. Shell stays bash 3.2. A test never talks to the real docker or stops a process it did not start (`import './isolate-state.mjs'`).
-   Versions: phase 1 ends at 0.31.0 and phase 2 takes 0.32.0 to 0.35.0, so slice 10 is **0.36.0**, slice 11 **0.37.0**, slice 12 **0.38.0** (`.claude-plugin/plugin.json`). Nothing is committed or pushed until the owner asks; one worktree per slice, branch `feat/<slice-name>`.

## Prerequisites from earlier plans

-   Slice 11 `assume` needs phase 1 **Task 13** (missing criteria become an explicit `question`; the builder pushes before it blocks) and **Task 12** (`progressLines`, used by the WIP PR body), and phase 2 **slice 6** (the `decision` comment kind, decisions passed to the spec reviewer and the ship dispatch, and `autoMerge.allowDecisions` with its auto-merge refusal). Do not start Task 9 or Task 11 below until those have merged.
-   Slice 12 needs phase 1 **Task 1** (`stack.mjs` pushes), **Task 3** (stack steps fingerprinted by blocker head; `prStateFor` returns `headRefOid`), **Task 6** (`mergeable` read, `conflict` answer, `cf|key|head` fingerprint) and **Task 8** (one unreadable PR does not stop the preflight). Task 15 below reuses Task 6's fingerprint shape; Task 16 reuses Task 3's `stackable` return value.

## Line references checked against 0.26.1

Corrections to the spec, found by reading this worktree:

-   Cross-worktree edits: the rule that lets them through is `evaluateEdit` in `scripts/guard-lib.mjs:1421-1506` (only run state of another worktree is refused, `:1443-1445`), not `guard-paths.mjs:362-405` (that range is `protectedPlace` and `RUN_STATE`). `guard-paths.mjs:372` (`.claude/plugins`) is right; `guard-lib.mjs:1494` repeats it.
-   `guard-lib.mjs:984` is the fork's line: unverifiable here. In this plugin `GH_HOST`/`GH_TOKEN` are named only for the graphql exception (`:216`, `:650-651`, `:1362-1364`); nothing refuses `GH_HOST=x gh pr view`.
-   The improver list `guard-lib.mjs:1480-1482` is right, and already holds `scrub-lib`, `probe-lib`, `debug-lib`, `plugin-root`, `config.json` and `plugins.json`.
-   `install.sh` is already refused with `--apply` (`guard-lib.mjs:1164-1168`); the plain dry run is allowed.
-   "Refuse `stack.mjs` for every factory role" conflicts with phase 1 Task 7, where the builder runs `stack.mjs sync` to settle a conflict. Task 2 keeps that one form.
-   `bin/qa.mjs:1051-1057` (`cfg()` swallows), `:1213`, `:531`, `scripts/config.mjs:155-163` (`readLayer`), `scripts/tick.sh:55-57` and `:70-71`, `config.json:192`, `scripts/sources/common.mjs:65-67` are right.
-   `frontier.mjs:155,235-241`: the `[KEY]` title filter is `:233-240`; `:155` is the map of blocker states. The ticket lint lives in `scripts/ticket-lib.mjs:28-38`, called from `bin/qa.mjs:1253-1258`.
-   Slice 11 names two homes for assumed criteria (`research.md` under `ASSUMED:` and `QUESTIONS:`, and `criteria.md` in "Calls made by the designer"). This plan uses `docs/plans/<KEY>/criteria.md` holding both headings, and leaves `research.md` to research and decisions.
-   The workflow's concurrency group is `dev-factory` with `cancel-in-progress: false` (`templates/dev-factory-tick.yml:14-16`): one run plus one pending, which coalesces bursts.
-   This worktree's `scripts/stack-lib.mjs` header already names `pushBranch`: phase 1 Task 1 may be under way here. Rebase onto the merged phase 1 before slice 12.
-   _Unverified:_ `gh webhook forward` (needs repository admin and a `gh` extension); launchd's behaviour when the watched wake file is rewritten while a pass holds the lock (expected: the tick exits 75 and the interval picks it up).

## Review Focus

-   A builder's Write to the system temp folder (`os.tmpdir()`, `/tmp`, `/private/tmp`) is still allowed after Task 1, and a symlink inside the worktree that leads into another worktree is refused (Task 1).
-   `docker compose -f ... -p df-<own key> logs|ps|exec|down` keeps working; only another project is refused, whether named by `-p`, `--project-name`, `--project-name=` or `COMPOSE_PROJECT_NAME=` (Task 3).
-   A description that has its own acceptance criteria never consults `criteria.md`, and `ticket lint` without `--criteria-file` behaves exactly as today (Task 8).
-   A check whose conclusion is `NEUTRAL`, `SKIPPED` or still pending is not a failure, and one failing head starts one session, not one per interval (Task 15).
-   A wake caused by the factory's own comment or label ends at the preflight with no session (Tasks 13, 14).

---

## Slice 10: guard hardening (0.36.0) — person only

Every task in this slice edits an enforcement file a ticket run must never edit (`guard-lib.mjs`, `guard-paths.mjs`, `edit-guard.mjs`, `guard-bash.mjs`, `stop-gate*.mjs`, `bin/qa.mjs`, `hooks/`). It is done by a person or an interactive session, never filed as a ticket or an improvement. Each hardening item starts with a failing test that feeds a realistic hook payload to the real hook script, the way `test/agent-binding.test.mjs:39-46` does (`spawnSync(process.execPath, [scripts/<hook>], { input: JSON.stringify(evt), env })`, the fixture's two worktrees APP-1 and APP-2, `DF_ACTIVE=1`, a bound agent).

### Task 1: a bound agent edits only its own worktree, never the live plugin

**Files:**

-   Modify: `scripts/guard-lib.mjs` (`evaluateEdit`, after the protected-place check at `:1432-1434`; the researcher branch `:1472-1475` keeps its rule)
-   Test: `test/guard-hardening.test.mjs` (new, `import './isolate-state.mjs'`, helpers copied from `agent-binding.test.mjs:22-46`)

**Interfaces:**

-   Produces: `evaluateEdit({ ..., run, pluginRoot = PLUGIN_ROOT, tmpDirs = [os.tmpdir(), '/tmp', '/private/tmp'] })`: with `run?.role` set, an `abs` or `real` path outside `root` and outside every `tmpDirs` entry (each compared by real path) is `{ deny: true, reason: 'dev-factory guard: <path> is outside this run's worktree (<root>); a run edits only its own worktree' }`; a path under `realPath(pluginRoot)` is refused for every role with `the plugin that runs this pass`. With no `run` (the scheduler, an interactive session) nothing changes.

-   [ ] **Step 1: Failing tests**, each through `edit-guard.mjs` with a builder bound to APP-1: `a bound builder cannot Write a source file in another ticket's worktree` (`file_path: <APP-2>/src/a.js` → status 2, stderr matches `outside this run's worktree`); `nor in the main checkout` (`<repo>/src/a.js`); `nor through a symlink in its own worktree that points at another worktree`; `a Write under the system temp folder is still allowed` (status 0); `the live plugin root is refused when it is loaded with --plugin-dir` (the hook runs from this checkout, so `PLUGIN_ROOT` is its parent: a Write to `<SCRIPTS>/../hooks/hooks.json` → status 2 and stderr matches `the plugin that runs this pass`, not the outside-worktree reason); `an interactive session with no factory agent is unaffected` (no `agent_type`, status 0).
-   [ ] **Step 2:** Run `node --test test/guard-hardening.test.mjs`. Expected: the first three and the plugin test FAIL (status 0).
-   [ ] **Step 3: Implement** the two refusals in `evaluateEdit` with the signature above; compare in lower case, as the file does (`:1428-1429`).
-   [ ] **Step 4:** `node --test test/guard-hardening.test.mjs test/agent-binding.test.mjs test/guard.test.mjs test/guard-writers.test.mjs` PASS (the researcher's first-Write bind, `edit-guard.mjs:51-67`, is judged under the run it binds to and stays green).

### Task 2: a factory agent starts no nested session and none of the scheduler's tools

**Files:**

-   Modify: `scripts/guard-lib.mjs` (a new `denySchedulerTools(inv, st, ctx)` called beside `denyFactoryWrite` at `:1324-1327`; `FACTORY_WRITERS['install.sh'].reads` becomes `() => false`), `scripts/guard-bash.mjs:86-97` (pass `root: resolved.root`)
-   Test: `test/guard-hardening.test.mjs`

**Interfaces:**

-   Produces: `denySchedulerTools({ cmd, args }, st, ctx): string | null`. Refused for every role in `FACTORY_ROLES` (`:696`): `claude` in any form except `claude plugin validate` (the improver's gate), including `npx`/`bunx` of `@anthropic-ai/claude-code`; `tick.sh`, `scheduler.sh`, `install.sh`, `frontier.mjs`, `run-record.mjs`, `open-prs.mjs` and `stack.mjs` when `factoryScript(word, st)` (`:1177`) says they are the plugin's, run by any of `RUNTIMES` (`:1171`) or directly, and `dev-factory tick|scheduler|install`. The one exception: role `builder` running `stack.mjs sync --worktree <ctx.root> --ref <ref>` exactly (phase 1 Task 7). Reason text: `<name> is the scheduler's; a factory agent does not start passes, sessions or stack steps`.

-   [ ] **Step 1: Failing tests** through `guard-bash.mjs` with a bound builder: `claude -p "x" is refused`; `claude --settings /tmp/s.json -p x and npx @anthropic-ai/claude-code -p x are refused`; `bash <plugin>/scripts/tick.sh and scheduler.sh on are refused`; `node <plugin>/scripts/frontier.mjs commit and run-record.mjs pass are refused`; `install.sh without --apply is refused for a factory role`; `stack.mjs retarget is refused`; `stack.mjs sync of another worktree is refused`; `stack.mjs sync of its own worktree is allowed for the builder and refused for a reviewer`; `claude plugin validate . is allowed for the improver`; `the scheduler itself (no agent_type) may run frontier.mjs check`.
-   [ ] **Step 2:** Run; the refusals FAIL. **Step 3:** Implement with the signature above (reuse `scriptWord` `:1201` and `candidates` for quoted or variable-built words; a built word is refused as `runsAutoMerge` does). **Step 4:** `node --test test/guard-hardening.test.mjs test/guard.test.mjs test/agent-binding.test.mjs` PASS.

### Task 3: compose, volumes and clean-up are limited to the run's own project

**Files:**

-   Modify: `scripts/guard-lib.mjs` (`denyProcessControl` `:878-913`, which returns early for `docker compose` at `:899`), `scripts/guard-bash.mjs` (pass `key` already; add `root`)
-   Test: `test/guard-hardening.test.mjs`

**Interfaces:**

-   Produces: `ownProject(key): string` = `df-` + the key lower-cased with `[^a-z0-9_-]` → `-` (the same rule as `project_for` in `scripts/e2e-env.sh:93`). For a factory role: `docker compose` naming a project (`-p X`, `-pX`, `--project-name X`, `--project-name=X`, or a leading `COMPOSE_PROJECT_NAME=X`) other than `ownProject(ctx.key)` is refused for `down`, `rm`, `stop`, `kill`, `restart`, `pause`, `up`, `exec`, `run`; `docker volume rm` of a name not starting `ownProject(key)_` is refused; `cleanup.mjs --worktree W` with `realPath(W) !== realPath(ctx.root)` is refused. A missing `ctx.key` refuses all three.

-   [ ] **Step 1: Failing tests** (bound builder for APP-1; the fake docker from `isolate-state.mjs` is never reached because the hook refuses or allows only): `docker compose -p df-app-2 down -v is refused`; `--project-name=df-app-2 and COMPOSE_PROJECT_NAME=df-app-2 docker compose down are refused`; `docker volume rm df-app-2_db is refused`; `node <plugin>/scripts/cleanup.mjs --worktree <APP-2> is refused`; `docker compose -p df-app-1 logs, exec and down stay allowed`; `docker volume rm df-app-1_db is allowed`; `cleanup.mjs --worktree <APP-1> is allowed`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/guard-hardening.test.mjs test/guard.test.mjs` PASS.

### Task 4: no per-command `gh` host or token

**Files:**

-   Modify: `scripts/guard-lib.mjs` (`judge`, beside `PROGRAM_ENV` at `:1292-1297`)
-   Test: `test/guard-hardening.test.mjs`

-   [ ] **Step 1: Failing tests**: `GH_HOST=other gh pr view 1 is refused for a factory role`; `env GH_TOKEN=x gh api user and GITHUB_TOKEN=x gh ... and GH_CONFIG_DIR=/tmp gh ... are refused`; `export GH_HOST=x; gh pr view is refused`; `the scheduler (no agent) may still set them` (status 0).
-   [ ] **Step 2:** FAIL. **Step 3:** Add `GH_ENV = /(^|[\s;&|(])(export\s+)?(GH_HOST|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|GH_REPO)=/` checked on the whole command for `FACTORY_ROLES`, reason `GH_HOST, GH_TOKEN and the like send gh elsewhere or as someone else; a run does not set them`. **Step 4:** PASS.

### Task 5: `qa.mjs verify` refuses when the settings cannot be read

**Files:**

-   Modify: `bin/qa.mjs` (`cfg()` `:1051-1057`; the `verify` case `:1206-1215`)
-   Test: `test/qa.test.mjs`

**Interfaces:**

-   Produces: `cfgOrRefuse(): object` throwing `QaError('verify cannot read the settings (<message>), so the data, infra and security steps cannot be known; fix the file and run it again')` when `loadConfig()` throws. `verify` uses it; every other command keeps the forgiving `cfg()`.

-   [ ] **Step 1: Failing test** `verify refuses with the reason when the project settings file is not JSON` (temp repo with `.devfactory/config.json` = `{`, a QA run and review records at HEAD → non-zero exit, stderr names the file); and `verify still passes with a valid settings file`.
-   [ ] **Step 2:** FAIL (today it passes with no specialist axes). **Step 3:** Implement. **Step 4:** `node --test test/qa.test.mjs` PASS.

### Task 6: one assertion per capture; passwords never reach a PR body or a promoted rule

**Files:**

-   Modify: `bin/qa.mjs` (`record`, `:530-531`: append `{ step, assertion, at }` to `c.assertions` and keep `c.assertion` as the newest for readers), `scripts/scrub-lib.mjs` (`BUILTIN`, `:4-15`: rule `password`), `docs/reference.md`
-   Test: `test/qa.test.mjs`, `test/scrub.test.mjs` (new, pure)

-   [ ] **Step 1: Failing tests**: `two records of one case at different steps keep both assertions` (`c.assertions.length === 2`, each with its step; `c.assertion` is the second); `scrub flags password: hunter22, PASSWORD="x1y2z3" and "password": "s3cret!"` (`scrubFindings` → rule `password`, sample masked); `scrub does not flag the word password alone or passwordField: qa-login-password` (the config key in `config.json:214`); `redactText replaces the value and keeps the key`.
-   [ ] **Step 2:** FAIL. **Step 3:** Rule `['password', /\b(pass(word)?|passwd|pwd)\b["']?\s*[:=]\s*["']?(?!qa-login-)[^\s"',]{4,}/i]`. PR bodies already go through `qa.mjs scrub` (`tick.md:163-165`); `qa.mjs promote check` scrubs the appended rules with `scrubFindings` (add the call if `promoteCheck` does not make it, with test `promote check refuses a rule that holds a password`). **Step 4:** `node --test test/qa.test.mjs test/scrub.test.mjs test/improve.test.mjs` PASS.

### Task 7: the improver's enforcement list, and the slice gate

**Files:**

-   Modify: `scripts/guard-lib.mjs:1480-1482` (add `run-context`, `factory-settings`, `automerge`, `automerge-lib`, `handoff`, `takeover`, `mcp-scope` to the `scripts/(...)` alternation), `agents/factory-improver.md` (the list it names), `docs/reference.md`, `.claude-plugin/plugin.json` (0.36.0)
-   Test: `test/guard.test.mjs` (where the improver cases live) or `test/guard-hardening.test.mjs`

-   [ ] **Step 1: Failing test** `an improver cannot edit run-context, factory-settings, automerge, automerge-lib, handoff, takeover or mcp-scope` (each `evaluateEdit({ filePath: 'dev-factory/scripts/<name>.mjs', run: { role: 'improver' }, active: true })` → deny, reason matches `enforces the factory's own limits`), and `it still edits dev-factory/scripts/tasks.mjs`.
-   [ ] **Step 2:** FAIL. **Step 3:** Extend the alternation. **Step 4:** PASS; bump to 0.36.0; full gate (Global Constraints).

---

## Slice 11: autonomy (0.37.0)

Tasks 8, 9 and 11 touch enforcement files (`ticket-lib.mjs` is called by `qa.mjs`; `guard-lib.mjs`; `stop-gate-lib.mjs`; `bin/qa.mjs`) and are **(person)**. Tasks 10 and 12 are ordinary. Start Task 9 and Task 11 only after phase 1 Tasks 12 and 13 and phase 2 slice 6 have merged.

### Task 8: settings, and `ticket lint` accepts a criteria file (person)

**Files:**

-   Modify: `config.json` (`tasks.missingCriteria` `"block"`, `tasks.confirmLabel` `"factory-confirm"`, `caps.maxAssumed` `2`), `scripts/config.mjs` (enum `block|propose|assume`; label format and distinct from `tasks.label`, `blockedLabel`, `questionLabel`, `autoMerge.label`, as `:397` and `:516-520` do; positive integer; env names `DF_MISSING_CRITERIA`, `DF_MAX_ASSUMED`), `settings/options.json` (group "Tasks"), `docs/reference.md`; `scripts/ticket-lib.mjs` (`lintTicket`), `bin/qa.mjs:1253-1258` (`--criteria-file`)
-   Test: `test/ticket.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`, `test/qa.test.mjs`

**Interfaces:**

-   Produces: `lintTicket(text, { strict = false, criteria = null })`: when `criteria` (the text of `criteria.md`) has at least one item under an `ASSUMED:` heading, the "needs acceptance criteria" problem is dropped; the strict checks still read the description. `qa.mjs ticket lint --file F [--criteria-file C]` prints `{ ok: true, criteriaFrom: 'description' | 'file' }`. `criteria.md` format: an `ASSUMED:` heading followed by list items, then a `QUESTIONS:` heading followed by list items (both headings required; `QUESTIONS:` may say `- none`).

-   [ ] **Step 1: Failing tests**: `a description without criteria passes with a criteria file that has ASSUMED items` (`criteriaFrom: 'file'`); `an empty ASSUMED section does not`; `a description with its own criteria reports criteriaFrom description and ignores the file`; `without --criteria-file the lint is unchanged`; `tasks.missingCriteria refuses anything but block, propose or assume`; `tasks.confirmLabel may not equal the question label`; the catalogue test asks for the three new options.
-   [ ] **Step 2:** Run `node --test test/ticket.test.mjs test/config.test.mjs test/settings-catalog.test.mjs test/qa.test.mjs`; FAIL. **Step 3:** Implement. **Step 4:** PASS.

### Task 9: the researcher drafts criteria; the tick proposes or assumes (person)

**Files:**

-   Modify: `scripts/guard-lib.mjs:1472-1475` (a researcher whose run has `purpose: 'criteria'` writes only `docs/plans/<KEY>/criteria.md`), `scripts/stop-gate-lib.mjs:60-66` (that researcher finishes on `criteria.md` or `blocked.json`), `agents/factory-researcher.md` (the criteria purpose and the file format of Task 8), `commands/tick.md` (section 3 readiness, line 51; section 4 build and review prompts; section 5 answers, line 21), `skills/ship/SKILL.md` (assumed criteria go under "Decisions made without a person"), `docs/reference.md`, `README.md` (one line)
-   Test: `test/guard-hardening.test.mjs` (hook payload), `test/stop-gate.test.mjs`, `test/commands.test.mjs`, `test/agents.test.mjs`

**Interfaces:**

-   Consumes: Task 8's `--criteria-file`; phase 1 Task 13's question block; phase 2 slice 6's decision passing to the spec reviewer and ship.
-   Produces: run.json field `purpose` (`'criteria'` or absent), written by the scheduler with `run-context.mjs write`.

-   [ ] **Step 1: Failing tests**: `a criteria researcher's first Write of docs/plans/APP-1/criteria.md binds it and is allowed` (through `edit-guard.mjs`, run `{ role: 'researcher', purpose: 'criteria' }`); `it may not write research.md, and a plain researcher may not write criteria.md`; `the stop gate lets a criteria researcher stop on criteria.md and holds it without one`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement the guard and stop-gate branches.
-   [ ] **Step 4: Write the tick flow** (section 3): lint fails and `tasks.missingCriteria` is `block` → as today (phase 1 Task 13). Otherwise count the tasks carrying `tasks.confirmLabel` that are not `done` plus those assumed in this pass; at `caps.maxAssumed` → block as today. Else claim, add the worktree, write run.json `role` `researcher`, `purpose` `criteria`, dispatch the researcher whatever the task's labels, wait over `criteria.md` or `blocked.json`, then `qa.mjs ticket lint --file <file> --criteria-file <worktree>/docs/plans/<KEY>/criteria.md`. A failed lint or a researcher block → block as today with the reason. `propose`: compose a `--kind question` comment with the drafted criteria and questions, BLOCK it as a question (decision: edit the description with these or your own criteria, then reply), remove the worktree, build nothing. `assume`: commit `criteria.md` (`Add assumed criteria [<KEY>]`, no trailer), COMMENT the criteria and questions with `--kind question` but no label and no move, add `tasks.confirmLabel` to the task, set `role` back to `builder` with `purpose` `null`, and build with `criteria.md` as the acceptance criteria; the spec reviewer and the ship dispatch get it as decisions (slice 6). The PR stays a draft. Section 5 answers: also LIST tasks carrying `tasks.confirmLabel`; a reply is a fix pass with the reply verbatim. Only a person removes the confirm label; `tasks.mjs unblock` never does (add the test `unblock leaves the confirm label` to `test/tasks.test.mjs`).
-   [ ] **Step 5:** `node --test test/guard-hardening.test.mjs test/stop-gate.test.mjs test/commands.test.mjs test/agents.test.mjs test/tasks.test.mjs test/docs.test.mjs` PASS.

### Task 10: the preflight sees replies on assumed tasks; auto-merge refuses them

**Files:**

-   Modify: `scripts/frontier.mjs` (`actionOptions` `:30-42` adds `confirmLabel`; `decide` `:146-152` also lists tasks with it), `scripts/automerge-lib.mjs` (`decide`, refusals `:61-73`)
-   Test: `test/frontier.test.mjs`, `test/automerge.test.mjs`

**Interfaces:**

-   Produces: `decide` (automerge) refusal `it carries assumed criteria nobody confirmed (label <confirmLabel>)` when the task labels hold `cfg.tasks.confirmLabel` (case-insensitive, `norm`), whatever `autoMerge.allowDecisions` says. Frontier answers rows use the same `a|key|ids` shape, so the fingerprint format is unchanged.

-   [ ] **Step 1: Failing tests**: `a reply on a task carrying the confirm label runs the session` (`deps.list({ label: 'factory-confirm' })` returns it, comments hold a person's reply after the factory's question → `run:true`, reason names an answered question); `the factory's own comment is not a reply`; `auto-merge refuses a labelled small PR carrying the confirm label`; `it still refuses with autoMerge.allowDecisions true`; `the label in another case is still found`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/frontier.test.mjs test/automerge.test.mjs test/automerge-cli.test.mjs` PASS.

### Task 11: a `[WIP]` draft PR for a blocked task (person)

**Files:**

-   Create: `scripts/partial-pr.mjs` (pure `partialBody` and `partialTitle`, CLI `body --worktree W --key K --reason R --decision D`); Modify: `config.json` (`blocked.publishPartial` `false`, `blocked.partialLabel` `"factory-wip"`), `scripts/config.mjs`, `settings/options.json`, `docs/reference.md`, `scripts/automerge-lib.mjs` (refusal), `bin/qa.mjs` (`verify` takes `--title`), `commands/tick.md` (section 6, after BLOCK; section 5 ship reads the title and removes the WIP label once `verify` passes), `skills/ship/SKILL.md` (a ship onto a WIP PR retitles it without `[WIP]`), `AGENTS.md` (add `scripts/partial-pr.mjs` to the test list)
-   Test: `test/partial-pr.test.mjs` (new), `test/automerge.test.mjs`, `test/qa.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Consumes: phase 1 Task 12 `progressLines({ worktree, base })`; phase 1 Task 13 (the branch is pushed before the block).
-   Produces: `partialTitle({ key, summary }) = '[WIP] <summary> [<KEY>]'` (the `[KEY]` suffix keeps `prStateFor` finding it); `partialBody({ reason, decision, progress }): string` (headline, `Decision needed:` line uncut, `Done so far:` list, a line saying the PR is not ready and auto-merge and verify refuse it); `verify({ ..., prTitle })` throws `the PR is a work-in-progress draft ([WIP] title)` when `/^\s*\[wip\]/i`; auto-merge refusal `it is a work-in-progress draft` for the `blocked.partialLabel` label or a `[WIP]` title.

-   [ ] **Step 1: Failing tests**: `partialTitle keeps the key suffix`; `partialBody keeps a 600-character decision whole and lists progress`; `verify refuses a [WIP] title and accepts the same head once retitled`; `auto-merge refuses the partial label and a [WIP] title`; config and catalogue tests for the two settings.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4: Tick text** (section 6): with `blocked.publishPartial` true, a branch with commits ahead of `<base>` on origin, and no PR for it, `gh pr create --draft --title <partialTitle> --body-file <scrubbed partialBody> --label <partialLabel>`; never for a block before any commit, never for `stalled after <n> resumes` with no branch. **Step 5:** `node --test test/partial-pr.test.mjs test/automerge.test.mjs test/qa.test.mjs test/config.test.mjs test/settings-catalog.test.mjs test/commands.test.mjs` PASS.

### Task 12: the lane classifier

**Files:**

-   Create: `scripts/lane.mjs` (pure `classifyLane`, CLI `resolve --worktree W --text-file F [--labels-file L] [--record]`, modelled on `scripts/mobile-platform.mjs`); Modify: `config.json` (`mobile.lane` `"hints"`), `scripts/config.mjs` (enum `hints|classify`), `settings/options.json` (group "Mobile lane"), `docs/reference.md`, `commands/tick.md:75` (run `lane.mjs resolve --record` and use its `lane`; `--device` when it is `device`), `AGENTS.md` (add `scripts/lane.mjs` to the test list)
-   Test: `test/lane.test.mjs` (new)

**Interfaces:**

-   Produces: `classifyLane({ text, labels = [], cases = [], files = [], cfg }): { lane: 'device' | 'web', reason: string }`. With `mobile.appDir` unset: `web`, reason `no mobile.appDir`. With `mobile.lane` `hints`: today's rule (a `mobile.hints` entry in labels or text), reason names the hint. With `classify`, first signal wins: (1) the ticket's QA cases (`.devfactory/qa/cases/<KEY>/` and `dev-factory/qa/cases/<KEY>/` files): one naming `appId` or `launchApp` → device, one naming `url:` or `openLink`/`goto` → web (check the case format in `skills/qa/SKILL.md` first; if the format differs, match what it says); (2) touched files (`git diff --name-only origin/<base>...HEAD` on a resume, else `pathsIn(text)` from `stack-lib.mjs:30`): all under `mobile.appDir` → device, none → web; (3) positive text: a hint counts only when not preceded within five words by `not`, `no`, `without`, `except` or followed by `only` for the other lane (`web only`); (4) else web. `--record` writes `lane` and `laneReason` into run.json, as `mobile-platform.mjs --record` does.

-   [ ] **Step 1: Failing tests**: `no appDir is always web`; `hints mode matches today's rule for "mobile app" in the text`; `classify: a Maestro case decides device even when the text says web`; `touched files all under appDir decide device`; `"not the mobile app" does not count as a device hint`; `the reason names the signal and its evidence`; `--record writes lane and laneReason into run.json`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/lane.test.mjs test/commands.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS; bump to 0.37.0; full gate.

---

## Slice 12: events and unblocking (0.38.0)

Depends on phase 1 Tasks 1, 3, 6 and 8 (Prerequisites). Task 15 edits `settings.factory.json` and is **(person)**.

### Task 13: the wake filter and `scheduler.wake`

**Files:**

-   Create: `scripts/wake.mjs` (pure `shouldWake`; CLI `touch` writes `<state>/wake` with the time, `filter --event NAME --event-file F` exits 0 to wake or 20 to skip); Modify: `config.json` (`scheduler.wake` `false`), `scripts/config.mjs` (boolean, env `DF_SCHEDULER_WAKE`), `settings/options.json`, `docs/reference.md`, `bin/dev-factory`/`scripts/cli.mjs` (`dev-factory wake`), `AGENTS.md` (add `scripts/wake.mjs`)
-   Test: `test/wake.test.mjs` (new), `test/config.test.mjs`, `test/settings-catalog.test.mjs`, `test/docs.test.mjs` (knows the new command)

**Interfaces:**

-   Produces: `shouldWake(event: string, payload: object): { wake: boolean, why: string }`. `issue_comment`, `pull_request_review_comment` and `pull_request_review`: skip when the body has a line `markerOf` (`scripts/comment-lib.mjs:120-124`) reads as a factory marker, else wake. `check_suite`: wake only for `completed` with a conclusion other than `success`, `neutral` or `skipped`. `pull_request`, `issues`, `schedule`, `workflow_dispatch`: wake (a label or edit the factory made ends at the preflight, which fingerprints what it has seen). Anything else: skip.

-   [ ] **Step 1: Failing tests**: `a person's PR comment wakes`; `a comment whose first line is a [dev-factory] marker does not`; `a defanged marker quoted inside a person's comment still wakes`; `a successful check suite does not wake and a failed one does`; `a label event wakes`; `an unknown event does not`; `wake touch writes the wake file in the state folder`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.

### Task 14: workflow triggers and launchd WatchPaths

**Files:**

-   Modify: `templates/dev-factory-tick.yml` (`on:` gains a `__WAKE_EVENTS__` placeholder after `workflow_dispatch:`; the job gains `if:` with the same comment and check-suite rule as `shouldWake`, written as a GitHub expression), `scripts/cloud.mjs` (where it replaces `__CRON__`: `__WAKE_EVENTS__` becomes `pull_request`, `pull_request_review`, `issue_comment`, `check_suite: {types: [completed]}`, `issues` with `scheduler.wake` true, else nothing), `launchd/tick.plist.template` (`__WATCH__` after `StartInterval`), `scripts/install.sh:117` (render `__WATCH__` as `<key>WatchPaths</key><array><string><state>/wake</string></array>` with `scheduler.wake` true, else empty), `docs/reference.md` (`gh webhook forward --events=... --url=...` to a person's own receiver that runs `dev-factory wake`, marked _unverified, needs repository admin_)
-   Test: `test/cloud.test.mjs`, `test/scheduler.test.mjs` (or a new `test/install-plist.test.mjs` if that file renders no plist), `test/packaging.test.mjs` stays green

-   [ ] **Step 1: Failing tests**: `cloud init with scheduler.wake renders the five event triggers and keeps the dev-factory concurrency group`; `without it the workflow is byte-identical to today's`; `the rendered job if skips a comment that holds the marker`; `install renders WatchPaths on the wake file only with scheduler.wake true`; `the rendered plist passes plutil -lint` (skip on non-macOS).
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. A wake while a pass holds the lock exits 75 (`tick.sh:28`) and is picked up by the interval; nothing deletes the wake file (a delete would fire WatchPaths again). **Step 4:** `node --test test/cloud.test.mjs test/scheduler.test.mjs test/packaging.test.mjs test/wake.test.mjs` PASS.

### Task 15: a failing CI check is a fix item (person: `settings.factory.json`)

**Files:**

-   Modify: `scripts/frontier.mjs` (`prStateFor` `:244-252` adds `statusCheckRollup` to the `--json` list and returns `checks`; `prNeedsAction` option `fixFailedChecks`; `ACTION_TEXT.ci`; `decide` fingerprints `ci|key|headRefOid`), `config.json` (`review.fixFailedChecks` `false`, `caps.maxCiFixRounds` `2`), `scripts/config.mjs`, `settings/options.json`, `docs/reference.md`; Create: `scripts/ci-logs.mjs` (pure `excerpt`, CLI `excerpt --pr N --out F` that reads `gh run view <id> --log-failed` for each failing check and writes the redacted excerpt); `settings.factory.json` (`sandbox.excludedCommands` adds `"node *ci-logs.mjs*"` beside `open-prs.mjs`, because it calls `gh`), `commands/tick.md` (section 5: a `ci` answer is a fix pass with the excerpt; count `[dev-factory] phase: ci fix round=<n>`; at `caps.maxCiFixRounds` section 6 with `--kind factory` and reason `checks still failing after <n> rounds`; line 139's "CI ... is not a request" becomes "unless `review.fixFailedChecks` is on"), `AGENTS.md` (add `scripts/ci-logs.mjs`)
-   Test: `test/frontier.test.mjs`, `test/ci-logs.test.mjs` (new), `test/config.test.mjs`, `test/settings-catalog.test.mjs`, `test/mcp.test.mjs` (the excluded-commands list, as phase 1 Task 2)

**Interfaces:**

-   Consumes: phase 1 Task 3 (`headRefOid` returned), Task 6 (fingerprint shape), Task 8 (`readPr`).
-   Produces: `checksOf(rollup): { failing: [{ name, conclusion, url }], pending: number }` (exported; `FAILURE`, `TIMED_OUT`, `CANCELLED`, `ACTION_REQUIRED`, `STARTUP_FAILURE` and a status context in `FAILURE` or `ERROR` are failing; `NEUTRAL`, `SKIPPED`, `SUCCESS` are not; anything not completed is pending). `prNeedsAction(pr, { ..., fixFailedChecks = false })` returns `'ci'` for an `OPEN` PR with `checks.failing.length > 0` and `checks.pending === 0`, after stack steps, `conflict` and `fix`. `excerpt(log: string, { maxLines = 80, patterns = [], secrets = [] }): string` keeps the last `maxLines` lines of each failing step and passes them through `redactText` (`scrub-lib.mjs:70`).

-   [ ] **Step 1: Failing tests**: `a failing check on an open PR answers ci when fixFailedChecks is on`; `off, it answers nothing`; `a pending check waits`; `NEUTRAL and SKIPPED are not failures`; `review feedback outranks ci`; `the same failing head is not started twice within frontierRepeatHours and a new head is`; `excerpt keeps the tail and redacts a token and an email`; `the sandbox excludes ci-logs.mjs`; config and catalogue tests.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/frontier.test.mjs test/ci-logs.test.mjs test/config.test.mjs test/settings-catalog.test.mjs test/mcp.test.mjs test/commands.test.mjs` PASS.

### Task 16: stack on any PR

**Files:**

-   Modify: `config.json` (`tasks.stackOnAnyPr` `false`), `scripts/config.mjs` (boolean; `true` is refused unless `tasks.unblockOnPr` is also `true`), `settings/options.json`, `docs/reference.md`; `scripts/frontier.mjs` (`prStateFor` option `anyPr`; `stackable` `:90-102`), `scripts/stack-lib.mjs` (`stackSettings` returns `anyPr`; `planStack`'s `stackable` `:48` accepts any non-done task state when `anyPr`), `scripts/stack.mjs` (`plan --any-pr`), `commands/tick.md:47`
-   Test: `test/frontier.test.mjs`, `test/stack.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Consumes: phase 1 Task 3's `stackable(...) -> { ok, token }`.
-   Produces: `matchesTask(pr: { title, headRefName, body }, key: string): boolean` (exported from `frontier.mjs`): the title ends in `[KEY]` (today), or the title or head branch holds the key as a whole word, case-insensitive (`APP-1` does not match `APP-12`), or the body has `closes|fixes|resolves <KEY>` (or `#N` for a GitHub key `GH-N`). `prStateFor(key, run, { ..., anyPr = false })` uses `matchesTask` only when `anyPr`, and only for `OPEN`, non-cross-repository PRs. `planStack({ ..., anyPr = false })`.

-   [ ] **Step 1: Failing tests**: `with stackOnAnyPr a person's open PR whose branch names the blocker makes the task stackable`; `APP-1 does not match a PR for APP-12`; `a closing keyword in the body matches`; `a cross-repository PR never matches`; `off, only the [KEY] title suffix matches`; `planStack accepts a blocker that is inProgress with an open PR when anyPr`; `stackOnAnyPr without unblockOnPr is refused by validation`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/frontier.test.mjs test/stack.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS; bump to 0.38.0; full gate: `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `claude plugin validate .`. Expected: all pass.

---

## Not in this plan, on purpose

-   Turning any autonomy setting on by default, and flipping `tasks.unblockOnPr`: each is a separate decision after it has run on the owner's test repository.
-   A hosted webhook receiver: the local route is `dev-factory wake` plus a person's own `gh webhook forward`, which stays unverified until someone with repository admin tries it.
-   Coalescing a burst of CI failures across ten stacked PRs into one fix round: needs the ten-PR stack that phase 1 left for later.
-   Slices 13 and 14 (review depth, hygiene): their own plan (phase 3, part B).
