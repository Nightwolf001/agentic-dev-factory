# Project-architecture standard

Date: 2026-12-10. Status: approved (D1, D3b, D5 and D6 of the folder-structure plan); built on `feature/project-architecture-standard`.

## Problem

The factory reads `AGENTS.md` files and its promoter writes learned rules into them, but it has no view on how a repository's agent docs are laid out. In most repositories the promoter has nowhere to write, the always-loaded file grows without limit, and nothing checks either. A repository that does check its docs in CI breaks on what the factory writes.

## Decision

The factory owns one versioned layout, ships it as the skill `skills/project-architecture/`, and writes against it wherever it creates structure. A project takes it only when a person says so.

| Layer         | File                                             | Limit (lines, bytes)        | Loaded                       |
| ------------- | ------------------------------------------------ | --------------------------- | ---------------------------- |
| Index         | root `AGENTS.md`                                 | 150 lines, 16 KB            | every session                |
| Component     | `<component>/AGENTS.md`                          | 200 lines, 20 KB            | when working in that folder  |
| Feature       | `docs/agents/<area>.md`, named in an `AGENTS.md` | 300 lines, 30 KB            | on demand                    |
| Learned rules | `## Learned rules` in any of the above           | `improvement.agentsRuleCap` | with its file                |
| Ticket files  | `docs/plans/<KEY>/`                              | the only place task keys go | by that ticket's builder     |
| Marker        | `agents-standard.json`                           | none                        | by the checker and the audit |

Also: never a `CLAUDE.md` beside an `AGENTS.md`; no line longer than 1,200 characters in an index or component file.

## Parts

-   `skills/project-architecture/`: `SKILL.md` (when to apply, which file answers what), `standard.json` (version, limits, variants), `references/` (layout, doc rules, web and firmware variants) and `assets/` (templates and `docs-check.mjs`).
-   `assets/docs-check.mjs`: one self-contained file, copied into a repository's `scripts/` so its CI runs without the plugin. It reads the limits and task-key prefixes from `agents-standard.json` and carries a version, so the audit can tell an old copy.
-   `scripts/architecture.mjs` and `scripts/architecture-lib.mjs`: `audit` (the gap between a repository and the standard), `report` (that gap as a task body), `scaffold` (the files the standard needs that are missing; never overwrites) and `status` (one line for the doctor).
-   `qa.mjs docs check`: runs the repository's own docs check (`improvement.docsCheck`, a `docs:check` script, or the vendored checker when the marker exists), with the command read from the base branch. A reviewer may run it.

## Where the factory uses it

-   **Setup** offers it. A repository with no `AGENTS.md` can take it at once through `/dev-factory:adopt apply` (a draft PR). Otherwise setup offers to file the adopt task.
-   **Adopt** (`/dev-factory:adopt`). `report` files or updates one task in the project's own backlog, titled `Adopt the project-architecture standard`, holding the audit. It carries no `tasks.label`, so no pass builds it until a person adds the label. `apply` is interactive: it scaffolds the missing files, proposes splits and moves, and opens a draft PR. A queued adopt task is built like any task; the PR names the CI step a person adds, since a builder may not edit `.github/`.
-   **Build**: when the marker exists, the builder updates the doc of each area it changed, creates a stub from the template for a `new:<area>`, and runs `qa.mjs docs check` before `build.done`.
-   **Review**: the standards reviewer runs `qa.mjs docs check` and flags a behaviour change with no doc update (Medium).
-   **Improve**: the promoter writes to the layer matching the rule's scope (built with D2). The weekly scan runs `architecture.mjs audit` and updates the adopt task when one is open, or files it when the repository has a marker that is behind; it never queues it.
-   **Plan** (D3b): for a Feature or Initiative, after the tasks exist, `/dev-factory:plan` writes `docs/plans/<TRACKING-KEY>/plan.md` (slices with their keys, decisions, open questions) and opens it as a docs-only draft PR. The builder reads the plan that names its key.

## Decisions taken with it

-   D5: the shared run protocol stays loaded the method-skills way (named steps, the Skill tool), never by frontmatter preload. The bind command and the working-folder rule stay in each agent file, because they must hold before any skill loads and tests assert them there.
-   D6: the method-skills non-goals are revised to allow the above.
-   D4 (cleaning `docs/plans/<KEY>/` after merge) stays deferred.

## Non-goals

-   Changing any project. Each opts in through its own adopt task.
-   Writing `.github/` or `.claude/` from a ticket run.
-   Running commands named in docs or rules.
