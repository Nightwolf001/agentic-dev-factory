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
5. The root cause is a sentence that names the mechanism, at least 40 characters, with at least one evidence item (`sentry`, `axiom`, `device`, `log` or `test`) that a person can open by its id or query.
6. The fix plan is for the builder to execute test-first. It names the seam, the first red test and the files, and a validation plan says which Sentry or Axiom aggregate should change after the merge (for firmware with a device source, the crash signature that should stop, or the crash rate that should not rise).
7. Budgets are enforced by `qa.mjs debug open` (rounds per ticket, repeated fingerprint) and `qa.mjs debug record` (minutes). When either refuses, stop; do not work around it.

## Firmware crashes (environment.type idf, pio, qemu, wokwi or hil)

A firmware crash is a loop that can go red like any other: the serial log of the case that crashed (`.dev-factory/fw/<slug>.log`, and on a board the log the flasher's verdict names) holds the panic. Decode it before forming a hypothesis, in the toolchain container behind the `exec` of `.dev-factory/env.json` (in a mixed repository, the `firmware["<folder>"].exec` of the project that crashed), against the ELF of the build that crashed. Each command only reads the ELF and a file and prints; you never flash, open a monitor or a serial port, or read a core dump from a chip (the guard refuses all of them to you: a board is the flasher's alone).

-   Panic backtrace: `<exec> xtensa-esp32s3-elf-addr2line -pfiaC -e <dir>/build/<app>.elf 0x400d1234 0x40081a2c` (the target's own `addr2line`: `xtensa-esp32-elf`, `xtensa-esp32s2-elf`, `xtensa-esp32s3-elf`, `xtensa-esp-elf` from ESP-IDF 5.2, `riscv32-esp-elf` for the C and H chips). Give it the PC of each `Backtrace:` pair (the part before the colon), one word each.
-   Core dump: a file QA stored (`.dev-factory/fw/<slug>.b64` or `.elf`), read with `<exec> idf.py coredump-info --core .dev-factory/fw/<slug>.b64 --core-format b64` or `<exec> esp-coredump info_corefile -c .dev-factory/fw/<slug>.b64 -t b64 <dir>/build/<app>.elf`. Without `--core` either one would read the dump from a board's flash, which is refused.
-   Run the decode through `qa.mjs debug run --worktree <worktree> --id N -- <command>` when it is the loop itself; the decoded frames (function, file, line) and the crashed task go into the evidence as a `log` item with the case slug, never the raw dump.
-   No log to decode: on a `hil` project, when the bug shows only on the device, no serial log of it is stored (`.dev-factory/fw/`, the last walk's verdict), and a QEMU or Wokwi run cannot reproduce it, ask for a capture rather than ending the round `cannot reproduce`: `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" debug request-capture --worktree <worktree> --id N --case <slug>.fw --reason "<what the log should show>"`. Name `.fw.md` cases the task already has (whose Expect and Fail lines bear on the hypothesis; you cannot write a new one), write the hypothesis down first, and stop once it is accepted: the flasher walks the cases on the board and you are dispatched again into the same round with each case's log (`qa.mjs debug status` shows them under `capture`), which is then your loop's evidence. The board is never yours: no port, no flash, no monitor. Refused means no board for this project (block with `needs a board`), no build to flash (build it first through `qa.mjs debug run`), or `debug.maxCaptureRequests` spent in the round (record or block). A capture's `infra_error` is the bench: do not ask again for the same reason.
-   A `hil` verdict of `infra_error` is the bench, not the firmware: there is nothing to diagnose in the code, and a round opened on it is blocked with `bench problem`.
