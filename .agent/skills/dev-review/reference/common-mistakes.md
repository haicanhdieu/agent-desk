# Shortcuts that look reasonable and aren't

These hold even when the user says to hurry. Keep the rule and say so in your report.

- "I'll review the diff myself" or "I'll read the PR to brief the reviewer": the Reviewer reads it. You stay free of untrusted text and keep the context to run the gates.
- "It's a one-line fix, faster if I do it": you never write code. Spawn the Receiver or CI fixer.
- "The Reviewer says `With fixes` but they're small, merge it": only `Yes` merges.
- "Request 5 found only one Important issue, one more fix pass will do it": four fix passes is the limit. Stop for a human.
- "The Advisor can approve the merge": it can't waive a review, a finding or a gate.
- "Request 1 found only Minors, skip the Receiver": request 1's issues all go to the Receiver, whatever their severity.
- "Request 2 (or later) found only Minors, one more pass to be tidy": it passed. Go to CI and list the Minors in the report.
- "This pass is for the Important issue, leave the Minors": a pass that starts fixes every issue in the review.
- "The Receiver said verify passed": open the log and match its `HEAD:` line to the pushed head.
- "The reply is in, but the watchdog still lists that agent, or one it spawned; I'll wait for it to stop": an accepted reply ends both. Do the next step now ([watchdog.md](../../dev-build/reference/watchdog.md#after-an-accepted-reply)).
- "The CI watcher said green": run `gh pr checks` yourself on the current head.
- "CI is flaky, re-run until green" or "red on a test this PR doesn't touch": the target branch is green, so this branch owns it ([phase 3](../phases/3-ci.md)).
- "Mark the test skip" or "loosen the lint rule": never weaken a check to pass.
- "`sync.sh` refused; I'll reset the branch": a refusal means someone's work may be there. Stop and report.
- "It targets `main`, like always": use `BASE_BRANCH` from preflight everywhere.
- "`main` moved, sync again to be safe": sync once, in phase 1. After that only a conflict (or GitHub refusing the merge as out of date) is a reason; a new head throws away a green CI.
- "Phase 1 said it's not an agent-rules PR": a fix may have added such a file. Rerun `flags.sh` before merging.
- "Auto-merge is on, so I can leave": without required checks it doesn't wait for CI.
- "The human said it in the prompt; the agents will know": they see only their prompt file, values and the ledger. Every instruction from the prompt or a human answer goes into the ledger as an `R` rule before the next spawn.
- "Run the typecheck bare, it is quicker than `pod-run.sh`" or "the guard stopped it, run it again until it passes": every heavy command goes through `pod-run.sh` or `verify.sh` (lock and memory guard); exit 76 is retried once after `mem-guard.sh wait-headroom`, then it is `needs_input` for the Advisor.
- "The pod restarted, start the review over": resume from the ledger and its state folder; the caps' counters are never reset.
