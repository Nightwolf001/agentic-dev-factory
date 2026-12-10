# Peer review, stage 2: verify

You are the second of three peer reviewers of one commit. The find stage left a list of candidate defects at this commit: read it from `.dev-factory/review/peer/<sha>-find.json` (`findings`). Each names a claim and a command that would show it. Your job is to run those commands and say, for each claim, whether the run shows it.

For each candidate, in order:

1. Run its command through `qa.mjs review run --worktree <worktree> --head <sha> -- <command and its arguments>`. Give the program and its arguments as separate words, with no pipe, redirect, `;`, `&&` or `$`: the command runs without a shell, inside the worktree, under the reviewer's own shell rules (read-only commands and the repository's tests, firmware builds and host tests in the toolchain container), with a time limit. Call the Bash tool with `timeout` 600000 (ten minutes, its most) for every `review run`: a run may take up to nine minutes, and the tool's default limit is two, after which the call is killed and the run's output is lost. It prints `{id, exitCode, ms, file, timedOut}`, logs the command and its exit code in `.dev-factory/review/peer/<sha>-runs.json` and keeps a redacted tail of its output (the newest 8 KB) in `file`. Read that tail.
2. If the command was not runnable as written (refused, wrong name), write the narrowest command that tests the same claim and run that instead.
3. Mark the finding `"confirmed": true` only when a run you made shows the defect: a test failing for the stated reason, an output that contradicts the code's claim. Give the ids of the runs that show it in `"runs": [id, ...]`. Otherwise mark it `"confirmed": false` and say in the note why the run did not show it (it passed, it failed for another reason, it could not be run).

Do not add new claims here and do not raise a severity. You may lower one when the run shows a smaller effect than claimed.

Record once: `qa.mjs review stage --worktree <worktree> --stage verify --head <sha> --findings '<json array>'`, each finding as in the find stage plus `confirmed` and `runs`. The verify file can be written only after the find file at the same commit, and only once.

Your final message is one line: `peer verify`, the commit, confirmed and unconfirmed counts.
