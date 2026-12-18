# dev-factory reference: Tasks

Part of the [dev-factory reference](../reference.md).

## Where do tasks live?

`tasks.source` in the config chooses one. Every one maps onto the same five states (`ready`, `inProgress`, `inReview`, `reviewed`, `done`), so commands, agents and the scheduler behave the same.

A pass picks up only tasks that carry `tasks.label` (default `dev-factory`). `tasks.mjs create` applies it unless `--labels` replaces it. A ready task without it is never built, so `tasks.mjs list --unlabelled` lists this repository's ready tasks that lack it (in Notion, those of `sources.notion.project`), and `/dev-factory:status` names them on a line of their own: `Ready, not tagged (no pass picks these up): TASK-592, TASK-600`.

| Source   | You need                                       | MCP server  | Good for                                                              |
| -------- | ---------------------------------------------- | ----------- | --------------------------------------------------------------------- |
| `local`  | nothing                                        | none        | Solo work, trying the factory, a plan that lives in the repository    |
| `github` | `gh auth login`                                | none        | Teams on GitHub: issues, labels, PRs in one place (recommended there) |
| `notion` | a Notion integration token for unattended runs | `notion`    | Teams that plan in Notion                                             |
| `jira`   | a Jira API token for unattended runs           | `atlassian` | Teams on Jira workflows                                               |

Details, status mappings and the exact operations are in [`skills/task-source/`](../../skills/task-source/SKILL.md). No tracker at all? `/dev-factory:quick` needs none.

### Setting up each source

Save the snippet's values with `dev-factory settings set <key> <value> --project` (or let `/dev-factory:setup` do it), or put the snippet in `.devfactory/config.json` at the repository root, then run `dev-factory config validate`.

**`local`** (the default): nothing to configure. Tasks are markdown files under `.factory/tasks/` (`sources.local.dir`), named `<KEY>-<slug>.md`, with a small frontmatter block (`key`, `title`, `state`, `type`, `labels`, `blockedBy`, `updated`) and the description below it. Commit the folder to share a plan, or leave it out of git for a private queue. A person can edit a file freely between passes: `state: ready` queues it, adding `factory-blocked` to `labels` parks it.

**`github`**: no MCP server and no extra token, only `gh auth login`.

```json
{ "tasks": { "source": "github" }, "sources": { "github": { "repo": "owner/name", "assignee": "@me" } } }
```

Run `dev-factory tasks init` once to create the labels. An open issue with the `dev-factory` label is `ready`; progress is a label (`df:in-progress`, `df:in-review`, `df:reviewed`); a closed issue is `done`. `repo` defaults to the current repository and `assignee` is optional (leave it out and any labelled issue qualifies). Keys are `GH-<issue number>`.

**`notion`**: a database with a title (`Name`), a `Status` property (status or select) whose options include the five states, a `Tags` multi-select, an optional `Type` select, a unique-ID property so every page has a key like `TASK-12`, and optionally a `Blocked by` relation to the same database. To show the work on the task itself, add `Branch` and `Pull request` (URL), `QA verdict` (select: pass, fail, not applicable) and `Evidence` (files); the factory fills them in when it opens the PR, and a gallery view with `Evidence` as the cover shows the screenshots. An optional `Assignee` (person) names who a question asks first, with the page's creator. Property names are `sources.notion.properties`. Give the integration the read-comments capability: the preflight reads the comments of a task waiting on a question, so a reply wakes it.

```json
{
	"tasks": { "source": "notion" },
	"sources": {
		"notion": {
			"databaseId": "<database id>",
			"states": { "ready": ["Ready"], "inProgress": "In progress", "inReview": "In review", "reviewed": "Reviewed", "done": ["Done"] }
		}
	}
}
```

Share the database with an internal integration and put its secret in `~/.dev-factory/.env.local` as `NOTION_TOKEN`. That is all: every read and write goes over the Notion API from `scripts/sources/notion.mjs`, so no MCP server and no login are needed. The integration's capabilities are listed in [the Notion skill](../../skills/task-source/notion.md).

**`jira`**: set your site, cloud id, project keys and the status names of your workflow.

```json
{
	"tasks": { "source": "jira" },
	"sources": {
		"jira": {
			"site": "yourteam.atlassian.net",
			"cloudId": "<cloud id>",
			"projects": ["APP"],
			"requireSprint": true,
			"states": {
				"ready": ["Ready for Dev", "To Do"],
				"inProgress": "In Progress",
				"inReview": "Peer review",
				"reviewed": "Ready for QA",
				"done": ["UAT", "Done"]
			}
		}
	}
}
```

Put `JIRA_EMAIL` and `JIRA_API_TOKEN` in `~/.dev-factory/.env.local` for the preflight. For the writes, choose one Jira server: `dev-factory mcp enable jira` for this plugin's API-token server (it survives unattended passes; see [Jira over an API token](cloud.md#jira-over-an-api-token)), or `dev-factory mcp enable atlassian` and a one-time login with `/mcp` (that OAuth login does not survive unattended passes). Set the token once with `pbpaste | dev-factory settings set secret:JIRA_API_TOKEN` (see [Settings page](settings.md#settings-page)). Transitions are chosen by target status, never by name, because workflows differ per issue type. Ask a Jira admin to allow the labels the factory adds (`factory-blocked`, `factory-question`, `factory-validated`, `factory-regression`, `needs-research`).

Switching source later changes only `tasks.source`; existing tasks stay where they are.

Dependencies are a `Blocked by: KEY, KEY` line in the description in every source (Jira and Notion also read native links), so a plan keeps its order everywhere.

### Plans of any size

`/dev-factory:plan` sizes the work first and tells you which it chose:

| Size         | Shape                                    | Output                                      |
| ------------ | ---------------------------------------- | ------------------------------------------- |
| Quick change | one small edit                           | no task: use `/dev-factory:quick`           |
| Single task  | one demoable slice                       | one task                                    |
| Feature      | several slices that depend on each other | a tracking task plus ordered slices         |
| Initiative   | several features or phases               | phase tasks; only the first phase is sliced |

Each task carries Summary, Acceptance criteria, Out of scope, Testing decisions and `Blocked by:`, checked by `qa.mjs ticket lint` before anything is created. The tracking task for a feature never gets the factory label, so the factory builds the slices, not the whole.

### Device planning

`/dev-factory:plan --device "<idea>"` plans a device (firmware on one or more boards) in two stages, with a person's sign-off between them. First it writes the architecture into the repository, in `docs/device/` or the folder after `--dir`, from the template in `templates/device-plan/`:

| File                                 | What it holds                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `requirements.yaml`                  | id, text, source, priority (`must`, `should`, `could`, `wont`) and verification of each requirement                                   |
| `adr/NNNN-title.md`                  | One decision each, in MADR form (front matter with status and date; context, options, outcome)                                        |
| `architecture.md`                    | A Mermaid C4 container diagram; its container ids are the boards                                                                      |
| `power_budget.yaml`                  | Supply, rails and consumers with typical and peak mA, duty cycle, board and requirement                                               |
| `pinmux.yaml`, `pinmux.<board>.yaml` | One board each: chip, module, `psram`, `wifi` and `usb`, and its pins keyed by GPIO number (function, signal, direction, pull, notes) |
| `icd/<link>.md`                      | An interface control document: `Interface:` id, signals table, physical layer, framing, timing, errors                                |
| `threat-model.md`                    | A STRIDE table per asset and interface, with mitigation and residual risk                                                             |
| `README.md`                          | The index and the sign-off checklist                                                                                                  |

The verification of a requirement is how a run proves it: `host-test`, `qemu`, `wokwi`, `hil`, or `person` when only a person can. `scripts/device-plan.mjs check --dir <folder>` must pass before the PR opens. It checks the files against each other, never whether the design is right: the YAML parses (a subset: block mappings and lists, one-line values, `[a, b]` lists, comments), every ICD signal is a pin of that board's pinmux file with the same signal and direction, every consumer names a known rail, board and requirement, each rail carries its consumers' peaks (and those of the rails fed from it) within `max_ma` less `min_headroom_pct`, all the peaks fit the supply's `budget_ma` less the headroom, the battery less the headroom lasts `battery_hours_min` at the average draw, every ADR has the MADR sections, the diagram shows every board, the STRIDE table has every kind of threat and a row for every interface, and no `FILL-IN` is left. Each pinmux file is also linted against its chip's pin rules by `scripts/pin-lint.mjs` (see [the pin-map linter](qa.md#firmware-cases)), with the file's `psram`, `wifi` and `usb` keys: a High finding (a strapping pin driven or pulled with no note on its level at reset, a flash or PSRAM pin, a USB pin while the USB console is on, a GPIO the chip does not have) is a problem, and a Medium or Low one is listed in `summary.pinNotes` for the person signing off. The firmware review step runs the same linter on the pinmux files, the PlatformIO pin flags and the pin headers of every later change. `examples/firmware/docs/device/` is a filled example: two boards (an ESP32-S3 and an ESP32) joined by a UART screen link.

The plan opens as a draft PR carrying `plan.signOffLabel` (default `needs-signoff`); auto-merge refuses that label on the PR or the task, whatever the size (see [Auto-merge](stacking.md#auto-merge)). The tasks come in the same session: a sign-off task created with the sign-off label instead of `tasks.label`, so no pass builds it, and every slice created blocked by it. No slice is ready until a person reviews the plan, ticks the checklist, merges the PR and marks the sign-off task done. The PR never names the sign-off key in its title or with a closing word, so `tasks.stackOnAnyPr` cannot build a slice on a plan nobody signed off.

### Writing a task the factory can build

The factory builds what the description says and nothing more, so the description is the contract. `/dev-factory:plan` writes it for you; if you write one by hand, use these sections:

```markdown
## Summary

Reports can be exported as CSV from the reports page.

## Acceptance criteria

-   A "Download CSV" button appears above the reports table.
-   The file has one row per visible report with the same columns, in the same order.
-   An empty table downloads a file containing only the header row.

## Out of scope

-   Excel or PDF export.

## Testing decisions

The seam is `buildCsv(rows)` in `reports/export.ts`; the first red test asserts the header row for an empty list. Tests: `npm test`.

Blocked by: TASK-2
Areas: reports/, docs/agents/reports.md
Base branch: feature/reports-v2
```

| Part                            | Required                               | What it does                                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acceptance criteria             | always                                 | Concrete, checkable bullets. Checked at claim: a task without them is blocked with `needs acceptance criteria` rather than built on guesses.                                                                                                                   |
| Out of scope, Testing decisions | when planned with `plan` (strict lint) | Keeps the change small and names the first failing test.                                                                                                                                                                                                       |
| `Blocked by:`                   | optional                               | Task keys (`TASK-2`, `GH-12`, `#12`). The task waits until every one is `done`. A `Blocked by` heading with a list works too.                                                                                                                                  |
| `Areas:`                        | optional (`plan` writes it)            | Component folders (ending in `/`), `docs/agents/<area>.md` feature docs and `new:<area>`, never files. The builder reads each folder's `AGENTS.md` and each feature doc first, and the learnings preload matches on them. `qa.mjs ticket lint` refuses a file. |
| `Base branch:`                  | optional                               | Build on a pushed branch instead of the default; the PR targets it.                                                                                                                                                                                            |
| `Remote-QA:`                    | optional                               | `staging` or `staging (account: reviewer)`: walk the ticket against that deployed environment instead of a stack started here (see [Remote QA](environments.md#remote-qa)).                                                                                    |
| `Research:`                     | optional                               | Questions for the researcher agent (also label the task `needs-research`).                                                                                                                                                                                     |
| `Telemetry:`                    | optional                               | Sentry issue ids or log queries, plus `env:<name>`, for bug triage.                                                                                                                                                                                            |

Check a draft yourself with `dev-factory qa ticket lint --file draft.md` (add `--strict true` for the planning standard).

### Missing acceptance criteria

By default (`tasks.missingCriteria` `block`) a task with no acceptance criteria is blocked as a question for a person. With `propose` or `assume`, criteria drafted for the task in `docs/plans/<KEY>/criteria.md` can stand in for the description's: an `ASSUMED:` heading with at least one list item, then a `QUESTIONS:` heading with list items (`- none` when there is nothing to ask). `qa.mjs ticket lint --file F --criteria-file C` then passes and prints `{"ok": true, "criteriaFrom": "file"}`, or `"description"` when the description has its own criteria (the file is then not read for them). The strict checks still read the description. With `block`, or settings that cannot be read, `--criteria-file` is refused, and without it the lint is exactly what it was.

What the pass does with the settings on (`commands/tick.md` section 3): `tasks.mjs assumed --except <KEY> --pass <n>` counts the tasks carrying `tasks.confirmLabel` that are not done, leaving out the task being claimed (a task claimed again does not count against itself), plus the `<n>` tasks this pass already sent to a criteria researcher, and prints `{count, keys, pass, cap, atCap}`; at `caps.maxAssumed` it blocks as before. So the cap bounds the criteria researchers of one pass in `propose` mode too. Otherwise it claims the task, writes run.json with `role` `researcher` and `purpose` `criteria`, and dispatches the researcher whatever the task's labels. A `criteria.md` already in the worktree is deleted first, so a stale draft cannot end the wait at once, unless the task carries `tasks.confirmLabel` (built on assumed criteria and claimed again): then the file is reused and no researcher runs. That researcher may write only `docs/plans/<KEY>/criteria.md` (the guard refuses `research.md` and everything else, and refuses `criteria.md` to every other role, the builder included), and the stop gate lets it stop only on that file or `blocked.json`; `handoff.mjs` waits on it as `criteria:<KEY>`. `run-context.mjs write` accepts `purpose` only as `criteria` on a researcher run (or `null` to remove it). The lint then runs with `--criteria-file`; a failed lint or a researcher block is blocked as before, with the reason. `qa.mjs ticket criteria --file C [--confirm-label L]` prints the file parsed (`assumed`, `questions`) and the run.json `decisions` for it; at most 20 assumed items are kept, each cut to 480 characters, so a decision never passes run.json's 500-character limit.

-   `propose`: the drafted criteria and questions are posted as a question block (`--kind question`) asking the person to edit the description with these or their own criteria and reply. Nothing is built; the worktree is removed.
-   `assume`: `criteria.md` is committed (`Add assumed criteria [<KEY>]`), the criteria and questions are posted as a question comment without a label or a move, and the task gets `tasks.confirmLabel`. Each assumed item is recorded in run.json `decisions` (`Assumed criterion: <item>`; `run-context.mjs write` keeps each decision once, so a task claimed again does not list them twice), the builder gets them as a fenced data block, not as words in its prompt, so the spec reviewer checks the change against it, the fix rounds carry it and the PR body lists it under "Decisions made without a person". The PR stays a draft. Only a person removes the confirm label (`tasks.mjs unblock` leaves it); a reply on the task is read as for a question and becomes a fix pass with the reply verbatim.
