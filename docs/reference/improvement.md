# dev-factory reference: Self-improvement

Part of the [dev-factory reference](../reference.md).

## Self-improvement

The weekly scan also keeps a repository's agent docs layout in step with the standard it adopted: see [Agent docs layout](architecture.md#adopting-it).

-   Every pass appends a record to `~/.dev-factory/runs/runs.jsonl` and a counts-only comment on the task. A scheduled pass's record also says, from its stream, which skills it loaded (`skills`), which MCP servers it called (`mcp`) and how many builds it ran (`builds`: a builder dispatch that wrote `build.done`, not a conflict-only fix) and which expected skills one of them ran without (`skipped`: `superpowers:test-driven-development` and `superpowers:verification-before-completion`, see [Method skills](overview.md#method-skills)); `run-record.mjs clusters` reports a skill skipped by `improvement.minEvidence` different passes as a `skill-skipped` cause.
-   Learnings live in the PR body, never as repository files: at most 3 per task, each with a `scope:` path, mandatory after a debug round or a Critical or High finding (`qa.mjs learnings check`). Before a build the pass gives the builder up to five recent learnings that match the task's paths and its `Areas:` line. The index they come from is rebuilt from merged PR bodies once a day, or whenever it is missing (`learnings-scan.mjs index`), so a cloud run or a new machine preloads too.
-   Promotion: a learning that recurred on two tasks, or that you confirm with `/dev-factory promote` on its PR, becomes one rule line in the `## Learned rules` section of the existing file that matches its scope, through a draft PR: a `docs/agents/` feature doc that an `AGENTS.md` names, a component's `AGENTS.md`, or the root `AGENTS.md` when every session needs it. A promotion never creates a file. `qa.mjs promote check` runs the repository's own docs check (`improvement.docsCheck`, else the `package.json` `docs:check` script), so a promotion that breaks the repository's size budgets or task-key rule fails before its PR does; set `improvement.ruleKeys` to `false` for a repository whose docs ban task keys. Each scan also re-checks the learned rules already there (`qa.mjs promote audit`): a rule whose named paths are all gone is rewritten or retired in the same PR. `CLAUDE.md` and editor rule files stay human-edited.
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

1. **Install the plugin** (the same two commands as the [Quick start](overview.md#quick-start)): `claude plugin marketplace add <you>/agentic-dev-factory`, then `claude plugin install dev-factory@dev-factory`.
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
5. It opens a **draft PR on the plugin's own repository** (the clone's `origin`). It never merges, [Auto-merge](stacking.md#auto-merge) never takes a branch under `ai-tooling/`, and it never touches the installed copy or your clone's working tree.

#### After you merge an improvement

Installed copies update only when the plugin's version changes, so a merge alone reaches nobody:

1. Review the draft PR and merge it into `main`.
2. Bump `version` in `.claude-plugin/plugin.json` and in the marketplace entry in `.claude-plugin/marketplace.json` to the same new number (a test checks they agree), and merge that.
3. On each machine: `claude plugin marketplace update dev-factory`, then `claude plugin update dev-factory@dev-factory`, then restart Claude or run `/reload-plugins`. Scheduled jobs pick up the new version by themselves, because they run the launcher, which finds the newest installed copy.
4. Pull your clone: `git -C ~/code/agentic-dev-factory pull --ff-only`.

#### Working on the plugin by hand

Open Claude inside the clone with the clone itself loaded as the plugin: `cd ~/code/agentic-dev-factory && claude --plugin-dir .`. That copy takes precedence over the installed one for the session, so you can try a change before releasing it. Running `/dev-factory:improve` there is mode `self`.

The improver cannot edit what enforces the factory's own limits (the guards, the stop gate, `qa.mjs`, hooks, base settings, `config.json`, `plugins.json`, and the scripts that decide a run's binding, merges, hand-offs, takeover and server scope: `run-context.mjs`, `factory-settings.mjs`, `automerge*.mjs`, `handoff.mjs`, `takeover.mjs`, `mcp-scope.mjs`) or `.github/` and `.claude/`; a finding there stays an improvement task for you. Someone who only installs the plugin gets mode `none` and can still file improvement tasks and promote learnings into their own `AGENTS.md`.
