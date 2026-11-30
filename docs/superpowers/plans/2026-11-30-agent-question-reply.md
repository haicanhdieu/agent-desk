<!-- dev-plan: kind=plan id=agent-question-reply rev=1 hash=d038fde5dcd9 spec=docs/superpowers/specs/2026-11-30-agent-question-reply-design.md spec-hash=3af21b860e19 -->
# Agent Question Reply from the Ticket Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Post an agent's question on the ticket and let a person answer with a `/reply <text>` comment that resumes the waiting run.

**Architecture:** Contracts get `RunReply` and a reserved rule command `reply`. Core intake parses `/reply` before rule routing, authorizes (association, linked user, `run:update` own/any) inside the existing `withOrg` transaction and, after commit, calls an injected `deliverReply` that sends the Temporal update `replyRun`. The run workflow accepts it from idle (park now, queued resume) or parked (needs_input), builds a `reply` resume note, and posts a `question` comment on entering Needs you.

**Tech Stack:** TypeScript strict, Zod, Drizzle (no schema change), Temporal (update + `patched('ticket-reply')`), vitest, Playwright, Storybook. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-question-reply-design.md`

## Global Constraints

- No migration, no schema change, no new env var, no new dependency (spec: Data model, Configuration, Third-party libraries).
- Reply text has no cap of ours and is never truncated; `RunReply.text` is non-empty after trim, no max (BR-14).
- Reply text is never stored in Postgres (`inbound_events`, `run_events` hold no body); it travels in the Temporal update arg and the pod `RESUME_NOTE` env only.
- New `inbound_events.outcome` strings: `reply_delivered`, `ignored_reply_no_run`, `ignored_reply_ambiguous`, `ignored_reply_not_waiting`, `ignored_reply_not_permitted`, `ignored_reply_bot`, `ignored_reply_empty`, `error`.
- Authorization order (ADR-0036): author association (OWNER/MEMBER/COLLABORATOR), linked user (`findLinkedUser`), run found in the project, then `run:update` own/any through `can()` against `run.ownerUserId`. Never a bypass; never mock the access check in tests.
- Update id is `reply-<commentId>`; workflow code is under `patched('ticket-reply')`.
- Question comment first line is exactly "Agent Desk run #n is waiting for your answer."; the agent note is at most 500 characters, redacted, quoted line by line with `> `; then "To answer, comment `/reply <your answer>` on this ticket, or open the run: <link>". The `paused` comment gets the same guidance line.
- Resume note frame: "Agent Desk: <login> answered on the ticket:\n<text>"; login and text are data, control characters other than newline stripped.
- Lifecycle run_event text: "Answered from the ticket by @<login>" (no body).
- UI copy: idle banner adds "Or comment `/reply <your answer>` on the issue or pull request."; paused notice adds the same line saying it also resumes the run. Copy never mentions a size limit.
- Provider-agnostic names only (AGENTS.md rule 3); `reply` is a reserved command name and never matches a rule.

## Access control and tenant isolation (ADR-0036)

| Surface | Permission | Level | Tenant data touched |
| ------- | ---------- | ----- | ------------------- |
| Ticket `/reply` comment at intake (webhook and poll; no new route, no `routeAccess` change) | `run:update`, `own` vs `any` against `run.ownerUserId`, plus authorized association and linked user | project | `runs`, `inbound_events` under `withOrg` and `project_id`; org and project come from the connection and repo, never the body |
| Temporal update `replyRun` | none of its own: sent by intake only after the checks above | project | one run, `orgId` carried in the workflow |
| Question comment (worker) | none: the desk's own comment | project | the run's ticket |
| Run page banner copy | none: UI text only, API stays the authority | project | none |

Sensitive paths: webhook intake, authz, run Job env. Label `review:sensitive`.

## Review Focus

- A `/reply` whose first line is longer than 1,000 characters (parseCommand caps that) must still be a reply: Task 1 `parseReply` test, 20k-character first line.
- Windows line endings and U+2028 in the body: text keeps later lines, first line cut at the same terminators as `parseCommand`: Task 1 test.
- A reply arriving while the run is `ending` or `resuming`, or while a cancel is in flight: queued or refused, never a double resume: Task 3 tests.
- Reply text containing a secret-looking string: redacted in run output and events: Task 2 test.
- A reply whose comment id was already delivered through the other channel after the run resumed: refused as not waiting, agent gets it once: Task 5 and Task 3 tests.

## Needs approval

None.

## Agent calls

- `Agent call:` `parseReply` is case-sensitive lowercase (same as `parseCommand`) and a bare `/reply` with no text yields outcome `ignored_reply_empty` (spec says empty is ignored).
- `Agent call:` `resumeNote.kind` is optional (`'end'` when absent) so activity args recorded in histories before this change still replay.
- `Agent call:` the Storybook-first blocker gets its own small task (Task 7) because the spec makes it a blocker, not an ordering preference.
- `Agent call:` the spec says "check for existing rules named reply": Task 1 greps seeds and fixtures only; rows in a deployed database cannot be checked from the repo, and no migration is added.
- `Agent call:` one local e2e spec file for all e2e cases (Task 9), so the shared helper additions in `apps/web/e2e/local/helpers.ts` have one owner.
- `Agent call:` `images/runner/test/entrypoint.test.ts` has uncommitted edits in the main checkout; Task 2 starts from the branch's committed version.

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Contracts, parseReply, update names and delivery placeholder | none |
| 1 | Task 2: Resume note variant, question and paused comments | none |
| 1 | Task 7: Storybook first: banner stories (blocker from the spec) | none |
| 2 | Task 3: Workflow replyRun update | Task 1, Task 2 |
| 2 | Task 5: Intake reply routing and wiring | Task 1 |
| 2 | Task 6: Deliver the reply as a Temporal update | Task 1 |
| 2 | Task 8: Banner copy on the run page | Task 7 |
| 3 | Task 4: Post the question comment on entering Needs you | Task 3 |
| 4 | Task 9: Local e2e for ticket reply | Task 3, Task 4, Task 5, Task 6 |

```mermaid
graph LR
  T1["1: Contracts, parseReply, update names and delivery placeholder"]
  T2["2: Resume note variant, question and paused comments"]
  T3["3: Workflow replyRun update"]
  T4["4: Post the question comment on entering Needs you"]
  T5["5: Intake reply routing and wiring"]
  T6["6: Deliver the reply as a Temporal update"]
  T7["7: Storybook first: banner stories (blocker from the spec)"]
  T8["8: Banner copy on the run page"]
  T9["9: Local e2e for ticket reply"]
  T1 --> T3
  T2 --> T3
  T3 --> T4
  T1 --> T5
  T1 --> T6
  T7 --> T8
  T3 --> T9
  T4 --> T9
  T5 --> T9
  T6 --> T9
```
<!-- dev-plan:graph:end -->

### Task 1: Contracts, `parseReply`, update names and delivery placeholder

**Depends on:** none

**Files:**

- Create: `packages/contracts/src/schemas/run-reply.ts`
- Modify: `packages/contracts/src/schemas/rules.ts`
- Modify: `packages/contracts/src/index.ts`
- Test: `packages/contracts/src/run-reply.test.ts`
- Test: `packages/contracts/src/routes.test.ts`
- Create: `packages/core/src/router/parse-reply.ts`
- Create: `packages/core/src/intake/deliver-reply.ts`
- Modify: `packages/core/src/temporal-names.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/router.test.ts`
- Modify: `apps/worker/src/workflows/signals.ts`
- Test: `apps/worker/test/temporal-ops.test.ts`
- Create: `docs/adr/0042-answer-agent-question-from-the-ticket.md`

**Interfaces:**

- Produces (contracts): `RunReply = z.object({ text: string (non-empty after trim, no max), commentId: string (min 1), login: string (min 1) })`, `type RunReply`; `RESERVED_RULE_COMMANDS = ['reply'] as const`; `CreateRuleRequest` (and any rule update schema that validates `command`) rejects `reply`.
- Produces (core): `parseReply(body: string): { kind: 'reply'; text: string } | { kind: 'empty' } | null`; `UPDATE.replyRun = 'replyRun'`; `type ReplyDelivery = 'delivered' | 'not_waiting' | 'error'`; `type DeliverReply = (orgId: string, runId: string, reply: RunReply) => Promise<ReplyDelivery>`; `interface ReplyUpdater { getHandle(workflowId: string): { executeUpdate(name: string, opts: { updateId: string; args: [RunReply] }): Promise<unknown> } }`; `makeDeliverReply(client: ReplyUpdater, log?: IntakeLogger): DeliverReply` (placeholder: rejects with `Error('deliverReply not implemented: replaced by Task 6')`). All exported from `@agentdesk/contracts` / `@agentdesk/core`.
- Produces (worker): `replyRun = defineUpdate<ReplyRunResult, [RunReplyArg]>('replyRun')`, `interface ReplyRunResult { accepted: true }`, `interface RunReplyArg { text: string; commentId: string; login: string }` in `signals.ts` (workflow code must not import core).

- [ ] **Step 1: Write failing tests.** In `run-reply.test.ts`: `RunReply` rejects empty and whitespace-only text, accepts a 200,000-character text. In `routes.test.ts`: `CreateRuleRequest.safeParse({ ...validRule, command: 'reply' }).success` is false and `'review'` still true. In `router.test.ts`: `parseReply('/reply Use Postgres')` is `{kind:'reply', text:'Use Postgres'}`; `'/reply a\r\nb\n/stop'` keeps later lines (`'a\r\nb\n/stop'` trimmed); `'/reply'` and `'/reply   '` are `{kind:'empty'}`; `'/Reply x'`, `'Thanks\n/reply x'`, `'/replyx'`, `'/review x'` are null; a first line of 20,000 characters still parses; text with `$(x)` is returned verbatim. In `temporal-ops.test.ts` (or the existing signal-name equality test): worker `replyRun` name equals `UPDATE.replyRun`.
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/contracts exec vitest run src/run-reply.test.ts src/routes.test.ts` and `pnpm --filter @agentdesk/core exec vitest run test/router.test.ts`; expect FAIL (missing exports).
- [ ] **Step 3: Implement** the interfaces above. `parseReply` uses `startsWith('/reply')` and a character check, no regex backtracking, no first-line cap; it cuts the first line at the same terminators as `parseCommand`. Export from both barrels. `makeDeliverReply` is the placeholder only.
- [ ] **Step 4: ADR.** Write `0042-answer-agent-question-from-the-ticket.md` amending ADR-0013 (reserved `/reply`), ADR-0020 and ADR-0022 (answer from the ticket), noting the question comment; add to `docs/adr/README.md` index if it lists ADRs (add it to `**Files:**` if so).
- [ ] **Step 5: Existing rules.** `grep -rn "command: 'reply'\|command: \"reply\"" --include=*.ts --include=*.sql --include=*.json .` outside node_modules; list any hit under OPEN in the PR.
- [ ] **Step 6: Run the Step 2 commands plus `pnpm --filter @agentdesk/worker exec vitest run test/temporal-ops.test.ts`; expect PASS. Then `pnpm typecheck`.
- [ ] **Step 7: Commit** `feat(contracts): add run reply schema and reserved reply command`.

---

### Task 2: Resume note variant, question and paused comments

**Depends on:** none

**Files:**

- Modify: `packages/core/src/kube/resume-note.ts`
- Modify: `packages/core/src/kube/fake-gateway.ts`
- Test: `packages/core/test/kube/resume-note.test.ts`
- Test: `packages/core/test/kube/fake-pod.test.ts`
- Test: `packages/core/test/redact.test.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`
- Test: `images/runner/test/entrypoint.test.ts`

**Interfaces:**

- Consumes: nothing from other tasks.
- Produces: `ResumeNoteInput = ({ kind?: 'end' } & EndNote) | { kind: 'reply'; login: string; text: string }` where `EndNote` is today's `{ end; try?; max? }`; `resumeNoteText(note: ResumeNoteInput, memoryLimit: string): string` returns "Agent Desk: <login> answered on the ticket:\n<text>" for `reply`, today's text otherwise. `CommentKind = 'queued' | 'start' | 'finish' | 'paused' | 'question'` in `run.activities.ts`; `createRunSecretAndJob` `opts.note` accepts `ResumeNoteInput`; `postComment(ctx, 'question')` builds the question comment from the run's stored `agentNote`; `postComment(ctx, 'paused')` gains the guidance line.

- [ ] **Step 1: Write failing tests.** `resume-note.test.ts`: reply note keeps `$(x)`, quotes, a 65,536-character text and a `/stop` line verbatim; strips control characters except newline from login and text; the end note without `kind` is unchanged. `run.activities.int.test.ts`: `postComment(ctx,'question')` posts exactly the first line, the note quoted line by line with `> ` (no line starts with `/`), the `/reply` guidance and run link; a 500-character cap on the note; a secret in the note is redacted; `paused` comment contains the guidance line. `redact.test.ts`: a secret inside reply text is redacted in output. `fake-pod.test.ts`: the fake pod's input shows the delivered `RESUME_NOTE` (extend `fake-gateway.ts` if it does not). `entrypoint.test.ts`: a 100,000-character multiline `RESUME_NOTE` reaches the agent command as one argv element.
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/core exec vitest run test/kube test/redact.test.ts`, `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the interfaces above. The question text is built in `commentText`; the existing redaction runs over the whole body. A reply note passes `opts.note` through unchanged to `resumeNoteText`.
- [ ] **Step 4: Run Step 2 commands plus `pnpm --filter @agentdesk/runner-image test` (use the package name in `images/runner/package.json`); expect PASS. Then `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(core): reply resume note and question comment`.

---

### Task 3: Workflow `replyRun` update

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/worker/src/workflows/run.workflow.ts`
- Modify: `apps/worker/src/workflows/agent-phase.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/test/helpers/run-workflow-harness.ts`
- Test: `apps/worker/test/run.workflow.parking.test.ts`
- Test: `apps/worker/test/run.workflow.resuming.test.ts`
- Test: `apps/worker/test/run.workflow.in-process.test.ts`

**Interfaces:**

- Consumes: `replyRun`, `RunReplyArg` (Task 1 `signals.ts`); `ResumeNoteInput` reply variant (Task 2).
- Produces: workflow behaviour only: update `replyRun` accepts in phase `idle` with nobody attached or `parked` with a needs_input kind, else rejects with `ApplicationFailure.nonRetryable(..., 'NotWaiting')`; on accept the run goes through the resume path with `note: { kind: 'reply', login, text }` and writes one lifecycle run_event "Answered from the ticket by @<login>" through the existing lifecycle-event activity (add one to the activity interface only if none exists); everything under `patched('ticket-reply')`.

- [ ] **Step 1: Write failing tests** (time-skipping plus in-process variant for line coverage): parked needs_input with kept session resumes with the reply note and the lifecycle event has no body; expired session refused; idle with a live pod parks now (endSession) then a queued resume carries the reply; running, done, ended runs refuse with `NotWaiting`; reply during `ending`/`resuming` is queued or refused with no double resume; cancel while a reply arrives ends cancelled; same update id twice delivers once; a replay test for `patched('ticket-reply')` on a history recorded without it; a 100,000-character reply is accepted by the update; a pod that cannot start with the note falls back through the existing `resumeAttempt` failure path to the kept state; with no reply the idle timer still parks and a paused run stays paused over session expiry.
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/worker exec vitest run test/run.workflow.parking.test.ts test/run.workflow.resuming.test.ts test/run.workflow.in-process.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the handler beside `resumeRun` (same handler shape, validator via a pure `replyRejection(phase, ...)` helper in `agent-phase.ts` mirroring `resumeRejection`). Idle path treats the idle timer as firing now. The pending reply is held in a workflow variable and read where the resume path builds `note`.
- [ ] **Step 4: Run Step 2 command; expect PASS. Run `pnpm --filter @agentdesk/worker typecheck`.
- [ ] **Step 5: Commit** `feat(worker): resume a waiting run from a ticket reply`.

---

### Task 4: Post the question comment on entering Needs you

**Depends on:** Task 3

**Files:**

- Modify: `apps/worker/src/workflows/run.workflow.ts`
- Test: `apps/worker/test/run.workflow.test.ts`
- Test: `apps/worker/test/run.workflow.ending.test.ts`

**Interfaces:**

- Consumes: `postComment(ctx, 'question')` and the `paused` guidance (Task 2); workflow structure and `patched('ticket-reply')` from Task 3.
- Produces: one `question` comment per Needs-you entry (flag like `idleFixPending`, under `patched('ticket-reply')`), none on paused; the `paused` comment still posts as today.

- [ ] **Step 1: Verify note ordering.** Read `run.activities.impl.ts` near the `agentState` handling (about L1123-1163) and confirm the agent note is stored before the `agentState` signal reaches the workflow. If not, make the question activity retry once after a short wait; record which in the PR.
- [ ] **Step 2: Write failing tests.** Entering idle on needs_input calls `postComment` with `'question'` exactly once; a second needs_input signal in the same entry posts nothing; re-entering Needs you after a resume posts again; entering paused posts only the `paused` comment; a run started before the patch posts none (replay).
- [ ] **Step 3: Run to confirm failure.** `pnpm --filter @agentdesk/worker exec vitest run test/run.workflow.test.ts test/run.workflow.ending.test.ts`; expect FAIL.
- [ ] **Step 4: Implement** the call where the workflow handles the idle transition.
- [ ] **Step 5: Run Step 3 command plus `pnpm --filter @agentdesk/worker typecheck`; expect PASS.
- [ ] **Step 6: Commit** `feat(worker): post the agent question on the ticket`.

---

### Task 5: Intake reply routing and wiring

**Depends on:** Task 1

**Files:**

- Create: `packages/core/src/intake/route-reply.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `apps/api/src/intake/intake.service.ts`
- Modify: `apps/worker/src/activities/poll.activity.ts`
- Create: `packages/core/test/fixtures/reply-event.ts`
- Test: `packages/core/test/intake.int.test.ts`
- Test: `apps/api/test/webhooks.int.test.ts`
- Test: `apps/worker/test/poll.int.test.ts`

**Interfaces:**

- Consumes: `parseReply`, `RunReply`, `DeliverReply`, `ReplyDelivery`, `makeDeliverReply` (Task 1).
- Produces: `IntakeDeps.deliverReply: DeliverReply`; `routeReply(tx, input: { event: TicketEvent; projectId: string; botLogin: string; clock: Clock }): Promise<{ outcome: string; runId?: string; reply?: RunReply }>`; fixture `replyEvent(overrides?: Partial<TicketEvent>): TicketEvent` in `packages/core/test/fixtures/reply-event.ts`.

- [ ] **Step 1: Write failing tests** in `intake.int.test.ts` through the real guard and `withOrg`: linked MEMBER owner on one idle run delivers once with the right `RunReply` and records `reply_delivered`; paused needs_input (pauseReason idle_timeout, stopped, pod_lost, agent_crashed; kept session) delivers; comment older than `idleSince`/`pausedAt` is `ignored_reply_no_run`; running, done, ended: `ignored_reply_no_run`; two waiting runs: `ignored_reply_ambiguous`, nothing delivered; NONE/CONTRIBUTOR association, unlinked user, viewer (no `run:update`), `own`-only user on another's run: `ignored_reply_not_permitted` (or the existing unlinked outcome) with no delivery; `any` user on another's run delivers; bot author: `ignored_reply_bot`; empty text: `ignored_reply_empty`; a non-`/reply` comment on a paused run signals nothing (write first, rule 9); P1 reply on a P2 ticket touches no P1 run; org A and org B on one installation: only the owning org's run is delivered; same comment id via webhook then poll delivers once; deliverReply `'not_waiting'` records `ignored_reply_not_waiting`, `'error'` and a throwing deliverer record `error`, the intake result is not an exception; no row in `inbound_events`/`run_events` holds the reply text. In `webhooks.int.test.ts`: signed `issue_comment` reaches delivery; bad signature still 401 with no side effect. In `poll.int.test.ts`: poll delivery of the same comment.
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts` and the api and worker test files; expect FAIL.
- [ ] **Step 3: Implement** `routeReply` in the new file (run lookup by project and ticketRef, status idle or paused with a needs_input kind, keep-session check, comment time after `idleSince`/`pausedAt`; authorization order from Global Constraints; reuse `loadAccess`, `findLinkedUser`, `can()`), call it from `process-ticket-event.ts` after the per-delivery dedup insert and before `routeEvent` when `parseReply` is not null, deliver after the org transaction commits like `startRun`, then write the final outcome in a second `withOrg` write. Wire `deliverReply: makeDeliverReply(<temporal client>, log)` in `intake.service.ts` and `poll.activity.ts`.
- [ ] **Step 4: Run Step 2 commands plus `pnpm typecheck` for the three packages; expect PASS.
- [ ] **Step 5: Commit** `feat(core): route /reply ticket comments to waiting runs`.

---

### Task 6: Deliver the reply as a Temporal update

**Depends on:** Task 1

**Files:**

- Modify: `packages/core/src/intake/deliver-reply.ts`
- Test: `packages/core/test/deliver-reply.test.ts`

**Interfaces:**

- Consumes: `ReplyUpdater`, `DeliverReply`, `ReplyDelivery`, `makeDeliverReply` placeholder (Task 1), `runWorkflowId` and `UPDATE.replyRun`.
- Produces: the real `makeDeliverReply`: calls `client.getHandle(runWorkflowId(runId)).executeUpdate(UPDATE.replyRun, { updateId: 'reply-' + reply.commentId, args: [reply] })`; resolves `'delivered'`; a failure whose type is `NotWaiting` resolves `'not_waiting'`; any other failure is logged by error name only (never the text) and resolves `'error'`. This replaces the Task 1 placeholder.

- [ ] **Step 1: Write failing tests** with a fake `ReplyUpdater`: delivered with the exact update id and args; `NotWaiting` maps to `not_waiting`; other throw maps to `error` and the log holds no reply text; the same comment id twice passes the same update id.
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/core exec vitest run test/deliver-reply.test.ts`; expect FAIL ("not implemented").
- [ ] **Step 3: Implement** `makeDeliverReply`; no placeholder remains.
- [ ] **Step 4: Run Step 2 command plus `pnpm --filter @agentdesk/core typecheck`; expect PASS.
- [ ] **Step 5: Commit** `feat(core): deliver ticket replies as a Temporal update`.

---

### Task 7: Storybook first: banner stories (blocker from the spec)

**Depends on:** none

**Files:**

- Modify: `apps/web/src/screens/RunTerminalArea.stories.tsx`

**Interfaces:**

- Produces: stories `RunIdle` and `RunPaused` with play assertions that the idle banner contains "Or comment `/reply <your answer>` on the issue or pull request." and the paused notice carries the same line and says it also resumes the run. No new story and no `@/mocks` change.

This is a blocker from the spec's "UI and Storybook" section, not an ordering preference: Task 8 may not start before it is merged.

- [ ] **Step 1: Add the play assertions** to the existing `RunIdle` and `RunPaused` stories.
- [ ] **Step 2: Run** `pnpm --filter @agentdesk/web exec vitest run` for the stories smoke test; expect the new assertions to FAIL until Task 8 (note it in the PR).
- [ ] **Step 3: Commit** `test(web): story assertions for the reply-on-ticket banner copy`.

---

### Task 8: Banner copy on the run page

**Depends on:** Task 7

**Files:**

- Modify: `apps/web/src/screens/RunTerminalArea.tsx`
- Test: `apps/web/src/screens/RunTerminalArea.test.tsx`
- Modify: `apps/web/e2e/mock/run.spec.ts`
- Modify: `apps/web/e2e/mock/mock.ts`

**Interfaces:**

- Consumes: story assertions (Task 7).
- Produces: idle banner (about l.396) and `PausedNotice` (about l.111) gain the sentence from Global Constraints; reuse `Banner`, `StatusIcon`, `Button`; no new state, route or query.

- [ ] **Step 1: Write failing tests.** Component test: idle banner and paused notice contain the `/reply` line; paused one says it also resumes the run; neither mentions a size limit. Mock e2e (TC-13.1, TC-13.2): open the run page in the idle scenario and the paused scenario and assert the lines (extend `mock.ts` with a paused scenario only if none exists; ask in the PR if wording of the rest is wanted, spec Q1).
- [ ] **Step 2: Run to confirm failure.** `pnpm --filter @agentdesk/web exec vitest run src/screens/RunTerminalArea.test.tsx`; expect FAIL.
- [ ] **Step 3: Implement** the copy.
- [ ] **Step 4: Run** the Step 2 command, the stories smoke test, and `cd apps/web && vite build --mode mock && E2E_TARGET=mock playwright test e2e/mock/run.spec.ts`; expect PASS.
- [ ] **Step 5: Commit** `feat(web): tell people they can reply on the ticket`.

---

### Task 9: Local e2e for ticket reply

**Depends on:** Task 3, Task 4, Task 5, Task 6

**Files:**

- Create: `apps/web/e2e/local/ticket-reply.spec.ts`
- Modify: `apps/web/e2e/local/helpers.ts`

**Interfaces:**

- Consumes: the whole path without fakes except the fake board, fake pod and fake Temporal-free local stack (placeholders from Tasks 1 and 6 are gone).
- Produces: helpers in `helpers.ts`: `runWaitingWithQuestion(page, opts): Promise<{ runId: string; ticketNumber: number }>` (starts a run whose fake pod agent asks "Which database?") and `replyAs(page, ticketNumber, handle, text): Promise<void>` (wraps `commentOn` for a given author). Reuse `commentOn`, `postedComments`, `waitForStatus`, `podInput`, `lifecycleTexts`; pattern from `rbac-triggers.spec.ts`; `expect.poll`, no sleeps.

Covers (each TC written as a test): BR-1 TC-1.1, TC-1.2; BR-2 TC-2.1 (webhook), TC-2.2 (poll only, input shows once); BR-3 TC-3.1; BR-4 TC-4.1, TC-4.2; BR-8 TC-8.1 to TC-8.5 (TC-8.5 needs a role holding `run:update` own only; if none exists in `access.ts`, skip that case and report it, never widen a role); BR-11 TC-11.1, TC-11.2; BR-12 TC-12.1; BR-13 TC-13.3 (run page shows Running and "Answered from the ticket by @<login>", no reply text); BR-14 TC-14.1 (`$(touch x)`, quotes, second line `/stop`; run not stopped), TC-14.2 (about 20k characters, start and end markers in pod input). BR-5, BR-6, BR-7, BR-9, BR-10 are not e2e (spec: proved by Task 1, 3, 5 tests). BR-13 TC-13.1, TC-13.2 are Task 8.

- [ ] **Step 1: Write the spec cases** above and the two helpers.
- [ ] **Step 2: Run** `devbox run e2e-local -- ticket-reply` (or per `docs/runbooks/tests-and-e2e.md` §3a: `E2E_TARGET=local pnpm --filter @agentdesk/web exec playwright test e2e/local/ticket-reply.spec.ts` with the stack up); expect PASS. If the stack cannot start, list the specs as written but not run.
- [ ] **Step 3: Commit** `test(web): e2e for answering an agent question from the ticket`.
