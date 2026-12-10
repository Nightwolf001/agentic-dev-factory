---
description: Run a task's firmware cases in the simulator its environment uses (QEMU or Wokwi) and show a verdict per case, without a board (usage /dev-factory:sim-verify TASK-12)
argument-hint: '<TASK-KEY>'
---

Run the `.fw.md` cases of task $ARGUMENTS in the simulator, in this session, and show one verdict per case: pass, fail or timeout. Record nothing: this is a person's check, and the builder's QA run is still the one a PR is verified on.

1. The tree is the task's worktree (`node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" path --key <KEY>`); with none, say to build the task first (`/dev-factory:build <KEY>`) and stop. `environment.type` (`node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get environment.type`) chooses the simulator: `qemu` (Espressif's QEMU, `environment.qemu.target`) or `wokwi` (the Wokwi CLI, which spends the token's minutes). `idf` and `pio` run only the host tests (`--target linux`, `pio test -e native`). `hil` is a board: use `/dev-factory:hil-test`.
2. The toolchain container must be up: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/e2e-env.sh" verify --worktree <worktree>`; when it fails, `up --worktree <worktree> --key <KEY> --ports none` (exit 75: no room now, say so and stop). `<exec>` is the `exec` of `<worktree>/.dev-factory/env.json`.
3. For each `.fw.md` case under `<worktree>/.devfactory/qa/cases/<KEY>/`, run the pytest path it names and keep the capture:
    - QEMU: `<exec> bash -c 'mkdir -p .dev-factory/fw && timeout 600 pytest <path> --embedded-services idf,qemu --target <target> -s --junitxml=.dev-factory/fw/<slug>.xml 2>&1 | tee .dev-factory/fw/<slug>.log; exit ${PIPESTATUS[0]}'`.
    - Wokwi: `node "${CLAUDE_PLUGIN_ROOT}/scripts/wokwi-run.mjs" run --worktree <worktree> -- pytest <path> --embedded-services idf,wokwi --target <target> -s > <worktree>/.dev-factory/fw/<slug>.log 2>&1` (the runner passes the token and logs the minutes; first `node "${CLAUDE_PLUGIN_ROOT}/scripts/wokwi-run.mjs" minutes` and stop when the month's minutes are spent).
    - linux: the same as QEMU with `--target linux` and no `--embedded-services`.
4. Judge each capture with the case's Expect and Fail lines and the firmware gates: `node "${CLAUDE_PLUGIN_ROOT}/scripts/flasher.mjs" judge --worktree <worktree> --case <slug> --log <worktree>/.dev-factory/fw/<slug>.log --exit-code <the status the run printed>`, which prints `{verdict, log, summary}` and writes nothing (exit 124 or 42 is a timeout). Print one row per case: slug, verdict, summary, log path. Never paste the whole log; quote at most the lines the summary names.
5. Leave the stack as you found it: if step 2 started it, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/cleanup.mjs" --worktree <worktree>`.
