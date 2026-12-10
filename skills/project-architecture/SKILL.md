---
name: project-architecture
description: The factory's layout for a repository's agent docs (a small root AGENTS.md index, component AGENTS.md files, docs/agents feature docs, Learned rules sections, a docs check in CI). Use when setting up or adopting a repository, when a ticket changes an area of a repository that has agents-standard.json, or when an adopt task is built.
---

# Project architecture

The layout agents read a repository through: a small index loaded every session, a file per component read when working there, a page per feature area read on demand, and a docs check that keeps them that way. `standard.json` beside this file holds the version and the limits; a repository records the version it follows in `agents-standard.json` at its root.

Read the file that answers your question:

| Question                                                    | File                             |
| ----------------------------------------------------------- | -------------------------------- |
| Which layers exist, what goes in each, limits and names     | `references/layout.md`           |
| How docs are written (current behaviour, one fact, no keys) | `references/doc-rules.md`        |
| Which folders are components in a web repository            | `references/variant-web.md`      |
| Which folders are components in a firmware repository       | `references/variant-firmware.md` |
| Starting text for a new file                                | `assets/*.tmpl`                  |

Commands (`<repo>` is the repository's absolute path):

-   `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" audit --root <repo>`: the gap between the repository and the standard, as JSON.
-   `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" report --root <repo>`: the same gap as a task description, for the adopt task.
-   `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" scaffold --root <repo> [--key-prefix KEY,KEY] [--apply]`: the files the standard needs that are missing (root index, component stubs, `agents-standard.json`, `scripts/docs-check.mjs`). It never changes a file that exists; without `--apply` it only lists them.
-   `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" docs check --worktree <repo>`: runs the repository's own docs check.

When you change an area of a repository that has `agents-standard.json`:

1. Update the component `AGENTS.md` or the `docs/agents/<area>.md` doc whose behaviour you changed, in the same commit. Describe how it works now; never the ticket.
2. For a `new:<area>` on the ticket's `Areas:` line, create the doc from `assets/feature-doc.md.tmpl` (or a component file from `assets/component-AGENTS.md.tmpl`) and name it in the nearest `AGENTS.md`.
3. Never edit a `## Learned rules` section; the promoter owns it.
4. Run the docs check; fix what it reports.

## Gotchas

-   Splitting an oversized file moves text: do it in a draft PR a person reviews (`/dev-factory:adopt apply`, or a queued adopt task), never as a side effect of another ticket.
-   A builder may not edit `.github/`: the CI step that runs `node scripts/docs-check.mjs` is listed in the PR body for a person to add.
-   Task keys are checked only for the prefixes in `agents-standard.json` (`taskKeyPrefixes`), so that `UTF-8` or `SHA-256` never count as keys.
-   A generated or reference file that must stay long goes in the marker's `exempt` list, which skips the size limits only.
