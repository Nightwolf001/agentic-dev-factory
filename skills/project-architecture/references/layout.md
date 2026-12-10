# Layout

| Layer         | File                                             | Limit                          | Loaded                       |
| ------------- | ------------------------------------------------ | ------------------------------ | ---------------------------- |
| Index         | root `AGENTS.md`                                 | 150 lines, 16 KB, 1,200 a line | every session                |
| Component     | `<component>/AGENTS.md`                          | 200 lines, 20 KB, 1,200 a line | when working in that folder  |
| Feature       | `docs/agents/<area>.md`, named in an `AGENTS.md` | 300 lines, 30 KB               | on demand, through the index |
| Learned rules | `## Learned rules`, last section of any of these | `improvement.agentsRuleCap`    | with its file                |
| Procedures    | `.claude/skills/<name>/SKILL.md` plus folders    | a short hub                    | when its description matches |
| Ticket files  | `docs/plans/<KEY>/`                              | the only place for task keys   | by that ticket's builder     |
| Marker        | `agents-standard.json`                           | none                           | by the checker and the audit |

What goes where:

-   **Index**: what the repository is, a map of its components, the commands, the rules every task needs, the documentation rules and the list of feature docs. Nothing that only one component needs.
-   **Component**: entry points, conventions, test and build commands, gotchas for that folder.
-   **Feature**: how one area works now (a flow that crosses components, an integration, a data model), where it lives, its gotchas.
-   **Procedures**: a workflow with steps (a migration, a release, a design check) is a repository skill, not prose in a doc.

Names: `AGENTS.md` only, never a `CLAUDE.md` beside it (Claude Code reads `AGENTS.md` when there is no `CLAUDE.md`). Feature docs are lowercase with hyphens.

The marker:

```json
{ "standardVersion": 1, "variant": "web", "taskKeyPrefixes": ["APP"], "limits": { "root": { "lines": 120 } }, "exempt": [] }
```

`limits` overrides a layer's defaults; `exempt` lists files that skip the size limits.
