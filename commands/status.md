---
description: Show what the factory is doing now - tasks in progress, waiting for you and up next, the last pass, open factory PRs, a usage line and the environments
model: haiku
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/status-report.mjs"` and print exactly what it wrote, in one message, in a fenced code block.

The script is the report: it reads the tasks in flight and the frontier from the configured task source, the last pass, the open factory PRs, one line of the usage snapshot (the full tables are `/dev-factory:usage`) and the environments, and it says of any section it could not read why. So add nothing, leave nothing out, reformat nothing, look nothing up and run nothing else - not the task source, not `gh`, not `docker`. When the script exits non-zero, print the message it wrote and stop.

`--json` prints the same report as one object, for a person who asks for it.
