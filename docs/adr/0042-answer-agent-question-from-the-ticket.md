# 0042. Answer an agent's question from the ticket

- Status: Accepted
- Date: 2026-11-30
- Source: [Agent question reply design](../superpowers/specs/2026-11-30-agent-question-reply-design.md); [plan](../superpowers/plans/2026-11-30-agent-question-reply.md); issue #242

## Context

When an agent asks a question the run waits (Needs you, then Paused) and a person could answer only from the run page. People already work on the issue or pull request, so they should be able to answer there. This amends [0013](0013-webhook-and-polling-intake.md) (commands), [0020](0020-idle-session-and-resume.md) and [0022](0022-paused-runs-and-session-expiry.md) (waiting and resume).

## Decision

- **Reserved command.** A comment whose first line starts with `/reply ` is a reply, handled by intake before rule routing. `reply` is a reserved command name: rule create and update reject it, so a rule can never swallow an answer.
- **Question comment.** When a run enters Needs you, the worker posts one `question` comment (the agent note quoted with `> `, redacted, at most 500 characters, plus the `/reply` hint). The paused comment carries the same hint.
- **Who may reply.** Authorized author association, a linked Agent Desk user, and `run:update` at project level (`own` or `any` against the run owner), checked in the intake `withOrg` transaction in the order of [0036](0036-rbac-permissions-roles-scope.md). The desk's own and other bots' comments are ignored.
- **Which run.** Exactly one run of the comment's project and ticket must be waiting (idle, or paused on a question with a kept session); zero or several mean the reply is ignored.
- **Delivery.** After the transaction commits, intake sends the Temporal update `replyRun` (update id `reply-<commentId>`). The workflow accepts it from idle or parked needs_input, resumes with a `reply` resume note and writes one lifecycle event "Answered from the ticket by @login".
- **Data.** The reply text is never stored in Postgres; it travels in the update argument and the pod `RESUME_NOTE`. No cap of ours: the ticket source bounds it. Outcomes go in `inbound_events.outcome`. No migration.

## Consequences

Answers work from the ticket for claude, codex and opencode without a runner change. Workflow code is under `patched('ticket-reply')` so running histories replay.

A Stop or Finish accepted in the same window as an answer wins, and the answer is dropped without a ticket comment. Intake has already recorded `reply_delivered`. Accepted: the person who stopped or finished the run made the later decision, and the run's own Stop or Finish comment tells the ticket what happened.
