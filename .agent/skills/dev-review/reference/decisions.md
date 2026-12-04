# Questions and concerns: the Advisor

The **Advisor** (tier `medium`, effort `high`, read only) rules on anything a subagent raises that would otherwise wait for a human. It decides from the project's rules, ADRs and the ticket, or says a human must decide. It is the same agent as `dev-build`'s: spawn it as [prompts/README.md](../prompts/README.md) says, with the prompt file `<main checkout>/.agent/skills/dev-build/prompts/advisor.md`, only when nothing else is running in the worktree. Its values and the checks on its reply are in [dev-build's reference/decisions.md](../../dev-build/reference/decisions.md) (`WORKFLOW: dev-review`, `SUBJECT` the PR and its issue, `WHERE` the worktree).

## When to ask

- A subagent replies `blocked` with a `QUESTION`: a conflict where both sides want different behavior, an unclear review issue, two valid fixes, a gate it can't get green.
- A subagent's `CONCERN` is not `none` and it could change what happens next. A concern that is only information goes in your report instead; don't spend a call on it.
- The Receiver and Reviewer disagree for a second time on the same issue and a request is still left.
- A stop condition: the CI attempts are used up, an agent failed twice, no CI checks, a merge refused for a reason phase 3 does not cover. Give the evidence and every earlier attempt; it must rule the next action.

## When not to ask

These are settled here:

- Preflight `STOP`, and the Branch syncer replying `refused`.
- Review request 3 not passing: stop for a human. That is the cap the user set, and no ruling extends it.
- An agent-rules or CI PR waiting for a human merge.
- Lowering an issue's severity, skipping a request, or merging without a passing review. The Advisor can say how to fix, never waive (MUST ESCALATE 12).
- A secret in a commit, log or output: block and tell a human now.

## Limits

At most **8** calls per run. Keep a list of questions and decisions. A repeat, or an agent contradicting a decision, still goes to the Advisor, which escalates it (MUST ESCALATE 11).

## Act on its reply

Check it first: all sections present; go through the [MUST ESCALATE list](../../dev-build/reference/escalate.md) yourself; open its top source and confirm what it says; no contradiction with an earlier decision.

After each call, `ledger.sh check <ledger> Advisor - <n>/8`.

- **decided:** post **Advisor decision** ([templates/comments.md](../templates/comments.md#advisor-decision-on-the-pr)) on the PR; add it to the ledger as a `D` rule (`ledger.sh rule <ledger> D "Advisor <HH:MM>" <<'EOF'`, one line in your own words); give the decision to the asker and every later agent in `DECISIONS`; add its `JUDGMENT CALLS` line to the PR body (`gh pr edit`) and your report. A decided ruling on a CI cap or a failed agent grants one more attempt of that kind.
- **needs_human**, a failed check, the cap, a repeat or a contradiction: [Blocked](blocked.md), with its `HUMAN QUESTION` as the one question.
