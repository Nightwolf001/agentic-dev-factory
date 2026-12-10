# Method skills in every pass: design

## Intent

The person who runs this factory chose a set of plugins and MCP servers for it to work with: superpowers, mattpocock-skills, code-simplifier, sequential-thinking and maestro on every ticket, and frontend-design with apple-design whenever a ticket asks for a frontend design, POC, prototype or example. Today most of them never run. The run logs show no superpowers skill loaded in any pass, although `skills/implement` says to "follow" three of them; code-simplifier is listed as optional and nothing calls it; mattpocock-skills and apple-design are switched off in every pass by `strayPlugins`; sequential-thinking and maestro are off by default. The aim is that each one has a fixed place in the flow, is actually loaded there, and that a skipped one shows up in `/dev-factory:improve`.

## Goals

1. The chosen plugins are on in every pass: `plugins.json` lists mattpocock-skills and apple-design (with its marketplace) beside superpowers, frontend-design and code-simplifier, and the pass settings turn on every plugin the settings layers want, even when the person's own `~/.claude/settings.json` has it off.
2. sequential-thinking and maestro are on for this machine through the user settings layer (`dev-factory settings`), not hand-edited files.
3. Each method has a required step, written as "invoke `<plugin>:<skill>` with the Skill tool", not "follow":
    - implement, step 2 (the failing test): `superpowers:test-driven-development`.
    - implement, finding the seam: `mcp__sequential-thinking` for the plan of the change; `mattpocock-skills:codebase-design` when the change adds or reshapes a module's interface.
    - implement, fix loop (first failed attempt): `superpowers:systematic-debugging`.
    - implement, new step after the suites are green and before the QA brief: a simplification pass. The builder reads the code-simplifier agent's instructions from the installed plugin (path printed by a new `plugins.mjs file <id> <path>` command), applies them to the branch's own diff only, runs the suites again and commits.
    - implement, before `build.done`: `superpowers:verification-before-completion`.
    - diagnose (debugger): `superpowers:systematic-debugging` invoked, and `mcp__sequential-thinking` for the root-cause chain.
    - review, standards axis: `mattpocock-skills:codebase-design`.
    - qa: maestro for any change to the mobile app (already the rule; the server is now on).
    - design lane: a ticket that asks for a design, POC, prototype, mockup or example of a screen, page or component invokes `frontend-design:frontend-design`, `apple-design:apple-design` and `mattpocock-skills:prototype` before building, and checks its screens against apple-design before QA. The builder decides from the ticket text; the PR body says the lane was used.
4. Each pass records which skills it loaded and which MCP servers it called (from the pass stream), and `run-record.mjs clusters` reports a recurring `skill skipped: <id>` when a build ran without an expected skill, so `/dev-factory:improve` files it once it reaches `improvement.minEvidence`.

## Non-goals

-   Refusing to ship when a skill was not loaded (option C). A bookkeeping miss must not stall a ticket overnight.
-   mattpocock skills marked `disable-model-invocation` (to-spec, to-tickets, triage, grill-me, implement and others): an agent cannot invoke them, so they are out of the flow.
-   Changing the researcher.
-   Creating or splitting `AGENTS.md` files inside a ticket run without a person. Revised 2026-12-10: the factory now owns a layout for agent docs (`2026-12-10-project-architecture-standard-design.md`). Setup and `/dev-factory:adopt` create or split these files only in a draft PR a person approves, an existing project only when a person queues its adopt task, and a builder only keeps the docs of the areas its ticket changes. `/dev-factory:plan` gains the `Areas:` line and, for a feature, a committed `plan.md`.

## Anti-goals

-   Two methods for the same job. superpowers owns test-first, debugging and verification; mattpocock's `tdd`, `diagnosing-bugs` and `code-review` are not used in passes, so an agent never gets two sets of instructions that disagree.
-   A step that only runs on paper again. Every step names the tool call, and the run record shows whether it happened.
-   Breaking "every plugin and MCP server is optional" for other installs: each step applies when its plugin or server is on in the pass; when the Skill tool reports it unknown, the agent carries on and notes it in the QA brief.

## Constraints

-   `AGENTS.md` of this repository: tests for `factory-settings.mjs`, `plugins.mjs` and `run-record.mjs`; Prettier; `lint-vocabulary.sh`; bash 3.2; no company or host names; `README.md` and `docs/reference/` kept in step; `claude plugin validate .` passes.
-   Settings are changed through `dev-factory settings`; the factory never removes a plugin or server it did not add.
-   Cost: each skill load adds tokens to the builder's context per ticket; apple-design reads 8 to 12 reference pages on a design ticket only.

## Approaches

-   A. Settings only: list the plugins and switch the servers on. Cheap, but it is what superpowers has today: loaded and never used.
-   B. Settings plus required steps and a record of what loaded (chosen). Fixes the cause, that the steps read as advice, and makes a skip visible without blocking.
-   C. B plus a gate that refuses `build.done` without the skills. Strongest, but a missed load blocks a ticket and backs up `caps.maxOpenPrs`.

The person chose B.

## Left to the builder

-   Exact wording of the steps in `skills/implement`, `skills/diagnose`, `skills/review` and `agents/factory-builder.md`.
-   How the pass stream is parsed for Skill calls, Read calls of the code-simplifier file and MCP calls, and the shape of the new run-record fields.
-   Which expected skills a pass is checked against (at least test-driven-development and verification-before-completion for a build dispatch).
