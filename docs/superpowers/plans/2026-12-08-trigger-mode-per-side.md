<!-- dev-plan: kind=plan id=trigger-mode-per-side rev=1 hash=2efb2d7066e5 spec=docs/superpowers/specs/2026-12-07-trigger-mode-per-side-design.md spec-hash=6a385d1879e7 -->
# Trigger Mode per Side Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each project side (repository, board) has its own exclusive trigger mode and interval (one shared row when both sides use the same connection), Polling is always the default, and Webhook is offered only where the side's connection can carry a hook, registering that one repository or board on save and recording the result.

**Architecture:** plugin-sdk 1.1.0 adds `registerWebhookTarget` (one target per call, never a second hook), `deploymentReady` and manifest `webhookTip`/`docsUrl`. Migration 0060 adds per-side columns on `projects`, `connections.webhook_reason`, `inbound_events.side` and the RLS table `webhook_targets`. Core owns the pure availability rule (`triggerModesOf`) and `registerWebhookPath` (one plugin call plus a row upsert under `withOrg`), used synchronously by the api on save and by a new worker `WebhookCheckWorkflow` on reconnect and at deploy. The core intake gate ignores webhook deliveries for Polling sides; the worker polls only Polling sides and does a one-off final poll on a Polling → Webhook switch. The web reads availability from DTOs it already loads.

**Tech Stack:** NestJS/Fastify, Temporal (TypeScript SDK, time-skipping tests), Drizzle/Postgres (RLS, `withOrg`), Zod, Vite/TanStack Router/Query, Storybook, MSW, Playwright (mock and local), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-trigger-mode-per-side-design.md`

## Global Constraints

- Mode per side `webhook | polling`; interval per side 300, 600, 900 or 1800 seconds. Polling is always the default (API create without a mode, setup preselection); Webhook is never a default.
- "Same connection" means the same connection id. A same-connection project refuses different modes or intervals for its sides: 400 in the api, CHECK `projects_one_trigger_per_connection_check` in the db. For one connection the board fields (`triggerMode`, `pollIntervalSeconds`) set both sides.
- `ProjectDto.triggerMode`/`pollIntervalSeconds` and the top level of `ProjectConnectionDto` stay the board side (for one connection, the project). New fields: `codeTriggerMode`, `codePollIntervalSeconds`, `ProjectConnectionDto.modes`, `.registration`, `.code: TriggerSideDto | null` (null for one connection).
- `WebhookReason` (one set everywhere): `no_permission`, `key_not_deployment`, `secret_missing`, `deployment_not_ready`, `reauth`, `unavailable`, `rate_limited`, `not_found`, `conflict`. `WebhookRegistrationStatus`: `registered | failed | skipped | not_applicable | pending`. Stored and logged as codes only, never provider text (rule 5). Log line: `webhook registration provider= connectionId= status= reason= scope=`.
- Connection-scope skips (`secret_missing`, `key_not_deployment` on a per-target connection) set `connections.webhook_reason` and hide Webhook on every path of that connection until a reconnect clears it. Per-path failures keep Webhook offered with the last reason; a retry calls the plugin again.
- Registration on save is synchronous, outside any transaction, before the insert or update; it is made even when a row already says registered (confirms, creates none). Failure → 400 with pointer `/triggerMode` or `/codeTriggerMode` and the reason; nothing saved; on create no project row, cursor or schedule. App-level sides make no call and need `deploymentReady()`.
- No cap on hooks anywhere (`MAX_HOOKS` and bulk listing removed). Connect registers nothing. Agent Desk never removes a hook.
- Hook address `${PUBLIC_ORIGIN}/webhooks/${provider}/${orgId}/${connectionId}`; the registered path comes only from the project row or the validated create body's own connections under the session's org.
- Temporal names: `WORKFLOW.webhookCheck = 'WebhookCheckWorkflow'`, `webhookCheckWorkflowId(connectionId) = 'webhook-check-{connectionId}'`, `pollFinalWorkflowId(projectId, side) = 'poll-final-{projectId}-{side}'`.
- Intake outcome `ignored_side_polling` (webhook channel only, per project in the ADR-0039 fan-out, after the constant-time signature check). Poll channel is never gated.
- Access (ADR-0036, no change to `access.ts`): `POST /api/projects` org `project:create`; `PATCH /api/projects/:projectId` project `project:update`; `GET /api/projects/:projectId/connection` and `/ignored` project `project:read`; `POST /api/projects/:projectId/connection/poll` project `run:create`; `GET /api/connections`, `/:connectionId/repos`, `/boards` org `connection:read`; connect, callback, reconnect org `connection:create`; `GET /api/providers` signed-in user. Workflows and boot step carry `orgId` and write only under `withOrg`. Every refusal (403 before lookup, 404 out of scope or other org) makes no provider call and saves nothing.
- No route is added or renamed. No new dependency. No new config key (`PUBLIC_ORIGIN`, `GITHUB_WEBHOOK_SECRET`, `TRELLO_API_KEY`/`TRELLO_API_SECRET`, `FAKE_WEBHOOK_SECRET` through existing configs).
- `webhookTip`: plain text, 1..200 characters, no `<` or `>`; `docsUrl`: absolute `https://`. Both from manifests only; the web renders the tip as text and the "Setup guide" link with `target="_blank" rel="noopener noreferrer"`, hidden when null. No provider name hardcoded in web code (rule 3); no copy names a repository/board cap.
- UI copy is verbatim from the spec's "UI and Storybook › Copy" and "User flows"; tokens only.
- Storybook first is a blocker from the spec, not an ordering preference: every task that implements or wires this UI depends on the Storybook task(s).
- Sensitive paths (`review:sensitive`): migration 0060 and `webhook_targets` RLS, webhooks (gate, registration), secrets/tokens (plugin connect code), worker poll.
- Migration 0060 creates no `webhook_targets` row and calls no provider. Never edit an applied migration.
- No real sleeps; inject the Clock; fake markers and hook records are stack-wide, so e2e specs use random external ids and count only their own connection's hooks.

## Review Focus

- A path containing quotes, slashes or unicode (`o'brien/repo`, a Trello board id with `%`): stored and matched as a parameter, never interpolated; registration and availability still work. Pinned in Task 6 (`webhook-registration.int.test.ts` "a path with quotes is stored and read back verbatim").
- Two saves of Webhook on the same path at the same moment (two admins, or two projects): one hook, both saves succeed, one `webhook_targets` row (upsert on `(connection_id, path)`, last writer wins). Pinned in Task 9 (`projects.int` "two concurrent Webhook saves on one path leave one hook and one row").
- A provider that hangs: the save fails with `unavailable` within the plugin fetch timeout and nothing changes; the api request does not hang. Pinned in Task 5 (fake outcome `failed:unavailable`) and Task 9 (`projects.int` "a provider timeout answers 400 unavailable and keeps the previous mode").
- A reconnect while a `WebhookCheckWorkflow` for the same connection is still running: the old run is terminated and the new one registers with the latest credential; no row from the old credential survives. Pinned in Task 8 (`connections.int` "reconnect terminates a running check") and Task 11 (workflow test "terminated run leaves rows consistent").
- A same-connection PATCH that sends only `codeTriggerMode` (or only `codePollIntervalSeconds`) equal to the current board value: accepted as a no-op on that field, not a 400; a different value is 400. Pinned in Task 9 (`projects.int` "same connection: an equal code value is accepted, a different one is 400").

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Plugin SDK 1.1.0: per-target webhook registration, deployment readiness, tips | none |
| 1 | Task 2: Contracts and migration 0060 for per-side modes and webhook targets | none |
| 1 | Task 22: ADR 0050 and runbook fixes | none |
| 2 | Task 3: GitHub and GitLab plugins: one target per call, no cap | Task 1 |
| 2 | Task 4: Trello and Jira plugins: board target, connection-scope skips, account-scope site hook | Task 1 |
| 2 | Task 5: Fake plugin: scripted registration outcomes and a hooks list | Task 1 |
| 2 | Task 6: Core availability rule and registerWebhookPath | Task 1, Task 2 |
| 2 | Task 7: Intake gate: webhook deliveries for Polling sides are ignored | Task 2 |
| 2 | Task 12: Worker poll per side and the final poll | Task 2 |
| 2 | Task 13: Storybook: trigger mode component, desk panel and connection row | Task 2 |
| 3 | Task 9: API project save per side: validation, synchronous registration, Polling default, audit, schedules | Task 5, Task 6 |
| 3 | Task 11: Worker WebhookCheckWorkflow, deploy re-check and reconcile | Task 5, Task 6 |
| 3 | Task 14: Storybook: setup step mode groups, SetupReady and compact status boards | Task 13 |
| 3 | Task 15: Web: desk Repository and board tab per side | Task 13 |
| 4 | Task 8: API connections: no hook at connect, reconnect re-check, availability on DTOs | Task 3, Task 4, Task 5, Task 6, Task 9 |
| 4 | Task 10: API project connection per side, Check now and upgrade read path | Task 9 |
| 4 | Task 16: Web: setup step 1 per-side modes | Task 14 |
| 4 | Task 17: Web: compact status surfaces, runs banner and audit labels | Task 14, Task 15 |
| 4 | Task 18: E2E local helpers and existing webhook deliveries on explicit Webhook sides | Task 5, Task 7, Task 9 |
| 5 | Task 19: E2E local: trigger-mode spec | Task 8, Task 10, Task 11, Task 12, Task 15, Task 16, Task 17, Task 18 |
| 5 | Task 20: E2E local: mixed project, connection health and lower roles per side | Task 8, Task 10, Task 11, Task 12, Task 15, Task 17, Task 18 |
| 5 | Task 21: E2E mock: desk, setup and access states | Task 15, Task 16, Task 17 |

```mermaid
graph LR
  T1["1: Plugin SDK 1.1.0: per-target webhook registration, deployment readiness, tips"]
  T2["2: Contracts and migration 0060 for per-side modes and webhook targets"]
  T3["3: GitHub and GitLab plugins: one target per call, no cap"]
  T4["4: Trello and Jira plugins: board target, connection-scope skips, account-scope site hook"]
  T5["5: Fake plugin: scripted registration outcomes and a hooks list"]
  T6["6: Core availability rule and registerWebhookPath"]
  T7["7: Intake gate: webhook deliveries for Polling sides are ignored"]
  T8["8: API connections: no hook at connect, reconnect re-check, availability on DTOs"]
  T9["9: API project save per side: validation, synchronous registration, Polling default, audit, schedules"]
  T10["10: API project connection per side, Check now and upgrade read path"]
  T11["11: Worker WebhookCheckWorkflow, deploy re-check and reconcile"]
  T12["12: Worker poll per side and the final poll"]
  T13["13: Storybook: trigger mode component, desk panel and connection row"]
  T14["14: Storybook: setup step mode groups, SetupReady and compact status boards"]
  T15["15: Web: desk Repository and board tab per side"]
  T16["16: Web: setup step 1 per-side modes"]
  T17["17: Web: compact status surfaces, runs banner and audit labels"]
  T18["18: E2E local helpers and existing webhook deliveries on explicit Webhook sides"]
  T19["19: E2E local: trigger-mode spec"]
  T20["20: E2E local: mixed project, connection health and lower roles per side"]
  T21["21: E2E mock: desk, setup and access states"]
  T22["22: ADR 0050 and runbook fixes"]
  T1 --> T3
  T1 --> T4
  T1 --> T5
  T1 --> T6
  T2 --> T6
  T2 --> T7
  T3 --> T8
  T4 --> T8
  T5 --> T8
  T6 --> T8
  T9 --> T8
  T5 --> T9
  T6 --> T9
  T9 --> T10
  T5 --> T11
  T6 --> T11
  T2 --> T12
  T2 --> T13
  T13 --> T14
  T13 --> T15
  T14 --> T16
  T14 --> T17
  T15 --> T17
  T5 --> T18
  T7 --> T18
  T9 --> T18
  T8 --> T19
  T10 --> T19
  T11 --> T19
  T12 --> T19
  T15 --> T19
  T16 --> T19
  T17 --> T19
  T18 --> T19
  T8 --> T20
  T10 --> T20
  T11 --> T20
  T12 --> T20
  T15 --> T20
  T17 --> T20
  T18 --> T20
  T15 --> T21
  T16 --> T21
  T17 --> T21
```
<!-- dev-plan:graph:end -->

### Task 1: Plugin SDK 1.1.0: per-target webhook registration, deployment readiness, tips

**Depends on:** none

**Files:**

- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/values.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/src/index.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Test: `packages/plugin-sdk/test/testkit.test.ts`
- Test: `packages/plugin-sdk/test/schemas.test.ts`

**Interfaces:**

- Produces (`values.ts`):
  - `WebhookSkipReasonSchema = z.enum(['no_permission', 'key_not_deployment', 'secret_missing'])`, type `WebhookSkipReason`.
  - `WebhookTargetResultSchema = z.discriminatedUnion('status', [z.object({ status: z.literal('registered'), scope: z.enum(['target', 'account']) }), z.object({ status: z.literal('skipped'), reason: WebhookSkipReasonSchema, scope: z.enum(['target', 'connection']) })])`, type `WebhookTargetResult`.
- Produces (`plugins.ts`):
  - `ConnectPart.registerWebhookTarget?(ctx: ConnectionContext, i: { url: string; secret: string; path: string }): Promise<WebhookTargetResult>`; doc comment: throws `PluginError` to mean failed; MUST NOT create a hook when one for `url` already exists on that target; `path` `''` means account-wide.
  - `ConnectPart.registerWebhook` keeps its signature with `/** @deprecated use registerWebhookTarget; the host calls it as an account-scope fallback */`.
  - `WebhookPart.deploymentReady?(): boolean`.
- Produces (`manifest.ts`): `ProviderManifestSchema` gains `webhookTip: z.string().min(1).max(200).regex(/^[^<>]*$/).optional()` and `docsUrl: z.string().url().refine((u) => u.startsWith('https://')).optional()`.
- Produces (`version.ts`): `CONTRACT_VERSION = '1.1.0'`.
- Produces (`testkit/checks.ts`): `ContractFixtures.webhookTarget?: { path: string; url: string; secret: string; countHooks(): Promise<number> }`; new checks run when the plugin has `registerWebhookTarget` and the fixture is given: `registerWebhookTarget result parses`, `registering twice creates one hook` (calls twice, `countHooks()` is 1 after both), `deploymentReady returns a boolean` (when present), `manifest webhookTip and docsUrl parse` (when present).

- [x] **Step 1: Write failing tests.** `schemas.test.ts`: `WebhookTargetResult parses registered/target, registered/account, skipped/no_permission/target, skipped/secret_missing/connection`; `refuses skipped without reason and an unknown scope`; `manifest refuses a webhookTip over 200 chars, an empty tip and one with "<b>"`; `manifest refuses docsUrl "http://x" and "/docs/x"; accepts "https://example.com/docs"`; `CONTRACT_VERSION is 1.1.0`. `testkit.test.ts`: `a conforming fake plugin passes the webhook-target checks`; `a plugin that creates a second hook fails "registering twice creates one hook"` (stub that appends on every call; `countHooks` returns 2); `a plugin returning { status: "ok" } fails "registerWebhookTarget result parses"`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-sdk test`; expect FAIL.
- [x] **Step 3: Implement** the schemas, interface members, version bump, exports from `index.ts` (`WebhookTargetResultSchema`, `WebhookSkipReasonSchema` and their types) and the checks.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/plugin-sdk test` and `pnpm --filter @agentdesk/plugin-sdk typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-sdk): add per-target webhook registration and manifest tips (1.1.0)`.

### Task 2: Contracts and migration 0060 for per-side modes and webhook targets

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/enums.ts`
- Modify: `packages/contracts/src/schemas/connections.ts`
- Modify: `packages/contracts/src/schemas/providers.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `packages/contracts/src/schemas/audit.ts`
- Test: `packages/contracts/src/schemas/projects.test.ts`
- Test: `packages/contracts/src/schemas/connections.test.ts`
- Test: `packages/contracts/src/schemas/providers.test.ts`
- Test: `packages/contracts/src/schemas/audit.test.ts`
- Create: `packages/db/migrations/0060_trigger_mode_per_side.sql`
- Create: `packages/db/migrations/meta/0060_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Test: `packages/db/test/migrate.int.test.ts`
- Test: `packages/db/test/rls.int.test.ts`
- Modify: `packages/db/test/applied-migrations.sha256`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`

**Interfaces:**

- Produces (contracts):
  - `WebhookRegistrationStatus = z.enum(['registered','failed','skipped','not_applicable','pending'])`; `WebhookReason = z.enum(['no_permission','key_not_deployment','secret_missing','deployment_not_ready','reauth','unavailable','rate_limited','not_found','conflict'])`; `WebhookDelivery = z.enum(['per_target','app_level','none'])`.
  - `ConnectionDto.webhook = z.object({ delivery: WebhookDelivery, available: z.boolean(), reason: WebhookReason.nullable() })`.
  - `RepoDto` and `BoardDto` gain `triggerModes: z.array(TriggerMode).min(1)`, `webhookReason: WebhookReason.nullable()`.
  - `ProviderDto` gains `webhookTip: z.string().min(1).max(200).regex(/^[^<>]*$/).nullable()`, `docsUrl: z.string().url().refine(https).nullable()`.
  - `ProjectDto` gains `codeTriggerMode: TriggerMode`, `codePollIntervalSeconds: PollInterval`.
  - `CreateProjectRequest`: `triggerMode: TriggerMode.optional()`, `+ codeTriggerMode: TriggerMode.optional()`, `+ codePollIntervalSeconds: PollInterval.optional()`. `UpdateProjectRequest`: `+ codeTriggerMode`, `+ codePollIntervalSeconds` (optional). No schema-level same-connection refinement (the api knows the connections).
  - `RegistrationDto = z.object({ status: WebhookRegistrationStatus, reason: WebhookReason.nullable(), checkedAt: Timestamp.nullable() })`.
  - `TriggerSideDto = z.object({ mode: TriggerMode, modes: z.array(TriggerMode).min(1), registration: RegistrationDto, webhook: <existing webhook shape>, polling: <existing polling shape> })`.
  - `ProjectConnectionDto` = existing fields `+ modes`, `+ registration`, `+ code: TriggerSideDto.nullable()`.
  - `audit.ts` audited project fields `+ 'codeTriggerMode'`, `+ 'codePollIntervalSeconds'`.
- Produces (db, `app.ts`): `projects.codeTriggerMode` (`code_trigger_mode`), `projects.codePollIntervalSeconds` (`code_poll_interval_seconds`), `projects.triggerMode` default `'polling'`; `connections.webhookReason` (`webhook_reason text null`); `inboundEvents.side` (`side text null`, CHECK in `('board','code')`); `webhookTargets` table `{ orgId, connectionId, path, status, reason, checkedAt }` PK `(connection_id, path)`, FK `connection_id → connections.id on delete cascade`, index `(org_id)`, CHECK status in `('registered','failed','skipped')`; exported type `WebhookTargetRow`.
- Migration 0060 SQL: add both code columns (`code_trigger_mode text not null default 'polling'` CHECK in `('webhook','polling')`; `code_poll_interval_seconds integer` nullable at first), backfill per org from `trigger_mode`/`poll_interval_seconds` with the FORCE-RLS per-org loop used in 0055, then `SET NOT NULL` and CHECK in `(300,600,900,1800)`; `ALTER trigger_mode SET DEFAULT 'polling'`; add `projects_one_trigger_per_connection_check`; `connections.webhook_reason`; `inbound_events.side`; `webhook_targets` with `org_isolation` policy, ENABLE + FORCE RLS and the app grants used by other org tables.
- Placeholders (named, replaced later): `projects.service` `toDto` maps the two code columns for real; `connection()` fills `modes: [row.triggerMode]`, `registration: { status: 'not_applicable', reason: null, checkedAt: null }`, `code: null` (replaced by Task 10); `create()` writes `codeTriggerMode = triggerMode ?? 'polling'` and `codePollIntervalSeconds = pollIntervalSeconds ?? 600` and treats an omitted `triggerMode` as `'polling'` (replaced by Task 9). `connections.service` fills `webhook: { delivery: 'none', available: false, reason: null }` and `triggerModes: ['polling'], webhookReason: null` on repos and boards (replaced by Task 8). The `ProviderDto` placeholder `webhookTip: null, docsUrl: null` lives in core `to-dto.ts` (see OPEN; replaced by Task 6).

- [x] **Step 1: Write failing contract tests.** `projects.test.ts`: `CreateProjectRequest without triggerMode parses`; `accepts codeTriggerMode and codePollIntervalSeconds`; `refuses codePollIntervalSeconds 120`; `ProjectConnectionDto parses with code null and with a TriggerSideDto`; `RegistrationDto refuses reason "provider says no"`. `connections.test.ts`: `ConnectionDto requires webhook`; `RepoDto/BoardDto require triggerModes (non-empty) and webhookReason`. `providers.test.ts`: `webhookTip non-empty when present, at most 200 chars, no markup`; `docsUrl refuses http and relative`. `audit.test.ts`: `project audit fields include codeTriggerMode and codePollIntervalSeconds`.
- [x] **Step 2: Write failing db tests.** `migrate.int.test.ts` from `startPgAt('0059_poll_cursor_side')` seeding two orgs with webhook/600, polling/900 and a mixed project: `0060 copies trigger_mode and poll_interval_seconds to the code side per org`; `new projects default to polling on both sides`; `same-connection project with different code mode violates projects_one_trigger_per_connection_check`; `mixed project accepts different modes`; `code_poll_interval_seconds refuses 120`; `inbound_events.side refuses "repo"`; `webhook_targets has FORCE RLS`; `migration creates no webhook_targets rows`. `rls.int.test.ts`: `webhook_targets: org A cannot read or insert org B rows`; `a path with a quote round-trips`.
- [x] **Step 3: Run** `pnpm --filter @agentdesk/contracts test` and `pnpm --filter @agentdesk/db test:integration -- migrate rls`; expect FAIL.
- [x] **Step 4: Implement** the contracts, the migration (hand SQL plus `pnpm --filter @agentdesk/db db:generate` snapshot and journal), the schema, the new hash line, and the named placeholders so api and web typecheck; update `mocks/dto/projects.ts` so `mocks/msw/contract.test.ts` parses it.
- [x] **Step 5: Run** `pnpm --filter @agentdesk/contracts test`, `pnpm --filter @agentdesk/db test:integration -- migrate rls`, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/web typecheck`, `pnpm --filter @agentdesk/web test -- contract`; expect PASS.
- [x] **Step 6: Commit** `feat(db): add per-side trigger mode, webhook targets and their contracts (0060)`.

### Task 3: GitHub and GitLab plugins: one target per call, no cap

**Depends on:** Task 1

**Files:**

- Modify: `plugins/github/src/connect.ts`
- Modify: `plugins/github/src/webhook.ts`
- Modify: `plugins/github/src/manifest.ts`
- Test: `plugins/github/test/connect.test.ts`
- Test: `plugins/github/test/contract.test.ts`
- Modify: `plugins/gitlab/src/connect.ts`
- Modify: `plugins/gitlab/src/manifest.ts`
- Test: `plugins/gitlab/test/connect.test.ts`
- Test: `plugins/gitlab/test/contract.test.ts`

**Interfaces:**

- Consumes: Task 1 `ConnectPart.registerWebhookTarget`, `WebhookTargetResult`, `WebhookPart.deploymentReady`, manifest `webhookTip`/`docsUrl`, testkit `ContractFixtures.webhookTarget`.
- Produces: GitHub `registerWebhookTarget(ctx, { url, secret, path: 'owner/repo' })`: lists that repo's hooks; one with `config.url === url` → `{ status: 'registered', scope: 'target' }` with no POST; 403/404 on the hooks list or create because the account is not admin → `{ status: 'skipped', reason: 'no_permission', scope: 'target' }`; otherwise POST one hook. GitHub `deploymentReady()` = `GITHUB_WEBHOOK_SECRET` set in `deps.config`. GitLab: `GET /projects/:url-encoded-path`, access level below Maintainer (40) → skipped `no_permission`; existing hook with that url reused; else POST one. Both: `MAX_HOOKS` and the bulk listing removed; `registerWebhook` removed from both (the host fallback covers plugins that still have it).
- Manifests: `webhookTip` copied verbatim from the spec table ("Webhooks need admin rights on the repository. With the GitHub App, the deployment's GITHUB_WEBHOOK_SECRET must be set." / "Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address."); `docsUrl` = absolute https URL of `docs/runbooks/connect-github-app-local.md` / `connect-gitlab.md` in the repo's GitHub blob view.

- [x] **Step 1: Write failing tests** with stubbed fetch: `github: existing hook for the url → registered, no POST`; `github: no hook → one POST with the url and secret, registered/target`; `github: not admin (403) → skipped no_permission`; `github: 429 → throws PluginError rate_limited`; `github: one call never lists other repos (no cap)`; `github: deploymentReady follows GITHUB_WEBHOOK_SECRET`; same set for gitlab with `access_level 30 → skipped no_permission`; contract tests run `runContractChecks` with a `webhookTarget` fixture whose `countHooks` reads the stub's recorded POSTs, and assert `manifest.webhookTip` length ≤ 200 and `docsUrl` starts with `https://`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-github test` and `pnpm --filter @agentdesk/plugin-gitlab test`; expect FAIL.
- [x] **Step 3: Implement** both plugins as above.
- [x] **Step 4: Run** the same commands plus `typecheck` for both; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-github): register one webhook target per call` (and the gitlab change in the same commit, scope `plugins`).

### Task 4: Trello and Jira plugins: board target, connection-scope skips, account-scope site hook

**Depends on:** Task 1

**Files:**

- Modify: `plugins/trello/src/connect.ts`
- Modify: `plugins/trello/src/manifest.ts`
- Test: `plugins/trello/test/connect.test.ts`
- Test: `plugins/trello/test/contract.test.ts`
- Modify: `plugins/jira/src/connect.ts`
- Modify: `plugins/jira/src/manifest.ts`
- Test: `plugins/jira/test/connect.test.ts`
- Test: `plugins/jira/test/contract.test.ts`

**Interfaces:**

- Consumes: as Task 3.
- Produces: Trello `registerWebhookTarget(ctx, { url, path: boardId })`: no `TRELLO_API_SECRET` → `{ status: 'skipped', reason: 'secret_missing', scope: 'connection' }`; pasted key ≠ `TRELLO_API_KEY` → `{ status: 'skipped', reason: 'key_not_deployment', scope: 'connection' }`; existing webhook for `callbackURL === url` and `idModel === boardId` → registered/target with no POST; else POST one. Jira: one site hook, returns `{ status: 'registered', scope: 'account' }` whatever `path` is; an existing hook for `url` is reused. `registerWebhook` removed from both.
- Manifests: tips verbatim from the spec table (trello, jira); `docsUrl` absolute https to `connect-trello.md` / `connect-jira.md`.

- [x] **Step 1: Write failing tests:** `trello: without the deployment secret returns skipped secret_missing` (spec failing-first test), `trello: a pasted key that is not the deployment key returns skipped key_not_deployment with scope connection`, `trello: existing webhook for url and board → registered, no POST`, `trello: new board → one POST`, `trello: no cap (no listing of other boards)`, `jira: registers once with scope account`, `jira: existing site hook reused`, `jira: 403 → throws PluginError` (code per existing error mapping), contract tests with `webhookTarget` fixtures and manifest field asserts.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-trello test` and `pnpm --filter @agentdesk/plugin-jira test`; expect FAIL.
- [x] **Step 3: Implement** both plugins.
- [x] **Step 4: Run** the same commands plus `typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(plugins): register Trello board and Jira site webhooks on demand`.

### Task 5: Fake plugin: scripted registration outcomes and a hooks list

**Depends on:** Task 1

**Files:**

- Modify: `plugins/fake/src/connect.ts`
- Modify: `plugins/fake/src/store.ts`
- Modify: `plugins/fake/src/dev.ts`
- Modify: `plugins/fake/src/webhook.ts`
- Modify: `plugins/fake/src/manifest.ts`
- Test: `plugins/fake/test/connect.test.ts`
- Test: `plugins/fake/test/contract.test.ts`
- Test: `plugins/fake/test/store.test.ts`

**Interfaces:**

- Consumes: as Task 3.
- Produces (store): `FakeStore.recordHook(i: { externalId: string; path: string; url: string }): 'created' | 'exists'`; `FakeStore.hooks(externalId: string): { path: string; url: string }[]`; `FakeStore.setWebhookOutcome(externalId: string, o: { path?: string; outcome: string }): void` and `webhookOutcome(externalId: string, path: string): FakeWebhookOutcome` where `FakeWebhookOutcome = { kind: 'registered' } | { kind: 'failed'; code: PluginErrorCode } | { kind: 'skipped'; reason: WebhookSkipReason; scope: 'target' | 'connection' } | { kind: 'rate_limited'; seconds: number }`, parsed from `registered | failed:<code> | skipped:<reason>[:connection] | rate_limited:<seconds>`; marker files like the revoke marker (`store.ts:225-242`); a path-specific marker wins over the connection-wide one; default registered.
- Produces (connect): `registerWebhookTarget` reads the outcome; `registered` → `recordHook` (no second hook for the same url+path) and `{ status: 'registered', scope: 'target' }`; `failed:<code>` → throws `PluginError(code)`; `rate_limited:<s>` → throws `PluginError('rate_limited')` with its reset time; `skipped:…` → skipped result.
- Produces (dev routes): `POST /dev/fake/connections/:externalId/webhook-outcome` body `{ path?: string; outcome: string }` (Zod-validated, 400 on a bad outcome); `GET /dev/fake/hooks?externalId=` → `{ hooks: { path: string; url: string }[] }`.
- Produces: `deploymentReady()` = `FAKE_WEBHOOK_SECRET` set (default `dev`, `plugins/fake/src/config.ts:7`); manifest `webhookTip` "Test provider: webhooks work when the deployment sets FAKE_WEBHOOK_SECRET." and an absolute https `docsUrl`.

- [x] **Step 1: Write failing tests:** `store: recordHook twice for one url and path keeps one hook`; `store: outcome parsing for each marker form, and a bad marker throws`; `store: path marker wins over connection marker`; `connect: default outcome registers and records one hook`; `connect: skipped:secret_missing:connection returns scope connection`; `connect: failed:unavailable throws PluginError unavailable`; `connect: rate_limited:60 throws rate_limited`; `connect: a pre-existing hook for the url is reused`; `deploymentReady false without FAKE_WEBHOOK_SECRET`; contract tests with the `webhookTarget` fixture.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-fake test`; expect FAIL.
- [x] **Step 3: Implement** store, connect, dev routes, webhook and manifest changes.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/plugin-fake test` and `typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-fake): script webhook registration outcomes and list recorded hooks`.

### Task 6: Core availability rule and registerWebhookPath

**Depends on:** Task 1, Task 2

**Files:**

- Create: `packages/core/src/providers/trigger-modes.ts`
- Create: `packages/core/src/providers/webhook-registration.ts`
- Modify: `packages/core/src/providers/index.ts`
- Modify: `packages/core/src/temporal-names.ts`
- Test: `packages/core/test/providers/trigger-modes.test.ts`
- Test: `packages/core/test/providers/webhook-registration.int.test.ts`

**Interfaces:**

- Consumes: Task 1 SDK types; Task 2 `webhookTargets`, `connections.webhookReason`, contracts enums.
- Produces (`trigger-modes.ts`, pure):
  - `webhookDeliveryOf(provider: InstalledProvider, method: { kind: 'redirect' | 'form'; actsAsPerson: boolean } | null): WebhookDelivery` — `per_target` when the connect part has `registerWebhookTarget` (or the deprecated `registerWebhook`) and the method is a form or acts as a person; `app_level` when the method is an App-style redirect and the webhook part has `deploymentReady`; else `none`. Manifest intake without `'webhook'` → `none`.
  - `connectionWebhookOf(i: { delivery: WebhookDelivery; connectionReason: WebhookReason | null; deploymentReady: boolean }): { delivery; available: boolean; reason: WebhookReason | null }`.
  - `triggerModesOf(i: { intake: readonly TriggerMode[]; delivery: WebhookDelivery; deploymentReady: boolean; connectionReason: WebhookReason | null; target: { status: 'registered' | 'failed' | 'skipped'; reason: WebhookReason | null } | null }): { modes: TriggerMode[]; webhookReason: WebhookReason | null }` — rules exactly as the spec's "Availability rule".
  - `sideRegistrationOf(i: { mode: TriggerMode; delivery: WebhookDelivery; deploymentReady: boolean; connectionReason: WebhookReason | null; target: WebhookTargetRow | null }): RegistrationDto` — `not_applicable` for app-level (reason `deployment_not_ready` when not ready); a Webhook side with no row → `pending`; else the row's status/reason/checkedAt, or `skipped` with the connection reason when set.
  - `sideNeedsWarning(r: RegistrationDto, mode: TriggerMode): boolean` (Webhook and status failed or skipped, or `not_applicable` with `deployment_not_ready`).
- Produces (`webhook-registration.ts`):
  - `registerWebhookPath(d: { db: Db; host: PluginHost; publicOrigin: string; clock: Clock; log: { info(f: object, m: string): void } }, i: { orgId: string; connectionId: string; path: string }): Promise<{ status: 'registered' | 'failed' | 'skipped'; reason: WebhookReason | null; scope: 'target' | 'account' | 'connection'; retryAfterSeconds?: number }>`.
  - One plugin call: `registerWebhookTarget`, or the deprecated `registerWebhook` treated as `{ status: 'registered', scope: 'account' }`. A `PluginError` → `failed` with its code (`retryAfterSeconds` from a rate-limit reset). Writes under `withOrg(orgId)`: account scope → row path `''`; target scope → row at `path`; connection-scope skip → `connections.webhook_reason = reason` and no path row. Upsert on `(connection_id, path)`. Logs the spec log line with codes only. Never throws for provider outcomes; throws `NotFoundException`-free core error `ConnectionUnavailableError` when the connection is not in that org.
  - Calls the plugin through the host (needs a host method that binds the connect part with the credential; see OPEN).
- Produces (`temporal-names.ts`): `WORKFLOW.webhookCheck`, `webhookCheckWorkflowId`, `pollFinalWorkflowId` per Global Constraints.
- Replaces the Task 2 `ProviderDto` placeholder in `to-dto.ts` with `webhookTip: m.webhookTip ?? null, docsUrl: m.docsUrl ?? null` (see OPEN).

- [x] **Step 1: Write failing tests.** `trigger-modes.test.ts` (`it.each`): `intake without webhook → polling only`; `per_target, no reason, no row → both modes, webhookReason null`; `per_target, failed row unavailable → both modes, webhookReason unavailable`; `per_target, connection webhook_reason secret_missing → polling only, reason secret_missing`; `app_level ready → both, registration not_applicable`; `app_level not ready → polling only, deployment_not_ready`; `none → polling only`; `Webhook side with no row → pending`; `sideNeedsWarning true for skipped/failed Webhook sides, false for pending and for Polling`. `webhook-registration.int.test.ts` (Testcontainers, `stubProviderPackage`): `registered/target writes a registered row`; `account scope writes path ''`; `PluginError rate_limited writes failed rate_limited and returns retryAfterSeconds`; `skipped connection scope sets connections.webhook_reason and writes no path row`; `deprecated registerWebhook is called and recorded as account scope`; `a second call upserts the same row`; `a path with quotes is stored and read back verbatim`; `another org's connection id throws and writes nothing`; `log line carries codes only (no secret, no provider text)`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test:unit -- trigger-modes` and `pnpm --filter @agentdesk/core test:integration -- webhook-registration`; expect FAIL.
- [x] **Step 3: Implement** both modules, exports from `providers/index.ts` (`triggerModesOf`, `webhookDeliveryOf`, `connectionWebhookOf`, `sideRegistrationOf`, `sideNeedsWarning`, `registerWebhookPath`) and the temporal names.
- [x] **Step 4: Run** the same commands and `pnpm --filter @agentdesk/core typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(core): add trigger mode availability and on-demand webhook registration`.

### Task 7: Intake gate: webhook deliveries for Polling sides are ignored

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Create: `packages/core/test/intake-side-polling.int.test.ts`
- Test: `apps/api/test/webhooks.int.test.ts`

**Interfaces:**

- Consumes: Task 2 `projects.codeTriggerMode`, `inboundEvents.side`.
- Produces: in `processForProject`, after resolution and before routing, when `channel === 'webhook'` and the event side's mode (`event.side === 'code' ? codeTriggerMode : triggerMode`) is `'polling'`, record the inbound row with outcome `'ignored_side_polling'` and detail `'side uses polling'`, start no run. Every inbound row written by intake sets `side` to the resolved side. Exported constant `IGNORED_SIDE_POLLING = 'ignored_side_polling'`.
- Covers BR-16 (integration layer).

- [x] **Step 1: Write failing tests.** `intake-side-polling.int.test.ts`: `a webhook to a Polling board side is ignored with side board and no run`; `a webhook to a Polling code side of a mixed project is ignored with side code`; `the poll channel for a Polling side still creates a run`; `fan-out: one Polling and one Webhook project on the same board → one ignored row, one run`; `inbound rows record side`. `webhooks.int.test.ts`: `a delivery for a Polling side starts no run and is recorded ignored_side_polling` (spec failing-first test); `a bad signature to a Polling side is 401 and writes no inbound row`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test:integration -- intake-side-polling` and `pnpm --filter @agentdesk/api test:integration -- webhooks`; expect FAIL.
- [x] **Step 3: Implement** the gate and the `side` write. Existing core/api intake seeds that relied on the old `'webhook'` column default get `triggerMode: 'webhook'` (see OPEN for the seed files outside the tree).
- [x] **Step 4: Run** the same commands; expect PASS.
- [x] **Step 5: Commit** `feat(core): ignore webhook deliveries for sides that use polling`.

### Task 8: API connections: no hook at connect, reconnect re-check, availability on DTOs

**Depends on:** Task 3, Task 4, Task 5, Task 6, Task 9

**Files:**

- Modify: `apps/api/src/connections/connections.service.ts`
- Test: `apps/api/test/connections.int.test.ts`
- Test: `apps/api/test/connections-token.int.test.ts`
- Test: `apps/api/test/providers.int.test.ts`

**Interfaces:**

- Consumes: Task 6 `webhookDeliveryOf`, `connectionWebhookOf`, `triggerModesOf`; Task 9 `ProjectSchedules.startWebhookCheck(orgId: string, connectionId: string): Promise<void>` (terminate-if-running id reuse policy).
- Produces: `complete()` no longer registers (the private `registerWebhook` is deleted). Reconnect (an existing `connectionId`): under `withOrg`, delete that connection's `webhook_targets` rows and set `webhook_reason = null`, then `schedules.startWebhookCheck(orgId, row.id)` after the commit (best-effort, logged on failure). `toConnectionDto` fills `webhook` from `connectionWebhookOf`. `repos()`/`boards()` load the connection's `webhook_targets` rows once and fill `triggerModes`/`webhookReason` per path from `triggerModesOf`. `resumeRevokedPolling` selects cursors whose side is Polling (`side = 'board'` → `triggerMode`, `side = 'code'` → `codeTriggerMode`). Replaces the Task 2 connections placeholders.
- Covers BR-4, BR-5, BR-7 (reconnect clears), BR-29 (api half), BR-30, per-provider tips (api).

- [x] **Step 1: Write failing tests.** `connections.int.test.ts`: `connecting registers no hook` (fake hooks list empty after connect and callback; spec failing-first test); `reconnect deletes the connection's webhook_targets rows and webhook_reason, then starts webhook-check-{id} on FakeTemporalClient, terminating a running one`; `reconnect registers nothing inline`; `a reconnect clears the connection-wide skip and Webhook is offered again`; `/repos: a failed row keeps webhook in triggerModes with webhookReason`; `/boards: connection webhook_reason secret_missing → triggerModes ['polling'] and that reason`; `GET /api/connections webhook: app_level available, per_target available, available false with reason`; `resumeRevokedPolling resumes only Polling sides` ; all responses through `expectContract`. `connections-token.int.test.ts`: `token connect registers no hook`. `providers.int.test.ts`: `GET /api/providers returns each installed plugin's webhookTip and docsUrl`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- connections providers`; expect FAIL.
- [x] **Step 3: Implement** the service changes.
- [x] **Step 4: Run** the same command; expect PASS.
- [x] **Step 5: Commit** `feat(api): stop registering hooks at connect and re-check them on reconnect`.

### Task 9: API project save per side: validation, synchronous registration, Polling default, audit, schedules

**Depends on:** Task 5, Task 6

**Files:**

- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/projects/project-schedules.ts`
- Modify: `apps/api/src/audit/audit-changes.ts`
- Test: `apps/api/src/audit/audit-changes.test.ts`
- Test: `apps/api/test/projects.int.test.ts`
- Test: `apps/api/test/audit-changes.int.test.ts`
- Modify: `apps/api/test/helpers/fixtures.ts`

**Interfaces:**

- Consumes: Task 6 `triggerModesOf`, `webhookDeliveryOf`, `registerWebhookPath`, `pollFinalWorkflowId`, `webhookCheckWorkflowId`, `WORKFLOW.webhookCheck`; Task 5 fake outcomes and hooks list.
- Produces (`project-schedules.ts`):
  - `ScheduledProject` gains `codeTriggerMode`, `codePollIntervalSeconds`; `sync()` keeps the schedule only while any side polls, at the smallest interval among the Polling sides; removes it when none polls.
  - `startFinalPoll(orgId: string, projectId: string, side: TicketSide): Promise<void>` → `PollOnceWorkflow` input `{ orgId, projectId, finalSides: [side] }`, id `pollFinalWorkflowId(projectId, side)`.
  - `startWebhookCheck(orgId: string, connectionId: string): Promise<void>` → `WebhookCheckWorkflow` input `{ orgId, connectionId }`, id `webhookCheckWorkflowId(connectionId)`, `workflowIdConflictPolicy: 'TERMINATE_EXISTING'`.
- Produces (`projects.service.ts` `create`/`update`):
  - Resolve each side's effective mode and interval (omitted → current value on update, `'polling'`/600 on create). Same connection id: a code value different from the board value → 400 (pointer `/codeTriggerMode` or `/codePollIntervalSeconds`); the board value sets both.
  - Per side being saved as Webhook: `triggerModesOf` against that side's connection and path (the connection's `webhook_targets` row); webhook not offered → 400 pointer `/triggerMode` (board) or `/codeTriggerMode` (code) with `reason`, before any plugin call. Per-target delivery → `registerWebhookPath` outside any transaction before the write; non-registered → 400 with that pointer and the reason, nothing written. App-level → no call. For one connection, register both paths (account scope registers once); the first failing reason answers.
  - Problem body for these 400s: existing problem shape with `errors: [{ pointer, reason }]` (Agent call below).
  - After commit: a side moved Polling → Webhook → `schedules.startFinalPoll` (failure logged, save still succeeds); a side moved to Polling resets only its own cursor; then `schedules.sync`.
  - Audit: `audit-changes.ts` records `codeTriggerMode` and `codePollIntervalSeconds` with old and new values; a refused save writes no audit row.
- Produces (`helpers/fixtures.ts`): `projectBody(overrides?: Partial<CreateProjectRequest>)` keeps `triggerMode: 'webhook'` (fake default outcome registered) and accepts `codeTriggerMode`/`codePollIntervalSeconds`; `seedFakeHooks(externalId: string, n: number)`.
- Replaces the Task 2 create placeholder.
- Covers BR-6, BR-7, BR-8, BR-12, BR-14, BR-18, BR-21, BR-24, BR-25 (api), BR-26, BR-27, BR-28, BR-31, app-level side states.

- [x] **Step 1: Write failing tests** in `projects.int.test.ts` (fake plugin, FakeTemporalClient):
  - spec failing-first: `saving Webhook on a side registers a hook for that path and stores the result`; `a create without a mode saves Polling and makes no hook call`; `a failed Webhook save answers 400 naming the side and keeps the previous mode`; `creating a mixed project checks the code side against the code connection`.
  - `same connection: different code mode or interval is 400; an equal code value is accepted`.
  - per outcome (`failed:unavailable`, `skipped:no_permission`, `rate_limited:60`, provider timeout scripted as `failed:unavailable`): `400 with pointer and reason, previous mode kept, row recorded`; on create `no project row, cursor or schedule`.
  - `after a connection-scope skip secret_missing, a Webhook save on another path is 400 with no provider call`.
  - `after a failed Webhook save, a retry save calls the plugin again and, once fixed, saves Webhook`.
  - `two projects on one repo, and one project saved twice: one hook; each save calls the plugin`; `two concurrent Webhook saves on one path leave one hook and one row`.
  - `a connection with 20 hooked paths still gets a hook for a 21st on save` (`seedFakeHooks`).
  - `saving Webhook on an app-level side makes no hook call and saves`; with the fake built with `FAKE_WEBHOOK_SECRET` unset in test config `answers 400 deployment_not_ready`.
  - `Polling → Webhook starts poll-final-{projectId}-{side} after commit; a failed start still saves`; `schedule exists while any side polls, at the smallest interval; removed when none polls`.
  - `switching the last Webhook side of a path to Polling removes no hook and another project's hook on that path still delivers`.
  - roles: `member and viewer PATCH 403 with zero hook calls`; `P1-only admin PATCH P2 404 with zero hook calls`; `org B 404`; `a foreign code or board connection on create 404`.
  - `audit-changes.int.test.ts`: `per-side audit shows codePollIntervalSeconds 600 → 1800 and no board entry`; `a refused Webhook save writes no audit row`. `audit-changes.test.ts`: `code-side fields are diffed`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- projects audit-changes` and `pnpm --filter @agentdesk/api test:unit -- audit-changes`; expect FAIL.
- [x] **Step 3: Implement** the schedules methods, the save path and the audit fields.
- [x] **Step 4: Run** the same commands and `pnpm --filter @agentdesk/api typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(api): save trigger mode per side and register webhooks on demand`.

### Task 10: API project connection per side, Check now and upgrade read path

**Depends on:** Task 9

**Files:**

- Modify: `apps/api/src/projects/projects.service.ts`
- Test: `apps/api/test/projects.int.test.ts`
- Test: `apps/api/test/upgrade.int.test.ts`

**Interfaces:**

- Consumes: Task 6 `sideRegistrationOf`, `triggerModesOf`; Task 7 `inbound_events.side`.
- Produces: `connection()` returns the board side at top level with `modes` and `registration`, and `code: TriggerSideDto` for a mixed project (null for one connection). Last webhook event per side from `inbound_events` filtered by `side` (old NULL rows count for the board side); polling block from that side's cursor and interval, only for a Polling side. `pollNow()` triggers only when some side polls and is not paused or backing off, else `ConflictException` (409). Replaces the Task 2 `connection()` placeholder.
- Covers BR-19, BR-20 (api), BR-23 (api half).

- [x] **Step 1: Write failing tests.** `projects.int.test.ts`: `mixed project health reports each side` (spec failing-first: events by side, registration per side incl. pending); `one connection: code is null`; `a Webhook side with no row reads pending`; `a skipped row reads skipped with its reason`; `Check now with no Polling side is 409`; `Check now with one Polling side triggers the schedule`; `connection read for P2 by a P1-only admin is 404`. `upgrade.int.test.ts`: `after 0060 a project shows its old mode and interval on both sides`; `Webhook sides read pending before the check`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- projects upgrade`; expect FAIL.
- [x] **Step 3: Implement** `connection()` and `pollNow()`.
- [x] **Step 4: Run** the same command; expect PASS.
- [x] **Step 5: Commit** `feat(api): report connection health and Check now per side`.

### Task 11: Worker WebhookCheckWorkflow, deploy re-check and reconcile

**Depends on:** Task 5, Task 6

**Files:**

- Create: `apps/worker/src/workflows/webhook-check.workflow.ts`
- Modify: `apps/worker/src/workflows/index.ts`
- Modify: `apps/worker/src/workflows/schedules.workflow.ts`
- Create: `apps/worker/src/activities/webhook-check.activity.ts`
- Modify: `apps/worker/src/activities/types.ts`
- Modify: `apps/worker/src/activities/index.ts`
- Modify: `apps/worker/src/activities/reconcile.activity.ts`
- Create: `apps/worker/src/webhook-check-boot.ts`
- Modify: `apps/worker/src/main.ts`
- Create: `apps/worker/test/webhook-check.workflow.test.ts`
- Create: `apps/worker/test/webhook-check.replay.test.ts`
- Create: `apps/worker/test/webhook-check-boot.test.ts`
- Create: `apps/worker/test/webhook-check.activities.int.test.ts`
- Create: `apps/worker/test/webhook-check-upgrade.int.test.ts`
- Test: `apps/worker/test/reconcile.test.ts`
- Test: `apps/worker/test/reconcile.int.test.ts`
- Test: `apps/worker/test/workflows-in-process.test.ts`

**Interfaces:**

- Consumes: Task 6 `registerWebhookPath`, `WORKFLOW.webhookCheck`, `webhookCheckWorkflowId`.
- Produces:
  - Activities: `listUncheckedWebhookPaths(i: { orgId: string; connectionId: string }): Promise<string[]>` — distinct paths of that connection used by a Webhook side (board side `board_path` where `board_connection_id` matches and `trigger_mode = 'webhook'`; code side `repo_path` likewise) with no `webhook_targets` row (account-scope connections: `''` row counts for every path), sorted; `registerWebhookPathActivity(i: { orgId; connectionId; path }): Promise<{ status; reason; retryAfterSeconds?: number }>` (codes only); `listConnectionsNeedingCheck(i: { orgId: string }): Promise<string[]>`.
  - `WebhookCheckWorkflow(input: { orgId: string; connectionId: string }): Promise<{ checked: number }>`: paths one at a time with `ACTIVITY_RETRY`; a `rate_limited` result with `retryAfterSeconds` → `sleep(retryAfterSeconds s)` then retry that path once more.
  - `ensureWebhookChecks(client: Client, db: Db): Promise<void>` in `webhook-check-boot.ts`: lists orgs (as gate-restore), per org under `withOrg` `listConnectionsNeedingCheck`, starts `WebhookCheckWorkflow` per connection; `WorkflowExecutionAlreadyStartedError` is fine. Called from `main.ts` after `ensureResourceGate`.
  - `ReconcileWorkflow` runs the same start for lost checks via a reconcile activity `startLostWebhookChecks(): Promise<number>`.
- Agent call: the upgrade test asserts the BR-10 warning through core `sideRegistrationOf`/`sideNeedsWarning` on the stored rows, not through the api route (rule 2: no app imports another app).
- Covers BR-23, BR-29 (worker half).

- [x] **Step 1: Write failing tests.** `webhook-check.workflow.test.ts` (time-skipping, mocked activities): `checks paths one at a time`; `a rate_limited result sleeps then retries the path`; `a second run with no unchecked paths makes no register call`; `terminated run leaves rows consistent` (each activity call is idempotent). `webhook-check.replay.test.ts` (resource-gate.replay pattern): `replays a recorded history without nondeterminism`. `webhook-check-boot.test.ts`: `starts a check only for connections with Webhook sides without a row`; `already-started is ignored`. `webhook-check.activities.int.test.ts` (Testcontainers + fake): `lists only Webhook-side paths without a row`; `row is written in its own org`; `connection-scope skip stores webhook_reason`; `activity results carry no secret`. `webhook-check-upgrade.int.test.ts`: db at 0059 with Webhook, Polling and mixed projects in two orgs on fake connections → migrate → `ensureWebhookChecks` with a recording client → run the activities: `hook calls only for Webhook sides' paths`, `rows in each project's own org`, `scripted skipped:no_permission gives sideNeedsWarning true`, `a second run adds no hook`. `reconcile.test.ts`/`reconcile.int.test.ts`: `reconcile starts lost checks`. `workflows-in-process.test.ts`: in-process WebhookCheckWorkflow case.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/worker test:unit -- webhook-check reconcile workflows-in-process` and `pnpm --filter @agentdesk/worker test:integration -- webhook-check reconcile`; expect FAIL.
- [x] **Step 3: Implement** the workflow, activities, wiring, boot step and reconcile.
- [x] **Step 4: Run** the same commands and `pnpm --filter @agentdesk/worker typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(worker): re-check webhook targets on reconnect and at deploy`.

### Task 12: Worker poll per side and the final poll

**Depends on:** Task 2

**Files:**

- Modify: `apps/worker/src/activities/poll.activity.ts`
- Test: `apps/worker/test/poll.int.test.ts`

**Interfaces:**

- Consumes: Task 2 per-side columns.
- Produces: `PollInput = { orgId: string; projectId: string; finalSides?: TicketSide[] }`. Without `finalSides`, `pollOnce` polls a side only when its mode is `'polling'` and it is due (`last_polled_at + interval` with 10% tolerance, injected Clock). With `finalSides`, it polls exactly those sides once whatever their mode and never returns a pause outcome (rate limit or revoke is logged and `'ok'` returned). A code side that is the only polled side may pause the schedule; the board pause stays as today. Old inputs without `finalSides` keep working.
- Covers BR-15, BR-17, BR-20 (worker), BR-25 (worker).

- [x] **Step 1: Write failing tests** in `poll.int.test.ts`: `a mixed project with board Webhook and code Polling polls only the code side` (spec failing-first); `interval per side: code 300 is due, board 1800 is not`; `a Webhook side is never polled by the schedule`; `finalSides ['board'] polls the board once even in Webhook mode and never pauses`; `an input without finalSides behaves as before`; `a revoked code side that is the only polled side pauses the schedule`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/worker test:integration -- poll`; expect FAIL.
- [x] **Step 3: Implement** the per-side due check and `finalSides`.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/worker typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(worker): poll only the sides that use polling`.

### Task 13: Storybook: trigger mode component, desk panel and connection row

**Depends on:** Task 2

Storybook first is a blocker from the spec: Tasks 15, 16 and 17 wait for this task.

**Files:**

- Modify: `apps/web/src/components/TriggerModeSetting.tsx`
- Modify: `apps/web/src/components/TriggerModeSetting.stories.tsx`
- Create: `apps/web/src/components/TriggerModeSetting.test.tsx`
- Modify: `apps/web/src/components/ConnectionRow.tsx`
- Modify: `apps/web/src/components/ConnectionRow.stories.tsx`
- Modify: `apps/web/src/screens/DeskAgentPanels.tsx`
- Modify: `apps/web/src/screens/DeskAgent.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`
- Modify: `apps/web/src/mocks/types.ts`
- Modify: `apps/web/src/mocks/connection.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/src/mocks/msw/shellScenarios.ts`
- Modify: `apps/web/src/mocks/msw/contract.test.ts`
- Create: `design/prototype/project/DeskAgentConnectionSame.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionMixed.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionSettingUp.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionWebhookFailed.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionLastFailure.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionWebhookUnavailable.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionWebhookMissing.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionChecking.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionAppLevel.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionReadOnly.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionSaveError.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionLoading.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionError.dc.html`
- Create: `design/prototype/project/OrgConnectionsWebhook.dc.html`

(The `.dc.html` boards are the approved prototype files already in the worktree; this task commits and registers them unchanged.)

**Interfaces:**

- Consumes: Task 2 contracts.
- Produces (`TriggerModeSetting`): props `{ label: string; mode: TriggerMode; interval: PollInterval; modes: TriggerMode[]; onChange?: (next: { mode: TriggerMode; interval: PollInterval }) => void; readOnly?: boolean; unavailable?: { reason: string; fix?: string; tip?: string; href?: string }; state?: 'idle' | 'setting_up' | 'checking'; setupFailed?: { reason: string; fix: string; tip?: string; href?: string }; lastFailure?: { reason: string; fix: string; tip?: string; href?: string }; appLevelNote?: string; help?: string; error?: string }`. One mode → text, no SegmentedControl; `readOnly` → text such as "Polling · check every 10 min"; `setting_up` disables the controls and shows "Setting up the webhook…"; `setupFailed` renders `role=alert` "Could not set up the webhook: {reason}." plus fix, tip, "Setup guide"; reason/error linked by `aria-describedby`.
- Produces (`DeskAgentPanels.ConnectionPanel`): props gain `sameConnection: boolean`, `repository.trigger?: SideTriggerView`, `board.trigger: SideTriggerView` where `SideTriggerView = { mode; interval; modes; registration: { status: WebhookRegistrationStatus; reason: string | null }; warning?: { title: string; body: string }; lastEvent?: string; lastChecked?: string; tip?: string; docsUrl?: string; readOnly: boolean; saving?: boolean; error?: string }` and callbacks `onSave(side: 'board' | 'code', next)`, `onSwitchToPolling(side)`; one "Check now" with caption "Checks only the sides on Polling." when any side polls.
- Produces (`ConnectionRow`): prop `webhook?: ConnectionDto['webhook']` → "Webhooks sent by the app" / "Webhooks off: {reason}" / nothing.
- Produces (`mocks/connection.ts`): `webhookReasonCopy(reason: WebhookReason, noun: 'repository' | 'board', provider: string): { reason: string; fix: string }` with the spec's reason/fix table verbatim, and the per-side copy constants from the spec (same-connection help, mode help, warning, checking, app-level, last failure). Fixtures and MSW scenarios: side states, failed-save problem (400 with side pointer) then retry success, warning after re-check, two projects on one repo, a read-only reader, a pending side that flips on refetch.
- Stories: Components/TriggerModeSetting `Default, SettingUp, SetupFailed, Unavailable, LastFailure, Checking, AppLevel, ReadOnly, Error`; Screens/desk the 13 `DeskAgentConnection*` boards; Components/ConnectionRow `OrgConnectionsWebhook`. Each new board registered in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs` together.

- [x] **Step 1: Write failing tests.** `TriggerModeSetting.test.tsx`: `one available mode shows text and no mode control`; `readOnly shows "Polling · check every 10 min" and no control`; `setting_up disables the controls and shows "Setting up the webhook…"`; `setupFailed is role=alert with reason, fix and tip`; `Setup guide link has target _blank and rel "noopener noreferrer", hidden without href`; `tip is rendered as text (markup shown literally)`. `contract.test.ts`: new fixtures parse.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- TriggerModeSetting contract`; expect FAIL.
- [x] **Step 3: Implement** the components, fixtures, scenarios, stories and registrations.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/web test -- TriggerModeSetting contract stories`, `pnpm --filter @agentdesk/web parity`, `pnpm --filter @agentdesk/web typecheck`; expect PASS (story smoke + axe green, parity lists each new board).
- [x] **Step 5: Commit** `feat(web): stories for per-side trigger mode on the desk and connection rows`.

### Task 14: Storybook: setup step mode groups, SetupReady and compact status boards

**Depends on:** Task 13

Storybook first is a blocker from the spec: Tasks 16 and 17 wait for this task.

**Files:**

- Modify: `apps/web/src/screens/Setup1.tsx`
- Modify: `apps/web/src/screens/SetupReady.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`
- Modify: `apps/web/src/mocks/connection.ts`
- Modify: `apps/web/src/mocks/msw/shellScenarios.ts`
- Create: `design/prototype/project/Setup1MixedModes.dc.html`
- Create: `design/prototype/project/Setup1SameConnectionModes.dc.html`
- Create: `design/prototype/project/Setup1WebhookUnavailable.dc.html`
- Create: `design/prototype/project/Setup1WebhookLastFailure.dc.html`
- Create: `design/prototype/project/Setup1WebhookFailed.dc.html`
- Create: `design/prototype/project/Setup1WebhookWaiting.dc.html`
- Create: `design/prototype/project/Setup1WebhookChecking.dc.html`
- Create: `design/prototype/project/Setup1WebhookFailedAfterCreate.dc.html`
- Create: `design/prototype/project/Setup1WebhookReceived.dc.html`
- Create: `design/prototype/project/SetupReadyMixed.dc.html`
- Create: `design/prototype/project/ProjectsWebhookMissing.dc.html`
- Create: `design/prototype/project/ProjectsMemberWebhookMissing.dc.html`
- Create: `design/prototype/project/RunsProblemsWebhookSilent.dc.html`

**Interfaces:**

- Consumes: Task 13 `TriggerModeSetting` props, `webhookReasonCopy`, fixtures.
- Produces (`Setup1Connections`): props gain `modeGroups: { side: 'both' | 'code' | 'board'; label: string; modes: TriggerMode[]; value: { mode; interval }; lastFailure?: { reason; fix; tip?; href? }; unavailable?: {...}; error?: { reason; fix; tip?; href? } }[]` (labels "How Agent Desk hears about new comments", "…on the repository", "…on the board"; help "Only the modes this connection can use are listed."), `onModeChange(side, next)`; after-create display: "Waiting for the first comment", "Webhook set up. Waiting for the first comment.", "Checking the webhook…", "First comment received at {at}" / "The run starts now.", failure block; aside banner "Setting up webhooks on {Provider}" with the tip, one per Webhook-side provider, none without a tip; the relay/ping help removed.
- Produces (`SetupReady`): `triggers: { label: 'Trigger' | 'Repository trigger' | 'Board trigger'; value: string }[]` and the per-side listening line.
- Stories: Screens/setup the 10 setup boards (the 9 `Setup1*` plus `SetupReadyMixed`). The three compact boards (`ProjectsWebhookMissing`, `ProjectsMemberWebhookMissing`, `RunsProblemsWebhookSilent`) are registered here; their story files are outside the spec tree (see OPEN).

- [x] **Step 1: Write failing tests:** story smoke + axe for the new setup stories (existing story test runner), and `contract.test.ts` unchanged-green.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- stories`; expect FAIL (missing exports).
- [x] **Step 3: Implement** the screens, copy, scenarios, stories and registrations.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/web test -- stories contract`, `pnpm --filter @agentdesk/web parity`, `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): stories for per-side setup mode groups and SetupReady`.

### Task 15: Web: desk Repository and board tab per side

**Depends on:** Task 13

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.agent.tsx`
- Modify: `apps/web/src/features/desk/mutations.ts`
- Modify: `apps/web/src/features/projects/map.ts`
- Test: `apps/web/src/features/projects/map.test.ts`
- Test: `apps/web/src/features/desk/agent.tabs.route.test.tsx`

**Interfaces:**

- Consumes: Task 13 `ConnectionPanel` props and `SideTriggerView`, `webhookReasonCopy`, MSW scenarios.
- Produces (`features/projects/map.ts`): `connectionPanelOf(...)` builds `sameConnection` (`codeConnectionId === boardConnectionId`) and a `SideTriggerView` per side from `ProjectDto` + `ProjectConnectionDto` (top level = board, `.code` = code) + `ProviderDto[]` (tip, docsUrl, displayName) + `canEdit: boolean`; `toConnectionStatus` gains `side?: 'board' | 'code'` and a new `worseSideStatus(dto: ProjectConnectionDto, project, now): ConnectionStatus & { side: 'board' | 'code' | null }` used by compact surfaces (prefix "Board: " / "Repository: " when not ok in a mixed project).
- Produces (`features/desk/mutations.ts`): `useSaveTrigger(projectId)` mutation input `{ side: 'board' | 'code'; mode: TriggerMode; interval: PollInterval; sameConnection: boolean }` → PATCH body `{ triggerMode, pollIntervalSeconds }` for board or one connection, `{ codeTriggerMode, codePollIntervalSeconds }` for code; same mutation scope per project; a 400 maps the problem pointer to the side's error and reason copy.
- Route: per-side save, "Setting up the webhook…" only for per-target delivery, read-only when the session lacks `project:update`, Switch to polling saves Polling with interval 600 at once and moves focus to that side's mode control, refetch every 5 s only while any side's registration is `pending` (commented override, frontend.md §3), loading/error copy per spec.
- Covers BR-1, BR-2, BR-10, BR-11, BR-13, BR-19 (component layer).

- [x] **Step 1: Write failing tests.** `map.test.ts`: `same connection → one trigger row on the board side`; `mixed → a trigger view on each side`; `Webhook side pending → checking, no warning`; `Webhook side skipped no_permission → warning title "No webhook on {Provider}" with reason copy`; `worseSideStatus prefixes the failing side`; `tip and docsUrl come from the provider fixture`. `agent.tabs.route.test.tsx`: `a mixed project shows a Trigger mode row in Repository and in Board` (spec failing-first); `Switch to polling PATCHes only that side with 600`; `a 400 with /codeTriggerMode shows the error under the Repository row and restores the saved mode`; `read-only reader sees text and no Switch button`; `refetches while pending, stops after`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- projects/map agent.tabs`; expect FAIL.
- [x] **Step 3: Implement** the mapper, mutation and route.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): per-side trigger mode on the desk Repository and board tab`.

### Task 16: Web: setup step 1 per-side modes

**Depends on:** Task 14

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Modify: `apps/web/src/features/setup/map.ts`
- Modify: `apps/web/src/features/setup/mutations.ts`
- Test: `apps/web/src/features/setup/map.test.ts`
- Test: `apps/web/src/features/setup/setup.route.test.tsx`

**Interfaces:**

- Consumes: Task 14 `Setup1Connections` `modeGroups`, after-create display props.
- Produces (`features/setup/map.ts`): `modeGroupsOf(i: { code: ConnectionDto | null; board: ConnectionDto | null; repo: RepoDto | null; boardPick: BoardDto | null; providers: ProviderDto[]; picks: { code?: ModePick; board?: ModePick } }): Setup1ModeGroup[]` — one `'both'` group for the same connection id, else one per side with a working connection; modes from `RepoDto`/`BoardDto.triggerModes`; preselect Polling; `webhookReason` → last-failure line; `afterCreateStateOf(registration: RegistrationDto, mode: TriggerMode, firstCommentAt: string | null)` for the waiting / checking / received / failure display.
- Produces (`features/setup/mutations.ts`): create body with `triggerMode`/`pollIntervalSeconds` (board or both) and `codeTriggerMode`/`codePollIntervalSeconds` (mixed only); a 400 with a side pointer keeps every pick and puts the reason block under that group.
- Covers BR-3, BR-6 (web), BR-27 (setup), setup-after-create display.

- [x] **Step 1: Write failing tests.** `map.test.ts`: `setup preselects Polling even when Webhook is offered` (spec); `same connection → one group; mixed → one per side`; `no board connection → no board group`; `webhookReason shows the last-failure line with Webhook still offered`; `it.each afterCreateStateOf over registered, failed with reason, connection-wide skip, not applicable, polling: label and tip; never the old ping or relay copy`. `setup.route.test.tsx`: `Continue with Webhook answering 400 /triggerMode keeps every pick and shows the reason block`; `after create shows "Waiting for the first comment" and the provider's tip, no "webhook relay" text`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- setup/map setup.route`; expect FAIL.
- [x] **Step 3: Implement** the mappers, mutation and route.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): per-side trigger modes in setup step 1`.

### Task 17: Web: compact status surfaces, runs banner and audit labels

**Depends on:** Task 14, Task 15

**Files:**

- Modify: `apps/web/src/features/chrome/useShellData.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Test: `apps/web/src/features/runs/map.test.ts`
- Modify: `apps/web/src/features/audit/changeRows.ts`
- Test: `apps/web/src/features/audit/changeRows.test.ts`

**Interfaces:**

- Consumes: Task 15 `worseSideStatus`, `providerDisplayName`.
- Produces: `useShellData` feeds `RepoBlock` the worse side. `toConnectionWarning(status, dto, agentHref, now, providers: readonly ProviderDto[])` names the side's provider from the catalog: title "No webhooks from {Provider} since {time}", body "Comments posted since then have not started runs. {webhookTip} Or switch this {repository|board} to polling, which needs no public URL." (tip left out when null); no hardcoded "GitHub"; actions unchanged. `changeRows` labels `codeTriggerMode` "Repository trigger mode" and `codePollIntervalSeconds` "Repository check interval", and the board fields "Board trigger mode" / "Board check interval" when the entry names a code field (Agent call below).
- Covers BR-10 (Projects list status), BR-19 (compact), BR-21 (web labels).

- [x] **Step 1: Write failing tests.** `runs/map.test.ts`: `silent webhook banner names the provider from the catalog and uses its tip`; `no tip → the tip sentence is left out`; `no "GitHub" or "relay" text`; `mixed project: banner is for the failing side`. `changeRows.test.ts`: `code-side fields get repository labels with old and new values`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- runs/map changeRows useShellData`; expect FAIL.
- [x] **Step 3: Implement** the changes.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): per-side status on compact surfaces and provider-named webhook banner`.

### Task 18: E2E local helpers and existing webhook deliveries on explicit Webhook sides

**Depends on:** Task 5, Task 7, Task 9

**Files:**

- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `apps/web/e2e/local/rbac-cast.ts`
- Modify: `apps/web/e2e/local/intake-linked.spec.ts`
- Modify: `apps/web/e2e/local/org-members.spec.ts`
- Modify: `apps/web/e2e/local/pagination.spec.ts`
- Modify: `apps/web/e2e/local/platform-suspend-runs.spec.ts`
- Modify: `apps/web/e2e/local/plugin-removed.spec.ts`
- Modify: `apps/web/e2e/local/rbac-project-admin-members.spec.ts`
- Modify: `apps/web/e2e/local/rbac-triggers.spec.ts`
- Modify: `apps/web/e2e/local/resources-admission.spec.ts`
- Modify: `apps/web/e2e/local/resources-borrowing.spec.ts`
- Modify: `apps/web/e2e/local/resources-compat.spec.ts`
- Modify: `apps/web/e2e/local/resources-lifecycle.spec.ts`
- Modify: `apps/web/e2e/local/resources-over-allocated.spec.ts`
- Modify: `apps/web/e2e/local/resources-platform-unset.spec.ts`
- Modify: `apps/web/e2e/local/resources-runner-size.spec.ts`
- Modify: `apps/web/e2e/local/run-usage.spec.ts`
- Modify: `apps/web/e2e/local/run.spec.ts`
- Modify: `apps/web/e2e/local/ticket-refs.spec.ts`
- Modify: `scripts/e2e-local.ts`

**Interfaces:**

- Consumes: Task 5 dev routes; Task 9 per-side create.
- Produces (`helpers.ts`): `createProjectWith(page, { code; repo; board?; boardPath?; triggerMode?; pollIntervalSeconds?; codeTriggerMode?; codePollIntervalSeconds? })` with no default mode (API default Polling); `scriptWebhookOutcome(page, externalId: string, outcome: string, path?: string): Promise<void>`; `fakeHooks(page, externalId: string): Promise<{ path: string; url: string }[]>`; `waitForSideRegistration(page, projectId: string, side: 'board' | 'code', status: WebhookRegistrationStatus): Promise<void>` (`expect.poll` on `GET /api/projects/:id/connection`).
- Every existing `deliver: 'webhook'` call in the listed specs and `scripts/e2e-local.ts` targets a side saved Webhook explicitly (pass `triggerMode: 'webhook'` / `codeTriggerMode: 'webhook'` at create). `mixed-project.spec.ts` and `connection-health.spec.ts` are changed in Task 20.

- [ ] **Step 1: Update** the helpers and the listed specs and script.
- [ ] **Step 2: Run** with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/run.spec.ts e2e/local/intake-linked.spec.ts e2e/local/ticket-refs.spec.ts e2e/local/rbac-triggers.spec.ts` and `pnpm exec tsx scripts/e2e-local.ts` (webhook scenario); expect PASS. Typecheck the rest: `pnpm --filter @agentdesk/web typecheck`.
- [ ] **Step 3: Commit** `test(web): e2e helpers per side and explicit Webhook sides for webhook deliveries`.

### Task 19: E2E local: trigger-mode spec

**Depends on:** Task 8, Task 10, Task 11, Task 12, Task 15, Task 16, Task 17, Task 18

**Files:**

- Create: `apps/web/e2e/local/trigger-mode.spec.ts`

**Interfaces:**

- Consumes: Task 18 helpers.
- Covers BR-1, BR-3, BR-4, BR-5, BR-6, BR-7, BR-15, BR-16, BR-17, BR-18, BR-20, BR-21, BR-25, BR-26, BR-27, BR-28, BR-30, BR-31: TC-1.1, TC-1.2, TC-3.3, TC-4.1, TC-5.1, TC-5.2, TC-6.2, TC-6.3, TC-7.1, TC-7.2, TC-7.3, TC-7.4, TC-15.1, TC-15.2, TC-16.1, TC-16.2, TC-17.1, TC-18.1, TC-18.2, TC-18.3, TC-18.4, TC-20.2, TC-21.2, TC-21.3, TC-25.1, TC-25.2, TC-26.1, TC-26.2, TC-26.3, TC-26.4, TC-27.1, TC-27.2, TC-27.3, TC-27.4, TC-27.5, TC-27.6, TC-28.1, TC-28.2, TC-30.1, TC-30.2, TC-30.3, TC-31.1, TC-31.2, TC-31.3, TC-31.4.
- Open-question handling follows the spec's E2E Q1–Q6 (assert without fixed text where the spec says so).

- [ ] **Step 1: Write** the spec, one `test()` per TC id in its title, random external ids, hooks counted per connection.
- [ ] **Step 2: Run** with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/trigger-mode.spec.ts`; fix only real bugs (a bug fix starts with a failing unit/int test in the owning package).
- [ ] **Step 3: Run** again; expect PASS.
- [ ] **Step 4: Commit** `test(web): e2e for per-side trigger modes and on-demand webhooks`.

### Task 20: E2E local: mixed project, connection health and lower roles per side

**Depends on:** Task 8, Task 10, Task 11, Task 12, Task 15, Task 17, Task 18

**Files:**

- Modify: `apps/web/e2e/local/mixed-project.spec.ts`
- Modify: `apps/web/e2e/local/connection-health.spec.ts`
- Modify: `apps/web/e2e/local/rbac-project-admin-desk.spec.ts`

**Interfaces:**

- Consumes: Task 18 helpers.
- Covers BR-2, BR-10, BR-11, BR-12, BR-14, BR-17, BR-19, BR-20, BR-21, BR-29: `mixed-project.spec.ts` TC-2.1, TC-2.2, TC-10.3, TC-17.2, TC-19.1, TC-19.2, TC-19.3, TC-20.1, TC-21.1; `connection-health.spec.ts` TC-10.1, TC-10.2, TC-11.1, TC-11.2, TC-29.1, TC-29.2, TC-29.3; `rbac-project-admin-desk.spec.ts` (the lower-role e2e) TC-12.1, TC-12.2, TC-12.3, TC-12.4, TC-14.1, TC-14.2, TC-14.3. Existing `deliver: 'webhook'` calls in these files target a side saved Webhook explicitly.

- [ ] **Step 1: Write** the cases, one `test()` per TC id; role cases use `freshUser` + `grant`.
- [ ] **Step 2: Run** with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/mixed-project.spec.ts e2e/local/connection-health.spec.ts e2e/local/rbac-project-admin-desk.spec.ts`; fix only real bugs.
- [ ] **Step 3: Run** again; expect PASS.
- [ ] **Step 4: Commit** `test(web): e2e for per-side health, Switch to polling and lower roles`.

### Task 21: E2E mock: desk, setup and access states

**Depends on:** Task 15, Task 16, Task 17

**Files:**

- Modify: `apps/web/e2e/mock/trigger.spec.ts`
- Modify: `apps/web/e2e/mock/setup-repo-board.spec.ts`
- Modify: `apps/web/e2e/mock/agent-tabs.spec.ts`
- Modify: `apps/web/e2e/mock/desk-access.spec.ts`
- Modify: `apps/web/e2e/mock/setup.spec.ts`

**Interfaces:**

- Consumes: Task 13 and Task 14 MSW scenarios.
- Covers BR-3, BR-4, BR-5, BR-6, BR-9, BR-13, BR-27 and the setup-after-create display: `setup-repo-board.spec.ts` TC-3.1, TC-3.2, TC-3.4, TC-6.1, TC-9.2, TC-27.7 plus the waiting line and tip for a registered side and the failure reason for a failed side; `agent-tabs.spec.ts` TC-4.2, TC-4.3, TC-4.4, TC-9.1, TC-9.3 plus loading and error copy; `trigger.spec.ts` TC-5.3, TC-5.4, TC-27.8 (app-level wording, no warning); `desk-access.spec.ts` TC-13.1, TC-13.2, TC-13.3; `setup.spec.ts` SetupReady mixed rows and listening line.

- [ ] **Step 1: Write** the cases, one `test()` per TC id.
- [ ] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/mock/trigger.spec.ts e2e/mock/setup-repo-board.spec.ts e2e/mock/agent-tabs.spec.ts e2e/mock/desk-access.spec.ts e2e/mock/setup.spec.ts` (after `vite build --mode mock` per tests-and-e2e.md §3a); expect PASS.
- [ ] **Step 3: Commit** `test(web): mock e2e for per-side trigger states, tips and read-only`.

### Task 22: ADR 0050 and runbook fixes

**Depends on:** none

**Files:**

- Create: `docs/adr/0050-trigger-mode-per-side-and-on-demand-webhooks.md`
- Modify: `docs/adr/0013-webhook-and-polling-intake.md`
- Modify: `docs/adr/0045-provider-plugin-sdk-and-independent-plugin-packages.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/runbooks/connect-trello.md`
- Modify: `docs/runbooks/connect-gitlab.md`
- Modify: `docs/runbooks/connect-github-app-local.md`
- Modify: `docs/runbooks/connect-jira.md`

**Interfaces:**

- Produces: ADR-0050 "Trigger mode per side, exclusive, Polling by default; webhooks registered on demand per target" (context, decision, consequences, the behaviour changes listed in the spec's Lifecycle section, supersedes ADR-0013's Webhook default and the multi-provider spec's BR-10); "Amended by ADR-0050" lines in 0013 and 0045 (SDK 1.1); index row. Runbooks: `connect-trello.md` line 118 and `connect-gitlab.md` line 229 drop "Use Polling"/"first 20" and the 20-cap row; GitHub and Jira runbooks say hooks are added per repository/board when a project side saves Webhook, with no cap.

- [x] **Step 1: Write** the ADR and the doc edits.
- [x] **Step 2: Run** `pnpm exec prettier --check docs/adr docs/runbooks` on the changed files; expect PASS.
- [x] **Step 3: Commit** `docs(adr): trigger mode per side and on-demand webhooks (ADR-0050)`.

---

## Agent calls

- Agent call: contracts and migration 0060 are one foundation task (Task 2) because the non-null `code_poll_interval_seconds` without a default forces the api insert to change in the same commit as the contract fields (reason: avoids two foundation tasks sharing `projects.service.ts`).
- Agent call: `project-schedules.ts` (sync per side, `startFinalPoll`, `startWebhookCheck`) is owned by Task 9 and Task 8 depends on it (reason: one owner for the file; Task 8 and Task 10 then run in parallel).
- Agent call: the SDK skip reasons are `no_permission | key_not_deployment | secret_missing`; failures stay `PluginError` codes, and core maps both onto `WebhookReason` (reason: `deployment_not_ready` is decided by the host, never by a plugin).
- Agent call: the save-time 400 carries `errors: [{ pointer, reason }]` in the existing problem body (reason: the web maps the pointer to the side and the reason to the copy table; no provider text).
- Agent call: GitHub and GitLab drop the deprecated `registerWebhook`; Trello and Jira too (reason: on-demand only; connect no longer calls it, and the host fallback stays for third-party plugins).
- Agent call: Switch to polling saves interval 600 ("default interval") (reason: 600 is the existing default `poll_interval_seconds`).
- Agent call: audit row labels for the per-side fields are "Repository trigger mode", "Repository check interval", "Board trigger mode", "Board check interval" (reason: the spec leaves them open, E2E Q1; TC-21.1 asserts side, old and new values without fixed text).
- Agent call: the upgrade test asserts the BR-10 warning via core `sideNeedsWarning` on stored rows, not via the api route (reason: rule 2, the worker cannot import the api).
- Agent call: the two Storybook tasks are chained because they share `canvas.json`, `screens/storyIds.ts`, `scripts/parity.mjs`, `mocks/connection.ts` and `mocks/msw/shellScenarios.ts`.
- Agent call: e2e cases are split across `trigger-mode.spec.ts` (Task 19) and the three existing per-side specs (Task 20) by flow, so the two run in parallel (reason: one 60-case file would be over the task size).

## Needs approval

- none

## OPEN

- `packages/core/src/providers/host.ts` is missing from the spec tree: `registerWebhookPath` needs the connect part bound with the (refreshed) credential, which only the host has (`readCredential` is private). Proposed: `BoundConnection.registerWebhookTarget(i: { url; secret; path })` plus the deprecated fallback, in Task 6.
- `packages/core/src/providers/to-dto.ts` is missing: `ProviderDto.webhookTip`/`docsUrl` are built there (placeholder in Task 2, real in Task 6).
- Web DTO fixtures outside the tree: `apps/web/src/mocks/dto/providers.ts`, `apps/web/src/mocks/dto/connections.ts`, `apps/web/src/mocks/dto/boards.ts` (and possibly `apps/web/src/mocks/msw/db.ts`) must gain the new required fields for `mocks/msw/contract.test.ts` (Task 2 placeholders, Task 13 fixtures).
- Compact-status stories `ProjectsWebhookMissing`, `ProjectsMemberWebhookMissing` and `RunsProblemsWebhookSilent` live in `apps/web/src/screens/entry.stories.tsx` and `apps/web/src/screens/runs.stories.tsx`, which are not in the tree (Task 14).
- `toConnectionWarning` gains a `providers` argument, so its caller `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx` must change; not in the tree (Task 17). `apps/web/src/components/ProjectRow.tsx` shows the Switch link only for `mode === 'webhook'` and may need the side-prefixed status (Task 17).
- Core and api integration tests outside the tree that seed projects relying on the old `'webhook'` column default and deliver on the webhook channel (`packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts`, possibly others) may need `triggerMode: 'webhook'` on their seeds once the 0060 default and the Task 7 gate land.
