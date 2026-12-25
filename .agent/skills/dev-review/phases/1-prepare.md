# Phase 1: Prepare (board and branch)

Ends with the card at `In review` and a `WORKTREE` rebased on the fresh target branch and pushed.

## 1. Spawn

Run `bash <main checkout>/scripts/detect-env.sh` and read its `mode=` line.

- **`mode=runner-pod`:** spawn the Board setter first, wait for its reply, then spawn the Branch syncer. The syncer may switch the main checkout to the PR branch, so nothing else may run then.
- **Anything else:** spawn both in one message.

- **Board setter** (skip when `ISSUE=none`).
- **Branch syncer**, with `PR`, `HEAD_BRANCH`, `BASE_BRANCH`. It runs `sync.sh`, resolves any rebase conflict, and pushes.

## 2. Check the replies

- **Board:** run `board.sh get <issue>` yourself; it must say `In review` (unless the board is unavailable: [No board](../SKILL.md#rules-in-every-phase)).
- **Syncer, `STATUS: done`:** keep its `WORKTREE` and `IN_PLACE`. All of these must hold:
  - with `IN_PLACE: yes`, `<worktree>` is the main checkout;
  - `git -C <worktree> status` shows no rebase in progress and a clean tree;
  - `git -C <worktree> merge-base --is-ancestor origin/<BASE_BRANCH> HEAD` succeeds (no new fetch: `sync.sh` just fetched, and a target that has moved since needs no new sync);
  - `gh pr view <pr> --json headRefOid --jq .headRefOid` equals `git -C <worktree> rev-parse HEAD`.
- **Syncer, `STATUS: refused`** (a dirty, mid-rebase or diverged worktree, unpushed commits, or a path holding something else; `sync.sh` checks these): someone's work may be there. Report and stop. Never delete, reset or stash to get past it.
- **Syncer, `STATUS: blocked`** (the two sides of a conflict want different behavior): ask the [Advisor](../reference/decisions.md). Decided: spawn the syncer again with the ruling in `DECISIONS`. `needs_human`: `git -C <worktree> rebase --abort`, then [Blocked](../reference/blocked.md).

## 3. Flags

Run `flags.sh <worktree> <BASE_BRANCH>` yourself.

- **Sensitive** (`SENSITIVE=yes`, or the syncer's `SENSITIVE: yes`): add the `review:sensitive` label if missing ([sensitive paths](../../../../docs/conventions/git-workflow.md#sensitive-paths)). Every Reviewer in this run then spawns at effort `high`, which the repo requires for these paths.
- **`AGENT_RULES=yes`** (the PR changes agent rules or CI): review, fix and get CI green as usual, but don't merge in phase 4; a human merges it.

Then go to [phase 2](2-review-loop.md).
