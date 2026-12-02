# Phase 2 hand-off: where to pick up

For the next agent or session. Read `AGENTS.md`, then this file, then `docs/superpowers/plans/2026-12-02-phase-2-reporting-and-evidence.md` (the plan), `docs/superpowers/plans/HANDOFF-phase-1.md` (what phase 1 built, which this phase builds on) and `docs/superpowers/specs/2026-12-01-fork-parity-and-autonomy-design.md` (the binding spec).

## Scope

Phase 2 is slices 7, 6, 9 and 8, built in that order (tasks 1 to 16). Phase 3 is a plan, not work.

## Rules the owner set

-   **No review while building.** The owner reviews later. A whole-phase review is still owed before any PR is opened; the plan's "Review Focus" lists what to look at first.
-   **One implementer per slice**, not per task. Commit locally, one commit per task, naming files explicitly (never `git add -A`).
-   **Nothing is pushed or merged unless the owner asks.**
-   **Do not run the whole test suite.** Run the files each task touches plus the gate files (`comment`, `tasks`, `sources`, `jira-mcp`, `notion-upload`, `commands`, `agents`, `docs`, `readme`, `hygiene`, `packaging`, `config`, `settings-catalog`, `frontier`, `improve`), then `bash scripts/lint-vocabulary.sh`, `npx prettier@3.2.5 --check` on changed files and `claude plugin validate .`. Never `npm install`, never touch real docker, never run `test/e2e-env.test.mjs`.
-   Each slice bumps both `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.

## Branch layout

| Slice                          | Branch                            | Version | State                                 |
| ------------------------------ | --------------------------------- | ------- | ------------------------------------- |
| 7 (one status comment per run) | `feat/status-comment` (off main)  | 0.34.0  | Done, local, unreviewed (tasks 1-5)   |
| 6 (comment kinds, decisions)   | `feat/decisions-evidence` (off 7) | 0.35.0  | Done, local, unreviewed (tasks 6-10)  |
| 9 (coverage and Notion)        | `feat/coverage-notion`            | 0.36.0  | Done, unreviewed (tasks 11-12)        |
| 8 (QA report and TL;DR)        | `feat/qa-report` (off 6, with 9)  | 0.37.0  | Done, local, unreviewed (tasks 13-16) |

Versions were renumbered: `main` was at 0.33.0 (all of phase 1) when phase 2 started, so the plan's numbers (0.32.0 to 0.35.0) are two steps behind; follow this table. The plan's line numbers were read at 0.26.1: find code by the quoted text.

## Slice 7: what was built

-   Task 1: `scripts/status-lib.mjs` (in the `AGENTS.md` test list) with `statusBody`, `parseStatus`, `updateStatus`, `phaseHistory`. The body's first line is `**dev-factory run <runId>** <KEY>`, then `### Phases` with `- phase: <text>` lines, then `### Summary`, `### Coverage`, `### Evidence`, then the phase marker line last. `run=<runId>` goes before the first `name=value` word of the newest phase (so `resume started (budget) run=N head=…`, as the tick already wrote it), not literally after the state. A line inside a section that would read as one of the headings is escaped with `\`. `parseStatus` also checks that the marker's `run=` matches the first line. `phaseHistory` places a run's phases at its newest status comment, so "the newest phase" stays right when standalone comments follow.
-   Task 2: `comment()` returns `{ id }` (GitHub parses `#issuecomment-<n>` from what `gh issue comment` prints); `comments()` adds `editId` (GitHub only when the comment has a url, so existing `deepEqual`s hold); `editComment()` for GitHub (`gh api -X PATCH repos/<repo or {owner}/{repo}>/issues/comments/<digits> --input -`) and local (one activity line, same time; another task's id refused). `tasks.mjs status` creates when the source has no `editComment`.
-   Task 3: `linkify`, `renderHtml` and `quietMentions` in `comment-lib.mjs`; `comment.mjs status` and `comment.mjs phases`. Deviations: `linkify` takes a `key` option and then links only keys with that prefix (so `UTF-8` is not a task); it never touches the marker line, fenced blocks, inline code or existing links, and `parseStatus` reads a linked key or phase back plain, so a linked body still edits the same comment. A bare `@name` in a section or phase is shown as code, as phase 1 does for blocked comments (beyond the plan).
-   Task 4: `editJiraIssueComment` in `scripts/jira-mcp.mjs`. Beyond the plan, it also refuses unless the new text is a status comment of the same issue and run, and the existing comment's author is the account the server signs in as (`GET /myself`), so a status-looking comment a person typed is not rewritten. `getJiraIssue` and the Jira source give each comment `editId` (its own id).
-   Task 5: `tick.md` writes run phases with STATUS and reads every phase rule (resume count, fix versus fresh, bugbot rounds, validation) through `comment.mjs phases`; `skills/task-source` (SKILL, github, local, jira, notion), `commands/build.md` (its run.json now carries a `runId`), `commands/validate.md` and `docs/reference.md` match. Standalone (they notify): blocks, decisions, the run record, everything section 5 writes after a run (`fix started`, auto-merge, review passed, done, bugbot) and `resume started (no worktree)`, which has no run. Also beyond the plan: the guard (`scripts/guard-lib.mjs`) now refuses `tasks.mjs status` to every factory agent, like the other tracker writes (an extension only, with a test in `test/guard.test.mjs`).

-   Review fixes: the bound is measured on the text as posted (`statusBody`/`updateStatus` take `finish`; `comment.mjs status --limit N`, default 30000), shrinking sections by halves from Evidence backwards before dropping them. `editJiraIssueComment` also refuses unless the status comment is the issue's newest comment, and `getJiraIssue` pages its comments. `updateStatus` takes `self` (GitHub's `self()` is `gh api user`; `comment.mjs status --self`) and skips status-looking comments by anyone else. Jira mention tokens are bracketed in sections and phases. `tasks.mjs status` and `comment.mjs status` apply the scrub rule to section files (`scrubSections`). A long phase keeps its `name=value` words and cuts free words first.

## Slice 7: not verified

-   No pass ran against a real tracker. The GitHub edit path relies on `gh issue view --json comments` giving each comment's `url` with `#issuecomment-<n>` and on `gh issue comment` printing that URL; both were taken from `gh`'s documented output, not observed here.
-   Jira through the Atlassian MCP server (not the token server): whether its comment reads carry an id usable as `editId`, and whether it has an edit tool, is unknown; the skill says to create when there is none.
-   That the scheduler, an agent reading prose, writes the comments file with `editId` for Jira and runs `comment.mjs phases` everywhere it used to read phase comments by eye. Only the wording is tested (`test/commands.test.mjs`).
-   `tasks.mjs unblock` is still not in the guard's list of tracker writes refused to agents; it was left as it was (out of this slice's scope).

## Slice 6: what was built

-   Task 6: `compose({ kind: 'decision', decision: { option, why, followup } })` writes `Chose:`, `Why:` and `Follow-up:` lines (an empty why or follow-up line is left out) and the marker `[dev-factory] decision: <option, cut at 120>`; `composeHtml` and `composeAdf` take it too (beyond the plan). `parseDecisions` reads the typed form and the old one-line form. `comment.mjs compose --kind decision` takes `--option/--why/--followup` or `--decision-file F` (JSON, beyond the plan, so an agent's words stay out of the command line, like `--ask-file`); `comment.mjs decisions --file`. `run-context.mjs write` had no field whitelist; it now checks `decisions` (a list of `{option, why, followup}`, strings of at most 500, option not empty, no other fields) and takes `--json-file`. A write replaces the whole list, so the tick writes the earlier decisions with the new one.
-   Task 7: `autoMerge.allowDecisions` (default `false`) in the four settings places. `decide` refuses `carries decisions made without a person (autoMerge.allowDecisions is off)` for a body section or `decisions > 0`, drafts included; with it on, the old note. `automerge.mjs` counts `decisions` in `<worktree>/.dev-factory/run.json`; a missing or unreadable file is 0 (the body is still read).
-   Task 8: `tick.md` counts decisions with `comment.mjs decisions`, composes with `--kind decision --decision-file`, and records role and decisions in one `run-context.mjs write --json-file`; the spec reviewer, the fix step and the ship dispatch get run.json `decisions`. `skills/ship` writes the section from run.json; `agents/factory-reviewer.md` and `skills/review` make a decision a criterion and one outside the ticket's scope a High finding.
-   Task 9: `uploadName`, `KEY_HUNK_SKIP`, `listEvidence` items gain `upload`, `step`, `shows`; the summary has a `Files` list; the Jira token server attaches under the upload name. Deviations: past 120 characters the case part is cut and a 6-hex hash of the on-disk name added, so two long cases sharing a start do not collide; a name outside `[A-Za-z0-9._-]` (a case file with a space) is not attached and named in `problems`, where before it was. The ship skill's alt text is built from the QA record (`<case>: <assertion>`), since a builder does not run `evidence.mjs plan` (it writes under `.dev-factory/evidence/`).
-   Task 10: `tick.md` section 5 runs `evidence.mjs plan` for every source, `coverage.mjs report`, and writes STATUS `ship done head=<sha>` with summary, coverage and evidence sections after LINK; a not-applicable record gives a one-line summary and no evidence. The STATUS `ship done` at the end of section 4 step 7 moved there, so the phase is written once. After the slice 7 review fixes were merged in, the `ship done` STATUS passes the source's options (`--limit`, `--self` for jira), and a test shows the sections built from `evidence.mjs plan` pass `scrubSections` and fit Jira's bound (a secret in an assertion is redacted from its shows line).

Review fixes (one commit): section 5 writes a bare STATUS `ship done head=<sha>` as soon as it sees `ship.done`, before the conflict check, and the sections come in a second STATUS of the same phase (`updateStatus` adds no second line when the phase repeats the newest one), so a conflicting PR still gets a fix pass; a shows line is redacted before it is cut at 300; decisions reach the reviewer, fixer and ship agents as a fenced `json` block labelled as data, not instructions; `comment.mjs decisions --count` counts every decision marker for `caps.maxDecisions`; auto-merge also catches the heading in bold, and the ship skill names `## Decisions made without a person` exactly.

## Slice 6: not verified

-   The plan's Task 8 step (one ship dispatch with a decision missing from the prompt, on the test repository) was not run: no network or test repository here. Whether a builder dropped the section before is unknown; the skill now reads run.json either way.
-   That the scheduler writes the decision JSON files and the section files as worded; only the wording is tested.
-   Jira's handling of the new attachment names (length, characters) was not observed; the names stay within the tool's existing 120-character bare-name rule.
-   Other sources (local `LINK`, Notion uploads) still use the on-disk names; only the Jira token server uses upload names.

## Slice 9: merged into slice 8

`feat/coverage-notion` (tasks 11 and 12 and its review fixes: `coverage.lcovPath` as a list or globs with merged hits and `totals.all`, a bounded report search inside the repository; the Notion source reads comments and people, and the preflight reads a task's comments once a pass) was merged into `feat/qa-report` before slice 8 started, as the plan says slice 8 needs 6, 7 and 9. Conflicts were the version (taken as 0.37.0 for slice 8, so slice 8 has no separate bump commit), the `tasks.mjs` usage line (both `people` and `status` kept) and two test files where both sides added tests (both kept).

## Slice 8: what was built

-   Task 13: `scripts/report-lib.mjs` (in the `AGENTS.md` test list with `scripts/report.mjs`): `buildReport` with the plan's eight sections in order, `none` for an empty one, failed cases first in the table and named in the verdict, and `[dev-factory] report` last; `tldr` with the verdict (at most 280), 3 to 5 bullets (at most 100), the numbers line and an https link. `KINDS` gained `report`. Beyond the plan: everything from the run is redacted before it is cut (`secrets`, `patterns`), defanged and kept from pinging anyone; a probe body is fenced with a fence longer than any run of backticks in it; the report is kept within `maxBody` as posted (`finish`, default 30,000), shrinking the least needed sections by halves by whole lines (an open fence closed again) with `… (cut to fit the size limit)`, the same approach as the status comment's bound. The TL;DR reads only counts and case names. Deviation: a probe's URL is `<host><path>`, because the probe record keeps no scheme and no query; probes also carry `expect`.
-   Task 14: `compose`, `composeHtml` and `composeAdf` take `kind: 'tldr', tldr` (the plan named compose and `--format html`; ADF was added so the Jira paths have it too). At most five bullets. `comment.mjs compose --kind tldr --tldr-file F` takes `--link` (beyond the plan), because the report's URL is known only after publishing. Tests show the tldr marker counts as a factory comment for `findReplies` and `findFixRequest` and is not read by `phaseHistory`.
-   Task 15: `scripts/report.mjs build|publish` and `report.publish` / `report.command` in the four settings places. `build` reads the newest finished QA run of the key (other keys and unfinished runs skipped), the probe answers from the manifest's evidence, each axis's review record at the run's head (else the newest), coverage through `coverage.mjs` `build` (a failure leaves the section `none`), run.json `decisions`, and the secrets env.json names; the report is checked with `scrubFindings` before it is written. `publish` prints the plan's lines; `attach` also carries `upload` and `file`. The PR comment id to edit is the number in the comment's `url` (`#issuecomment-<n>`), since `gh`'s `id` is a node id; `--self` limits it to one account. `command` runs `sh -c` with `DF_REPORT_FILE`, `DF_REPORT_KEY`, `DF_REPORT_RUN` and a 120-second timeout, and takes the last https `{"url"}` line.
-   Task 16: `tick.md` section 5, after the second `ship done` STATUS and before `inReview`: build, scrub, `gh pr view <N> --json comments` to a file, publish, then act on the line; then the TL;DR once per QA run (`--detail "run <N>"`, so a later pass sees it), scrubbed, as a COMMENT. A report that fails does not block the task (the TL;DR links the PR). `skills/task-source/jira.md` (the attachment) and `notion.md` (the child page), `README.md` (one line) and `docs/reference.md` (settings, a `QA report and TL;DR` section, the comment kinds, the layout table).

## Slice 8: not verified

-   No pass ran: posting and editing the report comment with `gh` (the `-F body=@file` PATCH and the URL `gh pr comment` prints), the Jira attachment of `report.md`, and a Notion child page made through its MCP server (the tool name `notion-create-pages` and how it takes markdown, and Notion's own size limits) were not observed.
-   That the scheduler, reading prose, runs the steps as worded; only the wording is tested (`test/commands.test.mjs`).
-   `report.command` was run only through `sh -c` in a test with a local command; the guard does not refuse `report.mjs publish` to agents (it writes nothing itself, but in `command` mode it runs the configured command), which a review may want to add, as slice 7 did for `tasks.mjs status`.
-   The whole test suite was not run (the owner's rule); the gate files were.

Phase 2 is complete: slices 7, 6, 9 and 8 (tasks 1 to 16) are built, local and unreviewed. A whole-phase review is owed before any PR is opened.

## Known gaps for the owner's review

-   Slice 7 is unreviewed. Start with the plan's Review Focus items for slice 7 (tests named there exist in `test/status.test.mjs` and `test/jira-mcp.test.mjs`).
