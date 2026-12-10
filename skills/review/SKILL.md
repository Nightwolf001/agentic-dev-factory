---
name: review
description: The two-step review protocol for a ticket's commit, spec first then standards, with the finding format and severity scale. Used by factory-reviewer, and by the builder when fixing findings.
---

# Review

Repository skills: `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get repoSkills.review` prints the skills this repository adds to this phase (an error or `[]` means none). Invoke each one with the Skill tool before you start; they are the repository's own rules for review, and they add to the steps below, never replace them.

Before the diff, read the files `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get review.readFirst` lists (a repository's conventions, an architecture note; `[]` or an error means none): a reviewer who has not read them judges against its own taste. Two steps, two fresh reviewers, in this order. Step 2 cannot be recorded until step 1 is clean at the same commit; `qa.mjs` refuses it.

| Step | Axis        | Question                                                             | Blocks on                 |
| ---- | ----------- | -------------------------------------------------------------------- | ------------------------- |
| 1    | `spec`      | Does the commit do what the ticket asks, and nothing it did not ask? | Critical or High findings |
| 2    | `standards` | Is it built the way this repository requires, and safe to run?       | Critical or High findings |

On the `spec` step, a decision an agent made without a person (`decisions` in the run's run.json, which the prompt passes) is a criterion the change must meet like any acceptance criterion; a decision outside the ticket's stated scope is a High finding, since nobody who owns the ticket chose it.

Specialist steps run after step 2 only when the diff touches matching paths (`review.specialistAxes` in `config.json`; `qa.mjs review status` lists the triggered ones in `triggered`). They use the same finding format and block on Critical or High, and `verify --require-review` needs every triggered step clean:

| Axis       | Triggered by                                                                | Checklist                                                                                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`     | Prisma schema, migrations                                                   | A NOT NULL column added without a default is breaking; a foreign key without an index; N+1 queries and the eager-load fix; raw SQL built by interpolation is Critical; safe to run forward and to roll back, stated for every migration |
| `infra`    | Workflows, Terraform, compose, devcontainers, process managers              | Secrets never in the file or logs; pinned versions; health checks and restart behaviour; a change to a production pipeline is flagged for a person, not approved                                                                        |
| `security` | Auth, secret and token code                                                 | Authn and authz on every new path; token and secret handling and logging; input validation at the edge; no sensitive value in a test fixture                                                                                            |
| `firmware` | ESP-IDF and PlatformIO config, pin headers, C and C++ under `firmwareGlobs` | [`firmware.md`](firmware.md): task watchdog, unchecked `esp_err_t`, FreeRTOS stack sizes in bytes, ISR safety, the API against the pinned IDF version, `pin-lint.mjs` on the pin maps, strapping, flash, PSRAM and USB pins             |
| `hardware` | KiCad files (`*.kicad_*`)                                                   | [`hardware.md`](hardware.md): KiCad ERC and DRC through kicad-cli, the netlist through `pin-lint.mjs` (pins and the EN RC delay); schematic and layout review (G2, G3) stay a person's                                                  |

## The peer step (review.peer)

When `review.peer.enabled` is on, one more step runs after every specialist step is clean, as three fresh reviewers in turn, each with its stage's prompt (`skills/review/peer/`, or the folder `review.peer.promptsFrom` names inside the repository):

| Stage     | Does                                                                                                    | Ends on                                                    |
| --------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `find`    | Lists candidate defects, each with the command that would show it                                       | `qa.mjs review stage --worktree <worktree> --stage find`   |
| `verify`  | Runs each claim's command through `qa.mjs review run` and marks it `confirmed` only when a run shows it | `qa.mjs review stage --worktree <worktree> --stage verify` |
| `recheck` | Re-reads each confirmed finding against the code and the run log, drops what the log does not support   | `qa.mjs review record --worktree <worktree> --axis peer`   |

Three rules hold it together. Only the recheck stage records the axis. Only a confirmed Critical or High finding blocks, and a finding counts as confirmed only when it cites runs made through `qa.mjs review run` at the same commit: executing code settles a claim, reading does not. Only the scheduler skips the step (when the prompts cannot be read), with the reason; a reviewer never does. `qa.mjs review run` takes the program and its arguments as separate words and runs them without a shell, inside the worktree, under the reviewer's own shell rules, with a time limit, and logs each command, its exit code and a redacted tail of its output.

Any new commit (a fix, a QA case change) invalidates both records: review starts again from step 1 at the new head. After the configured number of fix rounds (`caps.maxFixRounds`) a ticket that is still not clean is blocked for a person.

## Finding format

`{"severity": "...", "file": "path/from/repo/root", "line": 42, "note": "what is wrong and what would fix it"}`. File and line are mandatory, so every finding can be checked. The counts are computed from the findings by `qa.mjs`; they cannot be reported separately.

## Severity

-   Critical: data loss, security hole, broken build or migration.
-   High: an acceptance criterion not met, a defect users will hit, a mandatory repository rule violated, a test that does not test what it claims.
-   Medium: maintainability, naming, missing edge-case test that is not an acceptance criterion.
-   Low: style and nits the formatter does not catch.

Medium and Low findings do not block; they are listed in the PR body for the human reviewer.

## Module design (standards step)

The standards reviewer invokes `mattpocock-skills:codebase-design` with the Skill tool before reading the diff, when that plugin is on in the pass (an unknown skill is skipped and said so in the summary). With its vocabulary it flags as Medium a change that makes a module shallower than it was: an interface that grew without hiding more, logic split across files that change together, a seam a test cannot reach. It is never High on its own: design is a judgment, and a working change is not held back for it.

## Test quality (standards step)

A test is how the next person knows the change works, so the standards step reads every test the diff adds or changes against the code it claims to cover:

-   A test that mocks the unit under test is High: it tests the mock, so it passes whatever the unit does.
-   A test that would pass with the change reverted is High: it does not test the change. Judge it by reading the assertions against the diff (what would each assertion see without the change?). The standards reviewer cannot revert the change; a claim that needs a run to settle belongs to the peer step, which executes it.
-   An assertion that only checks that a mock was called, with no check of what the unit returned or changed, is High when it is the only check of an acceptance criterion, Medium otherwise.
-   A snapshot accepted without review (a new or rewritten snapshot no assertion reads) is Medium.
-   A skipped or focused test left in (`.skip`, `.only`, `xit`, `fit`, `test.todo` standing in for a criterion) is High.
-   A missing edge-case test that is not an acceptance criterion stays Medium, as before.

## Agent docs (standards step)

When the repository has `agents-standard.json` at the commit under review, the standards reviewer runs `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" docs check --worktree <worktree>`: a failure is High, because the repository's CI fails on it. A change to behaviour that a component `AGENTS.md` or a `docs/agents/` doc describes, with that doc left as it was, is Medium. A fact added to a second doc instead of the one that holds it is Low. Any edit to a `## Learned rules` section by the builder is High: the promoter owns those sections.

## Learnings (standards step)

Learnings are written at ship, so the reviewer does not run the check; `qa.mjs learnings check` runs there. The standards reviewer flags as a High finding any learnings file committed into the repository (`docs/plans/*/learnings.md` or similar): learnings live in the PR body, short and scoped. It also checks the diff and tests for real identifiers: fixtures use invented emails, phone numbers, tokens and device serials.

## For the builder fixing findings

Fix every Critical and High finding, commit, then run QA again from `start` (a new commit invalidates the old run). Do not argue a finding away in a comment: if one is wrong, say so in the commit message with the evidence and let the next round decide. Never edit anything under `.dev-factory/review/`.

## What this review is and is not

The reviewers are separate sessions with their own context and a read-only shell, run by the scheduler, but they are the same model family as the builder. It catches what the builder's own context hid; it does not replace a person's review of the PR. Under `autoMerge` the scheduler may merge a small or labelled PR before a person reads it, so these reviews and the QA record are all the checking such a PR gets.
