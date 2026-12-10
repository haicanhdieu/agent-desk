<!-- dev-plan: kind=plan id=project-scoped-github-app rev=1 hash=5232a0c77269 spec=docs/superpowers/specs/2026-12-09-project-scoped-github-app-design.md spec-hash=03d37bdb00c6 -->
# Project-Scoped GitHub App and Project-Owned Connections Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each project owns its connections: a project admin connects plugins (GitHub through the project's own GitHub App) on a new project Connections page, then picks a repository and a board, independently, on the Repository and board page; every GitHub call of that project uses that project's App, with no platform App and no fallback.

**Architecture:** Plugin SDK 2.1.0 adds generic seams only (redirect-method `setup` fields, `secret-file` field kind, `setup?` on `startConnect`/`completeConnect`, `CompletedConnection.webhookSecret?` and `.displayValues?`). Migrations 0065/0066 add `connections.owner_project_id`, make both project sides nullable with per-side checks and make `resolve_project` strict on the owner (0067 tightens later). An api bootstrap copy step, under `pg_advisory_lock`, gives every project its own copy of a shared connection with its Secrets and mappings. Connection and mapping routes move under `/api/projects/:projectId/…` at project-level permissions; the GitHub plugin signs with the App key and id from the connection's credential and config. The web moves the org Connections page into the project and splits Repository and board into two sections built from a shared `SidePicker`.

**Tech Stack:** NestJS/Fastify, Temporal (TypeScript SDK), Drizzle/Postgres (RLS, `withOrg`), Zod, Vite/TanStack Router/Query, Storybook, MSW, Playwright (mock), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-09-project-scoped-github-app-design.md`

## Global Constraints

- Every permission below is project level after Task 2: `connection:create`, `connection:read`, `connection-user-mapping:read|create|delete` leave `ORG_LEVEL` in `packages/contracts/src/access.ts`. No role or `role_permissions` row changes; no migration for roles. Member and viewer hold none of them and keep `project:read` (ProjectDto, health document) and `run:create` (Check now).
- Guard order on every project route: org membership, permission (403, before any id lookup), project scope (404), connection owned by the project (404). Tenant from the session only; `withOrg` plus a `project_id`/`owner_project_id` filter on every query.
- Routes (exact): `GET|POST /api/projects/:projectId/connections`, `POST /api/projects/:projectId/connection-requests`, `PUT /api/projects/:projectId/connections/:connectionId/credential`, `DELETE /api/projects/:projectId/connections/:connectionId`, `GET …/connections/:connectionId/repos`, `GET …/connections/:connectionId/boards`, `GET …/connections/:connectionId/provider-users`, `GET|POST …/connections/:connectionId/user-mappings`, `DELETE …/connections/:connectionId/user-mappings/:mappingId`, `PATCH /api/projects/:projectId`, `POST /api/projects`, `GET /api/connections/:provider/callback` (path kept). Retired (404): `connections.list|install|connectForm|reconnect|sync|boards|repos|userMappingsList|userMappingsCreate|userMappingsRemove|providerUsers`.
- Request bodies: form connect `{ provider, method, fields: Record<string, string ≤ 16384> }`; connection request `{ provider, method?, setup?: Record<string, string ≤ 16384>, connectionId? }`; credential `{ method?, fields }`; PATCH project adds `repository?: { connectionId: uuid, path: string } | null` and `board?: { connectionId: uuid, path: string } | null` (omitted = unchanged, `null` = clear, `null` on an empty side = 200 no change). `CreateProjectRequest` keeps only `name`, `triggerMode`, `pollIntervalSeconds`, `codeTriggerMode`, `codePollIntervalSeconds`.
- 409 problem+json `{ type, title, status: 409, detail?, requestId, runsInProgress: int ≥ 1 }` on PATCH of `repository`/`board` over an existing side and on DELETE while the project has a run in exactly `queued`, `starting`, `running`, `idle`, `paused`. Setting an empty side is never refused. Run create and the tickets and skills reads without a repository: 409 "no repository connected".
- Secrets never in Postgres, logs, events, errors, audit or responses. Secret names: `org-<org>-connection-<id>`, `org-<org>-connection-<id>-webhook` (unchanged), pending setup `org-<org>-connect-setup-<project>-<provider>` (one slot, overwritten per start, deleted on completion). GitHub: `appId`, `slug` in `connections.config`; `privateKey`, `clientId`, `clientSecret` in the credential Secret; `webhookSecret` in the webhook Secret.
- `ConnectionDto.displayValues: { label: string; value: string }[]` (empty when the plugin gives none), stored in `connections.config` under a generic key; GitHub fills `App ID`, `App slug`, `Private key` = `set`. Display only; the reconnect form never prefills from them.
- Deployment keys `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` are removed; `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` stay for sign-in only (ADR-0047); `BOT_NAME` default no longer uses a slug.
- Migrations: `0065_connection_owner_project.sql`, `0066_resolve_project_owner_guard.sql`, `0067_connection_owner_not_null.sql`; never edit an applied migration. Copy ids are uuid-v5(C, P) via `node:crypto`. No new dependency.
- Provider-agnostic names (rule 3): no `github` in contracts, core, db or web code; GitHub specifics live in `plugins/github` only.
- UI copy is verbatim from the spec's "UI and Storybook › Copy" (the BR-20, BR-42, BR-43 and BR-48 strings are the single wording); UI words are "plugin" and "connection", never "tool"; tokens only.
- Storybook first is a blocker from the spec, not an ordering preference: Tasks 16, 17, 18 and 19 depend on Tasks 14 and 15.
- Sensitive paths (`review:sensitive`, high-effort security review): run token mint, webhooks, secrets/tokens, auth and the install callback, RLS/`withOrg`, migrations 0065–0067 and the bootstrap copy step.
- E2E: mock Playwright specs only (no new local cases); local specs are updated mechanically to the new URLs. No real sleeps; inject the Clock; generate test PEM keys at test time, never commit a real key.

## Review Focus

- A PEM file in PKCS#1 (`-----BEGIN RSA PRIVATE KEY-----`) or PKCS#8 (`-----BEGIN PRIVATE KEY-----`), with CRLF line endings or a trailing newline: both are accepted in the browser and sign a valid App JWT. Pinned in Task 6 (`client.test.ts` "signs with a PKCS#1 key and a PKCS#8 key, CRLF and trailing newline") and Task 14 (`ConnectDialog.test.tsx` "accepts both PEM armors with CRLF").
- Two admins start the GitHub connect for the same project and provider at once: the single pending slot holds the second setup, and the first callback must not save a connection under the wrong App. Expected: the callback completes only when the installation belongs to the App in the stored setup; otherwise it redirects with the connect error and saves nothing. Pinned in Task 10 (`connections.int` "a callback after another start overwrote the pending setup saves nothing for a foreign installation").
- The install callback arrives twice (browser back, double return) or after the pending setup was already consumed: no second row, no 500; the second return shows the ProviderReturn error or lands on the page with the existing connection. Pinned in Task 10 (`connections.int` "a replayed callback after completion is harmless").
- PATCH re-selecting the same connection and path a side already has, while runs are in progress: a no-op 200, never a 409 (it is not a switch, BR-10's "same repository re-selected is not different"). Pinned in Task 8 (`projects.int` "re-saving the same repository while a run is running answers 200 and changes nothing").
- A project deleted while the copy step is running for its org: the copy skips it and finishes; no orphan copy and no stuck bootstrap. Pinned in Task 12 (`connection-ownership-migration.int` "a project deleted between listing and copy is skipped").

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Plugin SDK 2.1.0: setup fields, secret-file, setup inputs, webhook secret and display values | none |
| 1 | Task 2: Contracts: project connection routes, project-level permissions, problem and connection schemas | none |
| 1 | Task 24: ADR 0052 and docs | none |
| 2 | Task 3: Migrations 0065–0067, nullable project sides and backend null guards | Task 2 |
| 2 | Task 5: Core: pending setup Secret, connection Secret removal, display values, App keys removed | Task 1, Task 2 |
| 2 | Task 6: GitHub plugin: the project's own App | Task 1 |
| 2 | Task 7: Fake plugin: setup fields and observable App identity | Task 1 |
| 3 | Task 4: Contracts: nullable project sides, create without connections, PATCH repository and board | Task 3 |
| 3 | Task 11: API provider-user mappings under the project | Task 2, Task 3 |
| 3 | Task 12: Bootstrap copy step: one connection per project | Task 3 |
| 3 | Task 13: Worker: mint per project connection, refresh failures and re-register at boot | Task 3, Task 7 |
| 4 | Task 8: API projects: set, switch and clear sides, create, delete cleanup, schedules per set side | Task 4 |
| 4 | Task 14: Storybook: connection components and fixtures | Task 2, Task 4 |
| 5 | Task 9: API runs, tickets and skills without a repository; resume after a repository change | Task 8 |
| 5 | Task 10: API project connections: list, connect, connection requests, credential, disconnect and the install callback | Task 3, Task 5, Task 6, Task 7, Task 8 |
| 5 | Task 15: Storybook: project Connections and Repository and board screens, boards and MSW scenarios | Task 14 |
| 6 | Task 16: Web: project Connections page, provider users and provider return | Task 15 |
| 6 | Task 19: Web: wizard without a repository step, runs notices, project list and onboarding | Task 15 |
| 7 | Task 17: Web: menus, page gates and chrome | Task 16 |
| 7 | Task 18: Web: Repository and board sections wired to data | Task 16 |
| 8 | Task 20: E2E mock: project Connections page, connect, disconnect and provider users | Task 16, Task 18 |
| 8 | Task 21: E2E mock: Repository and board sections and the wizard | Task 16, Task 18, Task 19 |
| 8 | Task 22: E2E mock: roles, menus, notices and the retired org page | Task 17, Task 18, Task 19 |
| 8 | Task 23: Retire the org connection routes; local specs to the new URLs | Task 10, Task 11, Task 17, Task 18, Task 19 |

```mermaid
graph LR
  T1["1: Plugin SDK 2.1.0: setup fields, secret-file, setup inputs, webhook secret and display values"]
  T2["2: Contracts: project connection routes, project-level permissions, problem and connection schemas"]
  T3["3: Migrations 0065–0067, nullable project sides and backend null guards"]
  T4["4: Contracts: nullable project sides, create without connections, PATCH repository and board"]
  T5["5: Core: pending setup Secret, connection Secret removal, display values, App keys removed"]
  T6["6: GitHub plugin: the project's own App"]
  T7["7: Fake plugin: setup fields and observable App identity"]
  T8["8: API projects: set, switch and clear sides, create, delete cleanup, schedules per set side"]
  T9["9: API runs, tickets and skills without a repository; resume after a repository change"]
  T10["10: API project connections: list, connect, connection requests, credential, disconnect and the install callback"]
  T11["11: API provider-user mappings under the project"]
  T12["12: Bootstrap copy step: one connection per project"]
  T13["13: Worker: mint per project connection, refresh failures and re-register at boot"]
  T14["14: Storybook: connection components and fixtures"]
  T15["15: Storybook: project Connections and Repository and board screens, boards and MSW scenarios"]
  T16["16: Web: project Connections page, provider users and provider return"]
  T17["17: Web: menus, page gates and chrome"]
  T18["18: Web: Repository and board sections wired to data"]
  T19["19: Web: wizard without a repository step, runs notices, project list and onboarding"]
  T20["20: E2E mock: project Connections page, connect, disconnect and provider users"]
  T21["21: E2E mock: Repository and board sections and the wizard"]
  T22["22: E2E mock: roles, menus, notices and the retired org page"]
  T23["23: Retire the org connection routes; local specs to the new URLs"]
  T24["24: ADR 0052 and docs"]
  T2 --> T3
  T3 --> T4
  T1 --> T5
  T2 --> T5
  T1 --> T6
  T1 --> T7
  T4 --> T8
  T8 --> T9
  T3 --> T10
  T5 --> T10
  T6 --> T10
  T7 --> T10
  T8 --> T10
  T2 --> T11
  T3 --> T11
  T3 --> T12
  T3 --> T13
  T7 --> T13
  T2 --> T14
  T4 --> T14
  T14 --> T15
  T15 --> T16
  T16 --> T17
  T16 --> T18
  T15 --> T19
  T16 --> T20
  T18 --> T20
  T16 --> T21
  T18 --> T21
  T19 --> T21
  T17 --> T22
  T18 --> T22
  T19 --> T22
  T10 --> T23
  T11 --> T23
  T17 --> T23
  T18 --> T23
  T19 --> T23
```
<!-- dev-plan:graph:end -->

### Task 1: Plugin SDK 2.1.0: setup fields, secret-file, setup inputs, webhook secret and display values

**Depends on:** none

**Files:**

- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/src/values.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/src/errors.ts`
- Test: `packages/plugin-sdk/test/errors.test.ts`
- Test: `packages/plugin-sdk/test/schemas.test.ts`
- Test: `packages/plugin-sdk/test/testkit.test.ts`

**Interfaces:**

- Produces (`manifest.ts`):
  - `ConnectFieldSchema = z.object({ key, label, type: z.enum(['text','url','secret','secret-file']), example?: string, accept?: z.string().min(1), maxBytes?: z.number().int().positive(), optional?: z.boolean(), pattern?: z.string().refine(isRegExpSource), messages?: z.object({ required: z.string().min(1).optional(), invalid: z.string().min(1).optional(), mismatch: z.string().min(1).optional() }) })` with a refine: `accept` and `maxBytes` only on `secret-file`.
  - Redirect method gains `setup: z.array(ConnectFieldSchema).min(1).optional()`.
- Produces (`plugins.ts`): `startConnect(i: { methodId; state; redirectUri; setup?: Record<string, string> })`; `completeConnect(i: { methodId; params?; fields?; redirectUri; setup?: Record<string, string> })`.
- Produces (`values.ts`): `CompletedConnectionSchema` gains `webhookSecret: z.string().min(16).optional()` and `displayValues: z.array(z.object({ label: z.string().min(1).max(40), value: z.string().max(200) })).optional()`.
- Produces (`errors.ts`): a setup-field failure is `new PluginError('conflict', { reason: 'setup_field_invalid' })` plus a `field` detail; add `'setup_field_invalid'` to `PluginErrorReason` and `field?: string` to `PluginErrorDetails`/`PluginError` (Agent call, see OPEN: `errors.ts` is outside the spec tree).
- Produces (`version.ts`): `CONTRACT_VERSION = '2.1.0'`.

- [x] **Step 1: Write failing tests.** `schemas.test.ts`: `a redirect method with setup fields parses`; `secret-file with accept ".pem" and maxBytes 16384 parses`; `accept on a text field is refused`; `pattern "[" is refused`; `CompletedConnection with webhookSecret and displayValues parses`; `displayValues label over 40 chars is refused`; `CONTRACT_VERSION is 2.1.0`; `a 2.0.0 manifest still parses` (additive). `testkit.test.ts`: `a plugin without setup still passes the contract checks`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-sdk test`; expect FAIL.
- [x] **Step 3: Implement** the schemas, interface members, error detail and version.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/plugin-sdk test` and `pnpm --filter @agentdesk/plugin-sdk typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-sdk): add connect setup fields, secret-file and display values (2.1.0)`.

### Task 2: Contracts: project connection routes, project-level permissions, problem and connection schemas

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/access.ts`
- Test: `packages/contracts/src/access.test.ts`
- Test: `packages/contracts/src/role-matrix.test.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Test: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/contracts/src/routes.ts`
- Test: `packages/contracts/src/routes.test.ts`
- Modify: `packages/contracts/src/problem.ts`
- Test: `packages/contracts/src/problem.test.ts`
- Modify: `packages/contracts/src/schemas/connections.ts`
- Test: `packages/contracts/src/schemas/connections.test.ts`
- Modify: `packages/contracts/src/schemas/providers.ts`
- Test: `packages/contracts/src/schemas/providers.test.ts`
- Modify: `apps/api/src/access/authorize.test.ts`
- Modify: `apps/api/src/connections/connections.controller.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/user-mappings/user-mappings.controller.ts`
- Modify: `apps/web/src/mocks/dto/connections.ts`
- Modify: `apps/web/src/mocks/msw/connections.ts`

**Interfaces:**

- Produces (`schemas/providers.ts`): `ConnectFieldDto` mirrors Task 1's `ConnectFieldSchema` (`type` adds `'secret-file'`; `accept?`, `maxBytes?`, `optional?`, `pattern?`, `messages?`); redirect `ConnectMethodDto` gains `setup?: ConnectFieldDto[]`; `SECRET_FILE_MAX_BYTES = 16384`.
- Produces (`schemas/connections.ts`):
  - `DisplayValueDto = z.object({ label: z.string(), value: z.string() })`; `ConnectionDto` gains `displayValues: z.array(DisplayValueDto)`.
  - `ProjectConnectionItemDto = ConnectionDto.extend({ usedBy: z.object({ code: z.boolean(), board: z.boolean() }) })` (name chosen because `ProjectConnectionDto` is the health document).
  - `ProjectConnectFormRequest = z.object({ provider: Provider, method: z.string().min(1), fields: z.record(z.string(), z.string().max(16384)) })`.
  - `ConnectionRequestBody = z.object({ provider: Provider, method: z.string().min(1).optional(), setup: z.record(z.string(), z.string().max(16384)).optional(), connectionId: Id.optional() })`; response `ConnectStartResponse` (`{ url }`).
  - `CredentialUpdateRequest = z.object({ method: z.string().min(1).optional(), fields: z.record(z.string(), z.string().max(16384)) })`.
- Produces (`problem.ts`): `ProblemSchema.runsInProgress: z.number().int().min(1).optional()`; `RUNS_IN_PROGRESS_PROBLEM_TYPE = 'runs-in-progress'`; `NO_REPOSITORY_PROBLEM_TYPE = 'no-repository'`.
- Produces (`routes.ts`), new group `projectConnections` (all `params` carry `projectId`, plus `connectionId`/`mappingId` where the path has them):
  - `list` GET `/api/projects/:projectId/connections` → `ProjectConnectionItemDto[]`
  - `connect` POST `/api/projects/:projectId/connections` body `ProjectConnectFormRequest` → `ConnectionDto`
  - `requestsCreate` POST `/api/projects/:projectId/connection-requests` body `ConnectionRequestBody` → `ConnectStartResponse`
  - `credentialUpdate` PUT `/api/projects/:projectId/connections/:connectionId/credential` body `CredentialUpdateRequest` → `ConnectionDto`
  - `remove` DELETE `/api/projects/:projectId/connections/:connectionId` → `empty`
  - `repos` GET `…/connections/:connectionId/repos` → `RepoDto[]`; `boards` GET `…/connections/:connectionId/boards` → `BoardDto[]`
  - `providerUsers` GET `…/connections/:connectionId/provider-users` (query `ProviderUsersQuery`); `userMappingsList` GET, `userMappingsCreate` POST, `userMappingsRemove` DELETE `…/user-mappings/:mappingId` (bodies, queries and responses as the org routes today).
  - The org `connections.*` group stays until Task 23 removes it.
- Produces (`route-access.ts`): `projectConnections.list|repos|boards` → `project('connection:read')`; `connect|requestsCreate|credentialUpdate|remove` → `project('connection:create')`; `providerUsers` → `project('connection-user-mapping:create')`; `userMappingsList` → `project('connection-user-mapping:read')`; `userMappingsCreate` → `project('connection-user-mapping:create')`; `userMappingsRemove` → `project('connection-user-mapping:delete')`. Key count 131 → 142.
- Placeholders (named, replaced later): `ConnectionsController` mounts the seven `projectConnections` connection routes as handlers that throw `NotImplementedException('replaced by Task 10')`; `UserMappingsController` mounts the four mapping routes throwing `NotImplementedException('replaced by Task 11')`; `toConnectionDto` returns `displayValues: []` (replaced by Task 10). Web fixtures and the MSW connect handler add `displayValues: []`.

- [x] **Step 1: Write failing tests.** `access.test.ts`/`role-matrix.test.ts`: `connection:read, connection:create and connection-user-mapping:* are project level`; `owner and admin rows unchanged; member and viewer hold no connection:read and no connection-user-mapping:read` (flip the two `toBe('org')` rows at lines ~226/247, same strength). `route-access.test.ts`: approved map with the 11 new keys (142); `names a project param that the path carries` covers them. `problem.test.ts`: `runsInProgress 0 is refused, 2 parses`. `connections.test.ts`: `ConnectionDto requires displayValues`; `ConnectionRequestBody refuses a setup value over 16384 chars`; `ProjectConnectionItemDto requires usedBy`. `providers.test.ts`: `a redirect method with a secret-file setup field parses`. `authorize.test.ts`: a project-scope admin grant now allows `connection:read` on its project and not on another.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts test` and `pnpm --filter @agentdesk/api exec vitest run src/access`; expect FAIL.
- [x] **Step 3: Implement** the schemas, routes, route-access entries, level move and the named placeholders.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/contracts test`, `pnpm --filter @agentdesk/api exec vitest run src/access`, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/web typecheck`, `pnpm --filter @agentdesk/web test -- contract`; expect PASS.
- [x] **Step 5: Commit** `feat(contracts): project connection routes and project-level connection permissions`.

### Task 3: Migrations 0065–0067, nullable project sides and backend null guards

**Depends on:** Task 2

**Files:**

- Create: `packages/db/migrations/0065_connection_owner_project.sql`
- Create: `packages/db/migrations/0066_resolve_project_owner_guard.sql`
- Create: `packages/db/migrations/0067_connection_owner_not_null.sql`
- Create: `packages/db/migrations/meta/0065_snapshot.json`
- Create: `packages/db/migrations/meta/0066_snapshot.json`
- Create: `packages/db/migrations/meta/0067_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Create: `packages/db/test/connection-owner.migration.int.test.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Modify: `packages/db/test/rls.int.test.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/src/access/provider-user-mapping.ts`
- Modify: `packages/core/src/router/prompt.ts`
- Test: `packages/core/test/intake.int.test.ts`
- Modify: `apps/worker/src/activities/poll.activity.ts`
- Modify: `apps/worker/src/activities/webhook-check.activity.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Modify: `apps/worker/src/webhook-check-boot.ts`
- Test: `apps/worker/test/poll.int.test.ts`
- Test: `apps/worker/test/webhook-check-boot.int.test.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/tickets/tickets.service.ts`
- Modify: `apps/api/src/skills/skills.service.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/src/rules/rules.service.ts`
- Modify: `apps/api/src/dev/fake.controller.ts`
- Modify: `apps/api/test/helpers/fixtures.ts`

**Interfaces:**

- Produces (db `app.ts`): `connections.ownerProjectId` (`owner_project_id uuid null`, FK `projects(id) on delete cascade`, index `connections_owner_project_idx`), unique `(org_id, owner_project_id, provider, external_id)` replacing `connections_org_provider_external_id_key`, trigger `connections_require_owner_trigger` (BEFORE INSERT); `projects.codeConnectionId: string | null`, `projects.boardConnectionId: string | null`, checks `projects_code_side_check`, `projects_board_side_check`.
- Migration 0065 (spec "Data model"): add the column, index, unique key, BEFORE INSERT owner trigger, drop NOT NULL on both project columns, add both side checks, `CREATE OR REPLACE FUNCTION projects_default_board_path()` copying only when `NEW.board_connection_id IS NOT NULL`, then the per-org backfill (`set_config('app.org_id', org, true)` loop like 0063): a connection referenced by exactly one project gets that owner. 0066: strict `resolve_project(text,text,text,text)` with `AND c.owner_project_id = p.id`, owner `agentdesk_owner`, grant to `agentdesk_app`. 0067: `SET NOT NULL`, drop the trigger (journal entry kept for the later release; see Agent calls).
- Null guards (real, per spec "Worker, runner, schedules"): `poll.activity.ts` skips a null side (inner join); `webhook-check.activity.ts` and `webhook-check-boot.ts` skip a null side; `run.activities.impl.ts` refuses to start or resume with `ApplicationFailure.nonRetryable('no repository connected')` when `codeConnectionId` is null; `setup-test.activities.impl.ts` the same; `process-ticket-event.ts` drops an event whose side is null and records nothing; `provider-user-mapping.ts` accepts a null code connection (unchanged behaviour, typed); `prompt.ts` renders no repository line when null.
- Placeholders (named, replaced later): api reads of a null side throw `ConflictException('no repository connected')` in `tickets.service`, `skills.service`, `runs.service`, `rules.service` (replaced by Task 9); `projects.service` `toDto` maps a null side to the current non-null contract with `''` (replaced by Task 4); `connections.service` org connect inserts fail on the owner check (the org routes are replaced by Task 10 and removed by Task 23; see Agent calls); `fake.controller` dev connect sets `ownerProjectId` from its project (real).
- Produces (`apps/api/test/helpers/fixtures.ts`): `seedProjectWithConnections(db, { orgId, code?: { provider, path } | null, board?: { provider, path } | null, sameConnection?: boolean }): Promise<{ projectId; codeConnectionId: string | null; boardConnectionId: string | null }>`, every seeded connection owned by its project.

- [x] **Step 1: Write failing db tests.** `connection-owner.migration.int.test.ts` from `startPgAt('0064_drop_linked_accounts')`: `0065 assigns the owner of a connection used by exactly one project (code or board)`; `leaves shared and unused connections owner-null`; `refuses a new owner-null connection`; `allows a repo-only and a board-only project`; `refuses repo_path '' with a code connection set`; `the board-path trigger leaves board_path '' when the board side is null`; `0066 resolve_project ignores a connection the project does not own`; `0067 succeeds with no null owners and fails loudly with one`. `migrate.int.test.ts`: journal applies 0065 and 0066 on old-schema data. `rls.int.test.ts`: `org A cannot read org B connections by owner_project_id`; per-side checks hold as `agentdesk_app`.
- [x] **Step 2: Write failing guard tests.** `poll.int.test.ts`: `a board-only project has no code poll and records nothing`; `a repo-only project polls pull requests and no board`. `webhook-check-boot.int.test.ts`: `a null side is skipped`. `intake.int.test.ts`: `a delivery for a project with no repository starts no run, replies nothing and records nothing`.
- [x] **Step 3: Run** `pnpm --filter @agentdesk/db test:integration -- migrate rls connection-owner`, `pnpm --filter @agentdesk/core test:integration -- intake`, `pnpm --filter @agentdesk/worker test -- poll webhook-check-boot`; expect FAIL.
- [x] **Step 4: Implement** the migrations (hand SQL, then `pnpm --filter @agentdesk/db db:generate` for snapshots and journal), the schema, the guards, the fixtures helper and the named placeholders.
- [x] **Step 5: Run** the Step 3 commands plus `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/worker typecheck`, `pnpm --filter @agentdesk/core typecheck`, `pnpm --filter @agentdesk/api test:integration -- projects runs`; expect PASS.
- [x] **Step 6: Commit** `feat(db): connection owner project and nullable project sides (0065, 0066, 0067)`.

### Task 4: Contracts: nullable project sides, create without connections, PATCH repository and board

**Depends on:** Task 3

**Files:**

- Modify: `packages/contracts/src/schemas/projects.ts`
- Test: `packages/contracts/src/schemas/projects.test.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`
- Modify: `apps/web/src/app/routes/o.$org.projects.index.tsx`
- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.agent.tsx`
- Modify: `apps/web/src/features/desk/frame.ts`
- Modify: `apps/web/src/features/projects/map.ts`
- Modify: `apps/web/src/features/setup/map.ts`
- Modify: `apps/web/src/features/setup/WorkspaceStep.tsx`
- Modify: `apps/web/src/features/chrome/useShellData.ts`
- Modify: `apps/web/src/screens/Setup1.tsx`

**Interfaces:**

- Produces (`schemas/projects.ts`): `ProjectDto.codeConnectionId: Id.nullable()`, `.repoPath: z.string().nullable()`, `.boardConnectionId: Id.nullable()`, `.boardPath: z.string().nullable()` (`null` = none; the api maps db `''` to `null`). `SideTarget = z.object({ connectionId: Id, path: z.string().min(1) })`; `UpdateProjectRequest` gains `repository: SideTarget.nullable().optional()`, `board: SideTarget.nullable().optional()`. `CreateProjectRequest = z.object({ name?, triggerMode?, pollIntervalSeconds?, codeTriggerMode?, codePollIntervalSeconds? })` (unknown keys stripped, both refines removed).
- Placeholders (named, replaced later): api `create()` inserts both sides null (real for Task 8 to extend); `update()` answers 400 "not implemented" when `repository` or `board` is present (replaced by Task 8). Web: every reader of the four fields uses `?? ''`/`null` checks with no new UI; the wizard sends only `name` and trigger fields and keeps its repo step visible but unused (replaced by Task 19); `desk.agent.tsx` keeps today's panel with null-safe props (replaced by Task 18).

- [x] **Step 1: Write failing tests.** `projects.test.ts`: `ProjectDto parses with all four side fields null`; `CreateProjectRequest strips codeConnectionId, connectionId, repoPath, boardConnectionId, boardPath`; `UpdateProjectRequest accepts repository null, refuses repository with path ""`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts test -- projects`; expect FAIL.
- [x] **Step 3: Implement** the schema, `toDto` null mapping, the create insert with null sides and the named placeholders.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/contracts test`, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/api test:integration -- projects`, `pnpm --filter @agentdesk/web typecheck`, `pnpm --filter @agentdesk/web test -- contract`; expect PASS.
- [x] **Step 5: Commit** `feat(contracts): nullable project sides and project create without connections`.

### Task 5: Core: pending setup Secret, connection Secret removal, display values, App keys removed

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `packages/core/src/providers/credential.ts`
- Modify: `packages/core/src/providers/host.ts`
- Modify: `packages/core/src/providers/to-dto.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/src/redact.ts`
- Test: `packages/core/test/config.test.ts`
- Test: `packages/core/test/credential-secret.test.ts`
- Test: `packages/core/test/redact.test.ts`
- Test: `packages/core/test/providers/host.test.ts`
- Modify: `.env.example`
- Modify: `apps/api/test/auth.int.test.ts`
- Modify: `apps/api/test/skeleton.int.test.ts`
- Modify: `apps/api/test/connections-token.int.test.ts`

**Interfaces:**

- Produces (`credential.ts`): `connectSetupSecretName(orgId: string, projectId: string, provider: string): string` → `org-${orgId}-connect-setup-${projectId}-${provider}`.
- Produces (`host.ts`):
  - `DISPLAY_VALUES_CONFIG_KEY = 'displayValues'`; `displayValuesOf(config: Record<string, unknown>): { label: string; value: string }[]` (parses, `[]` on anything else).
  - `PluginHost.putConnectSetup(orgId, projectId, provider, setup: Record<string, string>): Promise<void>`; `PluginHost.readConnectSetup(orgId, projectId, provider): Promise<Record<string, string> | null>`; `PluginHost.deleteConnectSetup(orgId, projectId, provider): Promise<void>`.
  - `PluginHost.deleteConnectionSecrets(orgId: string, connectionId: string): Promise<void>` (credential and webhook Secret).
  - `HostConnectionRow` gains `ownerProjectId: string | null`; `load()` maps it.
- Produces (`to-dto.ts`): `ProviderDto.connect[]` redirect methods carry `setup` from the manifest.
- Produces (`config.ts`): no `GITHUB_APP_ID|SLUG|PRIVATE_KEY|WEBHOOK_SECRET`, no all-or-none refine; `BOT_NAME` default `'agentdesk[bot]'`.
- Produces (`redact.ts`): PEM armor blocks (`-----BEGIN [A-Z ]*PRIVATE KEY-----…-----END [A-Z ]*PRIVATE KEY-----`) and install-state values are redacted.

- [x] **Step 1: Write failing tests.** `config.test.ts`: `GITHUB_APP_* keys are not read and a partial set no longer fails`; `BOT_NAME defaults to agentdesk[bot]`. `credential-secret.test.ts`: `connectSetupSecretName carries orgId, projectId and provider`. `redact.test.ts`: `a PKCS#1 and a PKCS#8 PEM block are redacted`; `an install state value is redacted`. `host.test.ts`: `displayValuesOf returns [] for a missing or malformed key`; `putConnectSetup then readConnectSetup returns the values; deleteConnectSetup removes them`; `deleteConnectionSecrets removes both Secrets`. `auth.int`, `skeleton.int`, `connections-token.int`: drop the App keys from their config fixtures, assertions unchanged.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test -- config credential-secret redact host`; expect FAIL.
- [x] **Step 3: Implement** the helpers, host methods, config removal, redaction and `.env.example` (four keys removed, sign-in keys kept with their ADR-0047 comment).
- [x] **Step 4: Run** the Step 2 command, `pnpm --filter @agentdesk/core typecheck`, `pnpm --filter @agentdesk/api test:integration -- auth skeleton connections-token`; expect PASS.
- [x] **Step 5: Commit** `feat(core): pending connect setup, display values and no deployment GitHub App`.

### Task 6: GitHub plugin: the project's own App

**Depends on:** Task 1

**Files:**

- Modify: `plugins/github/src/config.ts`
- Modify: `plugins/github/src/client.ts`
- Modify: `plugins/github/src/connect.ts`
- Modify: `plugins/github/src/code.ts`
- Modify: `plugins/github/src/board.ts`
- Modify: `plugins/github/src/directory.ts`
- Modify: `plugins/github/src/webhook.ts`
- Modify: `plugins/github/src/manifest.ts`
- Modify: `plugins/github/src/index.ts`
- Test: `plugins/github/test/connect.test.ts`
- Test: `plugins/github/test/client.test.ts`
- Test: `plugins/github/test/code.test.ts`
- Test: `plugins/github/test/board.test.ts`
- Test: `plugins/github/test/directory.test.ts`
- Test: `plugins/github/test/webhook.test.ts`
- Test: `plugins/github/test/contract.test.ts`
- Test: `plugins/github/test/skills.test.ts`
- Test: `plugins/github/test/skill-links.test.ts`

**Interfaces:**

- Consumes: Task 1 `setup?`, `webhookSecret?`, `displayValues?`, `PluginError` `field`.
- Produces (`manifest.ts`): `contractVersion: '2.1.0'`; method `app` label `GitHub App`, description "This project uses its own GitHub App. You enter its App ID, slug and private key, then install it."; method `token` label `Personal access token`, description "Agent Desk acts as you. Comments and pull requests show your login."; `setup`: `appId` (text, label `App ID`, `pattern '^[0-9]+$'`, messages required/invalid "Enter the numeric App ID."), `slug` (text, label `App slug`, messages required "Enter the App slug.", mismatch "This slug does not match the App ID."), `privateKey` (secret-file, label `Private key`, `accept '.pem'`, `maxBytes 16384`, `pattern` PEM armor, messages required "Choose the private key file (.pem) for this App.", invalid "This file is not a PEM private key. Choose the .pem file GitHub gave you."), `clientId` (text, optional), `clientSecret` (secret, optional), `webhookSecret` (secret, optional). `webhookTip` no longer names `GITHUB_WEBHOOK_SECRET`.
- Produces (`client.ts`): `Auth = { kind: 'bearer'; token } | { kind: 'app'; appId: string; privateKey: string } | { kind: 'installation'; id: string; appId: string; privateKey: string }`; `GithubClient.authOf(ctx: ConnectionContext): Auth` (token connections bearer; App connections from `ctx.config.appId` and `ctx.credential.privateKey`); installation token cache keyed `${appId}:${installationId}`; JWT `iat`/`exp` from the injected `deps.now`.
- Produces (`connect.ts`): `startConnect` for `app` with `setup`: checks required, `appId` digits, PEM parse, signs a JWT, `GET /app` and compares `slug` (mismatch → `PluginError('conflict', { reason: 'setup_field_invalid', field: 'slug' })`; bad key → field `privateKey`); returns `https://github.com/apps/<slug>/installations/new?state=…`. `completeConnect` for `app` with `setup` and `params.installation_id`: `GET /app/installations/:id` with the setup's App JWT (not of that App → `PluginError('reauth')`); returns `externalId` = installation id, `config { appId, slug }`, `credential { privateKey, clientId?, clientSecret? }`, `webhookSecret` (the admin's, when given), `displayValues [{App ID, <id>}, {App slug, <slug>}, {Private key, set}]`. `checkConnection` reports `reauth` when the key does not sign for the App or the installation is not of it. No OAuth exchange when `clientId` is absent.
- Produces (`config.ts`): `GithubConfigSchema = z.object({})`; `privateKeyPem` removed. (`webhook.ts`): `createWebhookPart()` has no global secret; the deployment route rejects GitHub deliveries (`bad_signature` when `secret` is null).

- [x] **Step 1: Write failing tests.** Generate RSA keys at test time (`generateKeyPairSync('rsa', { modulusLength: 2048 })`). `client.test.ts`: `signs with a PKCS#1 key and a PKCS#8 key, CRLF and trailing newline`; `two connections with different Apps get tokens from their own App` (BR-5; mocked fetch records the JWT `iss`); `the token cache does not cross Apps for one installation id`. `connect.test.ts`: `startConnect builds the install URL from the project's slug` (BR-1); `non-numeric appId fails on field appId`; `a slug different from GET /app fails on field slug and the error text holds no key`; `a non-PEM key fails on field privateKey`; `completeConnect returns display values and never the key in config or displayValues` (BR-3, BR-11); `an installation of another App is refused` (BR-9). `code.test.ts`: `mintWorkspaceToken uses ctx's App` (BR-4, BR-7: a new key in ctx is used at the next mint). `webhook.test.ts`: `with no connection secret a delivery is bad_signature`. `contract.test.ts`: the testkit passes with a setup-declaring manifest.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-github test`; expect FAIL.
- [x] **Step 3: Implement** the client, connect, manifest and the `ctx`-based auth in code, board and directory; drop every `GITHUB_*` read.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/plugin-github test` and `pnpm --filter @agentdesk/plugin-github typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-github): sign with the project's own GitHub App`.

### Task 7: Fake plugin: setup fields and observable App identity

**Depends on:** Task 1

**Files:**

- Modify: `plugins/fake/src/connect.ts`
- Modify: `plugins/fake/src/manifest.ts`
- Modify: `plugins/fake/src/dev.ts`
- Test: `plugins/fake/test/connect.test.ts`
- Test: `plugins/fake/test/code.test.ts`

**Interfaces:**

- Produces: the fake redirect method declares `setup` `[appId (text, pattern digits), privateKey (secret-file, accept .pem)]`; `completeConnect` with setup returns `config { appId }`, `credential { identity: 'app-<appId>' }`, `displayValues [{ label: 'App ID', value: appId }]`, `webhookSecret` when given; `mintWorkspaceToken` records `{ connectionId, identity }` in the fake store call log (`store.mints()`), so api and worker tests can assert which identity minted (BR-4, BR-5, BR-7, BR-28). `dev.ts` dev connect takes `projectId`.

- [x] **Step 1: Write failing tests.** `connect.test.ts`: `setup values come back as config, credential identity and display values`; `startConnect with a non-digit appId fails on field appId`. `code.test.ts`: `mintWorkspaceToken records the connection's identity`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-fake test`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** `pnpm --filter @agentdesk/plugin-fake test` and typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-fake): connect setup fields and observable app identity`.

### Task 8: API projects: set, switch and clear sides, create, delete cleanup, schedules per set side

**Depends on:** Task 4

**Files:**

- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/projects/project-schedules.ts`
- Test: `apps/api/test/projects.int.test.ts`
- Test: `apps/api/test/audit-changes.int.test.ts`

**Interfaces:**

- Consumes: Task 2 `RUNS_IN_PROGRESS_PROBLEM_TYPE`; Task 4 `SideTarget`; Task 3 fixtures helper.
- Produces (`projects.service.ts`):
  - `IN_PROGRESS_STATUSES = ['queued','starting','running','idle','paused'] as const satisfies readonly RunStatus[]`.
  - `countRunsInProgress(tx: Tx, projectId: string): Promise<number>`.
  - `class RunsInProgressException extends ConflictException` with `runsInProgress: number`; problem `{ type: RUNS_IN_PROGRESS_PROBLEM_TYPE, title: 'Runs in progress', detail: '<n> runs are still in progress. Wait for them to finish or stop them, then try again.', runsInProgress }`.
  - `ProjectsService.clearSides(tx: Tx, orgId: string, projectId: string, sides: TicketSide[]): Promise<void>` (connection id null, path `''`, that side's trigger columns back to defaults, its `poll_cursors` and `webhook_targets` rows removed) and `ProjectsService.afterSidesChanged(orgId: string, projectId: string): Promise<void>` (schedule sync after commit).
  - `update()`: with `repository`/`board` locks the project row (`load(tx, id, true)`), checks the connection is owned by the project (404) and has the capability (`code`/`board`, else 400 problem pointer `/repository` or `/board`), needs `connection:read` on the project when it names a connection, refuses with `RunsInProgressException` when the side was set (switch or clear) and runs are in progress, treats the same connection and path as a no-op, audits `project.update` with `repository`/`board` before and after (ids and paths only).
  - `remove()` deletes each owned connection's Secrets via `host.deleteConnectionSecrets` before the row delete.
- Produces (`project-schedules.ts`): `sync()` counts only sides that are set and on polling; removes the schedule when none remain.

- [x] **Step 1: Write failing tests** (`projects.int.test.ts`, real guard, fresh org per test): BR-19/BR-51 `PATCH repository sets the side`; BR-18/BR-52 `PATCH board switches and resets the board cursor`; BR-48 `PATCH board null clears only the board (cursor, schedule, webhook target gone), the connection and its Secrets stay, usedBy false on both`; `null on an empty side answers 200 and changes nothing`; BR-20 `it.each(queued, starting, running, idle, paused)` 409 with `runsInProgress` for switch repo, switch board and clear, DB unchanged, no secret in body; `it.each(stopped, done, failed, cancelled)` succeed; `the blocking set equals exactly the five statuses` (from contracts `RunStatus`); BR-47 `setting an empty side with a running run succeeds and the run is unchanged`; Review Focus `re-saving the same repository while a run is running answers 200 and changes nothing`; `a connection lacking the capability answers 400`; `another project's connection answers 404`; `member 403 before lookup (random uuid)`; `project admin of P1 404 on P2`; `cross-org 404`; BR-22 `POST /api/projects gives both sides null`; BR-43 `a board-only project has no poll schedule`; `a path with quotes is stored and read back verbatim`; `delete removes the project's connections and their Secrets`. `audit-changes.int.test.ts`: BR-37 `a repository switch is in the project audit with ids and paths, no secret`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- projects audit-changes`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command and `pnpm --filter @agentdesk/api typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(api): set, switch and clear project repository and board`.

### Task 9: API runs, tickets and skills without a repository; resume after a repository change

**Depends on:** Task 8

**Files:**

- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/src/tickets/tickets.service.ts`
- Modify: `apps/api/src/skills/skills.service.ts`
- Modify: `apps/api/src/rules/rules.service.ts`
- Test: `apps/api/test/runs.int.test.ts`
- Test: `apps/api/test/tickets.int.test.ts`
- Test: `apps/api/test/skills.int.test.ts`
- Test: `apps/api/test/projects.int.test.ts`

**Interfaces:**

- Consumes: Task 2 `NO_REPOSITORY_PROBLEM_TYPE`; Task 8 row lock in `update()`.
- Produces: run create, tickets reads and skills reads on a project with no repository answer 409 problem `{ type: NO_REPOSITORY_PROBLEM_TYPE, title: 'no repository connected' }`; run list and run detail use a left join on the connection; run create locks the project row (`SELECT … FOR UPDATE`) before reading the sides; resume refuses with 409 `this run's repository is no longer the project's` when the run's `(connection, repoPath)` differs from the project's current code side or the side is null. Replaces Task 3's placeholders.

- [x] **Step 1: Write failing tests.** `runs.int`: BR-43 `run create without a repository answers 409 "no repository connected"` (explicit request only); BR-10 `resume after the repository switched is refused with "this run's repository is no longer the project's", no token minted, run stays stopped`; `resume after the same repository re-selected works`; BR-38 `finished runs keep their ticket and repo links after a switch`. `tickets.int`/`skills.int`: `409 without a repository`. `projects.int`: BR-39 `a switch and a run create in parallel: either 409 on the switch with the run on the old target, or the run on the new target; never a mix`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- runs tickets skills projects`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command; expect PASS.
- [x] **Step 5: Commit** `feat(api): refuse runs, tickets and skills without a repository`.

### Task 10: API project connections: list, connect, connection requests, credential, disconnect and the install callback

**Depends on:** Task 3, Task 5, Task 6, Task 7, Task 8

**Files:**

- Modify: `apps/api/src/connections/connections.controller.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/connections/install-state.ts`
- Modify: `apps/api/src/access/route-entry.ts`
- Modify: `apps/api/src/access/route-entry.test.ts`
- Modify: `apps/api/src/audit/redact-body.ts`
- Modify: `apps/api/src/app.module.ts`
- Test: `apps/api/test/connections.int.test.ts`
- Test: `apps/api/test/authz.int.test.ts`
- Test: `apps/api/test/scope.int.test.ts`
- Test: `apps/api/test/webhooks.int.test.ts`
- Test: `apps/api/test/connections-token.int.test.ts`
- Test: `apps/api/test/audit.int.test.ts`

**Interfaces:**

- Consumes: Task 2 routes; Task 5 host methods; Task 6/Task 7 setup; Task 8 `countRunsInProgress`, `RunsInProgressException`, `clearSides`, `afterSidesChanged`.
- Produces (`install-state.ts`): `InstallState.projectId: string` (required on new states); `Payload.projectId: z.uuid()`.
- Produces (`connections.service.ts`), all `orgId` from the session, `projectId` from the path:
  - `listForProject(orgId, projectId): Promise<ProjectConnectionItemDto[]>` (owned rows only, `usedBy` from the project's two sides, `displayValues` via `displayValuesOf`; replaces Task 2's `[]`).
  - `connectForm(orgId, userId, projectId, body: ProjectConnectFormRequest): Promise<ConnectionDto>`.
  - `startRequest(orgId, userId, projectId, body: ConnectionRequestBody): Promise<ConnectStartResponse>`: checks the setup fields' `required` and `pattern` (400 pointer `/setup/<key>` with the field's declared message), stores them with `host.putConnectSetup`, signs `{ orgId, userId, provider, methodId, projectId, connectionId? }`, calls `startConnect({ …, setup })`; a `PluginError` with `reason 'setup_field_invalid'` becomes 400 pointer `/setup/<field>` with the field's `mismatch`/`invalid` message, never echoing values.
  - `updateCredential(orgId, userId, projectId, connectionId, body: CredentialUpdateRequest): Promise<ConnectionDto>`.
  - `remove(orgId, userId, projectId, connectionId): Promise<void>`: 409 `RunsInProgressException` when runs are in progress; else in one transaction `clearSides` for every side using it, delete the row; then `host.deleteConnectionSecrets`, `afterSidesChanged`; audit `connection.delete`.
  - `complete(provider, params, sessionUserId)`: re-checks membership and project-level `connection:create` on `state.projectId` (403/redirect with error, nothing saved), reads the pending setup, `completeConnect({ params, setup })`, saves with `ownerProjectId = projectId` (same project, provider and account updates the row, BR-56), stores `webhookSecret` from the plugin when given, stores `displayValues` under `DISPLAY_VALUES_CONFIG_KEY`, deletes the pending setup, redirects to `${PUBLIC_ORIGIN}/o/<slug>/p/<projectId>/desk/connections?connected=…&connection=…` or `?connectError=…`.
  - `repos(orgId, projectId, connectionId)`, `boards(orgId, projectId, connectionId)`: 404 unless owned by the project.
- Produces (`route-entry.ts`): the callback maps to a `{ scope: 'user' }` entry (the project is only in the signed state; the service makes every org and project check). Produces (`redact-body.ts`): `DROPPED_FIELD_BY_ACTION` re-keyed to `projectConnections.connect` (`fields`), `projectConnections.credentialUpdate` (`fields`), `projectConnections.requestsCreate` (`setup`).

- [x] **Step 1: Write failing tests.** `connections.int.test.ts` (move the org cases to project routes at the same strength): BR-16 `list returns only owned rows with capabilities, usedBy and displayValues`; BR-3 `callback lands on /o/<org>/p/<project>/desk/connections with the new row`; kept state tests `tampered, expired, wrong provider, other user, foreign org`; BR-13 `project admin of P1 redeeming a P2 state is refused, nothing saved`; `member and viewer callbacks are refused`; Review Focus `a callback after another start overwrote the pending setup saves nothing for a foreign installation` and `a replayed callback after completion is harmless`; BR-2 `a missing setup field answers 400 /setup/<key> and stores nothing`; `a slug mismatch answers 400 /setup/slug, no secret in the body`; BR-56 `the same account again refreshes the row and keeps its sides; another account makes a second row`; BR-7 `after reconnect the list shows the new display values`; BR-8/BR-21/BR-45 disconnect matrix (repo only, board only, both, different providers) clears exactly the sides it served, removes cursors and Secrets, keeps run history; BR-20 `it.each(five statuses)` 409 on DELETE, `a Not used connection deletes with no 409`; BR-36 `a new connection has no mappings`; BR-15 `a project connect over all five plugins` (provider-agnostic, no setup step for the four others); BR-12 `an old platform-App connection reads needs_reconnect`. `authz.int.test.ts`/`scope.int.test.ts`: it.each route x role over the seven connection routes: member and viewer 403 before lookup (random uuid), project admin allowed on P1 and 404 on P2, cross-org 404, org admin allowed everywhere (BR-24, BR-54). `webhooks.int.test.ts`: BR-14 `per-connection secret verified before any DB read, bad signature does nothing`; BR-33 `a delivery for a removed connection answers 401 or 404 and starts nothing`; `the deployment GitHub route rejects deliveries`. `connections-token.int.test.ts`: token connect through the project route. `audit.int.test.ts`: BR-37 `connect, reconnect and disconnect are in the project audit without values, not in the org audit`; BR-11 no secret in any response body.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- connections authz scope webhooks connections-token audit` and `pnpm --filter @agentdesk/api exec vitest run src/access`; expect FAIL.
- [x] **Step 3: Implement** and replace Task 2's connection placeholders.
- [x] **Step 4: Run** the Step 2 commands and `pnpm --filter @agentdesk/api typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(api): project connections, connection requests and the project install callback`.

### Task 11: API provider-user mappings under the project

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `apps/api/src/user-mappings/user-mappings.controller.ts`
- Modify: `apps/api/src/user-mappings/user-mappings.service.ts`
- Modify: `apps/api/src/user-mappings/user-mappings.service.test.ts`
- Test: `apps/api/test/user-mappings.int.test.ts`
- Test: `packages/db/test/provider-user-mappings.int.test.ts`

**Interfaces:**

- Produces (`user-mappings.service.ts`): `list(orgId, projectId, connectionId, q)`, `create(orgId, actorUserId, projectId, connectionId, body)`, `remove(orgId, actorUserId, projectId, connectionId, mappingId)`, `providerUsers(orgId, projectId, connectionId, search)`; `requireConnection(orgId, projectId, connectionId)` 404 unless `owner_project_id = projectId`; mapping changes audited on the project. Replaces Task 2's mapping placeholders; the org handlers stay until Task 23.

- [x] **Step 1: Write failing tests.** `user-mappings.int.test.ts`: BR-26 `a mapping applies to its connection only`; it.each route x role over the four routes (member and viewer 403 before lookup, P1 admin 404 on P2, cross-org 404, org admin allowed); BR-37 `a mapping change is in the project audit`. `provider-user-mappings.int.test.ts`: `mappings of another project's connection are not visible under withOrg plus the project filter`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- user-mappings` and `pnpm --filter @agentdesk/db test:integration -- provider-user-mappings`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 commands and `pnpm --filter @agentdesk/api exec vitest run src/user-mappings`; expect PASS.
- [x] **Step 5: Commit** `feat(api): provider-user mappings under the project`.

### Task 12: Bootstrap copy step: one connection per project

**Depends on:** Task 3

**Files:**

- Create: `apps/api/src/connections/connection-ownership-migration.ts`
- Modify: `apps/api/src/bootstrap.ts`
- Create: `apps/api/test/connection-ownership-migration.int.test.ts`

**Interfaces:**

- Produces: `runConnectionOwnershipMigration(d: { db: Db; secrets: SecretStore; log: Logger }): Promise<{ copied: number; assigned: number; deleted: number }>`: under `pg_advisory_lock(<fixed key>)`, per org under `withOrg`, per owner-null connection C, the spec's copy rules (no refs → delete Secrets then row; one ref → set owner; several → per project in `created_at` order, `C' = uuidV5(C, P)` via `node:crypto`, Secrets written first, then one transaction inserting C', copying `provider_user_mappings` and repointing P's sides; source Secret missing → copy without Secrets, log, row reads reauth; SecretStore error → throw). `createApp()` starts it after `listen`: /healthz serves at once and every other route returns 503 until it ends (D1); a failure stops the process with a non-zero exit.
- Test fake: `ThrowingSecretStore` (wraps `MemorySecretStore`, throws on the Nth `put`), local to the test file.

- [x] **Step 1: Write failing tests** (real Postgres as `agentdesk_app`, `MemorySecretStore`): M1 `a connection used as code by P1, board by P2 and both by P3, plus repo-only and board-only projects: each repointed on its own side only`; `one owned row for a project using one connection on both sides`; M2 `Secrets copied and independent`; M3 `mappings copied per project`; M4 `a single project is assigned in place`; M5 `an unlinked connection is deleted with its Secrets`; M6 `idempotent on a second run`; M7 `a Secret write failure leaves the old row and links intact; a re-run reuses the deterministic id`; M8 `other orgs untouched (RLS)`; M10 `run history unchanged`; M11 `two replicas run the step once`; M12 `runBootSteps resolves only when the step ends and rejects when it throws` (the 503 gate and the exit on failure are in `boot-steps.test.ts`); Review Focus `a project deleted between listing and copy is skipped`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- connection-ownership-migration`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command and typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(api): copy shared connections to their projects at boot`.

### Task 13: Worker: mint per project connection, refresh failures and re-register at boot

**Depends on:** Task 3, Task 7

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/poll.activity.ts`
- Modify: `apps/worker/src/webhook-check-boot.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`
- Test: `apps/worker/test/poll.int.test.ts`
- Test: `apps/worker/test/webhook-check-boot.int.test.ts`

**Interfaces:**

- Consumes: Task 7 `store.mints()`.
- Produces: start and resume mint from the project's current code connection; resume refuses with `ApplicationFailure.nonRetryable("this run's repository is no longer the project's")` when the run's repository differs from the project's; a token-refresh failure with `reauth` keeps the run and records the connection `revoked` (health `needs_reconnect`) without restarting; `webhook-check-boot` registers each Webhook side of a copied connection once under the per-connection URL with the copied webhook Secret, leaves registered targets untouched and keeps a failed side in Webhook with its reason.

- [x] **Step 1: Write failing tests.** `run.activities.int.test.ts`: BR-4 `the token is minted from the repo side's connection identity`; BR-5 `two projects mint from their own identities`; BR-7/BR-28 `after a key replacement the next refresh mints from the new App, the pod is not restarted`; BR-9/BR-12 `an old platform-App connection fails start with a non-secret reason`; BR-10 `resume after a repo change is refused, nothing minted`; BR-27 `a refresh failure keeps the run running; after reconnect the next refresh restores git` (injected Clock, no sleeps); BR-34 `the result comment goes to the run's ticket as that side's identity`. `poll.int.test.ts`: BR-30 `a needs-reconnect side pauses with the reason, Check now refused, the other side unaffected, resumes after reconnect`; BR-31 `a new board is polled from its current state, old tickets start no runs`; BR-42/BR-46 shape matrix rows. `webhook-check-boot.int.test.ts`: BR-40 `copied webhook sides registered once per project, already registered untouched, idempotent`; BR-41 `a failed registration keeps Webhook with the reason and retries next boot`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/worker test -- run.activities poll webhook-check-boot`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command plus `webhook-check-upgrade` and `webhook-check.replay`; expect PASS.
- [x] **Step 5: Commit** `feat(worker): mint per project connection and re-register copied hooks`.

### Task 14: Storybook: connection components and fixtures

**Depends on:** Task 2, Task 4

Storybook first is a blocker from the spec: Tasks 16, 17, 18 and 19 wait for this task.

**Files:**

- Modify: `apps/web/src/components/ConnectDialog.tsx`
- Modify: `apps/web/src/components/ConnectDialog.module.css`
- Modify: `apps/web/src/components/ConnectDialog.stories.tsx`
- Modify: `apps/web/src/components/ConnectDialog.test.tsx`
- Create: `apps/web/src/components/DisconnectDialog.tsx`
- Create: `apps/web/src/components/DisconnectDialog.stories.tsx`
- Create: `apps/web/src/components/DisconnectDialog.test.tsx`
- Create: `apps/web/src/components/SidePicker.tsx`
- Create: `apps/web/src/components/SidePicker.stories.tsx`
- Create: `apps/web/src/components/SidePicker.test.tsx`
- Modify: `apps/web/src/components/ConnectionRow.tsx`
- Modify: `apps/web/src/components/ConnectionRow.stories.tsx`
- Modify: `apps/web/src/components/ConnectionRow.test.tsx`
- Modify: `apps/web/src/components/CapabilityChips.tsx`
- Modify: `apps/web/src/components/CapabilityChips.stories.tsx`
- Modify: `apps/web/src/components/ProjectNotices.tsx`
- Modify: `apps/web/src/components/ProjectNotices.stories.tsx`
- Modify: `apps/web/src/components/ProjectNotices.test.tsx`
- Modify: `apps/web/src/components/ProjectRow.tsx`
- Modify: `apps/web/src/components/ProjectRow.stories.tsx`
- Modify: `apps/web/src/components/ProjectRow.test.tsx`
- Modify: `apps/web/src/components/AddMappingDialog.tsx`
- Modify: `apps/web/src/features/connections/connect.form.ts`
- Modify: `apps/web/src/features/connections/connect.form.test.ts`
- Modify: `apps/web/src/mocks/dto/connections.ts`
- Modify: `apps/web/src/mocks/dto/providers.ts`
- Modify: `apps/web/src/mocks/dto/boards.ts`
- Modify: `apps/web/src/mocks/connection.ts`
- Modify: `apps/web/src/mocks/msw/contract.test.ts`

**Interfaces:**

- Produces (`ConnectDialog`): props add `setupStep?: boolean` derived from the method's `setup`; on Continue it validates each setup field (`required` unless `optional`, `pattern` on text and on the file contents, `maxBytes`) and shows the field's declared message (`messages.required`/`invalid`), else calls `onStart({ provider, method, setup })`; a `secret-file` renders a labelled file input "Choose file", reads the file with `File.text()`, shows only the file name (via `aria-describedby`) and clears it on any failure while text fields keep their values; primary "Continue to {provider}", busy "Continuing to {provider}…", help "Stored encrypted. It is never shown again."; `fieldErrors` from problem pointers `/setup/<key>`.
- Produces (`connect.form.ts`): `setupFieldErrors(method: ConnectMethodDto, values: Record<string, string>, files: Record<string, { size: number; text: string } | undefined>): Record<string, string>`; `fieldErrorsFromProblem` maps `/setup/<key>` and `/fields/<key>` pointers.
- Produces (`DisconnectDialog`): `{ open; mode: 'disconnect' | 'clear'; provider: string; serves: { code: boolean; board: boolean }; side?: 'code' | 'board'; webhookNote: boolean; busy: boolean; refusal?: { runsInProgress: number; runsHref: string }; onConfirm(): void; onCancel(): void }` with the spec's four Disconnect bodies, the Clear titles and body, the webhook note and the 409 Banner (`role=alert`).
- Produces (`SidePicker`): `{ side: 'code' | 'board'; connections: ProjectConnectionItemDto[]; providers: ProviderDto[]; value: { connectionId: string | null; path: string | null }; items: { state: 'idle' | 'loading' | 'error' | 'ready'; list: { path: string; label: string }[] }; onConnectionChange(id: string): void; onPathChange(path: string): void }`; offers only connections whose `capabilities[side]`; a plugin change empties the path; empty copy "No repositories found"/"No boards found" with the spec's hint; names rendered as text.
- Produces (`ConnectionRow`): "Used for:" Repository / Board / Repository and board / Not used from `usedBy`; display values as "{label}: {value}"; menu Reconnect, Provider users, Disconnect (gated by props `canManage`, `canMapUsers`); "No people mapped yet" when `mappingCount === 0`.
- Produces (`CapabilityChips`): "Repository", "Board". (`ProjectNotices`): kinds `no_repository`, `no_board`, `git_access`; `connectionsHref?: string` (absent → "Ask an admin of this project to fix it."). (`ProjectRow`): column "Connection"; "No repository connected" with a "Connect" link only when `connectHref` is given.
- Produces (mocks): a GitHub provider fixture whose App redirect method declares the six setup fields; providers by type (both, repository only, board only, unavailable); `ProjectConnectionItemDto` fixtures per shape with `usedBy` and display values; per-connection repo and board lists including empty and error.

- [x] **Step 1: Write failing tests.** `ConnectDialog.test.tsx`: BR-1 `a setup method shows the fields step, the file name after picking, and calls onStart with the setup`; BR-2 `missing file, non-numeric App ID, non-PEM file and oversized file give the declared messages; the file is cleared, App ID and slug kept`; `accepts both PEM armors with CRLF`; BR-15 `a method without setup has no fields step`; BR-7 `reconnect starts with empty non-secret fields`. `DisconnectDialog.test.tsx`: each body, webhook note shown and hidden, 409 Banner with "View runs in progress" keeps the dialog open and buttons enabled. `SidePicker.test.tsx`: BR-17 `offers only connections with the side's type`; BR-53 `a plugin change empties the choice and the old list is gone`; `a name with markup renders as text`. `ConnectionRow.test.tsx`: `renders display value pairs; nothing when empty`; `Used for: Not used`. `ProjectNotices.test.tsx`: BR-57 `without connectionsHref the notice says "Ask an admin of this project to fix it." and has no link`. `ProjectRow.test.tsx`: BR-58 `no Connect link without connectHref`. `connect.form.test.ts`: `/setup/slug pointer maps to the slug field`. `contract.test.ts`: new fixtures parse.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- ConnectDialog DisconnectDialog SidePicker ConnectionRow ProjectNotices ProjectRow connect.form contract`; expect FAIL.
- [x] **Step 3: Implement** the components, fixtures and stories (ConnectDialog: method, fields, file picked, field errors, key mismatch, redirecting, form error; DisconnectDialog: four bodies, busy, refused, clear repository, clear board; SidePicker: loading, error, empty, ready, needs reconnect; ConnectionRow: with and without display values, not used, unavailable; CapabilityChips; ProjectNotices: no repository, no board, member without link, git access; ProjectRow: no repository viewer without Connect link).
- [x] **Step 4: Run** the Step 2 command plus `pnpm --filter @agentdesk/web test -- stories` and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): stories for connection setup, disconnect, side picker and notices`.

### Task 15: Storybook: project Connections and Repository and board screens, boards and MSW scenarios

**Depends on:** Task 14

Storybook first is a blocker from the spec: Tasks 16, 17, 18 and 19 wait for this task.

**Files:**

- Create: `apps/web/src/screens/ProjectConnections.tsx` (renamed from `apps/web/src/screens/OrgConnections.tsx`)
- Delete: `apps/web/src/screens/OrgConnections.tsx`
- Modify: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/screens/DeskAgentPanels.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/desk.test.tsx`
- Modify: `apps/web/src/screens/Setup1.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/screens/setup.test.tsx`
- Modify: `apps/web/src/screens/ProviderUsers.tsx`
- Modify: `apps/web/src/screens/providerUsers.stories.tsx`
- Modify: `apps/web/src/screens/providerReturn.stories.tsx`
- Modify: `apps/web/src/screens/entry.stories.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`
- Create: `design/prototype/project/ProjectConnections.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectFieldErrors.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectFields.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectFilePicked.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectFormError.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectKeyMismatch.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectMethod.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnectRedirecting.dc.html`
- Create: `design/prototype/project/ProjectConnectionsConnecting.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnect.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnectBoard.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnectNotUsed.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnectRefused.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnectRepository.dc.html`
- Create: `design/prototype/project/ProjectConnectionsDisconnecting.dc.html`
- Create: `design/prototype/project/ProjectConnectionsEmpty.dc.html`
- Create: `design/prototype/project/ProjectConnectionsError.dc.html`
- Create: `design/prototype/project/ProjectConnectionsLoading.dc.html`
- Create: `design/prototype/project/ProjectConnectionsNeedsReconnect.dc.html`
- Create: `design/prototype/project/ProjectConnectionsNotUsed.dc.html`
- Create: `design/prototype/project/ProjectConnectionsPhone.dc.html`
- Create: `design/prototype/project/ProjectConnectionsReconnectFields.dc.html`
- Create: `design/prototype/project/ProjectConnectionsReturnError.dc.html`
- Create: `design/prototype/project/ProjectConnectionsRowMenu.dc.html`
- Create: `design/prototype/project/ProjectConnectionsUnavailable.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionNoPlugins.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionNotSet.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionNotSetPhone.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionPickerSelected.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionPickerLoading.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionPickerError.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionPickerEmpty.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionPickerNeedsReconnect.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionRepositoryOnly.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionBoardOnly.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionChanging.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionSaving.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionSaveRefused.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionClearConfirm.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionClearBoardConfirm.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionClearing.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionClearRefused.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionWebhookPending.dc.html`
- Create: `design/prototype/project/DeskAgentConnectionWebhookRegisterAgain.dc.html`
- Create: `design/prototype/project/RunsNoRepository.dc.html`
- Create: `design/prototype/project/RunsNoRepositoryMember.dc.html`
- Create: `design/prototype/project/RunsNoBoard.dc.html`
- Create: `design/prototype/project/RunsNoBoardMember.dc.html`
- Create: `design/prototype/project/RunsGitAccessMember.dc.html`
- Create: `design/prototype/project/ProjectsNoRepository.dc.html`
- Create: `design/prototype/project/ProjectsNoRepositoryViewer.dc.html`
- Create: `design/prototype/project/Setup1NameOnly.dc.html`
- Modify: `design/prototype/interactive/README.md`
- Modify: `design/prototype/interactive/data/boards.js`
- Modify: `design/prototype/interactive/index.html`
- Modify: `design/prototype/interactive/js/boards.js`
- Modify: `design/prototype/interactive/js/chrome.js`
- Modify: `design/prototype/interactive/screens/boardscreens.js`
- Modify: `design/prototype/interactive/screens/sidenav.js`
- Create: `design/prototype/interactive/screens/projectconnections.js`

(The `.dc.html` boards and the interactive prototype edits are the P2-approved prototype already in the worktree; this task commits them unchanged and registers the boards.)
- Modify: `apps/web/src/mocks/types.ts`
- Modify: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/scenarios.ts`
- Modify: `apps/web/src/mocks/msw/shellScenarios.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`
- Modify: `apps/web/src/mocks/dto/access.ts`
- Modify: `apps/web/src/mocks/msw/contract.test.ts`

**Interfaces:**

- Consumes: Task 14 components and fixtures.
- Produces (`ProjectConnections`): props `{ state: 'loading' | 'error' | 'ready'; connections: ProjectConnectionItemDto[]; providers: ProviderDto[]; canManage: boolean; canMapUsers: boolean; connecting?: string; onConnect(provider: string): void; onReconnect(id: string): void; onDisconnect(id: string): void; providerUsersHref(id: string): string; onRetry(): void }`; meta "Plugins this project is connected to. Pick the repository and board from them on Repository and board."; empty "No plugins connected yet" / "Connect a plugin below. Then pick this project's repository and board."
- Produces (`DeskAgentPanels.ConnectionPanel`): `{ repository: SectionView; board: SectionView; onSave(side, target: SideTarget): void; onClear(side): void; onSwitchToPolling(side): void; onRegisterAgain(side): void; connectionsHref: string }` where `SectionView = { state: 'loading' | 'error' | 'connect_first' | 'not_set' | 'set'; summary?: { provider: string; account: string; path: string; health: ConnectionHealth }; picker: SidePickerProps; saving: boolean; refusal?: { runsInProgress: number; runsHref: string }; webhook?: 'pending' | { reason: string }; mappingCount: number; trigger?: SideTriggerView }`; copy per the spec (section titles, "Save repository"/"Save board", connect-first, not-set strings, webhook warning "{provider}: hook is not working", "Comments on this board do not start runs.", "Register again", "Switch to polling", help line). Trigger rows only for a set section.
- Produces (`Setup1`): name-only step (`PickGroup` removed; `SidePicker` lives in components).
- Produces (MSW): handlers for `/api/projects/:projectId/connections*`, `/connection-requests`, PATCH sides, DELETE; 403 problem for member and viewer on those routes; 409 with `runsInProgress` and 409 "no repository connected" switches; scenarios "no connected plugin", "connected plugin with no repositories", every section shape (repository only, board only, same connection, GitHub repository plus Jira board, needs reconnect per side, webhook pending, webhook failing with "GitHub refused the hook"), a stubbed provider return; role session fixtures (owner, admin, project admin, member, viewer) in `mocks/dto/access.ts`. Org `/api/connections/*` handlers stay until Task 16.
- Stories and registrations: every spec board registered in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs` together; `OrgConnections*` registrations retired from all three.

- [x] **Step 1: Write failing tests.** `desk.test.tsx`: BR-6 `it.each(repository only, board only, same, different, neither)` section states; BR-50 `connect-first text with Open Connections and no picker`; BR-48 `Clear confirm then not set`; BR-20 `refused save keeps the picker open with the choice`; BR-41 `webhook pending and warning`; BR-36 `No people mapped yet in a section`. `setup.test.tsx`: BR-22 `step 1 asks only for the name`. `contract.test.ts`: the new MSW fixtures parse.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- desk setup contract`; expect FAIL.
- [x] **Step 3: Implement** the screens, stories, scenarios, handlers and registrations.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/web test -- desk setup contract stories`, `pnpm --filter @agentdesk/web parity`, `pnpm --filter @agentdesk/web typecheck`; expect PASS (parity lists each new board).
- [x] **Step 5: Commit** `feat(web): stories for project Connections and Repository and board sections`.

### Task 16: Web: project Connections page, provider users and provider return

**Depends on:** Task 15

**Files:**

- Create: `apps/web/src/app/routes/o.$org.p.$project.desk.connections.tsx`
- Create: `apps/web/src/app/routes/o.$org.p.$project.desk.connections.$connection.people.tsx`
- Create: `apps/web/src/app/routes/o.$org.p.$project.desk.connections.$connection.people.test.tsx`
- Delete: `apps/web/src/app/routes/o.$org.settings.connections.tsx`
- Delete: `apps/web/src/app/routes/o.$org.settings.connections.$connection.people.tsx`
- Delete: `apps/web/src/app/routes/o.$org.settings.connections.$connection.people.test.tsx`
- Modify: `apps/web/src/app/routeTree.gen.ts`
- Modify: `apps/web/src/app/routes/provider-return.$kind.$provider.tsx`
- Modify: `apps/web/src/features/providerReturn/useProviderReturn.ts`
- Modify: `apps/web/src/features/providerReturn/providerReturn.route.test.tsx`
- Modify: `apps/web/src/features/connections/queries.ts`
- Modify: `apps/web/src/features/connections/mutations.ts`
- Modify: `apps/web/src/features/connections/userMappings.queries.ts`
- Modify: `apps/web/src/features/connections/userMappings.mutations.ts`
- Modify: `apps/web/src/features/connections/connections.route.test.tsx`
- Modify: `apps/web/src/components/pageTitle.ts`
- Modify: `apps/web/src/components/pageTitle.test.ts`

**Interfaces:**

- Consumes: Task 15 `ProjectConnections`, MSW handlers; Task 2 `api.projectConnections.*`.
- Produces (`queries.ts`): `projectConnectionsKey(org, projectId) = ['project', org, projectId, 'connections'] as const`; `projectConnectionsQuery(org, projectId)`; `connectionReposQuery(org, projectId, connectionId)`, `connectionBoardsQuery(org, projectId, connectionId)` (enabled only while a picker is open on a working connection). The org `connectionsKey`/`connectionsQuery`, the org MSW handlers and `githubSync.ts` stay until Task 23 (the wizard and the shell still read them until Tasks 17 and 19).
- Produces (`mutations.ts`): `useConnectForm(org, projectId)`, `useStartConnect(org, projectId)` (`{ provider, method, setup?, connectionId? }` → redirect), `useUpdateCredential(org, projectId)`, `useDisconnect(org, projectId)`; each invalidates the connections list, project detail, connection health and projects list.
- Produces (routes): the Connections route `beforeLoad` uses `requireProjectPermission('connection:read')`; a 403 from `GET …/connections` renders the no-access RouteError ("You don't have access"); the people route crumb "Connections" points to the project page; provider return lands on `/o/$org/p/$project/desk/connections`, a cancelled or refused return shows "{provider} was not connected", "The install was cancelled or {provider} refused it. Nothing was changed.", "Request ID:" and "Back to Connections".

- [x] **Step 1: Write failing tests.** `connections.route.test.tsx` (moved to the project page): BR-49 `lists connections with Used for and plugins with type chips`; BR-16 `a form connect shows the working row`; BR-8 `Disconnect confirm then the row is gone`; BR-54 `MSW 403 renders You don't have access`; `another project's 404 renders not found`. `…people.test.tsx`: BR-26 `opens under the project with the Connections crumb`. `pageTitle.test.ts`: org Connections title removed, project Connections title present.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- connections people pageTitle providerReturn`; expect FAIL.
- [x] **Step 3: Implement** and regenerate `routeTree.gen.ts` with the router generator.
- [x] **Step 4: Run** the Step 2 command and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): project Connections page and provider users under the project`.

### Task 17: Web: menus, page gates and chrome

**Depends on:** Task 16

**Files:**

- Modify: `apps/web/src/features/chrome/nav.ts`
- Modify: `apps/web/src/features/chrome/nav.test.ts`
- Modify: `apps/web/src/features/chrome/appBar.ts`
- Modify: `apps/web/src/features/chrome/routeChrome.ts`
- Modify: `apps/web/src/features/chrome/routeChrome.test.ts`
- Modify: `apps/web/src/features/chrome/useShellData.ts`
- Modify: `apps/web/src/features/chrome/useShellData.test.tsx`
- Modify: `apps/web/src/features/desk/frame.ts`
- Modify: `apps/web/src/features/desk/frame.test.ts`
- Modify: `apps/web/src/features/audit/describeAction.ts`
- Modify: `apps/web/src/features/audit/describeAction.test.ts`

**Interfaces:**

- Consumes: Task 16 `projectConnectionsQuery` (the shell stops reading the org list).
- Produces: `DeskRights.connections: boolean` (`holds('connection:read')`); project menu Configure group "Connections" (icon key) just before "Repository and board"; "Connections" shown with `connections`, "Repository and board" with `agent && connections`; the org menu and org settings tabs have no Connections item (tabs general, members, invitations, audit); `routeChrome` knows the people child route; `useShellData` repo line hidden when no repository and its crumb points to the project Connections page; `describeAction` words disconnect and repository/board changes.

- [x] **Step 1: Write failing tests.** `nav.test.ts`/`frame.test.ts`: BR-55 table over owner, admin, project admin, member, viewer: both items only for the first three (and org owner, org admin); an `agent:read`-only custom grant without `connection:read` sees no Repository and board; BR-23 org menu without Connections. `useShellData.test.tsx`: `repoOf null hides the repo line`. `routeChrome.test.ts`: the people route chrome.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- nav frame useShellData routeChrome describeAction`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command and typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(web): Connections in the project menu, gated with Repository and board`.

### Task 18: Web: Repository and board sections wired to data

**Depends on:** Task 16

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.agent.tsx`
- Modify: `apps/web/src/features/projects/map.ts`
- Modify: `apps/web/src/features/desk/mutations.ts`
- Modify: `apps/web/src/features/desk/agent.route.test.tsx`
- Modify: `apps/web/src/features/desk/agent.tabs.route.test.tsx`

**Interfaces:**

- Consumes: Task 15 `ConnectionPanel`; Task 16 `projectConnectionsQuery`, `connectionReposQuery`, `connectionBoardsQuery`, `useDisconnect`.
- Produces (`features/desk/mutations.ts`): `useSaveSide(org, projectId)` → PATCH `{ repository | board: SideTarget | null }`, maps a 409 with `runsInProgress` to the section's refusal; no optimistic update; on success focus goes to the section heading. (`features/projects/map.ts`): `sectionViewOf(project: ProjectDto, connections: ProjectConnectionItemDto[], side: 'code' | 'board'): Omit<SectionView, 'picker' | 'saving'>`. "View runs in progress" links to the Runs list filtered to the five in-progress statuses when the filter accepts several, else the default Active view.

- [x] **Step 1: Write failing tests.** `agent.route.test.tsx`: BR-51/BR-52 `pick plugin, pick item, save, summary shows it` (awaits the chosen connection's list); BR-53 `Save stays off until a pick`; BR-20 `409 Banner in the section, picker open, Save enabled`; BR-48 `Clear confirm, not set`; BR-54 `a 403 on GET connections shows the no-access view`. `agent.tabs.route.test.tsx`: tab gating with `connection:read`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- agent.route agent.tabs map`; expect FAIL.
- [x] **Step 3: Implement** and replace Task 4's placeholder.
- [x] **Step 4: Run** the Step 2 command and typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(web): Repository and board sections with plugin and item pickers`.

### Task 19: Web: wizard without a repository step, runs notices, project list and onboarding

**Depends on:** Task 15

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Modify: `apps/web/src/features/setup/map.ts`
- Modify: `apps/web/src/features/setup/WorkspaceStep.tsx`
- Modify: `apps/web/src/features/setup/queries.ts`
- Modify: `apps/web/src/features/setup/mutations.ts`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/app/routes/o.$org.projects.index.tsx`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/onboarding/checklist.ts`
- Test: `apps/web/src/features/onboarding/checklist.test.ts`
- Test: `apps/web/src/features/runs/run-detail.missing.test.tsx`
- Test: `apps/web/src/features/runs/runs.route.test.tsx`
- Test: `apps/web/src/screens/entry.test.tsx`

**Interfaces:**

- Consumes: Task 14 `ProjectNotices`, `ProjectRow`; Task 15 `Setup1`.
- Produces: the wizard's first step is the name; create sends `CreateProjectRequest` without connection fields and lands on Repository and board (replaces Task 4's placeholder); Runs and run page notices pass `connectionsHref` only with project `connection:create` (the check passes the project id), new kinds `no_repository`, `no_board`, and the run page `git_access` notice from the health document; run create 409 "no repository connected" shows a Banner with "Open Connections" only with `connection:create`; `repoUrlOf('')` and null give null; project rows pass `connectHref` only with `connection:create` on that project; onboarding "Connect a code host" links to the focus project's Connections page, or the wizard when there is no project.

- [x] **Step 1: Write failing tests.** `runs.route.test.tsx`/`run-detail.missing.test.tsx`: BR-57 `member and viewer: notice text, "Ask an admin of this project to fix it.", no link; admin: Open Connections to /o/<org>/p/<project>/desk/connections`; BR-27 `Git access needs reconnecting` per role; BR-42/BR-43 no-board and no-repository notices. `entry.test.tsx`: BR-58 `viewer sees "No repository connected" without Connect`; BR-22 wizard lands on Repository and board.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- runs run-detail entry setup checklist`; expect FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the Step 2 command and typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(web): project wizard without a repository step and per-project notices`.

### Task 20: E2E mock: project Connections page, connect, disconnect and provider users

**Depends on:** Task 16, Task 18

**Files:**

- Create: `apps/web/e2e/mock/project-connections.spec.ts`
- Modify: `apps/web/e2e/mock/provider-return.spec.ts`
- Modify: `apps/web/e2e/mock/connect-methods.spec.ts`
- Modify: `apps/web/e2e/mock/connections-unavailable.spec.ts`
- Modify: `apps/web/e2e/mock/user-mappings.spec.ts`

**Interfaces:**

- Consumes: Task 15 MSW scenarios (a missing scenario is a Task 15 defect, not added here).
- Covers: `project-connections.spec.ts` TC-1.1, TC-1.2 (BR-1), TC-2.1–TC-2.7 (BR-2, `setInputFiles`), TC-8.1–TC-8.6 (BR-8), TC-9.1 (BR-9), TC-12.1, TC-12.2 (BR-12), TC-16.1, TC-16.2 (BR-16), TC-20.4 (BR-20), TC-21.1, TC-21.2 (BR-21), TC-32.2, TC-32.3 (BR-32), TC-36.1, TC-36.2 (BR-36), TC-45.1, TC-45.2 (BR-45), TC-48.3 (BR-48), TC-49.1–TC-49.4 (BR-49); `provider-return.spec.ts` TC-3.1, TC-3.2 (BR-3); `user-mappings.spec.ts` TC-26.1, TC-26.2 (BR-26); `connect-methods.spec.ts` and `connections-unavailable.spec.ts` retargeted to the project page with every other assertion kept.

- [x] **Step 1: Write** the cases, one `test()` per TC id.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/mock/project-connections.spec.ts e2e/mock/provider-return.spec.ts e2e/mock/connect-methods.spec.ts e2e/mock/connections-unavailable.spec.ts e2e/mock/user-mappings.spec.ts` after `vite build --mode mock` (tests-and-e2e.md §3a); expect PASS.
- [x] **Step 3: Commit** `test(web): mock e2e for the project Connections page`.

### Task 21: E2E mock: Repository and board sections and the wizard

**Depends on:** Task 16, Task 18, Task 19

**Files:**

- Create: `apps/web/e2e/mock/repo-board-sections.spec.ts`
- Modify: `apps/web/e2e/mock/setup-repo-board.spec.ts`
- Modify: `apps/web/e2e/mock/setup.spec.ts`

**Interfaces:**

- Covers: `repo-board-sections.spec.ts` TC-6.1–TC-6.8 (BR-6), TC-17.1, TC-17.2 (BR-17), TC-18.1, TC-18.2 (BR-18), TC-19.1 (BR-19), TC-20.1, TC-20.2, TC-20.3, TC-20.5 (BR-20), TC-32.1 (BR-32), TC-41.1–TC-41.5 (BR-41), TC-42.1 (BR-42), TC-43.1 (BR-43), TC-46.1, TC-46.2 (BR-46), TC-47.1 (BR-47), TC-48.1, TC-48.2, TC-48.4, TC-48.5, TC-48.6 (BR-48), TC-50.1, TC-50.2 (BR-50), TC-51.1–TC-51.3 (BR-51), TC-52.1, TC-52.2 (BR-52), TC-53.1–TC-53.3 (BR-53); `setup-repo-board.spec.ts` TC-22.1, TC-22.2 (BR-22; the old repo-step cases are rewritten to the name-only wizard); `setup.spec.ts` drops the repo step.

- [x] **Step 1: Write** the cases, one `test()` per TC id.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/mock/repo-board-sections.spec.ts e2e/mock/setup-repo-board.spec.ts e2e/mock/setup.spec.ts`; expect PASS.
- [x] **Step 3: Commit** `test(web): mock e2e for Repository and board sections and the wizard`.

### Task 22: E2E mock: roles, menus, notices and the retired org page

**Depends on:** Task 17, Task 18, Task 19

**Files:**

- Modify: `apps/web/e2e/mock/desk-access.spec.ts`
- Modify: `apps/web/e2e/mock/connection-missing.spec.ts`
- Modify: `apps/web/e2e/mock/org-settings.spec.ts`
- Modify: `apps/web/e2e/mock/side-nav.spec.ts`
- Modify: `apps/web/e2e/mock/nav-shell.spec.ts`
- Modify: `apps/web/e2e/mock/top-bar.spec.ts`
- Modify: `apps/web/e2e/mock/org-switch.spec.ts`
- Modify: `apps/web/e2e/mock/drawer.spec.ts`

**Interfaces:**

- Covers: `desk-access.spec.ts` TC-24.1, TC-24.2 (BR-24), TC-27.1–TC-27.3 (BR-27), TC-54.1–TC-54.5 (BR-54, no connection data requested for member and viewer), TC-55.1–TC-55.3 (BR-55), TC-57.1–TC-57.4 (BR-57), TC-58.1–TC-58.3 (BR-58); `connection-missing.spec.ts` TC-42.2 (BR-42), TC-43.2, TC-43.3 (BR-43) and its BR-12 rows retargeted; `org-settings`, `side-nav`, `nav-shell`, `top-bar`, `org-switch`, `drawer` TC-23.1, TC-23.2 (BR-23) drop the Connections item with every other assertion kept. Rules marked "Not e2e" in the spec (BR-4, 5, 7, 10, 11, 13, 14, 15, 25, 28–31, 33–35, 37–40, 44, 56) are proved by the tests named in Tasks 6–13.

- [x] **Step 1: Write** the cases, one `test()` per TC id.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/mock/desk-access.spec.ts e2e/mock/connection-missing.spec.ts e2e/mock/org-settings.spec.ts e2e/mock/side-nav.spec.ts e2e/mock/nav-shell.spec.ts e2e/mock/top-bar.spec.ts e2e/mock/org-switch.spec.ts e2e/mock/drawer.spec.ts`; expect PASS.
- [x] **Step 3: Commit** `test(web): mock e2e for roles, menus and notices on project connections`.

### Task 23: Retire the org connection routes; local specs to the new URLs

**Depends on:** Task 10, Task 11, Task 17, Task 18, Task 19

**Files:**

- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/routes.test.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/route-access.test.ts`
- Modify: `apps/api/src/connections/connections.controller.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/user-mappings/user-mappings.controller.ts`
- Test: `apps/api/test/authz.int.test.ts`
- Modify: `apps/web/src/features/connections/queries.ts`
- Modify: `apps/web/src/features/connections/mutations.ts`
- Modify: `apps/web/src/features/auth/auth.test.tsx`
- Modify: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/contract.test.ts`
- Delete: `apps/web/src/mocks/msw/githubSync.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `apps/web/e2e/local/trigger-mode.spec.ts`
- Modify: `apps/web/e2e/local/connections.spec.ts`
- Modify: `apps/web/e2e/local/connections-sync-access.spec.ts`
- Modify: `apps/web/e2e/local/connection-health.spec.ts`
- Modify: `apps/web/e2e/local/user-mappings.spec.ts`
- Modify: `apps/web/e2e/local/mixed-project.spec.ts`
- Modify: `apps/web/e2e/local/rbac-project-admin-desk.spec.ts`
- Modify: `apps/web/e2e/local/rbac-denials.spec.ts`
- Modify: `apps/web/e2e/local/rbac-scope.spec.ts`
- Modify: `apps/web/e2e/local/rbac-ownership.spec.ts`

**Interfaces:**

- Produces: the `connections` group is gone from `routes`; the 11 retired keys leave `routeAccess` (142 → 131); the org handlers, `sync` and the GitHub installation linking are removed; the web's org `connectionsKey`/`connectionsQuery`, org mutations, org MSW handlers and `githubSync.ts` are removed; the callback stays registered by `route-entry.ts`. Local specs and `helpers.ts` call the project routes mechanically; the rewritten access cases (connections.spec TC-3.3, connections-sync-access) keep their strength; no new local case.

- [x] **Step 1: Write failing tests.** `authz.int.test.ts`: BR-23 `each retired org path answers 404`. `route-access.test.ts`: 131 keys.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts test -- route` and `pnpm --filter @agentdesk/api test:integration -- authz`; expect FAIL.
- [x] **Step 3: Implement** the removals and the mechanical local-spec updates.
- [x] **Step 4: Run** the Step 2 commands, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/web typecheck`; with the stack up, `pnpm --filter @agentdesk/web exec playwright test e2e/local/connections.spec.ts e2e/local/trigger-mode.spec.ts` (if the stack cannot start, say so in the PR and list the specs as written, not run); expect PASS.
- [x] **Step 5: Commit** `refactor(api): retire org connection routes`.

### Task 24: ADR 0052 and docs

**Depends on:** none

**Files:**

- Create: `docs/adr/0052-project-scoped-connections.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/runbooks/connect-github-app-local.md`
- Modify: `docs/runbooks/local-dev.md`
- Modify: `docs/runbooks/README.md`
- Modify: `README.md`

**Interfaces:**

- Produces: ADR-0052 "Project-scoped connections and per-project GitHub Apps" (amends ADR-0036 and ADR-0039: the five permissions are project level, no role migration; amends ADR-0045: SDK 2.1.0 seams); "Amended by ADR-0052" lines in 0036, 0039 and 0045 are out of the spec tree (see OPEN). Runbooks: each project connects its own GitHub App (App ID, slug, .pem, optional client id, client secret and webhook secret), the four deployment keys are gone, old provider webhooks must be deleted by hand, comments on a webhook side before re-registration are missed, rollback is forward-only.

- [x] **Step 1: Write** the ADR and the doc edits.
- [x] **Step 2: Run** `pnpm exec prettier --check` on the changed files; expect PASS.
- [x] **Step 3: Commit** `docs(adr): project-scoped connections and per-project GitHub Apps (ADR-0052)`.

---

## Agent calls

- Agent call: the delivery is 24 tasks merged into one integration branch, grouped for review as the spec's three PRs (PR1 Tasks 1, 5, 6, 7; PR2 Tasks 2, 3, 4, 8–13, 23; PR3 Tasks 14–22; docs Task 24 with PR2) (reason: the spec's 5,000-line cap and parallel waves).
- Agent call: Task 3 lands migration 0065's owner check before Task 10 moves connect to the project; between them the retired org connect routes fail on insert and their `connections.int` cases are moved by Task 10 (reason: 0065 and the project routes together exceed a task; the org routes are retired by the spec anyway).
- Agent call: 0067 is written now and journaled after 0066, to be applied in the later release the spec names; if the release process cannot hold it back, Task 3 leaves it out of the journal and the release notes say so (reason: the spec says "a later release"; a migration cannot wait for the copy step).
- Agent call: the project connection routes are a new route group `projectConnections` with keys `list, connect, requestsCreate, credentialUpdate, remove, repos, boards, providerUsers, userMappingsList, userMappingsCreate, userMappingsRemove` (reason: the paths are fixed by the spec; the keys are not).
- Agent call: the list item type is `ProjectConnectionItemDto = ConnectionDto.extend({ usedBy })` (reason: `ProjectConnectionDto` already names the health document; `usedBy` is per project, not part of a connection).
- Agent call: the install callback's guard entry is `{ scope: 'user' }` and the service makes the membership, suspension and project-level `connection:create` checks from the signed state (reason: the old key `connections.install` is retired and the project id is only in the state; the spec keeps the path and requires the re-check).
- Agent call: setup fields carry plugin-declared `pattern`, `optional` and `messages` (SDK and contracts), and a plugin signals a bad setup value with `PluginError('conflict', { reason: 'setup_field_invalid', field })` (reason: the spec's field errors are provider-specific copy, which generic web code may not hold, rule 3).
- Agent call: GitHub declares all six setup fields with `clientId`, `clientSecret` and `webhookSecret` optional, so the step works with App ID, slug and key as the UI flow and TC-1.1 show; without a client id the callback checks the installation with the App JWT and makes no OAuth exchange (reason: the Contracts section lists six fields while the UI flow and boards show three).
- Agent call: missing-slug message "Enter the App slug." (reason: spec Q3 gives no wording; TC-2.5 asserts only that a field error shows).
- Agent call: `SECRET_FILE_MAX_BYTES = 16384`, the same as the request value cap (reason: the spec says "size cap set in contracts" without a number).
- Agent call: re-saving the same connection and path on a side is a 200 no-op, never a 409 (reason: BR-10 says the same repository re-selected is not different; Review Focus).
- Agent call: problem types `runs-in-progress` and `no-repository` (reason: the spec fixes the status and fields, not the `type` strings).
- Agent call: run create locks the project row `FOR UPDATE`, as PATCH does, to decide BR-39 (reason: one of them must win; a shared row lock is the smallest change).
- Agent call: the approved prototype files already in the worktree (the 52 boards and the interactive prototype edits) are committed unchanged by Task 15 (reason: they are the P2-approved prototype and Task 15 registers them).
- Agent call: `OrgConnections*` board registrations are retired from `canvas.json`, `storyIds.ts` and `parity.mjs`; their `.dc.html` files are left in place (reason: the screen is renamed; deleting approved boards is a human call).
- Agent call: all MSW handlers and scenarios for the new pages are added in Task 15 and the e2e tasks add none (reason: three parallel e2e tasks must not share mock files).
- Agent call: worker null guards for a missing side ship in Task 3 with the nullable columns, since the Drizzle types change there (reason: every package must typecheck after each task).

## Needs approval

- none

## OPEN

- Files the spec tree misses that the plan touches: `packages/plugin-sdk/src/errors.ts` (Task 1, setup field error); `packages/core/src/providers/to-dto.ts` and `packages/core/src/redact.ts` (Task 5); `packages/core/src/access/provider-user-mapping.ts` is in the spec text but `packages/core/src/router/prompt.ts`, `apps/worker/src/activities/setup-test.activities.impl.ts`, `apps/api/src/rules/rules.service.ts` read the sides and need null guards (Task 3, Task 9); `apps/api/src/common/problem.filter.ts` may need to pass `runsInProgress` through (Task 8); `apps/web/src/features/desk/mutations.ts` (Task 18); `apps/web/src/features/setup/WorkspaceStep.tsx` (Task 4, Task 19); `apps/web/src/mocks/dto/providers.ts`, `mocks/dto/boards.ts`, `mocks/types.ts`, `mocks/connection.ts`, `mocks/msw/{handlers,scenarios,shellScenarios,db}.ts`, `mocks/dto/access.ts` (Tasks 14–16; the tree says `mocks/**`).
- Test files named in the spec's Testing section but not in the tree: `apps/web/e2e/mock/project-connections.spec.ts`, `apps/web/e2e/mock/repo-board-sections.spec.ts` (created by Tasks 20 and 21), `apps/api/test/connection-ownership-migration.int.test.ts` (Task 12), `plugins/github/test/client.test.ts` (Task 6, new), `packages/core/test/providers/host.test.ts` (Task 5; may already exist under another name).
- Local specs beyond `helpers.ts` and `trigger-mode.spec.ts` call the org routes and are updated mechanically in Task 23: `connections.spec.ts`, `connections-sync-access.spec.ts`, `connection-health.spec.ts`, `user-mappings.spec.ts`, `mixed-project.spec.ts`, `rbac-project-admin-desk.spec.ts`, `rbac-denials.spec.ts`, `rbac-scope.spec.ts`, `rbac-ownership.spec.ts` (and `run.spec.ts`, `intake-linked.spec.ts`, `plugin-removed.spec.ts`, `rbac-cast.ts` if they create connections through the org routes).
- Existing mock e2e specs that may assert the old repo step or org Connections links beyond those listed (`agent-tabs.spec.ts`, `trigger.spec.ts`, `side-nav-states.spec.ts`, `org-switcher.spec.ts`, `top-bar-sticky.spec.ts`) are updated by Task 21 or Task 22 when they fail, with every other assertion kept.
- "Amended by ADR-0052" lines in `docs/adr/0036-*.md`, `0039-*.md` and `0045-*.md` are outside the tree; Task 24 adds them if the human agrees.
- GitHub setup field count: the spec's Contracts section lists six fields, the UI flows and boards three; planned as six with three optional (Agent call above).
- Spec E2E open questions Q1–Q4 stand: TC-27.1 asserts the title, project admins named and the link; TC-43.2 asserts "no repository connected"; TC-2.2/2.5/2.6 assert only a field error; needs-reconnect cases assert the state and a Reconnect action.
