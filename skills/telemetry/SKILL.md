---
name: telemetry
description: How to research Sentry and Axiom per environment, and a device fleet's crash rates for firmware, what to query, and what never to copy out. Use before reading any telemetry.
---

# Telemetry

`<worktree>` below is the absolute worktree path your prompt names, the one you bound to.

1. Pick the environment: the ticket's `env:<name>` label wins, else the Sentry issue's environment tag, else the first non-`dev` name in `environments`. Look up its Sentry org and projects and Axiom datasets under `environments` in the config. `dev` has no remote source: use the ticket stack's own logs (`docker compose ... logs --no-color --tail 200` or the process manager's non-streaming log command). Telemetry is optional: if neither Sentry nor Axiom is enabled, work from the task text, the logs of a reproduction, and say so in the record.
2. Research that environment first. A cross-environment comparison (prod against staging error rate, for example) is allowed, read-only, and recorded as evidence.
3. Query small: a time window of at most `telemetry.maxWindowDays`, at most `telemetry.maxRows` rows, only datasets in the allowlist. The `mcp-guard` hook refuses the rest.
4. Confirm the problem is real before any fix starts: Sentry issue id with first seen, last seen, event count and user count, or the Axiom query and its count.
5. Never write raw telemetry anywhere persistent: not a file, a PR body, a task comment or a learning. Keep ids, queries and aggregate counts. Run `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" scrub --worktree <worktree> --file F` on any text that will leave the session; it must pass.
6. Tests and fixtures use invented identifiers, never a real email, phone number, token or device serial seen in production.

## Device telemetry (firmware)

With `telemetry.device.source` set (`node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get telemetry.device.source`), a fleet of devices reports crashes and reboots to that source, and `scripts/device-telemetry.mjs` is the only way to read it: it holds the token, reads only, and keeps counts alone.

1. What to query: the software version of the release that carries the merge (`--version`, the version string the firmware reports, which the project keeps equal to its release tag), the time it went out (`--since`), the version before it when known (`--previous`), and for a bug the crash signature the triage named (`--signature`: a reboot reason such as `task_watchdog` or `0x800C`, a class `panic`, `watchdog` or `brownout`, or `pc:0x...`, the program counter of the decoded panic). The cohort and the window come from the settings; the window is never longer than `telemetry.maxWindowDays`.
2. `fetch` keeps both windows' aggregates in `<worktree>/.dev-factory/telemetry/device.json`; `decide` judges them offline and is the round's loop. Its verdict: `fail` when the crash rate (crashes per 1000 device-hours) rose by more than `telemetry.device.crashRateThreshold` and at least `telemetry.device.crashRateFloor`, or the signature still occurs; `inconclusive` with fewer than `telemetry.device.minDevices` devices or `telemetry.device.minHours` device-hours, which is never reported as a pass; `pass` otherwise.
3. Never copy out a device serial, a device's name or owner reference, a user identifier, an IP address or a location, nor a raw event, trace or core dump from the source. Keep the version, the cohort, the counts and rates, and the signature. The same scrub rule applies.
