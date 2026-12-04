# Phase 4: Merge

Done by you. Ends with the PR `MERGED` (then `ledger.sh check <ledger> merged x`); then [phase 5](5-qa-hand-off.md).

Check every gate yourself, on the current head, right before merging. Never from an agent's report.

1. **Not an agent-rules or CI PR:** `flags.sh <worktree> <BASE_BRANCH>` says `AGENT_RULES=no`. Otherwise post **Waiting for a human merge** ([templates/comments.md](../templates/comments.md#waiting-for-a-human-merge-on-the-pr)), leave the card at `In review`, report and stop ([git-workflow.md §7 rule 7](../../../../docs/conventions/git-workflow.md#7-rules-for-ai-agent-authored-changes)).
2. **Review allows it:** the last review request was clean, or was request 3 and passed ([phase 2](2-review-loop.md#2a-request-a-review)).
3. **Up to date:** `git -C <worktree> fetch origin <BASE_BRANCH>` then `git -C <worktree> merge-base --is-ancestor origin/<BASE_BRANCH> HEAD` succeeds, and `gh pr view <pr> --json headRefOid --jq .headRefOid` equals `git -C <worktree> rev-parse HEAD`.
4. **Same target:** `gh pr view <pr> --json baseRefName --jq .baseRefName` still equals `BASE_BRANCH`.
5. **CI green on that head:** your own `gh pr checks <pr>` shows every check passed.

```sh
gh api repos/{owner}/{repo}/branches/<BASE_BRANCH, URL-encoded>/protection --jq '.required_status_checks.checks | length' 2>/dev/null
```

- **Required checks configured (non-zero):** `gh pr merge <pr> --squash --auto --delete-branch`, then watch until it merges.
- **None (zero or no protection):** auto-merge would not wait, so wait yourself: confirm `gh pr checks <pr>` all green on the current head, then `gh pr merge <pr> --squash --delete-branch`.

The squash title is the PR title (Conventional Commits). Confirm:

```sh
gh pr view <pr> --json state,mergeCommit --jq '.state + " " + .mergeCommit.oid'   # must say MERGED
```

If the target moved and the merge is refused as out of date, go back to [phase 3](3-ci.md).
