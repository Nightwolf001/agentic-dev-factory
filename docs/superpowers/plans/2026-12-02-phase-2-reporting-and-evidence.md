# Phase 2: reporting and evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person reading a ticket or PR sees what was done, what was proved and what is needed from them, in one status comment per run, one QA report and one short TL;DR, on every tracker.

**Architecture:** Four slices, one branch and one version bump each, in the order 7, 6, 9, 8: slice 7 builds the status comment that slice 6's `summary`, `coverage` and `evidence` sections go into, slice 9 is independent and small, and slice 8 needs all three. New logic lives in pure modules (`scripts/status-lib.mjs`, `scripts/report-lib.mjs`) with thin CLIs; the scheduler stays the only writer to the tracker and GitHub, and every comment goes through the scrub rule. Behaviour is ported from the source fork, not its code.

**Tech Stack:** Node ESM (`node --test`, Prettier 3.2.5), bash 3.2, `gh`, the Notion and Jira REST APIs behind injected `fetchImpl` fakes, `scripts/jira-mcp.mjs` (stdio MCP).

**Spec:** `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (phase 2 = slices 6 to 9; also "Calls made by the designer", "Dependencies", "Do not regress"). Read `AGENTS.md` first, and the phase 1 plan (`2026-12-01-phase-1-reliability.md`), which this plan builds on.

## Global Constraints

-   Phase 1 is merged first: the plugin is at 0.31.0 when this plan starts. Line numbers below were read at 0.26.1; phase 1 moves several of them (`tick.md`, `comment-lib.mjs`, `tasks.mjs`, `automerge*.mjs`, `frontier.mjs`), so find each place by the code quoted, not by the number.
-   Nothing names a company, tracker site, project key or host; commit SHAs of the source fork may appear in commit messages, never in tracked files. Port behaviour, not code.
-   Every behavioural change in a file listed in `AGENTS.md` ("needs a test in `test/`") has a failing test first, in the same task. New modules (`status-lib.mjs`, `report-lib.mjs`, `report.mjs`) are added to that list in the task that creates them.
-   A new setting goes in `config.json`, `scripts/config.mjs` (validation), `settings/options.json` (group, title, type, scope hint) and `docs/reference.md`. Settings that change the factory's autonomy default off (`autoMerge.allowDecisions` = `false`); `report.publish` defaults to `pr-comment`, which needs no new dependency.
-   `README.md` and `docs/reference.md` stay in step; `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"` and `claude plugin validate .` pass at the end of every slice. Do not run `npm install`. Tests import `./isolate-state.mjs`, never reach docker or the network, and inject `gh`, `fetchImpl` and `run`.
-   One version bump per slice in `.claude-plugin/plugin.json`: slice 7 = 0.32.0, slice 6 = 0.33.0, slice 9 = 0.34.0, slice 8 = 0.35.0. A worktree per slice, branch `feat/<slice-name>` off `main` (the spec says `develop`; this repository's base is `main`). Nothing is committed or pushed until the owner asks.
-   Every slice is made by a person or an interactive session (several touch `tick.md`, `skills/` and files the guard protects in a ticket run).

## Review Focus

-   A person replies to a question, or writes `dev-factory fix`, after the run's status comment: the next phase update must create a new status comment, never edit the old one, so `findReplies` and `findFixRequest` still see the factory speak after the person (Task 1, test `a person's comment after the status comment makes the next update a new comment`).
-   A ticket whose history mixes standalone `[dev-factory] phase:` comments from before the upgrade with status comments, and a run whose status comment was re-created mid-run: resume counting and fix-versus-fresh read every phase exactly once (Task 1, `phaseHistory counts each phase once across old comments and a re-created status comment`).
-   A status comment whose sections exceed the tracker's comment limit (Jira's is 32,767 characters): sections are cut with a note, and the phase marker is still the last line (Task 1, `an oversized section is cut and the marker stays last`).
-   Two lcov files from different packages that both name `src/index.ts` relatively: their hits are not summed into one file; a glob that matches nothing still gives the "no coverage data" note naming the patterns (Task 11).
-   The Jira token server's new edit tool asked to edit a comment that is not the factory's status comment (a person's comment, or a question): refused, nothing sent (Task 4).

---

## Slice 7: one status comment per run (0.32.0)

### Task 1: the status comment, as pure functions

**Files:**

-   Create: `scripts/status-lib.mjs`; Modify: `AGENTS.md` (add `scripts/status-lib.mjs` to the test list)
-   Test: `test/status.test.mjs` (new)

**Interfaces:**

-   Consumes: `markerLine`, `markerOf`, `defang` from `scripts/comment-lib.mjs` (as left by phase 1 Task 12).
-   Produces:

    -   `statusBody({ key, runId, phases, sections = {}, maxBody = 30000 }): string`. `phases` is `[{ text }]` where `text` is the old marker detail without `run=` (`claim started head=abc1234`). Layout: first line `**dev-factory run <runId>** <key>`, a `Phases` list of `- phase: <text>` lines, then `### Summary`, `### Coverage`, `### Evidence` for each section given (each defanged, each cut at `MAX_SECTION = 6000` characters with `… (cut; the full text is in the PR)`), last line `markerLine('phase', '<last text with run=<runId> inserted after the state>')`, i.e. the same `[dev-factory] phase: <name> <state> run=<id> head=<sha>` line resume reads today.
    -   `parseStatus(body): { runId, key, phases, sections } | null` (null unless the first line and the last-line phase marker both match).
    -   `updateStatus(comments, { key, runId, phase, sections }): { action: 'create' | 'edit', id: string | null, body }`. `comments` is `[{ id, editId?, author, created, body }]` oldest first. It carries the phase list and sections of this run's newest status comment forward, appends `phase`, replaces only the sections given. `edit` only when that status comment is the newest comment on the task and has an `editId`; otherwise `create`.
    -   `phaseHistory(comments): [{ text, runId, commentId }]` oldest first: standalone phase comments (from `markerOf`), plus, for each run id, the phases of that run's newest status comment only.

-   [ ] **Step 1: Write failing tests** in `test/status.test.mjs`: `the status body ends with the phase marker resume reads` (`markerOf(body)` gives `name: 'phase'` and `rest` `build done run=17 head=abc1234`); `parseStatus round-trips statusBody`; `updateStatus edits the run's status comment when it is the newest comment`; `a person's comment after the status comment makes the next update a new comment that carries the run's phases`; `a status comment of another run is never edited`; `a source with no editId gets create`; `phaseHistory counts each phase once across old comments and a re-created status comment` (two standalone `resume started` comments plus a status comment holding one more → three); `an oversized section is cut and the marker stays last` (a 40,000-character coverage section, `body.length <= 30000`, last line is the marker); `a marker inside a section is defanged` (`[dev-factory] blocked: question` in the summary does not change `markerOf(body)`).
-   [ ] **Step 2:** Run `node --test test/status.test.mjs`. Expected: FAIL (module not found).
-   [ ] **Step 3: Implement** the four functions with the signatures above. When the cut sections still leave the body over `maxBody`, drop sections from Evidence backwards, then keep only the last 50 phase lines with `- … <n> earlier phases`.
-   [ ] **Step 4:** `node --test test/status.test.mjs test/comment.test.mjs` PASS.

### Task 2: sources can return and edit a comment; `tasks.mjs status`

**Files:**

-   Modify: `scripts/sources/github.mjs` (`comments` near `:83-90` adds `editId`, the digits of `#issuecomment-<n>` in the comment `url`; `comment` near `:125-127` returns `{ id }` parsed from the URL `gh issue comment` prints; new `editComment`), `scripts/sources/local.mjs` (`comments` near `:118-123` adds `editId: '<KEY>#<i>'`; `comment` near `:147-152` returns `{ id }`; new `editComment`), `scripts/sources/index.mjs` (header comment: the optional interface), `scripts/tasks.mjs` (new `status` command; usage header)
-   Test: `test/sources.test.mjs`, `test/tasks.test.mjs`

**Interfaces:**

-   Consumes: `updateStatus` (Task 1).
-   Produces: optional source methods `comment(key, body, { parentId } = {}): Promise<{ id } | void>` (`parentId` is accepted and ignored by github and local, which have no threads) and `editComment(key, editId, body): Promise<void>`. GitHub edits with `gh api -X PATCH repos/<repo>/issues/comments/<id> --input -` (body as JSON on stdin; `<repo>` from `sources.github.repo`, else `{owner}/{repo}`) and refuses an id that is not all digits. Local replaces activity line `i`, keeping its timestamp, and refuses an id of another key. `tasks.mjs status KEY --run R --phase TEXT [--summary-file F] [--coverage-file F] [--evidence-file F]` prints `{ action, id }`; with no `editComment` it creates.

-   [ ] **Step 1: Failing tests**: `github comment returns the id from the printed URL`; `github editComment patches with the body on stdin and refuses a non-numeric id` (fake `gh` records argv and stdin); `github comments carry editId from the comment url`; `local editComment replaces one activity line and keeps its timestamp`; `local editComment refuses another task's id`; `a parentId is ignored by github and local`; `tasks status creates the first status comment and edits it on the next phase` (local source in a temp dir); `tasks status creates a new comment after a person's activity line`.
-   [ ] **Step 2:** Run `node --test test/sources.test.mjs test/tasks.test.mjs`; the new tests FAIL.
-   [ ] **Step 3: Implement.** `tasks.mjs status` reads `src.comments(key)`, calls `updateStatus`, then `src.editComment` or `src.comment`; the section files are read as text. `comments` ids stay as they are (the frontier fingerprints them); `editId` is a new field.
-   [ ] **Step 4:** Tests PASS.

### Task 3: `comment.mjs status` and `phases`, links, and an HTML renderer for tables and fences

**Files:**

-   Modify: `scripts/comment-lib.mjs` (new `renderHtml`, `linkify`), `scripts/comment.mjs` (commands `status`, `phases`; usage header)
-   Test: `test/comment.test.mjs`

**Interfaces:**

-   Produces: `linkify(text, { repoUrl = null, taskUrl = null }): string` turns `PR #12` and `#12` into `[#12](<repoUrl>/pull/12)`, `head=<7-40 hex>` and backticked 7-40 hex into commit links, and task keys into `[KEY](<taskUrl with {key}>)`; only `https://` bases are used, anything else leaves the text as it is. `renderHtml(markdown): string` renders headings, paragraphs, `-` lists, pipe tables (`<table>`), fenced blocks (`<pre><code>`), inline code and `[text](https://...)` links, escaping everything else; the marker line stays a plain `<p>` and last. `comment.mjs status --file COMMENTS.json --key K --run R --phase TEXT [--summary-file F] [--coverage-file F] [--evidence-file F] [--format text|html] [--repo-url URL] [--task-url URL]` prints `{ action, id, body }` (body in the chosen format, linkified). `comment.mjs phases --file COMMENTS.json` prints `phaseHistory` as JSON.

-   [ ] **Step 1: Failing tests**: `linkify links PRs, heads and keys`; `linkify leaves a non-https base alone`; `renderHtml renders a table and a fenced block and escapes script tags`; `renderHtml keeps the marker line last and plain`; `comment.mjs status prints create, then edit for the same run` (spawned with a comments file); `comment.mjs phases lists resume started lines from a status comment`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement; `composeHtml` keeps its one-paragraph output (blocked comments do not change). **Step 4:** `node --test test/comment.test.mjs` PASS.

### Task 4: the Jira token server can edit the factory's status comment

**Files:**

-   Modify: `scripts/jira-mcp.mjs` (new tool `editJiraIssueComment` beside `addCommentToJiraIssue` near `:118-128`; the tool list in the header `:10-12`)
-   Test: `test/jira-mcp.test.mjs`

**Interfaces:**

-   Produces: `editJiraIssueComment { issueIdOrKey, commentId, commentBody }`: reads `GET /issue/<k>/comment/<id>`, converts it to text (`adfToText`) and refuses unless `parseStatus` of it is not null (so a person's comment, a question or a decision is never rewritten); then `PUT /issue/<k>/comment/<id>` with `textToAdf(commentBody)` or an ADF document as `addCommentToJiraIssue` takes it. `commentId` must be digits.

-   [ ] **Step 1: Failing tests**: `editJiraIssueComment replaces a status comment`; `editJiraIssueComment refuses a comment that is not a status comment and sends no PUT`; `editJiraIssueComment refuses a non-numeric comment id`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/jira-mcp.test.mjs` PASS.

### Task 5: the pass writes one status comment; the slice gate

Depends on phase 1 Task 16 (resume counting in `tick.md` `:35-41`) and Task 13 (`tick.md:51`), which change the same paragraphs.

**Files:**

-   Modify: `skills/task-source/SKILL.md` (new operation `STATUS key run phase [sections]` in the table; the phase-comment paragraph `:41`), `skills/task-source/github.md`, `local.md` (`tasks.mjs status`), `jira.md` (comments through the server: `comment.mjs status`, then `addCommentToJiraIssue` or `editJiraIssueComment` with the printed `id`; through a server whose comment tool takes HTML, `--format html` and its own edit tool when it has one, else create), `notion.md` (no edit tool: STATUS creates a new comment each time, as phase comments do today), `commands/tick.md` (`:11` phase comments become STATUS; every rule that reads phase comments uses `comment.mjs phases --file <comments>`: resume count `:39`, fix versus fresh `:57`, validation triage `:159`), every other command or skill that writes `[dev-factory] phase:` for a run (find them with `grep -rn "phase:" commands skills agents`), `docs/reference.md` (Comments for people `:829-837`)
-   Test: `test/commands.test.mjs`, `test/docs.test.mjs`

-   [ ] **Step 1: Failing test** in `test/commands.test.mjs`: `tick reads phase history through comment.mjs phases and writes phases through STATUS` (asserts `tick.md` names `comment.mjs" phases` and the STATUS operation, and no longer says "every phase exit writes one COMMENT").
-   [ ] **Step 2:** FAIL. **Step 3:** Edit the files. Comments that must notify stay standalone: blocked comments, decisions, the run record, the TL;DR (slice 8), and the auto-merge, review-passed and done comments written after the run.
-   [ ] **Step 4:** Bump to 0.32.0; full gate (Global Constraints). Expected: all pass.

---

## Slice 6: comment kinds, decisions and evidence names (0.33.0)

### Task 6: a typed `decision` kind, read back and kept in run.json

Depends on phase 1 Task 12 (the `compose` options `ask` and `progress`).

**Files:**

-   Modify: `scripts/comment-lib.mjs` (`KINDS` and `MARKER` `:15-26` gain `decision`; `compose` takes `decision`; new `parseDecisions`), `scripts/comment.mjs` (`compose --kind decision --option O --why W --followup F`, new `decisions --file`), `scripts/run-context.mjs` (`write` accepts `decisions`, and a `--json-file F` alternative to `--json` if it has none, so researcher-written text is never pasted into a command line; check whether `write` whitelists fields, unverified at 0.26.1)
-   Test: `test/comment.test.mjs`, `test/run-context.test.mjs`

**Interfaces:**

-   Produces: `compose({ kind: 'decision', decision: { option, why, followup }, assignee, reporter })` renders `Chose: <option>`, `Why: <why>`, `Follow-up: <followup>` (each through `paragraph()`), then `[dev-factory] decision: <option, cut at 120>`. `parseDecisions(comments): [{ option, why, followup, id }]` reads that form and the one-line form `tick.md:173` writes today (`[dev-factory] decision: <reason>. Chose: <option>. Why: <reason>. Follow-up: <option>`). run.json `decisions` is `[{ option, why, followup }]`, each string at most 500 characters.

-   [ ] **Step 1: Failing tests**: `a decision comment has three lines and a decision marker last`; `markerOf reads it as decision, so caps.maxDecisions still counts it`; `a forged marker in the option is defanged`; `parseDecisions reads the typed form and the old one-line form`; `comment.mjs decisions prints the typed list`; `run-context write keeps decisions and refuses one over 500 characters`; `run-context write --json-file reads the object from a file`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/comment.test.mjs test/run-context.test.mjs` PASS.

### Task 7: auto-merge refuses a PR that carries a decision (`autoMerge.allowDecisions`)

Depends on phase 1 Task 4 (`automerge.mjs:166-176` and the `if (stack)` block of `decide`).

**Files:**

-   Modify: `config.json` (`autoMerge.allowDecisions: false`, beside `:113-118`), `scripts/config.mjs` (boolean check beside `autoMerge.enabled` near `:390-391`), `settings/options.json` (group `Git and pull requests`, title `Auto-merge PRs that carry agent decisions`, type `boolean`, scope `project`), `docs/reference.md` (auto-merge section), `scripts/automerge-lib.mjs` (header `:11-12`; `decide` input `decisions`; the note at `:98`), `scripts/automerge.mjs` (read `decisions` from `<worktree>/.dev-factory/run.json`, 0 when unreadable)
-   Test: `test/automerge.test.mjs`, `test/automerge-cli.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Produces: `decide({ ..., decisions = 0 })`: with `cfg.autoMerge.allowDecisions !== true`, a body with a `Decisions made without a person` heading or `decisions > 0` adds the refusal `carries decisions made without a person (autoMerge.allowDecisions is off)`; with it `true`, the note `carries decisions made without a person` as today.

-   [ ] **Step 1: Failing tests**: `a PR with a decisions section is refused while allowDecisions is off`; `decisions recorded in run.json refuse it even when the body lost the section`; `with allowDecisions on it merges and carries the note` (the existing note test moves here); `the cli reads decisions from the worktree's run.json`; `autoMerge.allowDecisions must be true or false`; the catalog test finds the option.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement in the four settings places and the two scripts. **Step 4:** `node --test test/automerge.test.mjs test/automerge-cli.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS.

### Task 8: decisions reach the spec reviewer, fix rounds and the ship phase

**Files:**

-   Modify: `commands/tick.md` (section 6 step 3 `:173`: compose the comment with `comment.mjs compose --kind decision`, write the decisions to a temp file and record them with `run-context.mjs write --worktree <w> --json-file <file>`; `:104` the spec reviewer gets run.json `decisions` as part of the acceptance criteria; `:107` the fix step passes them; `:108` the ship dispatch passes them), `skills/ship/SKILL.md:20` (the section is written from run.json `decisions`, not only "if the prompt passed" one), `agents/factory-reviewer.md` and `skills/review/SKILL.md` (spec axis: a decision is a criterion the change must meet, and a decision outside the ticket's scope is a High finding), `docs/reference.md`
-   Test: `test/commands.test.mjs`, `test/agents.test.mjs`

-   [ ] **Step 1: Failing tests**: `tick passes decisions to the spec reviewer, the fix step and the ship dispatch`; `ship writes the decisions section from run.json`.
-   [ ] **Step 2:** FAIL. **Step 3:** Edit. Reproduce the spec's unverified claim first: run one ship dispatch with a decision and no mention of it in the prompt on the test repository and record in the PR whether the section was dropped. **Step 4:** PASS.

### Task 9: evidence uploaded as `KEY-run-N-case-step.ext` with a "shows" line; key hunks skip generated files

**Files:**

-   Modify: `scripts/evidence-lib.mjs` (`listEvidence` `:21-58`, `diffDigest` `:64-89`, `summaryText` `:93-122`, new `uploadName`, `KEY_HUNK_SKIP`), `scripts/evidence.mjs` (`plan` `:16-41` prints `upload` and `shows`), `scripts/jira-mcp.mjs` (`uploadAttachmentToJiraIssue` `:180-214`: attaches under `uploadName`, and the already-attached check at `:208` compares that name), `skills/ship/SKILL.md:26` (alt text is the shows line), `skills/task-source/jira.md:19`, `docs/reference.md:841`
-   Test: `test/evidence.test.mjs`, `test/jira-mcp.test.mjs`

**Interfaces:**

-   Produces: `uploadName({ key, run, name }): string` = `<key>-run-<run>-<name>` where `name` is the on-disk `<case>-<step>.<ext>` (`bin/qa.mjs:396`); when over 120 characters the case part is shortened, keeping key, run, step and extension. `listEvidence` items gain `upload`, `step` and `shows` (`<case>: <the case's assertion>`; `summary.md` shows `the QA summary`). `KEY_HUNK_SKIP` = `**/*.lock`, `**/package-lock.json`, `**/yarn.lock`, `**/pnpm-lock.yaml`, `**/*.snap`, `**/__snapshots__/**`, `**/*.min.js`, `**/*.min.css`, `**/*.map`; `diffDigest` keeps every file in the stat and picks the biggest hunks among the others. The on-disk layout does not change.

-   [ ] **Step 1: Failing tests**: `upload names carry key, run, case and step`; `a long case slug is shortened to 120 characters with the extension kept`; `every listed file has a shows line from its case's assertion`; `the summary lists each upload name with what it shows`; `key hunks skip a lockfile and a snapshot that are bigger than the code change`; `a same-size screenshot from a later run is uploaded, not skipped` (jira-mcp fake already holds `KEY-run-1-home-1.png` of that size; run 2 attaches `KEY-run-2-home-1.png`); `the same run's file is still skipped when already attached`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement (`globToRegExp` from `scripts/env-build-files.mjs`, as `coverage-lib.mjs` uses it). **Step 4:** `node --test test/evidence.test.mjs test/jira-mcp.test.mjs` PASS.

### Task 10: summary, coverage and evidence become sections of the status comment; the slice gate

Depends on Tasks 1 to 5.

**Files:**

-   Modify: `commands/tick.md` section 5 `:115` (after `verify` and LINK: `evidence.mjs plan --worktree <w> --run <N>` for every source, not only Jira; `coverage.mjs report --worktree <w>` to a temp file; the `attach` list's `upload` and `shows` lines to a temp file; then STATUS with phase `ship done head=<sha>` and the three section files, replacing "COMMENT on the task: PR URL, QA verdict and run, evidence list"; a not-applicable QA record gives a one-line summary section saying so), `skills/task-source/SKILL.md` (STATUS sections), `docs/reference.md:831` (the kinds `summary`, `coverage`, `evidence` are sections of the status comment, `decision` is a kind)
-   Test: `test/commands.test.mjs`, `test/docs.test.mjs`

-   [ ] **Step 1: Failing test** `tick posts summary, coverage and evidence as status sections after verify`. **Step 2:** FAIL; edit. **Step 3:** PASS; bump to 0.33.0; full gate.

---

## Slice 9: coverage and Notion (0.34.0)

### Task 11: `coverage.lcovPath` takes a list or globs and merges hits, with totals

**Files:**

-   Modify: `config.json:177` (`coverage.lcovPath` becomes `["coverage/lcov.info"]`; a string is still read), `scripts/config.mjs` (a path or glob, or a list of them; not validated today), `settings/options.json` (`coverage.lcovPath` type `list`), `docs/reference.md` (coverage section), `scripts/coverage-lib.mjs` (new `mergeLcov`, `lcovFiles`; `report` `:118-154` adds `sources` and `totals.all`; `lcovEntryFor` `:90-98` unchanged), `scripts/coverage.mjs` (`build` `:53-70`)
-   Test: `test/coverage.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Produces: `lcovFiles({ root, patterns, list }): string[]` (repository-relative, sorted; `list` injects the file walk for tests; `node_modules` and `.git` are never walked). `mergeLcov([{ file, text }], { root, exists }): Map(file -> Map(line -> hits))`: hits of the same file and line are summed across reports; a relative `SF:` is resolved against the report's package folder (the parent of a `coverage/` folder, else the report's own folder) and kept as written when `exists` says that path is not a file, so the suffix matcher still applies. `report({ ..., lcovText })` also accepts `lcov` (a merged Map) and returns `sources: [{ path, files }]` and `totals.all = { lines, hit, pct }` over everything instrumented.

-   [ ] **Step 1: Failing tests**: `two reports of one file sum their hits`; `two packages that both name src/index.ts stay two files`; `a glob expands to every matching report`; `a glob that matches nothing gives the no-data note naming the patterns`; `a string lcovPath still works`; `totals.all counts every instrumented line`; `coverage.lcovPath must be a path or a list of paths`; catalog type `list`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/coverage.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS.

### Task 12: the Notion source reads people and comments; the slice gate

**Files:**

-   Modify: `scripts/sources/notion.mjs` (the returned object `:67-81` gains `people` and `comments`; a `pageFor(key)` helper), `config.json:40-51` (`sources.notion.properties.assignee: "Assignee"`, inside the existing map option), `scripts/tasks.mjs` (`comments` and `people` are reads: allowed for any source whose adapter has them, after the `missingCredentials` check, exit 21 without a token; the `needsWrite` test near `:53`), `skills/task-source/notion.md:39` (the preflight now reads comments, so a reply wakes the task; the integration needs the read-comments capability) and `:38` (who to tag), `docs/reference.md:833`
-   Test: `test/sources.test.mjs`, `test/tasks.test.mjs`, `test/frontier.test.mjs`

**Interfaces:**

-   Produces: `comments(key): [{ id, author, created, body }]` oldest first, from `GET /v1/comments?block_id=<pageId>` paged by `start_cursor` (at most 50 pages; `author` = `created_by.id`; body = the rich text's `plain_text` joined). `people(key): { assignee: { id, name } | null, reporter: { id, name } | null }` from the `assignee` property's first person and the page's `created_by`. `pageFor` queries the database with `{ property: <id>, unique_id: { equals: <n> } }` and throws `no Notion page for <KEY>`. The frontier picks the comments up through `frontier.mjs:327` with no change there.

-   [ ] **Step 1: Failing tests** (fake `fetchImpl`): `notion comments are read oldest first across pages`; `notion people returns the assignee and the page's creator`; `a key with no page throws`; `a 403 on comments throws, which the frontier reads as no evidence`; `tasks comments works for notion with a token and exits 21 without one`; in `test/frontier.test.mjs`: `a reply on a notion task starts a pass` (deps built like `main` builds them, from a notion source with the fake fetch).
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. How a Notion comment written through the MCP server mentions a person is unverified: try it on the test workspace and write the form that worked into `notion.md`, or say there that tags are not supported. **Step 4:** PASS; bump to 0.34.0; full gate.

---

## Slice 8: QA report and TL;DR (0.35.0)

### Task 13: the report and the TL;DR, as pure functions

**Files:**

-   Create: `scripts/report-lib.mjs`; Modify: `scripts/comment-lib.mjs` (`KINDS` and `MARKER` gain `report`), `AGENTS.md` (add `scripts/report-lib.mjs` and `scripts/report.mjs` to the test list)
-   Test: `test/report.test.mjs` (new), `test/comment.test.mjs` (`markerLine('report')` is `[dev-factory] report`)

**Interfaces:**

-   Consumes: `summary` from `coverage-lib.mjs`, `uploadName` (Task 9), `markerLine` with the new kind `report`.
-   Produces: `buildReport({ key, runs, probes = [], review = [], coverage = null, decisions = [], links = {} }): string`. `runs` are QA manifests oldest first, the current one last; `probes` `[{ case, step, method, url, status, ok, body }]`; `review` `[{ axis, severity, file, line, note }]`. Sections in this order: `## Verdict`, `## Cases` (a table: case, kind, status, what it showed), `## API requests` (method, URL, expected and actual status, the body cut at 400 characters), `## Before and after` (cases with two or more steps: the first and last step's upload names), `## Tests and coverage`, `## Review findings` (a list by severity), `## Decisions made without a person`, `## Previous runs` (run, head, verdict, cases passed); an empty section says `none`; the marker `[dev-factory] report` is last. `tldr({ key, runs, coverage, review, decisions, url }): { verdict, bullets, numbers, link }`: `verdict` at most 280 characters (`QA pass on run 3 at abc1234: 4/4 cases passed; review clean.`), 3 to 5 bullets of at most 100 characters, `numbers` = `cases 4/4 · changed lines reached 82% · findings 0 high, 2 medium, 1 low · decisions 1` (`reached n/a` without coverage data).

-   [ ] **Step 1: Failing tests**: `the report has every section in order and the marker last`; `a failed case leads the cases and the verdict`; `an API case shows request and response with the body cut at 400`; `previous runs list every earlier run`; `an empty section says none`; `the tldr verdict is at most 280 characters and has 3 to 5 bullets`; `the numbers line reads n/a without coverage data`; `nothing from a probe body reaches the tldr`.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. No bench section. **Step 4:** PASS.

### Task 14: a `tldr` comment kind

**Files:**

-   Modify: `scripts/comment-lib.mjs` (`KINDS` gains `tldr`; `compose({ kind: 'tldr', tldr: { verdict, bullets, numbers, link } })`), `scripts/comment.mjs` (`compose --kind tldr --tldr-file F`, also `--format html`)
-   Test: `test/comment.test.mjs`

-   [ ] **Step 1: Failing tests**: `a tldr comment is tags, a verdict, bullets, a numbers line, a link and the marker last`; `a bullet over 100 characters is cut`; `a link that is not https is left out`; `the tldr marker is not read as a reply or a fix request` (`findReplies` and `findFixRequest` treat it as a factory comment).
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.

### Task 15: `report.mjs build|publish` and the `report.publish` setting

**Files:**

-   Create: `scripts/report.mjs`; Modify: `config.json` (`"report": { "publish": "pr-comment", "command": null }`), `scripts/config.mjs` (`report.publish` one of `pr-comment`, `attachment`, `notion-page`, `command`; `attachment` needs `tasks.source` `jira` and `notion-page` needs `notion`; `report.command` a command or null, required when `publish` is `command`), `settings/options.json` (both in `Review and QA`, type `string`, scope `project`), `docs/reference.md`
-   Test: `test/report.test.mjs`, `test/config.test.mjs`, `test/settings-catalog.test.mjs`

**Interfaces:**

-   Consumes: `buildReport`, `tldr` (Task 13); `build` from `coverage.mjs`; run.json `decisions` (Task 6); `.dev-factory/review/*.json`.
-   Produces: `report.mjs build --worktree W --key K [--pr URL] [--task-url URL]` writes `.dev-factory/evidence/<KEY>/run-<N>/report.md` and `tldr.json` (beside `summary.md`, so the Jira upload tool can attach it as `<KEY>-run-<N>-report.md`) and prints `{ file, run, upload, tldr }`. `report.mjs publish --worktree W --key K [--comments-file F]` prints one JSON line: `pr-comment` → `{ action: 'pr-comment', edit: <id of the PR comment whose marker is report> | null, file }`; `attachment` → `{ action: 'attach', run, fileName: 'report.md' }`; `notion-page` → `{ action: 'notion-page', title: '<KEY> QA report, run <N>', file }`; `command` → runs `report.command` with `sh -c` and `DF_REPORT_FILE`, `DF_REPORT_KEY`, `DF_REPORT_RUN` in its environment (nothing substituted into the command text), reads a JSON line `{ "url": "https://..." }` from its output and prints `{ action: 'command', url }`, or exits 1 with the reason. The script writes no comment and calls no network itself.

-   [ ] **Step 1: Failing tests**: `build writes report.md and tldr.json into the run folder` (temp repo with two QA manifests and one review record); `publish pr-comment finds the existing report comment to edit`; `publish pr-comment with no report comment creates one`; `publish command returns the url the command printed`; `publish command without a url line fails with the reason`; `the command gets the file through DF_REPORT_FILE, not its text`; `report.publish must be one of the four`; `attachment needs the jira source`; `report.command is required for command`; catalog entries.
-   [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node --test test/report.test.mjs test/config.test.mjs test/settings-catalog.test.mjs` PASS.

### Task 16: the pass publishes the report and posts the TL;DR; the slice gate

**Files:**

-   Modify: `commands/tick.md` section 5 (after the status update of Task 10: `report.mjs build`, scrub `report.md`, `report.mjs publish` with the PR's comments from `gh pr view <N> --json comments` in a file, then act on its line: `gh pr comment <N> --body-file <file>` or `gh api -X PATCH repos/{owner}/{repo}/issues/comments/<id> -F body=@<file>`; `uploadAttachmentToJiraIssue`; a Notion child page of the task through the MCP server; `command` needs nothing more; then compose the TL;DR with `comment.mjs compose --kind tldr --tldr-file <tldr.json>` with the report's URL as the link, scrub, COMMENT once per run), `skills/task-source/jira.md` and `notion.md` (the attachment and the report page), `README.md` (one line on the report), `docs/reference.md`
-   Test: `test/commands.test.mjs`, `test/docs.test.mjs`, `test/readme.test.mjs`

-   [ ] **Step 1: Failing test** `tick builds and publishes the report and posts one tldr per run`. **Step 2:** FAIL; edit.
-   [ ] **Step 3:** Bump to 0.35.0; full gate: `bash scripts/lint-vocabulary.sh`, `node --test test/*.test.mjs`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `claude plugin validate .`. Expected: all pass.

---

## Not in this plan, on purpose

-   Status comments for what happens after a run (auto-merge ready or merged, review passed, done): each is a separate pass that people want to be told about, so they stay standalone comments.
-   Rich tables in Jira through the token server: `textToAdf` writes paragraphs, so the status comment and report read as plain text there; ADF tables wait until someone asks.
-   Editing a status comment on Notion: no edit tool is known for its MCP server or comment API (unverified), so STATUS creates a new comment there as phase comments do today.
-   One assertion per capture (slice 10): until then a file's "shows" line is its case's assertion, the last one recorded.
-   Renaming the copies `local` LINK makes of the evidence images: local tasks keep `evidence/<KEY>/<file>`.
-   The bench section of the report: it waits for `qa.mjs bench` (slice 14).
-   Phase 3 gets its own plan after phase 2 has run.
