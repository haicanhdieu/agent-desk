# Phase 2: Review loop (request, receive, request again)

Ends with a review that **passes** (go to [phase 3](3-ci.md)) or a stop for a human.

```text
request 1 --no issue--> CI
    | any issue, Minor-only included
    v
receive 1 (fix all) -> request 2 --passes: no Critical or Important--> CI
                           | any Critical or Important
                           v
                       receive 2 (fix all, Minors too) -> requests 3 and 4, the same way
                                                              | any Critical or Important
                                                              v
                                                          receive 4 -> request 5 --passes--> CI
                                                                           | does not pass
                                                                           v
                                                                     STOP: a human reviews
```

**The rule:** request 1's issues are all fixed, whatever their severity. From request 2 on, only a Critical or Important issue starts another fix pass, and a pass that starts fixes every issue in that review, Minors too. Five requests is a cap, not a target.

## 2a. Request a review

Spawn the **Reviewer** with `REQUEST` = 1 to 5. From request 2, also give `LAST_SHA` (the head the previous request reviewed) and `EARLIER` (URLs of earlier review and fix comments). It follows `superpowers:requesting-code-review`, posts one **Review** comment on the PR (also when it finds nothing), and replies with counts and a verdict.

**Check the reply** before acting on it:

1. `SKILLS` lists `superpowers:requesting-code-review`.
2. `REVIEWED_SHA` equals `git -C <worktree> rev-parse HEAD`, and the worktree is still clean.
3. The comment exists (`gh api repos/<REPO>/issues/comments/<id> --jq .body`), and its header, counts and `Ready to merge` line match the reply.
4. The verdict matches the counts: `Yes` exactly when there is no Critical and no Important issue. Anything else is a broken reply: send it back once to correct the verdict or list the missing issue. Never settle the mismatch yourself.

**Decide**, then `ledger.sh check <ledger> review <x|-> <REQUEST>/5` (`x` when it passes):

| Request | Result                                                          | Next                                                     |
| ------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| 1       | no issue of any severity (passes)                               | phase 3                                                  |
| 1       | any issue, Minor-only included                                  | 2b, all issues                                           |
| 2 to 5  | 0 Critical **and** 0 Important, with or without Minors (passes) | phase 3; open Minors go in the report, not to a fix pass |
| 2 to 4  | any Critical or Important                                       | 2b, all issues, Minors too                               |
| 5       | any Critical or Important                                       | **stop for a human**                                     |

For the stop after request 5: follow [Blocked](../reference/blocked.md). The comment names what is still open and what the four fix passes tried. Don't ask the Advisor, don't spawn another fix, don't merge.

## 2b. Receive the review

Spawn the **Receiver** with `ROUND` = 1 to 4, `REVIEW_URL`, `REVIEW_FILE` (the review body you saved to the run's state folder, `review-<REQUEST>.md`) and `VERIFY_LOG` (`<state folder>/review-verify-<ROUND>.log`). It follows `superpowers:receiving-code-review`: it checks each issue against the code, fixes what holds, pushes back with evidence on what doesn't, commits, runs the gate, pushes, and posts one **Fixes** comment.

**`STATUS: blocked`** (an unclear issue, two valid fixes, a gate it can't get green, or `MEMORY: needs_input`: the memory guard stopped a command twice): ask the [Advisor](../reference/decisions.md), then spawn the Receiver again with the ruling. It keeps the same `ROUND`.

**Check the reply:**

1. `SKILLS` lists `superpowers:receiving-code-review`, plus `superpowers:test-driven-development` if it fixed any bug or behavior.
2. The PR head (`gh pr view <pr> --json headRefOid`) equals `git -C <worktree> rev-parse HEAD` and its `HEAD`; the tree is clean.
3. `VERIFY_LOG` has `VERIFY: PASS`, no `FAIL:` line, and its `HEAD:` line equals that head. With no code change (everything declined), no log is needed and the head must be unchanged.
4. Nothing was weakened. This must print nothing:
   `git -C <worktree> diff <LAST_SHA>..HEAD | grep -nE '^\+.*(@ts-ignore|@ts-expect-error|eslint-disable|\.skip\(|\.only\(|(v8|c8|istanbul) ignore)'`
   Also read `git -C <worktree> diff --stat <LAST_SHA>..HEAD` for deleted tests and touched thresholds, baselines or configs. A hit goes back to the Receiver once with the line quoted in `NOTE`.
5. The Fixes comment exists and has a row for every issue number in the review: `Fixed` with a commit sha, or `Declined` with evidence.
6. Rerun `flags.sh <worktree> <BASE_BRANCH>`: a fix may have added a sensitive or agent-rules file.

Then `ledger.sh check <ledger> "fix passes" - <ROUND>/4`. You don't re-judge the findings. The next request does that, with fresh eyes, which is why there is always a request after a fix pass. Then go back to 2a.
