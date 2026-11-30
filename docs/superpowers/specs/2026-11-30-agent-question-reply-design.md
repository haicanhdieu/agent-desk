<!-- dev-plan: kind=spec id=agent-question-reply rev=2 hash=3af21b860e19 source=issue#242 -->
# Agent question reply from the ticket design

Status: accepted (ADR-0042). Sensitive paths: webhooks (intake), auth (reply authorization), run Job/runner (resume note in the Job env).
Source: issue #242

## Summary

When an agent asks a question, the run waits (Needs you, then Paused) and the person can only answer from the run page in Agent Desk. After this change, Agent Desk posts the agent's question as a comment on the issue or pull request, and a person answers there with a comment starting `/reply `. The reply reaches the waiting agent and the run resumes. Any other comment leaves the run as it is.

## Business rules

Confirmed by the human at planning time.

### Goal

Answer an agent's question by commenting on the ticket (issue or PR conversation), without reopening the run in Agent Desk; the run resumes with that answer.

### Actors

| Actor                                                                                                                | May do                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run owner (linked Agent Desk user, authorized association)                                                           | Answer with `/reply <text>` on a run they own.                                                                                                            |
| Other person with `run:update` (`any`) on the project, linked, authorized association                               | Answer with `/reply <text>` on any run of that project.                                                                                                   |
| Other ticket commenters (no authorized association, no linked account, or no `run:update` on that run), bots         | Nothing: their comments never resume a run.                                                                                                               |
| Agent Desk (bot)                                                                                                     | Posts the question comment and the paused comment with the reply guidance. Its own comments are never replies.                                            |

### Rules

Surface: API (the ticket comment arrives as a webhook or poll event at intake; the outermost surface the change reaches is the ticket board, driven through the fake board in e2e) (the run page change is banner copy only).

| Id    | Category   | Rule                                                                                                                                                                    |
| ----- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | positive   | When a run enters Needs you, the ticket gets one comment quoting the agent's question and saying to answer with a comment starting `/reply `.                           |
| BR-2  | positive   | When the run owner comments `/reply <text>` on that ticket while the run is in Needs you, the agent receives the text and the run goes to Running.                      |
| BR-3  | positive   | When the run is paused and the owner comments `/reply <text>`, the run resumes with the text and shows Running after it starts.                                         |
| BR-4  | negative   | When a comment on the ticket does not start with `/reply `, the waiting run stays as it is.                                                                             |
| BR-5  | negative   | When `/reply` has no text, the run stays as it is.                                                                                                                      |
| BR-6  | negative   | When the run is running, done or ended and someone comments `/reply <text>`, nothing changes.                                                                           |
| BR-7  | negative   | When two runs wait on one ticket and someone comments `/reply <text>`, neither resumes.                                                                                 |
| BR-8  | permission | When a person without an authorized association, without a linked Agent Desk account or without run:update on that run (own vs any) comments `/reply`, the run stays as it is. |
| BR-9  | tenancy    | When a `/reply` is commented on a ticket of another project or org, the run of this project/org does not change; org B's reply never resumes org A's run on a shared installation. |
| BR-10 | edge       | When the same reply comment is delivered twice (webhook and poll, retry), the agent gets it once.                                                                       |
| BR-11 | edge       | When the desk's own or another bot's comment contains `/reply`, the run stays as it is.                                                                                 |
| BR-12 | state      | When no valid reply arrives, a Needs you run still pauses after the idle time and a paused run stays paused.                                                            |
| BR-13 | positive   | When a reply resumes the run, the run page shows it left Needs you/Paused and notes it was answered from the ticket.                                                    |
| BR-14 | edge       | When reply text is hostile (shell characters, very long), the agent receives all of it as plain text; there is no length limit of ours (the ticket source's own comment size is the only bound). |

### Not observable

None.

### States

- Needs you (`idle`) to Running on a valid reply.
- Paused to queued/resume path to Running on a valid reply (Agent call: a reply to a paused run resumes it, same gate as Resume).
- Running, done or ended: a reply is ignored. Any state move from a non-waiting status is forbidden.
- Moves are made by the intake (reply accepted) and the run workflow (update), never by the commenter directly.

### Limits and validation

- Reply = a comment whose first line starts with `/reply ` (the command prefix followed by a space); the text is the rest of that line plus any later lines, trimmed.
- Required: non-empty text; empty or whitespace-only text after `/reply ` is ignored (Agent call: empty `/reply` is ignored).
- No length limit and no truncation (human decision: the reply is written on the board, so the length cannot be controlled there).
- Agent call: `reply` is a reserved command name and never matches a rule, so a rule named reply cannot swallow answers.
- Question comment: the agent note (at most 500 characters, redacted, plain text, quoted) plus "Reply with a comment starting `/reply `".

### Edge cases

- Duplicate delivery (webhook and poll, retry): deduplicated per comment id (ADR-0013, ADR-0039); the agent gets it once (BR-10).
- Two runs waiting on one ticket: the reply is ignored, no guess (Agent call: reason: the requirement says only the right run resumes) (BR-7).
- The desk's own or another bot's comment: ignored (Agent call) (BR-11).
- A comment that is a valid command goes to the router as today, never as a reply (Agent call).
- Owner lost run permission: ignored (BR-8).
- Agent call: no confirmation comment after a reply; the run's own start/finish comments and status change are the feedback.
- Agent call: one question comment per Needs-you entry (idempotent per entry), not repeated on paused.
- Agent call: the paused comment also tells how to reply, so a user of a paused run can answer.

### Tenancy and permission

Permission `run:update`, project level, `own` vs `any` against the run's owner (ADR-0036), plus an authorized comment author association and a linked Agent Desk user. Org and project are resolved from the connection and repo (ADR-0039 fan-out, per-org `withOrg`); the run is matched by ticket within that project; another org or project never sees or resumes it. Authorization runs before any effect.

### Lifecycle, compatibility and side effects

- The reply is recorded as an inbound event with an outcome, kept per existing retention. The reply text is not stored in Postgres.
- Existing commands are unchanged; runs already paused can be answered.
- A user sees the status change from Needs you/Paused to Running in the UI, the question comment on the ticket, and the "answered from the ticket" event on the run.
- The reply body is data delivered to the agent as typed input, never shell, SQL or k8s spec text (rule 6), and redacted in logs.

### Out of scope

None stated.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    BOARD["Ticket board (GitHub issue/PR comments)"] -->|"issue_comment webhook / poll"| INTAKE["Intake: reply routing (packages/core)"]:::changed
    INTAKE -->|"inbound_events outcome, run lookup under withOrg"| PG[("Postgres")]
    INTAKE -->|"deliverReply -> Temporal update replyRun"| WF["RunWorkflow replyRun update (apps/worker)"]:::new
    WF -->|"resume with reply note"| ACT["createRunSecretAndJob (apps/worker)"]:::changed
    ACT -->|"RESUME_NOTE env"| POD["Runner Job (unchanged)"]
    WF -->|"question comment (CommentKind question)"| BOARD
    CONTRACTS["packages/contracts: RunReply, reserved command reply"]:::new -.-> INTAKE
    classDef new fill:#d4f4dd,stroke:#2d7a3e
    classDef changed fill:#fff3cd,stroke:#a07800
```

Layers: contracts (new Zod `RunReply`, rule-command validation) to core (reply routing in intake beside `routeEvent`, `resumeNoteText` variant) to worker (workflow update and activity). The API app is unchanged except wiring the Temporal client already present in intake deps. Agent call: reply detection lives in core intake, with a `startRun`-style dependency `deliverReply(orgId, runId, reply)` injected by api/worker the same way `startRun` is. No runner change. Intake works on the provider-agnostic `TicketEvent`; nothing new in adapters. The GitHub webhook already parses `issue_comment` created, which covers issue and PR conversation comments.

Trigger: `/reply` is a reserved command. Intake checks it before rule routing (new `parseReply(body)` in `packages/core/src/router`). Agent call: rule creation rejects command `reply` (contracts rule command validation); the plan checks for existing rules named reply.

Question comment: the worker posts a new CommentKind `question` when a run turns idle on needs_input (workflow flag like `idleFixPending`, under `patched('ticket-reply')`). Content: fixed first line "Agent Desk run #n is waiting for your answer.", then the agent note quoted line by line with `> ` (so no line of agent text can start with `/`), then "To answer, comment `/reply <your answer>` on this ticket, or open the run: <link>". The first line is never a command (ADR-0034 rule). The `paused` comment gets the same guidance line. To verify in the plan: the agent note is stored before the agentState signal (`run.activities.impl.ts` ~L1123-1163); otherwise the comment activity reads it after a short wait.

Loop guard (rule 7): a `/reply` authored by the desk's bot is ignored (`ignored_reply_bot`); the agent posts as the bot via gh and must never answer itself.

Match: runs in the comment's project with ticketRef equal to the comment's ticket and status `idle`, or `paused` with a needs_input kind (pauseReason idle_timeout/stopped/pod_lost/agent_crashed accepted, kept session not expired), with comment createdAt after idleSince (or pausedAt). Exactly one run matches, else `ignored_reply_no_run` or `ignored_reply_ambiguous`. Agent call: no run-number argument (the human did not ask for one); no notice on the ticket for ambiguity.

Authorization order (ADR-0036): author association (OWNER/MEMBER/COLLABORATOR) then linked user (`findLinkedUser`) then run found in the project (ignored, no leak, 404-equivalent) then `run:update` own/any through `can()` against `run.ownerUserId` (`ignored_reply_not_permitted`). Reuses `loadAccess`; no bypass. All inside the intake `withOrg` transaction.

Delivery: after the intake transaction commits (like `startRun`), call `deliverReply(orgId, runId, {text, commentId, login})`, which sends Temporal update `replyRun` (update id `reply-<commentId>`). Intake dedupes per org on delivery id and comment id.

Workflow: new update `replyRun` (name `UPDATE.replyRun` in `packages/core/src/temporal-names.ts`). The validator accepts only phase `idle` with nobody attached, or `parked` with needs_input kind; otherwise NotWaiting (outcome `ignored_reply_not_waiting` recorded when the update is refused). Parked path: same as `resumeRun` plus a pending reply that becomes the note. Idle with a live pod: treated as the idle timer firing now (park path, endSession), then a queued resume with the reply (existing "resume while ending" queue). New code under `patched('ticket-reply')`. `createRunSecretAndJob` `opts.note` becomes `{kind:'end',...} | {kind:'reply', login, text}`; `resumeNoteText` builds "Agent Desk: <login> answered on the ticket:\n<text>" with a fixed frame, login and text as data, control characters other than newline stripped. Runner unchanged: `RESUME_NOTE` works for claude, codex and opencode (`images/runner/agents/*/commands.sh`); `KubeGateway`/job-spec reuse `resumeNote`.

Length: no cap of ours and no truncation; `RunReply.text` is a non-empty string (min 1 after trim); `ignored_reply_empty` stays only for empty text. Evidence the board bounds it: GitHub's comment maximum is 65,536 characters, under Linux MAX_ARG_STRLEN (128 KiB), the Temporal payload limit (2 MiB) and the k8s object limit; the text never goes into the tmux command string, only in env expanded by the shell. Agent call: no cap of ours. If a provider with a larger limit appears, or the pod cannot start with the note, the existing `resumeAttempt` failure path (`run.workflow.ts`) puts the run back to its kept state and nothing is lost. A test in the plan covers a 65,536-character reply.

Failure: a Temporal update failure records outcome `error` for that org only, the comment can be re-sent, and the run stays paused. Many runs per ticket are ambiguous and ignored.

Events: existing SSE; status goes idle/paused to queued to starting to running through existing writes; one `lifecycle` run_event "Answered from the ticket by @<login>" (no body) is added.

### Data model

Migration: No schema change.

```mermaid
erDiagram
    RUNS ||--o{ RUN_EVENTS : "gains one lifecycle event per answered reply (existing tables)"
    RUNS ||--o{ INBOUND_EVENTS : "reply outcome recorded per comment (existing tables)"
```

#### runs, inbound_events, run_events (unchanged; scope: project/org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| none  | -    | -    | -       | -           | none   | Agent call: no new table; existing `runs.idleSince/agentNote/status/ownerUserId/projectId/ticketRef` are used. Reply text is not stored in Postgres; it travels in the Temporal update arg and the pod env. New `inbound_events.outcome` strings (free-text column, no constraint): `reply_delivered`, `ignored_reply_no_run`, `ignored_reply_ambiguous`, `ignored_reply_not_waiting`, `ignored_reply_not_permitted`, `ignored_reply_bot`, `ignored_reply_empty`, `error`. |

RLS: unchanged. No migration, no backfill.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| none   | No new endpoint. | - | - | - | New Zod `RunReply` (text non-empty, commentId, author login) and rule-command validation rejecting `reply`; no route-table change. |

Webhook path: signature verified first (unchanged, ADR-0013). Authz per reply as above; the tenant comes from the resolved project, never the body. No WebSocket change.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| none    | -               | No new library. | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Temporal | existing | New update `replyRun` on the run workflow. |
| Postgres | existing | Run lookup and outcome rows under `withOrg`. |
| Board adapter | existing, unchanged | Posts the new `question` comment kind. |

### Configuration

No config change. Agent call: no env var and no setting (reason: the reply has no cap, so there is no constant to set).

### Other decisions

- Sensitive paths touched: webhook intake, authz, run Job env.
- ADR needed: a new ADR amending ADR-0013 (reserved `/reply` command), ADR-0020 and ADR-0022 (answer from the ticket), and noting the question comment.
- Secrets: none new.

## UI and Storybook

Screens and components this changes: the run detail terminal area (`apps/web/src/screens/RunTerminalArea.tsx`: idle banner ~l.395 and `PausedNotice` l.111). Follows: reuse `Banner`, `StatusIcon`, `Button`; no new shared component and no new story. The existing RunTerminalArea stories (RunIdle, RunPaused) are updated for copy. No new states (Agent call: the idle and paused banners gain one sentence; loading, empty and error are untouched). No new route, no new query or invalidation (existing run detail query and live events). Tokens: existing tokens, Banner tone "idle"/"off" (docs/conventions/frontend.md). No form is touched; no reply input exists in the web app, so no counter, no limit text and no error state. No role-based UI change (the API enforces). Accessibility is untouched beyond banner text (existing Banner semantics). Layout is untouched.

User flows: in Agent Desk the flow is unchanged (Agent call: the new path is outside the app, a ticket comment). The run goes idle/paused to working/resumed, shown through live events. The reply appears in the timeline through the existing lifecycle event rendering ("Answered from the ticket by @<login>").

Copy: idle banner body adds "Or comment `/reply <your answer>` on the issue or pull request." The paused notice adds the same line, saying it also resumes the run. The copy never mentions a size limit. The ticket comment wording is in Architecture; the UI line uses the same `/reply` token.

Prototype: skipped by the human at planning time

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule  | Behaviour                                                                                                                                      | Layer       | Where the test lives                                                                                                                               | E2E env |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| BR-1  | Question comment posted on entering Needs you with the quoted note and `/reply` hint; one per entry                                            | unit        | `apps/worker/test/run.activities.int.test.ts` (commentText/postComment)                                                                            | —       |
| BR-1  | Fake board's posted comments include the question comment with the `/reply` hint                                                               | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-2  | `/reply <answer>` by a linked MEMBER on an idle run: run leaves idle, fake pod input shows the answer (webhook, then poll delivery)             | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-2  | Reply routing, authz and delivery on idle (park now, queued resume with reply)                                                                 | integration | `packages/core/test/intake.int.test.ts`, `apps/api/test/webhooks.int.test.ts`, `apps/worker/test/poll.int.test.ts`, `apps/worker/test/run.workflow.resuming.test.ts` | —       |
| BR-3  | `/reply <answer>` on a paused run: run resumes, fake pod input shows the answer                                                                | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-3  | `replyRun` on parked needs_input (kept session ok, expired session ignored), update id `reply-<commentId>`, replay test for `patched('ticket-reply')` | integration | `apps/worker/test/run.workflow.parking.test.ts`, `apps/worker/test/run.workflow.resuming.test.ts` (time-skipping plus in-process variant)           | —       |
| BR-4  | Comment without `/reply ` (also on another ticket) leaves status unchanged; parse tests for prefix, case, multiline and reserved command `reply` | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-4  | `parseReply` prefix/case/multiline; rule command `reply` rejected; a non-command human comment on a paused run signals nothing (failing test first, rule 9) | unit        | `packages/core/test/router/` (parse-command tests), `packages/core/test/intake.int.test.ts`, `packages/contracts/src/*.test.ts`                    | —       |
| BR-5  | Empty or whitespace-only text after `/reply ` is ignored                                                                                       | unit        | `packages/core/test/router/` (parse-command tests)                                                                                                 | —       |
| BR-6  | Reply to running/done/ended run: validator refuses (NotWaiting), outcome `ignored_reply_not_waiting`; reply during ending/resuming is queued or refused, no double resume; cancel while a reply arrives | integration | `apps/worker/test/run.workflow.parking.test.ts`, `apps/worker/test/run.workflow.resuming.test.ts`, `packages/core/test/intake.int.test.ts`          | —       |
| BR-7  | Two runs waiting on one ticket: `ignored_reply_ambiguous`, neither resumes                                                                     | integration | `packages/core/test/intake.int.test.ts`                                                                                                            | —       |
| BR-8  | Replier with NONE/CONTRIBUTOR association, unlinked, or lacking `run:update` (viewer; own vs any): ignored, status unchanged                   | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts` (rbac-triggers.spec.ts pattern)                                                                          | local   |
| BR-8  | Authz cases allowed, not linked, viewer, own vs someone else's, through the real guard and `withOrg`                                           | integration | `packages/core/test/intake.int.test.ts`                                                                                                            | —       |
| BR-9  | Reply on another project's ticket never touches the P1 run; org A/B shared installation fan-out resumes only the owning org's run              | integration | `packages/core/test/intake.int.test.ts`, `apps/api/test/webhooks.int.test.ts`                                                                      | —       |
| BR-10 | Same comment delivered twice (webhook and poll, retry): agent gets it once; update id idempotent; duplicate delivery in the workflow           | integration | `packages/core/test/intake.int.test.ts`, `apps/worker/test/run.workflow.resuming.test.ts`                                                          | —       |
| BR-11 | `/reply` by the desk's bot (and the question comment itself) leaves status unchanged                                                           | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-12 | Without a valid reply a Needs you run pauses after idle time and a paused run stays paused over session expiry; an unrelated comment alone leaves it paused | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts` (unrelated comment only stays paused; expiry itself not e2e)                                             | local   |
| BR-12 | Idle timer and session expiry with no reply                                                                                                    | integration | `apps/worker/test/run.workflow.parking.test.ts` (time-skipping)                                                                                    | —       |
| BR-13 | Idle banner shows the "reply on the ticket" sentence and the paused banner mentions it                                                         | component/story | `apps/web/src/screens` RunTerminalArea component test and stories RunIdle/RunPaused (stories smoke test covers axe)                            | —       |
| BR-13 | Idle and paused banner copy asserted on the run page                                                                                           | e2e         | `apps/web/e2e/mock/run.spec.ts` (or `run-detail-layout.spec.ts`)                                                                                   | mock    |
| BR-13 | "Answered from the ticket by @<login>" lifecycle event is written with no body                                                                 | integration | `apps/worker/test/run.workflow.resuming.test.ts`                                                                                                   | —       |
| BR-13 | After a `/reply` resumes the run, the "Answered from the ticket by @<login>" event shows on the run page                                       | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| BR-14 | Hostile text (`$(x)`, newlines, `/stop`) stays data; whole text kept by the resume note builder; control chars other than newline stripped      | unit        | `packages/core/test` (`resumeNoteText`), `packages/contracts/src/*.test.ts` (`RunReply.text` min 1, no max)                                        | —       |
| BR-14 | Very long reply (100k characters, multiline) accepted by the update and the entrypoint keeps a long `RESUME_NOTE` as one argv element; a 65,536-character reply is delivered whole; a size beyond argv/env limits fails safe (run stays in its kept state, outcome `error`, no crash) | integration | `apps/worker/test`, `images/runner/test/entrypoint.test.ts`                                                                                        | —       |
| BR-14 | A long (about 20k characters) `/reply` shows its start and end in the fake pod input                                                           | e2e         | `apps/web/e2e/local/ticket-reply.spec.ts`                                                                                                          | local   |
| —     | Temporal update failure leaves the run paused and records outcome `error` (fake temporal client throws)                                        | integration | `packages/core/test/intake.int.test.ts`, worker integration test                                                                                   | —       |
| —     | Reply text never in Postgres: `inbound_events`/`run_events` rows hold no body                                                                  | integration | `packages/core/test/intake.int.test.ts`                                                                                                            | —       |
| —     | Secrets in reply text are redacted in run output and events                                                                                    | unit        | `packages/core/test/redact.test.ts` path                                                                                                           | —       |

### Not provable by e2e

- Expiry with no reply (BR-12 over the full session expiry): a multi-minute/hour timer; proven by the time-skipping workflow test in `apps/worker/test/run.workflow.parking.test.ts`. E2E proves only that an unrelated comment does not resume.
- Two waiting runs on one ticket (BR-7): an e2e would need two parked runs on one ticket, not worth it; proven by the intake integration test.
- Temporal update failure leaves the run paused: proven by an integration test with a fake temporal client that throws.
- BR-5, BR-6, BR-9, BR-10: the human decided to keep them at the lower layers in the table, with no e2e.

### Fakes and fixtures

- Existing: fake board/store (`FakeStore`, `/dev/fake/comments`, `GET /dev/fake/posted` through `postedComments`), `FakeTemporalClient`, `FakeKubeGateway`, recorded GitHub fixture `issue_comment.created.json` (PR conversation comments are the same event, so no new fixture), e2e helpers (`commentOn`, `postedComments`, `waitForStatus`, `touchPodFile` in `apps/web/e2e/local/helpers.ts`).
- New: a helper to make a run park/idle with a question; a `botTriggerEvent`-style factory for reply events in `packages/core/test/fixtures`; the fake pod must show the delivered `RESUME_NOTE` (check `fake-pod.mjs` echo, extend if missing). No `@/mocks` change unless UI changes.

### Security tests

- Cross-org (org A reply must not resume org B's run on a shared installation, ADR-0039) and cross-project (a reply on a P2 ticket never touches a P1 run).
- Author association filter (NONE/CONTRIBUTOR ignored, same rule as triggers); owner/permission of the replier (allowed, not linked, viewer; reuse resolve-owner outcomes `ignored_owner_unlinked` / not_permitted).
- Webhook bad signature still 401 with no side effect (existing, kept).
- Reply text is data (never in shell, k8s spec or SQL; shell metacharacter, newline and `/stop` text); the reply cannot come from the question comment itself; redaction of secrets in run output and events.
- A role-based e2e: a viewer or an unlinked commenter's `/reply` is ignored (`rbac-triggers.spec.ts` pattern).

### Coverage risks

New `patched('ticket-reply')` workflow branch and intake code are on sensitive paths (run, webhooks); covered by an in-process workflow test so v8 sees the lines, plus intake integration tests, for 80% on changed lines. Thresholds are never lowered. No migration, so no migration or RLS test is added. Determinism: poll-channel e2e triggers poll through Temporal and uses `expect.poll`, no sleeps; workflow tests use time skipping; comment ids and time come from Clock and the fake store.

## Agent calls

- Agent call: a reply to a paused run resumes it, same gate as Resume (business: a person answering a paused run should not need another step).
- Agent call: `reply` is a reserved command and never matches a rule; rule creation rejects it (business/architecture: avoids a rule named reply swallowing answers).
- Agent call: several runs waiting on one ticket means the reply is ignored, no guess, no run-number argument, no ambiguity notice on the ticket (business/architecture: the requirement says only the right run resumes; the human did not ask for a run number).
- Agent call: empty or whitespace-only `/reply` is ignored (business: nothing to deliver).
- Agent call: the paused comment also tells how to reply (business: so a user of a paused run can answer).
- Agent call: no confirmation comment after a reply (business: the run's start/finish comments and status change are the feedback).
- Agent call: one question comment per Needs-you entry, not repeated on paused (business: idempotent per entry).
- Agent call: the desk's own or another bot's comment is ignored, and a valid command goes to the router, never a reply (business: loop guard and compatibility).
- Agent call: reply detection lives in core intake with an injected `deliverReply` dependency (architecture: same seam as `startRun`).
- Agent call: no new table; reply text not stored in Postgres; outcomes go in `inbound_events.outcome` (architecture: existing free-text column, no migration).
- Agent call: new `replyRun` update under `patched('ticket-reply')` (architecture: keeps replay safe).
- Agent call: no cap of ours on the reply; no env var (architecture: the board bounds it, existing `resumeAttempt` failure path is safe).
- Agent call: tests run all local e2e at the lowest cross-component layer; no mock e2e except the banner copy (testing: the behaviour crosses API, worker, runner fake pod).
- Agent call: the idle and paused banners gain one sentence and no new states (ui-ux: requirement states none).
- Agent call: the user flow in Agent Desk is unchanged, the new path is a ticket comment (ui-ux).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the API (the ticket comment arrives as a webhook or poll event at intake; the outermost surface the change reaches is the ticket board, driven through the fake board in e2e) (the run page change is banner copy only); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id    | Category   | Rule                                                                                                                                                                                              | Source                                  |
| ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| BR-1  | positive   | When a run enters Needs you, the ticket gets one comment quoting the agent's question and saying to answer with a comment starting `/reply `.                                                     | spec ## Business rules > Rules          |
| BR-2  | positive   | When the run owner comments `/reply <text>` on that ticket while the run is in Needs you, the agent receives the text and the run goes to Running.                                                | spec ## Business rules > Rules          |
| BR-3  | positive   | When the run is paused and the owner comments `/reply <text>`, the run resumes with the text and shows Running after it starts.                                                                   | spec ## Business rules > Rules          |
| BR-4  | negative   | When a comment on the ticket does not start with `/reply `, the waiting run stays as it is.                                                                                                       | spec ## Business rules > Rules          |
| BR-5  | negative   | When `/reply` has no text, the run stays as it is.                                                                                                                                                | spec ## Business rules > Rules          |
| BR-6  | negative   | When the run is running, done or ended and someone comments `/reply <text>`, nothing changes.                                                                                                     | spec ## Business rules > Rules          |
| BR-7  | negative   | When two runs wait on one ticket and someone comments `/reply <text>`, neither resumes.                                                                                                           | spec ## Business rules > Rules          |
| BR-8  | permission | When a person without an authorized association, without a linked Agent Desk account or without run:update on that run (own vs any) comments `/reply`, the run stays as it is.                    | spec ## Business rules > Rules          |
| BR-9  | tenancy    | When a `/reply` is commented on a ticket of another project or org, the run of this project/org does not change; org B's reply never resumes org A's run on a shared installation.                | spec ## Business rules > Rules          |
| BR-10 | edge       | When the same reply comment is delivered twice (webhook and poll, retry), the agent gets it once.                                                                                                 | spec ## Business rules > Rules          |
| BR-11 | edge       | When the desk's own or another bot's comment contains `/reply`, the run stays as it is.                                                                                                           | spec ## Business rules > Rules          |
| BR-12 | state      | When no valid reply arrives, a Needs you run still pauses after the idle time and a paused run stays paused.                                                                                      | spec ## Business rules > Rules          |
| BR-13 | positive   | When a reply resumes the run, the run page shows it left Needs you/Paused and notes it was answered from the ticket.                                                                              | spec ## Business rules > Rules, ## UI   |
| BR-14 | edge       | When reply text is hostile (shell characters, very long), the agent receives all of it as plain text; there is no length limit of ours (the ticket source's own comment size is the only bound).  | spec ## Business rules > Rules          |

### Test cases

#### BR-1: Question comment on the ticket

| Case   | Type     | Env   | Given                                                                                  | Steps                                                                                              | Expected                                                                                                                                                                                                                                                                  |
| ------ | -------- | ----- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive | local | A run on a fake-board ticket; the fake pod agent will ask the question "Which database?" | 1. Start the run. 2. Wait until the run shows Needs you. 3. Read the comments posted on the ticket. | The ticket has a comment starting "Agent Desk run #n is waiting for your answer.", quoting "Which database?" with each line prefixed `> `, and telling to comment `/reply <your answer>`. |
| TC-1.2 | state    | local | Same run, now in Needs you with the question comment posted once                        | 1. Wait until the idle time passes and the run shows Paused. 2. Read the comments posted on the ticket. | Exactly one comment quoting the question exists; the paused comment is a separate comment that also tells to answer with `/reply`. |

#### BR-2: Owner answers a Needs you run

| Case   | Type     | Env   | Given                                                                                          | Steps                                                                                         | Expected                                                                                                                           |
| ------ | -------- | ----- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| TC-2.1 | positive | local | A run in Needs you on a ticket; its owner is a linked MEMBER with run:update; webhook channel   | 1. As the owner, comment `/reply Use Postgres` on the ticket (delivered as a webhook).         | The run leaves Needs you and shows Running; the fake pod input shows "Use Postgres".                                                |
| TC-2.2 | positive | local | Same as TC-2.1 but the comment reaches intake through the poll channel only                     | 1. As the owner, comment `/reply Use Postgres` on the ticket. 2. Trigger a poll.               | The run leaves Needs you and shows Running; the fake pod input shows "Use Postgres" once.                                           |

#### BR-3: Owner answers a paused run

| Case   | Type     | Env   | Given                                                                                       | Steps                                                                                             | Expected                                                                                                   |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| TC-3.1 | positive | local | A run that went Needs you then Paused (idle time passed, session kept); the owner is linked | 1. As the owner, comment `/reply Use Postgres` on the ticket. 2. Wait for the run status to settle. | The run resumes and shows Running after it starts; the fake pod input shows "Use Postgres". |

#### BR-4: Comments that are not replies

| Case   | Type     | Env   | Given                                                    | Steps                                                                                                  | Expected                                                                           |
| ------ | -------- | ----- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| TC-4.1 | negative | local | A run in Needs you; its owner is linked                   | 1. As the owner, comment "Use Postgres" (no `/reply `) on the ticket. 2. Read the run status.          | The run still shows Needs you; the fake pod input does not show "Use Postgres".     |
| TC-4.2 | boundary | local | Same run in Needs you                                     | 1. As the owner, comment two lines: first "Thanks", second `/reply Use Postgres`. 2. Read the run status. | The run still shows Needs you (only a first line starting `/reply ` is a reply).    |

#### BR-5: Not e2e: the human kept it at a lower layer; proved by unit (spec ## Testing).

#### BR-6: Not e2e: the human kept it at a lower layer; proved by integration (spec ## Testing).

#### BR-7: Not e2e: two parked runs on one ticket are not worth an e2e; proved by integration (spec ## Testing).

#### BR-8: Who may reply

| Case   | Type       | Env   | Given                                                                                                               | Steps                                                                             | Expected                                                                                       |
| ------ | ---------- | ----- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| TC-8.1 | permission | local | A run in Needs you; a commenter whose association is NONE or CONTRIBUTOR (linked, with run:update)                  | 1. As that commenter, comment `/reply Use Postgres`. 2. Read the run status.      | The run still shows Needs you; the fake pod input does not show the text.                      |
| TC-8.2 | permission | local | A run in Needs you; a MEMBER commenter with no linked Agent Desk account                                             | 1. As that commenter, comment `/reply Use Postgres`. 2. Read the run status.      | The run still shows Needs you; the fake pod input does not show the text.                      |
| TC-8.3 | permission | local | A run in Needs you; a linked MEMBER with the viewer role (no run:update) on the project                              | 1. As that person, comment `/reply Use Postgres`. 2. Read the run status.         | The run still shows Needs you; the fake pod input does not show the text.                      |
| TC-8.4 | permission | local | A run owned by user A in Needs you; user B is a linked MEMBER with run:update (any) on the same project              | 1. As user B, comment `/reply Use Postgres`.                                      | The run leaves Needs you and shows Running; the fake pod input shows the text.                 |
| TC-8.5 | permission | local | A run owned by user A in Needs you; user B is a linked MEMBER who has run:update only on runs they own (own, not any) | 1. As user B, comment `/reply Use Postgres`. 2. Read the run status.              | The run still shows Needs you; the fake pod input does not show the text. Depends on Q2.       |

#### BR-9: Not e2e: the human kept it at a lower layer; proved by integration (spec ## Testing).

#### BR-10: Not e2e: the human kept it at a lower layer; proved by integration (spec ## Testing).

#### BR-11: Bot comments

| Case    | Type     | Env   | Given                                       | Steps                                                                                                  | Expected                                                                                       |
| ------- | -------- | ----- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| TC-11.1 | negative | local | A run in Needs you                           | 1. As the desk's bot, comment `/reply Use Postgres` on the ticket. 2. Read the run status.             | The run still shows Needs you; the fake pod input does not show the text.                      |
| TC-11.2 | negative | local | A run that has just entered Needs you        | 1. Wait for the question comment to appear on the ticket (it is the desk's own comment). 2. Read the run status. | The run still shows Needs you: the question comment is not taken as a reply.            |

#### BR-12: No valid reply

| Case    | Type  | Env   | Given                                      | Steps                                                                                                                  | Expected                                                                          |
| ------- | ----- | ----- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| TC-12.1 | state | local | A run that is Paused after its idle time   | 1. As the owner, comment "Use Postgres" (no `/reply `) on the ticket. 2. Read the run status after the stack settles.  | The run still shows Paused. Session expiry itself is not covered here. |

#### BR-13: Run page after an answer

| Case    | Type     | Env   | Given                                                                  | Steps                                                                                                             | Expected                                                                                                                                  |
| ------- | -------- | ----- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| TC-13.1 | positive | mock  | The mocked run scenario that shows the idle (Needs you) banner          | 1. Open the run page.                                                                                             | The banner adds "Or comment `/reply <your answer>` on the issue or pull request." Depends on Q1 for the rest of the banner text.           |
| TC-13.2 | positive | mock  | The mocked run scenario that shows the paused notice                     | 1. Open the run page.                                                                                             | The paused notice carries the same `/reply` line and says it also resumes the run. Depends on Q1.                                          |
| TC-13.3 | positive | local | A run in Needs you; the run page is open; the owner is linked            | 1. As the owner, comment `/reply Use Postgres` on the ticket. 2. Watch the run page.                              | The run no longer shows Needs you, shows Running, and the timeline shows "Answered from the ticket by @<owner login>" with no reply text.  |

#### BR-14: Hostile and long reply text

| Case    | Type     | Env   | Given                                          | Steps                                                                                                                                                       | Expected                                                                                                                                     |
| ------- | -------- | ----- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-14.1 | edge     | local | A run in Needs you; the owner is linked         | 1. As the owner, comment `/reply $(touch x); "quoted" 'single'` then a second line `/stop` on the ticket.                                                   | The run shows Running; the fake pod input shows the whole text as typed, including `$(touch x)` and the line `/stop`; the run is not stopped. |
| TC-14.2 | boundary | local | A run in Needs you; the owner is linked         | 1. As the owner, comment `/reply ` followed by about 20,000 characters over several lines, with a distinct start marker and end marker. | The run shows Running; the fake pod input shows both the start marker and the end marker.                                                    |

### Open questions

- Q1 (BR-13, TC-13.1, TC-13.2): the full idle banner and paused notice wording is not stated, only the added `/reply` sentence for the idle banner and "the same line, saying it also resumes the run" for the paused notice. Until answered, the cases assert the `/reply` line and the resume meaning only.
- Q2 (BR-8, TC-8.5): the spec names `own` vs `any` but no source says which role holds `run:update` for `own` only. Until answered, the case needs a person who holds it for `own` only and asserts they cannot answer another owner's run.
