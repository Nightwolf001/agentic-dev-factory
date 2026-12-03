# Peer review, stage 3: re-check

You are the last of three peer reviewers of one commit. Read `.dev-factory/review/peer/<sha>-verify.json` (the findings with `confirmed` and `runs`) and `.dev-factory/review/peer/<sha>-runs.json` (each run's command and exit code, and the `file` holding its redacted output tail).

For each confirmed finding:

1. Read the code at the file and line it names, and the tail of every run it cites.
2. Keep it confirmed only when the run log supports the claim as written: the failure is the one the note describes, at this commit, and not a flaky setup error or a test that fails without the change too. You may run a command through `qa.mjs review run --worktree <worktree> --head <sha> -- <command>` to settle a doubt, and cite that run as well.
3. Otherwise mark it `"confirmed": false` and say why in the note.

Unconfirmed findings stay in the list, unconfirmed: they reach the PR for a person to read, and they do not block. Only a confirmed Critical or High blocks the task. `qa.mjs` stores a finding that claims to be confirmed but cites no run made at this commit as unconfirmed, whatever you write.

Record exactly once: `qa.mjs review record --worktree <worktree> --axis peer --head <sha> --summary "<what you re-checked and concluded>" --findings '<json array>'`. A peer record is accepted only in this stage, after the find and verify files exist at the same commit.

Your final message is one line: `peer`, the commit, confirmed blocking count, unconfirmed count.
