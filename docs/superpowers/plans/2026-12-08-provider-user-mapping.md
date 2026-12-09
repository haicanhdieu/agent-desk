<!-- dev-plan: kind=plan id=provider-user-mapping rev=1 hash=1705cc8f9df2 spec=docs/superpowers/specs/2026-12-08-provider-user-mapping-design.md spec-hash=0f6f5f35878b -->
# Provider-User Mapping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace account linking and every provider OAuth app with an admin-managed mapping (connection, stable provider user id) to an Agent Desk org member, so a run is triggered only by a mapped user who holds `run:create`, and commits are authored from the run owner only.

**Architecture:** A new org table `provider_user_mappings` (RLS) is read by core intake (`findProviderUserMapping`) instead of `findLinkedUser`; the bot branch of `resolveRunOwner` (ADR-0034) stays first and untouched. `DirectoryPart` (plugin-sdk) replaces `IdentityPart` and feeds a new `user-mappings` Nest module and a web "Provider users" page. Removal is staged so every task leaves the repo green: new code is additive first (Tasks 1 to 13), consumers of the old code are removed next (Tasks 14, 18), and the old contracts, SDK part and `linked_accounts` table are dropped last (Tasks 24, 25).

**Tech Stack:** NestJS/Fastify, Drizzle/Postgres (RLS, `withOrg`), Zod, plugin-sdk, Temporal activities (no new workflow), Vite/TanStack Router/Query, Storybook, MSW, Playwright (mock and local), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-08-provider-user-mapping-design.md`

## Global Constraints

- New permissions `connection-user-mapping:read`, `:create`, `:delete`: org level, `any`, held by org owner and admin only, never from a project grant. Changed only in `packages/contracts/src/access.ts` plus migration 0060 plus the role-matrix test.
- Routes exactly: `GET|POST /api/connections/:connectionId/user-mappings`, `DELETE /api/connections/:connectionId/user-mappings/:mappingId`, `GET /api/connections/:connectionId/provider-users`. Guard order (ADR-0036): org membership, permission (403 before any id lookup), connection scope (404), then `any`. Another org's connection or mapping is 404.
- `provider_user_mappings`: UNIQUE `(connection_id, provider_user_id)`; `provider_user_id` non-empty, at most 255 chars; `label` set server-side from the plugin `lookupUser` login, never from the request; grants SELECT, INSERT, DELETE only; `org_isolation` policy plus FORCE.
- `CreateUserMappingRequest = {providerUserId, userId}`. Create errors: 403; 404; 422 `/userId` `user_not_member`; 409 `/providerUserId` `already_mapped`; 422 `/providerUserId` `provider_user_unmappable`; 422 `/providerUserId` `provider_user_not_found`; 409 `provider-reauthorization-required`; 503 or 429 `provider-unavailable`; 400 Zod. Machine codes go in `errors[].detail`.
- `GET provider-users` returns `{items: ProviderUserDto[]}`, at most 50, not paged. The mapping list is `pageOf` (`page`, `pageSize`).
- Intake: the desk's own bot (login equals configured bot login) is matched first, before any `authorId` use or mapping lookup. Human branch: no `authorId` or no mapping gives `ignored_owner_unlinked`; then `run:create` gives `ignored_owner_not_permitted`. Both outcome names stay. The refusal reply is the same fixed text or nothing for every refusal cause. Signature verification stays before any mapping lookup.
- Plugins MUST omit `TicketEvent.authorId` for deleted or ghost users, bots and app accounts (GitHub `user.type != 'User'` or ghost id; GitLab ghost or bot; Jira `accountType != 'atlassian'`; Trello missing member). `DirectoryPart { listUsers(ctx,{scope,search?,limit}): ProviderUser[]; lookupUser(ctx,{ref}): ProviderUser|null }`, `ProviderUser = {providerUserId, login, displayName}`. Core never names a provider.
- Commit author, from the run owner only: (1) the owner's oldest mapping on the run's code connection (`created_at` asc, then `id` asc) through `commitIdentity`; (2) else the owner's Agent Desk name and email; (3) else the bot. `isSafeName`: control characters removed, whitespace collapsed, no leading dash, 1 to 100 chars. Email: no whitespace, one `@`, at most 254 chars, no leading dash. Provider-derived values keep `isSafeValue`. A trigger comment's author never chooses the identity. The runner (`images/runner/entrypoint.sh`) takes `RUN_AUTHOR_NAME`/`RUN_AUTHOR_EMAIL` as plain env values and passes them as quoted argv, so it needs no change (verified in planning).
- Migrations: 0060 (table, `inbound_events.author_external_id` and `mapped_user_id`, permission seed for owner and admin template and every org copy, pattern of `0036_seed_project_audit_read.sql`), 0061 (delete projects then connections with `config->>'method' = 'person'`), 0062 (drop `linked_accounts`, last). Never edit an applied migration; update `packages/db/test/applied-migrations.sha256`.
- `ProjectDto`: `boardConnectionMissing`, `codeConnectionMissing` (booleans, true when that side's connection was deleted by 0061) replace `boardLinkRequired`/`codeLinkRequired`. `ProviderDto.capabilities.identity` becomes `directory`. `CONTRACT_VERSION` 1.0.0 to 2.0.0.
- Removed routes answer 404: `/api/me/linked-accounts` (list, start, callback, delete), `POST connections.complete`. Better-auth `/link-social`, `/unlink-account` and sign-in are untouched. Env vars removed: `GITHUB_CLIENT_ID/SECRET`, `GITLAB_CLIENT_ID/SECRET`, `JIRA_CLIENT_ID/SECRET`; `TRELLO_API_KEY/SECRET` stay (webhooks).
- Secrets never in mapping rows, audit, events or logs; `search` and logins are untrusted text: encoded in the plugin URL, never put in shell or SQL (parameters only).
- No new dependency, no new env var, no feature flag. No new workflow.
- UI copy verbatim from the spec "UI and Storybook" (title "Provider users", "Add mapping", "Map a <Provider> user", "Enter a login or id", the error and field texts); design tokens only; every shared component has a story and loading, empty and error states. Hiding UI is cosmetic; the API authorises.
- Storybook first is a blocker from the spec, not an ordering preference: Tasks 17 and 18 (and the mock e2e Tasks 19 and 20) depend on Tasks 15 and 16.
- Sensitive paths (`review:sensitive`): migrations 0060 to 0062, RLS and `withOrg`, auth (link routes removed), webhooks and intake, run Job (commit author), secrets (plugin connect code).
- Coverage floors are never lowered; tests of removed code are removed only together with that code. Access tests are never mocked or weakened.
- Every task ends with `devbox run fix` clean before its commit. Commit scope is the package (`feat(core): ...`).

## Review Focus

- A provider login or search string with quotes, slashes, `%` or unicode (`o'brien`, `a%b`): stored as a parameter, shown as text, encoded in the plugin URL, and it never changes who authors a commit. Pinned in Task 13 ("search with quotes and percent is encoded and listed") and Task 6 ("name guard rejects control characters and leading dash").
- Two admins saving the same (connection, provider user id) at once: one row wins, the other gets 409 `already_mapped`, never a 500. Pinned in Task 13 ("concurrent create yields one row and one 409").
- A member removed from the org while an admin has the picker open, or while a comment is in flight: create answers 422 `user_not_member`; intake judges at processing time and starts no run. Pinned in Task 13 (create after removal) and Task 5 ("mapping deleted after the comment is judged at processing time").
- A deleted GitHub or GitLab user (shared ghost id) typed into the fallback or sent in a webhook: refused on save and starts no run. Pinned in Tasks 8 and 9 (`directory.test.ts`, `webhook.test.ts`) and Task 13 ("typed ghost id gives 422 provider_user_unmappable").
- A full name with spaces, an apostrophe or non-ASCII letters (`Zoë O'Brien`) as the owner's Agent Desk name, a user with no email, and a mapping whose provider gives an empty name: the commit identity falls through the order without failing the run, and the fake pod log shows the same identity on a follow-up and a resume. Pinned in Task 6 (`it.each` and "resume gives the same author") and Task 23 (TC-34.2).

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Contracts for user mappings (additive) | none |
| 1 | Task 2: Database table, columns, seed and OAuth-connection delete | none |
| 1 | Task 3: Plugin SDK DirectoryPart (additive) | none |
| 1 | Task 26: ADR 0050, runbooks and env docs | none |
| 2 | Task 4: Core mapping lookups | Task 2 |
| 2 | Task 7: Core provider host exposes the directory | Task 3 |
| 2 | Task 8: GitHub plugin directory | Task 3 |
| 2 | Task 9: GitLab plugin directory | Task 3 |
| 2 | Task 10: Jira plugin directory | Task 3 |
| 2 | Task 11: Trello plugin directory | Task 3 |
| 2 | Task 12: Fake plugin directory and dev author id | Task 3 |
| 2 | Task 15: Storybook A: provider users components, screen and mocks | Task 1 |
| 3 | Task 5: Intake resolves the run owner from the mapping | Task 4 |
| 3 | Task 6: Run author from the run owner only | Task 4 |
| 3 | Task 13: API user-mappings module and member-removal cleanup | Task 1, Task 2, Task 7, Task 12 |
| 3 | Task 16: Storybook B: notices, connection row, profile and desk states | Task 1, Task 15 |
| 4 | Task 14: API removes account linking and OAuth connect | Task 1, Task 13 |
| 4 | Task 17: Provider users page wiring | Task 1, Task 15, Task 16 |
| 4 | Task 18: Web removes linked accounts | Task 16 |
| 4 | Task 21: Local e2e harness | Task 5, Task 6, Task 12, Task 13 |
| 5 | Task 19: Mock e2e for the Provider users screen | Task 17 |
| 5 | Task 20: Mock e2e for profile, connection missing and connect form | Task 18 |
| 5 | Task 22: Local e2e for run triggers | Task 21 |
| 5 | Task 23: Local e2e for mapping management and the follow-up scenario | Task 18, Task 21 |
| 5 | Task 24: Drop linked_accounts | Task 5, Task 6, Task 14, Task 21 |
| 6 | Task 25: Remove old contracts and IdentityPart, contract 2.0.0 | Task 7, Task 8, Task 9, Task 10, Task 11, Task 12, Task 14, Task 18, Task 24 |

```mermaid
graph LR
  T1["1: Contracts for user mappings (additive)"]
  T2["2: Database table, columns, seed and OAuth-connection delete"]
  T3["3: Plugin SDK DirectoryPart (additive)"]
  T4["4: Core mapping lookups"]
  T5["5: Intake resolves the run owner from the mapping"]
  T6["6: Run author from the run owner only"]
  T7["7: Core provider host exposes the directory"]
  T8["8: GitHub plugin directory"]
  T9["9: GitLab plugin directory"]
  T10["10: Jira plugin directory"]
  T11["11: Trello plugin directory"]
  T12["12: Fake plugin directory and dev author id"]
  T13["13: API user-mappings module and member-removal cleanup"]
  T14["14: API removes account linking and OAuth connect"]
  T15["15: Storybook A: provider users components, screen and mocks"]
  T16["16: Storybook B: notices, connection row, profile and desk states"]
  T17["17: Provider users page wiring"]
  T18["18: Web removes linked accounts"]
  T19["19: Mock e2e for the Provider users screen"]
  T20["20: Mock e2e for profile, connection missing and connect form"]
  T21["21: Local e2e harness"]
  T22["22: Local e2e for run triggers"]
  T23["23: Local e2e for mapping management and the follow-up scenario"]
  T24["24: Drop linked_accounts"]
  T25["25: Remove old contracts and IdentityPart, contract 2.0.0"]
  T26["26: ADR 0050, runbooks and env docs"]
  T2 --> T4
  T4 --> T5
  T4 --> T6
  T3 --> T7
  T3 --> T8
  T3 --> T9
  T3 --> T10
  T3 --> T11
  T3 --> T12
  T1 --> T13
  T2 --> T13
  T7 --> T13
  T12 --> T13
  T1 --> T14
  T13 --> T14
  T1 --> T15
  T1 --> T16
  T15 --> T16
  T1 --> T17
  T15 --> T17
  T16 --> T17
  T16 --> T18
  T17 --> T19
  T18 --> T20
  T5 --> T21
  T6 --> T21
  T12 --> T21
  T13 --> T21
  T21 --> T22
  T18 --> T23
  T21 --> T23
  T5 --> T24
  T6 --> T24
  T14 --> T24
  T21 --> T24
  T7 --> T25
  T8 --> T25
  T9 --> T25
  T10 --> T25
  T11 --> T25
  T12 --> T25
  T14 --> T25
  T18 --> T25
  T24 --> T25
```
<!-- dev-plan:graph:end -->

### Task 1: Contracts for user mappings (additive)

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/access.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `packages/contracts/src/schemas/providers.ts`
- Create: `packages/contracts/src/schemas/user-mappings.ts`
- Test: `packages/contracts/src/schemas/user-mappings.test.ts`
- Test: `packages/contracts/src/role-matrix.test.ts`
- Test: `packages/contracts/src/route-access.test.ts`
- Test: `packages/contracts/src/routes.test.ts`
- Test: `packages/contracts/src/access.test.ts`

**Interfaces:**

- Consumes: none.
- Produces (later tasks code against these exact names):
  - `UserMappingDto {id, connectionId, providerUserId, label, userId, user:{name, handle}, createdAt}`, `CreateUserMappingRequest {providerUserId: string (1..255), userId: string}`, `ProviderUserDto {providerUserId, login, displayName}`, `ProviderUsersQuery {search?: string}`, `ProviderUsersResponse {items: ProviderUserDto[]}`, and the paged mapping list schema, in `schemas/user-mappings.ts`, exported from `index.ts` (and the `client` entry).
  - `routes.connections.userMappings.{list, create, remove}` and `routes.connections.providerUsers` with the exact paths in Global Constraints; `routeAccess` entries: list `connection-user-mapping:read`, create `connection-user-mapping:create`, remove `connection-user-mapping:delete`, providerUsers `connection-user-mapping:create`; all org level, `any`.
  - Permissions `connection-user-mapping:read|create|delete` in `TENANT_PERMISSIONS` and `ORG_LEVEL`; held by owner and admin only.
  - Additive: `ProjectDto.boardConnectionMissing`, `codeConnectionMissing` (alongside the old link flags until Task 25); `ProviderDto.capabilities.directory` (alongside `identity` until Task 25).

- [x] **Step 1: Write failing tests.** `user-mappings.test.ts`: `CreateUserMappingRequest` rejects empty `providerUserId`, rejects 256 chars, accepts 255, rejects a `label` key (strict) and accepts `{providerUserId:'1001', userId:'u1'}`. `role-matrix.test.ts`: owner and admin hold the three permissions; member, viewer and a project-only admin (project grant) do not (org level never from a project grant). `route-access.test.ts` and `routes.test.ts`: each of the four routes has a `routeAccess` entry with the permission above.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts exec vitest run` and confirm FAIL (missing schema, permission, routes).
- [x] **Step 3: Implement** the schemas, permissions, routes and `routeAccess` entries named in Interfaces, and the two additive DTO fields. Use `pageOf` for the mapping list.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/contracts typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(contracts): add provider user mapping routes, permissions and DTOs`.

---

### Task 2: Database table, columns, seed and OAuth-connection delete

**Depends on:** none

**Files:**

- Create: `packages/db/migrations/0060_provider_user_mappings.sql`
- Create: `packages/db/migrations/0061_delete_oauth_connections.sql`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Modify: `packages/db/src/testing.ts`
- Modify: `packages/db/test/applied-migrations.sha256`
- Test: `packages/db/test/provider-user-mappings.int.test.ts`
- Test: `packages/db/test/migrate.int.test.ts`
- Test: `packages/db/test/rls.int.test.ts`

**Interfaces:**

- Consumes: none.
- Produces: Drizzle `providerUserMappings` table export from `packages/db/src/schema/app.ts` (columns exactly as the spec table: `id, orgId, connectionId, providerUserId, label, userId, createdBy, createdAt`); `inboundEvents.authorExternalId` and `.mappedUserId` (nullable text); test factory `makeProviderUserMapping(db, orgId, {connectionId, providerUserId, userId, label?, createdBy?, createdAt?}): Promise<MappingRow>` in `packages/db/src/testing.ts`, writing through `withOrg`.

- [x] **Step 1: Write failing tests.** `provider-user-mappings.int.test.ts` as `agentdesk_app`: org B cannot read or delete org A's row (RLS leak test); duplicate `(connection_id, provider_user_id)` fails; empty and 256-char ids fail the check; UPDATE is denied (no grant); deleting the connection and deleting the user cascade the row. `migrate.int.test.ts`: 0060 adds the three permissions to owner and admin template and every existing org's owner and admin copies and to no other role; 0061 deletes a project whose board or code connection has `config.method = 'person'` (and its runs) and that connection, and keeps token and app connections and their projects.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/db test` (integration; needs Postgres per `docs/runbooks/tests-and-e2e.md`) and confirm FAIL.
- [x] **Step 3: Implement** 0060 and 0061 as specified, update the journal, `app.ts`, the sha256 file and the factory. The 0061 delete is a plain SQL statement with no interpolation.
- [x] **Step 4: Run** the db tests; expected PASS. Run `pnpm --filter @agentdesk/db typecheck`.
- [x] **Step 5: Commit** `feat(db): add provider user mappings and delete OAuth connections`.

---

### Task 3: Plugin SDK DirectoryPart (additive)

**Depends on:** none

**Files:**

- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/values.ts`
- Modify: `packages/plugin-sdk/src/index.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Test: `packages/plugin-sdk/test/schemas.test.ts`
- Test: `packages/plugin-sdk/test/testkit.test.ts`

**Interfaces:**

- Consumes: none.
- Produces: `ProviderUser = {providerUserId: string; login: string; displayName: string}` (Zod `ProviderUserSchema`); `DirectoryPart { listUsers(ctx, input: {scope: string; search?: string; limit: number}): Promise<ProviderUser[]>; lookupUser(ctx, input: {ref: string}): Promise<ProviderUser | null> }`; optional `offers.directory` on the manifest and optional `directory` on the plugin definition (IdentityPart and `offers.identity` stay until Task 25; `CONTRACT_VERSION` stays 1.0.0 until Task 25). Testkit check: when a plugin offers `directory`, `listUsers` returns at most `limit` items, every item parses as `ProviderUser`, `lookupUser` of an unknown ref returns `null`.

- [x] **Step 1: Write failing tests** in `schemas.test.ts` (manifest accepts `offers.directory`; `ProviderUser` rejects empty `providerUserId`) and `testkit.test.ts` (a stub plugin with a directory passes; one returning more than `limit` or an item with an empty id fails the check).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-sdk exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** the types, schema, manifest field, exports and testkit check.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugin-sdk): add DirectoryPart`.

---

### Task 4: Core mapping lookups

**Depends on:** Task 2

**Files:**

- Create: `packages/core/src/access/provider-user-mapping.ts`
- Modify: `packages/core/src/access/index.ts`
- Test: `packages/core/test/access/provider-user-mapping.int.test.ts`

**Interfaces:**

- Consumes: `providerUserMappings`, `user`, `withOrg` tx from `@agentdesk/db`.
- Produces (exact):
  - `findProviderUserMapping(tx: OrgTx, connectionId: string, providerUserId: string): Promise<{userId: string; mappingId: string} | null>`
  - `ownerCodeMapping(tx: OrgTx, userId: string, connectionId: string): Promise<{providerUserId: string; label: string} | null>` (oldest by `created_at`, then `id`)
  - `loadRunAuthorSources(tx: OrgTx, input: {ownerUserId: string | null; codeConnectionId: string | null}): Promise<{mapping: {providerUserId: string; label: string} | null; user: {name: string; email: string} | null}>`
  All three run under the caller's `withOrg` and filter by connection id, never by org alone.

- [x] **Step 1: Write failing tests** as `agentdesk_app` with real RLS: lookup finds the mapping on its connection; the same id on another connection or in org B returns `null` (BR-11, BR-17); `ownerCodeMapping` with three mappings returns the oldest and the same on repeat calls; `loadRunAuthorSources` ignores a mapping on a different connection, returns `user` null when `ownerUserId` is null, and returns the owner's name and email.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core exec vitest run test/access/provider-user-mapping.int.test.ts`; expected FAIL.
- [x] **Step 3: Implement** the three functions and export them from `access/index.ts`.
- [x] **Step 4: Run** the test and `pnpm --filter @agentdesk/core typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(core): add provider user mapping lookups`.

---

### Task 5: Intake resolves the run owner from the mapping

**Depends on:** Task 4

**Files:**

- Modify: `packages/core/src/access/run-owner.ts`
- Delete: `packages/core/src/access/linked-user.ts`
- Modify: `packages/core/src/intake/route-reply.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Test: `packages/core/test/access/run-owner.int.test.ts`
- Test: `packages/core/test/access/access.int.test.ts`
- Test: `packages/core/test/intake.int.test.ts`

**Interfaces:**

- Consumes: `findProviderUserMapping` (Task 4); `inboundEvents.authorExternalId`, `.mappedUserId` (Task 2).
- Produces: `resolveRunOwner` keeps its name and result shape; the human branch looks up `(connection of the event side, authorId)`; the decision row stores `author_external_id` and `mapped_user_id` (null when unmapped). `findLinkedUser` is gone.

- [x] **Step 1: Write failing tests first** (rewrite the linked-user cases; AGENTS.md rule 9). Regression BR-18 "a user cannot start a run from a provider account no admin mapped to them" (user has `run:create`, comment from an unmapped account, even when mapped on another provider account) must fail against the linking code. Then: BR-12 mapped member with `run:create` starts a run owned by them (board and PR/MR side); BR-13/BR-14 no mapping, no `authorId`, foreign bot give `ignored_owner_unlinked`; BR-15 mapped viewer gives `ignored_owner_not_permitted`; BR-16 admin on P1 only gets nothing in P2; BR-11 and BR-17 same id on another connection or org is not used; BR-20 the reply text is identical for no mapping, unmappable and no permission; BR-21 mapping deleted or permission lost after the comment is judged at processing time; BR-30 decision row holds `author_external_id` and `mapped_user_id`; BR-36 bot comment with an origin run (linked issue, single active run on the ticket, single active in the project) starts a run owned by the origin owner with `originRunId`, with a spy proving no mapping query and no `authorId` needed; BR-37 no origin, several candidates or ownerless origin gives `ignored_owner_unlinked` and the fixed notice; BR-38 origin owner lost `run:create`; BR-39 origin owner left the org; BR-40 origin only in another project or org; BR-41 an outside commenter whose login equals another connection's bot login has no effect.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core exec vitest run test/access test/intake.int.test.ts`; expected FAIL.
- [x] **Step 3: Implement** the human branch with `findProviderUserMapping` on the event side's connection id (the bot branch code and its order stay untouched; update the doc comment), `route-reply.ts` connection id by event side, decision fields in `process-ticket-event.ts`, and delete `linked-user.ts` with its imports. Never log the commenter's login unescaped; keep `runOwnerLogFields` plus the provider user id.
- [x] **Step 4: Run** the same command and `pnpm --filter @agentdesk/core typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(core): resolve run owner from provider user mapping`.

---

### Task 6: Run author from the run owner only

**Depends on:** Task 4

**Files:**

- Modify: `packages/core/src/run-author.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Test: `packages/core/test/run-author.test.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`
- Test: `apps/worker/test/poll.int.test.ts`

**Interfaces:**

- Consumes: `loadRunAuthorSources` (Task 4); `RunDetails.ownerUserId`, `RunDetails.codeConnectionId`.
- Produces: `resolveRunAuthor(owner: {mapping: {login: string; externalId: string} | null; user: {name: string; email: string} | null}, bot: {name: string; email: string}, code: CommitIdentityResolver): RunAuthor` (no `triggeredBy`, `ticketSide` or trigger fields); `isSafeName` and an email guard beside `isSafeValue`. The worker activity opens `withOrg(db, orgId, ...)`, calls `loadRunAuthorSources` at pod start and on resume, and no longer imports `linkedAccounts`.

- [x] **Step 1: Write failing tests.** `run-author.test.ts` with `it.each`: mapping accepted gives provider identity; several mappings pass the oldest (caller order) and give the same author each call; empty provider name or email falls to the user; unusable user (name `-x`, control characters, 101 chars, email with space or two `@` or leading dash or over 254) falls to the bot; no owner gives the bot; `Zoë O'Brien` with spaces is accepted; a type-level test that the input has no trigger fields (BR-41). `run.activities.int.test.ts` on real Postgres with `withOrg`: mapped, user fallback, bot, a mapping on another connection or org ignored, a code-side comment by an outside human never authors, and a follow-up run (`origin_run_id`, same `owner_user_id`) at pod start and at resume gets the same env as run 1 (BR-33 to BR-35, BR-19). `poll.int.test.ts`: replace `makeLinkedUser` with `makeProviderUserMapping`; a deleted mapping or lost permission between comment and processing starts no run (BR-21).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core exec vitest run test/run-author.test.ts` and `pnpm --filter @agentdesk/worker test`; expected FAIL.
- [x] **Step 3: Implement** the new signature, guards (isSafeValue still guards provider-derived values; email and name only travel as env values), and the worker call sites; keep `RUN_AUTHOR_NAME`/`RUN_AUTHOR_EMAIL` and `authorizedBy` semantics (authorizedBy is the owner's name or bot name).
- [x] **Step 4: Run** both commands plus `pnpm --filter @agentdesk/worker typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(worker): author run commits from the run owner only`.

---

### Task 7: Core provider host exposes the directory

**Depends on:** Task 3

**Files:**

- Modify: `packages/core/src/providers/host.ts`
- Modify: `packages/core/src/providers/registry.ts`
- Modify: `packages/core/src/providers/to-dto.ts`
- Modify: `packages/core/src/providers/testing.ts`
- Modify: `packages/core/src/providers/builtin.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/src/adapters/types.ts`
- Test: `packages/core/test/providers/host.test.ts`
- Test: `packages/core/test/providers/to-dto.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart`, `ProviderUser` (Task 3); `ProviderDto.capabilities.directory` (Task 1).
- Produces: `BoundConnection.directory(): BoundDirectory | null` where `BoundDirectory { listUsers(input: {scope: string; search?: string; limit: number}): Promise<ProviderUser[]>; lookupUser(input: {ref: string}): Promise<ProviderUser | null> }` (credential read through the host, never logged; provider failures map to the existing reauthorization and unavailable errors). `to-dto` sets `capabilities.directory` from the manifest. OAuth config keys and the linked-token error text are removed. Agent call: `directory()` on `BoundConnection` mirrors `board()`/`code()`, the least new surface.

- [x] **Step 1: Write failing tests.** `host.test.ts`: a bound connection whose plugin offers a directory returns it and passes the credential; a plugin without one returns `null`; a refused credential surfaces the reauthorization error and marks the connection revoked as `board()` does. `to-dto.test.ts`: `capabilities.directory` is true only when offered; no OAuth config key in the config schema.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core exec vitest run test/providers`; expected FAIL.
- [x] **Step 3: Implement** with Serena `find_symbol`/`replace_symbol_body` on `createPluginHost`; remove the person-specific `refreshCredential` branch and OAuth config.
- [x] **Step 4: Run** the command and `pnpm --filter @agentdesk/core typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(core): expose the provider directory on bound connections`.

---

### Task 8: GitHub plugin directory

**Depends on:** Task 3

**Files:**

- Create: `plugins/github/src/directory.ts`
- Delete: `plugins/github/src/identity.ts`
- Modify: `plugins/github/src/manifest.ts`
- Modify: `plugins/github/src/index.ts`
- Modify: `plugins/github/src/webhook.ts`
- Modify: `plugins/github/src/board.ts`
- Modify: `plugins/github/src/code.ts`
- Modify: `plugins/github/src/connect.ts`
- Modify: `plugins/github/src/config.ts`
- Modify: `plugins/github/src/client.ts`
- Test: `plugins/github/test/directory.test.ts`
- Delete: `plugins/github/test/identity.test.ts`
- Test: `plugins/github/test/connect.test.ts`
- Test: `plugins/github/test/contract.test.ts`
- Test: `plugins/github/test/webhook.test.ts`
- Test: `plugins/github/test/board.test.ts`
- Test: `plugins/github/test/code.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart`, `ProviderUser` (Task 3).
- Produces: `directory: DirectoryPart` from `plugins/github/src/directory.ts`: `listUsers` returns org members and collaborators of the connection account (at most `limit`), `lookupUser` by login or numeric id returns `null` for ghost id, `type != 'User'` or not found. Manifest offers `directory` and not `identity`; the `person` connect method, OAuth settings and OAuth token refresh are removed (token and GitHub App methods stay).

- [x] **Step 1: Write failing tests** with recorded scrubbed fixtures: `directory.test.ts` (list bounded; bot and app accounts and ghost not returned; lookup by login and by id; search string with quotes and `%` is URL-encoded in the recorded request); `webhook.test.ts`, `board.test.ts`, `code.test.ts` (ghost, bot and app authors have no `authorId`); `connect.test.ts` (only token and app methods; no OAuth config); `contract.test.ts` (testkit directory check).
- [x] **Step 2: Run** `pnpm --filter ./plugins/github exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** the directory with the connection's own reach, omit `authorId` as specified, remove the person and OAuth code. `contractVersion` is bumped in Task 25, not here.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugins): GitHub directory, no OAuth`.

---

### Task 9: GitLab plugin directory

**Depends on:** Task 3

**Files:**

- Create: `plugins/gitlab/src/directory.ts`
- Delete: `plugins/gitlab/src/identity.ts`
- Modify: `plugins/gitlab/src/manifest.ts`
- Modify: `plugins/gitlab/src/index.ts`
- Modify: `plugins/gitlab/src/webhook.ts`
- Modify: `plugins/gitlab/src/board.ts`
- Modify: `plugins/gitlab/src/code.ts`
- Modify: `plugins/gitlab/src/connect.ts`
- Modify: `plugins/gitlab/src/config.ts`
- Test: `plugins/gitlab/test/directory.test.ts`
- Delete: `plugins/gitlab/test/identity.test.ts`
- Test: `plugins/gitlab/test/connect.test.ts`
- Test: `plugins/gitlab/test/contract.test.ts`
- Test: `plugins/gitlab/test/webhook.test.ts`
- Test: `plugins/gitlab/test/board.test.ts`
- Test: `plugins/gitlab/test/code.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart`, `ProviderUser` (Task 3).
- Produces: `directory: DirectoryPart`: `listUsers` returns members of the groups and projects the token reaches (reuse fixture `plugins/gitlab/test/fixtures/project.members.json`), `lookupUser` by username or id, `null` for ghost, bot or blocked users. Manifest offers `directory`, not `identity`; `person` method and OAuth settings removed.

- [x] **Step 1: Write failing tests** as in Task 8 (directory bounded, bot and ghost excluded, encoded search, webhook, board and code omit `authorId` for ghost and bot, connect without OAuth, contract check).
- [x] **Step 2: Run** `pnpm --filter ./plugins/gitlab exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** as in Task 8 for GitLab.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugins): GitLab directory, no OAuth`.

---

### Task 10: Jira plugin directory

**Depends on:** Task 3

**Files:**

- Create: `plugins/jira/src/directory.ts`
- Delete: `plugins/jira/src/identity.ts`
- Modify: `plugins/jira/src/manifest.ts`
- Modify: `plugins/jira/src/index.ts`
- Modify: `plugins/jira/src/webhook.ts`
- Modify: `plugins/jira/src/board.ts`
- Modify: `plugins/jira/src/code.ts`
- Modify: `plugins/jira/src/connect.ts`
- Modify: `plugins/jira/src/config.ts`
- Test: `plugins/jira/test/directory.test.ts`
- Delete: `plugins/jira/test/identity.test.ts`
- Test: `plugins/jira/test/connect.test.ts`
- Test: `plugins/jira/test/contract.test.ts`
- Test: `plugins/jira/test/webhook.test.ts`
- Test: `plugins/jira/test/board.test.ts`
- Test: `plugins/jira/test/code.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart`, `ProviderUser` (Task 3).
- Produces: `directory: DirectoryPart` using Jira user search (`accountType = 'atlassian'` only; apps and customers excluded); `lookupUser` by account id; a missing "Browse users and groups" permission surfaces as the reauthorization error. Jira config schema becomes empty. Manifest offers `directory`, `person` removed.

- [x] **Step 1: Write failing tests** as in Task 8, plus: `accountType != 'atlassian'` author has no `authorId`; a 403 from the user search maps to the reauthorization error.
- [x] **Step 2: Run** `pnpm --filter ./plugins/jira exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** as in Task 8 for Jira.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugins): Jira directory, no OAuth`.

---

### Task 11: Trello plugin directory

**Depends on:** Task 3

**Files:**

- Create: `plugins/trello/src/directory.ts`
- Delete: `plugins/trello/src/identity.ts`
- Modify: `plugins/trello/src/manifest.ts`
- Modify: `plugins/trello/src/index.ts`
- Modify: `plugins/trello/src/webhook.ts`
- Modify: `plugins/trello/src/board.ts`
- Modify: `plugins/trello/src/code.ts`
- Modify: `plugins/trello/src/connect.ts`
- Modify: `plugins/trello/src/config.ts`
- Test: `plugins/trello/test/directory.test.ts`
- Delete: `plugins/trello/test/identity.test.ts`
- Test: `plugins/trello/test/connect.test.ts`
- Test: `plugins/trello/test/contract.test.ts`
- Test: `plugins/trello/test/webhook.test.ts`
- Test: `plugins/trello/test/board.test.ts`
- Test: `plugins/trello/test/code.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart`, `ProviderUser` (Task 3).
- Produces: `directory: DirectoryPart` listing members of the boards the token reaches; `lookupUser` by id or username. Manifest offers `directory`; the `person` method, the fragment authorize flow and `returnsInFragment` are removed. `TRELLO_API_KEY` and `TRELLO_API_SECRET` stay; their doc text says webhook signing and API key fallback.

- [x] **Step 1: Write failing tests** as in Task 8, plus a webhook with a missing member has no `authorId`, and connect no longer exposes a fragment flow.
- [x] **Step 2: Run** `pnpm --filter ./plugins/trello exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** as in Task 8 for Trello.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugins): Trello directory, no OAuth`.

---

### Task 12: Fake plugin directory and dev author id

**Depends on:** Task 3

**Files:**

- Create: `plugins/fake/src/directory.ts`
- Delete: `plugins/fake/src/identity.ts`
- Modify: `plugins/fake/src/manifest.ts`
- Modify: `plugins/fake/src/index.ts`
- Modify: `plugins/fake/src/webhook.ts`
- Modify: `plugins/fake/src/board.ts`
- Modify: `plugins/fake/src/code.ts`
- Modify: `plugins/fake/src/connect.ts`
- Modify: `plugins/fake/src/dev.ts`
- Modify: `plugins/fake/src/fake-board.ts`
- Modify: `plugins/fake/src/store.ts`
- Test: `plugins/fake/test/directory.test.ts`
- Delete: `plugins/fake/test/identity.test.ts`
- Test: `plugins/fake/test/connect.test.ts`
- Test: `plugins/fake/test/contract.test.ts`
- Test: `plugins/fake/test/webhook.test.ts`
- Test: `plugins/fake/test/board.test.ts`
- Test: `plugins/fake/test/code.test.ts`

**Interfaces:**

- Consumes: `DirectoryPart` (Task 3).
- Produces: the fake provider keeps a member list in its store (`{providerUserId, login, displayName, kind: 'user'|'bot'|'app'|'ghost'}`); `directory.listUsers` returns only `kind: 'user'` entries, supports search and `limit`, and honours a dev switch to fail with reauthorization or unavailable; `lookupUser` returns `null` for non-users. The dev comment endpoint accepts an explicit `authorId` (and `authorHandle`); a comment with `kind` bot, app or ghost author carries no `authorId`. Members and search fixtures live under `plugins/fake/test/`.

- [x] **Step 1: Write failing tests**: directory lists only users and bounds at `limit`; search narrows; a forced failure mode returns the reauthorization or unavailable error; the dev endpoint passes `authorId` into the emitted `TicketEvent`; a ghost author gives an event without `authorId`; contract testkit passes.
- [x] **Step 2: Run** `pnpm --filter ./plugins/fake exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** in the store, directory and dev endpoint.
- [x] **Step 4: Run** tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(plugins): fake provider directory and explicit author id`.

---

### Task 13: API user-mappings module and member-removal cleanup

**Depends on:** Task 1, Task 2, Task 7, Task 12

**Files:**

- Create: `apps/api/src/user-mappings/user-mappings.controller.ts`
- Create: `apps/api/src/user-mappings/user-mappings.service.ts`
- Create: `apps/api/src/user-mappings/user-mappings.module.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/api/src/access/route-entry.ts`
- Modify: `apps/api/src/members/members.service.ts`
- Test: `apps/api/test/user-mappings.int.test.ts`
- Test: `apps/api/test/members.int.test.ts`
- Test: `apps/api/test/webhooks.int.test.ts`

**Interfaces:**

- Consumes: routes, `routeAccess`, DTOs (Task 1); `providerUserMappings` and factory (Task 2); `BoundConnection.directory()` (Task 7); fake provider (Task 12).
- Produces: `UserMappingsService.list(orgId, connectionId, {page, pageSize})`, `.create(orgId, actor, connectionId, body)`, `.remove(orgId, connectionId, mappingId)`, `.providerUsers(orgId, connectionId, {search?})`. Create checks, in order: permission, connection in org (404), the better-auth `member` row for `(org, userId)` (422 `user_not_member`), `lookupUser` re-verify (422 `provider_user_unmappable` or `provider_user_not_found`; label = returned login), insert (409 `already_mapped` on the unique violation). `MembersService.remove` deletes the user's mappings in the same transaction.

- [x] **Step 1: Write failing tests** through the real guard and RLS (never mocked): list, create (201 with server-set label, request body has no label), delete (204); 403 for member and viewer on all four routes; 403 for a project-only admin (BR-9); 404 for another org's connection and for a mapping of another org or another connection (BR-10); duplicate gives 409 `already_mapped` and one row, with a concurrent-create case (one 201, one 409); non-member and unknown user give the same 422 `user_not_member`; a user removed from the org before save gives 422; typed ghost id gives 422 `provider_user_unmappable`; unknown login gives 422 `provider_user_not_found`; refused credential gives 409 `provider-reauthorization-required`, unavailable gives 503; `provider-users` bounded to 50, search with quotes and `%` is encoded and listed; audit rows for create and delete hold actor, action, provider user id and mapped user and no secret (BR-29). `members.int.test.ts`: removing a member deletes their mappings in the same transaction (BR-7), rollback keeps both. `webhooks.int.test.ts`: an invalid signature runs no mapping query (query spy, BR-22).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api exec vitest run test/user-mappings.int.test.ts test/members.int.test.ts test/webhooks.int.test.ts`; expected FAIL.
- [x] **Step 3: Implement** the module mirroring `members/`, register it in `app.module.ts`, add the four `route-entry.ts` entries so each runs through `checkTenantAccess`, and add the delete to `MembersService.remove`.
- [x] **Step 4: Run** the command and `pnpm --filter @agentdesk/api typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(api): add provider user mapping routes`.

---

### Task 14: API removes account linking and OAuth connect

**Depends on:** Task 13, Task 1

**Files:**

- Delete: `apps/api/src/linked-accounts/` (controller, service, module, link-state, link-state test)
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/api/src/access/route-entry.ts`
- Modify: `apps/api/src/auth/dev-login.controller.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/connections/connections.controller.ts`
- Modify: `apps/api/src/audit/` (describe labels only if needed)
- Delete: `apps/api/test/linked-accounts.int.test.ts`
- Test: `apps/api/test/user-mappings.int.test.ts`
- Test: `apps/api/test/projects.int.test.ts`

**Interfaces:**

- Consumes: `ProjectDto.boardConnectionMissing`/`codeConnectionMissing` (Task 1); the `user-mappings` module (Task 13) for shared `app.module.ts` and `route-entry.ts` edits.
- Produces: `ProjectDto` sets `boardConnectionMissing`/`codeConnectionMissing` true when that side's connection id is null because 0061 deleted it (and the legacy link flags are no longer computed); the link and `connections.complete` routes and the `person` connect branch no longer exist.

- [x] **Step 1: Write failing tests.** `user-mappings.int.test.ts` (BR-24): `GET /api/me/linked-accounts`, `POST .../:provider/start`, `GET` and `POST .../callback`, `DELETE .../:linkedAccountId` and `POST` of `connections.complete` all answer 404. `projects.int.test.ts` (BR-27): a project whose connection was deleted by 0061 returns `boardConnectionMissing: true` (or code side) and the other side false; a token-connection project returns both false.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api exec vitest run test/user-mappings.int.test.ts test/projects.int.test.ts`; expected FAIL.
- [x] **Step 3: Implement** the removals and the flags; confirm Better-auth `/link-social` and `/unlink-account` and the `auth/allowed-paths` file are untouched (edit it only if it lists link routes).
- [x] **Step 4: Run** `pnpm --filter @agentdesk/api test` and typecheck; expected PASS.
- [x] **Step 5: Commit** `refactor(api): remove account linking and OAuth connect`.

---

### Task 15: Storybook A: provider users components, screen and mocks

**Depends on:** Task 1

**Files:**

- Create: `apps/web/src/components/ProviderUserPicker.tsx`
- Create: `apps/web/src/components/ProviderUserPicker.module.css`
- Create: `apps/web/src/components/ProviderUserPicker.stories.tsx`
- Create: `apps/web/src/components/ProviderUserPicker.test.tsx`
- Create: `apps/web/src/components/ProviderUserMappingRow.tsx`
- Create: `apps/web/src/components/ProviderUserMappingRow.module.css`
- Create: `apps/web/src/components/ProviderUserMappingRow.stories.tsx`
- Create: `apps/web/src/components/ProviderUserMappingRow.test.tsx`
- Create: `apps/web/src/components/AddMappingDialog.tsx`
- Create: `apps/web/src/components/AddMappingDialog.module.css`
- Create: `apps/web/src/components/AddMappingDialog.stories.tsx`
- Create: `apps/web/src/components/AddMappingDialog.test.tsx`
- Modify: `apps/web/src/components/MemberPicker.tsx`
- Modify: `apps/web/src/components/MemberPicker.test.tsx`
- Modify: `apps/web/src/components/MemberPicker.stories.tsx`
- Create: `apps/web/src/screens/ProviderUsers.tsx`
- Create: `apps/web/src/screens/providerUsers.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Create: `apps/web/src/mocks/dto/userMappings.ts`
- Modify: `apps/web/canvas.json`
- Modify: `apps/web/scripts/parity.mjs`

**Interfaces:**

- Consumes: `UserMappingDto`, `CreateUserMappingRequest`, `ProviderUserDto` (Task 1) through `@agentdesk/contracts/client`.
- Produces (presentational, props only; data wiring is Task 17): `ProviderUsers({state, provider, org, mappings, page, canCreate, canDelete, onAdd, onRemove, onRetry})`; `AddMappingDialog({provider, providerUsers, members, ...states})` with the states idle, list loading, searching, list error with Retry, no matches, typed lookup in flight, field errors, saving, form error, reauthorization; `ProviderUserPicker` generalises `MemberPicker` by option shape (Agent call: reuse, not a copy); `ProviderUserMappingRow`; contract-parsed fixtures and MSW handlers for the four mapping routes (list, create with the 409 and 422 codes, delete, provider-users with 503 and 409 modes).
- Stories (registered together in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs`, matching the prototype boards named in the spec "Prototype" list): `ProviderUsers`, `ProviderUsersLoading`, `ProviderUsersEmpty`, `ProviderUsersError`, `ProviderUsersForbidden`, `ProviderUsersPaged`, `ProviderUsersReadOnly`, `ProviderUsersNotWorking`, `ProviderUsersMapped`, `ProviderUsersPhone`, `ProviderUsersRemoveConfirm`, `ProviderUsersRemoving`, `ProviderUsersRemoveError`, `ProviderUsersAdd`, `ProviderUsersAddLoading`, `ProviderUsersAddSearch`, `ProviderUsersAddMember`, `ProviderUsersAddNoMatch`, `ProviderUsersAddUnmappable`, `ProviderUsersAddListError`, `ProviderUsersAddReauth`, `ProviderUsersAddTyped`, `ProviderUsersAddNotFound`, `ProviderUsersAddFieldErrors`, `ProviderUsersAddAlreadyMapped`, `ProviderUsersAddSaving`, `ProviderUsersAddFormError`.

- [x] **Step 1: Write failing component tests**: `AddMappingDialog` shows "Choose a <Provider> user." and "Choose an Agent Desk user." on empty save (BR-5, TC-5.1); a 256-char typed id shows a field error and 255 does not (TC-5.3); "That <Provider> user is already mapped to Dana Lee." (BR-3); list error shows "<Provider> could not be reached. Try again." with Retry and the typed fallback stays usable (BR-31); reauthorization banner text; unmappable option has `aria-disabled` and the reason as text; saving makes fields read only and the dialog not closable; focus returns to "Add mapping". Row test: `@login`, `id <providerUserId>`, name and email, Remove busy state. Picker test: arrow keys, Escape, `aria-activedescendant`, 8 visible rows.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec vitest run src/components src/screens`; expected FAIL.
- [x] **Step 3: Implement** components, screen, fixtures, handlers, and register every board in the three registry files together. Tokens only; loading, empty and error states per the spec.
- [x] **Step 4: Run** the tests, `pnpm --filter @agentdesk/web typecheck`, and the Storybook parity script per `docs/runbooks/tests-and-e2e.md`; expected PASS.
- [x] **Step 5: Commit** `feat(web): provider users components, stories and mocks`.

---

### Task 16: Storybook B: notices, connection row, profile and desk states

**Depends on:** Task 15, Task 1

**Files:**

- Modify: `apps/web/src/components/ProjectNotices.tsx`
- Modify: `apps/web/src/components/ProjectNotices.stories.tsx`
- Modify: `apps/web/src/components/ProjectNotices.test.tsx`
- Modify: `apps/web/src/components/ConnectionRow.tsx`
- Modify: `apps/web/src/components/ConnectionRow.stories.tsx`
- Modify: `apps/web/src/components/ConnectionRow.test.tsx`
- Modify: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/screens/profile.stories.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/canvas.json`
- Modify: `apps/web/scripts/parity.mjs`

**Interfaces:**

- Consumes: Task 15 registry entries; `ProjectDto.boardConnectionMissing`/`codeConnectionMissing` (Task 1).
- Produces: `ProjectNotices` notice kind `missing` (tone `warn`, warning icon, `live="polite"`, title "<Provider> is not connected", body "This project's <board|repository> connection was removed. Runs cannot start from it until an admin connects <Provider> again.", button "Open Connections" via `connectionsHref` only when the caller can manage connections); the `link` notice is dropped from the stories; `ConnectionRow` menu action "Provider users" for a `working` connection (prop `onProviderUsers`, shown with read permission) and "Reconnect" for one that needs it; Profile story with sign-in methods only (`ProfileSignInOnly`); Desk Board row "No connection" / "Not connected" with "Open Connect" (`DeskAgentConnectionMissing`); MSW scenario `project-connection-missing`; boards `RunsConnectionMissing`, `RunsConnectionMissingMember`, `DeskAgentConnectionMissing`, `OrgConnectionsRowMenuProviderUsers`, `ProfileSignInOnly` registered in `canvas.json`, `storyIds.ts`, `parity.mjs`.

- [x] **Step 1: Write failing tests**: `ProjectNotices` renders `missing` with the exact title and body and a button only for managers (TC-27.1, TC-27.2); `ConnectionRow` shows "Provider users" for a working connection and not for a lower role or a needs-reconnect row.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec vitest run src/components/ProjectNotices.test.tsx src/components/ConnectionRow.test.tsx`; expected FAIL.
- [x] **Step 3: Implement** the component changes, stories, scenario and registrations.
- [x] **Step 4: Run** the tests, typecheck and the parity script; expected PASS.
- [x] **Step 5: Commit** `feat(web): connection missing notice and provider users menu stories`.

---

### Task 17: Provider users page wiring

**Depends on:** Task 15, Task 16, Task 1

**Files:**

- Create: `apps/web/src/app/routes/o.$org.settings.connections.$connection.people.tsx`
- Create: `apps/web/src/app/routes/o.$org.settings.connections.$connection.people.test.tsx`
- Create: `apps/web/src/features/connections/userMappings.queries.ts`
- Create: `apps/web/src/features/connections/userMappings.mutations.ts`
- Modify: `apps/web/src/features/audit/describeAction.ts`
- Modify: `apps/web/src/screens/OrgConnections.tsx`
- Test: `apps/web/src/features/audit/describeAction.test.ts`

**Interfaces:**

- Consumes: screens and components (Task 15); `ConnectionRow.onProviderUsers` (Task 16); routes (Task 1).
- Produces: page route with chrome `{ mode: 'standard', scope: 'org', item: 'connections' }`, guard `requirePermission(queryClient, org, 'connection-user-mapping:read')`; queries `['org', org, 'connections', id, 'user-mappings']` (paged `?page=N`, `usePageSize`) and `['org', org, 'connections', id, 'provider-users', search]` (debounced, short `gcTime`); create and delete mutations (not optimistic) invalidate the mappings and audit lists; 409 `already_mapped` reads the name from the cached list; DELETE 404 closes the dialog and refetches; audit phrases for mapping created and deleted, legacy `me.link`/`me.unlink` phrases stay.

- [x] **Step 1: Write failing route tests**: a holder of read only sees the list with no Add or Remove (BR-8); no permission shows "You don't have access" (BR-8); empty state "No provider users mapped yet" with Add mapping for managers only (BR-32); create success toast "Mapped @dana-gh to Dana Lee."; error mapping per code (422 `user_not_member`, `provider_user_unmappable`, `provider_user_not_found`, 409 reauthorization, 503); delete 404 closes and refetches; connection 404 shows the page error state. `describeAction.test.ts`: phrases for created and deleted.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec vitest run src/app/routes src/features/audit`; expected FAIL.
- [x] **Step 3: Implement** the route, queries, mutations, audit phrases and the `OrgConnections` menu wiring; form validation comes from the contracts Zod create schema.
- [x] **Step 4: Run** the tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `feat(web): provider users page`.

---

### Task 18: Web removes linked accounts

**Depends on:** Task 16

**Files:**

- Modify: `apps/web/src/app/routes/profile.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/app/routes/runs.$run.tsx`
- Modify: `apps/web/src/screens/Profile.tsx`
- Modify: `apps/web/src/features/providerReturn/` (drop kind `link`)
- Modify: `apps/web/src/features/projects/map.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Delete: `apps/web/src/features/profile/linkReturn.ts`
- Delete: `apps/web/src/features/profile/linkReturn.test.ts`
- Delete: `apps/web/src/components/LinkedAccountGroup.tsx` (and its stories, tests, css)
- Delete: `apps/web/src/components/LinkedAccountRow.tsx` (and its stories, tests, css)
- Delete: `apps/web/src/mocks/dto/linkedAccounts.ts`
- Modify: `apps/web/src/mocks/dto/providers.ts`
- Modify: `apps/web/src/mocks/msw/profile.ts`

**Interfaces:**

- Consumes: Task 16 `ProjectNotices` `missing` notice and Profile story.
- Produces: Profile shows "Sign-in methods" only (`addFailed`/`removeFailed` banners stay; `linked`, `already_yours`, `linked_to_other` and the unlink dialog go); project runs index and run detail render the `missing` notice from `boardConnectionMissing`/`codeConnectionMissing` and no "Link your account" banner; `provider-return.$kind.$provider` kind `link` falls to the not-found page; mock provider DTOs offer token methods only.

- [x] **Step 1: Write failing tests**: Profile has no linked-accounts section or Link and Unlink action (BR-23); project runs index, run list and run detail show no link banner, and show the `missing` notice when the flag is true (BR-27, TC-27.4 absent otherwise); `provider-return/link/<provider>` renders not found; the GitHub App install return still works; mock provider connect options contain no OAuth method (BR-28).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec vitest run src/app src/features src/screens`; expected FAIL.
- [x] **Step 3: Implement** the removals and the `missing` wiring; delete components together with their stories and tests.
- [x] **Step 4: Run** the tests and typecheck; expected PASS.
- [x] **Step 5: Commit** `refactor(web): remove linked accounts UI`.

---

### Task 19: Mock e2e for the Provider users screen

**Depends on:** Task 17

**Files:**

- Create: `apps/web/e2e/mock/user-mappings.spec.ts`

**Interfaces:**

- Consumes: the page (Task 17) and MSW handlers (Task 15).
- Produces: the mock e2e for BR-1, BR-2, BR-3, BR-5, BR-6, BR-8, BR-31, BR-32.

- [x] **Step 1: Write the spec** with these cases: TC-1.1, TC-1.2 (add and list); TC-2.1, TC-2.2, TC-2.3 (picker, typed lookup, request body has no label); TC-3.1, TC-3.2 (duplicate, then a second id for one user); TC-5.1, TC-5.2, TC-5.3 (empty, `user_not_member`, 255 vs 256); TC-6.1, TC-6.2 (remove, cancel; TC-6.3 is local, Task 23); TC-8.1, TC-8.2 (lower role has no menu action and gets the no-access page; admin sees the page); TC-31.1 to TC-31.4 (503 with Retry, typed fallback, retry succeeds, reauthorization banner); TC-32.1, TC-32.2 (empty state, read-only without Add). Not e2e (proved elsewhere per the spec): BR-4, BR-7, BR-10, BR-11 and the other `—` rows.
- [x] **Step 2: Run** the targeted spec only: `pnpm --filter @agentdesk/web exec playwright test --config <mock config per docs/runbooks/tests-and-e2e.md §3a> e2e/mock/user-mappings.spec.ts`; fix the app or spec until it passes (never weaken an assertion).
- [x] **Step 3: Commit** `test(web): mock e2e for provider users`.

---

### Task 20: Mock e2e for profile, connection missing and connect form

**Depends on:** Task 18

**Files:**

- Modify: `apps/web/e2e/mock/profile.spec.ts`
- Modify: `apps/web/e2e/mock/provider-return.spec.ts`
- Modify: `apps/web/e2e/mock/account-menu.spec.ts`
- Create: `apps/web/e2e/mock/connection-missing.spec.ts`
- Create: `apps/web/e2e/mock/connect-methods.spec.ts`

**Interfaces:**

- Consumes: scenario `project-connection-missing` (Task 16); the removals (Task 18).
- Produces: mock e2e for BR-23, BR-25 (account menu part), BR-27, BR-28.

- [x] **Step 1: Write and update specs**: TC-23.1 and TC-23.2 (Profile sign-in methods only; no link banner on runs index, run list, run detail); `provider-return` link URL is not found; `account-menu.spec.ts` still passes with sign-in methods; TC-27.1 to TC-27.4 (admin sees "Open Connections", member does not, Desk Board row "No connection", token project shows no notice); TC-28.1 (connect form for GitHub, GitLab, Jira and Trello shows token methods, GitHub App install, no OAuth button).
- [x] **Step 2: Run** only these specs per `docs/runbooks/tests-and-e2e.md §3a`; expected PASS.
- [x] **Step 3: Commit** `test(web): mock e2e for sign-in only profile and connection missing`.

---

### Task 21: Local e2e harness

**Depends on:** Task 5, Task 6, Task 12, Task 13

**Files:**

- Modify: `scripts/e2e-local.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `apps/web/e2e/local/rbac-cast.ts`

**Interfaces:**

- Consumes: the mapping API (Task 13) and fake dev endpoint with `authorId` (Task 12).
- Produces: helpers `mapProviderUser(request, {connectionId, providerUserId, login, userId})`, `postFakeComment(request, {side, ticketRef, authorId, authorHandle, body})`, `postBotComment(...)`, `readIdentityLine(runId): Promise<{name: string; email: string}>` (reads `agentdesk: git identity` from the fake pod log); `rbac-cast.ts` seeds one mapped account per cast role (`admin`, `member`, `viewer`, a project-only admin) instead of link rows; `e2e-local.ts` seeds mappings instead of links. Unique random provider ids per spec.

- [x] **Step 1: Write a failing smoke check** in `scripts/e2e-local.ts` seed: after seeding, the list route returns the cast mappings (assertion via the helper), and `scripts/` typecheck fails until the helpers exist.
- [x] **Step 2: Run** `pnpm typecheck`; expected FAIL.
- [x] **Step 3: Implement** helpers, cast seeding and the seed script; remove link seeding.
- [x] **Step 4: Run** `pnpm typecheck` and `devbox run e2e-local` harness boot only (stack up; one existing spec, `apps/web/e2e/local/org-members.spec.ts`); expected PASS.
- [x] **Step 5: Commit** `test(web): local e2e harness for provider user mappings`.

---

### Task 22: Local e2e for run triggers

**Depends on:** Task 21

**Files:**

- Modify: `apps/web/e2e/local/rbac-triggers.spec.ts`
- Modify: `apps/web/e2e/local/intake-linked.spec.ts`
- Modify: `apps/web/e2e/local/mixed-project.spec.ts`
- Modify: `apps/web/e2e/local/rbac-ownership.spec.ts`
- Modify: `apps/web/e2e/local/run.spec.ts`

**Interfaces:**

- Consumes: Task 21 helpers.
- Produces: local e2e for BR-12, BR-13, BR-15, BR-18, BR-19 (identity part).

- [x] **Step 1: Write failing specs first** (BR-18 regression first, red against the linking code before Task 5 and green now): TC-12.1, TC-12.2 (board and MR comment by a mapped member starts a run owned by them; the run is owned by the mapped user; the inbound events list does not show the provider user id or mapped user, see BR-30); TC-13.1, TC-13.2 (unmapped, and mapped-without-permission, give identical replies or none); TC-15.1, TC-15.2, TC-15.3 (viewer and member role refused, permitted user runs); TC-18.1, TC-18.2 (other account with no mapping starts nothing; own mapped account still runs); TC-19.1 to TC-19.4 (identity line: mapped provider identity, Agent Desk name and email, bot, outside MR commenter never the author). Rename `intake-linked.spec.ts` content for mappings but keep its filename; update `run.spec.ts` for the identity line without link seeding.
- [x] **Step 2: Run** only these specs with the stack up (`docs/runbooks/tests-and-e2e.md §3a`, targeted local Playwright); fix the code, never the assertion; expected PASS.
- [x] **Step 3: Commit** `test(web): local e2e for mapped run triggers`.

---

### Task 23: Local e2e for mapping management and the follow-up scenario

**Depends on:** Task 21, Task 18

**Files:**

- Create: `apps/web/e2e/local/user-mappings.spec.ts`
- Create: `apps/web/e2e/local/run-author.spec.ts`
- Delete: `apps/web/e2e/local/profile-links.spec.ts`

**Interfaces:**

- Consumes: Task 21 helpers; the Profile change (Task 18).
- Produces: local e2e for BR-6 (TC-6.3), BR-8 and BR-9 (TC-9.1, TC-9.2), BR-25, BR-34.

- [x] **Step 1: Write the specs**: `user-mappings.spec.ts` TC-6.3 (delete the mapping, a new comment starts no run, run R keeps owner M), TC-9.1 (project-only admin sees the no-access page), TC-9.2 (GET, POST, DELETE answer 403), and a lower-role case proving the role cannot list or create (AGENTS.md role-based e2e); BR-25 TC-25.1 and TC-25.2 run the existing GitHub and OIDC sign-in specs as regression and assert Profile lists the sign-in methods (no new sign-in code). `run-author.spec.ts`: TC-34.1 (A mapped on a board and a code connection comments on the board, run 1 shows the code identity; the bot comments on the MR, run 2 is owned by A with `originRunId` = run 1 and the same identity) and TC-34.2 (A without a code mapping: both runs show A's Agent Desk name and email). Delete `profile-links.spec.ts`.
- [x] **Step 2: Run** only these specs and the two sign-in specs with the stack up; expected PASS. The fake pod runs no git; the real commit is proved in Task 6.
- [x] **Step 3: Commit** `test(web): local e2e for mapping management and run author`.

---

### Task 24: Drop linked_accounts

**Depends on:** Task 5, Task 6, Task 14, Task 21

**Files:**

- Create: `packages/db/migrations/0062_drop_linked_accounts.sql`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/auth.ts`
- Modify: `packages/db/test/applied-migrations.sha256`
- Delete: `packages/db/test/linked-accounts.int.test.ts`
- Test: `packages/db/test/migrate.int.test.ts`
- Test: `packages/db/test/rls.int.test.ts`
- Test: `packages/db/test/functions.int.test.ts`

**Interfaces:**

- Consumes: no remaining reader of `linkedAccounts` (Tasks 5, 6, 14, 21).
- Produces: `linked_accounts` no longer exists; `agentdesk_app` has no grant on it; the `linkedAccounts` Drizzle export is gone.

- [x] **Step 1: Write failing tests** in `migrate.int.test.ts` (BR-26): with seeded `linked_accounts` rows, 0062 drops the table, copies nothing into `provider_user_mappings`, and keeps earlier runs and their owners; `rls.int.test.ts` and `functions.int.test.ts` no longer reference the table and assert the app role cannot select it.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/db test`; expected FAIL.
- [x] **Step 3: Implement** 0062, schema removal, journal and sha256; confirm `pnpm typecheck` repo-wide has no `linkedAccounts` reference left.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/db test` and `pnpm typecheck`; expected PASS.
- [x] **Step 5: Commit** `feat(db): drop linked_accounts`.

---

### Task 25: Remove old contracts and IdentityPart, contract 2.0.0

**Depends on:** Task 14, Task 18, Task 7, Task 8, Task 9, Task 10, Task 11, Task 12, Task 24

**Files:**

- Delete: `packages/contracts/src/schemas/linked-accounts.ts`
- Delete: `packages/contracts/src/schemas/linked-accounts.test.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `packages/contracts/src/schemas/providers.ts`
- Modify: `packages/contracts/src/schemas/connections.ts`
- Test: `packages/contracts/src/routes.test.ts`
- Test: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Test: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `plugins/github/src/manifest.ts`
- Modify: `plugins/gitlab/src/manifest.ts`
- Modify: `plugins/jira/src/manifest.ts`
- Modify: `plugins/trello/src/manifest.ts`
- Modify: `plugins/fake/src/manifest.ts`

**Interfaces:**

- Consumes: no remaining user of the removed names.
- Produces: removed `routes.me.linkedAccounts/startLink/completeLink/unlink`, `routes.connections.complete`, the linked-accounts schemas, `ProjectDto.boardLinkRequired/codeLinkRequired`, the fragment-return request, `capabilities.identity`, `IdentityPart`, `offers.identity`; `CONTRACT_VERSION` 2.0.0 and every plugin manifest `contractVersion` 2.0.0.

- [x] **Step 1: Write failing tests**: `routes.test.ts` and `route-access.test.ts` no longer contain the removed routes and every remaining route still has an entry; `schemas.test.ts` rejects a manifest that offers `identity` and accepts `contractVersion` 2.0.0.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts exec vitest run` and `pnpm --filter @agentdesk/plugin-sdk exec vitest run`; expected FAIL.
- [x] **Step 3: Implement** the removals and the version bump, then run `pnpm typecheck` repo-wide to confirm nothing references a removed name.
- [x] **Step 4: Run** `pnpm typecheck` and `pnpm test` for the touched packages and the five plugins; expected PASS.
- [x] **Step 5: Commit** `refactor(contracts): remove account linking contracts and IdentityPart`.

---

### Task 26: ADR 0050, runbooks and env docs

**Depends on:** none

**Files:**

- Create: `docs/adr/0050-provider-user-mapping-replaces-account-linking.md`
- Modify: `docs/adr/0034-bot-trigger-owner-from-linked-issue.md`
- Modify: `docs/adr/0047-multi-provider-projects-and-linked-accounts.md`
- Modify: `docs/adr/0045-plugin-sdk-contract.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md`
- Modify: `docs/conventions/database.md`
- Modify: `docs/runbooks/connect-gitlab.md`
- Modify: `docs/runbooks/connect-jira.md`
- Modify: `docs/runbooks/connect-trello.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/runbooks/local-dev.md`
- Modify: `.env.example`

**Interfaces:**

- Consumes: none (text only).
- Produces: ADR 0050 amending 0034 (the header note text given in the spec "Other decisions"), 0047 (linked-account bullets and the `linked_accounts` exception) and 0045 (IdentityPart to DirectoryPart, contract 2.0.0), with the privacy note that the owner's email appears in a commit and the residual ADR-0034 limits; the superseded lines in the 2026-12-04 spec (BR-13, BR-14, BR-18 to BR-22, BR-24, BR-36, BR-43, BR-44) marked superseded by 0050; `database.md` §2 sentence about `linked_accounts` removed; runbooks and `.env.example` drop the GitHub, GitLab and Jira client id and secret and keep `TRELLO_API_KEY` and `TRELLO_API_SECRET`, with the "map provider users" admin step added.

- [x] **Step 1: Write ADR 0050** and edit the three ADR headers and the README index.
- [x] **Step 2: Edit** the stale spec lines, `database.md` §2, the five runbooks and `.env.example`.
- [x] **Step 3: Run** `devbox run fix` and the docs link check if the repo has one (`pnpm lint`); expected clean.
- [x] **Step 4: Commit** `docs: ADR 0050 provider user mapping replaces account linking`.
