---
description: Show the subscription usage the factory schedules by - both windows, the caps, consumption per repository, the costliest tasks and spend by phase
model: haiku
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/usage.mjs" report` and print exactly what it wrote, in one message, in a fenced code block. When the person passed `--json`, run it with `--json` added and print that the same way.

The script is the report: it reads the machine's usage snapshot and what each repository's passes spent. So add nothing, leave nothing out, reformat nothing, look nothing up and run nothing else. When the script exits non-zero, print the message it wrote and stop.

`/dev-factory:status` shows one line of these figures; this command is the full tables.
