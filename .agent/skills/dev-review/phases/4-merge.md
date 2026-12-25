# Phase 4: Merge

Done by you. Ends with the PR `MERGED` (then `ledger.sh check <ledger> merged x`); then [phase 5](5-qa-hand-off.md).

Check every gate yourself, on the current head, right before merging. Never from an agent's report.

1. **Not an agent-rules or CI PR:** `flags.sh <worktree> <BASE_BRANCH>` says `AGENT_RULES=no`. Otherwise post **Waiting for a human merge** ([templates/comments.md](../templates/comments.md#waiting-for-a-human-merge-on-the-pr)), leave the card at `In review`, report and stop ([git-workflow.md §7 rule 7](../../../../docs/conventions/git-workflow.md#7-rules-for-ai-agent-authored-changes)).
2. **Review allows it:** the last review request passed: no issue at all on request 1, no open Critical or Important on requests 2 to 5 ([phase 2](2-review-loop.md#2a-request-a-review)).
3. **No conflict:** `gh pr view <pr> --json mergeable --jq .mergeable` says `MERGEABLE` (`UNKNOWN`: ask again shortly; `CONFLICTING`: back to [phase 3](3-ci.md)). Being behind the target branch is fine: don't sync, merge the green head. Also `gh pr view <pr> --json headRefOid --jq .headRefOid` equals `git -C <worktree> rev-parse HEAD`.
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

If GitHub refuses the merge for a conflict, go back to [phase 3](3-ci.md). If it refuses it as out of date (branch protection requires it), spawn the **Branch syncer** as in [phase 1](1-prepare.md#2-check-the-replies), then go back to phase 3.
