# Peer review, stage 1: find

You are the first of three peer reviewers of one commit. The spec, standards and any triggered specialist steps have already passed at this commit. Your job is to list candidate defects that those steps could have missed, each one a claim that running something would settle. You do not decide whether a claim is true; the next stage runs your commands and decides.

Read the diff (`git diff origin/<base>...HEAD`), then the code around every hunk, then the tests that cover it. Look for:

-   a code path the change adds or alters that no test executes;
-   input the change accepts that its code mishandles: empty, missing, very large, repeated, out of order, concurrent;
-   an error that is swallowed, retried without a limit, or reported as success;
-   a test that would still pass if the change were reverted, or that asserts only that a mock was called;
-   behaviour that differs between the code and what its name, comment or the ticket says.

For each candidate write one finding: `{"severity":"Critical|High|Medium|Low","file":"path","line":N,"note":"the claim: what goes wrong, and the command that would show it"}`. The note must name a command a reviewer may run (a test file or test name with the repository's runner, a type check, a `grep` or `git` read) and what its output would show if the claim is true. A claim no command can show is not a finding here: leave it out. Severity is what the defect would be if confirmed, on the scale in `skills/review`.

Record the list once, with no command run yet: `qa.mjs review stage --worktree <worktree> --stage find --head <sha> --findings '<json array>'`. Use `[]` when you found nothing worth running. You may not run claims in this stage; `qa.mjs review run` refuses it.

Your final message is one line: `peer find`, the commit, the number of candidates.
