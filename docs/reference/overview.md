# dev-factory reference: Overview

Part of the [dev-factory reference](../reference.md).

## At a glance

|           |                                                                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In**    | A task: an idea typed to `/dev-factory:quick`, a markdown file, a GitHub issue, a Notion page or a Jira issue, with acceptance criteria.                                                                                                          |
| **Out**   | A draft pull request on its own branch, with the tests that drove it, QA screenshots tied to the exact commit, two independent reviews, and a root-cause note for bugs.                                                                           |
| **Never** | From the builder: merges, approves, marks a PR ready, force-pushes, pushes any branch but the task's own, or writes to your task tracker. A person decides what merges, unless you turn on [Auto-merge](stacking.md#auto-merge) (off by default). |
| **Needs** | Claude Code, git, the GitHub CLI and Node 20. A container engine (Docker Desktop or OrbStack) only if your tests need a container; a tracker and MCP servers only if you want them.                                                               |
| **Runs**  | In your own session (`/dev-factory:build`, `quick`, `plan`) or unattended on a schedule, every 5 minutes by default (`tick`), the same agents either way.                                                                                         |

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

| Needed                                                                                             | Why                                                              | Check                        |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------- |
| Claude Code                                                                                        | runs the commands and agents                                     | `claude --version`           |
| git, and a GitHub remote                                                                           | worktrees, branches, PRs                                         | `git remote -v`              |
| GitHub CLI signed in                                                                               | opens PRs, reads reviews, and is the `github` task source        | `gh auth status`             |
| Node 20 or newer                                                                                   | every script and the tests (`.nvmrc` is honoured when present)   | `node -v`                    |
| Docker or OrbStack (only for `environment.type` `compose`, `idf`, `pio`, `qemu`, `wokwi` or `hil`) | an isolated stack or toolchain container per task                | `docker info`                |
| Xcode simulator and Maestro (only when `mobile.appDir` is set)                                     | the device lane                                                  | `xcrun simctl list runtimes` |
| macOS (only for the launchd scheduler)                                                             | `dev-factory install` renders launchd jobs; the cloud needs none | `uname`                      |

`dev-factory doctor` checks all of this against your actual config and prints the fix for each failure.

## Quick start

Everything below runs from the root of the repository you want the factory to work on. The plugin is installed once per machine, for every project, from its marketplace; nothing is copied into your repository, and what the factory keeps for a project lives in a git-ignored `.devfactory/` folder (see [Configuration](settings.md#configuration)).

**1. Install the plugin once.**

```bash
claude plugin marketplace add Nightwolf001/agentic-dev-factory
claude plugin install dev-factory@dev-factory --scope user
```

(Inside a session: `/plugin marketplace add Nightwolf001/agentic-dev-factory`, then `/plugin install dev-factory@dev-factory`. On Claude Code 2.1.292 or newer one command does both: `claude plugin install dev-factory --marketplace Nightwolf001/agentic-dev-factory --scope user`.) User scope makes the plugin available in every repository, so a second repository needs no install, only its own settings. The plugin declares `superpowers` as a dependency; if it is not installed, `dev-factory doctor` says so and gives the command (`claude plugin install superpowers@claude-plugins-official`). To try a clone without installing, start Claude with `claude --plugin-dir /path/to/agentic-dev-factory`.

Start `claude` in your repository. While the plugin is enabled, `dev-factory` is on the PATH of Claude's shell, and every `/dev-factory:` command is available.

**2. Set up once per repository.** `/dev-factory:setup` looks at the repository and walks you through the choices that matter for a first run: where tasks live, which MCP servers and companion plugins you want (each for all projects, this project, or off, with a recommendation), the secrets they read, whether tests need a container, and which of the repository's own skills under `.claude/skills/` each phase invokes (`repoSkills`, proposed from their descriptions). Every answer is saved through the [settings page](settings.md#settings-page), so you can see and change it later. Every question has a working answer that needs no account. Prefer to do it by hand? One command saves the task source for this project:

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

**5. Review the PR like any other.** Request changes and the next pass fixes them on the same branch; approve and merge when you are happy (or let the scheduler merge the small ones: [Auto-merge](stacking.md#auto-merge)).

**6. When you trust it, let it run.** On a Mac, `dev-factory install --apply --load` schedules `tick` every `scheduler.intervalMinutes` (5 by default); in the cloud use GitHub Actions or a Claude Code routine (see [Unattended passes](scheduling.md#set-up-for-unattended-passes) and [Cloud and Claude environments](cloud.md#cloud-and-claude-environments)).

No tracker at all and just a small change? Skip steps 3 and 4:

```text
/dev-factory:quick "make the arm banner text match the design"
```

`/dev-factory:status` is a safe first command at any point: it only reads.

## How a task flows

1. A task is `ready`: labelled for the factory (`tasks.label`, default `dev-factory`), not parked with `factory-blocked`, and with every blocker `done` (or, with `tasks.unblockOnPr` on, every blocker `done` or in review with an open PR the task can [stack on](stacking.md#stacked-prs)).
2. `/dev-factory:tick` checks the caps, then claims one by setting it `inProgress`. A source that refuses a stale change means two passes cannot claim the same task.
3. A worktree and branch (`<type>/<KEY>-<slug>`) are created, and `scripts/e2e-env.sh up` starts the environment, if the repository has one.
4. The `factory-builder` agent works test-first, then QA walks each case and records it with `bin/qa.mjs`.
5. Two fresh-context reviewers run in order: **spec** (does it do what the task asks, nothing more) and **standards** (does it follow the repository's rules and is it safe). Critical or High findings send the builder back; QA runs again and review restarts, at most `caps.maxFixRounds` times. Triggered `data`, `infra` and `security` steps follow.
6. The builder ships: pushes the branch, opens the draft PR with the evidence attached. The pass then records where the work is on the task (`LINK`): the branch and PR links, the QA verdict and the screenshots, as properties and files in Notion, remote links in Jira, a comment on a GitHub issue, or frontmatter and a copy of the images in the local task files. The pass re-verifies the QA manifest and both review records against the PR head, comments on the task, sets it `inReview`, and tears the environment down.
7. You review the PR. Two optional settings shape what comes next: `pr.reviewedOnMergeInto` / `pr.doneOnMergeInto` say which merge makes a task reviewed and which makes it done (for a develop-then-main flow, `"develop"` and `"main"`), and `review.bugbot` has Bugbot review each push and the factory fix what it finds. A comment starting `dev-factory fix` (no slash needed), followed by what to change, asks for a fix pass on any PR. A change request (not a plain comment) from someone other than the PR author sends the task back for a fix pass; an approval or merge sets it `reviewed`. With `pr.keepUpToDate` on (the default), a PR whose base moved under it until GitHub reports it as conflicting gets a fix pass too: the builder merges the base in (never a rebase, never a force push), settles only mechanical clashes (imports, lockfiles, adjacent edits), runs QA again and the PR is pushed as usual. A clash between two intents becomes a question on the task that names the files and what each side meant. With [Auto-merge](stacking.md#auto-merge) on, the scheduler may merge a small or labelled PR itself once it passes every check. After that, QA, release and anything else belong to people.

When the factory cannot continue it labels the task `factory-blocked`, comments the reason and the decision it needs, and returns it to `ready` (the label keeps it out of the queue). Answer in a comment: the next pass sees a reply to a question and removes the labels itself, and for a block that is not a question you remove the label. If `caps.breakerThreshold` tasks were blocked within `caps.breakerWindowHours` the pass stops claiming until you look.

![The dev-factory flow: from task to merged PR, what the factory does and where people decide](../dev-factory-flow.svg)

## Method skills

Each phase loads the method it relies on with the Skill tool at a fixed step, so a method is used, not only mentioned. A step applies when its plugin or MCP server is on in the pass (see [Companion plugins](settings.md#companion-plugins)); when the Skill tool does not know the skill, the agent carries on and notes it in the QA brief.

| Phase     | Step                                                                        | Method                                                                                                              |
| --------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| implement | plan the change                                                             | `sequential-thinking` MCP server                                                                                    |
| implement | find the seam, when the change adds or reshapes a module interface          | `mattpocock-skills:codebase-design`                                                                                 |
| implement | the failing test                                                            | `superpowers:test-driven-development`                                                                               |
| implement | the first failed attempt of the fix loop                                    | `superpowers:systematic-debugging`                                                                                  |
| implement | simplify, after the suites are green and before QA                          | the `code-simplifier` agent's instructions, applied by the builder to the branch's own changes (`plugins.mjs file`) |
| implement | before `build.done`                                                         | `superpowers:verification-before-completion`                                                                        |
| implement | a ticket that asks for a frontend design, POC, prototype, mockup or example | `frontend-design:frontend-design`, `apple-design:apple-design`, `mattpocock-skills:prototype`                       |
| diagnose  | root cause                                                                  | `superpowers:systematic-debugging`, `sequential-thinking`                                                           |
| review    | standards axis                                                              | `mattpocock-skills:codebase-design`                                                                                 |
| qa        | a change to the mobile app                                                  | `maestro` MCP server                                                                                                |

Every pass records the skills it loaded and the MCP servers it called in its `runs.jsonl` record (`skills`, `mcp`, `skipped`); a build that ran without one of the expected skills recurs as a `skill-skipped` cluster for `/dev-factory:improve` (see [Self-improvement](improvement.md)).
