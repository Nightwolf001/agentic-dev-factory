# dev-factory reference: Agent docs layout

Part of the [dev-factory reference](../reference.md).

## The project-architecture standard

The factory ships one layout for a repository's agent docs, as the skill `skills/project-architecture/`, with a version in `standard.json`. A project takes it only when a person chooses to: nothing in a scheduled pass applies it.

| Layer         | File                                             | Limit                          | Loaded                       |
| ------------- | ------------------------------------------------ | ------------------------------ | ---------------------------- |
| Index         | root `AGENTS.md`                                 | 150 lines, 16 KB, 1,200 a line | every session                |
| Component     | `<component>/AGENTS.md`                          | 200 lines, 20 KB, 1,200 a line | when working in that folder  |
| Feature       | `docs/agents/<area>.md`, named in an `AGENTS.md` | 300 lines, 30 KB               | on demand                    |
| Learned rules | `## Learned rules` in any of these               | `improvement.agentsRuleCap`    | with its file                |
| Ticket files  | `docs/plans/<KEY>/`                              | the only place for task keys   | by that ticket's builder     |
| Marker        | `agents-standard.json`                           | none                           | by the checker and the audit |

Why: an agent follows a short always-loaded file better than a long one, a wrong note in it reaches every session, and a doc read only when needed costs nothing the rest of the time. One page per area keeps parallel tasks from overwriting each other's facts, and a check in code keeps the layout from drifting.

The marker names the version a repository follows, its variant (`web`, `firmware` or `other`), the prefixes of its task keys (`taskKeyPrefixes`, so `UTF-8` is never read as a key), any `limits` it lowers or raises, and the files `exempt` from the size limits.

## The docs check

`skills/project-architecture/assets/docs-check.mjs` is one self-contained file that a repository keeps as `scripts/docs-check.mjs` and runs in CI with `node scripts/docs-check.mjs`. It checks the limits, task keys outside `docs/plans/`, feature docs no `AGENTS.md` names, and a `CLAUDE.md` beside an `AGENTS.md`. It carries a version, so the audit can tell an old copy.

`qa.mjs docs check --worktree <path>` runs a repository's own docs check: `improvement.docsCheck` when set (`off` runs nothing), else a `docs:check` script in `package.json`, else the standard's checker when the base branch has `agents-standard.json`. The command is read from the base branch, so a branch cannot choose it. The builder runs it before `build.done`, the standards reviewer runs it, and `qa.mjs promote check` runs it on every promotion.

## Adopting it

-   `/dev-factory:setup` audits the repository and offers the standard. It changes nothing by itself.
-   `/dev-factory:adopt report` files one task in the project's own backlog, titled `Adopt the project-architecture standard`, labelled `factory-adopt` and never `tasks.label`, with the audit as its description. No pass builds it until a person adds `tasks.label`; then a builder does it like any task, and the PR names the CI step a person adds.
-   `/dev-factory:adopt apply` does it now with a person: scaffolds the missing files (never changing one that exists), proposes each move, and opens a draft PR.
-   The weekly improve scan updates the adopt task when one is open, or files it when a repository that adopted the standard has drifted. It never files one for a repository that never adopted it, and never queues it.
-   `/dev-factory:doctor` prints one line: not adopted, or the version followed and the number of findings.

`node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" audit|report|scaffold|status --root <repo>` does each part by hand.

## Feature plans

For a Feature or Initiative, `/dev-factory:plan` writes `docs/plans/<TRACKING-KEY>/plan.md` (the slices with their keys, the decisions, the open questions) after the tasks exist, and opens it as a docs-only draft PR. A builder reads the plan that lists its key, so a fresh session or a cloud run resumes without the tracker.
