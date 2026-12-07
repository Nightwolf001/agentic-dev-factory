---
name: diagnose
description: Root cause before any fix, with a red-capable feedback loop and the dev-factory debug records. Use for a bug ticket, a stuck fix budget, or a post-merge validation.
---

# Diagnose

`<worktree>` in the commands below is the absolute worktree path your prompt names, the one you bound to. Every `qa.mjs` command takes it as `--worktree`, because more than one agent can be bound at once.

Repository skills: `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get repoSkills.diagnose` prints the skills this repository adds to this phase (an error or `[]` means none). Invoke each one with the Skill tool before you start; they are the repository's own rules for diagnose, and they add to the steps below, never replace them.

Invoke `superpowers:systematic-debugging` with the Skill tool before anything else and follow it; do not restate it. When the `sequential-thinking` MCP server is enabled, use it to lay out the chain from symptom to mechanism before you write the root cause. When the Skill tool reports the skill unknown, carry on and say so in the record's notes. What this adds:

1. No fix and no fix plan before a feedback loop that can go red: a failing test in the ticket's environment, a curl against its stack, a replay of a captured Sentry event or Axiom log sample, a bisect over `git log`.
2. Run the loop through `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" debug run --worktree <worktree> --id N -- <command>` (`--worktree` goes before the `--`). The record stores the command and the exit code observed there; a loop you did not run through it does not count.
3. One hypothesis, one change or check, one rerun. Write the hypothesis down before testing it.
4. Three failed hypotheses is an architecture signal, not a reason to try a fourth: `qa.mjs debug block --worktree <worktree> --reason "<what was tried>"`.
5. The root cause is a sentence that names the mechanism, at least 40 characters, with at least one evidence item (`sentry`, `axiom`, `log` or `test`) that a person can open by its id or query.
6. The fix plan is for the builder to execute test-first. It names the seam, the first red test and the files, and a validation plan says which Sentry or Axiom aggregate should change after the merge.
7. Budgets are enforced by `qa.mjs debug open` (rounds per ticket, repeated fingerprint) and `qa.mjs debug record` (minutes). When either refuses, stop; do not work around it.
