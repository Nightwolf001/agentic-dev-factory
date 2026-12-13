---
description: Show the dev-factory frontier, in-flight issues, open factory PRs and environment state
model: haiku
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/status-report.mjs"` and print exactly what it wrote, in one message, in a fenced code block.

The script is the report: it reads the usage snapshot and what each repository spent, the frontier and the tasks in flight from the configured task source, the open factory PRs, the environments and the last pass's log, and it says of any section it could not read why. So add nothing, leave nothing out, reformat nothing, look nothing up and run nothing else - not the task source, not `gh`, not `docker`. When the script exits non-zero, print the message it wrote and stop.

`--json` prints the same report as one object, for a person who asks for it.
