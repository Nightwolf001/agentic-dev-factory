# dev-factory reference

The full reference. For install and first use, read the [README](../README.md) first.

A Claude Code plugin that plans, builds, verifies and ships work: it takes a task, builds it in an isolated git worktree, records QA evidence, has it reviewed in two steps by fresh-context agents, and opens a **draft pull request** for a person to review. Then it takes the next one.

The loop is the same whatever the size of the work, and whatever you track it in:

**plan → implement → evidence → review → ship → repeat**

It is kept in your repository. There is no database and no service: the task source holds task state, GitHub holds pull requests, git holds the code, and `.dev-factory/` inside each worktree holds run state. A person approves and merges every PR, unless you turn on [Auto-merge](#auto-merge), which lets the scheduler merge the small ones; a builder never merges.

## Contents

[At a glance](#at-a-glance) · [Concepts](#concepts) · [Requirements](#requirements) · [Quick start](#quick-start) · [Where do tasks live?](#where-do-tasks-live) · [Writing a task](#writing-a-task-the-factory-can-build) · [Everything is optional](#everything-is-optional) · [How a task flows](#how-a-task-flows) · [Configuration](#configuration) · [Starting a session](#starting-a-session) · [Settings page](#settings-page) · [Moving to .devfactory](#moving-to-devfactory) · [Unattended passes](#set-up-for-unattended-passes) · [Using the factory](#using-the-factory) · [Environments](#environments) · [QA evidence](#qa-evidence) · [Rules](#rules-and-their-reasons) · [Layout](#layout) · [Troubleshooting](#troubleshooting) · [Known limits](#known-limits)

The flow at a glance: [docs/dev-factory-flow.svg](dev-factory-flow.svg).

## At a glance

|           |                                                                                                                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In**    | A task: an idea typed to `/dev-factory:quick`, a markdown file, a GitHub issue, a Notion page or a Jira issue, with acceptance criteria.                                                                                               |
| **Out**   | A draft pull request on its own branch, with the tests that drove it, QA screenshots tied to the exact commit, two independent reviews, and a root-cause note for bugs.                                                                |
| **Never** | From the builder: merges, approves, marks a PR ready, force-pushes, pushes any branch but the task's own, or writes to your task tracker. A person decides what merges, unless you turn on [Auto-merge](#auto-merge) (off by default). |
| **Needs** | Claude Code, git, the GitHub CLI and Node 20. A container engine (Docker Desktop or OrbStack) only if your tests need a container; a tracker and MCP servers only if you want them.                                                    |
| **Runs**  | In your own session (`/dev-factory:build`, `quick`, `plan`) or unattended on a schedule, every 5 minutes by default (`tick`), the same agents either way.                                                                              |

## Concepts

| Term                | Meaning                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Task**            | One demoable slice of work with acceptance criteria. Whatever your tracker calls it: a ticket, an issue, a page, a file. Its **key** looks like `TASK-3`, `GH-12` or `APP-123`.            |
| **Task source**     | Where tasks live: `local`, `github`, `notion` or `jira` (`tasks.source`). The factory speaks to all of them through the same operations: list, get, set state, comment, block, create.     |
| **State**           | Where a task is in the loop: `ready`, `inProgress`, `inReview`, `reviewed`, `done`. Each source maps these onto its own statuses or labels.                                                |
| **Factory label**   | `tasks.label` (default `dev-factory`). A task without it is invisible to the factory; adding it is how a person releases work.                                                             |
| **Blocked**         | The label `factory-blocked` on a task the factory gave up on, with a comment saying what decision it needs. A person answers and removes the label.                                        |
| **Worktree**        | A separate git checkout (`<worktrees>/<KEY>`) where one task is built, so your own checkout is never touched.                                                                              |
| **Environment**     | What the task is tested against: nothing special (`none`, tests run on the host) or an isolated docker compose project (`compose`).                                                        |
| **QA evidence**     | A recorded walk of each acceptance criterion (a screen, an API behaviour or a worker), with a screenshot taken at the exact commit being shipped. Only `qa.mjs` can mark a case as passed. |
| **Two reviews**     | A **spec** reviewer (does it do what the task asks, nothing more) and a **standards** reviewer (rules, safety, tests), each in a fresh read-only session.                                  |
| **Gate**            | A check that must pass before work moves on: the readiness lint at claim, the verify gate before a PR moves to review, the stop gate that stops an agent ending without its hand-off file. |
| **Tick**            | One unattended pass: a scheduler runs `scripts/tick.sh`, which runs `claude -p /dev-factory:tick`. A cheap preflight decides whether a paid session starts at all.                         |
| **Inline**          | You run a command yourself in an interactive Claude Code session. Same work, visible, using your own login and permissions.                                                                |
| **Placeholder key** | `tasks.placeholderKey` (default `TASK-000`): the key `/dev-factory:quick` puts in branch names and PR titles when there is no task.                                                        |

## Requirements

| Needed                                                         | Why                                                              | Check                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------- |
| Claude Code                                                    | runs the commands and agents                                     | `claude --version`           |
| git, and a GitHub remote                                       | worktrees, branches, PRs                                         | `git remote -v`              |
| GitHub CLI signed in                                           | opens PRs, reads reviews, and is the `github` task source        | `gh auth status`             |
| Node 20 or newer                                               | every script and the tests (`.nvmrc` is honoured when present)   | `node -v`                    |
| Docker or OrbStack (only for `environment.type: compose`)      | an isolated stack per task                                       | `docker info`                |
| Xcode simulator and Maestro (only when `mobile.appDir` is set) | the device lane                                                  | `xcrun simctl list runtimes` |
| macOS (only for the launchd scheduler)                         | `dev-factory install` renders launchd jobs; the cloud needs none | `uname`                      |

`dev-factory doctor` checks all of this against your actual config and prints the fix for each failure.

## Quick start

Everything below runs from the root of the repository you want the factory to work on. The plugin is installed once per machine, for every project, from its marketplace; nothing is copied into your repository, and what the factory keeps for a project lives in a git-ignored `.devfactory/` folder (see [Configuration](#configuration)).

**1. Install the plugin once.**

```bash
claude plugin marketplace add Nightwolf001/agentic-dev-factory
claude plugin install dev-factory@dev-factory --scope user
```

(Inside a session: `/plugin marketplace add Nightwolf001/agentic-dev-factory`, then `/plugin install dev-factory@dev-factory`. On Claude Code 2.1.292 or newer one command does both: `claude plugin install dev-factory --marketplace Nightwolf001/agentic-dev-factory --scope user`.) User scope makes the plugin available in every repository, so a second repository needs no install, only its own settings. The plugin declares `superpowers` as a dependency; if it is not installed, `dev-factory doctor` says so and gives the command (`claude plugin install superpowers@claude-plugins-official`). To try a clone without installing, start Claude with `claude --plugin-dir /path/to/agentic-dev-factory`.

Start `claude` in your repository. While the plugin is enabled, `dev-factory` is on the PATH of Claude's shell, and every `/dev-factory:` command is available.

**2. Set up once per repository.** `/dev-factory:setup` looks at the repository and walks you through the choices that matter for a first run: where tasks live, which MCP servers and companion plugins you want (each for all projects, this project, or off, with a recommendation), the secrets they read, and whether tests need a container. Every answer is saved through the [settings page](#settings-page), so you can see and change it later. Every question has a working answer that needs no account. Prefer to do it by hand? One command saves the task source for this project:

```bash
dev-factory settings set tasks.source github --project
```

**3. Plan some work.**

```text
/dev-factory:plan "add CSV export to the reports page"
```

Claude interviews you one question at a time, sizes the work, drafts each task with acceptance criteria, shows you every description, and creates nothing until you approve. For `local` that writes files such as `.factory/tasks/TASK-1-add-csv-export.md`; for `github` it opens issues labelled `dev-factory`.

**4. Watch it build one task.**

```text
/dev-factory:build TASK-1
```

You see the worktree and branch being created, the test written first, the QA walk, both reviews, and a draft PR at the end. The task moves `ready` → `inProgress` → `inReview` as it goes.

**5. Review the PR like any other.** Request changes and the next pass fixes them on the same branch; approve and merge when you are happy (or let the scheduler merge the small ones: [Auto-merge](#auto-merge)).

**6. When you trust it, let it run.** On a Mac, `dev-factory install --apply --load` schedules `tick` every `scheduler.intervalMinutes` (5 by default); in the cloud use GitHub Actions or a Claude Code routine (see [Unattended passes](#set-up-for-unattended-passes) and [Cloud and Claude environments](#cloud-and-claude-environments)).

No tracker at all and just a small change? Skip steps 3 and 4:

```text
/dev-factory:quick "make the arm banner text match the design"
```

`/dev-factory:status` is a safe first command at any point: it only reads.

## Where do tasks live?

`tasks.source` in the config chooses one. Every one maps onto the same five states (`ready`, `inProgress`, `inReview`, `reviewed`, `done`), so commands, agents and the scheduler behave the same.

| Source   | You need                                       | MCP server  | Good for                                                              |
| -------- | ---------------------------------------------- | ----------- | --------------------------------------------------------------------- |
| `local`  | nothing                                        | none        | Solo work, trying the factory, a plan that lives in the repository    |
| `github` | `gh auth login`                                | none        | Teams on GitHub: issues, labels, PRs in one place (recommended there) |
| `notion` | a Notion integration token for unattended runs | `notion`    | Teams that plan in Notion                                             |
| `jira`   | a Jira API token for unattended runs           | `atlassian` | Teams on Jira workflows                                               |

Details, status mappings and the exact operations are in [`skills/task-source/`](../skills/task-source/SKILL.md). No tracker at all? `/dev-factory:quick` needs none.

### Setting up each source

Save the snippet's values with `dev-factory settings set <key> <value> --project` (or let `/dev-factory:setup` do it), or put the snippet in `.devfactory/config.json` at the repository root, then run `dev-factory config validate`.

**`local`** (the default): nothing to configure. Tasks are markdown files under `.factory/tasks/` (`sources.local.dir`), named `<KEY>-<slug>.md`, with a small frontmatter block (`key`, `title`, `state`, `type`, `labels`, `blockedBy`, `updated`) and the description below it. Commit the folder to share a plan, or leave it out of git for a private queue. A person can edit a file freely between passes: `state: ready` queues it, adding `factory-blocked` to `labels` parks it.

**`github`**: no MCP server and no extra token, only `gh auth login`.

```json
{ "tasks": { "source": "github" }, "sources": { "github": { "repo": "owner/name", "assignee": "@me" } } }
```

Run `dev-factory tasks init` once to create the labels. An open issue with the `dev-factory` label is `ready`; progress is a label (`df:in-progress`, `df:in-review`, `df:reviewed`); a closed issue is `done`. `repo` defaults to the current repository and `assignee` is optional (leave it out and any labelled issue qualifies). Keys are `GH-<issue number>`.

**`notion`**: a database with a title (`Name`), a `Status` property (status or select) whose options include the five states, a `Tags` multi-select, an optional `Type` select, a unique-ID property so every page has a key like `TASK-12`, and optionally a `Blocked by` relation to the same database. To show the work on the task itself, add `Branch` and `Pull request` (URL), `QA verdict` (select: pass, fail, not applicable) and `Evidence` (files); the factory fills them in when it opens the PR, and a gallery view with `Evidence` as the cover shows the screenshots. Property names are `sources.notion.properties`.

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

Share the database with an internal integration and put its secret in `~/.dev-factory/.env.local` as `NOTION_TOKEN` (the scheduler's cheap preflight uses it), then `dev-factory mcp enable notion` and log in once with `/mcp` (the session's reads and writes use the Notion MCP server).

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

Put `JIRA_EMAIL` and `JIRA_API_TOKEN` in `~/.dev-factory/.env.local` for the preflight. For the writes, choose one Jira server: `dev-factory mcp enable jira` for this plugin's API-token server (it survives unattended passes; see [Jira over an API token](#jira-over-an-api-token)), or `dev-factory mcp enable atlassian` and a one-time login with `/mcp` (that OAuth login does not survive unattended passes). Set the token once with `pbpaste | dev-factory settings set secret:JIRA_API_TOKEN` (see [Settings page](#settings-page)). Transitions are chosen by target status, never by name, because workflows differ per issue type. Ask a Jira admin to allow the labels the factory adds (`factory-blocked`, `factory-question`, `factory-validated`, `factory-regression`, `needs-research`).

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
Base branch: feature/reports-v2
```

| Part                            | Required                               | What it does                                                                                                                                                 |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Acceptance criteria             | always                                 | Concrete, checkable bullets. Checked at claim: a task without them is blocked with `needs acceptance criteria` rather than built on guesses.                 |
| Out of scope, Testing decisions | when planned with `plan` (strict lint) | Keeps the change small and names the first failing test.                                                                                                     |
| `Blocked by:`                   | optional                               | Task keys (`TASK-2`, `GH-12`, `#12`). The task waits until every one is `done`. A `Blocked by` heading with a list works too.                                |
| `Base branch:`                  | optional                               | Build on a pushed branch instead of the default; the PR targets it.                                                                                          |
| `Remote-QA:`                    | optional                               | `staging` or `staging (account: reviewer)`: walk the ticket against that deployed environment instead of a stack started here (see [Remote QA](#remote-qa)). |
| `Research:`                     | optional                               | Questions for the researcher agent (also label the task `needs-research`).                                                                                   |
| `Telemetry:`                    | optional                               | Sentry issue ids or log queries, plus `env:<name>`, for bug triage.                                                                                          |

Check a draft yourself with `dev-factory qa ticket lint --file draft.md` (add `--strict true` for the planning standard).

## Everything is optional

The plugin registers **no MCP server**. `mcp/catalog.json` lists each one with what it is for and what you lose without it; you turn on the ones you want, for every project or for one. The commands below are the scriptable form of the servers group on the [settings page](#settings-page), which shows the same choices with their scopes.

```bash
dev-factory mcp list            # what exists and where it is on: user, proj, repo (legacy .mcp.json), ext (from elsewhere), off
dev-factory mcp recommend       # suggestions for your task source
dev-factory mcp enable playwright context7            # each at its defaultScope; one already on stays where it is
dev-factory mcp enable sentry --user                  # for every project
dev-factory mcp enable sentry --project               # for this project only
dev-factory mcp disable sentry                        # off in both layers (a required server cannot be turned off)
dev-factory mcp sync [--dry-run]                      # make Claude match the settings
dev-factory mcp connect         # enable the recommended set, then show what still needs a login
dev-factory mcp connect --all   # every server in the catalog
dev-factory mcp secrets         # the variables the servers read, set or empty (never a value)
dev-factory mcp migrate [--apply]  # move the factory's own entries out of a legacy .mcp.json
```

`enable` writes `mcp.servers.<id>: true` in your own settings file (all projects) or in the repository's `.devfactory/config.json` (this project), removes the key from the other layer, and runs `sync`. With no flag it behaves like `dev-factory settings set <id> on`: a server already on stays where it is (one on for all projects is never narrowed to this project), one on for all projects but off here loses the project's `false`, and one that is off goes on at its `defaultScope`. `sync` applies the settings with `claude mcp add-json -s user` (all projects) or `-s local` (this project, run from the repository) and records what it added in `~/.dev-factory/managed.json`; it removes only a server recorded there, so a server you added yourself is never touched, and it removes a user-scope server only when your own settings no longer turn it on, never because one project says `false`. The local scope is the main checkout's, also when you run the command from a linked worktree. An unreadable `managed.json` is kept as `managed.json.bad` with a warning. A project-layer `false` turns a server off for scheduled passes in that project; for your own sessions turn it off in `/mcp`, because a user-scope server is there for every project. The scheduled pass does not use `.mcp.json` or `~/.claude.json` at all: `dev-factory mcp write-config` writes `.devfactory/mcp.json` from the settings (the catalog configs with their variable references; nothing is copied from a legacy `.mcp.json`, since Claude loads that file's servers itself when the pass is not strict, and the output names them) and prints the arguments to start Claude with, one per line: `--strict-mcp-config`, `--mcp-config` and the file. `--strict-mcp-config` is left out when a legacy `.mcp.json` still holds servers (run `dev-factory mcp migrate`) or when a wanted server is available only from outside the file (a claude.ai connector or an entry you made at user scope), so the pass keeps it, and the reason is printed as a `note:`. The tracker server of `tasks.source` (`notion`, or `jira` or `atlassian` for Jira) counts as wanted whenever `claude mcp list` shows it, even when no settings layer names it, because the pass moves and comments tasks through it; `dev-factory doctor` warns when `tasks.source` is `notion` or `jira` and no such server is on or available. The scheduled pass builds its sandbox and permission settings from what is enabled, so a server that is off opens no network access. `tick.sh` and `improve.sh` use exactly the arguments `write-config` prints; if it fails they log why and carry on with the legacy `.mcp.json` when there is one. Every `mcp` command reads and writes the settings of the main checkout, also when run from a linked worktree. `dev-factory doctor` prints one line per variable the enabled servers read (`ok  JIRA_API_TOKEN set (jira)`, `warn  GITHUB_PERSONAL_ACCESS_TOKEN empty: needed by github`; a `FAIL` only when a required server's own secret is empty, never a value), and warns when a token that Claude itself expands (the GitHub header, the Context7 key) is kept only in `.env.local`, because it has to be exported in the shell that starts `claude`.

Each catalog entry also names a `defaultScope`: `user` for a server that is the same on every repository (playwright, maestro, jira, atlassian, notion, context7, github, sequential-thinking), `project` for one that belongs to a single repository's stack (21st, sentry, axiom). A server that only this repository's settings make required (`maestro` once `mobile.appDir` is set) and that no layer names is placed for this project, so a sync in another repository neither adds nor removes it for all projects. Two entries need a word. `jira` is the API-token server of this plugin (`dev-factory jira-mcp`, see [Jira over an API token](#jira-over-an-api-token)): it holds `${JIRA_EMAIL:-}` and `${JIRA_API_TOKEN:-}` references and never a value, and it needs the launcher that `dev-factory install --apply` writes. `github` is GitHub's own server; it reads with `GITHUB_PERSONAL_ACCESS_TOKEN` from the shell that starts `claude`, and inside a factory run its tools are read-only (`get_*`, `list_*`, `search_*`, `*_read`, and only when the name holds no write verb, so `get_or_create_x` is refused): a run changes GitHub through the guarded `gh` CLI, so a merge, a push or a comment through the MCP server is refused by the same hook that keeps Sentry and Axiom read-only. Outside a run the server is yours. For `tasks.source = jira`, `dev-factory mcp recommend` names one Jira server, since `jira` and `atlassian` offer the same tools: the one already in use (turned on in the settings, found in `.mcp.json` or in `claude mcp list`, a claude.ai connector included), else `jira` when `JIRA_EMAIL` and `JIRA_API_TOKEN` are set (in the environment or in `~/.dev-factory/.env.local`), else `atlassian`.

The catalog flags `playwright` `"required": true`, because every change that touches web UI needs a browser walk; `maestro` is required only once `mobile.appDir` is set, which `requiredServers(config)` in `scripts/config.mjs` works out from the catalog's flags plus that rule. `dev-factory mcp connect` and setup always enable a required server, and `dev-factory doctor` (and `dev-factory mcp recommend`) use the same rule, so it fails while a required server, `maestro` with a mobile app included, is missing or not connected (a warning under `--lenient` or `--ci`, which a scheduled pass uses so an MCP outage does not stop the preflight). Under `--ci` a server the settings turn on that Claude does not list (an unattended Claude lists no claude.ai connectors) is reported as started by the pass from the generated `.devfactory/mcp.json`, not as a warning.

A server you already have, at user scope or as a claude.ai connector, is used as it is: `sync` skips it and says so rather than adding a second copy (Claude warns about duplicates and runs both), and never removes it. The scheduled pass is allowed to use those servers too. `dev-factory mcp doctor` (part of `dev-factory doctor`) reports each server in use and where it comes from, any that wait for your approval or a login, and a Playwright configured without `--isolated`, which makes QA walks share one browser profile; the fix is printed with it.

| Server                | What it adds                                  | Without it                                                           |
| --------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| `playwright`          | browser walks and screenshots for web QA      | a change that touches web UI is blocked for a person to check        |
| `maestro`             | mobile flows on a simulator                   | a change that touches the mobile app is blocked for a person         |
| `context7`            | current library docs                          | agents use the repository docs and `WebFetch`                        |
| `21st`                | UI component inspiration                      | UI work follows the repository's own components                      |
| `sequential-thinking` | structured reasoning                          | agents reason in their own context                                   |
| `notion`, `atlassian` | read and write Notion or Jira tasks           | choose another `tasks.source`                                        |
| `sentry`, `axiom`     | read-only telemetry for bug triage/validation | triage works from the task and a reproduction; validation is skipped |

OAuth servers need one login that no script can do for you: start `claude` and run `/mcp`. `connect` tells you which servers are waiting for it. `doctor.sh` reports which enabled servers are connected.

## How a task flows

1. A task is `ready`: labelled for the factory (`tasks.label`, default `dev-factory`), not parked with `factory-blocked`, and with every blocker `done` (or, with `tasks.unblockOnPr` on, every blocker `done` or in review with an open PR the task can [stack on](#stacked-prs)).
2. `/dev-factory:tick` checks the caps, then claims one by setting it `inProgress`. A source that refuses a stale change means two passes cannot claim the same task.
3. A worktree and branch (`<type>/<KEY>-<slug>`) are created, and `scripts/e2e-env.sh up` starts the environment, if the repository has one.
4. The `factory-builder` agent works test-first, then QA walks each case and records it with `bin/qa.mjs`.
5. Two fresh-context reviewers run in order: **spec** (does it do what the task asks, nothing more) and **standards** (does it follow the repository's rules and is it safe). Critical or High findings send the builder back; QA runs again and review restarts, at most `caps.maxFixRounds` times. Triggered `data`, `infra` and `security` steps follow.
6. The builder ships: pushes the branch, opens the draft PR with the evidence attached. The pass then records where the work is on the task (`LINK`): the branch and PR links, the QA verdict and the screenshots, as properties and files in Notion, remote links in Jira, a comment on a GitHub issue, or frontmatter and a copy of the images in the local task files. The pass re-verifies the QA manifest and both review records against the PR head, comments on the task, sets it `inReview`, and tears the environment down.
7. You review the PR. Two optional settings shape what comes next: `pr.reviewedOnMergeInto` / `pr.doneOnMergeInto` say which merge makes a task reviewed and which makes it done (for a develop-then-main flow, `"develop"` and `"main"`), and `review.bugbot` has Bugbot review each push and the factory fix what it finds. A comment starting `dev-factory fix` (no slash needed), followed by what to change, asks for a fix pass on any PR. A change request (not a plain comment) from someone other than the PR author sends the task back for a fix pass; an approval or merge sets it `reviewed`. With `pr.keepUpToDate` on (the default), a PR whose base moved under it until GitHub reports it as conflicting gets a fix pass too: the builder merges the base in (never a rebase, never a force push), settles only mechanical clashes (imports, lockfiles, adjacent edits), runs QA again and the PR is pushed as usual. A clash between two intents becomes a question on the task that names the files and what each side meant. With [Auto-merge](#auto-merge) on, the scheduler may merge a small or labelled PR itself once it passes every check. After that, QA, release and anything else belong to people.

When the factory cannot continue it labels the task `factory-blocked`, comments the reason and the decision it needs, and returns it to `ready` (the label keeps it out of the queue). Answer in a comment: the next pass sees a reply to a question and removes the labels itself, and for a block that is not a question you remove the label. If `caps.breakerThreshold` tasks were blocked within `caps.breakerWindowHours` the pass stops claiming until you look.

![The dev-factory flow: from task to merged PR, what the factory does and where people decide](dev-factory-flow.svg)

## Configuration

You change how the factory behaves with settings, not code. Every setting has a default that works with no file at all; you only write down what differs for your repository.

### How to change a setting

Settings are layered. Later layers win:

| Order | Layer                      | Where                                                                             | Use it for                                                                                     |
| ----- | -------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1     | **Plugin defaults**        | `config.json` inside the plugin                                                   | Nothing: don't edit it. An update replaces it.                                                 |
| 2     | **Your own file**          | `config.json` in `~/.dev-factory` (`DF_STATE_DIR`)                                | Your choices for every project: models, effort, which MCP servers and plugins are on.          |
| 3     | **Your repository's file** | `.devfactory/config.json` at the repository root                                  | Everything that is true for this project. The folder ignores itself; see the note below.       |
| 4     | **A different file**       | the path in `DF_CONFIG`                                                           | A per-machine file, or tests. Replaces layer 3.                                                |
| 5     | **Environment variable**   | the variables in the table below, in your shell or in `~/.dev-factory/.env.local` | A value that differs on one machine, such as a model, a budget or the tracker token's project. |

The old `dev-factory.config.json` at the repository root is still read when `.devfactory/config.json` is absent, and `dev-factory config validate` prints a `note:` that points to the migration. When both exist only the new file is used and the note says so. A checkout that has no `.devfactory/` (it is never committed) gets its files from the `DF_PROJECT_CONFIG` and `DF_PROJECT_QA` variables, raw or base64, through `dev-factory config write-from-env [--if-set] [--force]`.

**Merge rules for layers 2 and 3.** Objects merge key by key, so `{"git": {"baseBranch": "develop"}}` changes one value and keeps the rest of `git`. Arrays and plain values replace the default whole: `pr.areaLabels` or `environment.setup` in your file is the complete list. `null` is a real value (`git.baseBranch: null` means "the repository's default branch"). A settings file that is not a JSON object (`null`, a list, a bare value) is refused with its path named, so it cannot silently stand in for the defaults.

```bash
dev-factory config get debug                  # what is in effect now, defaults and your file merged
dev-factory config get source.states.inProgress   # `source.` reads from the active task source
dev-factory config validate                   # lists every problem; also part of `dev-factory doctor`
dev-factory config models                     # the model and effort of every operation, and where each comes from
```

`/dev-factory:setup` and [the settings page](#settings-page) write these files for you. Edits take effect on the next command or pass; a scheduled pass reads the files fresh each time, and a cloud run writes `.devfactory/` from its variables first (see [Cloud and Claude environments](#cloud-and-claude-environments)). A mistake is caught by `dev-factory config validate` before it can do harm (wrong source name, missing Jira site, a negative number, an invalid scrub pattern).

#### Three folders, three jobs

| Folder          | Holds                                                                                                                                                                                | In git?                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `.devfactory/`  | This project's settings (`config.json`), its QA profiles (`qa.yaml`), QA cases as scratch work (`qa/cases/<KEY>/`) and the MCP config a scheduled pass is started with (`mcp.json`). | No: it carries its own `.gitignore` |
| `.factory/`     | The `local` task source's markdown tasks (`.factory/tasks/`). Never moved.                                                                                                           | Yes: tasks are the project's work   |
| `.dev-factory/` | Run state of one worktree: the environment, hand-off files, evidence and the run record. Created by a run, ignored by `worktree.mjs`.                                                | No                                  |

`.devfactory/` is for the person (settings, scratch, generated config); `.dev-factory/` is for one run in one worktree. Because `.devfactory/` is never committed, a checkout that lacks it (a cloud session, a routine) gets its two files from `DF_PROJECT_CONFIG` and `DF_PROJECT_QA`.

#### Variables that override a setting

| Setting                     | Variable                        |
| --------------------------- | ------------------------------- |
| `caps.maxOpenPrs`           | `DF_MAX_OPEN_PRS`               |
| `caps.maxStackedPrs`        | `DF_MAX_STACKED_PRS`            |
| `caps.maxConcurrent`        | `DF_MAX_CONCURRENT`             |
| `caps.maxBudgetUsd`         | `DF_MAX_BUDGET_USD`             |
| `caps.maxResumes`           | `DF_MAX_RESUMES`                |
| `caps.frontierRepeatHours`  | `DF_FRONTIER_REPEAT_HOURS`      |
| `tasks.source`              | `DF_TASK_SOURCE`                |
| `tasks.label`               | `DF_TASK_LABEL`                 |
| `sources.github.repo`       | `DF_GITHUB_REPO`                |
| `sources.notion.databaseId` | `DF_NOTION_DATABASE_ID`         |
| `sources.notion.project`    | `DF_NOTION_PROJECT`             |
| `sources.jira.cloudId`      | `DF_JIRA_CLOUD_ID`              |
| `sources.jira.projects`     | `DF_JIRA_PROJECTS`              |
| `models.orchestrator`       | `DF_MODEL`                      |
| `models.builder`            | `DF_BUILDER_MODEL`              |
| `models.reviewer`           | `DF_REVIEWER_MODEL`             |
| `models.debugger`           | `DF_DEBUGGER_MODEL`             |
| `models.effort`             | `DF_EFFORT`                     |
| `mobile.metroPort`          | `DF_METRO_PORT`                 |
| `runtime.scheduler`         | `DF_SCHEDULER`                  |
| `improvement.factoryRepo`   | `DF_FACTORY_REPO`               |
| `blocked.agentDecides`      | `DF_AGENT_DECIDES`              |
| `scheduler.intervalMinutes` | `DF_SCHEDULER_INTERVAL_MINUTES` |
| `usage.enabled`             | `DF_USAGE_ENABLED`              |
| `usage.factoryShare`        | `DF_USAGE_SHARE`                |
| `usage.mode`                | `DF_USAGE_MODE`                 |

Secrets are read from `~/.dev-factory/.env.local` (the state folder) and from nowhere else. `dev-factory import-env` moves the values of an older setup into it: a dry run unless you pass `--apply`, it lists names and never prints a value, appends only names the state file does not have (mode 600), and never copies `DF_TAKEOVER`. A command you type by hand (`dev-factory tasks list`) fills only `JIRA_EMAIL`, `JIRA_API_TOKEN` and `NOTION_TOKEN` from that file, read as text and never executed. A `.env.local` inside the plugin's own directory is not read: a run working in a clone of the plugin can write one, and the scheduler would have loaded it. `dev-factory doctor` warns when it finds such a file; move its values to the state folder and delete it.

One-run switches that are not settings:

| Variable                      | Default  | What it does                                                                                                                                                                                          |
| ----------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DF_MAX_STACKS`               | see text | How many isolated environments `e2e-env.sh` keeps at once before refusing with exit 75. Unset, it is `caps.maxConcurrent`, never below 2 (so 2 at the default of one task); set, it is used as given. |
| `DF_PING_URL`                 | unset    | Overrides `environment.pingUrl` for one `verify`.                                                                                                                                                     |
| `DF_SWEEP_SPARE_MINUTES`      | `180`    | `sweep` leaves a `df-*` project alone whose worktree changed within this many minutes.                                                                                                                |
| `DF_EMULATOR_BOOT_TIMEOUT`    | `300`    | Seconds `mobile-env.sh` waits for an Android emulator to finish booting.                                                                                                                              |
| `DF_EMULATOR_GPU`             | `host`   | The `-gpu` mode of an Android emulator the device lane boots.                                                                                                                                         |
| `DF_FORCE_NATIVE_BUILD`       | `0`      | `1` rebuilds the native app even when its inputs have not changed.                                                                                                                                    |
| `DF_GH_RETRY_SECONDS`         | `2`      | Seconds `doctor` waits before it asks `gh auth status` a second time.                                                                                                                                 |
| `DF_APP_ID`, `DF_DEVICE_NAME` | unset    | The app id and device name for one run of the device lane (`mobile.appId`, `mobile.deviceName`).                                                                                                      |

A list setting such as `DF_JIRA_PROJECTS` takes a comma-separated value. Other variables are not settings but switches for one run: `DF_TAKEOVER` (the machine owner's, see [Clean-up after every run](#clean-up-after-every-run)), `DF_RUNTIME`, `DF_REPO`, `DF_STATE_DIR`, `DF_LOG`, `DF_CONFIG`, `DF_PREFLIGHT=off`, `DF_READY_TIMEOUT`, `DF_PLUGIN_DIR`, `DF_MCP_FILE`.

#### Common changes

```json
{
	"debug": { "maxDebugRounds": 3, "debugMinutes": 30 },
	"caps": { "maxFixRounds": 3, "maxBudgetUsd": 60, "maxOpenPrs": 5 },
	"models": { "builder": "opus", "reviewer": "sonnet", "effort": "high" },
	"git": { "baseBranch": "develop", "branchTypes": { "bug": "hotfix", "story": "feature" } },
	"tasks": { "label": "ai-ready", "blockedLabel": "ai-parked" },
	"pr": {
		"areaLabels": [
			{ "path": "services/api", "label": "api" },
			{ "path": "clients/", "label": "frontend" }
		]
	},
	"review": { "specialistAxes": { "data": ["**/migrations/**"], "security": ["**/auth/**"] } },
	"environment": { "readyTimeout": 1800, "preCommit": "npx lint-staged" }
}
```

| You want                                   | Change                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| A bigger debug or fix budget               | `debug.maxDebugRounds`, `debug.debugMinutes`, `caps.maxFixRounds`, `caps.maxQaFixAttempts`                 |
| A different spend or concurrency limit     | `caps.maxBudgetUsd` (per task a pass may run), `caps.maxOpenPrs`, `caps.maxConcurrent`                     |
| A different model for one role             | `models.<role>`; raise or lower thinking with `models.effort` and `models.efforts`                         |
| Another tracker, or other status names     | `tasks.source`, then `sources.<name>` (the `states` mapping carries your workflow)                         |
| A different release label or parking label | `tasks.label`, `tasks.blockedLabel`                                                                        |
| Build on another branch                    | `git.baseBranch`, or a `Base branch:` line in one task                                                     |
| Different branch prefixes or PR labels     | `git.branchTypes`, `pr.sizeLabels`, `pr.areaLabels`, `pr.categoryByBranchType`                             |
| Which paths need extra reviews             | `review.specialistAxes`                                                                                    |
| Which paths need a browser or device walk  | `.devfactory/qa.yaml` (same shape as `qa/profiles.yaml`)                                                   |
| A stack per task                           | `environment.*` (see [Environments](#environments))                                                        |
| Agents may stop whatever blocks a run      | `DF_TAKEOVER=1` in `~/.dev-factory/.env.local` (see [Clean-up after every run](#clean-up-after-every-run)) |
| Where and how it is scheduled              | `runtime.scheduler`; `dev-factory scheduler on` and `off`                                                  |

What config cannot change: the guards, the hooks, the stop gate, the base sandbox and permissions, and the rule that a factory agent never merges. Only the scheduler can, through `scripts/automerge.mjs`, and only when the owner turned `autoMerge.enabled` on in a settings file a ticket cannot edit. Those live in the plugin's code on purpose, so a repository's file cannot loosen them. To change one, change the plugin itself (see [Improving the factory itself](#improving-the-factory-itself)).

### Complete reference

Every setting, with its default. `see config.json` means the default is a longer list or map.

#### Tasks

| Key                          | Default              | What it does                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks.source`               | `"local"`            | Where tasks live: `local`, `github`, `notion` or `jira`.                                                                                                                                                                                                      |
| `tasks.label`                | `"dev-factory"`      | The label that marks a task as the factory's. A task without it is invisible to the factory.                                                                                                                                                                  |
| `tasks.blockedLabel`         | `"factory-blocked"`  | The label the factory adds to park a task it cannot continue; a person removes it.                                                                                                                                                                            |
| `tasks.questionLabel`        | `"factory-question"` | Added next to `tasks.blockedLabel` when the factory blocks a task to ask a person something. Such a block does not count toward the breaker, and a reply on the task (a comment with no marker line after the question) makes the next pass pick it up again. |
| `tasks.fixComment`           | `"dev-factory fix"`  | A comment on the PR or task starting with this text (a leading `/` is optional) asks for a fix pass; the rest is the instruction.                                                                                                                             |
| `tasks.ignoreCommentAuthors` | `[]`                 | Ids or names of accounts whose comments never count as a person's answer to a question (the factory's own account, automation). Compared without regard to case.                                                                                              |
| `tasks.placeholderKey`       | `"TASK-000"`         | The key `/dev-factory:quick` puts in branch names and PR titles when there is no task. Set it to one your CI accepts.                                                                                                                                         |
| `tasks.bugTypes`             | `["bug"]`            | Task types (case-insensitive) that count as bugs: triaged by the debugger first, and the stop gate wants a recorded root cause.                                                                                                                               |
| `tasks.unblockOnPr`          | `false`              | `true`: a task whose blockers are in review with an open PR is built on the blocker's branch ([Stacked PRs](#stacked-prs)).                                                                                                                                   |

#### Task sources

| Key                          | Default            | What it does                                                                                                                        |
| ---------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `sources.local.dir`          | `".factory/tasks"` | Folder of task files, relative to the repository.                                                                                   |
| `sources.local.keyPrefix`    | `"TASK"`           | Prefix of new local task keys (`TASK-3`).                                                                                           |
| `sources.local.states`       | `see config.json`  | Status words in the task files for each factory state.                                                                              |
| `sources.github.repo`        | `null`             | `owner/name` of the issues repository; `null` is the current repository.                                                            |
| `sources.github.assignee`    | `null`             | Only issues assigned to this user qualify (for example `@me`); `null` means any labelled issue.                                     |
| `sources.github.keyPrefix`   | `"GH"`             | Prefix of GitHub task keys (`GH-12`).                                                                                               |
| `sources.github.states`      | `see config.json`  | The labels that mean in progress, in review and reviewed; closed means done.                                                        |
| `sources.notion.databaseId`  | `null`             | The task database. Required for Notion.                                                                                             |
| `sources.notion.project`     | `null`             | `owner/name` of the repository. When set, only pages whose Project property is this are listed, and the factory writes it.          |
| `sources.notion.properties`  | `see config.json`  | The database's property names: title, status, labels, type, id, and the optional branch, pullRequest, evidence, qaVerdict, project. |
| `sources.notion.states`      | `see config.json`  | Status names for each factory state.                                                                                                |
| `sources.jira.site`          | `null`             | Your Jira host, for example `yourteam.atlassian.net`. Required for Jira.                                                            |
| `sources.jira.cloudId`       | `null`             | The Atlassian cloud id. Required for Jira.                                                                                          |
| `sources.jira.projects`      | `[]`               | Project keys to watch (upper case). Required for Jira.                                                                              |
| `sources.jira.requireSprint` | `false`            | `true` limits the queue to issues in an open sprint.                                                                                |
| `sources.jira.states`        | `see config.json`  | Your workflow's status names for each factory state; put every post-review status you want treated as finished in `done`.           |

#### Runtime

| Key                 | Default  | What it does                                                                          |
| ------------------- | -------- | ------------------------------------------------------------------------------------- |
| `runtime.mode`      | `"auto"` | `auto` detects local or cloud; `local` or `cloud` forces it.                          |
| `runtime.scheduler` | `"auto"` | What runs scheduled passes: `auto`, `launchd`, `github-actions`, `routine` or `none`. |

#### Scheduler

| Key                         | Default | What it does                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduler.intervalMinutes` | `5`     | Minutes between scheduled ticks, from 1 to 1440. It sets the launchd `StartInterval`, the GitHub Actions cron and the routine text. GitHub Actions runs a schedule at most every 5 minutes and a cron step must divide the hour (an interval in whole hours must divide the day), so `cloud init` rounds and says what it used. |
| `alerts.notify`             | `false` | `true` on a Mac: one notification per distinct reason when a scheduled pass cannot start (the doctor fails, the task source cannot be read). The last failure is also shown by `dev-factory doctor` and `dev-factory scheduler status`.                                                                                         |

#### Git

| Key                    | Default                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git.baseBranch`       | `null`                   | Branch a run builds on and PRs target. `null` is the repository's default branch.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `git.agentAttribution` | `false`                  | `false`: commits and PRs are always the person's own (no Co-Authored-By, no author override, no "generated with" text). `true` switches those checks off.                                                                                                                                                                                                                                                                                                                                                          |
| `git.branchTypes`      | `see config.json`        | Task type (lower case) to branch prefix. An unlisted type is `task`.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `git.skipCommitHooks`  | `false`                  | `true`: the builder commits with `-n` every time and ship pushes with `--no-verify`, for a repository whose hooks cannot run in a worktree (a hook that needs the main checkout, or tools only the container has). The narrower `environment.preCommit` runs a check in the container first.                                                                                                                                                                                                                       |
| `git.worktreeRoot`     | `"../.worktrees/{repo}"` | Folder worktrees are created in, relative to the main checkout; `{repo}` is its folder name, so repositories in the same parent folder never share worktrees. A task's worktree is `scripts/worktree.mjs path --key KEY`: `<folder>/<KEY>`, or one an older version made in the shared `../.worktrees/<KEY>` while git lists it as this repository's own. The pass's sandbox may write in this folder and in those older worktrees, never in the shared folder as a whole. Set it somewhere writable in the cloud. |

#### Pull requests

| Key                        | Default                                        | What it does                                                                                                                                                                                                                                                  |
| -------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pr.reviewedOnMergeInto`   | `null`                                         | `null`: a merged or approved PR makes the task reviewed. A branch (`"develop"`): only a merge into it does.                                                                                                                                                   |
| `pr.doneOnMergeInto`       | `null`                                         | A branch (`"main"`): the task is done once its PR, or a release carrying it, reached that branch. `null`: a person does it.                                                                                                                                   |
| `pr.keepUpToDate`          | `true`                                         | `true`: an open factory PR that GitHub reports as conflicting with its base gets a fix pass that merges the base in (never a rebase or a force push). A clash only a person can settle becomes a question on the task. `false`: a person keeps PRs mergeable. |
| `pr.sizeLabels`            | `{"small": 100, "medium": 500, "large": null}` | PR size label to its upper bound in changed lines (`null` is unbounded).                                                                                                                                                                                      |
| `pr.areaLabels`            | `[]`                                           | List of `{ "path": "services/api", "label": "api" }`: a PR touching the path gets the label. None by default.                                                                                                                                                 |
| `pr.categoryByBranchType`  | `see config.json`                              | Branch prefix to the category label on the PR.                                                                                                                                                                                                                |
| `autoMerge.enabled`        | `false`                                        | `false`: a person merges every PR. `true`: the scheduler merges a PR whose change is small, or whose task carries `autoMerge.label`, once the PR passes every check (the rule is described in the Auto-merge section).                                        |
| `autoMerge.label`          | `"auto-merge"`                                 | Task label that authorises the merge of a task bigger than small. Compared without regard to case. Must differ from `tasks.label`, `tasks.blockedLabel` and `tasks.questionLabel`.                                                                            |
| `autoMerge.maxSize`        | `"small"`                                      | The `pr.sizeLabels` bucket a PR must fit in to count as small. The bucket needs a line bound, so the unbounded one is refused.                                                                                                                                |
| `autoMerge.method`         | `"squash"`                                     | How the PR is merged: `squash`, `merge` or `rebase`.                                                                                                                                                                                                          |
| `autoMerge.allowDecisions` | `false`                                        | `false`: a PR that carries a decision an agent made without a person (a "Decisions made without a person" section, or a decision in the run's run.json) is refused and a person merges it. `true`: it may merge, and the merge comment says so.               |

#### Caps and budgets

| Key                        | Default | What it does                                                                                                                                                                                            |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `caps.maxOpenPrs`          | `3`     | Factory PRs open at once; a pass stops claiming at this number.                                                                                                                                         |
| `caps.maxConcurrent`       | `1`     | Tasks built at once in one pass, side by side (see [Run binding](#run-binding)). Above 1, check your plan's usage limits and the engine's direct ports (see [Environments](#environments)).             |
| `caps.breakerThreshold`    | `2`     | This many blocked tasks within the window stop new claims until a person looks.                                                                                                                         |
| `caps.breakerWindowHours`  | `6`     | The window for the breaker.                                                                                                                                                                             |
| `caps.stallMinutes`        | `90`    | An in-progress task quiet for this long with no driver is a stray and is resumed or blocked.                                                                                                            |
| `caps.maxFixRounds`        | `2`     | How many times Critical or High review findings go back to the builder.                                                                                                                                 |
| `caps.maxBugbotRounds`     | `3`     | How many fix rounds Bugbot findings get before the task is blocked for a person.                                                                                                                        |
| `caps.maxQaFixAttempts`    | `5`     | Failed-QA fix attempts per task and worktree; past it `qa.mjs start` refuses (raise it for more).                                                                                                       |
| `caps.maxBudgetUsd`        | `40`    | Spend cap per task: a tick session gets this times `caps.maxConcurrent`, the improvement scan this alone (see [Usage-aware scheduling](#usage-aware-scheduling)). A runaway guard.                      |
| `caps.maxResumes`          | `2`     | Resumes of an orphaned task before it is blocked.                                                                                                                                                       |
| `caps.maxDecisions`        | `1`     | Decisions an agent may make on one task (`blocked.agentDecides`) before it is blocked for a person.                                                                                                     |
| `caps.frontierRepeatHours` | `6`     | Hours before an unchanged queue is looked at again by a paid session.                                                                                                                                   |
| `caps.maxStackDepth`       | `3`     | PRs in one stack, the new one included; a task that would be deeper waits for a merge.                                                                                                                  |
| `caps.maxStackedPrs`       | `10`    | Stacked factory PRs open at once (PRs whose body carries the stack note and that still target that blocker's branch); they do not count toward `caps.maxOpenPrs`. A pass stops claiming at this number. |

#### Usage

| Key                         | Default      | What it does                                                                                                                                                                      |
| --------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage.enabled`             | `true`       | Schedule by the subscription's real limits (see [Usage-aware scheduling](#usage-aware-scheduling)). `false` keeps the old behaviour: the gate always allows `caps.maxConcurrent`. |
| `usage.factoryShare`        | `85`         | Percent of each limit (the 5-hour window and the week) the factory may use. The rest is yours. A number from 0 to 100.                                                            |
| `usage.mode`                | `"standard"` | `standard` spends the share as tasks come in; `even` spreads the weekly share across the week up to the reset.                                                                    |
| `usage.pollMinutes`         | `3`          | Fewest minutes between two reads of the usage on the whole machine. A snapshot older than three times this is stale.                                                              |
| `usage.taskEstimatePct`     | `8`          | Starting estimate of one task's use of the 5-hour window, in percent, until the ledger has learned better (at least 5 passes).                                                    |
| `usage.taskEstimateWeekPct` | `1.5`        | The same estimate for the weekly limit.                                                                                                                                           |

`DF_USAGE_ENABLED`, `DF_USAGE_SHARE` and `DF_USAGE_MODE` override the first three. These settings describe your account, so keep them in the user layer.

#### Blocked tasks

| Key                    | Default | What it does                                                                                                                                                                                                                                                                                              |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocked.agentDecides` | `false` | When a build stops on a question (a choice between options, an ambiguity in scope), a fresh-context agent settles it and the build continues, so one open question does not hold up every task that waits on it. Off, the task is labelled and waits for a person. See [Blocked tasks](#blocked-tasks-1). |

#### Models

| Key                   | Default           | What it does                                                                                                                   |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `models.orchestrator` | `"sonnet"`        | Model of the scheduled pass (the `claude -p` session of `tick.sh`).                                                            |
| `models.builder`      | `"sonnet"`        | Model of the builder agent, and of the researcher agent that settles a blocked task (`blocked.agentDecides`).                  |
| `models.reviewer`     | `"sonnet"`        | Model of the reviewers.                                                                                                        |
| `models.debugger`     | `"sonnet"`        | Model of the debugger.                                                                                                         |
| `models.researcher`   | `"haiku"`         | Model of the researcher.                                                                                                       |
| `models.improver`     | `"sonnet"`        | Model of the improver agent, and of the improvement scan session (`improve.sh`), which shares the improver's keys.             |
| `models.promoter`     | `"sonnet"`        | Model of the promoter. Required: it no longer falls back to the builder's model.                                               |
| `models.effort`       | `"high"`          | Effort of every operation without an entry in `models.efforts`, the scheduled pass included.                                   |
| `models.efforts`      | `see config.json` | Effort per role, overriding `models.effort`: `orchestrator` (the scheduled pass) and any of the six agent roles; no other key. |

What each key accepts depends on where its value goes, so `dev-factory config validate` checks it before any session is paid for:

-   Agent models: `sonnet` `opus` `haiku` `fable`. Every key but `models.orchestrator` is passed to the Agent tool, which takes only these four.
-   Session models: `sonnet` `opus` `haiku` `fable` `best` `opusplan` `sonnet[1m]` `opus[1m]` `fable[1m]`. Also any full model id that contains `claude` and only letters, digits and `. _ : / @ [ ] -`, so a provider's own form works: `claude-opus-5-5` (with or without `[1m]`), a Bedrock profile or ARN (`us.anthropic.claude-opus-4-5-20251101-v1:0`), a Vertex id (`claude-opus-4-1@20250805`) or a gateway name. Only `models.orchestrator` (`DF_MODEL`) takes these, since only `claude -p --model` accepts them.
-   Effort levels: `low` `medium` `high` `xhigh` `max`. They hold for `models.effort` and every `models.efforts` entry; `med` and `ultracode` are refused too, so one value is valid on both paths.

The check covers each layer's value, naming the layer (`models.builder is "fabel" (project): ...`), the `DF_*` variables that override a model or effort (`DF_EFFORT=ultra (models.effort): not an effort level ...`), an empty string or a number, and an unknown key under `models` or `models.efforts`. `dev-factory config agent <role>` checks the pair it prints and exits 1 naming the role, so an interactive `/build` or `/quick` stops before a dispatch; `tick.sh` (`agent orchestrator`) and `improve.sh` (`agent improve-scan`) refuse to start `claude` the same way, and a scheduled pass records the reason as its alert. The lists were read from Claude Code 2.1.334; a newer model id or provider form still passes on the session path, since only its shape is checked.

The shipped `models.efforts` entries for `debugger`, `researcher` and `improver` win over `models.effort` and `DF_EFFORT`, which reach only the roles without an entry (and the scheduled pass). To change those three, set their own entry. Claude Code lowers `xhigh` and `max` to `high`, without a message, on a model that does not support them: the doctor shows that as a warning, never a failure.

`dev-factory config models` prints one row per operation (scheduled pass, improve scan, builder, reviewer, debugger, researcher, blocked-task decision, improver, promoter) with its model, effort and where each comes from (`default`, `user`, `project`, `file` or the `DF_*` variable); `dev-factory doctor` prints the same rows. Interactive commands and Claude Code routines run on the person's or the routine's own session model, and their dispatched agents use these rows.

#### Environment

| Key                        | Default                              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment.type`         | `"none"`                             | `none` (tests run on the host) or `compose` (an isolated docker compose project per task).                                                                                                                                                                                                                                                                                                                                                          |
| `environment.composeFile`  | `".devcontainer/docker-compose.yml"` | The compose file, relative to the worktree (compose only).                                                                                                                                                                                                                                                                                                                                                                                          |
| `environment.service`      | `"app"`                              | The service the repository is mounted in; setup commands, checks and tests run here (compose only).                                                                                                                                                                                                                                                                                                                                                 |
| `environment.user`         | `null`                               | User to run commands as inside the service.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `environment.setup`        | `[]`                                 | Commands run inside the service after `up` (empty when the container already installs and starts the app). An entry is a string, which may span lines, or `{"run": "...", "user": "root"}` to run as another user. Every step runs, in order.                                                                                                                                                                                                       |
| `environment.processCheck` | `null`                               | A command inside the service that says whether the stack is healthy: exit 0 healthy, exit 100 it will never come up (the start stops at once), any other exit still starting (`up` runs it again every 5 seconds until `environment.readyTimeout`).                                                                                                                                                                                                 |
| `environment.checkTimeout` | `120`                                | Seconds one run of `environment.processCheck` may take (a positive integer). It is enforced only where a `timeout` command exists (macOS has none unless coreutils is installed).                                                                                                                                                                                                                                                                   |
| `environment.readyTimeout` | `900`                                | Seconds to wait for a fresh stack. The first start installs dependencies, so raise it.                                                                                                                                                                                                                                                                                                                                                              |
| `environment.pingUrl`      | `null`                               | A URL polled from inside the service until it answers.                                                                                                                                                                                                                                                                                                                                                                                              |
| `environment.webBaseUrl`   | `null`                               | The address a browser walk opens in canonical-ports mode, and the address whose host direct-ports mode replaces with `environment.directHost` (its scheme, port and path are kept).                                                                                                                                                                                                                                                                 |
| `environment.directHost`   | `"{service}.{project}.orb.local"`    | The host name a `--ports direct` stack is reached at from this machine. `{service}` is `environment.service`, `{project}` the compose project (`df-<key>`). Another engine names its containers differently.                                                                                                                                                                                                                                        |
| `environment.directEnv`    | `{}`                                 | Variables written into the compose override of `environment.service` on a `--ports direct` stack, for an app that must be told its own address: a map of variable names to text, in which `{host}` is the direct address's host name and `{origin}` its scheme, host and port. Never written for another mode or another service.                                                                                                                   |
| `environment.ports`        | `"auto"`                             | The ports a task's stack starts with (`scripts/ports-mode.mjs`, used by the pass, `/dev-factory:build` and `/dev-factory:quick`): `auto` is `direct` when `environment.webBaseUrl` is set and the engine names each container (OrbStack) or `caps.maxConcurrent` is above 1, else `canonical` (always for a device task) or, above 1 with no address, `none`. `canonical`, `direct` and `none` force one (`none` is `canonical` for a device task). |
| `environment.submodules`   | `[]`                                 | Submodule paths to populate in a fresh worktree from your main checkout.                                                                                                                                                                                                                                                                                                                                                                            |
| `environment.buildFiles`   | `[]`                                 | Globs (relative to the repository) of tracked files the environment step rewrites, such as a lockfile a setup command refreshes. They are sealed by content hash once the environment is up, so QA does not call the tree dirty for them; a ticket's own edit to one still does. `mobile.nativeInputs` files are sealed the same way.                                                                                                               |
| `environment.preCommit`    | `null`                               | A command run in the container before each commit, for repositories whose commit hook needs the container's tools; the builder then commits with `-n`.                                                                                                                                                                                                                                                                                              |

#### Clean-up and takeover

| Key             | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cleanup.ports` | `[]`    | Extra host ports a takeover frees before a run (the compose file's published ports, `mobile.metroPort` and the port of `environment.webBaseUrl` when that address is this machine are always included, except for a run recorded as `none` or `direct`, whose stack publishes no host port: it frees neither the compose file's ports nor the web address's port, as whatever holds them is not its own). |

Takeover itself is not a setting: a repository file is something a run can edit, so it cannot grant it. The machine's owner turns it on with `DF_TAKEOVER=1` in `~/.dev-factory/.env.local` (or in the shell that starts a run). A `cleanup.takeover` left in a `dev-factory.config.json` is reported by `dev-factory config validate`.

#### Mobile lane

| Key                          | Default                                            | What it does                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mobile.appDir`              | `null`                                             | The mobile app folder. Setting it enables the device lane.                                                                                                                                                                                                                                                             |
| `mobile.hints`               | `["mobile app", "iOS", "Android"]`                 | Words in a task that mark it as a mobile task.                                                                                                                                                                                                                                                                         |
| `mobile.metroPort`           | `8081`                                             | The first port of the app's dev server: each run of several at once takes the first free one from here up (8081, 8082, ...), and `DF_METRO_PORT` pins one.                                                                                                                                                             |
| `mobile.prepare`             | `null`                                             | Command run in the app folder before anything else.                                                                                                                                                                                                                                                                    |
| `mobile.install`             | `"yarn install --frozen-lockfile"`                 | Installs the app's dependencies when `node_modules` is missing.                                                                                                                                                                                                                                                        |
| `mobile.pods`                | `"yarn pods"`                                      | Installs native pods when `ios/Pods` is missing. Set it to `null` (`dev-factory settings set mobile.pods null`) for an app with no CocoaPods.                                                                                                                                                                          |
| `mobile.start`               | `"yarn start --port {port}"`                       | Starts the dev server; `{port}` and `{apiBaseUrl}` are filled in.                                                                                                                                                                                                                                                      |
| `mobile.build`               | `"yarn ios --udid {udid} --port {port}"`           | Builds and installs the app; `{port}`, `{udid}` and `{apiBaseUrl}` are filled in.                                                                                                                                                                                                                                      |
| `mobile.nativeInputs`        | `see config.json`                                  | Globs (relative to the app) whose change means a native rebuild.                                                                                                                                                                                                                                                       |
| `mobile.androidAvd`          | `null`                                             | The Android virtual device to boot headless (or `DF_DEVICE_NAME`); `null` uses the first of `emulator -list-avds`. A running emulator of that AVD is reused.                                                                                                                                                           |
| `mobile.androidBuild`        | `"yarn android --deviceId {serial} --port {port}"` | Builds and installs the Android app; `{serial}`, `{port}` and `{apiBaseUrl}` are filled in. No pods are installed on Android.                                                                                                                                                                                          |
| `mobile.androidNativeInputs` | `see config.json`                                  | Globs (relative to the app) whose change means an Android rebuild.                                                                                                                                                                                                                                                     |
| `mobile.androidReversePorts` | `[]`                                               | Ports besides Metro that the app calls on the emulator's `localhost` (the backend's). On a canonical stack each is reversed to the same port of this machine; on a direct stack each goes to a host port of its own run, a proxy to that port of the task's container, so several emulators each reach their own task. |
| `mobile.clientLogs`          | `true`                                             | Start Metro with `--client-logs` (behind `--` for an npm script, on the last command of an `&&` chain).                                                                                                                                                                                                                |
| `mobile.iosAutofillOff`      | `null`                                             | A command that turns password AutoFill off on a simulator (`{udid}` is filled in). It runs once per simulator on this machine, because the save-password dialog that follows a login covers the app and hides it from Maestro. Its failure is a warning.                                                               |
| `mobile.appId`               | `null`                                             | The app id: the one `qa-login.sh` hands to the login flow (or `DF_APP_ID`), and the one the lane looks for on the device to decide whether `mobile.deviceSetup` runs and whether a native build is missing.                                                                                                            |
| `mobile.androidAppId`        | `null`                                             | The Android app id when it differs from the iOS one (Expo Go is `host.exp.Exponent` on iOS and `host.exp.exponent` on Android); `null` uses `mobile.appId`.                                                                                                                                                            |
| `mobile.deviceSetup`         | `null`                                             | A command that sets an iOS device up for the app (`{udid}` filled in), such as installing a prebuilt client: `xcrun simctl install {udid} ~/.expo/ios-simulator-app-cache/Expo-Go-58.0.7.tar.app`. It runs while the app id is not on the device, or every start when no app id is set.                                |
| `mobile.androidDeviceSetup`  | `null`                                             | The same for Android (`{serial}` filled in): `adb -s {serial} install ~/.expo/android-apk-cache/Expo-Go-58.0.5.apk`.                                                                                                                                                                                                   |
| `mobile.open`                | `null`                                             | A command run on every iOS start, after the native build or its skip, that opens the app on this run's Metro: `xcrun simctl openurl {udid} exp://127.0.0.1:{port}` for Expo Go, whose build step is empty.                                                                                                             |
| `mobile.androidOpen`         | `null`                                             | The same for Android: `adb -s {serial} shell am start -a android.intent.action.VIEW -d exp://127.0.0.1:{port}`.                                                                                                                                                                                                        |
| `mobile.login.userField`     | `"qa-login-username"`                              | Element id of the user field in the shipped `qa/maestro/login.yaml`. A generic placeholder: set your app's.                                                                                                                                                                                                            |
| `mobile.login.passwordField` | `"qa-login-password"`                              | Element id of the password field.                                                                                                                                                                                                                                                                                      |
| `mobile.login.submit`        | `"qa-login-submit"`                                | Element id of the sign-in button.                                                                                                                                                                                                                                                                                      |
| `mobile.login.success`       | `"qa-login-success"`                               | Element id that is visible once signed in.                                                                                                                                                                                                                                                                             |

The platform is **not** a default setting (a default would always win, and the ticket would never be read): `mobile.platform` (`ios` or `android`), `DF_MOBILE_PLATFORM` for one run, or a `platform` in a worktree's `run.json` pick it explicitly, in that order of strength (the variable first); without one, a ticket is Android only when its text names Android and no iOS term, and iOS otherwise. The device lane works for iOS and Android. On **iOS** it boots the simulator named by `DF_DEVICE_NAME` or the profile (a simulator that was already open is left open), installs pods, builds with `mobile.build` and records `device.udid`. On **Android** it reuses a running emulator of the AVD or boots one headless (`-no-window -no-audio -no-boot-anim`), runs `adb reverse` for Metro and `mobile.androidReversePorts`, builds with `mobile.androidBuild` and records `device.serial`, `device.avd` and `bootedByFactory`; `cleanup.mjs` kills an emulator the run booted and leaves one that was already running. The native build is skipped while its inputs are unchanged; on iOS the Xcode version is part of that hash, so a newer Xcode does not leave a binary the newer simulator runtime refuses. The device lane also runs against a deployed environment (`e2e-env.sh up --remote ENV --device`). Several device tasks run at once, each with its own device and Metro: a run claims a simulator or emulator no other live run holds (booted ones first; when every one is held, a new simulator of the same kind named `<name> df<n>`, kept and reused later, or a further read-only instance of the AVD), takes the first free Metro port from `mobile.metroPort` up, and records both under `device` with the device's own `name` for the evidence. An Android emulator is reversed to its run's Metro port (and `mobile.metroPort` to it as well, for a dev build that looks there) and, on a direct stack, each `mobile.androidReversePorts` port to a proxy of its own task's container (`scripts/port-proxy.mjs`, recorded as `device.reversePorts`). Claims live in the machine folder and hold while the run's Metro runs or for 20 minutes after they were made (`DF_CLAIM_GRACE_SECONDS`); `mobile-env.sh down` gives them back and stops the proxies. The native build stamp is per device, so a new simulator gets the app built and installed.

Every mobile command also gets `{environment}`: the name of the deployed environment a remote run walks against (`up --remote ENV --device`), else `local`. An Android emulator the lane boots runs with `-gpu host` (this Mac's GPU; the software renderer it can pick headless is slow enough to time Maestro out); `DF_EMULATOR_GPU` names another mode (`auto`, `auto-no-window`, `swiftshader_indirect`), and is checked only when an emulator starts. A native build that fails exits 78, which `e2e-env.sh up` passes on: the machine's toolchain or the build settings are at fault, not the ticket, so the pass blocks the task at once as a factory problem instead of retrying it. `mobile-env.sh down` stops Metro with everything it started (a package manager's script runs the server as a grandchild, which kept the port when only the parent was stopped), then stops a process still listening on the recorded Metro port only when its working folder is inside the worktree; a listener working elsewhere is left alone and named. It believes `metro.pid` only for a process working inside the worktree that is not its own caller or an ancestor of it; otherwise it removes the stale file and stops nothing. The port it sweeps is the one `env.json` recorded, else this worktree's Metro port claim (a failed start keeps it), else `mobile.metroPort`. A start of `e2e-env.sh up --device` that fails after the lane started runs the same teardown before the stack goes down, and records the lane's last `mobile-env:` line as the reason; a lane refused with 75 (its Metro port held by something it did not start) is not taken down, since the sweep could stop that Metro.

`qa/maestro/login.yaml` and `qa/maestro/dismiss-system-dialogs.yaml` are generic Maestro flows (the dialog texts are the usual English ones). `scripts/qa-login.sh` signs the QA account in without the password reaching an agent's transcript: it reads the **names** of the account's variables from `.dev-factory/env.json`, hands the values to Maestro only through its environment (`MAESTRO_QA_USER`, `MAESTRO_QA_PASSWORD`; never an argument, where `ps` would show them), and filters everything Maestro prints so the values show as `***`.

#### Telemetry environments

| Key            | Default           | What it does                                                                                                                                                                                                                                          |
| -------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environments` | `see config.json` | Per environment (`dev`, `staging`...): `sentry` (`org`, `environment`, `projects`) and `axiomDatasets` the debugger may read, and `remote` (`url`, `accounts`, `defaultAccount`) for QA against a deployed environment (see [Remote QA](#remote-qa)). |

#### Evidence

| Key                        | Default | What it does                                                                                                                                   |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `evidence.maxAttachmentMb` | `9`     | The largest evidence file attached to a task by `scripts/evidence.mjs` (Jira takes 10 MB). A larger file is left out and named in the summary. |

#### Coverage

| Key                        | Default                | What it does                                                                                                                                       |
| -------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coverage.command`         | `null`                 | The command that writes the lcov file, run where the tests run (in the container when there is one). `null`: the builder reports test counts only. |
| `coverage.lcovPath`        | `"coverage/lcov.info"` | Where `scripts/coverage.mjs report` reads the lcov data, relative to the worktree.                                                                 |
| `coverage.unitGlobs`       | `see config.json`      | Changed files that count as unit tests in the report.                                                                                              |
| `coverage.functionalGlobs` | `see config.json`      | Changed files that count as functional tests (checked first).                                                                                      |

`dev-factory`'s coverage report is about the change, not the repository: `node "$(dev-factory path)/scripts/coverage.mjs" record-tests --kind unit|functional --tests N` keeps the counts the builder reports (shown as reported), and `report` takes the lines the change added from `git diff -U0` and says how many of the executable ones a test run reached and which it did not. When no changed file is in the lcov data it says so plainly instead of a number. The PR body carries it under `## Tests`.

#### Telemetry limits

| Key                       | Default | What it does                                                                                                                                                     |
| ------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `telemetry.maxRows`       | `200`   | Largest result a telemetry query may ask for.                                                                                                                    |
| `telemetry.maxWindowDays` | `14`    | Longest time window a telemetry query may span.                                                                                                                  |
| `telemetry.allowedRoles`  | `[]`    | Roles that may read telemetry inside a run (`builder`, `reviewer`, `debugger`, `researcher`, `improver`, `promoter`). Empty: every role the agent's tools allow. |
| `telemetry.scrubPatterns` | `[]`    | Extra regular expressions the scrub check refuses in comments and PR bodies.                                                                                     |

#### Debug budget

| Key                    | Default | What it does                                                          |
| ---------------------- | ------- | --------------------------------------------------------------------- |
| `debug.maxDebugRounds` | `2`     | Debugger rounds per task; a third is refused and the task is blocked. |
| `debug.debugMinutes`   | `20`    | Minutes one debug command may run.                                    |

#### Validation

| Key                             | Default | What it does                                     |
| ------------------------------- | ------- | ------------------------------------------------ |
| `validation.minHoursAfterMerge` | `24`    | Wait after a merge before post-merge validation. |

#### Self-improvement

| Key                                | Default                     | What it does                                                                                        |
| ---------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------- |
| `improvement.project`              | `null`                      | Project key or database for improvement tasks, when the task source needs one.                      |
| `improvement.factoryRepo`          | `null`                      | A local checkout of the plugin repository, so `/dev-factory:improve` can change the factory itself. |
| `improvement.label`                | `"dev-factory-improvement"` | Label of improvement tasks (never the factory label).                                               |
| `improvement.maxTicketsPerScan`    | `5`                         | New improvement tasks per scan.                                                                     |
| `improvement.maxPrsPerScan`        | `2`                         | Improvement PRs per scan.                                                                           |
| `improvement.minEvidence`          | `2`                         | Occurrences across different tasks before a finding counts.                                         |
| `improvement.maxPromotionsPerScan` | `3`                         | Learnings promoted into `AGENTS.md` per scan.                                                       |
| `improvement.agentsRuleCap`        | `15`                        | Learned rules allowed per `AGENTS.md` section.                                                      |

#### Repository skills

| Key          | Default           | What it does                                                                                                                                                                                                                                                                                                                  |
| ------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repoSkills` | `see config.json` | Per phase (`implement`, `qa`, `review`, `ship`, `diagnose`), a list of skills (names such as `repo-rules` or `plugin:skill`) the builder invokes at the start of that phase, the reviewers at the start of each review, the debugger at the start of diagnosis. Each skill adds to the phase's steps and never replaces them. |

#### Review

| Key                     | Default           | What it does                                                                                                                                                                                                     |
| ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review.readFirst`      | `[]`              | Files (paths inside the repository) every reviewer reads before the diff: a conventions file, an architecture note. A read-only role may run `config.mjs get` for this one setting, and for `repoSkills.review`. |
| `review.specialistAxes` | `see config.json` | Globs that trigger the extra `data`, `infra` and `security` review steps.                                                                                                                                        |
| `review.bugbot`         | `false`           | `true`: after every push the factory comments `review.bugbotComment`, watches Bugbot's review, fixes its findings and resolves the threads it answered.                                                          |
| `review.bugbotComment`  | `"bugbot run"`    | The comment that starts a Bugbot review.                                                                                                                                                                         |
| `review.bugbotAuthor`   | `"cursor[bot]"`   | The login Bugbot's review comments come from.                                                                                                                                                                    |

#### Guard

| Key                  | Default | What it does                                                                                                                                                                                                                       |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guard.trackerHosts` | `[]`    | Host names of the task tracker beyond the built-in ones and `sources.jira.site`, such as a self-hosted Jira. A command inside a run that names one is refused, whatever program it runs; the scheduler alone talks to the tracker. |

#### MCP servers and plugins

| Key               | Default | What it does                                                                                                                                                                                                                        |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp.servers`     | `{}`    | Which servers of the catalog are on: `{ "sentry": true }`. In your own file it means every project, in the repository's file this project. `playwright` (and `maestro` once `mobile.appDir` is set) cannot be `false` in any layer. |
| `plugins.enabled` | `{}`    | The same for the companion plugins of `plugins.json`, by id: `{ "frontend-design@claude-plugins-official": true }`. The required plugin cannot be `false`. See [Companion plugins](#companion-plugins).                             |

#### Companion plugins

`plugins.json` lists the plugins the factory relies on, each with a `defaultScope` (`user` for all of them). The required one (`superpowers`) is always installed at user scope, whatever a layer says, and `sync` never uninstalls or disables it; an optional one is installed at its default scope unless a layer says otherwise or `DF_INSTALL_OPTIONAL=0` is set. `plugins.enabled.<id>: true` in your own settings means every project (`claude plugin install <id> --scope user`); in a repository's `.devfactory/config.json` it means that project (`--scope local`, run in the main checkout, also from a linked worktree). A project-layer `false` on a plugin that is on for every project leaves it installed and runs `claude plugin disable <id> --scope local` there; `sync` records that in `managed.json` per repository and, once the `false` is gone, runs `claude plugin enable <id> --scope local` for the plugins it disabled (and only those). A plugin that `claude plugin list --json` already shows disabled here (for all projects or for this one) is left alone and not recorded, so a plugin you turned off yourself is never turned back on by the factory; a plugin synced from claude.ai (`<name>@synced`) is never installed over, disabled, enabled or uninstalled. When `sync` installs a plugin at user scope that an older install left at local scope for this repository, it says the local copy is left as it is. `dev-factory plugins sync [--dry-run]` makes Claude match and `dev-factory plugins list` shows where each plugin is on. What `sync` installs is recorded in `~/.dev-factory/managed.json`, next to the MCP record, and only a plugin recorded there is ever uninstalled: one you installed yourself is used as it is, and a user-scope plugin is removed only when your own settings turn it off, never because one project says `false`. When `claude plugin list --json` cannot be read, `sync` changes nothing and exits 1 (a dry run only warns). `dev-factory install` and `dev-factory update` run it for you.

#### Sandbox

| Key                    | Default | What it does                                                                                |
| ---------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `sandbox.enabled`      | `null`  | `true` or `false` overrides the base sandbox switch of the scheduled pass; `null` keeps it. |
| `sandbox.extraDomains` | `[]`    | Extra hosts the scheduled pass may reach.                                                   |

QA surface rules (which paths need a browser or device walk) are in `qa/profiles.yaml`; a repository replaces them with its own `.devfactory/qa.yaml` of the same shape (the old `dev-factory.qa.yaml` at the root is still read when that file is absent).

### Usage-aware scheduling

The factory runs on your Claude subscription, whose real limits are the 5-hour window and the weekly limit, shared by every repository on the machine and by your own Claude Code. `usage.factoryShare` (85 by default) is the most of each limit the factory may reach; the rest is yours.

**How a pass decides.** The scheduled pass sizes its work by what is left of the subscription, not by a fixed count:

1. The preflight finds work (a ready task, a task to resume, a PR to advance).
2. The scheduler refreshes the usage snapshot (at most once per `usage.pollMinutes` on the whole machine) and asks the gate how many new tasks may start now (`slots`).
3. With no slot the pass is deferred: it logs why, writes a `pass` record with `outcome: "deferred"` and exits without starting a session. The next pass reads the same queue.
4. Otherwise the session starts with `DF_USAGE_SLOTS` set, and the usage snapshot is kept fresh while it runs.
5. Inside the session, `/dev-factory:tick` runs the gate again before every claim or resume, and again before each one after it, and reads `pass-spend.json` each time. It starts a task only while `slots` is above 0 and the pass has not reached 75% of its budget; running tasks always finish. When it holds work back, the result line ends with `deferred=<n> (usage)` or `deferred=<n> (budget)`.
6. After the session the scheduler writes the pass's per-task records to the ledger and, when the account refused work, records the throttle.

**The share and the modes.** `usage.factoryShare` (85 by default) is the most of each limit, the 5-hour window and the week, that the factory may reach; the rest is yours. The 5-hour cap is the share itself. The weekly cap depends on `usage.mode`: `standard` makes it the share as well, so the factory spends it as tasks come in; `even` makes it the share times the part of the week gone since the reset, so the weekly allowance is spread across the week and a busy start of the week holds the factory back until the pace line catches up. Both count the whole account's use, yours included.

**The snapshot.** `scripts/usage.mjs refresh` asks the installed `claude` binary for the usage (the `get_usage` request, which makes no model call) and writes `~/.dev-factory/usage.json`, once for the whole machine. `usage.json` lives in the machine folder (`~/.dev-factory/`, the folder above every repository's own state folder), never in a repository's folder, so every repository reads the same file. It, each pass's `pass-spend.json` and the `runs/runs.jsonl` ledgers are written only by the factory's scripts: the guard refuses the edit tools and a shell write on them for every session, the scheduler's own included. It is read at most once per `usage.pollMinutes` however many repositories run: a lock folder (`usage.lock`, with the owner's token inside; stale after 60 seconds, and taken over one process at a time under `usage.lock.reclaim`) makes the others wait and then find the snapshot fresh. The probe runs with the user's hooks off and gives up after 20 seconds; on any failure (no answer, `claude` missing, a changed response shape) the old figures stay and `error` and `errorAt` are recorded, and nothing crashes. It never calls the account's own endpoints and never reads a login token: the usage comes from `claude` alone. `refresh` runs `claude`, so it is for the scheduler and the doctor, outside the agent sandbox; an agent may only read.

| Command                                              | What it prints                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage.mjs refresh [--force]`                        | The snapshot, after reading it unless it is younger than `usage.pollMinutes`.                                                                                                                                                                                                   |
| `usage.mjs read`                                     | The snapshot and its `state`: `fresh` (younger than 3 polls), `stale`, or `unknown` (none, or the account reports no limits).                                                                                                                                                   |
| `usage.mjs gate [--improve]`                         | `{start, slots, state, reason, nextCheckAt}`: how many new tasks this pass may start now. Exit 0 even when `start` is false.                                                                                                                                                    |
| `usage.mjs report [--json \| --doctor]`              | The snapshot, caps, mode, share and slots, the per-task estimate, consumption per repository (5 h, 24 h, 7 d), the tasks in flight and the top 10 tasks of the week. Text by default, one JSON object with `--json`; `--doctor` prints the `ok`/`warn` lines `doctor.sh` shows. |
| `usage.mjs throttle --status rejected --resets-at T` | Records that the account refused work until `T` (ISO, or epoch seconds, stored as ISO). Only `rejected` is accepted. For `tick.sh` and `improve.sh`.                                                                                                                            |

Each is also `dev-factory usage <command>`. Exit 2 means a usage mistake. A factory run may run `read`, `gate` and `report`, and no other subcommand.

**The pass.** `tick.sh`, once the preflight has found work, runs `usage.mjs refresh` and then `usage.mjs gate`. When `start` is false it logs `usage: deferred (<reason>)`, writes a `pass` record with `outcome: "deferred"`, discards the pending frontier (the next pass reads the same queue) and exits 0 without starting a session. Otherwise it exports `DF_USAGE_SLOTS` (the new tasks the session may start) and keeps the snapshot fresh while the pass runs: a background loop runs `usage.mjs refresh` every `usage.pollMinutes` and ends with the pass (the EXIT trap stops it and its `sleep`; it also stops by itself once the pass is gone). A gate that fails (an exit other than 0, or an answer that is not its JSON) never blocks the factory: the log says `usage: gate failed (<why>)` and the pass starts with `DF_USAGE_SLOTS=1`, as when the usage is unknown. With `usage.enabled` false there is no refresh, no gate and no loop, and `DF_USAGE_SLOTS` is `caps.maxConcurrent`; the stream, the ledger and the budget below apply all the same.

The session runs with `--output-format stream-json --verbose`, and its stream is kept as `<state>/passes/<start time>.jsonl` (the 20 newest; the improvement scan keeps its own 20 as `improve-<start time>.jsonl`). `usage-ledger.mjs watch` follows the stream while the session runs (`<state>/pass-spend.json` is removed first, so an earlier pass's spend is never read as this one's) and is stopped when the session ends; then the stream's last `result` line is written to `<state>/last-pass.json`, the same object `--output-format json` gave, and `usage-ledger.mjs ingest` writes the pass's `usage` records once. When the last rate limit the stream reports is `rejected` (a `rate_limit_event`, or a result or error carrying `rate_limit_info`), `tick.sh` records the throttle with `usage.mjs throttle`, so later passes are deferred until the reset; `allowed_warning` never sets it. The `pass` record carries the snapshot read before the session and again after it (`usage5hStart`, `usage5hEnd` and the weekly pair). `improve.sh` does the same with `usage.mjs gate --improve` and writes no `pass` record.

**The budget.** `caps.maxBudgetUsd` is a budget per task: `tick.sh` starts the session with `--max-budget-usd` set to `caps.maxBudgetUsd` x `caps.maxConcurrent` (with the default $40, a repository at `maxConcurrent` 4 gets $160 a pass), and the watcher reports 75% of that figure in `pass-spend.json`. The improvement scan runs one slot, so it gets `caps.maxBudgetUsd` unscaled. The budget is a runaway guard, not the control: the usage gate is what schedules the work. At 75% of the pass budget no new task is claimed or resumed (the tick reads `reached75`); what is in flight finishes, and the session's own `--max-budget-usd` stays the hard stop above that.

**The gate.** The factory may reach `usage.factoryShare` of each limit; in `even` mode the weekly cap is that share times the part of the week gone since the reset, counted on the whole account's use, yours included. One task is estimated at `usage.taskEstimatePct` of the 5-hour window and `usage.taskEstimateWeekPct` of the week until at least 5 passes in the ledger say otherwise. Then it is the median percent per dollar of the last 20 passes (those whose start and end fall in one window: the window's reset time at both ends within 5 minutes of each other), times the median task cost, a task's cost being its `usage` records summed across every pass it ran in. A learned figure is never below a quarter of the starting estimate and never above three times it, nor above `usage.factoryShare`. `slots` is the smaller of what the remaining share holds, less the tasks running on the machine now, and `caps.maxConcurrent` less this repository's own. When the estimate is larger than what is left but every window is still below its cap, nothing runs anywhere on the machine and there is no throttle, the gate still allows one task (`usage: trickle (estimate exceeds headroom)`), so the ledger keeps learning and a figure that is too high cannot stop the factory for good; the improvement scan never trickles. A model-scoped weekly limit counts like the week only when its label or model names a model family the factory runs (opus, sonnet, haiku or fable, from `config.mjs models`, case-insensitively); any other is some other model's limit, is ignored by the gate and is listed in the report as `ignored`. A scoped row that cannot be read (no percent, no reset date) is skipped, not an error. When the usage is unknown or stale the gate allows one task on the whole machine, never more; a `rejected` throttle in the snapshot stops every start until its reset. With `--improve` (the improvement scan) it needs twice a task's headroom and gives one slot at most. Running tasks always finish: the gate decides only starts.

**The throttle.** The safety net for the case where the figures were wrong. When a pass's last rate limit is `rejected` (the account refused work), `tick.sh` and `improve.sh` record `{status, resetsAt, at}` as `throttle` in the snapshot with `usage.mjs throttle`, and the gate then stops every start, on every repository, until `resetsAt`. Only `rejected` sets it; `allowed_warning` and any other status never do. A fresh `refresh` keeps it, and it lapses by itself once `resetsAt` has passed.

**The pass ledger.** `scripts/usage-ledger.mjs` (run by the scheduler around a pass, never by an agent) reads the pass's stream-json output. `ingest --stream F --state D --pass ID` appends one `usage` record per subagent, one for the orchestrator and, only when they differ from the result line's `total_cost_usd` by more than $0.01, one signed `unattributed` record, to `<state>/runs/runs.jsonl`, so the records always add up to the session total. `watch --stream F --state D --budget N` tails the stream while the pass runs: rate-limit events go into the usage snapshot (a `rejected` one sets the throttle) and `<state>/pass-spend.json` holds `{costEquivUsd, budgetUsd, reached75}`; with `--owner PID` (the scheduler passes its own) it also ends once that process is gone, so a pass killed outright leaves no watcher behind. None of the per-agent figures claude reports is cumulative: a subagent's `tool_use_result.usage`, its `totalTokens` and a `task_notification` total are its last turn only (see `docs/investigations/2026-12-02-stream-json-spike.md`, "Multi-turn subagents"). So the orchestrator's record is the result line's `usage` (its cumulative use), and what `modelUsage` has beyond it, per model, is split across that model's subagents, per token kind, in proportion to each one's streamed turns plus its final turn; one subagent on a model gets its share exactly, two or more share it and are marked `approx`. Until the result line arrives, the running figure is every streamed message, the orchestrator's and the subagents', counted once per message and priced, plus each finished subagent's final turn. It errs low, because a streamed message's output tokens are counted before the reply finished, and the session total replaces it once the result line is in. Prices are in `scripts/model-prices.json`.

**Tasks in flight.** Counted on the whole machine, from the agent bindings in every repository's state folder (`agents/<agent id>.json`, see [Run binding](#run-binding)). A task is a worktree with a live binding, the rule the hooks already use: the binding is not older than 12 hours (`MAX_BINDING_AGE_MS` in `scripts/run-context.mjs`), its worktree still holds a `.dev-factory/run.json`, and that run is still for the binding's role. The stop gate removes a binding when its agent stops, so a task that waits for review, for QA or for the next pass is not in flight. Two agents in one worktree count once. A task the tick has claimed but not yet dispatched an agent for, or one between two agents (a build done and its review not yet dispatched), has no live binding, so the gate does not count it: `/dev-factory:tick` takes those off the gate's figure itself before each claim or resume (`commands/tick.md` section 1). For the usage count only, a binding also has to show activity: the newest change among the binding file, the worktree's `.dev-factory/run.json` and the files directly in its `.dev-factory/` folder (the markers an agent writes as it works) must be within `caps.stallMinutes` (90 by default). An agent that died without a stop therefore frees its slot after that time instead of holding it for 12 hours; `run-context.mjs` keeps the plain 12-hour rule for everything else.

**The ledger.** Everything above lands in `<state>/runs/runs.jsonl`, one JSON object per line, per repository. Three record types matter here:

```json
{"type":"usage","at":"ISO","pass":"<pass start time>","key":"TASK-271","role":"builder","agentId":"a1b2c3","models":{"<model id>":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}},"tokens":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"costEquivUsd":0.0,"turns":0,"durationMs":0}
{"type":"pass","at":"ISO","startedAt":"ISO","exit":0,"costUsd":0.0,"durationMs":0,"wallMs":0,"subtype":"success","turns":0,"result":"tick: claimed=1 ...","usage5hStart":11.0,"usage5hEnd":19.0,"usageWeekStart":45.0,"usageWeekEnd":46.5,"usage5hResetsAtStart":"ISO","usage5hResetsAtEnd":"ISO","outcome":"deferred"}
{"type":"ticket","at":"ISO","key":"TASK-271","kind":"build","phases":["environment","build","qa","review","ship"],"reviewRounds":1,"qaAttempts":1,"debugRounds":0,"costUsd":0.0,"durationS":0,"tokens":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"outcome":"shipped"}
```

-   `usage`: one per subagent (`key` is the task, from the agent's binding; `role` the agent's role), one for the orchestrator (`key` and `agentId` null, `role` `orchestrator`) and, only when the records differ from the session's `total_cost_usd` by more than $0.01, one signed `unattributed` record, so they always add up to the session total. `costEquivUsd` is the cost at API prices (a comparison figure, not what a subscription is billed). A record whose tokens could only be estimated carries `approx`.
-   `pass`: one per scheduled pass. `usage5hStart`/`usage5hEnd` and the weekly pair are the snapshot read before and after the session (a field is left out when no figure was read); `outcome` is `"deferred"` for a pass the gate held back (and then there is no cost). The gate learns the per-task estimate from these.
-   `ticket`: one per finished or parked task, with the phases it went through, review rounds, QA attempts, debug rounds and outcome. `costUsd`, `durationS` and `tokens` are the sums of that task's `usage` records (the older estimate from the session result is used only when the task has none; `approx` is set when any record was estimated). They are information only: the ticket record is written inside the pass, before that pass's own `usage` records are ingested, so it misses its last pass. The gate sums the `usage` records itself.

**Where to see it.** `/dev-factory:status` prints it first, as section 0: the two windows against the factory's caps and when each resets, the mode and share, the slots now and the per-task estimate (and whether it is learned or a starting figure), consumption per repository for the last 5 hours, 24 hours and 7 days, the tasks in flight with their cost so far, and the top tasks of the week. `dev-factory doctor` adds `ok` or `warn` lines (usage readable, how old, throttled, nothing to size by so one task at a time). `dev-factory usage report` prints the same figures in a terminal; `--json` is what status reads.

**Cloud and API-key runs.** A run on an API key or in a cloud environment (a routine, GitHub Actions) has no subscription, so `get_usage` reports no rate limits and the gate would hold every pass to one task at a time: set `usage.enabled: false` there.

**What is not counted.** Only scheduled passes (`tick.sh`, `improve.sh`) are gated and written to the ledger. Interactive runs, `/dev-factory:build` and `/dev-factory:quick`, are neither gated nor recorded: they run in your own session, on your own say, and status says so in a footnote. They still use the subscription, and the snapshot sees that use through the account's percentages, so the gate holds the scheduler back when you are busy.

**Anthropic's terms, and where the figures come from.** Anthropic's terms say the advertised subscription limits assume ordinary, individual usage, and that headless runs on your login draw on the same limits as your own sessions. The share keeps a reserve for your own work; it does not change that position, and this feature does not claim to. The usage figures come only from Claude Code's own `get_usage` control request on the installed `claude` binary, which makes no model call. The factory never calls the undocumented OAuth usage endpoint, and never reads, copies or sends your login token (not from the Keychain, not from `~/.claude/.credentials.json`).

### Blocked tasks

By default a build that hits a question it cannot answer (two ways to meet the criteria, a backend change the ticket does not cover) is labelled `factory-blocked`, and every task that waits on it waits too. With `blocked.agentDecides` on, the pass first sends the question to a read-only, fresh-context agent (the researcher agent, run on the builder's model). It reads the ticket's acceptance criteria and the code and answers with one of two lines:

-   `DECISION: <option> because <reason>`: it prefers the option that stays inside the ticket's stated scope, can be undone, and loses no safety; the option it passed over is recorded as a follow-up. The pass comments the decision on the task (`comment.mjs compose --kind decision`), keeps it in the run's run.json (`decisions`), commits the notes to `docs/plans/<KEY>/research.md`, and hands the decision to the builder as part of the acceptance criteria. The spec reviewer checks the change against it like an acceptance criterion (a decision outside the ticket's stated scope is a High finding), the fix rounds carry it, and the ship phase writes the PR body's "Decisions made without a person" section from run.json, so a reviewer can overrule it. Auto-merge refuses such a PR unless `autoMerge.allowDecisions` is on.
-   `ESCALATE: <reason>`: every option is destructive or irreversible, or involves credentials, production data, spend or a product or legal call only a person can make. The task is blocked as before, with the agent's reason added.

At most `caps.maxDecisions` decisions are made per task. Environment failures, spent budgets, stalls and a task with no acceptance criteria are never decided by an agent; they block as before.

## Starting a session

The `/dev-factory:...` commands exist only in a session that has the plugin enabled.

| Situation                              | Do this                                                                                                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installed with `claude plugin install` | Run `claude` in any repository. It is on for every project of this user.                                                                                                         |
| One project, shared with the team      | `claude plugin install dev-factory@dev-factory --scope project` (or `dev-factory cloud init`): committed to `.claude/settings.json`, so teammates and cloud sessions get it too. |
| Trying a clone                         | `claude --plugin-dir /path/to/agentic-dev-factory`. The flag works only when Claude starts, and it wins over an installed copy.                                                  |
| Already inside a running session       | `/reload-plugins` after installing, or `/exit` and start `claude` again.                                                                                                         |

Update with `claude plugin update dev-factory@dev-factory`; scheduled jobs find the newest installed version by themselves.

`dev-factory` is on the PATH of Claude's own shell. To use it from your own terminal, run `/dev-factory:setup` once: it writes a small launcher to `~/.dev-factory/bin/dev-factory` that runs the newest installed copy (add that folder to your PATH).

## Settings page

`dev-factory settings` is the complete list of what you can choose: every MCP server and companion plugin (on for all projects, on for this project, or off), every secret the chosen servers read (set or empty, never the value), and every setting of the [reference](#complete-reference), each with its value and where the value comes from (`default`, `user`, `project`, `file` for `DF_CONFIG`, or the `DF_*` variable that overrides it). It has sixteen groups: MCP servers; Plugins; Secrets; Tasks; Sources; Models; Caps and budgets; Usage; Git and pull requests; Environment; Mobile lane; Telemetry; Review and QA; Self-improvement; Sandbox; Runtime. A test keeps the list complete against `config.json`, so a new setting cannot be missing from it.

**Inside Claude Code**, `/dev-factory-settings` (or `/dev-factory:settings`) opens the same list as a pane beside the conversation: tabs for servers and plugins, secrets and options, a search box and a group picker; pick a row and the box under the list changes it in place (on for all projects, this project, off or default for a server or plugin, a value for an option, a pasted value for a secret, which goes to `~/.dev-factory/.env.local` only and is never shown to the model). Each change runs `dev-factory settings set` or `reset` at once, so the same rules apply and Claude is synced; Esc closes the pane. The pane is the plugin's hooks module (`hooks/settings-pane.tsx`) and needs a Claude Code that loads plugin hooks modules; elsewhere `/dev-factory:settings` lists the settings in the conversation and changes them when you ask. It runs the launcher `dev-factory install --apply` writes.

In a terminal, `dev-factory settings` opens a page: arrow keys move, left and right fold a group, space turns a row on or off, `u` sets it for all projects, `p` for this project, `d` back to its default, enter edits a value (a secret is typed masked), `/` searches, `s` saves and `q` quits. Saving writes your own file (`~/.dev-factory/config.json`) for all projects and `.devfactory/config.json` for this project, writes secrets to `~/.dev-factory/.env.local` only, and then makes Claude match (`dev-factory mcp sync`, `dev-factory plugins sync`). Without a terminal it prints the list and exits 0, which is what a script or a pipe gets.

```bash
dev-factory settings list [--json]                      # every row; --json for scripts
dev-factory settings set playwright user --user         # a server or plugin: on, off, user, project or default
dev-factory settings set sentry project --project
dev-factory settings set models.effort low --user       # a setting, by its key
dev-factory settings set tasks.source github --project
pbpaste | dev-factory settings set secret:JIRA_API_TOKEN   # a secret is read from standard input, never from the command line
dev-factory settings reset models.effort --user         # remove an override: back to the default
```

`set` is safe to repeat. A value that is already as asked exits 0 and says so; a change the page refuses exits 1 with the reason (a required server cannot be off, a value of the wrong type, a row a `DF_*` variable decides, a secret given on the command line). A usage mistake exits 3. A change is refused when it would add a problem that `dev-factory config validate` reports, for the server and plugin switches as well as the settings. Setting `mobile.appDir` makes `maestro` required: a pending `off` for it is dropped, and a `false` saved for it in either layer is removed in the same save, with a message. When `DF_CONFIG` is set it stands in for the project file, so the project layer is read-only and `--project` is refused with the file's name. In a linked worktree the page reads and writes the main checkout's settings.

## Moving to .devfactory

An older repository keeps `dev-factory.config.json`, `dev-factory.qa.yaml` and `.factory/qa/cases/` in git, and may have the factory's servers in a committed `.mcp.json`. They are still read for one release (`dev-factory config validate` prints a `note:` for each), and nothing new is written to them, with one exception: `dev-factory cloud init --routine` writes the servers a routine needs into `.mcp.json` (see [Cloud and Claude environments](#cloud-and-claude-environments)). Move the rest when you like:

```bash
dev-factory migrate             # show the plan: each old file and the place in .devfactory/ it moves to
dev-factory migrate --apply     # move them into .devfactory/ (a name that already exists there is skipped, not overwritten)
dev-factory mcp migrate         # show what would move from .mcp.json into the settings
dev-factory mcp migrate --apply # move the factory's own entries; yours stay
```

`mcp migrate` leaves alone an entry whose id is in `enabledMcpjsonServers` of `.claude/settings.json`: it belongs to a routine, which has no other source, and the plan says `keep <id> (used by the routine: enabledMcpjsonServers)`. `migrate --apply` runs no git write itself. For every moved file that git tracks it prints the line to run, such as `git rm -r --cached -- dev-factory.config.json`, so the removal is yours to review and commit. QA cases are scratch now: the ones that were committed are moved to `.devfactory/qa/cases/` and are not committed again.

## Set up for unattended passes

Only needed for scheduled passes. Everything else uses your normal login.

1. `dev-factory doctor` checks the machine and the config and says how to fix each failure. `dev-factory doctor --wizard` walks the manual steps.
2. `dev-factory install` shows what it would do; `--apply` writes the launcher, creates `~/.dev-factory/.env.local` (mode 600, outside every repository) and installs the plugins in `plugins.json`; `--load` also loads the scheduler. Outside a repository it sets up the machine only (launcher, env file, plugins) and says so; run it inside a repository to add that repository's scheduler.
3. **Unattended login**: in a normal terminal tab run `claude setup-token` and put the value in `~/.dev-factory/.env.local` as `CLAUDE_CODE_OAUTH_TOKEN`. The shell guard stops factory agents reading env files, and the file is read by `tick.sh` at run time.
4. **Task source tokens**, only for `jira` (`JIRA_EMAIL`, `JIRA_API_TOKEN`) and `notion` (`NOTION_TOKEN`). They let the scheduler's preflight check for work without starting a paid session. `local` and `github` need none.

Choose where the schedule runs with `runtime.scheduler` (default `auto`):

| Scheduler        | Runs on                     | Set up with                                                                                                              |
| ---------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `launchd`        | your Mac (auto on macOS)    | `dev-factory install --apply --load`; one job pair per repository, labelled `com.dev-factory.<repo>.tick` and `.improve` |
| `github-actions` | GitHub-hosted runners       | `dev-factory cloud init --github-actions`                                                                                |
| `routine`        | Claude's cloud              | `dev-factory cloud init --routine` prints the `/schedule` request to make                                                |
| `none`           | nowhere; you run it by hand | `dev-factory tick`                                                                                                       |

Switch the schedule on and off with one command, whichever scheduler you use:

```bash
dev-factory scheduler status            # which scheduler, running or stopped, pause switch
dev-factory scheduler off               # stop the scheduled passes (add tick or improve to stop just that job)
dev-factory scheduler on                # start them again
dev-factory tick                        # one pass by hand, in the current repository: not affected by the switch
```

Each job has its own pause switch, so `off improve` never pauses the tick and `on tick` never resumes the improvement pass (the older single switch is still honoured, and turning one job on leaves the other paused). `on` also starts a tick at once, so a switched-on repository does not wait a whole interval. GitHub Actions has only the tick workflow: `off improve` and `on improve` are refused there.

A scheduled job runs in a real environment: `TERM=xterm-256color` (project scripts that call `tput` fail without it), `LANG` and `LC_ALL` as `en_US.UTF-8` (`pod install` dies on encoding), and the state folder as its working directory. `dev-factory doctor` warns when an installed job lacks any of them; `dev-factory install --apply --load` renders it again. The sandbox of a pass may write the state folder and runs `e2e-env.sh` outside it.

**Sandbox and quoted commands.** The commands name the factory's scripts by quoted paths (`node "${CLAUDE_PLUGIN_ROOT}/scripts/open-prs.mjs"`), and the sandbox's `node *open-prs.mjs*` pattern does not match a quoted word, so `scripts/factory-settings.mjs` adds the quoted forms of each script pattern it lets out. It also lets the pass write in its tasks' worktrees, which live outside the repository, and makes them the session's additional working directories; reaches the direct stacks' own addresses (the domain of `environment.directHost`, `*.orb.local` by default); and lets tests open a port on this machine's loopback (`allowLocalBinding`), so a reviewer can run the repository's tests. A factory agent runs `git` as `git -C <worktree> ...` and `docker compose -f <worktree>/... -p <project>` as bare commands, so they match `git *` and `docker *` and run outside the sandbox with their credentials, while `cd <worktree> && git ...` would not. A reviewer never runs tests: it reads the builder's QA run. In a read-only role a `<` or `>` inside quotes (a review summary quoting code) is text, not a redirect.

**One state folder per repository.** Every repository has a state folder of its own, `~/.dev-factory/<repository slug>` (made from the main checkout's path, so its worktrees use the same one), for its pass lock (`tick.lock`), agent bindings (`agents/`), logs, settings file and run records. A pass in one repository therefore never makes a pass in another skip: repositories build at the same time, each up to its own `caps.maxConcurrent`. `tick.sh` and `improve.sh` create the folder and export `DF_STATE_DIR` on it for the session and every script it starts, and `dev-factory install --apply` renders the jobs with it (`--isolate` is still accepted and changes nothing). A job an older install rendered with `DF_STATE_DIR` on the machine folder itself is read as that older default: `tick.sh` and `improve.sh` drop that one value and use the repository's own folder, so the job need not be installed again (`dev-factory doctor` still says its working directory is the old one until it is). What belongs to the machine stays in `~/.dev-factory` itself: the secrets, the launcher and the plugin path (the repository's folder links to `.env.local`, `bin` and `plugin-dir`, and the secrets are read from the machine folder when the link is not there yet), the pause switches (`paused.<slug>.<job>`; one an older install put in the repository's folder is still read, and `dev-factory scheduler on` clears it), your settings for all projects (`config.json`), `managed.json`, and the locks on things there is one of per machine: the ports lock for canonical host ports (`ports.lock`), the Metro port claims (`metro-ports/<port>`), the device claims (`devices/<udid or serial>`) and the walk lock of the shared browser (`walk.lock`). The shell and edit guards protect the whole of `~/.dev-factory`. A script run by hand outside `dev-factory` without `DF_STATE_DIR` works out the same folder from the repository it runs in; an interactive `/dev-factory:build` keeps its agent bindings in `~/.dev-factory`, which is only ever read by that session's own hooks.

`dev-factory install --apply` adds the marketplaces and runs `dev-factory plugins sync`, which installs the optional plugins too (`DF_INSTALL_OPTIONAL=0` skips them), then `dev-factory mcp sync` after it has written the launcher, so a server saved earlier that starts through it (`jira`) is added now (without `--apply` both only print their plan); it exits 1 when a plugin, marketplace or MCP server cannot be installed, after trying the rest. `dev-factory update` refreshes the marketplaces, updates every installed copy of the plugin, checks each copy's version and files on disk, and removes cached versions nothing refers to (not an installed one, not the newest of a plugin, not one changed in the last 24 hours, `DF_PRUNE_KEEP_HOURS`); `--check` changes nothing and says what would change. After a successful update it runs `dev-factory mcp sync` and `dev-factory plugins sync` from the newest installed copy, so what Claude holds follows your settings under the new version's rules; a failure there is a warning, not a failed update. A running session keeps the version it started with.

A pass that cannot reach a tool it needs (the task source, GitHub) waits for MCP servers still connecting, then ends with `tick: aborted <reason>` and claims, comments and blocks nothing. The scheduler does not remember that queue as looked at, so the next pass reads it again. The open-PR cap counts only the factory's own PRs (`scripts/open-prs.mjs`): those whose title or branch carries, as a whole word, the key of a task in progress or in review. PRs that carry the stack note and still target the blocker's branch are counted apart (a retargeted PR counts as ordinary again) against `caps.maxStackedPrs` (`stacked` in its output), so a stack of dependent PRs does not use up `caps.maxOpenPrs`; reaching either cap stops claiming. A count that fails is "unknown", and unknown never claims.

Every agent a command dispatches runs with the model and effort its settings name: `dev-factory config agent <role>` prints `{"model","effort"}` from `models.<role>`, `models.efforts.<role>` and `models.effort`, and the commands pass both to the Agent tool, so `models.reviewer` and the others take effect. It exits 1 on an invalid value, and the command then stops instead of dispatching without them. `agent orchestrator` and `agent improve-scan` are the pair the two pass scripts start `claude` with. A pass record (`~/.dev-factory/runs/runs.jsonl`) carries `wallMs`, the clock time of the whole pass (`durationMs` covers only the last session), and `subtype`, how the session ended.

In a Claude session the same thing is `/dev-factory:scheduler on|off|status`. `off` keeps the jobs and the configuration; `on` restores them. What each scheduler does:

| Scheduler        | `off`                                                            | `on`                                                            |
| ---------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| `launchd`        | unloads this repository's `tick` and `improve` jobs              | loads them (installing them first if they were never installed) |
| `github-actions` | `gh workflow disable dev-factory-tick.yml`                       | `gh workflow enable dev-factory-tick.yml`                       |
| `routine`        | sets the pause switch; pause the routine itself with `/schedule` | clears the pause switch; resume the routine with `/schedule`    |

`off` also sets a pause switch (`~/.dev-factory/paused.<repo>`) that scheduled passes read first, so a pass that was already queued does nothing; manual `dev-factory tick` runs ignore it.

A pass builds up to `caps.maxConcurrent` tasks at the same time (1 by default), filling every free slot with any startable task, related or not, and waiting for all of them with one `scripts/handoff.mjs wait`; it keeps at most `caps.maxOpenPrs` factory PRs open and stops a session at `caps.maxBudgetUsd` times `caps.maxConcurrent`. Two tasks may touch the same files: each has its own worktree, branch and stack, and overlap is settled at merge (a PR whose base moved under it becomes a fix item). For tasks with stacks to build side by side without waiting on the ports lock, the engine must give each stack its own address (`environment.ports`, `direct`).

**One browser walk at a time.** Tasks that run at once in one session share its one Playwright server, one browser and one current tab, so one walk's navigation or `browser_close` would land on another's page. A web walk therefore takes the walk lock (`scripts/walk-lock.mjs acquire --key <KEY>`) before its first `browser_*` call and releases it (`release --key <KEY>`) after `browser_close` (`skills/qa`). At `caps.maxConcurrent` 1 there is no second walk, and the skill takes no lock at all. The lock is the directory `walk.lock` in the machine folder, made with `mkdir`; its `owner` file holds `<pid> <key> <start>`, the pid being `DF_OWNER_PID` (the pass) or else the nearest process above the command whose program (the first word of its command line) is `claude` or a path ending `/claude`, and the start that process's start time (`ps -o lstart=`). A second walk waits for it (90 seconds by default, `--timeout <seconds>`, then exit 75 with the holder; the skill calls it again until 15 minutes have passed, then blocks), so one call stays inside a Bash tool call. A lock is taken over, one process at a time, when its owner pid is no longer running, when that pid now has another start time (the system gave it to another process), or when the lock is more than two hours old; one held by its running owner never is. The owner (the same key and pid) releases it, and so does a release with the same key once the recorded owner is dead. `dev-factory cleanup` removes an abandoned lock, and with `--worktree` also one held by that run's key (from its `.dev-factory/run.json`) whatever the pid, since the pass that owns it may outlive a builder that died mid-walk. Device walks do not take it: each has its own device. The script writes to the machine folder, which the factory sandbox does not open to a command by default; if a scheduled pass shows `walk-lock.mjs` failing to write the lock, the owner adds `node *walk-lock.mjs*` to `sandbox.excludedCommands` in `settings.factory.json`, as for `open-prs.mjs`. Until then a walk above `caps.maxConcurrent` 1 blocks.

### Run binding

A hook event raised by a dispatched agent carries the scheduling session's directory, never the agent's worktree, so a hook cannot tell which run the agent belongs to without help. Each factory agent with a shell (builder, reviewer, debugger, improver, promoter) therefore starts with one command, `run-context.mjs bind --worktree <absolute worktree path>`, the path taken from its prompt. The Bash hook checks it (the worktree has a `.dev-factory/run.json`, the run's `role` is the agent's role, no other agent of that role holds the worktree) and records `agents/<agent id>.json` in the state folder. Every later command, edit and MCP call of that agent is judged by its own run, so two agents alive at once never see each other's branch, role or key. The researcher has no shell: its first file write, which must use the absolute path inside its worktree that its prompt names, binds it the same way. Every dispatch is preceded by `run-context.mjs write` with the `role` (even when unchanged), which drops the previous agent's binding; a stopping agent's binding is removed by the stop gate, and a binding older than 12 hours counts as gone (and is removed at the next bind). A pass does not clear the bindings: interactive `/dev-factory:build`, `quick` and `validate` sessions share the state folder and take no lock, so a pass that wiped it would unbind their live agents. The scheduling session and an interactive session in a worktree are not agents of a run and bind nothing. `qa.mjs` and `coverage.mjs` take `--worktree <path>`, which the agent files pass, because two bindings can be live at once and the tool cannot guess; without it they use the current directory's run, then the only bound worktree, and stop with a message when there are two or more.

**What a person sees.** An agent that has not bound has its shell commands, file edits and Sentry, Axiom and GitHub calls refused, with a message that names the exact command to run (`this factory agent is not bound to a run ... Run it now, as your first command: node ".../run-context.mjs" bind --worktree <path>`), and the refusal shows no run data. It recovers by running that command with the worktree its dispatch named. A command that is not the bind in its exact form (a relative worktree, an unquoted path with a space, a single-quoted script path) gets that same message with the exact command; a bind in the exact form that fails a check says which rule it broke (wrong role, a worktree with no run, another agent of that role already bound there, the agent already bound to another worktree). A factory agent runs `run-context.mjs` in no other form: `clear`, `set` and `write` are the scheduler's. An interactive session whose current directory is a worktree with a `role` in its `run.json` is judged as that role, so it cannot run `run-context.mjs clear`, `set` or `write` either. An agent that never binds does nothing the hooks guard and is not held by the stop gate, so the pass sees no hand-off file and treats the run as stalled; if you see this in a log, the prompt probably did not give the agent a worktree path. An unbound agent can still use the tools the hooks do not guard (Read, Grep, Glob, WebFetch, WebSearch and other MCP servers); the binding gates shell commands, file edits and the Sentry, Axiom and GitHub tools, and it does not widen anything those tools could already do. A factory agent outside any run (an agent type used by hand with no run) is refused for the same reason, since it has no run to bind to.

## Cloud and Claude environments

The factory runs where there is no developer machine: Claude Code on the web, a GitHub Actions schedule, or a Claude Code routine. The runtime is detected (`CLAUDE_CODE_REMOTE` or `GITHUB_ACTIONS` means cloud); force it with `DF_RUNTIME` or `runtime.mode`.

```bash
dev-factory cloud init                    # commit the marketplace and enabled plugins into .claude/settings.json
dev-factory cloud init --github-actions   # also write .github/workflows/dev-factory-tick.yml
dev-factory cloud init --routine          # also write .mcp.json for the routine, then print how to schedule /dev-factory:tick
```

`cloud init` merges into `.claude/settings.json` (your other settings are kept), so a fresh cloud session installs dev-factory and `superpowers` on start. Commit that file.

**Project settings in the cloud.** `.devfactory/` is never committed, so a cloud session, a routine or a runner has no project settings or QA profiles of its own. Give it two variables: `DF_PROJECT_CONFIG`, the contents of `.devfactory/config.json` (JSON, raw or base64), and `DF_PROJECT_QA`, the contents of `.devfactory/qa.yaml` (YAML, raw or base64; leave it unset to use the plugin's profiles). `DF_PROJECT_CONFIG` stands in for the project layer only: the choices you made for all projects (in `~/.dev-factory/config.json`) are not in a cloud session or an Actions pass, so a server or plugin wanted there has to be chosen for this project. The plugin's `SessionStart` hook runs `dev-factory config write-from-env --if-set` when a session starts or resumes, so the files exist before the first command. Under `--if-set` it never fails a session: a bad value, no repository or a folder it cannot write is a `note:` on standard error and exit 0, nothing goes to standard output (which a start hook adds to the model's context), and a file that is already there is kept (`--force` replaces it). In GitHub Actions they are repository **variables** (not secrets: they hold no credentials), and the workflow runs the same command as a step before the pass. Credentials stay secrets: `JIRA_EMAIL`, `JIRA_API_TOKEN`, `NOTION_TOKEN` and the rest come from repository secrets or the routine's environment, never from these two.

**MCP servers in a routine.** A routine has no `~/.claude.json`, so it reads committed files. `dev-factory cloud init --routine` writes `.mcp.json` from the servers wanted on this machine, the all-projects choices of your own settings included, since a committed file is the routine's only source (the catalog entries with their `${VAR:-}` references; never a value, and no path of your machine), and adds their ids to `enabledMcpjsonServers` in `.claude/settings.json`, so the routine needs no approval step. The `jira` server is left out and not approved, with a `note:`: it starts through the launcher `dev-factory install` writes on a machine, which a routine does not have, so a Jira routine needs the claude.ai Atlassian connector. `dev-factory mcp migrate` leaves the entries listed in `enabledMcpjsonServers` alone. Both files are merged: an entry the factory writes replaces only its own id, and a server you added by hand and every other key stay. If either file cannot be read as JSON the command stops and changes nothing. This is the one place the factory writes `.mcp.json`. A GitHub Actions pass does not need it: the pass generates `.devfactory/mcp.json` from the project settings and starts from it, strictly unless a wanted server is available only from elsewhere or a legacy `.mcp.json` holds other servers (then Claude also loads its other servers, and the pass prints why as a `note:`).

What differs from a local run:

| Concern         | Local                                              | Cloud                                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Login           | your login, or `CLAUDE_CODE_OAUTH_TOKEN`           | supplied by Claude Code on the web; a repository secret in GitHub Actions                                                                                                                                                                        |
| Commit identity | your git identity                                  | Claude Code on the web uses your account; in Actions set the repository variables `DF_GIT_NAME` and `DF_GIT_EMAIL`                                                                                                                               |
| GitHub access   | `gh auth login`                                    | `GH_TOKEN`; in Actions a `DF_GH_TOKEN` secret of the person who should own the PRs (the default token cannot trigger other workflows)                                                                                                            |
| Machine state   | `~/.dev-factory`                                   | `DF_STATE_DIR` (a cached folder in Actions); logs go to `<state>/logs` instead of the macOS log folder                                                                                                                                           |
| Worktrees       | `../.worktrees/<repository>` beside the repository | set `git.worktreeRoot` to a writable folder if the checkout's parent is read-only                                                                                                                                                                |
| Environment     | `none` or a docker compose project                 | `none` unless the runner has Docker; there is no simulator, so no mobile lane                                                                                                                                                                    |
| Sandbox         | `settings.factory.json` sandbox on                 | set `sandbox.enabled` to `false` if the platform already sandboxes the session                                                                                                                                                                   |
| Task source     | any                                                | `github`, `notion` or `jira`; `local` works only for task files that are committed and pushed                                                                                                                                                    |
| MCP servers     | `dev-factory mcp sync`, then `/mcp` login          | routine: `cloud init --routine` commits `.mcp.json`; Actions: generated. OAuth servers need a login a cloud session cannot do, and the `jira` server needs the launcher a routine lacks (a Jira routine needs the claude.ai Atlassian connector) |

The GitHub Actions workflow runs one pass every `scheduler.intervalMinutes` (at least 5) under a `concurrency` group so two passes never overlap, restores the factory's state between runs from the Actions cache, sets the commit identity from the repository variables, installs the plugin from the marketplace, writes `.devfactory/` from the `DF_PROJECT_CONFIG` and `DF_PROJECT_QA` variables, and runs `dev-factory tick`. Its header lists the secrets and variables it needs.

### Comments for people

What the factory writes for a person is short and tagged: the assignee and the reporter first (nobody twice), one paragraph of at most 280 characters, and a marker line last, `[dev-factory] <kind>`, where the kind is `phase`, `question` (`blocked: question`), `factory` (`blocked: factory`), `decision`, `summary`, `coverage` or `evidence`. `scripts/comment.mjs compose` writes one; text that came from outside is defanged, so a task title cannot forge a marker. A decision an agent made for a person (`compose --kind decision --decision-file F`, the file JSON `{option, why, followup}`, or `--option`, `--why`, `--followup`) has no headline: its three lines are `Chose: <option>`, `Why: <why>` and `Follow-up: <the option passed over>`, and its marker is `[dev-factory] decision: <option>`. `comment.mjs decisions --file <comments>` reads them back as `[{option, why, followup, id}]`, the older one-line form (`[dev-factory] decision: <reason>. Chose: <option>. Why: <reason>. Follow-up: <option>`) too. The run keeps them in run.json `decisions` (`run-context.mjs write --worktree <w> --json-file F`, each string at most 500 characters). A block adds two parts: `--ask` (or `--ask-file F`, which reads it from a file so that backticks and `$(...)` in an agent's words never pass through a shell) puts the decision a person has to make on its own line after the headline, `Decision needed: <ask>`, defanged and kept to one line and whole, because a question that lost its last options cannot be answered; `--progress-file` (one line each) adds what the run got done under `Done so far:`, so the person does not ask for it again. A bare `@name` in the ask or a progress line (a commit subject such as `Bump @types/node`) is shown as code (backticks, `<code>` in HTML, a code mark in ADF) so it pings nobody; only the tag line notifies. One bound holds over everything: a comment is never longer than 30,000 characters (`MAX_COMMENT` in `scripts/comment-lib.mjs`), below GitHub's 65,536 and Jira's 32,767, because a tracker refuses a longer comment and the person then gets nothing. Past it the progress lines go first, last line first, and then the ask is cut with a note, `(cut: N more characters)`. When a decision quotes an agent's final message, the tick quotes only its last 1,500 characters. `scripts/progress-lib.mjs --worktree <worktree> --base origin/<base>` prints those lines: up to five commit subjects since the base, `QA: <n> case(s), <verdict>` from the newest QA run (`QA: not run at this head` when that run was at another commit) and `Review: spec <state>, standards <state>` when a review was recorded, and nothing when there is none. `tasks.mjs block` takes the same file (`--progress-file`) and uses `--reason` as the headline (`blocked` when it is missing) and `--decision` or `--decision-file F` as the ask; it reads its files and composes the comment before it adds any label, so a file it cannot read changes nothing. `compose --format html` (with `--assignee-id`, `--assignee-name`, `--reporter-id`, `--reporter-name`) writes the same comment as HTML with a real mention element for each person, for an MCP server whose comment tool takes HTML: a wiki token can arrive there as literal text, and a mention element becomes a real mention where the server converts HTML to the tracker's format. **One status comment per run.** A run's phases are not one comment each: they go into one status comment (`scripts/status-lib.mjs`), whose first line names the run in bold and the task key (`run <runId>`, `<KEY>`), then a `Phases` list (`- phase: claim started head=<sha>`, oldest first), then any `Summary`, `Coverage` and `Evidence` sections (each defanged, a bare `@name` shown as code, cut at 6,000 characters with `… (cut; the full text is in the PR)`), and last the same marker line a standalone phase comment had, `[dev-factory] phase: <name> <state> run=<runId> head=<sha>`. Within 30,000 characters in all: past it the sections go from Evidence backwards, then all but the last 50 phases (`- … <n> earlier phases`). The scheduler edits that comment while it is the task's newest comment; once anyone has commented after it (an answer, `dev-factory fix`), the next phase is a new status comment carrying the run's phases, so the factory is still seen to speak after the person. `tasks.mjs status KEY --run R --phase TEXT [--summary-file F] [--coverage-file F] [--evidence-file F]` does it for local and GitHub (GitHub edits through `gh api` PATCH, the body as JSON on stdin; a local status line keeps its time); for Jira and Notion `comment.mjs status --file <comments> --key K --run R --phase TEXT` prints `{action, id, body}` (`--format html` for a comment tool that takes HTML, `--repo-url` and `--task-url` with `{key}` to link PR numbers, heads and task keys, https bases only, never on the marker line) and the pass posts it: Jira edits with the token server's `editJiraIssueComment`, Notion has no edit tool and adds a new comment each time. Blocked comments, decisions, the run record and what the scheduler writes after a run stay standalone, because they must notify. Rules that read phases (resume counting, fix versus fresh, bugbot rounds, validation) read `comment.mjs phases --file <comments>`, which lists every phase once, oldest first, from standalone phase comments of any age and from each run's newest status comment.

The marker line is also how the factory finds its own comments again, which is what lets people answer in the tracker:

-   **Answers.** When the factory blocks a task to ask something, the task carries `tasks.blockedLabel` and `tasks.questionLabel`. The preflight lists the tasks with the question label, reads their comments (REST for Jira, `gh` for GitHub, the activity lines for local files), and starts a pass when a person has written a comment with no marker line after the newest question (quoting the question counts; a later `blocked: factory` marker withdraws it, and a factory comment after the reply means it was already taken up). The pass removes both labels and the task is built again with the answer in its prompt. A task the readiness check refuses for missing acceptance criteria is blocked this way too: the comment asks the person to edit the description and reply, and the reply wakes it.
-   **Fix requests on the ticket.** `dev-factory fix` (`tasks.fixComment`) written as a task comment starts a fix pass while the task's PR is open, as a whole word (`fixed` is not it), and until a factory comment follows it. The PR is found by the `[KEY]` at the end of its title (`KEY-1` does not find `KEY-12`).
-   **One decision.** Answers, ticket fix requests and the ready queue are fingerprinted together, and a pass is not started twice for the same decision within `caps.frontierRepeatHours`, so a pass that left no marker is not repeated. A task that waits to be stacked adds its blockers' states and PR heads, so a blocker that moved starts a pass again; a stack step on an open PR (retarget, restack, abandoned) is part of the same decision, with the blocker's head (or merge commit) and the dependent's head, so a step is started again when either moves, two stuck steps do not take turns, and steps are looked for on `reviewed` tasks as well as `inReview` ones. With `pr.keepUpToDate` on, an `inReview` PR that conflicts with its base is part of the same decision with its own head, so a conflict a pass could not settle is tried again once someone pushes, and two conflicting PRs do not take turns. A PR that cannot be read is left out and named in the reason (`1 PR unreadable (<KEY>)`). A fingerprint stored by an older version (the queue alone) is still read.
-   **The breaker** (`caps.breakerThreshold` blocked tasks within `caps.breakerWindowHours` stops new claims) counts failures only: a task that is `done`, or that waits with a question, is not counted, and a finished task's leftover label is cleared in housekeeping.
-   **A source that needs credentials fails loudly.** `tasks.mjs list` exits 21 for Jira without `JIRA_EMAIL` and `JIRA_API_TOKEN` (and for Notion without `NOTION_TOKEN`), because Jira answers an unauthenticated search with an empty list that would read as "no work". Project keys, labels, status names and the stale window are checked before they are put in a Jira query.

### Jira over an API token

The Atlassian MCP server signs in with OAuth, which does not survive an unattended pass. `scripts/jira-mcp.mjs` is a small MCP server over Jira's REST API that offers the same tool names the Jira task-source skill uses, plus `uploadAttachmentToJiraIssue` and `editJiraIssueComment`. The edit tool rewrites only the factory's own status comment of a run: it reads the comment first and refuses, sending nothing, unless the comment id is digits, the comment and the new text are both status comments of that issue and of the same run, and the comment was written by the account the server signs in as, so a person's comment, a question or a decision is never rewritten. `dev-factory mcp enable jira` turns it on (it is the `jira` entry of the catalog, holding `${JIRA_EMAIL:-}` and `${JIRA_API_TOKEN:-}` references and never a value): Claude starts it through the launcher in the state folder, which finds the newest installed copy of the plugin, and the credentials are read from the environment of the pass, falling back to `~/.dev-factory/.env.local` for empty ones. (`scripts/jira-mcp-config.mjs`, which wrote a `jira` entry into `.mcp.json`, is the old way and still works for a repository that has not moved.) Comment bodies are text in and out (`scripts/adf.mjs` converts to and from Atlassian Document Format), and `[~accountid:ID]` becomes a real mention node, because a wiki token written through some clients arrives as literal text. `scripts/evidence.mjs plan` lists a finished QA run's files for the ticket (taken from the manifest, hashed, none over `evidence.maxAttachmentMb`, nothing that resolves outside the run folder) and writes a redacted `summary.md` with the verdict, each case, each upload name with what it shows, the diff stat, key hunks and excerpts. Key hunks are taken from the biggest changed files that are not generated (lockfiles, snapshots, minified files and source maps: `KEY_HUNK_SKIP` in `scripts/evidence-lib.mjs`), which stay in the stat. Each listed file has `name` (on disk, `<case>-<step>.<ext>`, unchanged), `upload` (`<KEY>-run-<N>-<name>`, the name it is attached under; past 120 characters the case part is shortened and a short hash added, keeping the key, run, step and extension; only a task key, a run number and a name of letters, digits, `.`, `_` and `-` are taken, so it carries no path and no other key) and `shows` (`<case>: <the case's assertion>`; `summary.md` shows `the QA summary`). The upload tool reads only that ticket's `.dev-factory/evidence/<KEY>/run-N/`, takes a bare file name, attaches it under its upload name and skips a file already attached under that name with the same size, so a later run's screenshot of the same size is still attached.

## Using the factory

| You want to                       | Do                                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Set it up                         | `/dev-factory:setup`                                                                                      |
| Plan work of any size             | `/dev-factory:plan "<idea>"`                                                                              |
| Build one task, watching          | `/dev-factory:build TASK-12 [--base <branch>]`                                                            |
| Make a small change, no task      | `/dev-factory:quick "<change>"`                                                                           |
| Fix review feedback on an open PR | `/dev-factory:quick --pr 1234 ["<extra instruction>"]`                                                    |
| See what is going on              | `/dev-factory:status`                                                                                     |
| Check the machine and config      | `/dev-factory:doctor`                                                                                     |
| Check a fix after the merge       | `/dev-factory:validate TASK-12` (needs a telemetry MCP server)                                            |
| Run one scheduled pass            | `dev-factory tick` or `/dev-factory:tick`                                                                 |
| Switch the schedule on or off     | `/dev-factory:scheduler on\|off\|status` or `dev-factory scheduler on\|off\|status`                       |
| Ask for changes                   | Submit a **Request changes** review on the PR, or comment `/dev-factory fix <what to change>` on the task |
| Unblock                           | Answer the factory's comment, then remove the `factory-blocked` label                                     |
| Keep a task out of the queue      | Remove `tasks.label` or add `factory-blocked`                                                             |
| Let the scheduler merge PRs       | `dev-factory settings set autoMerge.enabled true --project`, see [Auto-merge](#auto-merge)                |

### Tick or inline?

|             | Tick (unattended)                                                                                            | Inline (your session)                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Started by  | a scheduler every `scheduler.intervalMinutes`, or `dev-factory tick`                                         | you typing a command                                  |
| Which tasks | every `ready` task in queue order, up to the caps                                                            | the one you name (`build`), or none (`quick`)         |
| Permissions | `settings.factory.json` plus what you enabled; sandboxed, no prompts, a budget cap                           | your own                                              |
| Login       | `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`                                                          | your normal login                                     |
| Idle cost   | none: a script checks the task source first and starts nothing when there is no work                         | not applicable                                        |
| Also does   | resumes orphaned tasks, advances `inReview` tasks after approval, validates merged bugs, weekly improve scan | fixes review feedback on a PR you name (`quick --pr`) |

Both dispatch the same agents with the same guards.

### Choosing the base branch

Every run builds on a branch and opens its PR into it. The base is the first of: `--base <branch>`, a `Base branch: <branch>` line in the task, `git.baseBranch`, the repository's default branch. The worktree is cut from `origin/<base>`. A base must be on `origin` and your local copy must not be ahead of it, because the factory never pushes a base branch. When a base cannot be used it says why and stops (a scheduled pass blocks the task).

### Stacked PRs

Off by default (`tasks.unblockOnPr`). Without it a task waits in `ready` until every blocker is merged and `done`, which means each PR has to be merged (by a person, or by [Auto-merge](#auto-merge)) before the next can start. With it on, a task whose blockers are not `done` but are in `inReview` (or `reviewed`) with an open PR on `origin` is built on the blocker's branch, and its draft PR targets that branch.

**Which tasks stack.** Every blocker must be `done`, or in review with an open PR whose branch is on `origin` (a fork's branch is not). A blocker still `ready` or `inProgress`, with no PR, or whose PR is closed keeps the task in `ready`. The task must also depend on the blocker's code: its description has a `Blocked by:` line naming the blocker, or mentions a file the blocker's PR changes. A blocker that only orders the work (a native link, nothing shared) does not stack. A `Base branch:` line naming the blocker's branch is an explicit choice and skips that check.

**Which base.** No unmerged blocker: `git.baseBranch` as before. One: that blocker's branch. Several: the one whose branch contains the others (a chain: `B` is stacked on `A`, the task is blocked by both, so it stacks on `B`). Blockers that are independent siblings: the task waits (it is skipped, not blocked) until one of them merges and the rest form a chain with it. This is a decision for the people who run the factory, taken as the safe default, and the alternative is open: building on a temporary integration branch that merges the siblings, which this version does not do because it would be a branch no person reviewed. A stack is at most `caps.maxStackDepth` PRs deep, the new PR included, and every stacked PR counts against `caps.maxOpenPrs`.

**What the run does.** The worktree is cut from `origin/<blocker branch>`, `run.json` records `base` as that branch (so `bin/qa.mjs` measures the diff, review and the size label against it and only the task's own commits are judged) and a `stack` entry with the blocker's PR. The draft PR targets the blocker's branch and its body starts with `This PR is stacked on PR #N (branch ...)`. That line is how later passes find the stack.

**When the blocker moves.** A pass checks every stacked PR's blocker first:

| The blocker's PR | The pass                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| has new commits  | merges them into the dependent branch and pushes it (`scripts/stack.mjs sync`), then QA and review run again before building on            |
| merged           | points the PR at the branch the blocker merged into (`gh pr edit --base`), merges that branch in and pushes (`scripts/stack.mjs retarget`) |
| closed unmerged  | blocks the dependent with the reason `blocker PR #N closed unmerged`                                                                       |

The update is a merge, not a rebase. After a squash merge the blocker's original commits are gone from the target, but the squashed commit holds the same changes, so merging the target into the dependent applies cleanly and the PR diff shrinks to the dependent's own commits. `git rebase --onto` would give the same result but needs a force-push, which the factory never does. A conflict is never resolved by the factory: the merge is aborted and the task is blocked with the file names.

The script pushes the branch itself, with a plain push and never a force-push, because a scheduled pass runs no agent that may `git push`. It first refuses a branch that must not be pushed from here (`main`, `master`, `develop`, `preprod`, `trunk`, `release/*`, the configured `git.baseBranch`, `pr.reviewedOnMergeInto` and `pr.doneOnMergeInto`, a detached HEAD or an unsafe name) before anything is merged or retargeted, and it pushes after a merge, or when a current branch is still ahead of `origin` after an earlier failed push. Its output carries `pushed`. Exit 4 is a conflict (the merge is aborted); exit 5 is a push that failed after the merge, with the error in its output, and the tick blocks the task rather than push by hand. `scripts/stack.mjs` is not in the sandbox's excluded commands: if a scheduled pass shows `gh` failing inside it (no access to the `gh` config), the owner can add `node *stack.mjs*` beside `open-prs.mjs` and `automerge.mjs` in `settings.factory.json`; that has not been reproduced.

**Reviewed and done stay tied to a real merge.** A stacked PR that is merged into its blocker's branch is not `reviewed` and not `done`, whatever `pr.reviewedOnMergeInto` is: nothing has reached the base yet. Once the PR is retargeted, or a merge of it reaches `pr.doneOnMergeInto`, the usual rules apply. When both are unset, a person moves a task whose PR was merged into a blocker's branch.

Open design questions: independent sibling blockers (above); whether a long-lived stack should ever be merged bottom-up by the factory (it does not, with one exception: with `autoMerge.enabled` on, a small or labelled stacked PR waits until its blocker PR is merged, is then retargeted onto the real base, and merges from the bottom up, with the merge comment naming it as stacked; otherwise a person merges); and a stack whose middle PR is closed (its dependents block, and a person rewires them).

### Auto-merge

Off by default. With `autoMerge.enabled` on, the scheduled pass merges a finished PR itself, so small changes do not wait for a person. Nothing else about the flow changes: the factory still opens a draft, runs QA and both reviews, and a person can still review anything before it merges.

**The rule.** A PR is eligible when it is **small** or its task carries the **label**, whatever its size.

-   Small: the real added plus deleted lines of the PR, as GitHub counts them, at or below `pr.sizeLabels[autoMerge.maxSize]` (100 with the defaults). The PR's size label is not read, because it is set once when the PR opens and a fix pass can change the diff. A small PR needs no label.
-   Labelled: the task carries `autoMerge.label` (default `auto-merge`, compared without regard to case). It is the engineer's authorisation for a task bigger than small; removing it later stops only a larger PR, never a small one.

A PR that is neither is left for a person, silently.

**The gates.** These are fixed and none of them is a setting. Every one must hold, or the PR is not merged:

-   The PR is open, and its branch is not under `ai-tooling/`: the factory's own changes, including improver and promoter PRs, always go to a person.
-   QA verify and both review steps are clean at the PR's current head commit, and no specialist review step (data, infra, security) was triggered for it.
-   No review asked for changes, and the task is not parked (`tasks.blockedLabel` or `tasks.questionLabel`).
-   With `review.bugbot` on, Bugbot has run at the PR's head (a Bugbot check is there), has no unresolved thread and no check still running. When it has not run yet, or its state cannot be read, the PR waits.
-   A stacked PR waits until its blocker PR is merged, so it never lands on the blocker's branch; the tick then retargets it onto the real base as usual. Even after the blocker merged it keeps waiting while its base is still the blocker's branch (it compares its base with the branch the blocker merged into), so it is never merged before the retarget. A blocker closed without merging blocks the task (see [Stacked PRs](#stacked-prs)).
-   GitHub reports the merge state `CLEAN`. That is what makes branch protection, required checks and required approvals count: a PR that still needs an approval is `BLOCKED` and waits until a person approves it, because the factory never approves. A repository that requires an approval therefore never merges a PR a person has not approved.
-   The branch has no conflicts (merge state `DIRTY` is refused with "the branch has conflicts"), and a person has not turned the PR back into a draft for the head that was marked ready.
-   The PR is not empty.
-   With `autoMerge.allowDecisions` off (the default), the PR carries no decision an agent made without a person: neither a "Decisions made without a person" section in its body nor a decision in the run's `<worktree>/.dev-factory/run.json` (`decisions`), so a body that lost the section is still caught. The refusal reads "carries decisions made without a person (autoMerge.allowDecisions is off)". A decision is a guess about what the person wanted, so by default a person reads it before it merges.

A stacked PR is allowed, because blocking it would defeat the setting; it only waits for its blocker, as above. With `autoMerge.allowDecisions` on, a PR with decisions is allowed too. Nobody read those before the merge, so the merge comment names each one.

A task whose worktree and QA record were cleaned up cannot show that QA passed at the head, so it is refused (the comment reads "QA has not passed") and a person merges it.

**What it runs.** `node "${CLAUDE_PLUGIN_ROOT}/scripts/automerge.mjs" run --pr <N> --key <KEY> --worktree <dir> --labels-file <file>`, which the tick calls for each task in review while `autoMerge.enabled` is on. The command runs outside the sandbox, so no text from the tracker is pasted into it: the tick writes the task's labels to `<file>`, one per line (an empty file for none), the key must be a plain task key and the worktree an existing directory, or the run fails. A PR that is neither small nor labelled is answered `off` straight after it is read, before QA or GitHub is asked anything more. It prints one JSON line, `{action, via, pr, head, lines, reasons, notes}`, and exits `0` for `ready` and `merged` (so read `action`), `10` for `wait`, `11` for `refused`, `12` for `off` and `21` for `failed`. It makes at most one write per run, never passes `--admin` or `--auto`, and pins the merge to the commit it checked (`--match-head-commit`), so a push that lands in between makes the merge fail instead of merging unchecked code. `autoMerge.method` picks `squash`, `merge` or `rebase`.

**Two passes.** The factory opens draft PRs, and GitHub never reports a draft as `CLEAN`. The first pass that finds an eligible draft marks it ready for review and comments `[dev-factory] phase: auto-merge ready head=<sha>` for people to read. The script keeps its own record of that head in `<worktree>/.dev-factory/automerge.json`, written only after `gh pr ready` succeeded; the comment is never read back, because anyone who can comment on the task could write one. The next pass (5 minutes later by default) merges it once GitHub says `CLEAN`, and comments `[dev-factory] phase: auto-merged pr=<url> head=<sha> lines=<n> via=<small|label>` with a line for each note. A refusal is commented once as `[dev-factory] phase: auto-merge skipped: <reasons>`, and again only when the reasons change. Marking a PR ready can start checks that do not run on a draft, so the PR sits ready for one pass before it can merge.

**Turn it on.** `dev-factory settings set autoMerge.enabled true --project` (or `--user` for every project), and for a task bigger than small add the label `auto-merge` to it. A ticket cannot change this setting, so the switch is the owner's.

**Stop it.** Any one of these: turn `autoMerge.enabled` off; add `tasks.blockedLabel` to the task; turn the PR back into a draft (a person's draft is respected for the same head only: the PR is not marked ready again for the head the script marked ready, but a new commit, for example from a `dev-factory fix` pass, is marked ready and merged again). To stop it for good, add the blocked label. Removing the label stops a larger PR but not a small one.

**Limits.**

-   Several PRs merged in one pass are each checked against the base as it was before the previous merge, so two small PRs can both merge with no check of the two together.
-   Some waits are silent and never end on their own: `BEHIND` when the repository requires branches to be up to date (nothing updates the branch), `HAS_HOOKS`, a stacked PR whose blocker a person never merges, and `review.bugbot` on for a repository where Bugbot never posts a check. A person merges those, or changes the setting.
-   With a merge queue, `gh pr merge` only queues the PR, but the result still reads `merged`.
-   If the worktree is recreated, the record of the readied head is lost, and a PR a person turned back into a draft is marked ready once more.

**Who can merge.** `gh pr merge` and `gh pr ready` stay refused to every agent of a run, and so does `automerge.mjs`; only the scheduled pass runs it. Because the sandbox lets a `node` command naming `automerge.mjs` out (it needs `gh` and its credentials), an agent's `node`, `npx`, `bun` or similar command with that name anywhere in it is refused too. A builder, reviewer, debugger, researcher, improver or promoter can therefore never merge, whatever a task or a PR body says.

### `/dev-factory:quick`

Runs the whole flow (worktree, environment, test-first build, QA walk, two reviews) for work with no task. A description starts a new change on `<type>/<tasks.placeholderKey>-<slug>`; `--pr <number>` fixes the open review threads and change requests of an existing PR and pushes to its branch (it asks first when the PR is someone else's). It never posts, resolves threads, marks ready or merges; at the end it offers one summary comment, scrubbed first. A change too big for one slice is sent to `/dev-factory:plan`.

## Preparation, debugging and the preflight

-   At claim the pass runs `qa.mjs ticket lint` on the description. A task with no acceptance criteria is blocked with `needs acceptance criteria` instead of being built on guesses.
-   A task labelled `needs-research`, or with a `Research:` block, first goes to `factory-researcher` (read-only, at most 3 hops), which writes `docs/plans/<KEY>/research.md`.
-   A bug, or a task linking a Sentry issue or a log query, first goes to `factory-debugger` (triage): it reproduces, finds the root cause and records it with `qa.mjs debug`. The builder starts from that record, and the stop gate refuses `build.done` on a bug without one. When the builder exhausts its fix budget the debugger runs again (unstick) with fresh context; a repeated fingerprint or a spent budget blocks the task. Telemetry is used when its MCP server is enabled and is read-only (see [Telemetry](#telemetry-read-only)).
-   The stop gate holds a builder to its hand-off. It accepts `build.done` only when the tree is committed, QA passed at HEAD (or the change is recorded as not applicable), the commits carry no agent attribution while `git.agentAttribution` is off (as ship requires), a bug has a recorded root cause and the file names the QA head or HEAD, so a premature hand-off does not cost review rounds. A refused `build.done` is moved to `build.refused`, and every wait for a build (the scheduled pass, `/dev-factory:build`, `/dev-factory:quick`) counts `build.done` only once `qa.mjs build-ready`, the same check, exits 0, with `blocked.json` winning when both exist; so review never starts on a hand-off the gate refused. A check that itself fails (git unreadable, a corrupt QA run file, `qa.mjs` not loading) refuses rather than accepts. The hook has 15 seconds (`hooks/hooks.json`); on a repository where the check takes longer the builder is let go, but the waits run `build-ready` themselves, so the file is still not taken as a hand-off and the run is treated as stalled. After `DF_STOP_GATE_MAX` refusals (six) it lets the run go but writes `blocked.json` naming what was unmet, and the ticket is blocked for a person at once instead of after the stall window. A clean stop clears the refusal count, so one phase's refusals are not charged to the next. That holds for a reviewer too: one that never records its review leaves a block naming the missing record, which the review wait reads first, as every wait does. If any agent returns with no hand-off at all (the gate did not hold it), the scheduled pass checks once with `handoff.mjs check`, re-dispatches it once, and then blocks the task as a factory problem (`returned twice without a hand-off`). An agent whose role is no longer the run's (the scheduler has already moved the run on, for example to the debugger after taking the builder's hand-off) is released at once, without a nudge, so it cannot be held to, or leave a block for, a run that is not its own. `qa.mjs start` refuses a run once the ticket's runs that found a failure (closed as a fail, or left open with a failed case after a fix) pass `caps.maxQaFixAttempts`, and the builder blocks the ticket with `QA fix budget spent`. The count is per worktree: a person grants more attempts by raising `caps.maxQaFixAttempts` or by clearing the ticket's old runs in `.dev-factory/qa/`.
-   A session killed mid-build leaves a task `inProgress`. The pass resumes any labelled task quiet for `caps.stallMinutes`, at most `caps.maxResumes` times, then blocks it. A resume of a task left by a pass that its budget stopped (`run-record.mjs budget-stop`, the session's `subtype` `error_max_budget_usd`) while more than one task had an agent running (the pass record's `inFlight`) says `(budget)` in its comment and is not counted: one budget covers every task of a pass, so the stop was not the task's. With one task in flight, or no count in the record, the stop was the task's own and counts. Every resume, `(budget)` ones included, counts toward a second limit of twice `caps.maxResumes`, so no task is resumed forever.
-   `tick.sh` first runs `scripts/frontier.mjs check`, which asks the task source from a script whether a paid session has anything to do: a claimable task, an orphaned one, or an `inReview` PR that is approved, merged, has a fresh change request or (with `pr.keepUpToDate`) conflicts with its base. A conflict is remembered with the PR's head, so one that a pass could not settle is not tried again until the head moves or `caps.frontierRepeatHours` passes. Exit 20 logs "nothing to do". A missing token or a tracker or `gh` failure logs why and starts nothing. One task's PR that cannot be read is skipped instead: the rest are still decided, and the reason ends with `1 PR unreadable (<KEY>)`. `DF_PREFLIGHT=off` skips the check. An unchanged frontier is not dispatched again for `caps.frontierRepeatHours`.

## Environments

`environment.type` decides what `scripts/e2e-env.sh` does:

-   **`none`** (default): there is no environment to start. Tests run on the host with the repository's own commands; `up` only records that.
-   **`compose`**: an isolated docker compose project named `df-<key>`. It builds and starts `environment.composeFile`, runs each `environment.setup` command inside `environment.service` (as `environment.user` if set, or the entry's own `user`), populates `environment.submodules` from your main checkout, and then `verify` checks that services are healthy, `environment.processCheck` exits 0 and `environment.pingUrl` answers from inside the service. `up` waits for the ping and then the process check, until `environment.readyTimeout`. A start that fails writes `.dev-factory/env-failure.json` (`{step, exitCode, reason, tail}`: the phase that failed, such as `build`, `setup 2` or `process check`, its exit code, the one-line reason and the last 30 lines of its output) before the stack is torn down, and logs what the exit code means (137 killed, likely out of memory; 143 terminated; 130 interrupted), the step's last lines and `compose ps -a`; a start that succeeds removes an old record. The pass compares the step and reason of two failures to tell a repeated one from a new one. The ping inside the service gives up after 30 seconds (`curl --max-time 30`).

| Command                                                                | What it does                                                                                                                                              |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2e-env.sh up --key KEY [--ports canonical\|direct\|none] [--device]` | Start and verify. Exit 75 means a cap or the ports lock refused it; a later pass retries.                                                                 |
| `e2e-env.sh verify`                                                    | Re-check the contract.                                                                                                                                    |
| `e2e-env.sh down`                                                      | Remove the project and its volumes.                                                                                                                       |
| `e2e-env.sh sweep`                                                     | Remove `df-*` projects that no live owner file claims, unless their labelled owner is alive or their worktree changed in the last 3 hours. Safe any time. |

### Remote QA

`e2e-env.sh up --worktree DIR --key KEY --remote ENV [--account NAME] [--device]` starts nothing. It checks that the address in `environments.ENV.remote.url` answers (anything below HTTP 500: a login page or a 401 means the service is there), and records `mode: remote` in `.dev-factory/env.json` with the **names** of the variables that hold the QA account, `DF_REMOTE_<ENV>_<ACCOUNT>_USER` and `_PASSWORD` (upper case, `-` becomes `_`), which the owner sets in `~/.dev-factory/.env.local`. The values are never written or printed. The recorded password variable is also listed in `secretEnv`, so evidence kept for the run is redacted of it, and the recorded host is one `qa.mjs probe` may reach. `down` only forgets the record (and stops Metro with `--device`); `verify` pings the address again. A ticket selects it with a `Remote-QA: staging (account: reviewer)` line. Configure it:

```json
{
	"environments": {
		"staging": { "remote": { "url": "https://staging.example.com", "accounts": ["reviewer", "admin"], "defaultAccount": "reviewer" } }
	}
}
```

`dev-factory doctor` checks that each account's two variables are set. Remote QA is meant for a QA account on a deployed environment that people expect tests to use; the factory never creates, changes or deletes accounts there.

`up` is idempotent: a resumed ticket finds its stack healthy and takes it over again. A stack started with fewer ports than the run needs is not reused: the modes are ordered isolated, direct, canonical, device, and a recorded stack that is weaker than the one asked for is taken down and replaced, so a browser or device ticket is never left without ports or a simulator. Setup steps are read by index and run with no standard input, so every step runs (`exec -T` reads standard input and used to swallow the steps after the first).

A second pass over the same ticket does not fail on the worktree it finds. `worktree.mjs add` reuses one whose commits are pushed (and clears the stale `blocked.json` and `*.done` markers, so an answered question does not stop the builder at once), makes an empty one again after saving its uncommitted diff under `~/.dev-factory/backups/`, and refuses real unpushed work with exit 3 and "nothing was changed". This is why a builder pushes its ticket branch before it writes `blocked.json` (the guard allows a plain push of that branch in every phase): the pass that follows a person's answer can then reuse the worktree. Your `dev-factory.config.json` and `dev-factory.qa.yaml`, when the branch does not track them, are copied in and kept out of git.

Isolated mode (`--ports none`) publishes no host ports so several worktrees can coexist, but a host browser cannot reach it; web QA needs `--ports canonical`, which the pass uses whenever `caps.maxConcurrent` is 1 and which takes a machine-wide lock (`environment.webBaseUrl` is recorded in `env.json`), or `--ports direct`, which the pass uses for a web ticket when `caps.maxConcurrent` is above 1. `--device` alone implies canonical ports (with `--ports direct` it uses the stack's own address instead, see below) and, when `mobile.appDir` is set, boots a simulator and starts the app's dev server (`scripts/mobile-env.sh`). Run state lives in `.dev-factory/` inside each worktree (gitignored); machine state in `~/.dev-factory/`.

Direct ports (`--ports direct`) let a host browser reach a stack that publishes nothing, so web tickets need no machine-wide lock. The compose override strips the published ports as in isolated mode, and the host reaches the stack at its own address: `environment.webBaseUrl` with its host replaced by `environment.directHost` (`{service}.{project}.orb.local` by default, the name OrbStack gives each container; the scheme and any port of `webBaseUrl` are kept). `up` needs `environment.webBaseUrl` (an http(s) address), records the direct address as `webBaseUrl` in `env.json`, so QA opens it instead of the canonical one, and, once the ping inside the service passes, probes that address from this machine. The probe checks reachability only: any HTTP answer below 500 counts (a login redirect, a 401 or a 404 all show the engine routes to the stack), while no connection or a 5xx does not. `environment.pingUrl` is not used on the host; it stays the readiness check inside the service. `verify` works the address out again from the settings and the recorded project, never from an address read back from `env.json`, and probes it once. `{service}` in `environment.directHost` is `environment.service`: when the web is served by another service, or the service name is not a valid host label (an `_` is not), put that service's name in `environment.directHost` instead (`web.{project}.orb.local`). A `directHost` without `{project}` gives every stack the same address, so it must not be used with more than one stack up at a time. There is no lock, so any number of direct stacks can be up at once, still counted against `DF_MAX_STACKS`. If the address gives no answer below 500 within `environment.readyTimeout`, `up` tears the stack down and exits 1, saying whether it never connected (the engine did not make the stack reachable) or answered with a 5xx: that is an ordinary environment failure, with no fallback to `canonical`, because the fallback would take the machine-wide lock the mode exists to avoid. Taking a direct or isolated stack down never releases the ports lock; only a canonical or device stack releases it. The reuse order is isolated, direct, canonical, device.

`--ports direct --device` starts the same stack for a simulator or an emulator, with no lock: `env.json` records mode `device` and ports `direct`. An iOS simulator and this Mac resolve the name `environment.directHost` makes; an Android emulator's DNS cannot see it, so `up` also reads the IP address of the `environment.service` container (`docker inspect`), probes it the same way, and records it as `directIp` and `directIpUrl` (`environment.webBaseUrl` with the IP as its host, scheme, port and path kept) next to `webBaseUrl`, and puts both hosts in `hosts` so `qa.mjs probe` may reach either. A start fails, tearing the stack down, when the name or the IP gives no answer below 500 or the container has no IP; `verify` works the IP out again and probes it as well. The mobile lane then picks the address for its platform: the name for iOS, the IP for Android, available as `{apiBaseUrl}` in `mobile.start`, `mobile.build` and `mobile.androidBuild` (an Expo app takes its API address from the dev server's environment, so put `{apiBaseUrl}` in `mobile.start`) and recorded as `device.apiBaseUrl`. On a canonical stack `{apiBaseUrl}` is empty. The lane reads the address from `env.json`, which a run can write, and puts it in shell commands, so it refuses anything that is not a plain http(s) address. A device stack is reused only when its ports are the kind the run asks for: a canonical device stack is replaced for a direct device run and the other way round, and a direct device stack takes the ports lock neither on a start nor on a reuse and does not release another stack's on `down`. The IP stays the same across `down` and `up` of the same compose project on OrbStack, but it is read again on every start.

An app that is built or started with its own address, or its API's, in it (a web app whose API URL is `http://127.0.0.1:1337`, an API that allows only some origins) has the wrong address on a stack that publishes nothing: the browser would call a port that is not there on this machine, or another copy of the app. `environment.directEnv` is for that. On a `--ports direct` start (with or without `--device`) each entry becomes a variable of `environment.service` in the compose override, which wins over the compose file's own value, with `{host}` and `{origin}` filled in from the direct address, for example `{"REACT_APP_API_ENDPOINT": "http://{host}:1337", "CORS_ORIGIN": "{origin}"}` for a service that serves the web on 3000 and the API on 1337 (an engine such as OrbStack reaches every port the container listens on at that host). Values are written as text: `$` is doubled so compose does not interpolate it, and `\` and `"` are escaped. A setting that is not a map of names (letters, digits and `_`) to text is refused before anything is written, and `dev-factory doctor` reports it. A canonical or isolated start writes nothing, so the compose file's own values apply there.

Two things are not settled yet. The spike in [the concurrent-environments design](superpowers/specs/2026-11-19-concurrent-task-environments-design.md) found on OrbStack that the Mac and an iOS simulator reach the name and an Android emulator reaches only the container IP; an engine that names containers differently needs its own `environment.directHost`, and one whose containers have no address the host can reach cannot use direct ports. The pass dispatches up to `caps.maxConcurrent` tasks at once, each agent bound to its own run (see [Run binding](#run-binding)); above 1, `environment.ports` `auto` picks direct ports even on an engine that does not name containers, and `e2e-env.sh up` then logs a warning that names `environment.directHost` (direct ports on Docker Desktop are unverified), unless `environment.directHost` was already changed from the OrbStack naming. Clean-up already leaves the canonical ports alone for a run recorded as `none` or `direct`: such a stack publishes no host port, so with takeover on, its clean-up does not stop what holds the compose file's ports or the web address's port. `direct` on its own is safe with `maxConcurrent` 1, for a single stack.

A canonical-ports start first checks that the compose file's published host ports are free and refuses with exit 75 and the port numbers (and the process holding them, when `lsof` can tell) before building anything, so your own copy of the stack running on the same ports is reported in seconds rather than after a long build. Other settings: `environment.readyTimeout` (seconds to wait for a fresh stack, default 900; the first start installs dependencies, so raise it, or set `DF_READY_TIMEOUT`), and `environment.preCommit` (a command to run inside the container before each commit, for repositories whose commit hook needs the container's tools: the builder runs it, then commits with `git commit -n`; unset means commit normally and let the hooks run). The isolated environments need Docker Compose 2.24 or newer; `dev-factory doctor` checks. Any engine that provides the `docker` and `docker compose` commands works (Docker Desktop, OrbStack), and the doctor reports which one is active (`docker reachable (context <name>)`), or says to start one when the daemon does not answer.

Every service of the compose override carries two labels, `dev-factory.owner` (the pid that started it: the scheduled pass, or the calling shell of a hand run) and `dev-factory.worktree` (its worktree). The sweep reads them from the containers themselves, so it keeps a stack whose labelled owner is still alive or whose worktree's `.dev-factory/run.json` changed within `DF_SWEEP_SPARE_MINUTES`, even when the sweep runs from another state folder than the one that started it (the live-file check only sees its own). A resumed ticket reuses its stack without rewriting the labels, so after a resume the worktree check is what protects it from such a sweep. A stack started before the labels existed has none, and is swept by the live-file rule as before.

### Clean-up after every run

A finished run leaves nothing running, whatever its outcome (shipped, blocked or abandoned). The scheduled pass, `/dev-factory:build` and `/dev-factory:quick` end with `dev-factory cleanup --worktree <worktree>`, which:

-   runs `e2e-env.sh down` for the ticket's stack and `mobile-env.sh down` for its dev server;
-   shuts the simulator down again when the run booted it (a simulator you already had open stays open);
-   closes leftover Playwright browsers and Maestro sessions (never the MCP servers themselves);
-   removes the machine-wide ports lock when its owner is gone, and the walk lock of the shared browser when its owner is gone or, with `--worktree`, when the run's own key holds it (another key's lock whose owner still runs stays, even with takeover), and sweeps `df-*` projects with no live owner.

It prints JSON: `done` lists what it stopped, `left` lists what it found and did not touch, with the reason. By default it touches only what the run started.

Set `DF_TAKEOVER=1` in `~/.dev-factory/.env.local` (or export it for one run) when the machine is dedicated to the factory and you want a run to clear its own way: before a canonical-ports start it stops whatever process or container holds the stack's ports (instead of refusing with exit 75), and at the end it also stops those holding `cleanup.ports`, the dev server's port and any browser or Maestro session. The sandbox then lets `kill`, `pkill`, `killall`, `lsof`, `ps` and `pgrep` run, and the guard lets a builder use them and `docker stop`/`rm`/`kill` and `xcrun simctl shutdown` directly.

Takeover never reaches the shell, Claude, the terminal, launchd, window-server or other system processes, the parent of the run, `kill` of pid 0, 1 or -1, `docker prune`, mass `docker stop $(docker ps -q)` forms, `simctl erase` or `delete`, or the factory's own scheduler job. Agents cannot switch it on. It is read from the environment alone (`scripts/takeover.mjs`): there is no `--takeover` flag (`cleanup.mjs` refuses it), no config key, and the shell guard refuses any command inside a run that writes the name `DF_TAKEOVER` however it is spelled (quoted in pieces, in a brace list, built from other variables, through `${!x}`, a nameref or `printf -v`). `dev-factory doctor` warns while it is on.

What takeover stopped can be given back. `cleanup.mjs` records the containers and processes it stopped in `~/.dev-factory/takeover-stopped.json`, and `dev-factory cleanup --restore` starts those containers again and lists the processes (a stopped process cannot be restarted from here). A container that will not start stays on the list. The web address frees a port only when it is this machine (`localhost`, `127.0.0.1`, `::1`, `*.local`, `*.localhost`, `*.test`), never the port of a deployed host, and a ports lock with no owner file counts as abandoned.

## QA evidence

`dev-factory qa` is the only thing that can mark a case as passed.

| Command                                                                                  | Purpose                                                                           |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `start --key KEY --profile web\|mobile\|service`                                         | Bind a run to the current commit; refuses a dirty tree                            |
| `record --run N --case SLUG --status pass\|fail --assertion TEXT --screenshot FILE`      | Record one walked case (also `--video`, `--log`, `--kind worker --evidence-file`) |
| `probe --run N --case SLUG --url URL [--method M] [--header 'N: v'] [--expect-status S]` | Send an API request and keep the answer as evidence                               |
| `done --run N`                                                                           | Close the run and compute the verdict                                             |
| `mark-na --key KEY --profile P --reason TEXT`                                            | Declare that nothing here changes behaviour, verified against the diff            |
| `review record --axis spec\|standards --head SHA --summary TEXT --findings JSON`         | Record one review step; step 2 needs a clean step 1                               |
| `review status [--head SHA]`                                                             | Show the steps and whether the commit is clean                                    |
| `verify --head SHA --run N [--require-review true]` (or `--key KEY`)                     | Confirm a passing result for exactly this commit                                  |
| `build-ready --worktree DIR`                                                             | Exit 0 only when `build.done` is a hand-off the stop gate accepts                 |
| `ticket lint\|base\|blocked-by --file F`                                                 | Check a task description, read its base branch or blockers                        |

Cases are scratch work, never committed: the builder writes them in your repository under `.devfactory/qa/cases/<KEY>/`, a folder that ignores itself (a repository that still keeps committed cases under `.factory/qa/cases/<KEY>/` is read as before while the new folder holds nothing for the key). The file name says what kind they are: `<slug>.spec.ts` (Playwright) and `<slug>.yaml` (Maestro) are **ui** cases, `<slug>.api.md` an **api** case (a request and the answer it must get) and `<slug>.worker.md` a **worker** case (a job and what it must have done). One run covers every case of the ticket and `caseSummary` counts them per kind. A pass needs an assertion that describes this walk and evidence of the case's own kind: a fresh screenshot at this commit for a ui case; a probe that got the expected answer (or a screenshot) for an api case; the worker's own output (`--kind worker --evidence-file`, at least 32 characters) or a screenshot for a worker case. `--video` (MP4, MOV or WebM by its first bytes, at least 1 KB) and `--log` (the newest 8 KB) are support: a video or a log alone never passes a case.

`mark-na` is for changes that cannot alter behaviour. It is accepted only when **every** changed file matches the profile's `noBehaviourGlobs` (documentation, tests, snapshots, QA cases, formatting rules; a profile without the list uses its `nonUiGlobs`) and the reason has at least 8 characters. A backend or worker file used to pass because it is not a UI file; it now needs a `service` run. `uiGlobs` still say which paths are a screen. A repository's own `.devfactory/qa.yaml` (or the old `dev-factory.qa.yaml`) replaces the profiles, `service` included.

`qa.mjs probe` sends the request itself, to this machine or to a host `.dev-factory/env.json` names (`hosts`, `webBaseUrl`, `apiBaseUrl`, `remote.url`), never following a redirect. It refuses credentials in the URL, a line break or NUL in a header and a body over 64 KB; it reads at most 64 KB of the answer, keeps 4 KB of it, times out at 15 seconds, stores the **names** of the request headers and the query parameters and not their values, and keeps request values out of its error messages. Anything kept as evidence (a probe body, a log tail, worker output) is **redacted, not refused**: each finding becomes `[redacted:<rule>]`, overlapping findings are merged, and the values of the environment variables `.dev-factory/env.json` lists in `secretEnv` are removed literally. Redaction works line by line, so it cannot catch a secret split across lines (the body of a PEM private key, a value a log formatter wrapped) or a value that looks like nothing (`"password": "hunter2"` in JSON): keep such output out of evidence, or name the variable in `secretEnv`.

A verdict is about the ticket's own change against its base, so it survives the base being merged into the branch: `verify` and `review status` accept a QA run, a not-applicable record or a review made earlier on the same branch while the diff against the base is unchanged (compared as zero-context hunks, so line numbers the merge shifted do not matter) and report `carriedFrom`. Any change to the ticket's own diff, or a merge that alters it, ends the carry. A failed run is never carried. Because cases are not in git, `start` records a sha256 for every case file of the ticket (`caseDigests` in the run), and `done` and `verify` compute them again: a case that was changed, added or removed since the run started fails with `cases_changed` and the paths, so a run cannot outlive its cases (a run written before this was recorded has none and verifies as it did). Files the environment step rewrites (`mobile.nativeInputs`, `environment.buildFiles`) are sealed by content hash once the environment is up, so they do not make the tree dirty; a ticket's own edit to one still does.

## Rules and their reasons

-   The debugger and researcher cannot edit code; the improver cannot edit what enforces the factory's own limits.
-   The builder has no task-tracker or GitHub write tools. The scheduled pass is the only holder of them, so a task cannot approve itself.
-   No agent of a run can merge or mark a PR ready: the shell guard refuses `gh pr merge`, `gh pr ready` and `scripts/automerge.mjs` to the builder, reviewer, debugger, researcher, improver and promoter, whatever the spelling. Only the scheduled pass runs `automerge.mjs`, and only when the owner turned `autoMerge.enabled` on; it never passes `--admin` or `--auto`, never takes an `ai-tooling/` branch, and merges only the commit it checked.
-   Commits and PRs are always the person's own. While `git.agentAttribution` is `false` (the default) the shell guard refuses `Co-Authored-By`, `--author`, identity set through `git config` or `GIT_AUTHOR_*`, and "generated with" text in a commit or PR; `qa.mjs verify` refuses a branch with an agent as author, committer or co-author; the scheduled pass runs with Claude Code's own commit and PR attribution switched off. In your own interactive sessions set `"attribution": {"commit": "", "pr": ""}` in your Claude Code settings so Claude Code adds none either.
-   Only the task's own branch may be pushed, never forced. The shell guard reads git past global options, wrappers and `sh -c` or `$(...)` payloads, and treats `gh api` with a body field as a write.
-   When the environment is a container, dependencies are installed and tests run inside it, never on the host.
-   Inside a run, the installed plugin (and a vendored `dev-factory/`), `.claude/`, `.github/`, the local task files in `.factory/tasks/`, other tasks' QA cases, run state, and QA and review records cannot be edited by a task, by tool or by shell. Review records can only be written by `qa.mjs review record`, which refuses anyone whose `run.json` role is not that axis's reviewer; debug rounds likewise need the debugger role. The scheduler's own session is held to the same rule during a scheduled pass, so it records a run's `run.json` with `run-context.mjs write` (creates the file or merges fields into it); a factory agent may not run that command.
-   The factory agents cannot write the task tracker (`gh issue` writes and `tasks.mjs` writes are refused to them); only the scheduler pass and your own commands do.
-   The factory agents cannot change your settings, secrets, servers or plugins through the factory's own commands: inside a run the shell guard lets through only the reading forms, `config get|agent|validate`, `settings list`, `migrate` without `--apply`, `mcp list|recommend|doctor|secrets|allow`, `plugins list` and `install` without `--apply`, and refuses `cloud`, whether written as `dev-factory <command>`, `node <plugin>/scripts/<script>` or `node <plugin>/scripts/cli.mjs <command>`, quoted or inside `bash -c`. A script of the same name that belongs to the repository (a `config.mjs` outside a `scripts` folder, or in a `scripts` folder whose root holds no `bin/qa.mjs` and no plugin manifest) is not the factory's and is not judged by this rule.
-   Edits under a vendored `dev-factory/` are always checked against the vocabulary lint.
-   A run changes its worktree, not the machine. The shell guard refuses a command that names the machine state folder (`~/.dev-factory` or `DF_STATE_DIR`), a shell start-up file (`~/.zshrc`, `~/.bash_profile`, `~/.profile` and the others), Claude Code's own settings or the installed plugin unless it only reads (`cat`, `ls`, `grep`, `git log` and the like, or running one of the plugin's own scripts). Paths are judged as the shell will build them: `~`, `$HOME`, `${DF_STATE_DIR}`, `..`, quoting, case, brace lists, an option's attached value (`--file=x`, `-ox`), a redirection (`2>>x`), the directory a `cd` moved to (also inside a subshell), and a symlink in the worktree that points there. The edit tool is refused the same places, a `dev-factory.config.json` at any depth, `dev-factory.qa.yaml` at the repository root and any `.claude/settings*.json`. The scheduler's own pass keeps writing its state folder; profiles and the plugin stay protected for it too. Commands that control the container engine (`orb`, `orbctl`, `colima`, `limactl`, `docker desktop`) are refused for every role, because stopping the engine takes down every stack, a live pass's included, and an OrbStack machine sees the Mac's files, so a command run there would get around the path rules; `ssh`, `scp`, `sftp` and `rsync` to OrbStack's machine names (`orb`, `<machine>@orb`, `<name>.orb.local`) are refused for the same reason; `docker` and `docker compose` commands are judged as before.
-   The shell guard judges a command by the words the shell will pass on: a group written without a space (`(git push origin main)`), a quoted command name (`"git" push`, `git pu""sh`) and a quoted sub-command are the commands they are. It also keeps a run away from what plants a program for later: `git config` (except a few display settings), `git remote` changes, a push to an address or with `--repo`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*`, `BASH_ENV`, `LD_PRELOAD` and the like, writes under `.git/hooks` and `.git/config`, `~/.claude/{commands,agents,skills,hooks,CLAUDE.md}`, `~/.gitconfig` and `~/Library/LaunchAgents`, and links into any of them. Credentials (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.config/gh`, `gh auth token`) are not read either. Removing, moving, mounting or linking the home folder, the root, or a folder that holds a protected place is refused, and so is removing `.dev-factory`, `.factory`, `dev-factory` or `.claude` whole. The text of a quoted heredoc (`<<'EOF'`) is data, not commands, unless an interpreter reads it; code on standard input (`python3 - <<EOF`, `node -`) is inline code and refused like `-e`.
-   The guard gives up safely: a command over 64 KB, with more than 400 commands, with a brace list that expands to more than 64 words, with a glob over 256 characters or that takes more than two seconds to judge is refused with "cannot be judged" instead of being let through, as is a command the guard itself fails on. Globs match without backtracking. Env files are found by case (`.ENV`), by glob (`.env.loca?`, `.e*`), by quoting and by brace list; `.env.example` stays readable. `find -fls`, `-fprint` and `-fprintf` are refused because they write files.
-   A command that reaches the task tracker is refused by whatever program makes the request (`curl`, `node -e`, `python`, `git clone`, `gh api`), not only `curl` and `wget`. Commands that only print or search text (`grep`, `cat`, `echo`, `git log`) and the quoted message of a commit or of `gh pr`/`gh issue` text may mention a tracker address; a `$(...)` inside that text is judged as a command of its own. The hosts are `atlassian.net`, `api.notion.com`, `notion.so`, the Jira site and `guard.trackerHosts`; a longer name (`jira.example.evil.test` for `jira.example`) is another host.
-   Nothing is retried on its own after a block. A person decides.

## Telemetry (read-only)

Sentry and Axiom are optional and reachable only by the debugger role. Rules are enforced by `scripts/mcp-guard.mjs` (PreToolUse), not by instruction: tools whose name is a write verb (`update`, `resolve`, `create`, `manage`, ...) are denied, an Axiom query naming a dataset outside `environments.*.axiomDatasets` is denied, and `limit`, `take` and time windows above `telemetry.maxRows` and `telemetry.maxWindowDays` are denied. The guard matches the server whether the plugin or your `.mcp.json` started it. It also matches the claude.ai Sentry and Axiom connectors, but only inside a factory run: in your own sessions a connector is yours and is not touched. The connector's `execute_sentry_tool` is judged by the tool it runs (a call that does not say which tool is refused), with the same row, window and dataset limits applied to that tool's arguments. `telemetry.allowedRoles` narrows who may read inside a run; a role not on the list is refused. Nothing raw is written to files, PR bodies or task comments: `qa.mjs scrub --file F` fails on emails, phone numbers, JWTs, bearer tokens, long hex identifiers and `telemetry.scrubPatterns`.

## Self-improvement

-   Every pass appends a record to `~/.dev-factory/runs/runs.jsonl` and a counts-only comment on the task.
-   Learnings live in the PR body, never as repository files: at most 3 per task, each with a `scope:` path, mandatory after a debug round or a Critical or High finding (`qa.mjs learnings check`). Before a build the pass gives the builder up to five recent learnings that match the task's paths.
-   Promotion: a learning that recurred on two tasks, or that you confirm with `/dev-factory promote` on its PR, becomes one rule line in the `## Learned rules` section of the closest `AGENTS.md` through a draft PR. `CLAUDE.md` and editor rule files stay human-edited.
-   `/dev-factory:improve` (weekly through `improve.sh`, or by hand) clusters recurring causes, files at most `improvement.maxTicketsPerScan` improvement tasks, and opens at most `improvement.maxPrsPerScan` draft PRs for findings through `factory-improver`, each reviewed by the two-step review first. `IMPROVEMENT-PLAN.md` is the prioritised list. Nothing is merged without you. Changing the factory needs a checkout of its source: see [Improving the factory itself](#improving-the-factory-itself).
-   `dev-factory improve --dry-run` runs the improve command told to print the findings and what the scan would file, and to file nothing (the script does not enforce that: no guard sees the flag, so it rests on the instruction). It takes the same lock as a pass (a dry run still talks to the task source and must not overlap one), still runs the doctor and refreshes the factory's generated settings files, does not fetch, ignores the pause switch (a person asked for it by hand), prints the output on the terminal as well as in the log, and says on the terminal why it stopped when the lock is held or the doctor or the settings fail. `dev-factory tick` takes no arguments and `dev-factory improve` only `--dry-run`: anything else exits 2 before anything is read or created, so a mistyped flag never starts a real pass.

### Improving the factory itself

This section is for the owner of the plugin. The factory is installed from the marketplace into Claude's plugin cache, which an improvement never touches, so improvement PRs are made in a checkout of the plugin's own repository. `dev-factory target` (`scripts/factory-target.mjs`, which `/dev-factory:improve` runs first) finds one:

| Mode       | When                                                                                                                                    | Where the improver works                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `self`     | you run `/dev-factory:improve` from inside the plugin's own repository (with `claude --plugin-dir .`)                                   | a worktree of that repository                        |
| `clone`    | `improvement.factoryRepo` (or `DF_FACTORY_REPO`) names a local checkout of the plugin repository, and you run the scan from any project | a worktree of that checkout, PRs go to its `origin`  |
| `vendored` | the plugin is copied into the repository at `dev-factory/`                                                                              | `dev-factory/` in a worktree of that repository      |
| `none`     | the plugin is only installed and no checkout is named                                                                                   | no PRs: findings are filed as improvement tasks only |

#### Two copies, two jobs

As the owner you have the plugin on your machine twice, on purpose:

| Copy                 | Where                                                                               | What it is for                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Installed plugin** | Claude's plugin cache, `~/.claude/plugins/cache/dev-factory/dev-factory/<version>/` | What runs for every project. Read-only: nothing edits it. It changes only when you run `claude plugin update`. |
| **Source checkout**  | a folder you choose, for example `~/code/agentic-dev-factory` (`DF_FACTORY_REPO`)   | Where improvements are made and where your own edits go. A normal git clone of the plugin repository.          |

#### Set it up once

1. **Install the plugin** (the same two commands as the [Quick start](#quick-start)): `claude plugin marketplace add <you>/agentic-dev-factory`, then `claude plugin install dev-factory@dev-factory`.
2. **Clone the source** anywhere you like: `git clone git@github.com:<you>/agentic-dev-factory.git ~/code/agentic-dev-factory`.
3. **Point the factory at the clone**, permanently. Add this line to your shell profile and open a new terminal:
    ```bash
    echo 'export DF_FACTORY_REPO=~/code/agentic-dev-factory' >> ~/.zshrc
    ```
    Or, for one project, set it in that project's `.devfactory/config.json` (`~` is expanded): `{ "improvement": { "factoryRepo": "~/code/agentic-dev-factory" } }`. Claude started from a terminal inherits the variable; if you open Claude from the Dock or an app launcher it may not read your shell profile, so use the config setting instead.
4. **Check it** from inside any project: `dev-factory target` should print `{"mode":"clone","repo":"/Users/you/code/agentic-dev-factory","prefix":""}`. `"mode":"none"` means it cannot find the checkout; the `reason` says why.
5. **Keep the clone current** and clean. Before a scan, run `git -C ~/code/agentic-dev-factory pull --ff-only`. Leave it on `main` with no uncommitted changes, because the improver builds on `origin/main` through its own worktree and never touches your working files.

The evidence comes from the machine you run it on: every pass appends a record to `~/.dev-factory/runs/`, whichever repository it ran in, so a scan on your own machine sees patterns across all your projects. (Runs in GitHub Actions or a cloud session are not on your machine.)

#### How a scan works

1. From any project that uses the factory, run `/dev-factory:improve` (or let the weekly job run it). It runs `dev-factory target` first to find your checkout.
2. It clusters recurring causes from the run records, and files an improvement task for each in **that project's** task source (so the project's tracker shows the factory's own backlog).
3. For each finding that qualifies, up to `improvement.maxPrsPerScan`, it fetches your clone and adds a worktree of it (under `git.worktreeRoot`, beside the project, not inside your clone) on a new `ai-tooling/<KEY>-<slug>` branch cut from the clone's default branch.
4. The `factory-improver` agent writes the failing test first and then the change, and runs the tests, Prettier, the vocabulary lint and `claude plugin validate` on that worktree. Two fresh reviewers then check the commit.
5. It opens a **draft PR on the plugin's own repository** (the clone's `origin`). It never merges, [Auto-merge](#auto-merge) never takes a branch under `ai-tooling/`, and it never touches the installed copy or your clone's working tree.

#### After you merge an improvement

Installed copies update only when the plugin's version changes, so a merge alone reaches nobody:

1. Review the draft PR and merge it into `main`.
2. Bump `version` in `.claude-plugin/plugin.json` and in the marketplace entry in `.claude-plugin/marketplace.json` to the same new number (a test checks they agree), and merge that.
3. On each machine: `claude plugin marketplace update dev-factory`, then `claude plugin update dev-factory@dev-factory`, then restart Claude or run `/reload-plugins`. Scheduled jobs pick up the new version by themselves, because they run the launcher, which finds the newest installed copy.
4. Pull your clone: `git -C ~/code/agentic-dev-factory pull --ff-only`.

#### Working on the plugin by hand

Open Claude inside the clone with the clone itself loaded as the plugin: `cd ~/code/agentic-dev-factory && claude --plugin-dir .`. That copy takes precedence over the installed one for the session, so you can try a change before releasing it. Running `/dev-factory:improve` there is mode `self`.

The improver cannot edit what enforces the factory's own limits (the guards, the stop gate, `qa.mjs`, hooks, base settings, `config.json`, `plugins.json`) or `.github/` and `.claude/`; a finding there stays an improvement task for you. Someone who only installs the plugin gets mode `none` and can still file improvement tasks and promote learnings into their own `AGENTS.md`.

## Layout

| Path                                                                                                       | Purpose                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commands/`                                                                                                | `setup`, `plan`, `build`, `quick`, `tick`, `scheduler`, `status`, `validate`, `improve`, `doctor`                                                                         |
| `agents/`                                                                                                  | `factory-builder`, `-reviewer`, `-debugger`, `-researcher`, `-improver`, `-promoter`                                                                                      |
| `skills/`                                                                                                  | `task-source`, `implement`, `qa`, `review`, `ship`, `environment`, `diagnose`, `telemetry`, `improve`                                                                     |
| `scripts/sources/`                                                                                         | One file per task source (`local`, `github`, `jira`, `notion`) and their shared model                                                                                     |
| `scripts/tasks.mjs`                                                                                        | List, read, create and move tasks for the sources a script can drive                                                                                                      |
| `scripts/automerge.mjs`, `scripts/automerge-lib.mjs`                                                       | Auto-merge: the facts and the one write (`automerge.mjs`), and the rule that decides (`automerge-lib.mjs`)                                                                |
| `scripts/stack.mjs`                                                                                        | Stacked PRs: plan a base, write the PR note, merge a moved blocker (rules in `stack-lib.mjs`)                                                                             |
| `scripts/mcp.mjs`, `scripts/mcp-scope.mjs`, `mcp/`                                                         | The optional MCP catalog, the commands that enable it and the planning that applies it to Claude                                                                          |
| `scripts/plugins.mjs`                                                                                      | The companion plugins: which are on at which scope, and `dev-factory plugins sync`                                                                                        |
| `scripts/factory-settings.mjs`                                                                             | Builds the scheduled pass's sandbox and permissions from what is enabled                                                                                                  |
| `hooks/hooks.json`                                                                                         | Shell guard, edit guard, telemetry guard and stop gate (active only inside a factory run), and the session-start step that writes `.devfactory/` from `DF_PROJECT_CONFIG` |
| `scripts/guard-lib.mjs`                                                                                    | The shell and edit guard rules; `guard-paths.mjs` resolves the paths, globs and env files they judge                                                                      |
| `plugins.json`                                                                                             | Plugins the factory relies on and the one it disables                                                                                                                     |
| `scripts/`                                                                                                 | `e2e-env.sh`, `mobile-env.sh`, `cleanup.mjs`, `tick.sh`, `install.sh`, `doctor.sh`, hook scripts                                                                          |
| `scripts/import-env.sh`                                                                                    | Moves the secrets of an older setup into the state folder (`dev-factory import-env`)                                                                                      |
| `scripts/update.mjs`                                                                                       | `dev-factory update`: refresh marketplaces, update every installed copy, prune old cached versions                                                                        |
| `scripts/preflight-alert.mjs`                                                                              | Records the scheduler's last preflight failure and notifies once per distinct reason                                                                                      |
| `scripts/state-env.mjs`                                                                                    | Fills the tracker credentials of hand-run commands from the state folder                                                                                                  |
| `scripts/mobile-platform.mjs`                                                                              | Chooses ios or android for a task                                                                                                                                         |
| `scripts/env-build-files.mjs`                                                                              | Seals the build files an environment rewrites, so they do not dirty the tree                                                                                              |
| `scripts/probe-lib.mjs`, `scripts/coverage-lib.mjs`, `scripts/evidence-lib.mjs`, `scripts/comment-lib.mjs` | The libraries behind `qa.mjs probe`, `coverage.mjs`, `evidence.mjs` and `comment.mjs`                                                                                     |
| `scripts/status-lib.mjs`                                                                                   | The run's one status comment: build, read back, update and the phase history                                                                                              |
| `scripts/progress-lib.mjs`                                                                                 | What a run got done before it was blocked, for the `Done so far` part of a block comment                                                                                  |
| `templates/`                                                                                               | The GitHub Actions workflow `dev-factory cloud init` copies into a repository                                                                                             |
| `bin/qa.mjs`                                                                                               | QA, review, debug, scrub, ticket and learnings CLI                                                                                                                        |
| `qa/profiles.yaml`                                                                                         | Default web and mobile QA profiles                                                                                                                                        |
| `config.json`                                                                                              | Defaults; your `~/.dev-factory/config.json` and the repository's `.devfactory/config.json` merge over them                                                                |
| `settings/options.json`                                                                                    | The option catalogue behind the settings page: group, type and title of every setting                                                                                     |
| `scripts/settings.mjs`, `scripts/settings-lib.mjs`                                                         | The settings page (`dev-factory settings`): the terminal page, `list`, `set`, `reset` and secrets                                                                         |
| `hooks/settings-pane.tsx`, `types/settings-pane.d.ts`, `commands/settings.md`                              | The settings pane inside Claude Code (`/dev-factory-settings`, `/dev-factory:settings`)                                                                                   |
| `scripts/project-dir.mjs`                                                                                  | `.devfactory/` paths, its self-ignoring `.gitignore` and `dev-factory migrate`                                                                                            |
| `settings.factory.json`                                                                                    | Base sandbox and permission settings for scheduled runs                                                                                                                   |
| `launchd/`                                                                                                 | Scheduler templates rendered by `install.sh`                                                                                                                              |
| `test/`                                                                                                    | `node --test test/*.test.mjs` (from the plugin repository root); `hygiene` and `docs` sweep the repository                                                                |
| `CONTRIBUTING.md`                                                                                          | The loop for changing the factory: branch, test first, checks, version                                                                                                    |

Developing the plugin: `claude --plugin-dir .` from this repository, `node --test test/*.test.mjs`, `claude plugin validate .`, `npx prettier@3.2.5 --check "**/*.{md,json,mjs}"`, `bash scripts/lint-vocabulary.sh`. Release by bumping `version` in `.claude-plugin/plugin.json` and the marketplace entry together (a test checks they agree); installed copies update with `claude plugin update`.

Adding a tracker: a new file under `scripts/sources/` that answers `list({ states, staleMinutes })` (and the write methods if scripts can drive it), a case in `scripts/sources/index.mjs`, a block under `sources` in `config.json` with its `states`, and `skills/task-source/<name>.md`. Adding an MCP server: an entry in `mcp/catalog.json`.

## Troubleshooting

| Symptom                                             | What to do                                                                                                                                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config: missing sources.jira.site`                 | `tasks.source` is `jira` but the Jira block is not filled in your `.devfactory/config.json`. Run `/dev-factory:setup`, or `dev-factory settings`.                                                                                                |
| `dev-factory: command not found`                    | It is on PATH only inside Claude's shell. In your terminal run `/dev-factory:setup` once and add `~/.dev-factory/bin` to PATH, or call the launcher by its full path.                                                                            |
| `dev-factory plugin not found` from the launcher    | The plugin is not installed on this machine: `claude plugin install dev-factory@dev-factory`, or set `DF_PLUGIN_DIR` to a clone.                                                                                                                 |
| A scheduled job stopped after a plugin update       | It will not: jobs run the launcher, which picks the newest installed version. Check `~/.dev-factory/logs` or the macOS log and `dev-factory doctor`.                                                                                             |
| `git worktree add` fails in the cloud               | The checkout's parent folder is read-only. Set `git.worktreeRoot` to a writable folder.                                                                                                                                                          |
| Pass exits 75 immediately                           | Another pass holds `tick.lock` in the state folder (`~/.dev-factory`, or `~/.dev-factory/<slug>` for an isolated repository). If none is running, delete the directory. Repositories that keep holding each other back want `install --isolate`. |
| `environment busy, retrying next pass`              | The device lock or the stack cap is held. `dev-factory env sweep` clears stale owners.                                                                                                                                                           |
| `verify FAILED`                                     | A service or check did not pass. Read the message, then `docker compose -p df-<key> logs`.                                                                                                                                                       |
| Port held by another process                        | Something else is running the dev server. Stop it yourself; the factory never kills a process it did not start.                                                                                                                                  |
| Builder says a tool is not allowed                  | MCP tools are named `mcp__<server>__*` when your `.mcp.json` started them and `mcp__plugin_dev-factory_<server>__*` when the plugin did. Check the `system/init` event of `claude -p --output-format stream-json --verbose`.                     |
| Jira or Notion tools fail in unattended passes only | The OAuth login did not survive. Set the API token with `dev-factory settings set secret:JIRA_API_TOKEN` and use the API-token server: `dev-factory mcp enable jira`.                                                                            |
| A UI change is blocked for lack of a browser        | Enable the `playwright` server: `dev-factory mcp enable playwright`.                                                                                                                                                                             |
| Guard blocks a command                              | It is working as designed. Read its message; the allowed route is almost always a container exec or a PR comment.                                                                                                                                |
| Login expired                                       | Run `claude setup-token` again and update `CLAUDE_CODE_OAUTH_TOKEN`.                                                                                                                                                                             |
| `/dev-factory:...` commands are missing             | The session has no plugin loaded. See [Starting a session](#starting-a-session).                                                                                                                                                                 |
| An OAuth server shows "Needs authentication"        | Run `/mcp` and authenticate it. A connection of the same name in claude.ai does not count.                                                                                                                                                       |

## Known limits

-   `qa.mjs` reads its default QA profiles from the plugin (or the repository's `.devfactory/qa.yaml`, then the old `dev-factory.qa.yaml`). QA cases you author go under `.devfactory/qa/cases/<KEY>/` in the worktree and are never committed. The `.dev-factory/` run state is kept out of git by `worktree.mjs`.
-   The plugin is installed from its marketplace and lives in Claude's plugin cache, outside your repository. Only what belongs to your project is written into it: the git-ignored `.devfactory/` (settings, optional `qa.yaml`, scratch QA cases, the generated pass MCP config), `.factory/` (local tasks, committed) and, only after `dev-factory cloud init --routine`, `.mcp.json` and `.claude/settings.json`. The factory's own files are never in your repository, so improvement PRs against the factory need a checkout of its source (see [Improving the factory itself](#improving-the-factory-itself)); without one `/dev-factory:improve` files improvement tasks and still promotes learnings into `AGENTS.md`.
-   The launchd scheduler is macOS only; elsewhere use GitHub Actions, a routine, or run `dev-factory tick` yourself.
-   In the cloud there is no simulator and usually no Docker, so the mobile lane and compose environments need your own runner.
-   Web QA needs a stack the host can reach: canonical ports, which take a machine-wide lock so one task walks a browser at a time, or direct ports, which take none but rely on an address that an engine such as OrbStack gives each container. That a host reaches such an address has been checked on OrbStack only; on any other engine, Docker Desktop included, it is unverified, and `e2e-env.sh up` warns when concurrency picked direct ports there. The pass dispatches up to `caps.maxConcurrent` tasks at once (check your plan's usage limits before raising it), and web walks take turns on the shared browser through the walk lock. See [Environments](#environments) and [Run binding](#run-binding). Dispatch into one worktree at a time.
-   Review is two steps by separate fresh-context sessions with a read-only shell, but the same model family as the builder: a second look, not an independent one.
-   The shell guard reads command strings. It stops mistakes and the ordinary ways round a rule, not an agent that writes and runs its own program. The separation that holds is that the builder has no tracker or GitHub tools, the scheduler holds the credentials, only the scheduler can merge, and only when you turned [Auto-merge](#auto-merge) on, and without it a person reads the diff before merging.
-   Auto-merge checks each PR alone, can wait silently (a branch that must be up to date, a merge queue, a blocker nobody merges) and respects a person's draft only for the same head; its limits are listed in [Auto-merge](#auto-merge).
-   GitHub dependencies are read from `Blocked by:` lines in the issue body, not from GitHub's native issue dependencies.
-   Notion and Jira writes go through their MCP servers, so an unattended pass for those sources needs that server logged in or an API-token alternative.
-   One build per pass by default. Increase `DF_MAX_CONCURRENT` only after checking your plan's usage limits; the pass then builds that many tasks side by side, each agent bound to its own run (see [Run binding](#run-binding) and [Environments](#environments)). The Mac must be awake and online for scheduled passes.
-   The scheduler cannot enforce tracker workflow rules (for example a validator on Jira transitions).
