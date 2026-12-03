# Binding liveness by pid and start time: reproduction and outcome

Item 14.2 of slice 14. The question: does a hook see a process of its own for each subagent, so that a binding could record a pid and start time and be judged dead the moment that process is gone (or its pid is reused)?

## Reproduction

-   Script: [`2026-12-03-binding-liveness-hook-pid.mjs`](2026-12-03-binding-liveness-hook-pid.mjs), run as a `PreToolUse` hook on `Bash`. For each call it records the hook's own pid, `process.ppid`, the parent chain up to six levels with `ps -o pid=,ppid=,lstart=,comm=`, and the `session_id`, `agent_id` and `agent_type` from the hook input.
-   Session: Claude Code 2.1.335 on macOS, started non-interactively with no user, project or local settings and no MCP servers, the hook given through `--settings`:

```sh
claude -p --model haiku --setting-sources "" --strict-mcp-config --settings settings.json --permission-mode bypassPermissions \
  "First run the Bash command: echo main. Then, in ONE message, launch two general-purpose subagents in parallel with the Agent tool. \
Subagent A must run the Bash command: echo agent-a && sleep 5. Subagent B must run the Bash command: echo agent-b && sleep 5. \
Do nothing else. Reply done."
```

## Result (2026-12-03)

Three hook calls, abridged to the fields that decide the question (the chain above `claude` is the shell and the app that started it, the same for all three):

| Caller     | `agent_id`          | hook pid | `process.ppid` | parent `comm` | parent `lstart`         |
| ---------- | ------------------- | -------- | -------------- | ------------- | ----------------------- |
| main       | none                | 80160    | 78256          | `claude`      | Thu Dec 3 12:17:43 2026 |
| subagent A | `a38d8c86a34533a22` | 81508    | 78256          | `claude`      | Thu Dec 3 12:17:43 2026 |
| subagent B | `a369ca5767ccae756` | 81590    | 78256          | `claude`      | Thu Dec 3 12:17:43 2026 |

All three carry the same `session_id`. Each hook runs as a process of its own (a fresh pid per call, gone when the hook exits), and its parent is the one `claude` process of the session, for the main conversation and both subagents alike. Subagents run inside the session's process, not as processes of their own.

## Outcome

The two subagents share the session's pid, so the item is closed as the ruling allows:

-   No pid-and-start-time check is added. A pid recorded at bind would be the session's, and it stays alive while any agent of the session runs, so it says nothing about the one subagent a binding stands for. The hook's own pid is useless too: it ends with the hook.
-   Bindings keep the twelve-hour expiry (`MAX_BINDING_AGE_MS` in `scripts/run-context.mjs`).
-   The ports lock and the walk lock are not touched by this item.

The reproduction also confirms what bindings already rely on: the hook input carries an `agent_id` that differs per subagent and is absent for the main conversation, and a binding is a file per `agent_id`. That identifies an agent, not whether it is still running, so it does not replace the expiry.
