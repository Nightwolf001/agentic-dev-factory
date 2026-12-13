---
name: task-source
description: How to read and move the factory's tasks in whichever tracker the repository uses (local files, GitHub Issues, Notion or Jira). Use before any step that lists, claims, comments on, blocks or creates a task.
---

# Task source

The factory never assumes a tracker. `tasks.source` in the config names one of `local`, `github`, `notion`, `jira`, and every command speaks the operations below. This file defines them; the file next to it for your source says how to perform each one.

Read the active source with `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get tasks.source`. Read its status names with `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get source.states.<state>`.

## The model every source maps onto

A task has a **key** (`PREFIX-<number>`: `TASK-3` local, `GH-12` GitHub, `APP-123` Jira, `TASK-12` Notion), a title, a description, labels, a type, blockers and comments. Its status is one of five logical states:

| State        | Meaning                                                                         |
| ------------ | ------------------------------------------------------------------------------- |
| `ready`      | Labelled for the factory, unblocked, nobody working on it. The queue.           |
| `inProgress` | Claimed by a pass or a person running `/dev-factory:build`.                     |
| `inReview`   | A PR exists and waits for a person, or for the scheduler under `autoMerge`.     |
| `reviewed`   | The PR was approved or merged; QA, release and anything after belong to people. |
| `done`       | Finished. A task that blocks another must be `done` before the other is built.  |

`tasks.label` (default `dev-factory`) marks a task as the factory's. `tasks.blockedLabel` (default `factory-blocked`) marks one it gave up on until a person removes the label.

Dependencies are written in the description as a `Blocked by:` line (`Blocked by: TASK-2, TASK-3`, or a `Blocked by` heading with a list) in every source, so a plan keeps its order everywhere; Jira and Notion also carry native links. `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" ticket blocked-by --file F` reads them back.

## Operations

| Operation                               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LIST state`                            | Tasks in that state carrying `tasks.label`, oldest or highest-ranked first. `ready` leaves out tasks with `tasks.blockedLabel`.                                                                                                                                                                                                                                                                                                                                                |
| `LIST stale`                            | `inProgress` tasks not updated for `caps.stallMinutes`: orphans of a killed pass.                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET key`                               | Title, description, type, labels, blockers (each with whether it is done), comments.                                                                                                                                                                                                                                                                                                                                                                                           |
| `SET key state`                         | Moves the task. Never assume a workflow allows it: if the source refuses, leave the task, comment, and carry on.                                                                                                                                                                                                                                                                                                                                                               |
| `COMMENT key text`                      | Adds a comment or activity line. Text that came from telemetry or a person's data goes through `qa.mjs scrub` first.                                                                                                                                                                                                                                                                                                                                                           |
| `STATUS key run phase [sections]`       | Writes the run's one status comment (`scripts/status-lib.mjs`): the run's phases, then any Summary, Coverage and Evidence sections (the scheduler writes them with `ship done`: the QA summary, the coverage report, and one `- <upload>: <shows>` line per evidence file), then the phase marker line. Edits that comment while it is the task's newest comment; otherwise (a person wrote after it, or the source cannot edit) adds a new one that carries the run's phases. |
| `LINK key branch pr qaVerdict evidence` | Records where the work is: the GitHub branch URL, the draft PR URL, the QA verdict (`pass`, `fail`, `not applicable`) and the QA screenshots, wherever the source can hold them. Done by the scheduler after a PR passes `qa.mjs verify`, and by `/dev-factory:build`.                                                                                                                                                                                                         |
| `BLOCK key reason decision`             | Adds `tasks.blockedLabel` (and, for a question a person can answer, `tasks.questionLabel`), comments a short tagged note that ends with the marker line `[dev-factory] blocked: question` (or `blocked: factory` when no answer would help; compose it with `node "${CLAUDE_PLUGIN_ROOT}/scripts/comment.mjs"`), returns the task to `ready`. Never retry alone.                                                                                                               |
| `CREATE ...`                            | Makes a task with title, body, type, label `tasks.label`, blockers. Used by `/dev-factory:plan` and the improvement scan.                                                                                                                                                                                                                                                                                                                                                      |

Phase comments are the resume position: every phase exit of a run is a STATUS, whose comment ends with the marker `[dev-factory] phase: <name> <state> run=<run-id> head=<sha>`; comments that must notify a person (blocks, decisions, the run record, and what the scheduler writes after a run) stay standalone COMMENTs, some of them phase comments too. Read phases only through `node "${CLAUDE_PLUGIN_ROOT}/scripts/comment.mjs" phases --file <comments file>`, which lists each phase once, oldest first, from both kinds; its newest entry says where to continue; a comment starting with `tasks.fixComment` (default `dev-factory fix`, the slash is optional; the rest of the comment is the instruction) asks for a fix pass.

## Scripted sources (`local`, `github`, `notion`)

No MCP server is involved; `scripts/tasks.mjs` performs the operations and prints JSON:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" list --state ready            # LIST
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" list --state inProgress --stale-minutes 90
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" list --label factory-blocked --updated-within-minutes 360
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" list --state ready --not-label factory-question --not-state done   # exclude a label or a state
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" comments GH-12                # the comments, for `comment.mjs replies` (also jira, with its token)
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" people GH-12                  # the assignee and reporter a question asks
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" unblock GH-12                  # remove the blocked and question labels
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" get GH-12                      # GET
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" set-state GH-12 inProgress     # SET
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" comment GH-12 --file c.txt     # COMMENT
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" status GH-12 --run 1700000000 --phase "build done head=abc1234" [--summary-file F] [--coverage-file F] [--evidence-file F]   # STATUS, prints {action, id}
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" link GH-12 --branch feature/GH-12-x --pr https://github.com/o/r/pull/7 --qa-verdict pass --evidence a.png,b.png
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" block GH-12 --reason R --decision-file D.txt [--progress-file F]   # the decision, whole, from a file
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" create --title T --file body.md [--type story] [--blocked-by GH-3,GH-4] [--parent GH-1]
node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" init                           # labels or folder, once
```

Notion needs `NOTION_TOKEN` in `.env.local` and an integration with the capabilities `notion.md` names; `local` and `github` need no credential of their own.

## The MCP source (`jira`)

Reads for the scheduler's cheap preflight use an API token from `.env.local`; everything a pass writes goes through the tracker's MCP server (enable it with `node "${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs" enable atlassian`). See `jira.md`. `tasks.mjs list`, `comments` and `people` also work for it when the token is set.

## Rules that hold for every source

-   The builder, reviewer, debugger and researcher agents have no tracker access. Only the scheduler pass and the interactive commands touch the tracker.
-   Read state from the tracker and GitHub, never from an agent's narrative.
-   A situation you cannot resolve becomes `BLOCK`, not a question, in an unattended pass.
