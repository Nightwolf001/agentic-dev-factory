# Model and effort settings are not validated (investigation, 2026-12-02)

Read-only investigation. Nothing was changed except this file. Source checked: this repository at `533e490` (branch
`docs/concurrent-dispatch-is-built`, plugin version 0.26.1). The installed copy
`~/.claude/plugins/cache/dev-factory/dev-factory/0.26.1` is byte-identical to the source for every file cited here
(`scripts/config.mjs`, `config.json`, `scripts/tick.sh`, `scripts/improve.sh`, `scripts/factory-settings.mjs`,
`scripts/doctor.sh`, `commands/*.md`, `settings/options.json`, `agents/*.md`); only `docs/reference.md` differs.
Claude Code checked: 2.1.334 (`claude --version`), by `claude --help` and by reading strings in the installed binary
(`~/.local/share/claude/versions/2.1.334`). No model run was started.

## Summary

-   `config.mjs validate` checks only that the `models.*` keys exist (`REQUIRED`, `scripts/config.mjs:72-82`). It never
    checks their type or value, never checks `models.promoter` or any `models.efforts.<role>` other than `improver`, and
    never looks at `DF_*` overrides (it validates the merged file layers, not `get()`).
-   Verified by running it: a project file with `orchestrator: "fabel"`, `builder: 5`, `reviewer: ""`, `effort: "ultra"`,
    `efforts: { reviewer: "med", wizard: "max" }` gives `config: ok`, and `config.mjs agent builder` prints
    `{"model":5,"effort":"ultra"}`. `DF_MODEL=fabel DF_EFFORT=ultra config.mjs validate` also prints `config: ok`.
-   At runtime the failures differ by path: a bad `--effort` on `claude -p` is **ignored with a warning to stderr and the
    default effort is used**; a bad `--model` fails at the first API call (404, `model_not_found`); a bad `model` or
    `effort` on an Agent dispatch is refused by the tool's input schema, and the orchestrating model then decides what to
    do (most likely retry without it, so the agent's frontmatter model runs). None of this is caught before money is spent
    on the orchestrator.
-   Important and easy to miss: the Agent tool's `model` parameter accepts only `sonnet`, `opus`, `haiku`, `fable`. A full
    id such as `claude-opus-5-5`, or `opus[1m]`, `best`, `opusplan`, is valid for `tick.sh --model` but not for any
    subagent dispatch. The allowlist is therefore per path, not one list.

## 1. Inventory: every place a model or effort is chosen

Resolution in `config.mjs`:

-   `get()` (`scripts/config.mjs:204-219`) applies `ENV_OVERRIDES` (`:33-56`). Model/effort variables that exist:
    `DF_MODEL` -> `models.orchestrator` (`:44`), `DF_BUILDER_MODEL` (`:45`), `DF_REVIEWER_MODEL` (`:46`),
    `DF_EFFORT` -> `models.effort` (`:47`), `DF_DEBUGGER_MODEL` (`:49`). There is **no** variable for
    `models.researcher`, `models.improver`, `models.promoter` or any `models.efforts.*`. An empty variable counts as unset.
-   `agentSettings(role)` (`:286-292`): model = `models.<role>` `??` `models.builder`; effort = `models.efforts.<role>`
    `??` `models.effort`. `ROLES` (`:31`) is `builder, reviewer, debugger, researcher, improver, promoter`.
-   Defaults (`config.json:137-151`): all `sonnet` except researcher `haiku`; `effort: high`; `efforts: { debugger: high,
researcher: low, improver: high }`.

| #   | Operation                                                                                                | Model key (env)                                                                                          | Effort key (env)                                                                                        | How it reaches Claude                                                                                                                                                                                                |
| --- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Scheduled pass session (`dev-factory tick`, launchd, GitHub Actions template)                            | `models.orchestrator` (`DF_MODEL`)                                                                       | `models.effort` (`DF_EFFORT`)                                                                           | `claude -p --model ... --effort ...`, `scripts/tick.sh:75-76`, via `config.mjs get`                                                                                                                                  |
| 2   | Improvement scan session (`dev-factory improve`)                                                         | `models.improver` (none)                                                                                 | `models.efforts.improver` (none; `DF_EFFORT` does **not** reach it)                                     | `claude -p --model ... --effort ...`, `scripts/improve.sh:63-64`                                                                                                                                                     |
| 3   | Builder (tick build, fix rounds, ship; `/build`; `/quick`)                                               | `models.builder` (`DF_BUILDER_MODEL`)                                                                    | `models.efforts.builder` else `models.effort` (`DF_EFFORT` via fallback)                                | Agent tool `model`/`effort`, values from `config.mjs agent builder`; instruction text in `commands/tick.md:5`, `commands/build.md:8`, `commands/quick.md:8`. Fallback: `agents/factory-builder.md:5` `model: sonnet` |
| 4   | Reviewer (tick 6.1/6.2, `/build` 5b, improve step 3.4)                                                   | `models.reviewer` (`DF_REVIEWER_MODEL`)                                                                  | `models.efforts.reviewer` else `models.effort`                                                          | Agent tool; frontmatter fallback `agents/factory-reviewer.md:5` `sonnet`                                                                                                                                             |
| 5   | Debugger (triage, unstick, validate; `/build` 4a; `/validate`)                                           | `models.debugger` (`DF_DEBUGGER_MODEL`)                                                                  | `models.efforts.debugger` (default `high`, so `DF_EFFORT` never reaches it unless the layer is removed) | Agent tool (`commands/validate.md:8`); fallback `agents/factory-debugger.md:5` `sonnet`                                                                                                                              |
| 6   | Researcher (needs-research; `/build` 4b)                                                                 | `models.researcher` (none)                                                                               | `models.efforts.researcher` (default `low`)                                                             | Agent tool; fallback `agents/factory-researcher.md:5` `haiku`                                                                                                                                                        |
| 7   | "Agent decides" researcher dispatch (blocked task, `blocked.agentDecides`)                               | **`models.builder`**, written in prose (`commands/tick.md:172`)                                          | not stated at that line; line 5's general rule implies `agent researcher` effort                        | Agent tool, `factory-researcher` with `model` = the builder model. Not a role, not resolvable by `config.mjs agent`; the orchestrator must run `config.mjs get models.builder` itself                                |
| 8   | Improver (inside the improve scan)                                                                       | `models.improver` (none)                                                                                 | `models.efforts.improver`                                                                               | Agent tool (`commands/improve.md:8`); fallback `agents/factory-improver.md:5` `sonnet`                                                                                                                               |
| 9   | Promoter (improve step 3b)                                                                               | `models.promoter` (none; not in `REQUIRED`)                                                              | `models.efforts.promoter` else `models.effort`                                                          | Agent tool; fallback `agents/factory-promoter.md:5` `sonnet`                                                                                                                                                         |
| 10  | Interactive commands' own session (`/build`, `/quick`, `/improve`, `/validate`, `/plan` run by a person) | none: the person's session model                                                                         | none: the person's session effort                                                                       | not set by the factory                                                                                                                                                                                               |
| 11  | Claude Code routine (`cloud init --routine`, `scripts/cloud.mjs:107-112`)                                | none: the routine runs `/dev-factory:tick` directly, so `tick.sh` and `models.orchestrator` are bypassed | none                                                                                                    | the routine's own model, chosen in `/schedule`                                                                                                                                                                       |

Things outside the factory that can also change the outcome (from the Claude Code 2.1.334 binary, not tested live):
`CLAUDE_CODE_EFFORT_LEVEL` takes precedence over `--effort` (function `Cb`, and the message `effort stays ... (set by
CLAUDE_CODE_EFFORT_LEVEL)`); `CLAUDE_CODE_SUBAGENT_EFFORT` and a configured default subagent model exist. The factory
neither sets nor checks any of them (`grep` finds no reference in the repo). The person's `~/.claude/settings.json` here
sets `model: opus` and `effortLevel: xhigh`, which matter for row 10 only.

Consumer state at the time of reading (a consumer repository's `.devfactory/config.json`, modified 05:47 today; an earlier
read in this session showed `researcher: "sonnet"`, a later one `"opus"`, so the file changed during the
investigation): every role `opus`, `effort: high`, `efforts: { debugger: high, researcher: high, improver: high,
reviewer: xhigh }`. User layer `~/.dev-factory/config.json`: `builder: opus`, `reviewer: opus`. `config.mjs agent
<role>` resolves builder/debugger/researcher/improver/promoter to `opus`/`high` and reviewer to `opus`/`xhigh`. All
valid today.

## 2. Roles without a key, and roles `agent` refuses

-   `config.mjs agent orchestrator` exits 3: `no such agent role: orchestrator` (verified; `:287`, `:661-667`). The
    orchestrator's model and effort are read with two separate `get` calls in `tick.sh:75-76` instead, and there is no
    single place that says "the pass runs with X/Y".
-   The scan session of `improve.sh` reuses the improver's keys (`:63-64`). So "improver" means two different
    operations (the scan orchestrator and the dispatched improver agent) that cannot be configured separately.
-   The "agent decides" dispatch (`commands/tick.md:172`) uses `models.builder` with the researcher agent. It has no key of
    its own, its effort is ambiguous, and it is only reachable as prose.
-   `models.promoter` is not in `REQUIRED` (`:72-82`). It exists in the defaults, so it cannot be "missing" unless a layer
    sets it to `null`; then `agentSettings` silently uses `models.builder` (verified: `promoter: null` with `builder: 5`
    gives `{"model":5,...}`).
-   `models.efforts.<role>` is only required for `improver`. For other roles the fallback to `models.effort` is
    intended, but there is an unintended interaction: `efforts` merges key by key with the defaults, so the default
    `efforts.debugger: high` and `efforts.researcher: low` always win over a project's or user's `models.effort` and over
    `DF_EFFORT`. A person who sets `models.effort: "low"` to save money still runs the debugger at `high`; a person who
    sets `models.effort: "max"` still runs the researcher at `low`. The only way out is to set each `efforts.<role>`.
-   `DF_EFFORT` does not affect the improve scan (row 2) or any role with a default `efforts` entry.
-   Can an operation run on an unintended model because its key is missing? Through config keys, only the promoter (null
    -> builder) and rows 10/11. Through bad values, yes, see section 3: an invalid Agent `model` value is refused by the
    tool, and the frontmatter model (`sonnet`, or `haiku` for the researcher) is what runs if the orchestrator retries
    without it. That retry behaviour is the orchestrating model's choice and is **unverified**.
-   An empty string is not caught: `reviewer: ""` validates, and `agent reviewer` prints `{"model":""}` (`??` does not
    replace `""`). A non-string such as `5` passes too.

## 3. What validate checks, and what Claude Code does with a bad value

`validate()` (`scripts/config.mjs:343-585`) checks `models.*` only through the `REQUIRED` loop (`:351-354`):
`undefined` or `null` gives `missing <key>`. There is no type, value, or allowlist check, and it reads `dig(config, ...)`
so env overrides are never checked. `test/config.test.mjs:167-168` only tests the "missing" message;
`:214-232` tests resolution order, and `agentSettings('wizard')` throwing.

`doctor.sh --ci` runs `validate` (`scripts/doctor.sh:141`) and both `tick.sh:37-43` and `improve.sh:38-42` stop the pass
on a doctor FAIL before Claude starts. So once `validate` checks models, both passes are already gated. Note the FAIL
line is only `config.json invalid (dev-factory config validate)`; the problem lines themselves are not printed by the
doctor (only `note:` lines are forwarded, `:142-146`), so the alert reason will not name the bad key.

What Claude Code 2.1.334 accepts (from `claude --help` and the binary's source text):

-   `--model <model>`: "Use an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name."
    Aliases in the binary: `Owe=["sonnet","opus","haiku","fable","best","sonnet[1m]","opus[1m]","fable[1m]","opusplan"]`.
    Known ids list `AMe` includes `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-0..4-8`, `claude-sonnet-5-5`,
    `claude-sonnet-5`, `claude-sonnet-4-0..4-6`, `claude-haiku-5-5`, `claude-haiku-4-5`, `claude-fable-5..5-2`,
    `claude-mythos-5..5-2`, `claude-3-5-haiku`, `claude-3-5-sonnet`, `claude-3-7-sonnet`. There is also a hidden
    `--include-unsupported-models`. The CLI does not reject an unknown name at parse time; an unknown model gets a 404 from
    the API and the session ends with "There's an issue with the selected model (<name>). It may not exist or you may not
    have access to it." (`error: "model_not_found"`). For `tick.sh` that means `is_error` in `last-pass.json`, the frontier
    is discarded and the pass fails; for `improve.sh` an rc only. Inferred from source, **not run**.
-   `--effort <level>`: help lists `low, medium, high, xhigh, max`. Parser `ADn` accepts those (trimmed, case-insensitive),
    `med` (alias for `medium`) and `ultracode` (maps to `xhigh` plus an "ultracode" mode). Anything else:
    `Warning: Unknown --effort value '<v>' — ignoring it and using the default effort.` on stderr, and the session runs.
    In `tick.sh` stderr goes to the log (`2>> "$LOG"`), so `models.effort: "ultra"` silently becomes the default effort.
    Inferred from source, **not run**.
-   Agent tool (subagent dispatch): input schema `model: enum ["sonnet","opus","haiku","fable"]` (`nCd`), `effort: enum
Ga = ["low","medium","high","xhigh","max"]`. `med`, `ultracode`, `claude-opus-5-5`, `opus[1m]` are all invalid
    here. The same enum is visible in this session's own Agent tool schema. A bad value is an input-validation error to
    the orchestrator, not a fallback by Claude Code.
-   Agent frontmatter `model:` is only a fallback; what values it accepts was not checked.

## 4. Per-model effort limits

Known (binary 2.1.334, function `TDn`): after parsing, effort is clamped per model with no message: `max` becomes
`high` when the model does not support max (`i$e`), `xhigh` becomes `high` when it does not support xhigh (`ICt`). The
`--effort` help text in the env-var docs says "after any silent downgrade for the selected model". Models that support
no effort at all (`zC`) ignore it. Support is decided by a capability lookup first (`GTt`, `dli`, `MR`), and a hard-coded
fallback list:

-   no effort at all: `claude-3-*`, `claude-opus-4-0`, `claude-opus-4-1`, `claude-sonnet-4-0`, `claude-sonnet-4-5`,
    `claude-haiku-4-5`
-   no `max`: the above plus `claude-opus-4-5`
-   no `xhigh`: the above plus `claude-opus-4-5`, `claude-opus-4-6`, `claude-sonnet-4-6`

Uncertain: which concrete model each alias (`haiku`, `sonnet`, `opus`, `fable`) resolves to on this account, and what
the capability lookup returns for current models, since it may come from data fetched at runtime. So the default
researcher (`haiku`, `low`) may run with effort ignored, and a `reviewer: xhigh` on a model without xhigh runs at
`high`; neither is an error. Because the table lives inside Claude Code and changes with releases, the factory should
not enforce it as an error. At most it can warn for the hard-coded ids above when a full id is configured, and say
that for aliases Claude Code decides.

## 5. Does doctor or the settings page show the resolved model and effort?

-   `dev-factory doctor` (`scripts/doctor.sh`): no. It prints only `config.json valid`/`invalid` (`:141`).
    `commands/doctor.md:5` runs `doctor.sh` and `config.mjs validate`; it does not mention models.
-   Settings page (`scripts/settings-lib.mjs:146-166`, rows from `settings/options.json:184-241`): it shows each
    `models.<role>` and `models.effort` with its value and source (`sourceFrom`), and `models.efforts` as one map. It
    does not show the effective effort per role (the `efforts.<role>` -> `models.effort` fallback), the orchestrator's
    effort (`models.effort` is titled "Default effort level"), the improve scan's pair, or the agent-decides dispatch. It
    shows no `env` for researcher, improver or promoter because none exists. An edit is checked with `validate()`
    (`settings-lib.mjs:259`), so whatever validate learns to check, the page refuses too.

## 6. Proposed fix (design, no code)

**Allowlist, not asking Claude Code.** Claude Code has no command that validates a model or effort without a session,
and starting one costs money. Use a small table in `config.mjs`:

-   Efforts: `low, medium, high, xhigh, max` (strict; refuse `med`/`ultracode` too so the same value is valid on both
    paths).
-   Models, two lists. `AGENT_MODELS = sonnet, opus, haiku, fable` (the Agent tool enum) for every dispatched role.
    `SESSION_MODELS` = those plus `best`, `opusplan`, the `[1m]` forms, and any id matching `^claude-[a-z0-9-]+$`, for the
    two session keys (`orchestrator`, and the scan key, see below). Refuse a full id for a dispatched role with a message
    that says why ("the Agent tool takes only sonnet, opus, haiku or fable").
-   Unknown ids that match the pattern but are not in a small known list: a `note:` (warning), not a problem, so a new
    model does not need a factory release. An escape hatch (for example `DF_ALLOW_ANY_MODEL=1`) is optional.
-   Put the lists in one exported constant with a comment naming the Claude Code version they were read from, and a
    test that `docs/reference.md` lists the same values.

**Where to check.**

-   `validate()`: for every `models.<role>` in `ROLES` plus `orchestrator`, and `models.effort` and every key of
    `models.efforts`: type is a non-empty string, value in the right list. Unknown keys under `models.efforts` (for
    example `wizard`) and under `models` are problems. Then validate the **resolved** values, `get()` with the env, so
    `DF_MODEL`, `DF_EFFORT` and the other overrides are checked and the message names the variable
    (`DF_EFFORT=ultra is not an effort level`). Add `models.promoter` to `REQUIRED`.
-   `agentSettings()` / `config.mjs agent <role>`: check the pair it returns and exit non-zero with the same message, so
    an interactive `/build` or `/quick` (which never run the doctor) stops before dispatch. The commands already say to
    run `agent <role>`; add "if it fails, stop and show the message, never dispatch without `model`/`effort`".
-   `tick.sh` and `improve.sh`: replace the two `get` calls with one `config.mjs agent orchestrator` (and `agent scan`
    or `agent improve-scan`) whose failure aborts before `claude -p` and records an alert. The doctor gate already runs
    `validate`, but this closes the gap if the doctor is changed and gives one source of truth.
-   Doctor: print the `validate` problem lines in the FAIL line or right after it, so the alert names the bad key.

**New roles.** Add `orchestrator` to `agentSettings` (model `models.orchestrator`, effort
`models.efforts.orchestrator` else `models.effort`). Decide whether the improve scan gets its own key
(`models.scan` or `models.improveScan`) or keeps sharing `improver`; at minimum document the sharing. Give the
agent-decides dispatch a resolvable form (`agent decider`, or say plainly it is `agent researcher` with
`model` from `agent builder`) instead of prose. Consider env overrides for researcher, improver and promoter for
symmetry, and decide whether `DF_EFFORT` should override the default `efforts` entries (today it cannot; either document
that or move the default per-role efforts out of `config.json` so `models.effort` really is the default).

**Doctor table.** `config.mjs models` (read-only; it must be added to `CONFIG_READS` in `scripts/guard-lib.mjs:1135`
if factory agents should run it) prints one row per operation: operation, role, model, effort, and where each came
from (`sourceFrom`: `DF_*` name, `project`, `user`, `file`, `default`, or `fallback: models.builder` / `fallback:
models.effort`), plus an `ok`/`FAIL` column. Rows: scheduled pass, improve scan, builder, reviewer, debugger, researcher,
agent-decides researcher, improver, promoter, and a line that interactive commands and routines use the person's own
session model. `doctor.sh` prints this table (as `ok` lines, `FAIL` for a bad value) and the settings page can add a
read-only "Effective per role" group from the same function.

**Tests** (`node --test test/*.test.mjs`, mostly `test/config.test.mjs`):

-   validate: a bad model (`fabel`), a bad effort (`ultra`), `med`, an empty string, a number, `null` promoter, an
    unknown `efforts` key, a full id on a dispatched role (refused) and on orchestrator (accepted), `opus[1m]` on
    orchestrator only; the shipped `config.json` stays valid.
-   env: `DF_MODEL=fabel`, `DF_EFFORT=ultra`, `DF_BUILDER_MODEL=claude-opus-5-5` each give one problem naming the
    variable; an empty variable is still "unset".
-   `agentSettings`: throws on an invalid resolved value; `orchestrator` resolves; the `efforts` fallback still works.
-   CLI: `config.mjs agent orchestrator` exits 0 and prints JSON; `agent builder` with a bad value exits non-zero with
    the message (spawn the script with `DF_CONFIG` pointing at a temp file, as the existing CLI tests do).
-   `tick.sh`/`improve.sh`: with `DF_CLAUDE_BIN`-style stubbing or a fake `claude` first on `PATH` (see
    `test/isolate-state.mjs`), a bad model stops the pass before `claude` is called and the alert names the key.
-   doctor: the table prints and a bad value is a FAIL (`test/doctor.test.mjs`).
-   docs/settings: `test/docs.test.mjs` or a new check that the allowed values in `docs/reference.md` match the
    constant; `settings-lib` refuses an invalid model edit.

**Who may make this change.**

-   `AGENTS.md:7`: changes to the factory are ordinary tickets done by a person or an interactive session; ticket roles
    are refused by a hook. The `improver` role may edit the factory source except the files in
    `agents/factory-improver.md:16`, which include **`config.json`**, `scripts/guard-*.mjs` and `settings.factory.json`.
    So the improver can change `config.mjs`, `tick.sh`, `improve.sh`, `doctor.sh`, `settings/options.json`,
    `commands/*.md`, docs and tests, but not a new default in `config.json` (for example `models.efforts.orchestrator`,
    or moving the default per-role efforts) and not `CONFIG_READS` in `scripts/guard-lib.mjs`. Either keep the change
    within `config.mjs` (reuse the existing `agent` and `validate` subcommands, which are already reads), or do it as a
    person or interactive session.
-   `AGENTS.md:9`: any behavioural change to `scripts/config.mjs`, `scripts/settings-lib.mjs`, `factory-settings.mjs`
    needs a test in `test/`.
-   `AGENTS.md:14`: a new setting goes in `config.json`, is validated in `config.mjs`, gets an entry in
    `settings/options.json` and is documented in `docs/reference.md`.
-   Ship it as a release: consumers run the installed copy (0.26.1 today), so a fix in source does nothing until the
    plugin is updated.

## Unverified

-   Runtime behaviour of `claude -p` with an unknown `--model` or `--effort`, and of an Agent call with an invalid
    `model`, was inferred from the binary's source text, not observed.
-   What the orchestrating model does after an Agent input-validation error (retry without `model`, or stop).
-   Which concrete model each alias resolves to, and the capability data for effort support.
