---
description: Report how much a firmware change grows flash, DRAM and IRAM against its base, judged against qa.firmware.sizeBudget (usage /dev-factory:size-report [TASK-12] [--app <dir>])
argument-hint: '[<TASK-KEY>] [--app <dir>]'
---

Report the size of a firmware change in this session; record nothing. The same size check a fw case carries (`--size`, the QA skill's Size step), run on its own so a person sees the figures before QA does.

1. Pick the tree: with a task key, its worktree (`node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" path --key <KEY>`); without one, this checkout. `environment.type` (`node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get environment.type`) must be `idf`, `qemu`, `wokwi` or `hil` with the `idf` toolchain: the size diff is ESP-IDF's (`idf.py size --diff`). For `pio`, say that PlatformIO has no size diff of its own and stop. `<dir>` is `--app`, else `.`; `<app>` is the project name in `<dir>/CMakeLists.txt`.
2. The toolchain container must be up: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/e2e-env.sh" verify --worktree <tree>`; when it fails, start it with `up --worktree <tree> --key <KEY> --ports none` (exit 75 means no room now: say so and stop). `<exec>` below is the `exec` that `<tree>/.dev-factory/env.json` records.
3. The base build, in a second folder: `git -C <tree> merge-base HEAD origin/<base>` (the base branch of the task, else `git.baseBranch`, else the default branch), then `mkdir -p <tree>/.dev-factory/fw && git -C <tree> archive --format=tar -o .dev-factory/fw/base.tar <sha>`, then `<exec> bash -c 'rm -rf .dev-factory/fw/base-src && mkdir -p .dev-factory/fw/base-src && tar -xf .dev-factory/fw/base.tar -C .dev-factory/fw/base-src && idf.py -C .dev-factory/fw/base-src/<dir> -B /project/.dev-factory/fw/base-build build'`.
4. The change: `<exec> bash -c 'idf.py -C <dir> build && idf.py -C <dir> size --format raw --diff /project/.dev-factory/fw/base-build/<app>.map > .dev-factory/fw/size.json'`.
5. Judge it: `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" size --file <tree>/.dev-factory/fw/size.json` prints `{ok, deltas, over, reasons, budget}`. Print one row per region (flash, DRAM, IRAM): the growth in bytes (negative is a saving), the budget (`qa.firmware.sizeBudget`, `none` when unset) and over or within. Then the top growers: `<exec> idf.py -C <dir> size-components` and `size-files` against the same map, the five largest changes of each.
6. Leave the stack as you found it: if step 2 started it, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/cleanup.mjs" --worktree <tree>`.
