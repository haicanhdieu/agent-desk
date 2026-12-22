# Phase 3: Get CI green

Ends with every check green on the current head, confirmed by your own `gh pr checks`; then [phase 4](4-merge.md).

1. `gh pr view <pr> --json mergeable --jq .mergeable` (`UNKNOWN`: GitHub is still working it out, ask again shortly). Only on `CONFLICTING`, spawn the **Branch syncer** again and check it as in [phase 1](1-prepare.md#2-check-the-replies). A target branch that only moved ahead needs no sync: keep the head and its CI result.
2. `gh pr ready <pr>` if it is a draft.
3. Spawn the **CI watcher** with the expected head (`git -C <worktree> rev-parse HEAD`). It waits for every check and returns each result and, per failure, the run id, the failed-log tail, and how the same job did on the latest run of the target branch. It changes nothing.

Check its reply: `HEAD` must be the head you gave. If all green, confirm with your own `gh pr checks <pr>`; never decide green from its words. No checks reported at all is a stop condition (Advisor), not green. On a failure, classify it from the log tails (read more with `gh run view <run-id> --log-failed`):

- **Format or lint only:** run `bash <main checkout>/.agent/skills/dev-review/scripts/pod-run.sh <worktree> fix` yourself, commit, push, watch again. No agent.
- **Caused by this PR:** save the log tail to a state-folder file (`ci-log-<n>.txt`) and spawn the **CI fixer** with the failing job and that file. Check its reply: `SKILLS` lists `superpowers:systematic-debugging`, `git -C <worktree> log --stat <head before>..HEAD` shows its commit, and the diff has no skipped or deleted test, `@ts-ignore`, `any`, lint disable, or touched threshold, baseline or config. Then run `verify.sh <worktree> origin/<BASE_BRANCH> > <state folder>/ci-verify-<n>.log 2>&1`; it must print `VERIFY: PASS`. A `MEMGUARD:` line means the memory guard stopped a job: `bash <main checkout>/.agent/skills/shared-scripts/mem-guard.sh wait-headroom 2048 --timeout 900` and run it once more; stopped again is a stop condition (Advisor), never green. Push with `--force-with-lease` and watch again.
- **Anything else is also caused by this PR.** The target branch is green and the PR merges into it, so a red check is this branch's (its code, a stale base, or a shared fixture, snapshot, type or coverage floor it moved), even if the failing test is in a file the PR never touched. Don't write "unrelated" or "pre-existing" unless proven: `gh run list --branch <BASE_BRANCH> --workflow <workflow> --limit 3 --json conclusion,headSha` shows the target red on that job. Even then the CI fixer fixes it, and the Advisor is told so.
- **Flaky test:** a failure, not an excuse. The CI fixer makes it deterministic. Don't re-run until green.
- **Infra error only** (job never started, runner lost, a third-party call timed out, nothing about the code in the log): re-run that one job once (`gh run rerun <run-id> --failed`) and note it. A second infra failure of the same job is a stop condition (Advisor).

After each watch, `ledger.sh check <ledger> "CI green" <x|-> @<head>`; after each CI fixer, `ledger.sh check <ledger> "CI fixes" - <n>/6`. Limit: 6 CI fix attempts, then one last CI fixer at effort `high` given every earlier attempt's log tail and diff summary as `ATTEMPTS`. If that is red too, ask the [Advisor](../reference/decisions.md) with the job, last log tail and each attempt; [Blocked](../reference/blocked.md) only on its `needs_human`.

**New production code after the review.** If a CI fix or a conflict resolution changed production code the PR had not changed before, and fewer than 5 review requests are used, go back to [phase 2](2-review-loop.md) for the next request (the same cap and table apply). If none is left, go on and name that code in the report as not reviewed.
