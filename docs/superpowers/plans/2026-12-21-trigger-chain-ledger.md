<!-- dev-plan: kind=plan id=trigger-chain-ledger rev=2 hash=622304a5941b spec=docs/superpowers/specs/2026-12-21-trigger-chain-ledger-design.md spec-hash=3e9dddfa27ef -->
# Trigger Chain Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A bot-posted command starts its run owned by the owner of the one run that claimed that comment, with `origin_run_id` = that run, even when many runs are live (incident #595: run 348's `/dev-build` on #602). The run pod's managed after-tool hook reports the ids of comments it posted, the worker stores them as claims, intake holds a bot command with no claim for up to 600 s, and a command that cannot be tied to exactly one run is refused with the existing notice and can be adopted ("Start as me") by a member with `run:create` through a new API route. No time is ever used to pick the owner. No UI.

**Architecture:** Contracts first (new route `pendingTriggers.runsCreate`, `IgnoredEventDto.pendingTriggerId`) and the DB tables (`run_comment_claims`, `pending_triggers`, `waiting_pending_triggers()`, migration 0085) are the foundation. The pod side (plugin-SDK `CodePart.commentIdShapes`, plugin declarations, the neutral `images/runner/agents/comment-claims.mjs` and the three agent hooks) is built in parallel with the desk side. On the desk, `packages/core` replaces the clock and linked-issue owner rule with the claim rule (`access/run-owner.ts`), then adds `intake/pending-trigger.ts` (resolve, sweep settle, adopt), then makes intake hold, refuse at once and handle redelivery. The worker stores claims from the `agentdesk: posted` log line and resolves matching triggers; the existing 30 s outbox sweep settles waiting triggers. The API adds the adopt route and fills `pendingTriggerId` on the Ignored list. ADRs 0105 to 0108 are rewritten in place last.

**Tech Stack:** TypeScript, Zod, Drizzle/Postgres (RLS, `withOrg`), NestJS/Fastify, Temporal (existing schedule only), Node `node:*` built-ins in the runner hooks, Vitest, Playwright (local specs written, not run).

**Spec:** `docs/superpowers/specs/2026-12-21-trigger-chain-ledger-design.md` (rev 2)

## Global Constraints

- Scope (human): "keep scope small, focus on main problem, no ui no local e2e , mock e2e allowed". No screen, story or mock e2e change; the local specs in Task 13 are written and not run, and the PR lists them as not run.
- No new dependency. Existing only: zod, drizzle-orm, @temporalio/*, `node:*` built-ins in the runner (spec "Third-party libraries").
- Layering (AGENTS.md rule 2): `apps → core → db, contracts`; the runner `.mjs` files import `node:*` only; `apps/api` and `apps/worker` reach intake through `@agentdesk/core` only.
- Provider-agnostic (rule 3): the comment-id patterns live only in `plugins/github-scm`, `plugins/gitlab-scm` and `plugins/fake-scm`; tables, types, routes and the hook module never name a provider (`run_comment_claims`, `pending_triggers`, `pending-triggers`, protocol word `posted`).
- Tenant scope (rule 4): every read and write of the two tables goes through `withOrg` and filters by `project_id`. The definer function `waiting_pending_triggers()` returns `(org_id, id)` only; each row is then read in `withOrg`.
- Untrusted text (rules 6 and 11): the `posted` line carries comment ids only (base64 JSON list of strings, each 1 to 64 characters); anything else is dropped. A claim's org, project and run come from the followed run's row, never from the line. Stored `args` reach a run only as its args. Tool output never leaves the pod (ADR 0110).
- Access (ADR-0104), per surface:
  - `POST /api/projects/:projectId/pending-triggers/:pendingTriggerId/runs`: `run:create` (`any`; no `own` form), project level; `routeAccess['pendingTriggers.runsCreate'] = project('run:create')`; guard order 401, 409 org mismatch, 403 not a member, 403 suspended org, 403 no `run:create` (before any lookup), 404 another org's or project's or unknown id or project out of scope, then 409 for a state or router refusal. Tenant data: the pending trigger, its refused inbound event (command, args), the new run.
  - `GET /api/projects/:projectId/ignored`: `project:read` (unchanged), project level; adds the `pendingTriggerId` of a same-project pending trigger.
  - Intake of a bot comment (webhook and poll): the claiming run's owner must hold `run:create` on the project; touches claims, the pending trigger, the inbound event, the new run.
  - Worker claim writer and outbox sweep: system, no permission; org, project and run from the followed run's row (claim writer) or from `waiting_pending_triggers()` then `withOrg` (sweep).
  - No new permission or role, so `packages/contracts/src/access.ts` does not change.
- Migrations (rule 8): one new file `0085_comment_claims_pending_triggers.sql` with its snapshot and journal entry; no applied migration is edited. If 0085 is taken on main at merge time (the credential-broker plan also claims 0085 to 0087), the later PR renumbers its own migration (spec G1, Task 2 last step).
- Hold: `PENDING_TRIGGER_HOLD_SECONDS = 600`, a code constant in core intake; `hold_until = now() + 600 s` set in SQL and compared on the DB clock by the sweep. Tests move the hold with `hold_until` data, never sleeps, an injected clock or the wall clock.
- Owner never by time: resolve, sweep and adopt never read `comment_created_at` or any run's start or end time to choose the owner; only the claim rows decide.
- Replaced access tests (signed off at gate AR): the clock and linked-issue groups of `packages/core/test/access/run-owner.int.test.ts`, the clock cases of `packages/core/src/access/run-owner-desk-author.int.test.ts` and the `intake.int.test.ts` case "a bot comment is matched by the comment time: a run that ended before it is not its origin". Each removed case gets a claim-based counterpart at least as strict in the same task. No other access or isolation test is weakened, skipped or deleted.
- Tests run by file and case only (AGENTS.md "Tests: cases only"): `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`. Never a whole suite, package, folder or file. No network in tests; the notice goes to the fake provider and is asserted from its posted list.
- Coverage: never lower thresholds or `coverage-baseline.json`, add ignore comments or widen excludes. The runner hooks are outside every coverage include, so their behaviour tests (Tasks 4 to 6) are the only guard.
- Before every commit: `devbox run fix` until it prints `fix: clean.`; hand-fix only what it still reports.
- Sensitive paths (spec "Status"): run Job/runner, auth/intake owner resolution, RLS/`withOrg` tables, the migration. The PR gets `review:sensitive` and a high-effort security review.
- Every task that changes something an existing test asserts updates that test in the same task; those files are in its **Files:**.

## Review Focus

- The claim rule is the only bot-owner rule: no `startedAt`, `finishedAt` or `comment_created_at` read in `run-owner.ts`, `pending-trigger.ts` or the sweep step (Task 8, Task 9, Task 10).
- Claim provenance: the worker writes `org_id`, `project_id` and `run_id` from the followed run's context only; a hostile `posted` line naming other ids stores the followed run's ids (Task 12).
- One resolve rule for three callers (claim writer, redelivery, sweep), under the `projectId:commentId` advisory lock; `started`, `adopted` and refused-not-permitted rows are never resolved again; only the sweep refuses for the hold running out, and only `waiting` rows past `hold_until` (Task 9).
- Notice once per comment: a refused-unlinked row is never refused again; a redelivery or a late claim posts no second notice (Task 9, Task 10).
- Adopt: permission before lookup; 404 for another org, project or out-of-scope project; command and args from the stored row only; router guards at press time; concurrent presses give one run (Task 9, Task 11).
- Hook extraction: an id is reported only when it is in the result, not in the input, and the only id found; only ids leave the pod; the Claude PostToolUse matcher is `*` under managed settings (Task 4, Task 5, Task 6).

## Notes on the plan

- No "## UI and Storybook" section and no "## E2E requirements" section in the spec. The spec's "### Not provable by e2e" states why every BR is proved below e2e (no UI, local e2e ruled out by the human); the worker chain case in `apps/worker/test/run.activities.int.test.ts` (Task 12) stands in for a local spec, and the role-based e2e requirement is met at API integration through the real guard (viewer adopt → 403, Task 11). The existing local specs that pin the removed rules are updated, written and not run (Task 13).
- Placeholders and the task that replaces each:
  - `apps/api/src/runs/runs.service.ts` answers `pendingTriggerId: null` on every Ignored row (Task 1) → replaced by the left join in Task 11.
  - `apps/api/test/authz.int.test.ts` lists `pendingTriggers.runsCreate` in `NOT_REGISTERED_YET` with its `DENIAL_TABLE` row (Task 1) → removed from `NOT_REGISTERED_YET` by Task 11.
  - `packages/core/src/intake/process-ticket-event.ts`: a bot comment with no claim (`RunOwner` kind `unclaimed`) is refused at once as `ignored_owner_unlinked` with the notice, today's behaviour (Task 8) → replaced by the hold in Task 10. Nothing else is left after Task 10.
- Agent call: the bug-fix failing test ("a bot comment while two runs are live starts a run owned by the run that claimed the comment, with origin_run_id = that run") lands in Task 8 with the claim rule, before the hold exists. Reason: rule 9 wants the failing test with the fix, and Task 8 is the fix; the hold (Task 10) is new behaviour, not the fix.
- Agent call: the hold and the immediate-refusal rows are decided in `decideInTx` (`process-ticket-event.ts`) before and after `routeEvent`, so `packages/core/src/router/route-event.ts` does not change. Reason: the router checks the owner before rule matching, and the spec holds only a parsed command with an enabled command spawner; deciding in intake needs no new router outcome and stays inside the spec's file tree.
- Agent call: the redelivery path finishes its own event `duplicate_comment` in the intake transaction and calls `resolvePendingTrigger` after that transaction commits, like `startRun`. Reason: `resolvePendingTrigger` takes the same `projectId:commentId` advisory lock in its own `withOrg` transaction; calling it inside the intake transaction would wait on a lock that transaction holds.
- Agent call: Task 9 extracts the tail of `decideInTx` (router call with a given owner, run insert, inbound outcome) into one exported helper `routeStoredEventInTx` that intake, resolve and adopt share. Reason: ADR 0106 "one pipeline"; resolve and adopt must apply the same router guards and the same runs unique key as intake.
- Agent call: `PendingTriggerDeps` adds `botLogin` to the host, pod config and log the spec names for the sweep. Reason: `routeEvent` needs `botLogin` to judge the stored bot author.
- Agent call: the API adopt route answers 201 (spec "### API": create = `POST` 201), unlike Run now's 202.
- Agent call: the adopt controller and service are registered directly in `apps/api/src/app.module.ts` (`controllers`, `providers`), with no `pending-triggers.module.ts`. Reason: the spec's file tree has no module file and `app.module.ts` already registers controllers directly (`ProvidersController`).
- Agent call: `PendingTriggersService` builds its own `PendingTriggerDeps` from `DB`, `PLUGIN_HOST`, `TEMPORAL_CLIENT` and `CONFIG`, as `IntakeService` builds `IntakeDeps`. Reason: `IntakeService.deps` is private, and reusing the injection tokens adds no new provider.
- Agent call: the MSW handler for `pendingTriggers.runsCreate` answers 404 for every id. Reason: the contract test needs a handler for every route key, every mock Ignored row carries `pendingTriggerId: null`, so no mock id is adoptable, and no screen calls the route.
- Agent call: `AGENTDESK_COMMENT_ID_SHAPES` is always set in the env shared by fresh and resume pods, `[]` when the code plugin declares none. Reason: one env on both pod kinds (N6); `[]` gives no claims (fail closed).
- Agent call: the desk-side parser checks each id is 1 to 64 printable ASCII characters (`/^[\x21-\x7e]{1,64}$/`), at most 20 ids per line; the plugin's id shape is applied in the pod by `comment-claims.mjs`. Reason: the shapes are regex data for tool results, not for bare ids; a forged id cannot raise access (a claim only gives a run to the claiming run's own owner, and a forged second claim makes the hop refused).
- Agent call: a malformed `posted` line parses as kind `posted_comments` with `postedCommentIds: []` and empty `text`. Reason: like `activity-dropped`, the raw line is never stored as log text, and an empty list claims nothing.
- Agent call: `plugin-sdk/src/plugins.ts` has its own regex-source check (valid regex with exactly one capture group) instead of exporting `isRegExpSource` from `manifest.ts`. Reason: the shape needs the capture-group rule too, and `manifest.ts` is outside the spec's file tree.
- Agent call: the OpenCode comment-claim payloads go in a new `plugins/opencode-agent/runner/test/fixtures/opencode-hooks/comment-claims.jsonl`, not in `events.jsonl`. Reason: the folder is marked modified in the spec, and a separate file keeps the existing `events.jsonl` cases unchanged.
- Files the spec's "### Folder structure" misses (accepted at gate D with no spec update; the PR body lists them too): `apps/api/test/authz.int.test.ts` (Task 1, Task 11), `apps/web/src/mocks/msw/handlers.ts` (Task 1), `apps/web/src/features/runs/map.test.ts` (Task 1), `packages/core/src/index.ts` (Task 9) and `packages/core/src/access/run-owner-log.test.ts` (Task 8). Each is a mechanical change that typecheck, the contract and registration tests or the new `runOwnerLogFields` cases force from changes the spec already makes (new route key, required DTO field, new core module, new `RunOwner` kind).
- Agent call: `packages/db/test/applied-migrations.sha256` is not changed. Reason: it lists applied migrations only (it ends at 0082; 0083 and 0084 have no line yet), and the spec says older lines stay unchanged.

## Needs approval

None. No new dependency (spec "Third-party libraries": all existing).

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Contracts: adopt route, IgnoredEventDto.pendingTriggerId, and the placeholders that keep the apps compiling | none |
| 1 | Task 2: DB: run_comment_claims, pending_triggers and waiting_pending_triggers() (migration 0085) | none |
| 1 | Task 3: Plugin SDK CodePart.commentIdShapes and the GitHub, GitLab and fake SCM declarations | none |
| 1 | Task 4: Runner: neutral comment-id extractor comment-claims.mjs | none |
| 2 | Task 5: Claude runner: PostToolUse on every tool reports posted comment ids | Task 4 |
| 2 | Task 6: Codex and OpenCode runners report posted comment ids | Task 4 |
| 2 | Task 7: Core kube: posted_comments log line and the AGENTDESK_COMMENT_ID_SHAPES pod env | Task 3 |
| 2 | Task 8: Core: the bot owner is the owner of the one run that claimed the comment (bug fix #595) | Task 2 |
| 3 | Task 9: Core: pending triggers: resolve, sweep settle and adopt | Task 2, Task 8 |
| 4 | Task 10: Core intake: hold, immediate refusal rows and redelivery | Task 9 |
| 4 | Task 11: API: adopt route and pendingTriggerId on the Ignored list | Task 1, Task 2, Task 9 |
| 5 | Task 12: Worker: store claims from the pod log, resolve matching triggers and ship the shapes env | Task 3, Task 7, Task 9, Task 10 |
| 6 | Task 13: Local e2e specs follow the claim rule (written, not run) | Task 10, Task 12 |
| 6 | Task 14: ADRs 0105, 0106, 0107 and 0108 rewritten in place | Task 3, Task 5, Task 6, Task 7, Task 10, Task 11, Task 12 |

```mermaid
graph LR
  T1["1: Contracts: adopt route, IgnoredEventDto.pendingTriggerId, and the placeholders that keep the apps compiling"]
  T2["2: DB: run_comment_claims, pending_triggers and waiting_pending_triggers() (migration 0085)"]
  T3["3: Plugin SDK CodePart.commentIdShapes and the GitHub, GitLab and fake SCM declarations"]
  T4["4: Runner: neutral comment-id extractor comment-claims.mjs"]
  T5["5: Claude runner: PostToolUse on every tool reports posted comment ids"]
  T6["6: Codex and OpenCode runners report posted comment ids"]
  T7["7: Core kube: posted_comments log line and the AGENTDESK_COMMENT_ID_SHAPES pod env"]
  T8["8: Core: the bot owner is the owner of the one run that claimed the comment (bug fix #595)"]
  T9["9: Core: pending triggers: resolve, sweep settle and adopt"]
  T10["10: Core intake: hold, immediate refusal rows and redelivery"]
  T11["11: API: adopt route and pendingTriggerId on the Ignored list"]
  T12["12: Worker: store claims from the pod log, resolve matching triggers and ship the shapes env"]
  T13["13: Local e2e specs follow the claim rule (written, not run)"]
  T14["14: ADRs 0105, 0106, 0107 and 0108 rewritten in place"]
  T4 --> T5
  T4 --> T6
  T3 --> T7
  T2 --> T8
  T2 --> T9
  T8 --> T9
  T9 --> T10
  T1 --> T11
  T2 --> T11
  T9 --> T11
  T3 --> T12
  T7 --> T12
  T9 --> T12
  T10 --> T12
  T10 --> T13
  T12 --> T13
  T3 --> T14
  T5 --> T14
  T6 --> T14
  T7 --> T14
  T10 --> T14
  T11 --> T14
  T12 --> T14
```
<!-- dev-plan:graph:end -->

### Task 1: Contracts: adopt route, `IgnoredEventDto.pendingTriggerId`, and the placeholders that keep the apps compiling

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/contracts/src/role-matrix.test.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/test/authz.int.test.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`
- Modify: `apps/web/src/mocks/msw/e2eLists.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/features/runs/map.test.ts`

**Interfaces:**

- Produces (exported from `@agentdesk/contracts`):
  - `routes.pendingTriggers.runsCreate = { method: 'POST', path: '/api/projects/:projectId/pending-triggers/:pendingTriggerId/runs', params: z.object({ projectId: Id, pendingTriggerId: Id }), response: RunNowResponse }` (no body; `RunNowResponse` reused, `{ runId }`).
  - `routeAccess['pendingTriggers.runsCreate'] = project('run:create')`.
  - `IgnoredEventDto` gains `pendingTriggerId: Id.nullable()`.
- Placeholders: `RunsService.ignored` maps `pendingTriggerId: null` on every row (replaced by Task 11); `authz.int.test.ts` adds `'pendingTriggers.runsCreate': tenant(403)` to `DENIAL_TABLE` and the key to `NOT_REGISTERED_YET` (removed by Task 11). Permanent mocks: MSW `routeHandlers['pendingTriggers.runsCreate']` answers a 404 problem for every id; mock and MSW-built `IgnoredEventDto` rows carry `pendingTriggerId: null`.

- [ ] **Step 1:** Write failing cases: `route-access.test.ts` expected table row `'pendingTriggers.runsCreate': project('run:create')`, and the case "matches the approved permission map for all 170 keys" becomes "matches the approved permission map for all 171 keys" with `toHaveLength(171)`; `role-matrix.test.ts` row `'pendingTriggers.runsCreate': MEMBER_PLUS` (owner, admin, member any; viewer no, BR-12).
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/contracts exec vitest run src/route-access.test.ts -t "matches the approved permission map"`, `pnpm --filter @agentdesk/contracts exec vitest run src/role-matrix.test.ts -t "has a row for every route key and no other"` and `pnpm --filter @agentdesk/contracts exec vitest run src/role-matrix.test.ts -t "gives member exactly the access the matrix lists"`. Expected: FAIL.
- [ ] **Step 3:** Add the route, the access entry and the DTO field. Add `pendingTriggerId: null` in `runs.service.ts` `ignored()`, in `apps/web/src/mocks/dto/projects.ts` (the ignored builder), wherever `e2eLists.ts` and `db.ts` build an `IgnoredEventDto`, and in the `dto` builder of `map.test.ts`. Add the MSW handler and the two `authz.int.test.ts` lines.
- [ ] **Step 4:** Run the three cases from Step 2; `pnpm --filter @agentdesk/web exec vitest run src/mocks/msw/contract.test.ts -t "has a handler for every route key"`; `pnpm --filter @agentdesk/api exec vitest run test/authz.int.test.ts -t "every routeAccess key is registered, a terminal socket, or listed as added by a later task"`; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(contracts): pending trigger adopt route and ignored pendingTriggerId`.

---

### Task 2: DB: `run_comment_claims`, `pending_triggers` and `waiting_pending_triggers()` (migration 0085)

**Depends on:** none

**Files:**

- Create: `packages/db/migrations/0085_comment_claims_pending_triggers.sql`
- Create: `packages/db/migrations/meta/0085_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Modify: `packages/db/src/functions.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Create: `packages/db/test/pending-triggers.int.test.ts`
- Modify: `packages/db/test/rls.int.test.ts`
- Modify: `packages/db/test/tenant-isolation-catalog.int.test.ts`
- Modify: `packages/db/test/functions.int.test.ts`

**Interfaces:**

- Produces (Drizzle, exported from `@agentdesk/db`):
  - `runCommentClaims` (`run_comment_claims`): `id` uuid pk default random; `orgId` uuid not null; `projectId` uuid not null fk → `projects` on delete cascade; `runId` uuid not null fk → `runs` on delete cascade; `commentId` text not null, check `char_length(comment_id) between 1 and 64`; `createdAt` `ts()` not null default now(). Unique `(run_id, comment_id)` named `run_comment_claims_run_comment_key`; index `(project_id, comment_id)`.
  - `pendingTriggers` (`pending_triggers`): columns exactly as spec "#### pending_triggers" (`id`, `orgId`, `projectId` fk cascade, `inboundEventId` fk → `inbound_events` set null, `commentId`, `side`, `ticketRef`, `ticketKind`, `command`, `args`, `author`, `authorExternalId`, `commentCreatedAt` text, `channel`, `status`, `reason`, `holdUntil` `ts()` null, `runId` fk → `runs` set null, `adoptedByUserId` text fk → `user` set null, `createdAt`, `updatedAt`); unique `(project_id, comment_id)` named `pending_triggers_project_comment_key`; partial index on `hold_until` where `status = 'waiting'`; checks: `side in ('board','code')`, `ticket_kind in ('issue','pr')` or null, `channel in ('webhook','poll')`, `status in ('waiting','refused','started','adopted')`, `reason in ('ignored_owner_unlinked','ignored_owner_not_permitted')` or null, `(reason is not null) = (status = 'refused')`, `status <> 'waiting' or hold_until is not null`, comment_id length 1..64.
  - Types `PendingTriggerStatus = 'waiting' | 'refused' | 'started' | 'adopted'`, `PendingTriggerReason = 'ignored_owner_unlinked' | 'ignored_owner_not_permitted'` exported next to the table.
  - `waitingPendingTriggers(db: Db): Promise<{ orgId: string; id: string }[]>` in `functions.ts`, calling the SECURITY DEFINER `waiting_pending_triggers()` (returns `(org_id, id)` of `status = 'waiting'` rows only; `REVOKE ALL ... FROM PUBLIC`, `GRANT EXECUTE ... TO agentdesk_app`, as `queued_runs_without_workflow` in migration 0001).
- Both tables: ENABLE + FORCE RLS with `orgPolicy()`, grants to `agentdesk_app` as the other org-scope tables.

- [ ] **Step 1:** Write failing cases:
  - `migrate.int.test.ts`, new describe "migration 0085: run comment claims and pending triggers": "0085 applies on existing runs and projects and leaves both tables empty"; "0085: deleting a run removes its claims"; "0085: deleting the run of a started trigger sets its run_id null".
  - `pending-triggers.int.test.ts` (pattern of `provider-user-mappings.int.test.ts`, N18), describe "pending_triggers and run_comment_claims constraints": "rejects a bad side, ticket_kind, channel, status or reason, a reason without refused, refused without a reason, waiting without hold_until, and a comment_id of 0 or 65 characters"; "accepts a null author_external_id and ticket_kind and stores a non-ISO comment_created_at as-is"; "rejects a second pending trigger for the same project and comment"; "a claim inserted twice with on conflict do nothing is one row".
  - `rls.int.test.ts`: both tables in the `inserts` map, so the existing `describe.each` runs "RLS on pending_triggers" and "RLS on run_comment_claims" (two-org leak test).
  - `tenant-isolation-catalog.int.test.ts`: new case "pending_triggers and run_comment_claims are tenant tables with forced RLS, an org_isolation policy and app grants" (pattern of the `run_activity` case ~65).
  - `functions.int.test.ts`, new describe "waitingPendingTriggers": "returns only waiting rows of every org, as org and id only".
- [ ] **Step 2:** Run each, expected FAIL:
  - `pnpm --filter @agentdesk/db exec vitest run test/migrate.int.test.ts -t "migration 0085: run comment claims and pending triggers"`
  - `pnpm --filter @agentdesk/db exec vitest run test/pending-triggers.int.test.ts -t "pending_triggers and run_comment_claims constraints"`
  - `pnpm --filter @agentdesk/db exec vitest run test/rls.int.test.ts -t "RLS on pending_triggers"`
  - `pnpm --filter @agentdesk/db exec vitest run test/rls.int.test.ts -t "RLS on run_comment_claims"`
  - `pnpm --filter @agentdesk/db exec vitest run test/tenant-isolation-catalog.int.test.ts -t "pending_triggers and run_comment_claims are tenant tables"`
  - `pnpm --filter @agentdesk/db exec vitest run test/functions.int.test.ts -t "waitingPendingTriggers"`
- [ ] **Step 3:** Add the schema; `drizzle-kit generate` for 0085; append the hand-written function, RLS and grants to the generated SQL; add `waitingPendingTriggers`. Tests name the tables, never the file number (except `migrate.int.test.ts` where it reads the file). Leave `applied-migrations.sha256` unchanged.
- [ ] **Step 4:** Run the six commands from Step 2, and `pnpm --filter @agentdesk/db exec vitest run test/tenant-isolation-catalog.int.test.ts -t "every table with an org_id column has FORCE RLS and an org_isolation policy covering all commands"`; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(db): run comment claims and pending triggers`.
- [ ] **Step 6 (just before merge):** check `packages/db/migrations` on main. If 0085 is taken, renumber this migration to the next free number, regenerate its snapshot and journal entry, and update the file name in `migrate.int.test.ts`. No applied migration is touched.

---

### Task 3: Plugin SDK `CodePart.commentIdShapes` and the GitHub, GitLab and fake SCM declarations

**Depends on:** none

**Files:**

- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `plugins/github-scm/src/code.ts`
- Modify: `plugins/github-scm/test/code.test.ts`
- Create: `plugins/github-scm/test/fixtures/tool-result-gh-comment-stdout.txt`
- Create: `plugins/github-scm/test/fixtures/tool-result-gh-api-comment.json`
- Create: `plugins/github-scm/test/fixtures/tool-result-gh-api-comment-no-html-url.json`
- Create: `plugins/github-scm/test/fixtures/tool-result-gh-api-issue.json`
- Modify: `plugins/gitlab-scm/src/code.ts`
- Modify: `plugins/gitlab-scm/test/code.test.ts`
- Create: `plugins/gitlab-scm/test/fixtures/tool-result-glab-note.json`
- Create: `plugins/gitlab-scm/test/fixtures/tool-result-glab-note-link.txt`
- Modify: `plugins/fake-scm/src/code.ts`
- Modify: `plugins/fake-scm/test/code.test.ts`

**Interfaces:**

- Produces (exported from `@agentdesk/plugin-sdk`, `plugins.ts`):
  - `CommentIdShape = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('link'), pattern: <regex source, valid, exactly one capture group> }), z.strictObject({ kind: z.literal('json'), field: z.string().min(1).max(64), whenKey: z.string().min(1).max(64) })])`; `type CommentIdShape = z.infer<typeof CommentIdShape>`; `CommentIdShapes = z.array(CommentIdShape).max(8)`.
  - `CodePart.commentIdShapes?: readonly CommentIdShape[]` (data, optional; omitted means no claims, fail closed). Bound code parts carry it unchanged (`Bound<CodePart>` maps only methods).
- Declarations (AGENTS.md rule 3, patterns only in plugins):
  - GitHub: `[{ kind: 'link', pattern: '#issuecomment-(\\d+)' }, { kind: 'json', field: 'id', whenKey: 'issue_url' }]`. Never `node_id`.
  - GitLab: `[{ kind: 'link', pattern: '#note_(\\d+)' }, { kind: 'json', field: 'id', whenKey: 'noteable_type' }]`. Never the discussion id.
  - fake-scm: one link shape matching the fake comment URL its `commentOnChangeRequest` and board `comment` produce, capturing the same `commentId` its webhook reports.
  - Trello, Jira: none.

- [ ] **Step 1:** Write failing cases. `schemas.test.ts` (N5), new describe "CommentIdShapes": "a link shape with one capture group and a json shape parse"; "rejects zero or two capture groups, an invalid regex, an empty field or whenKey, an unknown kind and an extra key". In words: a link with one capture group parses; zero or two groups, an invalid regex, an empty field or whenKey, an unknown kind, an extra key are rejected. Plugin tests (N4), each applying the declared shapes with a small test helper (the same rules as the hook: link captures, json `field` taken only when `whenKey` is a key of the same object, dedupe): GitHub — the link in `tool-result-gh-comment-stdout.txt` and the `id` of `tool-result-gh-api-comment-no-html-url.json` equal the webhook `TicketEvent.commentId` of `issue_comment.created.json` and the board poll `commentId` from `comments.list.json` for the same comment; `tool-result-gh-api-comment.json` (`html_url` and `id`) gives one id; `tool-result-gh-api-issue.json` (no `issue_url`) gives none; `node_id` never matches. GitLab — note `id` with `noteable_type` and the `#note_` link equal the webhook `commentId` of `note.issue.json`, the issue poll `commentId` from `issue.notes.json` and the MR poll (`pollChangeRequestEvents`, inline notes-list body pattern of `code.test.ts` ~351); the discussion id never matches. fake-scm — its link shape yields its webhook `commentId`. Each plugin's cases sit in a new describe "comment id shapes" in its `test/code.test.ts`: GitHub "the gh comment link and the api comment id equal the webhook and poll commentId", "an api comment with html_url and id gives one id", "issue JSON and node_id give no id"; GitLab "the note id and the note link equal the webhook, issue poll and MR poll commentId", "the discussion id gives no id"; fake-scm "the fake comment link gives its webhook commentId".
- [ ] **Step 2:** Run each, expected FAIL:
  - `pnpm --filter @agentdesk/plugin-sdk exec vitest run test/schemas.test.ts -t "CommentIdShapes"`
  - `pnpm --filter @agentdesk/plugin-github-scm exec vitest run test/code.test.ts -t "comment id shapes"`
  - `pnpm --filter @agentdesk/plugin-gitlab-scm exec vitest run test/code.test.ts -t "comment id shapes"`
  - `pnpm --filter @agentdesk/plugin-fake-scm exec vitest run test/code.test.ts -t "comment id shapes"`
- [ ] **Step 3:** Implement the schema and the three declarations.
- [ ] **Step 4:** Run the four commands from Step 2; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(plugin-sdk): code plugins declare comment id shapes`.

---

### Task 4: Runner: neutral comment-id extractor `comment-claims.mjs`

**Depends on:** none

**Files:**

- Create: `images/runner/agents/comment-claims.mjs`
- Create: `images/runner/test/comment-claims.test.ts`
- Create: `images/runner/test/fixtures/comment-claims/a-gh-comment-stdout.json`
- Create: `images/runner/test/fixtures/comment-claims/b-gh-api-comment.json`
- Create: `images/runner/test/fixtures/comment-claims/b2-gh-api-comment-no-html-url.json`
- Create: `images/runner/test/fixtures/comment-claims/b3-gh-api-issue.json`
- Create: `images/runner/test/fixtures/comment-claims/c-gitlab-note.json`
- Create: `images/runner/test/fixtures/comment-claims/d-list-several-ids.json`
- Create: `images/runner/test/fixtures/comment-claims/e-id-in-input.json`
- Create: `images/runner/test/fixtures/comment-claims/f-mcp-comment-added.json`
- Create: `images/runner/test/fixtures/comment-claims/g-hostile.json`
- Create: `images/runner/test/fixtures/comment-claims/h-no-tool-response.json`
- Create: `images/runner/test/fixtures/comment-claims/h-empty-result.json`

**Interfaces:**

- Produces (`images/runner/agents/comment-claims.mjs`, `node:*` only; copied by the existing `COPY agents/` Dockerfile line, no Dockerfile change):
  - `parseShapes(envValue: string | undefined): Shape[]` — JSON of `AGENTDESK_COMMENT_ID_SHAPES`; anything invalid (bad JSON, unknown kind, bad regex, not exactly one capture group) → `[]`.
  - `flatten(value: unknown): string` — text of a tool result (strings, nested arrays and objects, Claude/Codex content blocks), bounded to 1 MiB.
  - `findPostedCommentIds(i: { toolInput: unknown; toolResult: unknown; shapes: Shape[] }): string[]` — link shapes on the flattened result; json shapes on every object in the result (and JSON parsed from string results) whose own keys include `whenKey`; dedupe; drop ids found in the flattened input; return `[id]` only when exactly one id remains, else `[]`.
  - `postedLine(ids: string[]): string | null` — `agentdesk: posted <base64 of JSON.stringify(ids)>` for 1..20 ids of 1..64 chars, else null.
  - `reportPostedComments(i: { toolInput: unknown; toolResult: unknown; env: NodeJS.ProcessEnv; write: (line: string) => void }): void` — never throws; writes at most one line; never writes tool output.

- [ ] **Step 1:** Write failing cases in `comment-claims.test.ts` (N3, N19, BR-7) over the fixtures, with the GitHub and GitLab shapes inlined as env JSON: (a) one `#issuecomment-` id; (b) `html_url` and `id` give one id; (b2) `id` with `issue_url` claimed, `node_id` not; (b3) issue JSON gives nothing; (c) note `id` with `noteable_type`, not the discussion id; (d) several ids → nothing; (e) id also in the input → nothing; (f) "comment added" with no id → nothing; (g) hostile result (a fake `agentdesk: posted` line, newlines, `$(...)`, 10 kB) → at most the id line, no tool text written, nothing executed; (h) no `tool_response` and an empty result → nothing; bad or missing env → nothing; `postedLine` round-trips through base64 JSON.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/runner exec vitest run test/comment-claims.test.ts -t "comment claims"`. Expected: FAIL.
- [ ] **Step 3:** Implement the module.
- [ ] **Step 4:** Run the case from Step 2; `pnpm --filter @agentdesk/runner exec vitest run test/dockerfile.test.ts -t "ships the agent files"` (the agents copy still holds). Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(runner): comment id extractor for posted comment claims`.

---

### Task 5: Claude runner: PostToolUse on every tool reports posted comment ids

**Depends on:** Task 4

**Files:**

- Modify: `plugins/claude-agent/runner/managed-settings.json`
- Modify: `plugins/claude-agent/runner/hook.mjs`
- Modify: `plugins/claude-agent/runner/test/claude-hook.test.ts`
- Create: `plugins/claude-agent/runner/test/fixtures/claude-hooks/post-tool-bash-gh-comment.json`
- Create: `plugins/claude-agent/runner/test/fixtures/claude-hooks/post-tool-bash-gh-list-comments.json`
- Create: `plugins/claude-agent/runner/test/fixtures/claude-hooks/post-tool-mcp-comment-added.json`
- Create: `plugins/claude-agent/runner/test/fixtures/claude-hooks/post-tool-no-response.json`

**Interfaces:**

- Consumes: `reportPostedComments` (Task 4), loaded next to `activity-line.mjs` the way `hook.mjs` loads it (`AGENTDESK_COMMENT_CLAIMS` override for tests, else `../comment-claims.mjs`).
- Produces: `managed-settings.json` PostToolUse `matcher: "*"` (managed, the repo cannot turn it off, ADR 0107). `hook.mjs` PostToolUse calls `reportPostedComments({ toolInput: payload.tool_input, toolResult: payload.tool_response, env: process.env, write })` for every tool; the activity mapping still acts only on `AskUserQuestion|TaskCreate|TaskUpdate|Agent`.

- [ ] **Step 1:** Write failing cases in `claude-hook.test.ts` (N1, N19): the managed matcher is `*`; `post-tool-bash-gh-comment.json` prints exactly one `agentdesk: posted <base64>` line with the one id; list comments, MCP "comment added" and no `tool_response` print no `posted` line; a non-activity tool prints no activity line; stdout never holds tool output (same shape as the hostile-output case ~163); the existing state-lock overlap pattern still holds with the new call.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/plugin-claude-agent exec vitest run runner/test/claude-hook.test.ts -t "posted"`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the case from Step 2 and the existing PostToolUse and lock cases: `pnpm --filter @agentdesk/plugin-claude-agent exec vitest run runner/test/claude-hook.test.ts -t "AskUserQuestion: needs_input question, then working"`, `-t "a tool call after done emits working once; the next tool call emits nothing"` and `-t "waits for the state lock held by another hook process, then writes"` (same file). Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(plugin-claude-agent): report posted comment ids from every tool`.

---

### Task 6: Codex and OpenCode runners report posted comment ids

**Depends on:** Task 4

**Files:**

- Modify: `plugins/codex-agent/runner/hook.mjs`
- Modify: `plugins/codex-agent/runner/test/codex-hook.test.ts`
- Modify: `plugins/codex-agent/runner/test/fixtures/codex-hooks/events.jsonl`
- Modify: `plugins/opencode-agent/runner/hook.mjs`
- Modify: `plugins/opencode-agent/runner/test/opencode-hook.test.ts`
- Create: `plugins/opencode-agent/runner/test/fixtures/opencode-hooks/comment-claims.jsonl`

**Interfaces:**

- Consumes: `reportPostedComments` (Task 4), found the way each hook finds `activity-line.mjs` (Codex: `../comment-claims.mjs`, then `../../../images/runner/agents/comment-claims.mjs`; OpenCode: `join(AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'comment-claims.mjs')`).
- Produces: Codex PostToolUse (already `*`) calls it with `tool_input` / `tool_response`. OpenCode remembers the input of `session.tool.called` by call id (bounded map, at most 64 entries) and calls it on `session.tool.success` with the remembered input and the content; an unknown call id gives no claim.

- [ ] **Step 1:** Write failing cases (N2, N19). Codex, new PostToolUse lines in `events.jsonl` and a new describe "codex hook posted comment claims" in `codex-hook.test.ts`: "a gh comment PostToolUse prints one posted line and no tool output"; "a list of comments PostToolUse prints no posted line"; "a PostToolUse with no result prints no posted line". OpenCode, `comment-claims.jsonl` and a new describe "opencode status plugin posted comment claims" in `opencode-hook.test.ts`: "a called then success event with one id prints one posted line and no tool output"; "a success with no remembered call prints no posted line"; "an id in the remembered input prints no posted line"; "two ids print no posted line".
- [ ] **Step 2:** Run each, expected FAIL:
  - `pnpm --filter @agentdesk/plugin-codex-agent exec vitest run runner/test/codex-hook.test.ts -t "codex hook posted comment claims"`
  - `pnpm --filter @agentdesk/plugin-opencode-agent exec vitest run runner/test/opencode-hook.test.ts -t "opencode status plugin posted comment claims"`
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the two commands from Step 2 and the existing cases over the changed fixture and hooks. Codex (`events.jsonl` gains lines): `pnpm --filter @agentdesk/plugin-codex-agent exec vitest run runner/test/codex-hook.test.ts -t "UserPromptSubmit is working"`, `-t "a declared done at Stop is done declared, and is consumed"`, `-t "PermissionRequest is needs_input approval, once"` and `-t "a tool call after an approval request is working again, and repeated tool calls print working once"` (same file). OpenCode (`hook.mjs` changes, `events.jsonl` does not): `pnpm --filter @agentdesk/plugin-opencode-agent exec vitest run runner/test/opencode-hook.test.ts -t "maps the two recorded sessions"` and `-t "a declared done at the end of the execution is done declared, and is consumed"` (same file). Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(plugin-codex-agent,plugin-opencode-agent): report posted comment ids`.

---

### Task 7: Core kube: `posted_comments` log line and the `AGENTDESK_COMMENT_ID_SHAPES` pod env

**Depends on:** Task 3

**Files:**

- Modify: `packages/core/src/kube/log-parser.ts`
- Modify: `packages/core/src/kube/log-parser.test.ts`
- Modify: `packages/core/src/kube/job-spec.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`

**Interfaces:**

- Consumes: `CommentIdShape`, `CommentIdShapes` (Task 3).
- Produces:
  - `LogLineKind` gains `'posted_comments'`; `ParsedLogLine.postedCommentIds?: string[]` (only for that kind; `text` is then `''`). `parseLogLine('agentdesk: posted <base64>')` decodes base64 JSON; keeps it only when it is an array of 1..20 strings each matching `/^[\x21-\x7e]{1,64}$/` and the line is at most 4096 characters; anything else → `{ kind: 'posted_comments', text: '', postedCommentIds: [] }`.
  - `RunJobInput.commentIdShapes?: readonly CommentIdShape[]`; `buildRunJob` parses it with `CommentIdShapes` (invalid throws before any spec is built, like `runnerTools`) and sets `{ name: 'AGENTDESK_COMMENT_ID_SHAPES', value: JSON.stringify(shapes ?? []) }` in `common` (fresh and resume pods).

- [ ] **Step 1:** Write failing cases: `log-parser.test.ts` (N7) valid line → ids; malformed base64, non-array, a non-string, an id of 65 chars, 21 ids, an oversized line → empty ids and empty text; only ids come out. `job-spec.test.ts` (N6, next to `AGENTDESK_RUNNER_TOOLS` ~441): the env equals the plugin's validated JSON on a fresh and a resume pod; `[]` when none; an invalid shape throws; no ticket, comment or prompt text in it.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/core exec vitest run src/kube/log-parser.test.ts -t "posted"` and `pnpm --filter @agentdesk/core exec vitest run test/kube/job-spec.test.ts -t "AGENTDESK_COMMENT_ID_SHAPES"`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the cases from Step 2; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(core): posted comment log line and comment id shapes pod env`.

---

### Task 8: Core: the bot owner is the owner of the one run that claimed the comment (bug fix #595)

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/access/run-owner.ts`
- Modify: `packages/core/src/access/run-owner-desk-author.int.test.ts`
- Modify: `packages/core/src/access/run-owner-log.test.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/test/access/run-owner.int.test.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `packages/core/test/fixtures/bot-comment.ts`

**Interfaces:**

- Consumes: `runCommentClaims`, `pendingTriggers` (Task 2).
- Produces (`access/run-owner.ts`):
  - `RunOwner` gains `| { kind: 'unclaimed'; claims: 0 }` (a bot comment no run claimed); the `owner` and `ignored` variants gain `claims?: number` for bot comments.
  - `RunOwnerInput` loses `linkedIssueRefs` and `event.createdAt` is no longer read.
  - `claimingRuns(tx: Tx, projectId: string, commentId: string): Promise<{ id: string; ownerUserId: string | null }[]>` (exported; joins `run_comment_claims` to `runs` on `run_id`, filtered by `project_id`, distinct runs, at most 2).
  - Bot rule in `resolveRunOwner`: zero claiming runs → `unclaimed`; two → `ignored_owner_unlinked` ("comment claimed by more than one run"); one without owner → `ignored_owner_unlinked` ("claiming run has no owner"); one with owner → `run:create` check as today, `originRunId` = the claiming run. `findOrigin`, `activeRuns`, `linkedIssueOrigin`, `isRealInstant` are removed. Human path unchanged (BR-17).
  - `runOwnerLogFields` gains `claims` for bot comments and maps kind `unclaimed` to `{ origin: 'bot', outcome: 'unclaimed', claims: 0 }`.
- Produces (`test/fixtures/bot-comment.ts`, rewritten doc): `botTriggerEvent` (unchanged signature); `seedClaim(db: Db, i: { orgId: string; projectId: string; runId: string; commentId: string }): Promise<void>` and `seedPendingTrigger(db: Db, i: { orgId; projectId; inboundEventId: string | null; event: IntakeTicketEvent; channel: 'webhook' | 'poll'; status: PendingTriggerStatus; reason?: PendingTriggerReason; holdUntil?: 'past' | 'future' | null; runId?: string }): Promise<string>`, both through `withOrg` (`holdUntil` set in SQL as `now() ± interval`).
- Placeholder: in `process-ticket-event.ts` the owner callback maps `unclaimed` to `ignored_owner_unlinked` ("bot comment has no claiming run") so the existing notice is posted at once (today's behaviour); `linkedIssueRefsOf` is removed. Replaced by the hold in Task 10.

- [ ] **Step 1:** Write the failing bug-fix case first in `intake.int.test.ts`: "a bot comment while two runs are live starts a run owned by the run that claimed the comment, with origin_run_id = that run" (#595/#602 replay: runs 347 and 348 live, claim by 348). Run it: FAIL with `ignored_owner_unlinked`. Then replace the removed access tests with claim counterparts at least as strict: in `run-owner.int.test.ts` replace the time-match cases (283-435) and the linked-issue group (444-537) with: one claim → owner and origin (BR-1, also at `resolveRunOwner` level); claiming run finished → still owner (BR-8); no claim → `unclaimed`; two claims (two people, or a forged second claim) → unlinked (BR-6); ownerless claimer → unlinked; claim by a run of another project and of another org never counts (BR-9); owner without `run:create` → not permitted (BR-3); one claim while another person's run is live at `comment_created_at` → claiming run's owner (BR-21); "linked issue with no claim is refused" (BR-22); "single live run in the project, no claim, refused" and "one run live on the ticket, no claim, refused" (BR-23); human mapping cases unchanged (BR-17). In `run-owner-desk-author.int.test.ts` (77-103) keep desk-author detection, seeding a claim instead of a time window. In `intake.int.test.ts` replace "a bot comment is matched by the comment time: a run that ended before it is not its origin" with "a bot comment claimed by a finished run starts a run owned by its owner"; the bot blocks seed claims with `seedClaim`; the chain case (run 2 posts, run 3 starts) shows owner P throughout (BR-2 core half). In `run-owner-log.test.ts` (describe "runOwnerLogFields") add "an unclaimed bot comment logs outcome unclaimed and claims 0" and "a bot comment owner logs its claims count"; the four existing exact-match cases stay green unchanged.
- [ ] **Step 2:** Run by name: `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "claimed the comment"`, `pnpm --filter @agentdesk/core exec vitest run test/access/run-owner.int.test.ts -t "resolveRunOwner: bot-written trigger"`, `-t "linked issue with no claim"`, `pnpm --filter @agentdesk/core exec vitest run src/access/run-owner-desk-author.int.test.ts -t "resolveRunOwner: who the desk is"`, `pnpm --filter @agentdesk/core exec vitest run src/access/run-owner-log.test.ts -t "an unclaimed bot comment logs outcome unclaimed and claims 0"` and `-t "a bot comment owner logs its claims count"` (same file). Expected: FAIL.
- [ ] **Step 3:** Implement the claim rule, the fixture helpers and the placeholder mapping.
- [ ] **Step 4:** Run the cases from Step 2, the human-commenter group (`-t "resolveRunOwner: human commenter"`) and the existing log cases `pnpm --filter @agentdesk/core exec vitest run src/access/run-owner-log.test.ts -t "names the owner and the human origin"`, `-t "names the origin run for a bot comment"`, `-t "gives the outcome of an ignored comment and nothing from the ticket or the commenter"` and `-t "treats an empty bot login as no bot"` (same file); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `fix(core): bot command owner from the run that claimed the comment`.

---

### Task 9: Core: pending triggers: resolve, sweep settle and adopt

**Depends on:** Task 2, Task 8

**Files:**

- Create: `packages/core/src/intake/pending-trigger.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/src/intake/sweep.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `apps/worker/src/activities/index.ts`
- Modify: `apps/worker/test/activities-wiring.test.ts`

**Interfaces:**

- Consumes: `claimingRuns`, `RunOwner` (Task 8); `pendingTriggers`, `waitingPendingTriggers` (Task 2); `seedClaim`, `seedPendingTrigger` (Task 8).
- Produces (`intake/process-ticket-event.ts`, exported for core intake only, not re-exported from the core index): `routeStoredEventInTx(deps: IntakeDeps | PendingTriggerDeps, tx: Tx, i: { event: IntakeTicketEvent; channel: IntakeChannel; target: { orgId: string; projectId: string }; inboundId: string | null; owner: { userId: string; originRunId: string | null }; source?: 'manual'; triggeredBy?: { login: string; externalId: string | null } }): Promise<{ outcome: string; detail: string | null; runId?: string }>` — the existing tail of `decideInTx` (project context, connection problem, rules, counts, `routeEvent` with the given owner, run insert with the runs unique key, inbound outcome `run_created` when `inboundId` is not null). `decideInTx` calls it; behaviour unchanged.
- Produces (`intake/pending-trigger.ts`, exported from `@agentdesk/core`):
  - `PENDING_TRIGGER_HOLD_SECONDS = 600`.
  - `type PendingTriggerDeps = Pick<IntakeDeps, 'db' | 'host' | 'startRun' | 'clock' | 'botLogin' | 'pod' | 'log' | 'ticketTimeoutMs'>`.
  - `type PendingTriggerRef = { orgId: string; projectId: string; pendingTriggerId: string }`.
  - `resolvePendingTrigger(deps: PendingTriggerDeps, ref: PendingTriggerRef, opts?: { holdOver?: boolean }): Promise<{ outcome: 'started' | 'refused_unlinked' | 'refused_not_permitted' | 'waiting' | 'unchanged'; runId?: string }>` — fetches the ticket bounded outside the transaction; `withOrg`; advisory lock `projectId:commentId`; re-reads the row (filtered by `project_id`); acts only on `waiting` or `refused`+`ignored_owner_unlinked`. Exactly one claiming run with a permitted owner → `routeStoredEventInTx` with that owner and `originRunId`, `inboundId` = the row's `inbound_event_id`, row `started` + `run_id`; `startRun` after commit. On `waiting`: two or more claims or an ownerless claimer → `refused`/`ignored_owner_unlinked`, inbound outcome `ignored_owner_unlinked`, notice once after commit; one unpermitted claimer → `refused`/`ignored_owner_not_permitted`, no notice; zero claims and `opts.holdOver` with `hold_until <= now()` (DB clock, in SQL) → `refused`/`ignored_owner_unlinked`, notice once; zero claims otherwise → `waiting`. On refused-unlinked, anything but one permitted claim → `unchanged`. A router refusal when starting leaves the row as it was and returns `unchanged` (logged). `inbound_event_id` null → the run starts with `inbound_event_id` null and no outcome update. Resolve failures log `pending trigger resolve failed` (pendingTriggerId, runId).
  - `settleWaitingPendingTriggers(deps: PendingTriggerDeps): Promise<number>` — `waitingPendingTriggers(db)`, then `resolvePendingTrigger(deps, ref, { holdOver: true })` for each; a throw on one row is logged and the loop goes on.
  - `adoptPendingTrigger(deps: PendingTriggerDeps, i: { orgId: string; projectId: string; pendingTriggerId: string; userId: string; login: string }): Promise<{ kind: 'started'; runId: string } | { kind: 'not_found' } | { kind: 'conflict'; detail: string }>` — row read in `withOrg` with `project_id`; missing → `not_found`; under the advisory lock, anything but `refused`+`ignored_owner_unlinked` → `conflict` (detail names the state); `routeStoredEventInTx` with owner = presser, `originRunId` null, `source: 'manual'`, `triggeredBy` = presser; a router refusal → `conflict` with its detail, row unchanged; a runs unique violation → `conflict` ("a run already exists for this comment"); success → row `adopted`, `run_id`, `adopted_by_user_id`, inbound outcome `run_created`; `startRun` after commit. Never reads `comment_created_at` or any time.
  - The notice post is the existing `postOwnerNotice` path (exported from `process-ticket-event.ts` for core intake use, text `OWNER_UNDETECTED_NOTICE` unchanged).
- Produces (`intake/sweep.ts`): `sweepOutbox(deps: { db: Db; starter: WorkflowStarter; host: PluginHost; pod: RunPodConfig; botLogin: string; clock?: Clock; log?: IntakeLogger }, olderThanSeconds?)` — starts queued runs as today, then `settleWaitingPendingTriggers` with `startRun` built from `starter` (`startRunWorkflow`) and `clock` defaulting to `systemClock`; returns runs started by both steps.
- `packages/core/src/index.ts`: `export * from './intake/pending-trigger'`.
- `apps/worker/src/activities/index.ts` (the one caller of `sweepOutbox`, changed here so the grown deps type compiles): `sweepOutbox: () => sweepOutbox({ db: deps.db, starter: deps.starter, host: deps.host, pod: runPodConfigFrom(deps.config), botLogin: deps.config.BOT_NAME, ...(log ? { log } : {}) })`.

- [ ] **Step 1:** Write failing cases in `intake.int.test.ts`, describe "pending trigger", seeding rows with `seedPendingTrigger` and claims with `seedClaim`: BR-4 waiting row, claim within the wait, resolve → run owned by the claimer, origin = claimer, row `started`, original event `run_created` and the run's `inbound_event_id`; BR-5 / N10 waiting row with `hold_until` in the past, sweep → refused unlinked once with one notice in the fake provider's posted list, the owner never picked by time; the same sweep again → no second notice; waiting row with `hold_until` in the future and no claim → still waiting; N13 (i) waiting row with two claims → refused unlinked at once, one notice; N13 (j) waiting row with one unpermitted claimer → refused not permitted, no notice, and a later sweep with `hold_until` past does not refuse it as unlinked; N13 (c) refused-unlinked row resolved with no claim → unchanged, no second notice; N13 (k) refused-unlinked row with a late single unpermitted claim → unchanged, no run; late single permitted claim on a refused-unlinked row → run starts, row `started`, one notice in total (BR-20 core half); N13 (e) started and adopted rows → unchanged, no second run; N13 (g) refused-not-permitted row with one claim → unchanged; resolve twice → one run; retry: claim stored on a waiting row but the ticket fetch fails once → the next sweep starts the run; concurrency: claim-resolve and sweep on the same row at once → one outcome (fixed-round pattern ~1688); `inbound_event_id` null → run starts with null `inbound_event_id`. Adopt (BR-11, BR-14, BR-15, BR-16, BR-25 core half): refused-unlinked row → run owned by the presser, origin null, `trigger_source` `manual`, stored command and args, row `adopted`, event `run_created`; adopted or started → conflict; waiting, refused-not-permitted → conflict; unknown id or another project's id → `not_found`; spawner deleted or disabled, max runs, active run of the same spawner, connection needs reconnect → conflict with the reason, row still refused-unlinked; two concurrent adopts → one started, one conflict, one run; N9 derived trigger kind on the rows (bot hop, adopted). `activities-wiring.test.ts` (N16): the sweep activity is built with the plugin host and pod config.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "pending trigger"` and `pnpm --filter @agentdesk/worker exec vitest run test/activities-wiring.test.ts -t "sweep"`. Expected: FAIL.
- [ ] **Step 3:** Extract `routeStoredEventInTx`, implement `pending-trigger.ts`, grow the sweep deps, export from the index, pass the new deps in the worker's `sweepOutbox` activity. In `intake.int.test.ts` describe "startRunWorkflow and sweepOutbox" (~1963), move the three existing `sweepOutbox({ db, starter: ok.starter })` calls (~1983, ~1991, ~1998) to the new deps (`host`, `pod`, `botLogin` from the test's intake deps).
- [ ] **Step 4:** Run the cases from Step 2, the existing intake cases the extraction touches, each in `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts` (`-t "claimed the comment"`, `-t "the same delivery twice is a duplicate with one run"`, `-t "guards: max runs per ticket and an active run of the same skill"`, `-t "guards: an active run of the same prompt rule"`), `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "start failure leaves the run queued; the sweep starts it later and records workflow_id"`, `pnpm --filter @agentdesk/worker exec vitest run test/activities-wiring.test.ts -t "registers every activity the workflows call"` and `pnpm --filter @agentdesk/worker exec vitest run test/schedules.test.ts -t "the production workflow bundle runs the sweep and reconcile workflows against the activities"` (schedules stay green); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(core): pending triggers: resolve, sweep settle and adopt`.

---

### Task 10: Core intake: hold, immediate refusal rows and redelivery

**Depends on:** Task 9

**Files:**

- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `packages/core/test/intake-side-polling.int.test.ts`

**Interfaces:**

- Consumes: `resolvePendingTrigger`, `PENDING_TRIGGER_HOLD_SECONDS` (Task 9); `RunOwner` kind `unclaimed` (Task 8).
- Produces (behaviour in `decideInTx` and `processForProject`, no new export):
  - After the advisory lock and the same-comment run check: an existing `pending_triggers` row for `(project_id, comment_id)` → finish the new event `duplicate_comment` ("a pending trigger already exists for this comment"), insert nothing, and `processForProject` calls `resolvePendingTrigger` for that row after commit.
  - A bot comment (`isDeskAuthor`) whose command parses and has an enabled command spawner: owner `unclaimed` → insert `waiting` row (`hold_until = now() + interval '600 seconds'` in SQL), inbound outcome `pending_owner`, no notice; owner `ignored_owner_unlinked` (two claims, ownerless) → `refused`/`ignored_owner_unlinked` row with `hold_until` null and the existing notice once; owner `ignored_owner_not_permitted` → `refused`/`ignored_owner_not_permitted` row, no notice. The row stores side, ticket ref and kind, command, args, author, author id, raw `createdAt` as `comment_created_at`, channel and the inbound event id. Other bot comments (no command, no enabled spawner) and human comments: no row, as today.
  - `intake run owner decided` logs `claims` and `pending: true|false`.
  - The Task 8 placeholder (`unclaimed` refused at once) is removed.

- [ ] **Step 1:** Write failing cases. `intake.int.test.ts` describe "pending trigger": no claim → held (`pending_owner`, row waiting, no notice, not in the ignored filter `starts_with(outcome,'ignored_')`) (BR-19 core half); then `hold_until` past and the sweep → refused, notice once (BR-5 through intake, BR-7, BR-22, BR-23 through intake); two claims or an ownerless claimer at intake → refused at once, `hold_until` null, one notice (BR-6); unpermitted single claimer at intake → refused not permitted, no notice (BR-3); N13 (a) waiting row redelivered with no claim → one row, same `hold_until`, still waiting; (b) waiting row, claim stored, redelivered → run starts, row started, one run; (d) refused row redelivered after one permitted claim → run starts; (h) in each redelivery the new event is `duplicate_comment`, exactly one ignored row for the comment, and in (b) and (d) the original event is `run_created` and the run's `inbound_event_id`; BR-10 webhook + poll + claim-resolve + sweep on one comment → one run (fixed-round concurrency case); N18 core half: a `TicketEvent` with no `authorId` and no `ticketKind` is held with nulls, a non-ISO `createdAt` is stored as-is; a bot comment with no enabled spawner gets no row. `intake-side-polling.int.test.ts`: poll delivery after the claim → run starts at once (BR-10); N17 edited bot comment fed twice on the poll channel under the same comment id → new event `duplicate_comment`, one row, same `hold_until`, at most one run, and the same after the row started.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "pending trigger"` and `pnpm --filter @agentdesk/core exec vitest run test/intake-side-polling.int.test.ts -t "pending trigger"`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the cases from Step 2, the Task 8 cases (`-t "claimed the comment"`) and the human command cases `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "BR-11: the mapping of the other connection is not used"` and `-t "BR-21: a mapping deleted before the comment is judged starts no run"` (same file); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(core): hold unclaimed bot commands and resolve redeliveries`.

---

### Task 11: API: adopt route and `pendingTriggerId` on the Ignored list

**Depends on:** Task 1, Task 2, Task 9

**Files:**

- Create: `apps/api/src/pending-triggers/pending-triggers.controller.ts`
- Create: `apps/api/src/pending-triggers/pending-triggers.service.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Create: `apps/api/test/pending-triggers.int.test.ts`
- Modify: `apps/api/test/authz.int.test.ts`

**Interfaces:**

- Consumes: `routes.pendingTriggers.runsCreate`, `IgnoredEventDto.pendingTriggerId` (Task 1); `pendingTriggers` (Task 2); `adoptPendingTrigger`, `PendingTriggerDeps` (Task 9).
- Produces:
  - `PendingTriggersController`: `@Post(routePath(routes.pendingTriggers.runsCreate)) @HttpCode(201) runsCreate(@CurrentOrg() org: OrgContext, @Param(...) p: { projectId: string; pendingTriggerId: string }): Promise<RunNowResponse>`; the guard (`routeAccess` entry) runs before the handler.
  - `PendingTriggersService.adopt(org: OrgContext, projectId: string, pendingTriggerId: string): Promise<RunNowResponse>`: calls `adoptPendingTrigger` with the session's org and user (never the body); `not_found` → `NotFoundException`; `conflict` → `ConflictProblemException(detail)`; `started` → `{ runId }`.
  - `RunsService.ignored`: left join `pending_triggers` on `inbound_event_id` and the same `project_id`; `pendingTriggerId` = the row id only when `status = 'refused'` and `reason = 'ignored_owner_unlinked'`, else null (replaces the Task 1 placeholder).
  - `authz.int.test.ts`: `pendingTriggers.runsCreate` leaves `NOT_REGISTERED_YET`.

- [ ] **Step 1:** Write failing cases in `pending-triggers.int.test.ts` through the real guard and `withOrg`, responses through `expectContract`, rows seeded in SQL: BR-11 member, admin, owner adopt → 201, run owned by the presser, origin null, `trigger_source` manual, stored command and args, the event leaves GET ignored; BR-12 viewer → 403, no run; BR-13 admin scoped to P1 adopting a P2 trigger → 404, org B id → 404, unknown id → 404, 401 without a session, member of a suspended org → 403 and no run, permission checked before the lookup (403 for a viewer even on an unknown id); BR-14 already adopted or started → 409, concurrent double press → one 201, one 409, one run; BR-15 refused-not-permitted, a human comment's refusal (no row), a pre-change event (no row) → 409 or no id; BR-16 spawner gone or off, max runs, active run, connection needs reconnect → 409 with the reason, still adoptable; BR-18 `pendingTriggerId` non-null for refused-unlinked rows (refused after the hold and at once), null for not permitted, human refusal, pre-change and adopted rows, and adopting the not-permitted id → 409; BR-19 a waiting row is absent from GET ignored and adopt → 409; BR-24 and BR-25 adopt steps of N13 (i) and (k) → 201; args come only from the stored row (a request body is ignored).
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/api exec vitest run test/pending-triggers.int.test.ts -t "adopt"` and `-t "ignored list"`. Expected: FAIL.
- [ ] **Step 3:** Implement and register the controller and service in `app.module.ts`; remove the key from `NOT_REGISTERED_YET`.
- [ ] **Step 4:** Run the cases from Step 2 and, in `pnpm --filter @agentdesk/api exec vitest run test/authz.int.test.ts`, the cases `-t "N3: the table has a row for every route key and no other, and every key is in routeAccess"`, `-t "no session gets 401 on every route and 4401 on both terminals"`, `-t "a viewer gets 403 on every write and on every read a viewer may not do"`, `-t "a member with no assignment gets 403 everywhere except their own access"` and `-t "every routeAccess key is registered, a terminal socket, or listed as added by a later task"` (one run each); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(api): adopt a refused bot command as the presser`.

---

### Task 12: Worker: store claims from the pod log, resolve matching triggers and ship the shapes env

**Depends on:** Task 3, Task 7, Task 9, Task 10

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**

- Consumes: `CodePart.commentIdShapes` (Task 3); `ParsedLogLine.postedCommentIds`, `RunJobInput.commentIdShapes` (Task 7); `resolvePendingTrigger`, `PendingTriggerDeps` (Task 9); the hold rows from intake (Task 10).
- Produces:
  - `buildRunJob` gets `commentIdShapes: codeHost.commentIdShapes` (fresh and resume pods).
  - `followPodLogs`: on kind `posted_comments` with ids, insert claims through `withOrg(ctx.orgId)` with `orgId`, `projectId`, `runId` from the followed run's context only, `on conflict do nothing`; log `comment claims stored` (runId, count); then select pending triggers of `ctx.projectId` with those comment ids whose status is `waiting`, or `refused` with reason `ignored_owner_unlinked`, and call `resolvePendingTrigger` for each with `PendingTriggerDeps` built from the activity deps (`startRun` = `startRunWorkflow`); a resolve throw is logged (`pending trigger resolve failed`) and never fails the follow.

- [ ] **Step 1:** Write failing cases. `run.activities.int.test.ts` with the `logging(lines)` gateway helper: N8 a `posted` line stores one claim, the same line twice is one row; N14 a line with extra fields or naming another run stores the followed run's ids only; BR-2 / BR-4 chain: a bot comment held by real intake, then the posting run's pod prints the line → claim → the waiting trigger resolves → chained run with owner P and `origin_run_id` = the posting run; N13 (f) a late claim on a refused-unlinked row → run starts, row `started`, one notice in total; N9 bot-hop row shape; the job env holds `AGENTDESK_COMMENT_ID_SHAPES` from the fake code plugin.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "comment claims"`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the case from Step 2 and the existing follow cases `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "a pushed branch fills change_request_url with the https URL"` and `-t "a follower retry re-reading the log stores each entry once"` (same file); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** `devbox run fix`; commit `feat(worker): store posted comment claims and resolve pending triggers`.

---

### Task 13: Local e2e specs follow the claim rule (written, not run)

**Depends on:** Task 10, Task 12

**Files:**

- Modify: `apps/web/e2e/local/rbac-triggers.spec.ts`
- Modify: `apps/web/e2e/local/run-author.spec.ts`

**Interfaces:**

- Consumes: the tables (Task 2), the hold (Task 10), the worker claim writer and sweep (Task 12).
- Produces: after `postBotComment` / `commentAs` returns the held outcome, the spec inserts the claim row with `pg` (pattern of `run-model.spec.ts` ~202) and polls for the run with `expect.poll`; refusal cases set `hold_until` to the past with `pg` and poll the Ignored list. `rbac-triggers.spec.ts`: BR-53 TC-53.1/53.2 and BR-71 TC-71.1/71.2 seed a claim; the BO-1 linked-issue case is replaced (not deleted) by "a PR linked to an issue whose run is live, with no claim, is refused after the hold"; BO-2/BO-4 follow the claim rule (notice once); BR-72 seeds a claim, then expects not permitted. `run-author.spec.ts`: TC-34.1/34.2 via `runBoth` seed claims. No new spec, no helper change under `apps/web/e2e/`; `intake-linked.spec.ts` and `user-mappings.spec.ts` unchanged.

- [ ] **Step 1:** Edit the two specs as above; timeouts and `expect.poll` only, no fixed waits.
- [ ] **Step 2:** `pnpm typecheck` for `@agentdesk/web` (the specs compile). Do not run them: the human ruled out local e2e; the PR lists each changed case as written, not run.
- [ ] **Step 3:** `devbox run fix`; commit `test(web): local trigger specs follow the comment claim rule`.

---

### Task 14: ADRs 0105, 0106, 0107 and 0108 rewritten in place

**Depends on:** Task 3, Task 5, Task 6, Task 7, Task 10, Task 11, Task 12

**Files:**

- Modify: `docs/adr/0105-provider-plugins-and-connections.md`
- Modify: `docs/adr/0106-ticket-intake-and-triggers.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0108-run-lifecycle.md`

**Interfaces:**

- Produces (rules rewritten in place, no amendment logs, no spec or plan links, code paths and issues only, `Last verified` updated after checking each claim against the branch):
  - 0105: `CodePart.commentIdShapes` (data; omitted means no claims; GitHub, GitLab and fake declare it; Trello and Jira do not).
  - 0106: bot owner = owner of the one run in the project that claimed the comment, `origin_run_id` = that run; the clock and linked-issue rules are gone; the 600 s hold (`PENDING_TRIGGER_HOLD_SECONDS`, DB clock, 30 s sweep); `pending_owner`; immediate refusals; redelivery (`duplicate_comment`, one row per comment); late claim; the adopt route (`run:create`, presser owns the run, `trigger_source` manual, router guards at press time); `pendingTriggerId` on the Ignored list; notice once per comment.
  - 0107: the managed after-tool hook runs on every tool in the Claude, Codex and OpenCode runners; known gap: a run whose output hides the id while another run's tool shows it alone gives the hop to the wrong owner (no access gain; a forged second claim refuses the hop).
  - 0108: the `posted` line carries comment ids only; claim identity from the followed run's row; the sweep settles waiting triggers and needs the plugin host and pod config.

- [ ] **Step 1:** Rewrite the four ADRs; verify each changed claim against the code on the branch.
- [ ] **Step 2:** If an ADR conflicts with the code or another ADR, report it to the human with the Talking to humans template; do not resolve it silently.
- [ ] **Step 3:** `devbox run fix`; commit `docs(adr): comment claims decide the bot command owner`.
