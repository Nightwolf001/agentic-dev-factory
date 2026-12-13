# Token cost, phase 2: cheap reports, scripted Notion, shorter review loops, shorter sessions

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut what a factory pass pays for context it re-reads, by moving five pieces of model work into scripts and by ending the single long orchestrator session.

**Architecture:** Nothing here changes what the factory decides; it changes who does the deciding and how long a context lives. Four seams: a report becomes a script (`dev-factory status`), the Notion tracker's writes become API calls in `scripts/sources/notion.mjs` instead of MCP calls by the model, the review loop stops re-running steps whose answer cannot have changed, and `scripts/tick.sh` runs a pass as a sequence of short sessions instead of one session that grows to 366k tokens. One setting is added (`scheduler.ticketsPerSession`) and one default changes (`caps.maxQaFixAttempts`).

**Tech Stack:** Node 20 ESM (`.mjs`, no dependencies), bash 3.2, `node --test`, Claude Code 2.1.346 plugin surface (commands, agents, skills, hooks), Notion REST API `2022-06-28`.

**Spec:** `reports/Dev factory token cost reduction.md` and `research_notes/Dev factory token cost reduction/*.md` in the main checkout. Both are untracked and local: they name a client project, so they must not be committed here (`test/hygiene.test.mjs`, `bash scripts/lint-vocabulary.sh`). Every figure this plan relies on is restated inline, so a task can be executed without them.

**Out of scope, by the owner's decision:** running Playwright and Maestro outside the agent and handing the builder a digest of failures. The MCP walk is needed as it stands for the developer-testing feature. `skills/qa/SKILL.md` section 3, `mcp/catalog.json` Playwright arguments and the evidence rules in `bin/qa.mjs` are therefore untouched, except for the one cap in Task 6.

**Out of scope because there is no factory code in it:** the interactive half of "clear context between tasks". The panel's 46% carried-over context and 13% of sessions over eight hours include interactive sessions, where the answer is `/clear` between factory tasks (it costs nothing, unlike `/compact`, which is itself a large request), a fresh session for a status check, and a user-scope `~/.claude/agents/Explore.md` pinned to a cheap model so planning sessions stop spawning Opus explorers. Those are habits and one file in the owner's own `~/.claude`, not changes to this plugin. Task 9 fixes the unattended half, which is the one the factory owns.

## What the numbers say

From the factory's own ledger (`~/.dev-factory/<project>/runs/runs.jsonl`, 250 rows over two days, $533 API-price equivalent) and the owner's `/usage` panel:

-   Cache reads outnumber output tokens about 280 to 1. Cost here is context size multiplied by turn count, not work done.
-   The orchestrator is 22% of tokens and 12% of cost: one session per pass, starting at ~94.5k tokens and reaching a median of 197k-234k and a maximum of 303k-366k over 108-376 turns. `commands/tick.md` is 93,458 bytes (~23k tokens) and rides every one of those turns.
-   `/dev-factory:status` is 8% of the last 24 hours' usage for a report that is script output formatted by a model.
-   Task-source work is 16%, as much as every reviewer together, for fetching and moving tasks. Reads are already scripted (`scripts/sources/notion.mjs`); every write goes through the Notion MCP server, which also loads 77 tool schemas into the pass and makes the orchestrator read `skills/task-source/notion.md` (8,033 bytes).
-   Review runs 3 rounds in most tickets, and each round restarts from spec: one pass dispatched 18 reviewers (spec x5, standards x3, data x1, peer x9), each starting at ~42k tokens.
-   QA runs 3 to 5 fix attempts per ticket (`caps.maxQaFixAttempts` is 5).
-   `~/.claude/settings.json` has `fastMode: true`. A pass runs with `--settings "$STATE/settings.json"`, which does not set `fastMode`, so the user layer still applies and scheduled passes draw from credits the account has run out of.

## Global Constraints

-   Shell scripts must work with the macOS default bash 3.2: no `mapfile`, no associative arrays.
-   Every behavioural change to `bin/qa.mjs`, `hooks/hooks.json`, a script under `scripts/` (`.mjs` or `.sh`, `scripts/sources/` included) or `skills/project-architecture/assets/docs-check.mjs` needs a test in `test/`.
-   Test command: `node --test test/*.test.mjs`. On this machine the factory is live, so run the suite through `test/sandboxed.sh` instead, which keeps it off machine state and the main checkout. A single file: `test/sandboxed.sh test/qa.test.mjs`.
-   No test may talk to the machine's real docker or stop a process it did not start. Import `./isolate-state.mjs` first in every new test file.
-   Formatting: `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`. Do not run `npm install` on the host.
-   Vocabulary: `bash scripts/lint-vocabulary.sh` must pass. Explain a rule by its reason, never by where it came from.
-   Nothing in the plugin may name a company, tracker site, project key or host.
-   A new setting lands in five places or `test/examples.test.mjs` and `test/settings-catalog.test.mjs` fail: `config.json` (default), `scripts/config.mjs` (validation), `settings/options.json` (group, title, type, scope hint), `docs/reference/settings.md` (complete reference) and one profile under `examples/` (or `examples/README.md` under "Not shown" with its reason).
-   Settings are changed through `dev-factory settings`, never by writing a layer file by hand.
-   Scripts find the plugin from their own location. Nothing may assume the plugin sits inside the repository it works on (`test/packaging.test.mjs` fails on a hard-coded `dev-factory/` path).
-   Commands, skills and agents call scripts as `node "${CLAUDE_PLUGIN_ROOT}/..."`.
-   `claude plugin validate .` must pass, and `test/hygiene.test.mjs` and `test/docs.test.mjs` sweep every tracked file for secrets, tracker sites, unknown `dev-factory <command>` names and broken links.
-   Commits in this repository carry no agent attribution lines (`CONTRIBUTING.md`). Do not add `Co-Authored-By` or a session link.
-   One commit per task, after its tests pass.

## Review Focus

Five failure modes the spec implies that no task's own happy-path test would reach. Each line's test is added to the task that owns the code.

-   A Notion integration without the insert-comment capability: every write in a pass gets 403 and the pass must stop with a message naming the capability and how to grant it, not a bare `notion PATCH /comments 403`. (Task 4)
-   A status comment the integration did not write (a person's, or one the MCP server wrote before this change): `PATCH /v1/comments/<id>` answers 404, and STATUS must post a new comment so the phase is still recorded, never lose the phase. (Task 4)
-   `dev-factory status` on a machine with no tracker token, no `gh` login or no docker: each section prints as unavailable with its reason and every other section still prints. (Task 2)
-   A session in the pass loop that dies without a result line: the loop must stop rather than pay for more sessions, and the frontier must be discarded so the next pass reads the same queue. (Task 8)
-   `caps.maxQaFixAttempts` lowered under a ticket that already has more attempts recorded: `qa.mjs start` refuses with the spent-budget message and the builder blocks the ticket, with no crash and no loop. (Task 6)

---

## File Structure

| File                           | Responsibility                                                             | Task    |
| ------------------------------ | -------------------------------------------------------------------------- | ------- |
| `settings.factory.json`        | the pass's base settings; gains `fastMode: false`                          | 1       |
| `scripts/tick.sh`              | the pass: preflight, gate, settings, the session loop, the records         | 1, 8, 9 |
| `test/pass-settings.test.mjs`  | new: what the generated pass settings guarantee                            | 1       |
| `scripts/status-report.mjs`    | new: the whole status report, as text or JSON, from scripts only           | 2       |
| `scripts/cli.mjs`              | `dev-factory status`                                                       | 2       |
| `commands/status.md`           | run one script, print its output                                           | 2       |
| `test/status-report.test.mjs`  | new: the report's sections and its unavailable paths                       | 2       |
| `scripts/sources/notion.mjs`   | the Notion adapter: reads today, reads and writes after Task 4             | 3, 4    |
| `scripts/sources/index.mjs`    | which sources a script can drive (`SCRIPTED`)                              | 4       |
| `scripts/mcp.mjs`              | which MCP servers a setup needs (`trackerIds`)                             | 4       |
| `skills/task-source/notion.md` | shrinks to the scripted-source rules                                       | 4       |
| `bin/qa.mjs`                   | the peer axis closed by an empty find; specialist records carried by scope | 5, 6    |
| `config.json`                  | `caps.maxQaFixAttempts` default, `scheduler.ticketsPerSession`             | 6, 9    |
| `references/tick/*.md`         | new: the tick steps the orchestrator reads only when they apply            | 7       |
| `commands/tick.md`             | the pass loop, with a pointer to each reference                            | 5, 7, 9 |

Tasks that touch the same file run in order: 3 before 4, 5 before 6 (`bin/qa.mjs`), 5 before 7 before 9 (`commands/tick.md`), 1 before 8 before 9 (`scripts/tick.sh`).

---

### Task 1: Fast mode is never on in a scheduled pass

A pass must not draw from credits. `fastMode` lives in `~/.claude/settings.json`, which still applies under `--settings`, so the generated pass settings must set it themselves. The pass also records what the session actually ran with, because managed settings or an env override could still win.

**Files:**

-   Modify: `settings.factory.json` (add `"fastMode": false` beside `"sandbox"`)
-   Modify: `scripts/factory-settings.mjs:build` (set `out.fastMode = false` after the base is read, so an edited base cannot drop it)
-   Modify: `scripts/tick.sh` (after `df_stream_result`, log the result's `fast_mode_state`)
-   Modify: `docs/reference/scheduling.md` (one line: a pass runs with fast mode off, and why)
-   Test: `test/pass-settings.test.mjs` (new), `test/scheduler-pass.test.mjs`

**Interfaces:**

-   Consumes: `build(...)` from `scripts/factory-settings.mjs`, already exported and already imported by `test/mcp.test.mjs`; `df_stream_result STREAM OUT` from `scripts/runtime.sh`.
-   Produces: nothing other tasks call.

-   [ ] **Step 1: Write the failing tests**

In a new `test/pass-settings.test.mjs`, first line `import './isolate-state.mjs';`, using the `L(user, project)` layers helper and `writeStub` the way `test/method-skills.test.mjs` does:

```js
test('the generated pass settings turn fast mode off', () => {
	assert.equal(build(L()).fastMode, false);
});

test('fast mode stays off even when the user settings turn it on', () => {
	// writeStub a ~/.claude/settings.json holding { fastMode: true, enabledPlugins: {} }
	assert.equal(build(L()).fastMode, false);
});
```

In `test/scheduler-pass.test.mjs`, one test: a pass whose result line carries `"fast_mode_state":"on"` writes a line naming fast mode into `DF_LOG`.

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/pass-settings.test.mjs test/scheduler-pass.test.mjs`
Expected: FAIL, `fastMode` undefined and no log line.

-   [ ] **Step 3: Set `fastMode: false` in `settings.factory.json` and in `build`**

-   [ ] **Step 4: Log the session's own fast-mode state in `scripts/tick.sh`**

Read `fast_mode_state` out of `$STATE/last-pass.json` with the same `node -e` style the file already uses for result fields, and log it only when it is not `off`, as `<time> fast mode was <state> in this pass: it draws from credits (check managed settings and CLAUDE_CODE_* overrides)`.

-   [ ] **Step 5: Run the tests and the formatter**

Run: `test/sandboxed.sh test/pass-settings.test.mjs test/scheduler-pass.test.mjs && npx prettier@3.2.5 --check "**/*.{md,json,mjs}" && bash scripts/lint-vocabulary.sh`
Expected: PASS.

-   [ ] **Step 6: Commit** (`scheduled passes run with fast mode off`)

---

### Task 2: `dev-factory status` is the report; the command only prints it

Everything `commands/status.md` tells a model to do is already script output: `usage.mjs report --json`, `tasks.mjs list`, `open-prs.mjs`, `gh pr list`, `docker compose ls`, `boards.mjs list`, a log tail. One script does all of it, and the command becomes a single Bash call on a cheap model.

**Files:**

-   Create: `scripts/status-report.mjs`
-   Modify: `scripts/cli.mjs` (the header's command list, and the `status` case)
-   Modify: `commands/status.md` (replaced; add `model: haiku` to the frontmatter)
-   Modify: `docs/reference/commands.md` (the `/dev-factory:status` entry says it runs `dev-factory status`)
-   Test: `test/status-report.test.mjs` (new)

**Interfaces:**

-   Consumes: `report()` and `unknownReason()` from `scripts/usage.mjs`; `makeSource`, `missingCredentials` from `scripts/sources/index.mjs` (or `tasks.mjs list` as a child process, whichever the existing frontier code does — follow `scripts/frontier.mjs`); `openPrs` from `scripts/open-prs.mjs`; `get`/`load` from `scripts/config.mjs`.
-   Produces: `export async function statusReport({ now, env, config, run } = {})` returning
    `{ usage: {text, error}, fastMode: {user, note}, frontier: [{key, title, blockers: [{key, done}]}], inFlight: [{key, state, stale, blocked, lastComment}], prs: {count, cap, list}, environments: {stacks, live, portsLock, wokwi, boards}, lastTick: [lines] }`,
    and `export function statusText(report)` returning the printable report. `run` is the child-process runner, injected so tests never reach the machine's docker or `gh`.

-   [ ] **Step 1: Write the failing tests**

In `test/status-report.test.mjs`, with `./isolate-state.mjs` first and a `run` stub:

```js
test('every section prints, each with its own numbers', async () => {
	const text = statusText(await statusReport({ run: stubRun, config: cfg }));
	for (const h of ['Usage', 'Frontier', 'In flight', 'Open PRs', 'Environments', 'Last tick']) assert.match(text, new RegExp(h));
});

test('a section whose command fails prints as unavailable with its reason, and the others still print', async () => {
	// stubRun throws for `gh` and for `docker`
	const text = statusText(await statusReport({ run: failingRun, config: cfg }));
	assert.match(text, /Open PRs: unavailable \(.*gh.*\)/);
	assert.match(text, /Environments: unavailable/);
	assert.match(text, /Frontier/);
});

test('a tracker the machine has no token for is unavailable, never an empty queue', async () => {
	// config with tasks.source notion and no NOTION_TOKEN
	assert.match(statusText(await statusReport({ run: stubRun, config: notionCfg })), /Frontier: unavailable \(needs/);
});

test('fast mode on in the user settings is reported with what it means', async () => {
	// stub ~/.claude/settings.json with fastMode true
	assert.match(statusText(await statusReport({ run: stubRun, config: cfg })), /Fast mode: on in your Claude settings/);
});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/status-report.test.mjs`
Expected: FAIL, `scripts/status-report.mjs` not found.

-   [ ] **Step 3: Write `scripts/status-report.mjs`**

Sections in the order `commands/status.md` has them today, with the same fields: the usage windows, pacing, consumption, in-flight, top tasks and spend by phase come from `report()` (reuse its own text rendering; do not reformat it), then the fast-mode line, the frontier with each task's blockers, the in-flight list flagging anything older than `caps.stallMinutes` as a stray and anything carrying `tasks.blockedLabel` with its last comment, the PR count against `caps.maxOpenPrs` with the open list, the environment lines only for `environment.type` in `compose|idf|pio|qemu|wokwi|hil` (plus Wokwi minutes and `boards.mjs list` where those apply), and the last lines of `~/Library/Logs/dev-factory-tick.log`. Every section catches its own failure and renders `<Section>: unavailable (<reason>)`. A tracker read that exits 21 is unavailable, never an empty list. `--json` prints the object.

-   [ ] **Step 4: Add `status` to `scripts/cli.mjs`**

One case that calls `statusText(await statusReport())`, passing `--json` through. Add the line to the header's command list, after `scheduler`.

-   [ ] **Step 5: Replace `commands/status.md`**

Frontmatter: the existing `description`, plus `model: haiku`. Body: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/status-report.mjs"`, print its output verbatim in one message, add nothing and interpret nothing; if it exits non-zero, print its message. Do not add `context: fork`: a forked command reports back as a task notification instead of answering in the turn.

-   [ ] **Step 6: Run the tests, the formatter and the sweeps**

Run: `test/sandboxed.sh test/status-report.test.mjs test/docs.test.mjs test/hygiene.test.mjs test/commands.test.mjs && npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`
Expected: PASS.

-   [ ] **Step 7: Commit** (`status is a script, not a model report`)

---

### Task 3: The Notion adapter writes page properties

The adapter reads over the Notion API already. These are the write operations that only touch a page's properties, so they need no comment capability and can land on their own.

**Files:**

-   Modify: `scripts/sources/notion.mjs` (add to the returned object; keep `VERSION = '2022-06-28'`)
-   Test: `test/sources.test.mjs`

**Interfaces:**

-   Consumes: the file's own `call(method, path, body)`, `pageFor(key)`, `typeOf(name, fallback)`, `keyOf(page)`, `P` (the property names from `sources.notion.properties`) and `states`.
-   Produces, on the object `notionSource` returns, the same shapes `scripts/tasks.mjs` already calls on the github adapter:

    -   `async get(key)` -> `{key, title, type, labels, state, body, blockedBy: [{key, done}], comments: [text]}`
    -   `async setState(key, state)` -> `{key, state}`; a status the database refuses leaves the page as it was and throws with the name it refused
    -   `async addLabel(key, name)` / `async removeLabel(key, name)` -> `{key, labels}`
    -   `async link(key, {branch, pr, qaVerdict, evidence})` -> `{key}`; writes only the properties `sources.notion.properties` names and the database has
    -   `async create({title, body, type, labels, blockedBy, parent})` -> `{key}`
    -   `async init()` -> `{ok, missing: [property names]}`; creates nothing, since a Notion database's schema is a person's

-   [ ] **Step 1: Write the failing tests**

In `test/sources.test.mjs`, beside the existing Notion read tests, with a `fetchImpl` stub that records each request:

```js
test('setState patches the page status by the name the states map gives', async () => {
	/* expect PATCH /v1/pages/<id> with properties[Status] = { status: { name: 'In progress' } } */
});
test('setState on a select-typed status property sends select, not status', async () => {});
test('addLabel keeps the labels the page already has, removeLabel keeps the rest', async () => {});
test('link writes only the properties the database has', async () => {});
test('create files the task in the database with the factory label and returns its key', async () => {});
test('get reports each blocker and whether it is done', async () => {});
test('init names the properties the database is missing and creates nothing', async () => {});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/sources.test.mjs`
Expected: FAIL, `src.setState is not a function`.

-   [ ] **Step 3: Implement the seven methods in `scripts/sources/notion.mjs`**

Properties go through `typeOf` so a `status` and a `select` database both work. `create` posts to `/v1/pages` with `parent: {database_id: db}` and the body as one paragraph block per line. `blockedBy` writes the relation property when the database has it. Every call keeps the file's `call()` error shape.

-   [ ] **Step 4: Run the tests**

Run: `test/sandboxed.sh test/sources.test.mjs`
Expected: PASS.

-   [ ] **Step 5: Commit** (`notion: write a task's properties from the adapter`)

---

### Task 4: Notion comments are scripted, and `notion` becomes a scripted source

With comments scripted, a pass needs no Notion MCP server: 77 tool schemas leave every pass context, the orchestrator stops reading `skills/task-source/notion.md`, and the model stops performing the writes.

**Files:**

-   Modify: `scripts/sources/notion.mjs` (`comment`, `editComment`, `self`)
-   Modify: `scripts/sources/index.mjs` (`SCRIPTED` gains `'notion'`)
-   Modify: `scripts/mcp.mjs` (`trackerIds` returns no server for `notion`; the warning at line ~318 then applies to jira only)
-   Modify: `skills/task-source/notion.md` (down to the database schema, the token, the capabilities and a pointer to the scripted-source commands)
-   Modify: `skills/task-source/SKILL.md` (notion listed under the scripted sources; the MCP section is jira only)
-   Modify: `commands/tick.md` (section 0 steps 2 and 3, and every other "jira and notion refuse it" aside, name jira only)
-   Modify: `docs/reference/tasks.md`, `docs/reference/mcp.md`
-   Test: `test/sources.test.mjs`, `test/mcp.test.mjs`, `test/tasks.test.mjs`

**Interfaces:**

-   Consumes: Task 3's adapter; `updateStatus(comments, {key, runId, phase, sections, self})` from `scripts/status-lib.mjs`, which `scripts/tasks.mjs:169` already calls with `src.self()` and `src.editComment(key, editId, text)`.
-   Produces:

    -   `async self()` -> the integration's own user id, from `GET /v1/users/me`, or `null` when it cannot be read
    -   `async comment(key, text, {parentId} = {})` -> `{id}`, from `POST /v1/comments`
    -   `async editComment(key, editId, text)` -> `{id}`, from `PATCH /v1/comments/<editId>`; it throws a `NotMine` error when Notion answers 404, and `tasks.mjs status` then posts a new comment
    -   `comments(key)` keeps its shape and gains `editId` (the comment id), as the github adapter does

-   [ ] **Step 1: Write the failing tests**

```js
test('a phase edits the run status comment the integration itself wrote', async () => {});
test('a status comment the integration did not write is not edited: a new comment carries the phase', async () => {
	/* PATCH answers 404 -> expect a POST /v1/comments and the phase present in its body */
});
test('a write refused for want of the insert-comment capability says which capability to grant', async () => {
	/* POST /v1/comments answers 403 -> the message names the capability and the integration page */
});
test('notion is a scripted source: tasks.mjs no longer exits 4 for a write', async () => {});
test('a setup whose tasks.source is notion needs no tracker MCP server', () => {
	/* trackerIds('notion', catalog()) is empty; the jira warning is unchanged */
});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/sources.test.mjs test/mcp.test.mjs test/tasks.test.mjs`
Expected: FAIL.

-   [ ] **Step 3: Implement `self`, `comment` and `editComment`, and carry `editId` through `comments`**

Notion's update-a-comment endpoint takes `rich_text` or `markdown`, never both, and refuses a comment another author wrote with 404; a missing insert-comment capability is 403. Map 403 to a message naming the capability, and 404 from `editComment` to the `NotMine` error `tasks.mjs status` falls back on. Send the API version the endpoint needs for comment updates as a per-call header, leaving `VERSION` as the file's default for every other call; if the live API refuses the update under both versions, keep `editComment` throwing `NotMine` so STATUS posts a new comment, and say so in `skills/task-source/notion.md`.

-   [ ] **Step 4: Move `notion` into `SCRIPTED` and out of the tracker servers**

`scripts/sources/index.mjs`: `SCRIPTED = ['local', 'github', 'notion']`. `scripts/mcp.mjs`: `trackerIds` maps only `jira`. Leave the `notion` entry in `mcp/catalog.json`: a person may still want it in an interactive session.

-   [ ] **Step 5: Rewrite the prompts and the reference**

`skills/task-source/notion.md` keeps the database schema, the token, the two capabilities the integration needs and a pointer to the scripted commands in `SKILL.md`; everything that told a model to drive the MCP server goes. Remove the "jira and notion" asides in `commands/tick.md` that no longer hold.

-   [ ] **Step 6: Run the tests and the sweeps**

Run: `test/sandboxed.sh test/sources.test.mjs test/mcp.test.mjs test/tasks.test.mjs test/docs.test.mjs test/hygiene.test.mjs test/commands.test.mjs && npx prettier@3.2.5 --check "**/*.{md,json,mjs}" && bash scripts/lint-vocabulary.sh`
Expected: PASS.

-   [ ] **Step 7: Verify once against the live API before the next pass**

Run, in the main checkout with the token loaded: `node scripts/tasks.mjs comment <KEY> --file /tmp/df-probe.txt` then `node scripts/tasks.mjs status <KEY> --run 1 --phase "probe done head=0000000"` twice, and check in Notion that the second edited the first rather than adding a comment. Record the outcome in the commit message; if the edit is refused, the fallback from Step 3 is what ships.

-   [ ] **Step 8: Commit** (`notion: comment and move tasks from the adapter, not the MCP server`)

---

### Task 5: An empty peer find closes the peer axis

The peer step runs three reviewers in turn. When `find` lists no claims there is nothing for `verify` to run and nothing for `recheck` to confirm, yet both are dispatched, each at ~42k tokens, in every round.

**Files:**

-   Modify: `bin/qa.mjs` (`reviewStage` at ~line 2073; a new `peerClose` beside it)
-   Modify: `commands/tick.md` (section 6 step 2b)
-   Test: `test/qa.test.mjs`

**Interfaces:**

-   Consumes: `parseFindings`, `atHead`, `cleanTree`, `writeRecord`, `reviewFile`, `diffHash`, `countBy`, `baseFor` — all already in `bin/qa.mjs`.
-   Produces: `export function peerClose({root, head, base = baseFor(root)})`, and `reviewStage` returns `{stage, head, file, closed}`, `closed` true only for an empty `find`. The record `peerClose` writes at `reviewFile(root, head, 'peer')` has the field set `reviewRecord` produces for the peer axis (`axis`, `head`, `diffHash`, `round`, `by`, `summary`, `counts`, `unconfirmed`, `findings`, `at`) plus `closedBy: 'find-empty'`, so `reviewAt`, `reviewStatus`, `verify` and the review ledger read it like any other record. `by` is `null`: `reviewStage` takes no `by` and no reviewer made this record, which is what `closedBy` says instead.

-   [ ] **Step 1: Write the failing tests**

```js
test('a find stage with no claims records the peer axis as clean and says it closed it', () => {
	/* reviewStage({stage:'find', findings:'[]'}) -> closed true; reviewStatus().axes.peer.blocking === 0 */
});
test('a find stage with claims does not close the axis', () => {});
test('a peer axis closed by an empty find does not carry to a commit that changed the diff', () => {
	/* commit a change, then reviewStatus at the new head -> axes.peer is null */
});
test('verify accepts a peer axis closed by an empty find', () => {});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/qa.test.mjs`
Expected: FAIL, `closed` undefined and `axes.peer` null.

-   [ ] **Step 3: Implement `peerClose` and call it from `reviewStage`**

`peerClose` writes the record described above with `summary` saying the find stage found nothing to verify. `reviewStage` calls it when `stage === 'find'` and the parsed list is empty, after writing the find stage file.

-   [ ] **Step 4: Tell the orchestrator to stop after an empty find**

In `commands/tick.md` section 6 step 2b, after the `find` dispatch: read `qa.mjs review status`; when `peer` is already recorded, the step is done — do not dispatch `verify` or `recheck`, and go on to step 3.

-   [ ] **Step 5: Run the tests and the sweeps**

Run: `test/sandboxed.sh test/qa.test.mjs test/commands.test.mjs && npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`
Expected: PASS.

-   [ ] **Step 6: Commit** (`peer review: nothing found, nothing to verify`)

---

### Task 6: A clean specialist step is carried across a fix round, and QA gets three attempts

`reviewAt` already carries a record forward when the whole diff is unchanged (`diffHash`), which covers a merge of the base but never a fix round. A specialist axis is scoped to its own globs, so when a fix touches none of them its clean verdict still holds. Spec and standards have no such scope and keep re-running every round.

**Files:**

-   Modify: `bin/qa.mjs` (`reviewAt` at ~line 1983, `reviewStatus` at ~line 1997; a new `carriedByScope`)
-   Modify: `config.json` (`caps.maxQaFixAttempts`: 5 -> 3)
-   Modify: `docs/reference/settings.md` (the `caps.maxQaFixAttempts` row's default)
-   Modify: the example profile that sets `caps.maxQaFixAttempts` (if none does, set it to 5 in `examples/web/.devfactory/config.json`, which keeps "a project raises it" shown)
-   Test: `test/qa.test.mjs`, `test/config.test.mjs`

**Interfaces:**

-   Consumes: `carried(root, record, head, base)` and `globToRegExp`, both already in `bin/qa.mjs`; `review.specialistAxes`, which `reviewStatus` already receives as `specialistAxes`.
-   Produces: `export function carriedByScope(root, record, head, base, globs)` -> boolean: true when `record.head` is an ancestor of `head` and no file changed between them matches `globs`. `reviewAt(root, head, axis, base, globs = null)` consults it after `carried` and only when `globs` is a non-empty list; the record it returns then carries `carriedFrom`, as a diff-hash carry does.

-   [ ] **Step 1: Write the failing tests**

```js
test('a clean data step is carried over a fix that touched no migration', () => {
	/* record data clean, commit a fix under src/, reviewStatus -> axes.data.carriedFrom is the earlier head */
});
test('a fix inside the axis globs makes its record stale', () => {
	/* the same, with the fix under migrations/ -> axes.data is null */
});
test('spec and standards are never carried by scope', () => {});
test('a carried specialist record still blocks when it had Critical findings', () => {});
test('the QA fix budget is three attempts by default', () => {
	/* get('caps.maxQaFixAttempts') === 3 */
});
test('a ticket already past a lowered budget is refused by start with the spent-budget message', () => {
	/* four recorded failed runs, cap 3 -> start exits 4, message starts "QA fix budget spent" */
});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/qa.test.mjs test/config.test.mjs`
Expected: FAIL.

-   [ ] **Step 3: Implement `carriedByScope` and thread the globs through `reviewStatus`**

`reviewStatus` passes `specialistAxes[axis]` when the axis is in `SPECIALIST_AXES`, and `null` otherwise. The firmware axis's extra source trigger (`FIRMWARE_SOURCE` and `firmwareGlobsFor`) counts as part of its scope, as `triggeredAxes` already treats it.

-   [ ] **Step 4: Lower the default fix budget to three**

Change `config.json`, the row in `docs/reference/settings.md` and the example profile. Say in the reference that a project raises it, and that a spent budget blocks the ticket for a person rather than failing it.

-   [ ] **Step 5: Run the tests, the formatter and the example sweep**

Run: `test/sandboxed.sh test/qa.test.mjs test/config.test.mjs test/examples.test.mjs test/settings-catalog.test.mjs test/docs.test.mjs && npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`
Expected: PASS.

-   [ ] **Step 6: Commit** (`review: carry a specialist step a fix did not touch; three QA attempts`)

---

### Task 7: The tick prompt keeps the loop and reads the rest on demand

`commands/tick.md` is 93,458 bytes and rides every orchestrator turn, though stacking, auto-merge, bugbot, the blocked path, firmware lanes and post-merge validation apply to a handful of them. Moving those into files the orchestrator reads when the step applies cuts the per-turn prefix for every pass and every interactive factory session.

**Files:**

-   Create: `references/tick/stacking.md`, `references/tick/automerge.md`, `references/tick/bugbot.md`, `references/tick/blocked.md`, `references/tick/firmware-lanes.md`, `references/tick/validation.md`
-   Modify: `commands/tick.md` (each moved section becomes one line naming its file and when to read it)
-   Modify: `AGENTS.md` ("Where things are": the tick row names `references/tick/`)
-   Modify: `docs/reference/scheduling.md`, `docs/reference/layout.md`
-   Test: `test/commands.test.mjs` (the size and pointer rules), `test/docs.test.mjs` (the new folder's links)

**Interfaces:**

-   Consumes: nothing; this is a move.
-   Produces: the orchestrator reads a reference as `${CLAUDE_PLUGIN_ROOT}/references/tick/<name>.md`. Every rule keeps its current wording: a reference is a cut, never a rewrite.

-   [ ] **Step 1: Write the failing tests**

```js
test('tick.md is under 40,000 bytes', () => {});
test('every reference tick.md names exists, and every reference file is named by tick.md', () => {});
test('a reference is read by its plugin-root path, never by a bare relative path', () => {});
test('no reference file holds a step tick.md also still holds', () => {
	/* no heading appears in both */
});
```

Target: `commands/tick.md` under 40,000 bytes, which is the loop plus the pointers.

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/commands.test.mjs`
Expected: FAIL at the size assertion.

-   [ ] **Step 3: Move the six sections out**

Cut each section whole into its file, with a one-line heading of its own, and leave in `commands/tick.md` a line of the form: when `<condition>`, read `${CLAUDE_PLUGIN_ROOT}/references/tick/<name>.md` and follow it. The condition must be decidable from what the orchestrator already has in context (a setting, a label, `lanes`, a PR state), so no reference is read speculatively.

-   [ ] **Step 4: Keep the sweeps honest**

`test/docs.test.mjs` and `test/hygiene.test.mjs` walk tracked files: check the new folder passes both, and add it to `docs/reference/layout.md` so the plugin's layout is still described.

-   [ ] **Step 5: Run the whole suite**

Run: `test/sandboxed.sh` (the full run: this task moves prompt text many tests read)
Expected: the same failures and cancellations as `main`, no new ones.

-   [ ] **Step 6: Commit** (`tick: the loop in the prompt, the rest read when it applies`)

---

### Task 8: A pass is a loop of sessions

The pass runs one `claude -p` with no turn limit, and its context grows across every ticket it handles. This task makes the loop, with one stream, one budget share and one ledger ingest per session, while still starting exactly one session, so the behaviour is unchanged until Task 9 gives a session less to do.

**Files:**

-   Modify: `scripts/tick.sh` (the block from `df_ledger_watch` to `run-record.mjs pass`)
-   Modify: `scripts/runtime.sh` (only if a helper needs a per-session argument)
-   Test: `test/scheduler-pass.test.mjs`, `test/scheduler-usage.test.mjs`

**Interfaces:**

-   Consumes: `df_ledger_watch STREAM STATE BUDGET LOG`, `df_ledger_unwatch`, `df_stream_result STREAM OUT`, `df_prune_passes DIR PREFIX`, `df_usage_gate`, `df_usage_read` from `scripts/runtime.sh`; `usage-ledger.mjs ingest --stream --state --pass`; `run-record.mjs pass --result-file --started --exit --stream`.
-   Produces: streams at `$STATE/passes/$STARTED.jsonl` for the first session and `$STATE/passes/$STARTED-<n>.jsonl` for each one after it (`df_prune_passes` already keeps the newest 20 by prefix). `$STATE/last-pass.json` stays the last session's result. `run-record.mjs pass` is called once for the pass, with `--stream` repeated per session; accept the flag more than once there and record every session's stream.

-   [ ] **Step 1: Write the failing tests**

```js
test('a pass with one session writes the same records as before', () => {});
test('each session gets its own stream file and its own ledger ingest', () => {});
test('a session that ends without a result line stops the loop and discards the frontier', () => {});
test('the budget left after a session is what the next one gets, and a spent budget ends the pass', () => {});
test('the usage gate is read again between sessions, and a deferring gate ends the pass cleanly', () => {});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/scheduler-pass.test.mjs test/scheduler-usage.test.mjs`
Expected: FAIL on the per-session stream and the loop stop.

-   [ ] **Step 3: Wrap the session in a `while` loop in `scripts/tick.sh`**

bash 3.2: a counter and `$STARTED-$n` names, no arrays beyond the `${X[@]+...}` idiom already in the file. One iteration: pick the stream name, watch the ledger, run `claude -p` with the remaining budget, unwatch, read the result, ingest, then decide whether to continue. It continues only while every one of these holds: the session exited 0, it left a result line, that line is not an error and does not say `tick: aborted`, the gate still allows a session, the budget left is above a floor, and the session said it has work left. Nothing says that yet, so the loop runs once.

-   [ ] **Step 4: Record the pass once, over every session**

Let `run-record.mjs pass` take `--stream` repeatedly, and commit or discard the frontier on the loop's outcome, not on one session's.

-   [ ] **Step 5: Run the tests**

Run: `test/sandboxed.sh test/scheduler-pass.test.mjs test/scheduler-usage.test.mjs test/usage-ledger.test.mjs`
Expected: PASS.

-   [ ] **Step 6: Commit** (`a pass can run as more than one session`)

---

### Task 9: A session finishes its tickets and ends

With the loop in place, a session is given a ticket budget. It claims at most that many new tasks, finishes what it claimed, says whether work is left, and exits; the next session starts at the pass's base context instead of carrying the last ticket's.

**Files:**

-   Modify: `config.json` (`scheduler.ticketsPerSession`, default 1)
-   Modify: `scripts/config.mjs` (validate: an integer from 1 to 10)
-   Modify: `settings/options.json` (group `Scheduling`, title `Tickets per session`, type `number`, scope hint `user`)
-   Modify: `docs/reference/settings.md`, `docs/reference/scheduling.md`
-   Modify: `examples/machine/config.json` (set it)
-   Modify: `scripts/tick.sh` (export `DF_TICK_TICKETS`; continue the loop while the session reports work left)
-   Modify: `commands/tick.md` (the claim loop and the exit line)
-   Test: `test/config.test.mjs`, `test/scheduler-pass.test.mjs`, `test/commands.test.mjs`, `test/examples.test.mjs`

**Interfaces:**

-   Consumes: Task 8's loop condition "the session said it has work left".
-   Produces: `DF_TICK_TICKETS`, the tickets one session may claim, read by the prompt as `DF_DISK_LOW` and `DF_USAGE_SLOTS` already are. The session's result line gains one field, `left=<n>`: startable tasks it did not take up. `scripts/tick.sh` continues while `left` is above 0.

-   [ ] **Step 1: Write the failing tests**

```js
test('ticketsPerSession is validated as an integer from 1 to 10, and the message names the key', () => {});
test('the pass exports the ticket budget to the session', () => {});
test('a session reporting left=2 starts another session; left=0 ends the pass', () => {});
test('the pass never starts more sessions than the gate allows, whatever left says', () => {});
```

-   [ ] **Step 2: Run them and watch them fail**

Run: `test/sandboxed.sh test/config.test.mjs test/scheduler-pass.test.mjs`
Expected: FAIL.

-   [ ] **Step 3: Add the setting in its five places**

-   [ ] **Step 4: Export it and read `left` in `scripts/tick.sh`**

-   [ ] **Step 5: Teach the prompt its ticket budget**

In `commands/tick.md`: housekeeping and advancing finished work (sections 0 and 5) run in every session, since they free capacity. Section 3 claims at most `DF_TICK_TICKETS` new tasks; the per-ticket loop in section 4 keeps going for the tasks this session claimed, and once they are through, section 7 ends the session with `left=<n>` counting the startable tasks still waiting. The old "go back to section 2 and claim the next startable task until the queue is empty" instruction is replaced by this, and the reason is stated: a session that ends gives the next one a fresh context.

-   [ ] **Step 6: Run the whole suite**

Run: `test/sandboxed.sh`
Expected: the same failures and cancellations as `main`, no new ones.

-   [ ] **Step 7: Commit** (`a session claims its tickets, finishes them and ends`)

---

## After the tasks: measure before going further

The ledger records spend by role and by phase (0.46.0). Compare one week before and after on the same project:

-   `dev-factory usage report`: the orchestrator's share of cost, and cost per ticket.
-   `~/.dev-factory/<project>/passes/<time>.jsonl`, the `init` line: the tool count (227 before the lean-pass work, ~35 after it, and lower again once the Notion server leaves).
-   Reviewer records per ticket (`.dev-factory/review/`) and QA attempts (`qa.mjs retries`), to see whether Tasks 5 and 6 cut rounds without pushing tickets into the blocked path.

Two levers from the research are deliberately left for that measurement to settle: running spec and standards as one reviewer dispatch below a diff-size threshold, which trades the fresh context per axis for half the dispatches, and lowering `models.builderContextWindow` from 400,000, which trades detail for earlier compaction.
