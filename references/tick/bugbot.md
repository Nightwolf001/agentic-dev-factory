# The Bugbot round

Read by the scheduler pass (`commands/tick.md` section 5) when `review.bugbot` is true. Section numbers below are that command's.

### Bugbot (only when `review.bugbot` is true)

After a PR is opened or a fix is pushed, `skills/ship` has posted the `review.bugbotComment` comment (default `bugbot run`), which starts the review. Then, for each `inReview` task:

0. A reply from `review.bugbotAuthor` saying Bugbot is disabled for this repository means there will be no review: treat the PR as clean, do not wait, and say once in the exit summary that `review.bugbot` is on for a repository where Bugbot is off.
1. Watch: the review is finished when the `Cursor Bugbot` check on the head commit is no longer pending (`gh pr checks <N>`); keep to the pass, never wait more than a few minutes, and pick it up next pass if it is still running.
2. Read its unresolved threads (`gh api graphql` with a `reviewThreads` query, each thread's id, path, line and first comment, by `review.bugbotAuthor`). None: COMMENT `[dev-factory] phase: bugbot clean` and go on.
3. Some: count the `bugbot fix` entries of its phase history (`node "${CLAUDE_PLUGIN_ROOT}/scripts/comment.mjs" phases --file <comments file>`); at `caps.maxBugbotRounds` go to section 6 with reason `bugbot not clean after <n> rounds`. Otherwise COMMENT `[dev-factory] phase: bugbot fix round=<n>` and run a fix pass (as above) with the threads verbatim; if a finding needs diagnosis (a bug, a failing behaviour), the builder debugs it as in section 4 step 5 first.
4. When the fix has shipped (section 4 step 7 posts the Bugbot comment again), resolve each thread the commit answered: `gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:"<id>"}){thread{isResolved}}}'`. Resolve only threads the fix actually addressed; leave one that was disputed or not fixed, and say why in the task comment. The next pass reads Bugbot's new findings.
