# Method skills in every pass: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The plugins and MCP servers a person turns on for the factory are on in every pass, each has a required step in the flow, and a skipped one shows up in `/dev-factory:improve`.

**Architecture:** `plugins.json` lists the companion plugins; `factory-settings.mjs` turns on in the pass every plugin a settings layer explicitly wants; the skill and agent markdown names each method as a Skill-tool call; `run-record.mjs` reads the pass stream for loaded skills and MCP calls and `clusters()` reports recurring skips.

**Tech Stack:** Node ESM scripts, `node --test`, Markdown skills and agents, bash 3.2.

**Spec:** `docs/superpowers/specs/2026-12-07-method-skills-in-passes-design.md`

## Global Constraints

-   Tests for `factory-settings.mjs`, `plugins.mjs`, `run-record.mjs` in `test/`; `node --test test/*.test.mjs` passes.
-   `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `bash scripts/lint-vocabulary.sh` and `claude plugin validate .` pass.
-   No company, tracker site, project key or host names in the plugin. Bash 3.2 only.
-   Every step stays conditional on its plugin or server being on in the pass; an unknown skill is noted in the QA brief, never a block.
-   superpowers owns test-first, debugging and verification; mattpocock `tdd`, `diagnosing-bugs`, `code-review` are not referenced.

## Review Focus

-   A plugin a layer turns on that is not installed must not break the pass: the pass settings only name ids from `plugins.json` with an explicit layer `true` (plus the required one). Test in Task 1.
-   A stream with malformed lines, or none at all, still records the pass: `methodUse` skips bad lines and returns empty counts. Test in Task 3.
-   A pass with no builder dispatch, or ship-only builders, is not counted as a skip. Test in Task 3.
-   `plugins.mjs file` for an id that is not installed prints nothing and exits 1, so the builder skips the simplify step cleanly. Test in Task 2.
-   A skip cluster counts distinct passes, not one shared `unknown` key. Test in Task 3.

---

### Task 1: Companion plugins on in the pass

**Files:**

-   Modify: `plugins.json`, `scripts/factory-settings.mjs` (`build`), `docs/reference/settings.md` (Companion plugins), `README.md` if it lists the plugins
-   Test: `test/method-skills.test.mjs` (new)

**Interfaces:**

-   Produces: `export function passPlugins(ls, cat): string[]` in `scripts/factory-settings.mjs`: the ids of `cat.plugins` that are required or that the user or project layer sets `plugins.enabled.<id>: true` (project `false` wins for that project).

-   [ ] Step 1: Tests: `passPlugins` returns the required id with no layers; returns `mattpocock-skills@claude-plugins-official` when the user layer sets it true; omits it when the project layer sets false; never returns an id missing from the catalog. `build({...})` with a user layer turning on `apple-design@apple-design-skill` gives `enabledPlugins['apple-design@apple-design-skill'] === true`, and keeps `playwright@claude-plugins-official: false`.
-   [ ] Step 2: Run `node --test test/method-skills.test.mjs`: fails (no export).
-   [ ] Step 3: Add to `plugins.json`: `mattpocock-skills@claude-plugins-official` (optional, user, why: codebase-design for seams and review, prototype for design tickets) and `apple-design@apple-design-skill` (optional, user, why: design-lane guideline check), with marketplace `apple-design-skill` `{ "source": "github", "repo": "dickwu/apple-design-skill" }`; update the code-simplifier `why` to the simplify step. Implement `passPlugins` and, in `build`, set `enabledPlugins[id] = true` for each unless the base file sets it `false`.
-   [ ] Step 4: Tests pass; full suite passes.
-   [ ] Step 5: Docs: one paragraph in Companion plugins on what a pass turns on. Commit `Turn on the companion plugins a settings layer wants in every pass`.

### Task 2: Locate an installed plugin's file

**Files:**

-   Modify: `scripts/plugins.mjs` (export and CLI `file`), `docs/reference/settings.md`
-   Test: `test/method-skills.test.mjs`

**Interfaces:**

-   Produces: `export function pluginFile(id, rel, { env }): string | null`: reads `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json`, takes the user-scope entry's `installPath` (else the first), returns `path.join(installPath, rel)` when that file exists, else null. CLI: `plugins.mjs file <id> <rel>` prints the path, exit 0; nothing and exit 1 when null.

-   [ ] Step 1: Tests with a temp `CLAUDE_CONFIG_DIR`: an installed entry with the file gives its path; a missing id, a missing file, and an unreadable JSON each give null.
-   [ ] Step 2: Run: fails.
-   [ ] Step 3: Implement.
-   [ ] Step 4: Tests pass. Commit `Add plugins.mjs file to find a companion plugin's own file`.

### Task 3: Record which methods a pass used

**Files:**

-   Modify: `scripts/run-record.mjs` (`methodUse`, `skippedMethods`, `passRecord`, `clusters`, CLI `pass --stream`), `scripts/tick.sh` (pass `--stream "$STREAM"`), `docs/reference/` page that documents runs.jsonl
-   Test: `test/method-skills.test.mjs`

**Interfaces:**

-   Produces:
    -   `export function methodUse(lines: string[]): { skills: Record<string, number>, mcp: Record<string, number>, builders: number, implemented: boolean }`. A skill counts from a Skill tool_use (`input.skill`) or a Read of `.../<plugin>/<version>/skills/<name>/SKILL.md` under a plugins cache path (id `<plugin>:<name>`); a Read of `.../code-simplifier/<version>/agents/code-simplifier.md` counts as `code-simplifier:code-simplifier`. MCP calls count by server (`mcp__<server>__x`, a `plugin_dev-factory_` prefix stripped). `builders` counts Agent calls whose `subagent_type` ends in `factory-builder`; `implemented` is true when `dev-factory:implement` (or the factory's `skills/implement/SKILL.md`) was loaded.
    -   `export const EXPECTED_METHODS = ['superpowers:test-driven-development', 'superpowers:verification-before-completion']`
    -   `export function skippedMethods(use): string[]`: `[]` unless `use.implemented`; else the expected ids with no count.
    -   `passRecord(res, { ..., use })` adds `skills`, `mcp`, `skipped` when `use` is given.
    -   `clusters()` adds kind `skill-skipped`, key the id, counted over distinct pass `startedAt`.

-   [ ] Step 1: Tests: a fixture stream (Skill tool_use for `superpowers:test-driven-development`, Read of a cached `superpowers/7.0.2/skills/verification-before-completion/SKILL.md`, a Read of the code-simplifier agent file, `mcp__plugin_dev-factory_playwright__browser_click`, an Agent call with `dev-factory:factory-builder`, a Skill `dev-factory:implement`, one malformed line) gives the expected counts; `skippedMethods` is `[]` for it, `['superpowers:verification-before-completion']` without the Read, `[]` when `implemented` is false; empty input gives empty counts; `passRecord` with `use` carries `skipped`; `clusters` of three pass records skipping the same id at three `startedAt` values reports count 3, and of three with the same `startedAt` reports none at min 2.
-   [ ] Step 2: Run: fails.
-   [ ] Step 3: Implement; CLI reads `--stream` lines when given (missing file: no `use`). `tick.sh` passes `--stream "$STREAM"` to `run-record.mjs pass`.
-   [ ] Step 4: Tests pass; full suite passes. Commit `Record the skills and MCP servers each pass used, and cluster skipped ones`.

### Task 4: Required method steps in the flow

**Files:**

-   Modify: `skills/implement/SKILL.md` (steps 2, 3, 5, 8, 9, new simplify step before 10, verification before `build.done`), `skills/diagnose/SKILL.md`, `skills/review/SKILL.md` (standards axis), `agents/factory-builder.md` (phase list mentions simplify and the design lane), `agents/factory-debugger.md` (tools: add `mcp__sequential-thinking`, `mcp__plugin_dev-factory_sequential-thinking`), `agents/factory-reviewer.md` if the standards axis text lives there, `skills/improve/SKILL.md` (the `skill-skipped` cluster kind)
-   Test: `test/method-skills.test.mjs` (text checks)

-   [ ] Step 1: Tests that read the files: `skills/implement/SKILL.md` contains `superpowers:test-driven-development`, `superpowers:systematic-debugging`, `superpowers:verification-before-completion`, `mattpocock-skills:codebase-design`, `plugins.mjs" file code-simplifier@claude-plugins-official agents/code-simplifier.md`, `frontend-design:frontend-design`, `apple-design:apple-design`, `mattpocock-skills:prototype`, and the phrase `with the Skill tool`; it does not contain `mattpocock-skills:tdd`; `skills/review/SKILL.md` contains `mattpocock-skills:codebase-design`; `skills/diagnose/SKILL.md` contains `Invoke \`superpowers:systematic-debugging\``; the debugger agent's tools include `mcp__sequential-thinking`.
-   [ ] Step 2: Run: fails.
-   [ ] Step 3: Edit the text per the spec's goal 3; each step says it applies when the plugin or server is on and to note an unknown skill in the QA brief.
-   [ ] Step 4: Tests, prettier, vocabulary lint, `claude plugin validate .` pass. Commit `Make the method skills required steps of implement, diagnose and review`.

### Task 5: This machine's settings

Not committed. After the branch is merged and the plugin updated:

-   [ ] `dev-factory settings set <id> user --user` for `superpowers@claude-plugins-official`, `mattpocock-skills@claude-plugins-official`, `code-simplifier@claude-plugins-official`, `frontend-design@claude-plugins-official`, `apple-design@apple-design-skill`, `sequential-thinking`, `maestro`.
-   [ ] `dev-factory settings list` shows each on for all projects; a generated pass settings file (`node scripts/factory-settings.mjs`) has the five plugins `true`.
