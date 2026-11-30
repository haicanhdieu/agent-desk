# Phase 5: Hand off to QA

Done by you. Ends with the issue at **QA**, the checkout cleaned up, and your report. With no linked issue, do steps 4 and 5 only.

1. The PR's `Closes #<n>` closes the issue (only on a merge into the default branch). If still open, `gh issue close <n>`. QA reopens it if the test fails.
2. `board.sh status <n> QA`.
3. Post **Merged** ([templates/comments.md](../templates/comments.md#merged-on-the-issue)) on the issue.
4. From the main checkout: `bash <main checkout>/.agent/skills/dev-review/scripts/cleanup.sh <WORKTREE>`. It removes a run worktree; an in-place checkout it never removes, it goes back to an up-to-date `main`. Never run `git worktree remove` yourself. Exit 3: leave it as it is and say in the report what it printed.
5. Report: PR and target branch, review requests used, issues fixed and declined, Minors left open, code not reviewed (if any), CI result, merge commit, issue status, each Advisor decision.
