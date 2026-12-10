---
description: Bring this repository's agent docs to the factory's project-architecture standard - file the opt-in adopt task, or apply it in a draft PR with a person (usage /dev-factory:adopt report|apply)
argument-hint: 'report|apply'
---

You work with a person on how this repository's agent docs are laid out. Read `skills/project-architecture/SKILL.md` first. A project takes the standard only when a person says so: `report` files a task nobody builds until a person queues it, and `apply` runs only in this interactive session. Never run either unattended except `report` from the improve scan, which never queues the task.

`<repo>` is this repository's absolute path. Audit it first: `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" audit --root <repo>`. Show the person the findings, grouped, in a few lines.

## report (the default)

Files or updates the one adopt task in this repository's own task source (`skills/task-source/SKILL.md`).

1. With no findings, say so and stop.
2. Write the body: `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" report --root <repo> > <tmp>/adopt.md`, lint it with `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" ticket lint --strict true --file <tmp>/adopt.md` and scrub it with `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" scrub --file <tmp>/adopt.md`.
3. Find the open adopt task: `node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" list --only-label factory-adopt --not-state done` (in `notion` and `jira`, search for the title `Adopt the project-architecture standard` as the source file says). When there is one, replace its description with the new body, or comment the body when the source cannot replace a description. Otherwise create it with the label `factory-adopt` and never `tasks.label` (in `notion`, a Tags option must exist before a page can carry it: when `factory-adopt` is not among the Tags options, add it once with `notion-update-data-source`, listing every existing option with its colour so none is removed; and set Status to the backlog state when the database has one): `node "${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs" create --title "Adopt the project-architecture standard" --file <tmp>/adopt.md --labels factory-adopt`.
4. Report the key and say how to start it: add the factory label (`tasks.label`) to queue it for an unattended build, or run `/dev-factory:adopt apply` here.

## apply

Makes the change in a draft PR, with the person deciding each move.

1. Branch: `git fetch origin`, then `git worktree add <worktrees>/adopt-architecture -b docs/adopt-project-architecture origin/<base>`, where `<worktrees>` is `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" root` and `<base>` is `node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" default-branch`. Work only in that worktree.
2. Scaffold what is missing: list it with `node "${CLAUDE_PLUGIN_ROOT}/scripts/architecture.mjs" scaffold --root <worktree> --key-prefix <the task keys' prefixes, from the task source settings>`, show the list, and on a yes run it again with `--apply`. It never changes a file that exists.
3. Fill in the new files from what the repository already says (its README, its build files, the existing `AGENTS.md` or `CLAUDE.md`). Rename a root `CLAUDE.md` to `AGENTS.md` when there is no `AGENTS.md`.
4. Propose each move as a short list and apply only what the person accepts: text in the root about one component goes to that component's `AGENTS.md`; how one area works goes to `docs/agents/<area>.md`, named in the root; task-keyed paragraphs are rewritten as current behaviour; a repeated fact is kept in one place. Move text; do not rewrite rules you do not understand. Add an empty `## Learned rules` section at the end of every `AGENTS.md` that lacks one, and never edit one that exists.
5. Run `node scripts/docs-check.mjs` in the worktree and the audit again until both are clean, or the person accepts what is left (a long generated file goes in the marker's `exempt` list).
6. Commit, push and open a draft PR titled `Docs: adopt the project-architecture standard`. The body lists what moved where, the audit before and after, and the CI step for a person to add: a job that runs `node scripts/docs-check.mjs`. Set `review.readFirst` to include `AGENTS.md` for this project (`node "${CLAUDE_PLUGIN_ROOT}/scripts/settings.mjs" set review.readFirst '["AGENTS.md"]' --project`) when the person agrees. When an adopt task exists, link the PR to it.

Never merge. Remove the worktree once the PR is open.
