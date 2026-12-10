# dev-factory reference

The full reference. For install and first use, read the [README](../README.md) first.

A Claude Code plugin that plans, builds, verifies and ships work: it takes a task, builds it in an isolated git worktree, records QA evidence, has it reviewed in two steps by fresh-context agents, and opens a **draft pull request** for a person to review. Then it takes the next one.

The loop is the same whatever the size of the work, and whatever you track it in:

**plan → implement → evidence → review → ship → repeat**

It is kept in your repository. There is no database and no service: the task source holds task state, GitHub holds pull requests, git holds the code, and `.dev-factory/` inside each worktree holds run state. A person approves and merges every PR, unless you turn on [Auto-merge](reference/stacking.md#auto-merge), which lets the scheduler merge the small ones; a builder never merges.

## Topics

One file per topic, so an agent reads only the one it needs.

-   [Overview](reference/overview.md): What the factory takes in and gives back, the terms it uses, what it needs, the quick start and how a task flows.
-   [Tasks](reference/tasks.md): Where tasks live, setting up each task source, plans of any size, and writing a task the factory can build.
-   [MCP servers and plugins](reference/mcp.md): Every MCP server and companion plugin is optional: how to turn each on, for all projects or one.
-   [Settings](reference/settings.md): How settings are layered and changed, every setting with its default, usage-aware scheduling, blocked tasks, the settings page and moving to `.devfactory/`.
-   [Unattended passes](reference/scheduling.md): Running the factory on a schedule: launchd, GitHub Actions or a routine, event wake-ups and run binding.
-   [Cloud](reference/cloud.md): Cloud sessions and routines, comments for people, the QA report and TL;DR, and Jira over an API token.
-   [Commands](reference/commands.md): Using the factory: tick or inline, the base branch, `/dev-factory:quick`, and the preparation, debugging and preflight steps of a pass.
-   [Stacked PRs and auto-merge](reference/stacking.md): Building on a blocker's open PR, and letting the scheduler merge the small PRs.
-   [Environments](reference/environments.md): The environment a task is tested against: compose stacks, ports, remote QA, QA accounts, clean-up and the QA bench.
-   [QA evidence](reference/qa.md): How QA evidence is recorded and verified, and the peer review step.
-   [Release gates](reference/release.md): The firmware release checks (the sdkconfig security lint, the SBOM check, secure-version bumps), the QEMU rehearsal, signing keys and the human gates.
-   [Rules and guards](reference/guards.md): The rules an agent works under, with their reasons, and the read-only telemetry rules.
-   [Agent docs layout](reference/architecture.md): The project-architecture standard, the docs check, adopting it, and feature plans.
-   [Self-improvement](reference/improvement.md): Run records, learnings, promotion into `AGENTS.md`, and improving the factory itself.
-   [Layout](reference/layout.md): Where each part of the plugin lives.
-   [Troubleshooting](reference/troubleshooting.md): Common failures and their fixes, and the known limits.

The flow at a glance: [docs/dev-factory-flow.svg](dev-factory-flow.svg).
