<!-- dev-plan: kind=spec id=provider-user-mapping rev=2 hash=0f6f5f35878b source=issue#440 -->
# Provider-user mapping design

Status: draft. Sensitive paths: migrations (create table and permission seed, delete OAuth connections, drop `linked_accounts`), RLS/`withOrg` (new org table), auth (link routes and link state removed; sign-in untouched), webhooks and intake (run owner resolution, bot follow-up), run Job (commit author).
Source: issue #440

## Summary

Account linking lets a person link a provider account that is not theirs, so a comment from that account starts a run with the linked user's permissions. Provider OAuth apps also make project setup hard. This change removes account linking and every provider OAuth app (sign-in by GitHub and custom OIDC stays). An org admin instead maps a stable provider user id to an Agent Desk user, per connection. At run-trigger time the comment author's provider user id is looked up in that mapping, and the mapped user must hold `run:create` in the project. No mapping, an unmappable author or a missing permission means no run starts. The desk's own bot still starts follow-up runs owned by the origin run's owner (ADR-0034, `run:create` rechecked). Commits are authored from the run owner only, never from the comment author.

## Business rules

Confirmed by the human at planning time.

### Goal

Remove spoofable account linking and all provider OAuth apps. Identify who triggered a run by an admin-managed mapping (connection, provider user id) to an Agent Desk user, then check RBAC for that user. Fail closed, and never reveal to a commenter whether a mapping exists.

### Actors

| Actor | May do |
| ----- | ------ |
| Org admin (and owner) | Creates, lists and deletes mappings on a connection; picks provider users from the connection's member list or a typed id or login (org-level `connection-user-mapping:read`, `:create`, `:delete`, `any`). |
| Org member or viewer without the permission | Cannot see or manage mappings; a comment from their mapped account starts no run without `run:create`. |
| Mapped member with `run:create` on project P | A comment from their mapped provider account on P's board or repo starts a run owned by them; the run's commits show their identity. |
| The desk's own bot | A comment by the desk's bot login on a merge or pull request opened by an earlier run starts a follow-up run owned by that run's owner (origin run), if that owner still holds `run:create`. It needs and has no mapping. |
| Commenter (outside party) | Any provider account; a comment starts nothing unless mapped and permitted; the reply is generic or nothing. |
| Person on Profile | No longer sees or manages linked accounts; sign-in methods stay. |

### Rules

Surface: UI (the "Provider users" admin screen per connection is the outermost surface, backed by the mapping routes). Trigger outcomes show on the ticket and in the inbound events list. Removed link routes return 404.

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | happy-path | When an org admin opens a connection's "Provider users" page, picks a provider user plus an org member and saves, the page lists that mapping with the provider user label and id and the member's name. |
| BR-2 | happy-path | When the picker opens, the admin sees the connection's members, searchable; where the provider allows it, the admin can instead type a login or id and look it up before saving. The create request carries no label; the label is set server-side (Agent call). |
| BR-3 | validation | When the admin saves a provider user already mapped on this connection, the page shows "already mapped to <name>" and adds no row. |
| BR-4 | validation | When the admin picks or types a bot, app account, deleted or ghost user, or an id that cannot be resolved, the save is refused with a reason and no mapping is created (such entries show disabled in the list). |
| BR-5 | validation | When the admin submits an empty id, or a user who is not an org member, the form shows a field error and creates nothing. |
| BR-6 | happy-path | When the admin removes a mapping and confirms, the row disappears and comments from that provider account start no run from then on; existing runs keep their owner. |
| BR-7 | state-transition | When a mapped member is removed from the org, their mappings are deleted in the same transaction and disappear from the list; comments from their provider accounts start no run. |
| BR-8 | permission | When a member without the mapping permission opens the Provider users page or URL, they see the standard no-access page, and the API answers 403 to list, create and delete. |
| BR-9 | permission | When a project-only admin (grant on one project, no org grant) opens the page or calls the routes, they are refused 403. |
| BR-10 | tenancy | When an admin of org A requests a connection or mapping of org B, the answer is 404 with no hint it exists. |
| BR-11 | tenancy | When the same provider user id is mapped in org B or on another connection, a comment on org A's connection does not use it and no run starts. |
| BR-12 | happy-path | When a mapped member with `run:create` on project P comments a command on P's board, or on its pull or merge request, a run starts with that member as owner. |
| BR-13 | permission | When the author has no mapping on the event's connection, no run starts and the commenter sees no sign of whether a mapping exists. |
| BR-14 | permission | When the author is a deleted or ghost user, an app account, or a human with no author id, no run starts. A bot-authored trigger is judged by BR-36 to BR-39, not by this rule. |
| BR-15 | permission | When the mapped member lacks `run:create` on that project (viewer or member role), no run starts. |
| BR-16 | permission | When the mapped member is admin on project P1 only and comments on P2's board, no run starts in P2. |
| BR-17 | tenancy | When a commenter has a mapping only in another organization, no run and no cross-tenant data result. |
| BR-18 | regression | When an unmapped user comments from someone else's GitLab or Trello account, no run starts, even if the user is mapped on another provider account. |
| BR-19 | happy-path | When a run starts (from a mapped human comment or a bot follow-up), its commits are authored from the run owner only, never from the comment author: the owner's mapped provider user info on the repo connection, else the owner's Agent Desk name and email, else the bot (BR-33 to BR-35). |
| BR-20 | side-effect | When a trigger is refused (no mapping, unmappable, no permission), the commenter gets a fixed generic message or nothing, the same in every refusal case. |
| BR-21 | edge | When the mapping is deleted, or the member loses `run:create`, between the comment and its processing, it is judged at processing time and no run starts. |
| BR-22 | permission | When a webhook arrives with an invalid signature, no run starts and no mapping is consulted. |
| BR-23 | conditional-display | When a person opens Profile, they see sign-in methods only: no linked-accounts section, no Link or Unlink action; project pages show no "link your account" notice. |
| BR-24 | compatibility | When a request hits an old link or unlink route (`/api/me/linked-accounts...`), the answer is 404. |
| BR-25 | compatibility | When a person signs in with GitHub or the custom OIDC provider, sign-in works as before and Profile still lists and manages sign-in methods. |
| BR-26 | compatibility | After the update, people who had linked accounts have no mapping and start no run from comments until an admin maps them; their earlier runs stay as they were. |
| BR-27 | compatibility | After the update, connections made through a provider OAuth app are gone; a project that used one has no working connection and starts no run from it until an admin connects it with a token or the GitHub App. |
| BR-28 | conditional-display | When an admin connects a provider, the connect form offers only token-based methods (and the GitHub App install); no provider OAuth button appears. |
| BR-29 | audit | When an admin creates or deletes a mapping, the audit log shows who did it, the action, the provider user id and mapped user, with no secret. |
| BR-30 | audit | Every allow or deny decision stores the provider user id and the mapped user (null when unmapped). The inbound events list shows neither (a project viewer can read it; the mapping is admin-only data); an allowed comment shows as its run, owned by the mapped user. |
| BR-31 | conditional-display | When the member list cannot be fetched (credential refused, provider limit), the picker shows an error with Retry, and the typed fallback still works where the provider allows it. |
| BR-32 | conditional-display | When a connection has no mappings, the page shows an empty state saying comments from unmapped accounts start no run, with Add mapping for admins. |
| BR-33 | happy-path | When the run owner has one or more mappings on the project's code (repo) connection, the commits are authored with that mapped provider user's name and email, whether the first comment was on the board or the code host. With several mappings the oldest by creation is used, the same for every run of that owner. |
| BR-34 | scenario | When user A (mapped on Trello and GitLab) comments on a Trello ticket, a run starts and its commits show A's GitLab user info; then the bot comments on the merge request that run opened, a follow-up run starts owned by A, and its commits to that merge request show A's GitLab user info as well. |
| BR-35 | edge | When the owner has no mapping on the code connection, or the provider gives no usable name or email, the commits use the owner's Agent Desk name and email; when that is unusable too, they use the bot. This holds for the first run and every follow-up run. |
| BR-36 | permission | When the bot comments a command on a merge or pull request opened by an earlier run of the project, a follow-up run starts owned by that earlier run's owner (origin run), found as in ADR-0034. |
| BR-37 | permission | When a bot comments and no origin run is found (none, several candidates, or the origin has no owner), no run starts and the ticket gets the existing fixed notice. |
| BR-38 | permission | When the origin run's owner no longer holds `run:create` on that project at processing time, the bot's comment starts no run. |
| BR-39 | state-transition | When the origin run's owner has left the org (so their user and mappings are gone), the bot's comment starts no run. |
| BR-40 | tenancy | When the bot comments in project P2 and the only origin run is in another project or org, no run starts. |
| BR-41 | permission | When an outside human comments on the code host's merge request, their login is never used as the commit author; the run owner rules (BR-19) apply. |

### Not observable

- The mapping key is the stable id, never the login: a provider rename changes nothing visible (BR-1, BR-12).
- The lookup inside the org under RLS is not visible (BR-10, BR-11, BR-17 cover its effect).
- Unmappable authors are recognised by the plugin: only the outcome is seen (BR-14).
- The bot is matched by its login before any mapping lookup (BR-36); the order of that check is not visible.
- The constant-time signature check before lookup: timing is not visible (BR-22).
- Removal of the OAuth env settings and plugin OAuth code is not visible (BR-28).

### States

- Mapping: absent to present (an admin creates it; org member only; resolvable human id); present to absent (an admin deletes it, or the user leaves the org, in the same transaction).
- Forbidden: edit a mapping (delete and recreate), a duplicate key, an unmappable id, a non-member user.
- Trigger outcomes: started | `ignored_owner_unlinked` (no mapping or unmappable author; name kept) | `ignored_owner_not_permitted`.

### Limits and validation

- Provider user id: required, non-empty, at most 255 characters.
- Label: set server-side, display only.
- Member list: bounded to 50 per search. No cap on mappings per connection (Agent call).
- Several provider ids per user are allowed; one id maps to exactly one user per connection.

### Edge cases

- Duplicate or concurrent create: one wins, the other gets "already mapped".
- Mapped user loses `run:create`: no run; the mapping stays. User leaves the org: their mappings are deleted.
- Connection deleted: its mappings go with it.
- Provider login rename: no effect.
- Shared ghost id of deleted users: cannot be saved and cannot trigger.
- Directory call fails: picker error, typed fallback where allowed.
- Same comment redelivered: no second run (existing dedup).

### Tenancy and permission

- Mappings are org-scoped, read through `withOrg`, keyed to the event's connection. Another org's connection or mapping returns 404. No response reveals whether a mapping exists.
- Permissions are org-level and never come from a project grant: `connection-user-mapping:read|create|delete`, `any`, held by org owner and admin. The run check is the mapped user's `run:create` on that project.
- Tenant data touched: project runs, provider-user mappings, users, organization and project memberships.

### Lifecycle, compatibility and side effects

- Create, list and delete only. Deleting the connection or the org member removes the mappings.
- `linked_accounts` is dropped with no backfill; OAuth-made connections are deleted in the migration (BR-26, BR-27). Old link routes return 404; login is unchanged. Old link and unlink audit rows stay readable.
- Audit rows for mapping create and delete (`audit_log`); per-comment decisions on the inbound event record.
- The commenter gets a generic notice or nothing; "link your account" notices are gone. The existing bot-trigger notice (ADR-0034) stays fixed text and also covers BR-37.
- Supersedes ADR-0047's linked-account parts and spec 2026-12-04-multi-provider-projects-design.md BR-13, BR-14, BR-18 to BR-22, BR-24, BR-36, BR-43, BR-44; a new ADR and edits to those stale lines go in the same PR. ADR 0051 also amends ADR-0034 (header note only on 0034).
- Agent call: the roles that hold `connection:create` today hold the new permissions (business: exact grants for the migration are owner and admin).

### Out of scope

- Changes to login methods (GitHub and custom OIDC stay as they are).
- Deployment repo cleanup (linked-account config and OAuth settings in `agent-desk-deployment`), a separate follow-up issue.
- Other parts of #396 that do not depend on linking.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    WEB["Admin mapping page (apps/web)"] -->|"user-mappings, provider-users"| API["Mappings module (apps/api)"]
    API -->|"withOrg read/write"| DB[("Postgres: provider_user_mappings")]
    API -->|"lookupUser / listUsers"| PLUGIN["DirectoryPart (plugins/*)"]
    HOOK["Webhook intake (apps/api)"] -->|"verified event, authorId"| CORE["processTicketEvent + resolver (packages/core)"]
    POLL["Poll activity (apps/worker)"] -->|"event, authorId"| CORE
    CORE -->|"lookup by connection + provider user id"| DB
    CORE -->|"decision row"| EVT[("inbound_events")]
    CORE -->|"run:create check (loadAccess)"| DB
    classDef new fill:#dfd
    classDef changed fill:#ffd
    class API,DB,PLUGIN,WEB new
    class CORE,POLL,HOOK,EVT changed
```

Layering (apps to core to db to contracts; web to contracts only):

- `packages/contracts`: new DTOs, routes and `routeAccess` entries; new permissions in `access.ts`; removal of the linked-accounts schemas and routes.
- `packages/db`: new org table, new `inbound_events` columns, three migrations.
- `packages/core`: a mapping resolver replaces `findLinkedUser` in intake.
- `packages/plugin-sdk`: `DirectoryPart` replaces `IdentityPart`.
- `plugins/*`: directory implementation; the `person` connect method and OAuth config removed.
- `apps/api`: new `user-mappings` Nest module (mirrors `members/`); linked-accounts module removed.
- `apps/worker`: the run activity reads the run owner's mappings and Agent Desk user through `loadRunAuthorSources` instead of `linkedAccounts`, at pod start and on resume. No new workflow.
- `apps/web`: new settings page; Profile links and project link notices removed.
- No Job spec change in Kubernetes: the commit author env still comes from `resolveRunAuthor`; its input becomes the run owner only (see Other decisions). The `isSafeValue` guard stays for provider-derived values; a new `isSafeName` guard covers the Agent Desk user's name.

### Data model

Migration: three new migrations. 0062 creates `provider_user_mappings`, adds the two `inbound_events` columns and seeds the new permissions; 0063 deletes OAuth-made connections; 0064 drops `linked_accounts`. Agent call: separate migrations, create first and drop last, so the previous app version stays safe (database.md §5 expand/contract).

```mermaid
erDiagram
    CONNECTIONS ||--o{ PROVIDER_USER_MAPPINGS : "has (new)"
    USER ||--o{ PROVIDER_USER_MAPPINGS : "is mapped by (new)"
    CONNECTIONS ||--o{ INBOUND_EVENTS : "receives"
    LINKED_ACCOUNTS }o--|| USER : "dropped in 0064"
```

#### provider_user_mappings (new; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| id | uuid | no | generated | primary key | added | |
| org_id | uuid | no | | RLS column | added | |
| connection_id | uuid | no | | FK `connections(id)` on delete cascade; UNIQUE with `provider_user_id` | added | |
| provider_user_id | text | no | | UNIQUE (connection_id, provider_user_id) | added | Stable provider id. Check: `<> ''` and `char_length <= 255`. |
| label | text | no | `''` | | added | Display only; set server-side from the plugin's `lookupUser` login. |
| user_id | text | no | | FK `user(id)` on delete cascade; index (org_id, user_id) | added | Must be an org member (checked on create). |
| created_by | text | no | | | added | |
| created_at | timestamptz | no | now | | added | |

RLS: `org_isolation` policy plus FORCE; grants SELECT, INSERT, DELETE to `agentdesk_app` (rows are never edited; a change is delete and create).

#### inbound_events (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| author_external_id | text | yes | null | | added | Provider user id of the event author. |
| mapped_user_id | text | yes | null | | added | Null when there is no mapping. |

RLS: unchanged.

#### linked_accounts (removed)

Dropped by migration 0064 with no backfill. `docs/conventions/database.md` §2 sentence about it and `packages/db/test/applied-migrations.sha256` are updated.

#### Other data changes

- Migration 0062 seeds `connection-user-mapping:read|create|delete` into `role_template_permissions` and every org's built-in owner and admin role copies (pattern of `0036_seed_project_audit_read.sql`).
- Migration 0063 deletes projects whose `code_connection_id` or `board_connection_id` references a connection with `config->>'method' = 'person'` (cascading to their runs), then deletes those connections. Sensitive: data delete.
- Agent call: a mapped user must be an org member: the API checks the better-auth `member` row for (org, userId) on create (422 `user_not_member` otherwise, one answer for an unknown id and a non-member, so no leak); `MembersService` removal deletes that user's mappings in the same transaction; intake still needs `run:create` via `loadAccess`, so a stale row can never start a run.
- Agent call: deleted/ghost/bot/app ids cannot be saved: plugins return only mappable humans from `listUsers`/`lookupUser`, and create re-verifies the id with the plugin (`lookupUser` by id) before insert, so a typed ghost id is refused with 422.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/connections/:connectionId/user-mappings` | `connection-user-mapping:read` (org) | query `page`, `pageSize` | paged `UserMappingDto`; 403; 404 connection | `routes.connections.userMappings` (list); `UserMappingDto` |
| POST | `/api/connections/:connectionId/user-mappings` | `connection-user-mapping:create` (org) | `CreateUserMappingRequest` `{providerUserId, userId}` (no label) | 201 `UserMappingDto`; errors below | `routes.connections.userMappings` (create) |
| DELETE | `/api/connections/:connectionId/user-mappings/:mappingId` | `connection-user-mapping:delete` (org) | none | 204; 403; 404 (unknown connection, or a mapping of another org or another connection) | `routes.connections.userMappings` (remove) |
| GET | `/api/connections/:connectionId/provider-users` | `connection-user-mapping:create` (org) | query `search` (login, name or numeric id) | `{items: ProviderUserDto[]}`, at most 50; 403; 404 connection | `routes.connections.providerUsers`; `ProviderUsersQuery` |

Create errors (RFC 9457 problems, backend.md §4; `errors[].pointer` plus a stable `errors[].detail` code the UI maps; Agent call: machine codes go in `errors[].detail`, the problem `title` is human text):

- 403: the caller lacks `connection-user-mapping:create` (checked before any id lookup).
- 404: the connection does not exist or is in another org.
- 422, pointer `/userId`, detail `user_not_member`: `userId` is unknown or not a member of this org. One answer for both, so it never reveals whether the id exists elsewhere. The same code when the user left the org between the picker and the save.
- 409, pointer `/providerUserId`, detail `already_mapped`: (connection, providerUserId) exists. The body names no other user (the UI reads the name from the list it already has).
- 422, pointer `/providerUserId`, detail `provider_user_unmappable`: ghost, bot, app account or missing id.
- 422, pointer `/providerUserId`, detail `provider_user_not_found`: `lookupUser` found nothing (a typed login or id not at the provider).
- 409 type `provider-reauthorization-required` (existing constant): the connection's credential is refused. 503 (429 if rate limited) type `provider-unavailable`: the provider is unreachable. Both also apply to `GET provider-users`.
- 400: Zod failure of the body.

A mapping of a user who leaves the org is deleted in the same transaction as the member removal (`MembersService`), so no mapping of a former member can exist or be listed; the only trace is the create race above (422 `user_not_member`).

Removed (404 after removal, BR-24): `GET /api/me/linked-accounts`, `POST /api/me/linked-accounts/:provider/start`, `POST` and `GET` `.../callback`, `DELETE /api/me/linked-accounts/:linkedAccountId`; the callback entry in `route-entry.ts`; the `routeAccess` `me.*` entries. Better-auth `/link-social` and `/unlink-account` stay for sign-in methods and are not touched. Also removed: `POST connections.complete` (fragment completion) and Trello `returnsInFragment`, dead code of Trello's authorize flow (Agent call).

Guard order is ADR-0036 as in Business rules. Every route has a `routeAccess` entry and runs through `checkTenantAccess`. Mutating routes are audited by `AuditInterceptor`. `search` is never interpolated into shell or SQL; the plugin builds the provider URL with encoding.

Agent call: the provider-users list is a plain bounded list, not `pageOf`, because provider member APIs give no reliable total or pages. This deviates from backend.md §11 only because the source is a provider call. The mapping list is `pageOf` (`page`, `pageSize`).

Webhooks: no new webhook. Signature verification (`WebhookPart.verifyWebhook` before `parseWebhook`) is unchanged and stays before any mapping lookup.

Naming: every path follows `docs/conventions/backend.md` §12.

DTOs (new `schemas/user-mappings.ts`): `UserMappingDto {id, connectionId, providerUserId, label, userId, user{name,handle}, createdAt}`, `CreateUserMappingRequest {providerUserId, userId}`, `ProviderUserDto {providerUserId, login, displayName}`, `ProviderUsersQuery {search?}`. Removed: `schemas/linked-accounts.ts`, `routes.me.linkedAccounts/startLink/completeLink/unlink`, `routes.connections.complete`, `ProjectDto.boardLinkRequired/codeLinkRequired`; `ProviderDto.capabilities.identity` becomes `directory`.

Agent call: the project DTO gets two booleans, `boardConnectionMissing` and `codeConnectionMissing` (one per side, generic names), replacing the removed `boardLinkRequired`/`codeLinkRequired`. They are true when that side's connection was deleted by migration 0063, and drive the BR-27 notice. ui-ux asked architecture for the name; this is the name chosen.

### Folder structure

```text
packages/contracts/
└── src/
    ├── access.ts                       # M  add the three connection-user-mapping permissions to TENANT_PERMISSIONS and ORG_LEVEL
    ├── routes.ts                       # M  add connections.userMappings list/create/remove and connections.providerUsers; remove me.linkedAccounts/startLink/completeLink/unlink and connections.complete
    ├── route-access.ts                 # M  routeAccess for the four new routes; remove me.* link entries
    ├── index.ts                        # M  export user-mappings, drop linked-accounts
    ├── role-matrix.test.ts             # M  new permissions
    ├── route-access.test.ts            # M
    ├── routes.test.ts                  # M
    ├── access.test.ts                  # M
    └── schemas/
        ├── user-mappings.ts            # A  UserMappingDto, CreateUserMappingRequest {providerUserId, userId}, ProviderUserDto, ProviderUsersQuery
        ├── user-mappings.test.ts       # A  schema tests
        ├── linked-accounts.ts          # D
        ├── linked-accounts.test.ts     # D
        ├── projects.ts                 # M  drop boardLinkRequired, codeLinkRequired; add boardConnectionMissing, codeConnectionMissing
        ├── providers.ts                # M  capabilities.identity -> directory; remove person and fragment fields
        └── connections.ts              # M  remove the fragment-return request used by connections.complete
packages/db/
├── migrations/
│   ├── 0062_provider_user_mappings.sql # A  table, RLS, grants, inbound_events columns, permission seed
│   ├── 0063_delete_oauth_connections.sql # A  delete projects then connections with config method person
│   ├── 0064_drop_linked_accounts.sql   # A  drop linked_accounts
│   └── meta/_journal.json              # M  drizzle journal and snapshot for 0062 to 0064
├── src/schema/
│   ├── app.ts                          # M  providerUserMappings table; inbound_events author_external_id, mapped_user_id
│   └── auth.ts                         # M  remove linkedAccounts
└── test/
    ├── applied-migrations.sha256       # M  hashes of the new migrations
    ├── provider-user-mappings.int.test.ts # A  RLS leak, constraints, grants
    ├── linked-accounts.int.test.ts     # D
    ├── migrate.int.test.ts             # M  0063 and 0064 with rows
    ├── rls.int.test.ts                 # M
    └── functions.int.test.ts           # M
packages/core/
├── src/
│   ├── access/
│   │   ├── provider-user-mapping.ts    # A  findProviderUserMapping(tx, connectionId, providerUserId), ownerCodeMapping(tx, userId, connectionId), loadRunAuthorSources(tx, {ownerUserId, codeConnectionId})
│   │   ├── linked-user.ts              # D
│   │   ├── run-owner.ts                # M  bot branch (ADR-0034) untouched and still first; human branch uses the mapping and the connection id; record decision fields; doc comment updated
│   │   └── index.ts                    # M  exports
│   ├── intake/
│   │   ├── route-reply.ts              # M  connection id by event side
│   │   └── process-ticket-event.ts     # M  write author_external_id and mapped_user_id; generic notice unchanged
│   ├── run-author.ts                   # M  owner-only input (no ticketSide or trigger fields; code-side branch deleted); new order; isSafeName
│   ├── providers/
│   │   ├── host.ts                     # M  directory capability, no refreshCredential for person
│   │   ├── registry.ts                 # M
│   │   ├── to-dto.ts                   # M
│   │   ├── testing.ts                  # M
│   │   └── builtin.ts                  # M
│   ├── config.ts                       # M  drop OAuth config
│   └── adapters/types.ts               # M  drop the linked-token error text
└── test/
    ├── access/*.int.test.ts            # M  rewritten for mappings
    ├── intake.int.test.ts              # M
    ├── run-author.test.ts              # M  order, oldest of several, BR-35 cases, name guard, no trigger input
    └── providers/*.test.ts             # M
packages/plugin-sdk/
├── src/
│   ├── plugins.ts                      # M  DirectoryPart replaces IdentityPart
│   ├── manifest.ts                     # M  offers.directory
│   ├── values.ts                       # M  ProviderUser schema
│   ├── version.ts                      # M  CONTRACT_VERSION 2.0.0
│   ├── index.ts                        # M
│   └── testkit/checks.ts               # M  directory check
└── test/
    ├── schemas.test.ts                 # M
    └── testkit.test.ts                 # M
plugins/{github,gitlab,jira,trello,fake}/
├── src/
│   ├── directory.ts                    # A  listUsers, lookupUser
│   ├── identity.ts                     # D
│   ├── manifest.ts                     # M  contractVersion 2.0.0, offers.directory, person method removed
│   ├── index.ts                        # M  wire directory (all five)
│   ├── webhook.ts, board.ts, code.ts   # M  omit authorId for ghost, bot and app authors
│   ├── connect.ts                      # M  remove person/OAuth code; Trello also the fragment flow (not fake)
│   └── config.ts                       # M  remove OAuth settings (not fake)
└── test/
    ├── directory.test.ts               # A
    ├── identity.test.ts                # D
    └── {connect,contract,webhook,board,code}.test.ts # M  and fixtures
plugins/github/
└── src/client.ts                       # M  drop OAuth refresh
plugins/fake/
└── src/{dev.ts,fake-board.ts,store.ts} # M  dev comment with explicit author id
apps/api/
├── src/
│   ├── user-mappings/
│   │   ├── user-mappings.controller.ts # A
│   │   ├── user-mappings.service.ts    # A  create/list/delete, member check, plugin lookup
│   │   └── user-mappings.module.ts     # A
│   ├── linked-accounts/                # D  controller, service, link-state, link-state.test
│   ├── app.module.ts                   # M
│   ├── access/route-entry.ts           # M
│   ├── auth/dev-login.controller.ts    # M
│   ├── auth/allowed-paths              # M  only if it lists link routes
│   ├── projects/projects.service.ts    # M  remove linked flags; add connection-missing flags
│   ├── connections/connections.service.ts, connections.controller.ts # M  remove person and fragment complete
│   ├── members/members.service.ts      # M  delete the user's mappings in the removal transaction
│   └── audit/                          # M  describe labels only if needed
└── test/
    ├── user-mappings.int.test.ts       # A  real guard and RLS: 403, 404, cross-org, lower role
    └── linked-accounts.int.test.ts     # D
apps/worker/
├── src/activities/run.activities.impl.ts # M  at pod start and resume, read RunDetails.ownerUserId and codeConnectionId and call loadRunAuthorSources in withOrg; no linkedAccounts
└── test/
    ├── poll.int.test.ts                # M  makeLinkedUser replaced
    └── run.activities.int.test.ts      # M  mapped, user fallback, bot; follow-up run at pod start and resume gets the same author
apps/web/
├── src/
│   ├── app/routes/
│   │   ├── o.$org.settings.connections.$connection.people.tsx # A  (+ route test)
│   │   ├── profile.tsx                 # M
│   │   ├── o.$org.p.$project.runs.index.tsx # M
│   │   └── runs.$run.tsx               # M
│   ├── features/
│   │   ├── connections/userMappings.queries.ts   # A
│   │   ├── connections/userMappings.mutations.ts # A
│   │   ├── profile/linkReturn.ts, linkReturn.test.ts # D
│   │   ├── providerReturn/*            # M
│   │   ├── projects/map.ts             # M
│   │   ├── runs/map.ts                 # M
│   │   └── audit/describeAction.ts     # M  mapping created/deleted phrases; legacy me.link/me.unlink stay
│   ├── screens/Profile.tsx             # M
│   ├── components/
│   │   ├── (mapping picker, row, dialog) # A  each with a story and test (details in UI and Storybook)
│   │   ├── ProjectNotices.tsx          # M
│   │   └── LinkedAccountGroup*, LinkedAccountRow* # D
│   └── mocks/
│       ├── msw/handlers.ts             # M  mapping handlers
│       ├── dto/providers.ts            # M
│       ├── dto/linkedAccounts.ts       # D
│       └── msw/profile.ts              # M  link parts removed
└── e2e/
    ├── mock/user-mappings.spec.ts      # A
    ├── local/user-mappings.spec.ts     # A
    ├── local/run-author.spec.ts        # A  BR-34 scenario: board comment, run 1, bot comment on the MR, follow-up run 2, same identity in the pod log
    ├── local/{rbac-triggers,intake-linked,mixed-project,rbac-ownership,run,helpers,rbac-cast}.ts # M
    ├── mock/{profile,provider-return,account-menu}.spec.ts # M
    └── local/profile-links.spec.ts     # D
scripts/
└── e2e-local.ts                        # M  seed mappings instead of links
docs/
├── adr/0051-provider-user-mapping-replaces-account-linking.md # A  amends 0034, 0047, 0045; includes the privacy note (the owner's email appears in a commit)
├── adr/0034-bot-trigger-owner-from-linked-issue.md # M  header note only: amended by 0050
├── adr/0047-....md, adr/0045-....md, adr/README.md # M
├── conventions/database.md             # M  §2
└── runbooks/{connect-gitlab,connect-jira,connect-trello,platform-setup,local-dev}.md # M
.env.example                            # M  remove OAuth env vars
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod, drizzle, nest, TanStack | existing | schemas, queries, API module, web page | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres (`withOrg`) | existing | New table and columns; one indexed lookup `(connection_id, provider_user_id)` inside the existing intake transaction |
| Provider APIs through plugins | existing | New user-directory calls for the picker and the create-time re-verification; no extra provider call at intake |
| Temporal, Kubernetes, SecretStore | existing | No change |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET | env var | removed | `plugins/github/src/config.ts`, `.env.example`, runbooks | | | OAuth app |
| GITLAB_CLIENT_ID, GITLAB_CLIENT_SECRET | env var | removed | `plugins/gitlab/src/config.ts`, `.env.example`, runbooks | | | OAuth app |
| JIRA_CLIENT_ID, JIRA_CLIENT_SECRET | env var | removed | `plugins/jira/src/config.ts`, `.env.example`, runbooks | | | OAuth app (Jira config schema becomes empty) |
| TRELLO_API_KEY, TRELLO_API_SECRET | env var | kept; doc text changes from "sign-in and linking" to webhooks | `plugins/trello/src/config.ts` | | trello client and webhooks | API key fallback and webhook signing |
| GITHUB_APP_*, GITHUB_WEBHOOK_SECRET, GITLAB_BASE_URL, AUTH_* | env var | unchanged | | | | GitHub App install, webhooks, sign-in |

No new env var and no feature flag.

### Other decisions

- No new workflow. Intake runs through core `processTicketEvent` from the API webhook and the worker poll. Idempotency is unchanged (delivery dedup, trigger comment unique).
- Plugins: `TicketEvent.authorId` stays optional; a plugin MUST omit it for deleted or ghost users, bots and app accounts (GitHub `user.type != 'User'` or ghost id; GitLab ghost or bot; Jira `accountType != 'atlassian'`; Trello missing member). `DirectoryPart { listUsers(ctx,{scope,search?,limit}): ProviderUser[]; lookupUser(ctx,{ref}): ProviderUser|null }`, `ProviderUser = {providerUserId, login, displayName}`. Manifest `offers.identity` becomes `offers.directory`; `CONTRACT_VERSION` 1.0.0 to 2.0.0 (removing a part is a major bump, ADR-0045). Core never names a provider.
- Agent call: the directory list is per connection, using the connection's own reach: GitHub org members and collaborators of the connection account, GitLab members of groups and projects the token reaches, Jira user search, Trello members of boards the token reaches; typed login or id via `lookupUser`.
- Agent call: the two existing outcomes `ignored_owner_unlinked` (no mapping or unmappable) and `ignored_owner_not_permitted` are kept, to avoid migrating stored rows and web copy; only the detail text changes.
- Intake owner resolution (`run-owner.ts`): a comment is the desk's own bot when `event.author` equals the configured bot login (intake config, unchanged); this check runs first, before any use of `authorId` or any mapping lookup, and the pre-fetch guard in `process-ticket-event.ts` stays as is. Bot branch (unchanged code): `findOrigin` (linked issue run, else the single active run on the ticket, else the single active run in the project, all scoped by projectId under `withOrg`) gives `origin.ownerUserId` and `originRunId`, then `loadAccess` and `can(run:create, {projectId})` are rechecked for that owner at trigger time. No origin, several candidates, or an origin without owner gives `ignored_owner_unlinked` and the fixed notice; an owner without `run:create` gives `ignored_owner_not_permitted`. Human branch (changed): `findProviderUserMapping(tx, connection of the event side, authorId)`; no `authorId` (ghost, bot of another system, app, missing) or no mapping gives `ignored_owner_unlinked`; then `run:create`. The unmappable-author refusal (BR-14) therefore applies to humans and foreign bots; the desk's own bot with an origin run is not refused. `routeReply` stays human-only. Residual, unchanged from ADR-0034 and restated in ADR 0051: the bot is matched by login and the origin is found by time and link heuristics; a finished origin run with no issue link gives no follow-up.
- Commit author (BR-19, BR-33 to BR-35, BR-41), for every run, from the run owner only: (1) the owner's mapping on the run's code connection (`providerUserId` and the stored login label through `commitIdentity`); (2) else the owner's Agent Desk user name and email (a name guard `isSafeName`: a name with a control character is refused, not cleaned (Agent call: refusing falls to the bot, the safe direction, and never rewrites a person's name), no leading dash, 1 to 100 characters; email must match a strict address pattern: no whitespace, one `@`, at most 254 characters, no leading dash; both travel only as env values and git arguments, never in a shell string); (3) else the bot; no owner gives the bot. With several mappings on the code connection the oldest wins (created_at asc, then id asc), so the first run, every follow-up and every resume give the same author. The worker reads `RunDetails.ownerUserId` (a follow-up run has `owner_user_id` from its origin, written at insert with `origin_run_id`) and `RunDetails.codeConnectionId` and calls `loadRunAuthorSources(tx, {ownerUserId, codeConnectionId})` inside `withOrg(db, orgId, ...)` at pod start and on resume; it returns the owner's mappings (`providerUserId`, `label`) and the owner's `user.name` and `user.email`. `runs.triggered_by` and `triggered_by_external_id` are no longer read for authorship; a code-side commenter's login never becomes a commit author. Nothing extra is stored on the run. A stale login label is accepted (the id is the identity). The owner's email appears in the commit; sign-in emails are verified (ADR-0047); the privacy note goes in ADR 0051. The runner commit-identity code is verified in the plan.
- Failure: fail closed everywhere (no mapping, unmappable, no permission, DB error gives an ignored outcome and no run). A directory call failure is a 502/503 problem for the picker only. Log fields are ids and fixed labels (existing `runOwnerLogFields`) plus the provider user id.
- Secrets: mapping rows hold provider user ids and display labels only. Directory calls use the connection credential through the host and never log it.
- ADR: new ADR 0051 "provider-user mapping replaces account linking" (run trigger identified by an admin-managed mapping; account linking removed), amending ADR-0034, ADR-0047 (linked-account bullets and the `linked_accounts` exception) and ADR-0045 (IdentityPart to DirectoryPart, contract 2.0.0). Text for 0034: "Amends 0034: a comment by the desk's own bot (matched by login against the configured bot login, before any mapping lookup) still starts a follow-up run owned by the origin run's owner, and that owner's `run:create` is rechecked. The unmappable-author refusal applies to human and foreign-bot authors. Commit authorship follows the run owner only: mapped provider identity on the code connection (oldest if several), then the owner's Agent Desk name and email, then the bot; the trigger comment's author never chooses it."; also `access.ts` plus the 0062 role migration plus the role-matrix test.

## UI and Storybook

Screens and components this changes:

- Profile: the "Linked accounts" section is removed; "Sign-in methods" stays. Banners `linked`, `already_yours`, `linked_to_other` and the unlink dialog go; `addFailed` and `removeFailed` stay.
- Project run pages (`ProjectNotices`, runs index, run detail): the "Link your X account" banner is removed, with no replacement (Agent call: the requirement adds none, and a "you are not mapped" notice would need per-user data nobody asked for).
- Project whose connection was deleted by migration 0063 (BR-27). Agent call: a new `missing` project notice in `ProjectNotices`, shown above the runs on the project runs page and on the run list and detail pages that already render `ProjectNotices`, to everyone with project access. Tone `warn`, warning icon, `live="polite"`, title "<Provider> is not connected", body "This project's <board|repository> connection was removed. Runs cannot start from it until an admin connects <Provider> again." The "Open Connections" button (`connectionsHref`) shows only for people with `connection:create`; others see the text only. The Setup/Desk connection page shows the same state as its existing "unavailable"/"needs reconnect" row ("No connection", action only for managers). The project DTO says per side that its connection is missing (`boardConnectionMissing`, `codeConnectionMissing`, see API).
- `provider-return.$kind.$provider`: kind `link` is removed; old link URLs fall to the not-found page. The GitHub App install redirect connect stays.
- New page `o.$org.settings.connections.$connection.people` ("Provider users" of one connection), chrome `{ mode: 'standard', scope: 'org', item: 'connections' }`, crumb Connections > <Provider> > Provider users, guard `requirePermission(queryClient, org, 'connection-user-mapping:read')`. Agent call: a page rather than a dialog or one org-wide page, because a mapping is keyed by connection, the list needs `Pagination` with `?page=N`, and the picker needs room. Entry: a new "Provider users" action in the `ConnectionRow` menu for a `working` connection, shown with read permission.
- New `ProviderUsers` screen, `ProviderUserMappingRow`, `AddMappingDialog`, and `ProviderUserPicker` (a combobox like `MemberPicker`; generalise `MemberPicker` by option shape instead of copying if possible, Agent call: prefer reuse). Changed: `ConnectionRow`, `ProjectNotices`, `Profile`, `ProviderReturn`. Deleted with their stories and tests: `LinkedAccountGroup`, `LinkedAccountRow`. Audit phrases are added for mapping created/deleted; legacy `me.link`/`me.unlink` phrases stay (Agent call: old audit rows still exist and must read well).
- Reused: `PageHeader`, `EmptyState`, `RouteStates`, `Pagination`, `ConfirmDeleteDialog`, `Dialog`, `Banner`, `MemberPicker`, `ProviderMark`, `Avatar`, `InlineStatus`, `Skeleton`, `useRowMenu`/`Popover`, `Field`, `TextInput`, `useToast`.

States:

- ProviderUsers page: loading (Skeleton rows, `role=status aria-busy`), empty ("No provider users mapped yet", with a body explaining that comments from unmapped accounts start no runs, and an Add mapping button for managers), error (RouteLoadError with Request ID and Retry), forbidden (the standard "You don't have access" page), ready, paged, delete in flight (row busy), and connection not found or not working (Agent call: "This connection cannot list users. Reconnect it first." with a link to Connections). Read-only holders see the list with no Add or Remove.
- AddMappingDialog: idle, member list loading (Skeleton), searching, member list error with Retry, no matches, typed lookup in flight, field errors, saving (fields read only, cannot close), form error.

User flows:

- Add mapping: Connections > row menu "Provider users" > page lists mappings > "Add mapping" opens a dialog > step 1 choose the provider user (search the connection's member list, server-searched, at most 50, no paging, or "Enter a login or id" and Look up where the provider allows it) > step 2 choose the Agent Desk user (org members, `MemberPicker`) > Save > the dialog closes, the row appears, toast "Mapped @login to <name>."
- Failures: member list fails (credential refused, Jira lacks "Browse users and groups"): inline error in the dialog with Retry, typed fallback stays usable where allowed. Typed login not found: field error "No <Provider> user with that login or id." Unmappable: not selectable in the list (disabled, with the reason as text) and a field error when typed: "This account cannot be mapped. Bots, app accounts and deleted users have no usable id." Already mapped (409): "That <Provider> user is already mapped to <name>." Agent Desk user unknown or not an org member (422 `user_not_member`, including a user who left between picker and save): field error on the user picker, "That person is not a member of this organization." Other 422 codes map to the provider-user field: `provider_user_unmappable` (text above), `provider_user_not_found` ("No <Provider> user with that login or id."). 409 `already_mapped` carries no name; the UI takes it from the list it already has, or says "That <Provider> user is already mapped." 403 shows the no-access page. 404 on create (connection) is the page error state. 409 `provider-reauthorization-required` (also on the provider-users list) shows a banner "<Provider> no longer accepts this connection." with a link to Connections (Reconnect needs `connection:create`); the page-level "not working" state uses the same text. 503 or 429 `provider-unavailable` shows the list error "<Provider> could not be reached. Try again." with Retry, and the typed fallback stays usable. 404 is the page's not-found error state, never a field error. DELETE 404 (row already gone): the dialog closes and the list refetches, no error (Agent call). Save failure: form error with Request ID, input kept.
- Delete mapping: row "Remove" > `ConfirmDeleteDialog` "Remove the mapping for @login?" with body "Comments from this <Provider> account stop starting runs." > Remove (busy "Removing…") > row disappears, toast. Failure: the dialog stays with an error Banner and Request ID.
- Trigger denied or unmapped: nothing in the web app; the commenter sees a generic provider-side message or nothing.

Copy: page title "Provider users"; meta "Who each <Provider> account is in Agent Desk. A comment from a mapped account starts runs as that person." (Agent call: wording); button "Add mapping"; dialog title "Map a <Provider> user"; fields "<Provider> user" and "Agent Desk user"; fallback link "Enter a login or id"; hint "Use the stable id, not the display name. The login is only a label."; buttons "Save", "Cancel", "Remove"; the empty, error and field texts as in the flows above. Nothing in the UI says whether a mapping exists for anyone outside the admin's own org.

Data on screen: queries keyed `['org', org, ...]`: `connections/<id>/user-mappings` (paged `?page=N`, `usePageSize`), `connections/<id>/provider-users?search=` (bounded, debounced, short `gcTime`, Agent call), the existing org members query. Mutations create and delete invalidate the mappings list and the audit list; they are not optimistic. The web uses `@agentdesk/contracts/client` only. Form validation comes from the contracts Zod create schema. Removed from web: profile link queries and mutations, `mocks/dto/linkedAccounts.ts`, `mocks/msw/profile.ts` link handlers, the project DTO mocks of `boardLinkRequired`/`codeLinkRequired`.

Role-based UI: the page needs `connection-user-mapping:read`, Add needs `:create`, Remove needs `:delete`. Hiding is cosmetic; the API authorises. A lower role sees no menu action and the no-access page on the route. Project-only admins do not get the org-level page.

Accessibility: `Dialog` focus trap returns focus to "Add mapping"; the picker follows the `MemberPicker` combobox pattern (listbox, `aria-activedescendant`, arrow keys, Escape); disabled unmappable options carry `aria-disabled` and the reason as text; field errors via `aria-describedby` and live regions; the confirm dialog focuses Cancel. Layout: the same narrow settings column as Connections; rows stack on phone with the `data-label` pattern; the dialog body scrolls with a fixed footer; the picker list is virtualized (8 rows visible).

Prototype: approved by the human. Boards under `design/prototype/project/`, each `<name>.dc.html`: `ProviderUsers` (list), `ProviderUsersLoading`, `ProviderUsersEmpty`, `ProviderUsersError`, `ProviderUsersForbidden`, `ProviderUsersPaged`, `ProviderUsersReadOnly`, `ProviderUsersNotWorking`, `ProviderUsersMapped`, `ProviderUsersPhone`, `ProviderUsersRemoveConfirm`, `ProviderUsersRemoving`, `ProviderUsersRemoveError`, `ProviderUsersAdd`, `ProviderUsersAddLoading`, `ProviderUsersAddSearch`, `ProviderUsersAddMember`, `ProviderUsersAddNoMatch`, `ProviderUsersAddUnmappable`, `ProviderUsersAddListError`, `ProviderUsersAddReauth`, `ProviderUsersAddTyped`, `ProviderUsersAddNotFound`, `ProviderUsersAddFieldErrors`, `ProviderUsersAddAlreadyMapped`, `ProviderUsersAddSaving`, `ProviderUsersAddFormError`, `OrgConnectionsRowMenuProviderUsers`, `RunsConnectionMissing`, `RunsConnectionMissingMember`, `DeskAgentConnectionMissing`, `ProfileSignInOnly`. Clickable prototype: `design/prototype/interactive/index.html`. The human asked for no changes while reviewing it.

As drawn (the prototyper filled these spec gaps; the boards are the reference):

- Provider users page: header label "<Provider> · <org>" next to the title "Provider users" (for example "GitHub · harbor-labs"), then the meta sentence and the "Add mapping" button. The list has two columns plus Actions: "<Provider> user" (provider mark, `@login`, muted `id <providerUserId>`) and "Agent Desk user" (name and email), with a Remove button per row; on phone each row is a card (`ProviderUsersPhone`). Breadcrumb Connections / <Provider> / Provider users. `ProviderUsersReadOnly` shows the same list with no Add mapping and no Remove. `ProviderUsersForbidden` shows "You don't have access" with "Ask an owner of this organization to give you access." and "Go to projects".
- Not working connection (`ProviderUsersNotWorking`): a warning banner "<Provider> no longer accepts this connection." with "This connection cannot list users. Reconnect it first." and an "Open Connections" button, plus a card "Provider users are unavailable" with "Mappings come back as soon as the connection works again."
- Add dialog "Map a <Provider> user": field "<Provider> user" with the hint "Use the stable id, not the display name. The login is only a label.", the "Enter a login or id" link, field "Agent Desk user", buttons "Cancel" and "Save". States drawn: loading, search, member chosen, typed lookup, no matches (text "No <Provider> users match “<q>”. You can enter a login or id instead."), unmappable option (disabled with the reason), list error with Retry, reauthorization (line "Reconnect it in Connections, then map users."), not found, field errors (empty Save shows "Choose a <Provider> user." and "Choose an Agent Desk user."), already mapped, saving, and form error. Remove: confirm dialog, removing (busy), and error.
- `OrgConnectionsRowMenuProviderUsers`: the `ConnectionRow` menu of a working connection has the "Provider users" action; a connection that needs reconnect shows "Reconnect" instead.
- `RunsConnectionMissing` (admin) and `RunsConnectionMissingMember`: the project runs page shows the warning notice "<Provider> is not connected" with "This project's <board|repository> connection was removed. Runs cannot start from it until an admin connects <Provider> again."; the admin sees "Open Connections", the member does not. `DeskAgentConnectionMissing` (admin): the Board row shows Connection "No connection", Status "Not connected", the same text, and an "Open Connect" action.
- `ProfileSignInOnly`: Profile shows only "Sign-in methods" (each method with Added/Not added and Remove/Add).
- Not drawn: the member view of the Desk connection-missing page, the phone Profile, and audit rows (the audit phrases follow the copy above and the existing `describeAction` style).

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, matching the approved prototype boards, with each new board registered in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs` together. Stories: `providerUsers.stories.tsx` (loading, empty, error, forbidden, ready, paged, remove-confirm, phone), `ProviderUserMappingRow`, `AddMappingDialog` (idle, list loading, list error, typed lookup, unmappable, field errors, saving, form error), `ProviderUserPicker` if new, and updated `ConnectionRow`, `ProjectNotices`, connections, profile and `providerReturn` stories, with `screens/storyIds.ts` updated, the `missing` `ProjectNotices` story (admin and member) added, and the stories of deleted components removed. Mock scenario `project-connection-missing` in `mocks/msw` (an admin sees the button, a member does not). No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Admin adds a mapping and the list shows label, id and member name | integration, e2e | `apps/api/test/user-mappings.int.test.ts`, `apps/web/e2e/mock/user-mappings.spec.ts` | mock |
| BR-2 | Picker lists members, searchable; typed login or id lookup; no client label | integration, component/story, e2e | api test with the fake provider, `AddMappingDialog` tests and stories, mock e2e | mock |
| BR-3 | Duplicate key shows "already mapped", no row | integration, component/story | api test (409 `already_mapped`), dialog test | mock |
| BR-4 | Bot, app, ghost or unresolvable id refused (422), shown disabled in the list | integration, contract | api test (`lookupUser` re-verify), `plugins/*/test/directory.test.ts`, testkit | — |
| BR-5 | Empty id or non-member user gives a field error and nothing is created | contract, integration, component/story | `packages/contracts/src/schemas/user-mappings.test.ts`, api test (422 `user_not_member`), dialog test | mock |
| BR-6 | Remove and confirm: row gone, later comments start no run | integration, e2e | api test, mock e2e, local `user-mappings.spec.ts` | local |
| BR-7 | Member removal deletes their mappings in the same transaction | integration | members integration test (`apps/api`) | — |
| BR-8 | Member without the permission: no-access page; 403 on list, create, delete | integration, component/story, e2e | api test, web route test, mock e2e (lower role) | mock |
| BR-9 | Project-only admin refused 403 | integration, unit | api test, `packages/contracts/src/role-matrix.test.ts`, `access.test.ts` | local |
| BR-10 | Org A requesting org B's connection or mapping gets 404 | integration | `apps/api/test/user-mappings.int.test.ts` (real guard and RLS) | — |
| BR-11 | Same id mapped in org B or on another connection is not used | integration | `packages/core/test/intake.int.test.ts`, `packages/db/test/provider-user-mappings.int.test.ts` | — |
| BR-12 | Mapped member with `run:create` on P starts a run owned by them (board and PR/MR comment) | integration, e2e | `packages/core/test/access/run-owner.int.test.ts`, `apps/worker/test/poll.int.test.ts`, `apps/web/e2e/local/rbac-triggers.spec.ts` | local |
| BR-13 | No mapping, no run, no sign of whether one exists | integration, e2e | `packages/core/test/intake.int.test.ts`, local `rbac-triggers.spec.ts` | local |
| BR-14 | Ghost, app, foreign bot or missing author id of a human: no run; the desk's own bot with an origin run is not refused for a missing id | integration, contract | intake test, `access/run-owner.int.test.ts`, `plugins/*/test/webhook.test.ts` | — |
| BR-15 | Mapped member without `run:create`: no run | integration, e2e | `packages/core/test/access/access.int.test.ts`, local `rbac-triggers.spec.ts` | local |
| BR-16 | Admin on P1 only gets no run in P2 | integration | `packages/core/test/access/access.int.test.ts` | — |
| BR-17 | Mapping only in another org: no run, no cross-tenant data | integration | `packages/core/test/intake.int.test.ts` | — |
| BR-18 | Regression: "a user cannot start a run from a provider account no admin mapped to them", written first and failing against the linking code | integration, e2e | `packages/core/test/intake.int.test.ts`, local `rbac-triggers.spec.ts` | local |
| BR-19 | Run owner authors commits, never the comment author; order mapping, user, bot | integration, e2e | `packages/core/test/run-author.test.ts`, `apps/worker/test/run.activities.int.test.ts`, `apps/web/e2e/local/run-author.spec.ts` (pod log `agentdesk: git identity`) | local |
| BR-20 | Same generic reply for no mapping, unmappable and no permission | integration | `packages/core/test/intake.int.test.ts` | — |
| BR-21 | Mapping deleted or permission lost between comment and processing: judged at processing time | integration | `apps/worker/test/poll.int.test.ts`, intake test | — |
| BR-22 | Invalid signature: no run, no mapping query | integration | api webhook test with a query spy | — |
| BR-23 | Profile has no linked-accounts section; no project link notice | component/story, e2e | `ProjectNotices` and Profile tests, `apps/web/e2e/mock/profile.spec.ts` | mock |
| BR-24 | Old link and unlink routes return 404 | integration | `apps/api/test/user-mappings.int.test.ts` | — |
| BR-25 | GitHub and custom OIDC sign-in unchanged; Profile still manages sign-in methods | e2e | existing sign-in specs (regression), `e2e/mock/account-menu.spec.ts` | local |
| BR-26 | `linked_accounts` dropped with seeded rows, nothing copied; earlier runs kept | integration | `packages/db/test/migrate.int.test.ts` | — |
| BR-27 | Person connections and their projects deleted; token and app connections kept; the project shows the "not connected" notice | integration, component/story, e2e | `migrate.int.test.ts`, runs route test (with and without `connection:create`), mock e2e scenario `project-connection-missing` | mock |
| BR-28 | Connect form offers token methods and the GitHub App only | unit, e2e | `plugins/*/test/connect.test.ts`, mock e2e | mock |
| BR-29 | Mapping create and delete audited, no secret | integration | `apps/api/test/user-mappings.int.test.ts` (`AuditInterceptor`) | — |
| BR-30 | Each allow or deny decision stores `author_external_id` and `mapped_user_id` (null when unmapped), no secret | integration | `packages/core/test/intake.int.test.ts`, `packages/db/test/provider-user-mappings.int.test.ts` | — |
| BR-31 | Member list failure shows the error with Retry; typed fallback still works | component/story, e2e | dialog tests and stories, mock e2e | mock |
| BR-32 | Empty state with Add mapping for admins | component/story, e2e | `providerUsers.stories.tsx`, route test, mock e2e | mock |
| BR-33 | Owner's oldest mapping on the code connection authors; identical for the first run, follow-up and resume; board-side or code-side start | unit, integration | `run-author.test.ts` (several mappings, oldest), `run.activities.int.test.ts` (real Postgres, `withOrg`; mapping on another connection or org ignored), core test of `loadRunAuthorSources` under RLS as `agentdesk_app` | — |
| BR-34 | Scenario: A mapped on a board and a code connection comments on the board; run 1 shows A's code identity; the bot comments on the MR; follow-up run 2 owned by A (`origin_run_id` = run 1) shows the same identity | e2e | `apps/web/e2e/local/run-author.spec.ts` (fake provider with distinct board and code connections and the bot comment dev endpoint of `rbac-triggers`; a case with no code mapping shows A's Agent Desk name and email in both runs) | local |
| BR-35 | No code mapping or empty provider name or email: Agent Desk name and email; unusable user: bot; no owner: bot | unit, integration | `run-author.test.ts` (`it.each`, name guard), `run.activities.int.test.ts` | — |
| BR-36 | Bot comment with an origin run (linked issue, single active run on the ticket, single active in the project): run owned by the origin owner with `originRunId`; bot matched before any mapping lookup | integration | `packages/core/test/intake.int.test.ts`, `access/run-owner.int.test.ts` (no mapping query, no `authorId` needed) | — |
| BR-37 | Bot with no origin, several candidates or an ownerless origin: `ignored_owner_unlinked` and the fixed notice | integration | same | — |
| BR-38 | Origin owner lost `run:create` at processing time: `ignored_owner_not_permitted`, no run | integration | same | — |
| BR-39 | Origin owner left the org: no run | integration | same | — |
| BR-40 | Origin run only in another project or org: no run (projectId-scoped, cross-org) | integration | same | — |
| BR-41 | Outside human on the MR with an unmapped login: `ignored_owner_unlinked`; a login equal to another connection's bot login has no effect; the login never becomes the author | integration, unit | intake test, `run.activities.int.test.ts`, `run-author.test.ts` (the input type has no trigger fields) | — |

Non-BR behaviours (Rule `—`): the plugin contract (`DirectoryPart`, `CONTRACT_VERSION` 2.0.0) is proven in `packages/plugin-sdk/test/testkit.test.ts` and per-plugin contract tests; the new permissions are held by owner and admin only, never from a project grant, in `role-matrix.test.ts`, `route-access.test.ts` and the 0062 migration test (roles gain them in existing orgs).

### Not provable by e2e

- BR-4, BR-7, BR-10, BR-11, BR-14, BR-16, BR-17, BR-20, BR-21, BR-22, BR-24, BR-26, BR-29, BR-30, BR-33, BR-35 to BR-41 and the non-BR rows have E2E env `—`: each is a refusal, a timing or storage fact, or a migration that no user-visible surface shows beyond what other rows cover; each is proven at the integration or contract layer in the table. The real git commit on a merge request is not e2e (the fake pod runs no git): it is proved by the worker activity test and the `images/runner` commit identity test; BR-34 uses the existing fake bot-comment path, not a real MR.
- Idempotency of redelivered webhooks (one decision row) and poll cursor advance past ignored comments: proven at integration (`apps/worker/test/poll.int.test.ts`); no workflow code changes, so no replay test.

### Fakes and fixtures

- Existing: recorded transport with scrubbed fixtures; `plugins/gitlab/test/fixtures/project.members.json`; fake provider dev endpoint to post a comment with an author handle.
- New: the fake provider gains a member-list method and an author id on comments (the dev endpoint takes an explicit author id); members and search fixtures for github, jira and trello; a db factory for `provider_user_mappings` through `withOrg`; MSW handlers and contract-parsed dto fixtures for the mapping routes. Removed: the `linkedAccounts` dto and msw fixtures.
- No network in tests. Determinism: injected Clock, seeded ids, unique e2e handles, no real sleeps; poll tests trigger by activity call.

### Security tests

- Cross-org: the same provider user id mapped in org B yields no run in org A (BR-17); cross-connection (BR-11); cross-project (admin on P1 gets nothing in P2, BR-16).
- Authz: 403 for a lower role on each of the four routes; 404 for another org's connection or mapping; org-level permission never from a project grant. Own vs any does not apply (all `any`).
- Signature: a bad signature is rejected and a spy shows no mapping query ran (BR-22).
- Redaction: no secret in `audit_log` or `inbound_events` rows; the untrusted login label is never interpolated (rule 6); the commenter reply is identical for mapped-without-permission and unmapped (BR-20).
- Unmappable: ghost, foreign-bot, app and missing ids start no run and cannot be saved (BR-4, BR-14).
- Bot follow-up: origin in another project or org gives no run (BR-40); an origin owner who lost `run:create` or left the org gives no run (BR-38, BR-39); the bot is matched before any mapping lookup (BR-36); an outside commenter's login never authors a commit (BR-41).
- RLS: the new table has a leak test as `agentdesk_app`; the old table is gone and the app role has no grant. Access tests are never weakened or mocked.

### Coverage risks

- Deleting large linked-account code lowers absolute lines, but the baseline ratchet fails only on a drop in percentage. Tests for removed code are removed only together with that code; thresholds are never lowered.
- Sensitive groups (webhooks, auth, tenancy in `coverage-thresholds.json`) are touched; the new mapping code in `apps/api` intake and `packages/core/src/access` must meet 90/85, covered by the intake, access and api tests above.

## Needs approval

None proposed. No new dependency is added; existing zod, drizzle, nest and TanStack are used.

## Agent calls

- Agent call: no cap on mappings per connection (business: none stated).
- Agent call: one Agent Desk user may have several provider ids on a connection; one provider id maps to at most one user per connection (business: follows multi-account linking in the 2026-12-04 spec and the key).
- Agent call: create and delete only, no edit; delete and recreate (business: the requirement lists create, list, delete).
- Agent call: separate migrations 0062, 0063, 0064 (architecture: previous app version stays safe, expand/contract).
- Agent call: a mapped user must be an org member, checked on create, and member removal deletes their mappings in the same transaction (architecture: a stale row can never start a run).
- Agent call: unmappable ids refused by re-verifying with the plugin (`lookupUser`) before insert (architecture: the spikes showed deleted users collapse to one shared id).
- Agent call: the provider-users list is a plain bounded list of at most 50, not `pageOf` (architecture: provider member APIs give no reliable total).
- Agent call: the directory list is per connection using the connection's own reach (architecture: the list is per connection).
- Agent call: keep outcomes `ignored_owner_unlinked` and `ignored_owner_not_permitted` (architecture: avoids migrating stored rows and web copy).
- Agent call: with several mappings of the owner on the code connection, the oldest (created_at, then id) authors, owner-only (architecture: deterministic and identical for the first run, follow-ups and resumes; a trigger id must never choose the identity).
- Agent call: orphaned SecretStore entries of deleted OAuth connections are not removed; follow-up (architecture: SQL cannot reach the store).
- Agent call: remove `POST connections.complete` and Trello `returnsInFragment` as dead code (architecture: only Trello's authorize flow used them).
- Agent call: new `people` page rather than a dialog or an org-wide page (ui-ux: a mapping is keyed by connection and needs paging and room).
- Agent call: no replacement notice for the removed "link your account" banner (ui-ux: the requirement adds none).
- Agent call: prefer generalising `MemberPicker` over a copy (ui-ux: reuse).
- Agent call: legacy `me.link`/`me.unlink` audit phrases stay (ui-ux: old audit rows still exist).
- Agent call: error state "This connection cannot list users. Reconnect it first." (ui-ux: connection not found or not working).
- Agent call: page meta wording and short `gcTime` for provider-users queries (ui-ux).
- Agent call: `isSafeName` guard and strict email guard for the owner's Agent Desk name and email (architecture: the existing `isSafeValue` forbids spaces and would reject every full name).
- Agent call: a missing or empty provider name or email falls to the next author step (business).
- Agent call: ADR-0034's origin lookup is unchanged and its fixed notice also covers BR-37 (business).
- Agent call: the pre-fetch bot guard in `process-ticket-event.ts` stays as is (architecture).
- Agent call: the BR-34 scenario is a local e2e on the fake bot-comment path; the real git commit is proved by the worker and runner tests (testing).
- Agent call: mock e2e for the admin mapping screen, local e2e for the run trigger and role denial (testing: mock e2e for screens, local for cross-component behaviour).
- Agent call: the project DTO gets `boardConnectionMissing` and `codeConnectionMissing` (one boolean per side, generic names) replacing `boardLinkRequired`/`codeLinkRequired` (architecture: ui-ux asked for a name; drives the BR-27 notice).
- Agent call: a `missing` project notice and a "No connection" row for BR-27, visible to everyone with project access, action button only with `connection:create` (ui-ux).
- Agent call: stable machine codes in `errors[].detail` of problem responses (architecture).
- Agent call: DELETE 404 (row already gone) closes the dialog and refetches, no error (ui-ux).
- Agent call: the roles holding `connection:create` today hold the new permissions (business).
- Agent call (from the requirement): AC6 is its own AC; AC10 also forbids saving unmappable ids; AC7 allows a display label only; the Admin setup status marks follow the spike notes.

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the "Provider users" admin screen per connection is the outermost surface, backed by the mapping routes; trigger outcomes show on the ticket and in the inbound events list; removed link routes return 404). The feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | happy-path | When an org admin opens a connection's "Provider users" page, picks a provider user plus an org member and saves, the page lists that mapping with the provider user label and id and the member's name. | spec Business rules > Rules |
| BR-2 | happy-path | When the picker opens, the admin sees the connection's members, searchable; where the provider allows it, the admin can instead type a login or id and look it up before saving. The create request carries no label; the label is set server-side (Agent call). | spec Business rules > Rules |
| BR-3 | validation | When the admin saves a provider user already mapped on this connection, the page shows "already mapped to <name>" and adds no row. | spec Business rules > Rules |
| BR-4 | validation | When the admin picks or types a bot, app account, deleted or ghost user, or an id that cannot be resolved, the save is refused with a reason and no mapping is created (such entries show disabled in the list). | spec Business rules > Rules |
| BR-5 | validation | When the admin submits an empty id, or a user who is not an org member, the form shows a field error and creates nothing. | spec Business rules > Rules |
| BR-6 | happy-path | When the admin removes a mapping and confirms, the row disappears and comments from that provider account start no run from then on; existing runs keep their owner. | spec Business rules > Rules |
| BR-7 | state-transition | When a mapped member is removed from the org, their mappings are deleted in the same transaction and disappear from the list; comments from their provider accounts start no run. | spec Business rules > Rules |
| BR-8 | permission | When a member without the mapping permission opens the Provider users page or URL, they see the standard no-access page, and the API answers 403 to list, create and delete. | spec Business rules > Rules |
| BR-9 | permission | When a project-only admin (grant on one project, no org grant) opens the page or calls the routes, they are refused 403. | spec Business rules > Rules |
| BR-10 | tenancy | When an admin of org A requests a connection or mapping of org B, the answer is 404 with no hint it exists. | spec Business rules > Rules |
| BR-11 | tenancy | When the same provider user id is mapped in org B or on another connection, a comment on org A's connection does not use it and no run starts. | spec Business rules > Rules |
| BR-12 | happy-path | When a mapped member with `run:create` on project P comments a command on P's board, or on its pull or merge request, a run starts with that member as owner. | spec Business rules > Rules |
| BR-13 | permission | When the author has no mapping on the event's connection, no run starts and the commenter sees no sign of whether a mapping exists. | spec Business rules > Rules |
| BR-14 | permission | When the author is a deleted or ghost user, an app account, or a human with no author id, no run starts. A bot-authored trigger is judged by BR-36 to BR-39, not by this rule. | spec Business rules > Rules |
| BR-15 | permission | When the mapped member lacks `run:create` on that project (viewer or member role), no run starts. | spec Business rules > Rules |
| BR-16 | permission | When the mapped member is admin on project P1 only and comments on P2's board, no run starts in P2. | spec Business rules > Rules |
| BR-17 | tenancy | When a commenter has a mapping only in another organization, no run and no cross-tenant data result. | spec Business rules > Rules |
| BR-18 | regression | When an unmapped user comments from someone else's GitLab or Trello account, no run starts, even if the user is mapped on another provider account. | spec Business rules > Rules |
| BR-19 | happy-path | When a run starts (from a mapped human comment or a bot follow-up), its commits are authored from the run owner only, never from the comment author: the owner's mapped provider user info on the repo connection, else the owner's Agent Desk name and email, else the bot (BR-33 to BR-35). | spec Business rules > Rules |
| BR-20 | side-effect | When a trigger is refused (no mapping, unmappable, no permission), the commenter gets a fixed generic message or nothing, the same in every refusal case. | spec Business rules > Rules |
| BR-21 | edge | When the mapping is deleted, or the member loses `run:create`, between the comment and its processing, it is judged at processing time and no run starts. | spec Business rules > Rules |
| BR-22 | permission | When a webhook arrives with an invalid signature, no run starts and no mapping is consulted. | spec Business rules > Rules |
| BR-23 | conditional-display | When a person opens Profile, they see sign-in methods only: no linked-accounts section, no Link or Unlink action; project pages show no "link your account" notice. | spec Business rules > Rules |
| BR-24 | compatibility | When a request hits an old link or unlink route (`/api/me/linked-accounts...`), the answer is 404. | spec Business rules > Rules |
| BR-25 | compatibility | When a person signs in with GitHub or the custom OIDC provider, sign-in works as before and Profile still lists and manages sign-in methods. | spec Business rules > Rules |
| BR-26 | compatibility | After the update, people who had linked accounts have no mapping and start no run from comments until an admin maps them; their earlier runs stay as they were. | spec Business rules > Rules |
| BR-27 | compatibility | After the update, connections made through a provider OAuth app are gone; a project that used one has no working connection and starts no run from it until an admin connects it with a token or the GitHub App. | spec Business rules > Rules |
| BR-28 | conditional-display | When an admin connects a provider, the connect form offers only token-based methods (and the GitHub App install); no provider OAuth button appears. | spec Business rules > Rules |
| BR-29 | audit | When an admin creates or deletes a mapping, the audit log shows who did it, the action, the provider user id and mapped user, with no secret. | spec Business rules > Rules |
| BR-30 | audit | Every allow or deny decision stores the provider user id and the mapped user (null when unmapped). The inbound events list shows neither (a project viewer can read it; the mapping is admin-only data); an allowed comment shows as its run, owned by the mapped user. | spec Business rules > Rules |
| BR-31 | conditional-display | When the member list cannot be fetched (credential refused, provider limit), the picker shows an error with Retry, and the typed fallback still works where the provider allows it. | spec Business rules > Rules |
| BR-32 | conditional-display | When a connection has no mappings, the page shows an empty state saying comments from unmapped accounts start no run, with Add mapping for admins. | spec Business rules > Rules |
| BR-33 | happy-path | When the run owner has one or more mappings on the project's code (repo) connection, the commits are authored with that mapped provider user's name and email, whether the first comment was on the board or the code host. With several mappings the oldest by creation is used, the same for every run of that owner. | spec Business rules > Rules |
| BR-34 | scenario | When user A (mapped on Trello and GitLab) comments on a Trello ticket, a run starts and its commits show A's GitLab user info; then the bot comments on the merge request that run opened, a follow-up run starts owned by A, and its commits to that merge request show A's GitLab user info as well. | spec Business rules > Rules |
| BR-35 | edge | When the owner has no mapping on the code connection, or the provider gives no usable name or email, the commits use the owner's Agent Desk name and email; when that is unusable too, they use the bot. This holds for the first run and every follow-up run. | spec Business rules > Rules |
| BR-36 | permission | When the bot comments a command on a merge or pull request opened by an earlier run of the project, a follow-up run starts owned by that earlier run's owner (origin run), found as in ADR-0034. | spec Business rules > Rules |
| BR-37 | permission | When a bot comments and no origin run is found (none, several candidates, or the origin has no owner), no run starts and the ticket gets the existing fixed notice. | spec Business rules > Rules |
| BR-38 | permission | When the origin run's owner no longer holds `run:create` on that project at processing time, the bot's comment starts no run. | spec Business rules > Rules |
| BR-39 | state-transition | When the origin run's owner has left the org (so their user and mappings are gone), the bot's comment starts no run. | spec Business rules > Rules |
| BR-40 | tenancy | When the bot comments in project P2 and the only origin run is in another project or org, no run starts. | spec Business rules > Rules |
| BR-41 | permission | When an outside human comments on the code host's merge request, their login is never used as the commit author; the run owner rules (BR-19) apply. | spec Business rules > Rules |

### Test cases

#### BR-1: Admin adds a mapping

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Signed in as an org admin; a working connection with no mappings; the org has member "Dana Lee" | 1. Open the connection's "Provider users" page. 2. Press "Add mapping". 3. In "<Provider> user" pick the member with login `dana-gh` and id `1001`. 4. In "Agent Desk user" pick "Dana Lee". 5. Press "Save". | The dialog closes; toast "Mapped @dana-gh to Dana Lee."; the list shows a row with `@dana-gh`, `id 1001` and "Dana Lee". |
| TC-1.2 | positive | mock | As TC-1.1 but the connection already has one mapping | 1. Add a second mapping as in TC-1.1. | The list shows both rows. |

#### BR-2: Picker lists members, typed lookup, no client label

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | Admin; connection whose member list has more than 8 users | 1. Press "Add mapping". 2. Observe the "<Provider> user" picker. 3. Type part of a login into it. | The picker lists the connection's members (at most 50); typing narrows the list to matching users. |
| TC-2.2 | positive | mock | Admin; provider allows lookup; a user with login `kay-gh` exists at the provider | 1. Press "Add mapping". 2. Press "Enter a login or id". 3. Type `kay-gh`. 4. Press "Look up". 5. Pick "Agent Desk user" and press "Save". | The lookup shows the user; after Save the list shows `@kay-gh` and its id. |
| TC-2.3 | positive | mock | As TC-2.1 | 1. Save a mapping; inspect the create request in the browser network log. | The request body holds only the provider user id and the user id, no label. The list row still shows a login label. |

#### BR-3: Duplicate provider user

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | negative | mock | Admin; `@dana-gh` (id 1001) is already mapped to "Dana Lee" on this connection | 1. Press "Add mapping". 2. Pick `@dana-gh`. 3. Pick any Agent Desk user. 4. Press "Save". | Message "That <Provider> user is already mapped to Dana Lee."; the list still has one row for `@dana-gh`. |
| TC-3.2 | positive | mock | As TC-3.1 | 1. Map a different provider user to "Dana Lee". | The save succeeds (one user may hold several provider ids). |

#### BR-4

Not e2e: refusal of unmappable ids is a provider-directory and API fact; proved by integration and contract tests (spec ## Testing).

#### BR-5: Empty id or non-member user

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | negative | mock | Admin; the dialog is open and empty | 1. Press "Save". | Field errors "Choose a <Provider> user." and "Choose an Agent Desk user."; no row is added. |
| TC-5.2 | negative | mock | Admin; a provider user is picked; the chosen Agent Desk user left the org after the picker loaded (server answers `user_not_member`) | 1. Press "Save". | Field error on the Agent Desk user picker: "That person is not a member of this organization."; no row is added. |
| TC-5.3 | boundary | mock | Admin; typed fallback open | 1. Type 255 characters as the id and look up (provider fake accepts it). 2. Type 256 characters. | 255 characters are accepted by the form; 256 characters give a field error and no mapping. |

#### BR-6: Remove a mapping

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | positive | mock | Admin; one row `@dana-gh` | 1. Press "Remove" on the row. 2. Read the dialog. 3. Press "Remove". | Dialog "Remove the mapping for @dana-gh?" with body "Comments from this <Provider> account stop starting runs."; the button reads "Removing…" while busy; then the row is gone and a toast shows. |
| TC-6.2 | negative | mock | As TC-6.1 | 1. Press "Remove", then "Cancel". | The dialog closes; the row stays. |
| TC-6.3 | positive | local | Admin; member M mapped to provider account `m-gh` on the board connection of project P (M has `run:create` on P); M's earlier run R exists | 1. Delete the mapping on the Provider users page. 2. Post a command comment on P's board as `m-gh` through the fake provider. | No new run appears for the ticket; run R still shows its owner M. |

#### BR-7

Not e2e: member removal and mapping deletion share one transaction; proved by integration (members integration test) (spec ## Testing).

#### BR-8: Member without permission

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | permission | mock | Signed in as an org member (lower role) | 1. Open the Connections page. 2. Open a connection's row menu. 3. Open the Provider users URL directly. | The row menu has no "Provider users" action; the URL shows the standard "You don't have access" page with "Ask an owner of this organization to give you access." and "Go to projects". |
| TC-8.2 | permission | mock | Signed in as an org admin | 1. Open the Provider users URL. | The list page opens with "Add mapping" and "Remove". |

#### BR-9: Project-only admin

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | permission | local | User U is admin on project P1 only, no org grant | 1. Open the Provider users URL of a connection in U's org. | The "You don't have access" page. |
| TC-9.2 | permission | local | As TC-9.1 | 1. Send GET `/api/connections/:connectionId/user-mappings`. 2. Send POST to the same path with `{providerUserId, userId}`. 3. Send DELETE `/api/connections/:connectionId/user-mappings/:mappingId`. | Each answers 403. |

#### BR-10

Not e2e: cross-org 404 is proved by the real guard and RLS in integration (spec ## Testing).

#### BR-11

Not e2e: cross-org and cross-connection id reuse is proved by integration (spec ## Testing).

#### BR-12: Mapped member starts a run

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | positive | local | Member M with `run:create` on P, mapped to `m-gh` on P's board connection; a ticket on P's board | 1. Post a command comment on the ticket as `m-gh`. | A run starts for the ticket and shows M as owner. |
| TC-12.2 | positive | local | As TC-12.1 plus a pull or merge request on P's code connection | 1. Post the command comment on the pull or merge request as `m-gh`. | A run starts owned by M. |

#### BR-13: No mapping

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-13.1 | negative | local | Provider account `x-gh` has no mapping on P's board connection | 1. Post a command comment as `x-gh`. | No run starts; any reply is the fixed generic message or none. |
| TC-13.2 | negative | local | Account `y-gh` is mapped to a member without `run:create`; `x-gh` is unmapped | 1. Post the same command as `y-gh`, note the reply. 2. Post it as `x-gh`, note the reply. | The two replies are identical (or both absent); nothing in either says whether a mapping exists. |

#### BR-14

Not e2e: refusal of ghost, app, foreign-bot and id-less authors is proved by integration and plugin webhook tests (spec ## Testing).

#### BR-15: Mapped member lacks run:create

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | permission | local | `v-gh` mapped to a project viewer on P | 1. Post a command comment on P's board as `v-gh`. | No run starts. |
| TC-15.2 | permission | local | `mm-gh` mapped to a project member-role user on P (role without `run:create`, per the role matrix) | 1. Post a command comment as `mm-gh`. | No run starts. |
| TC-15.3 | positive | local | `a-gh` mapped to a user with `run:create` on P | 1. Post the same comment as `a-gh`. | A run starts (the permission alone decides). |

#### BR-16

Not e2e: project-scope refusal is proved by integration in the access tests (spec ## Testing).

#### BR-17

Not e2e: a mapping in another org is proved by integration in the intake tests (spec ## Testing).

#### BR-18: Regression, someone else's provider account

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-18.1 | negative | local | User U (with `run:create`) is mapped on `u-gh` only; no admin mapped `other-gl` (a GitLab or Trello account) to anyone | 1. Post a command comment as `other-gl`. | No run starts. |
| TC-18.2 | negative | local | As TC-18.1; U's earlier "linked" accounts no longer exist | 1. Post as `other-gl` again after U signs in. | No run starts; U's own mapped account `u-gh` still starts a run. |

#### BR-19: Run owner authors commits

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | positive | local | Owner M mapped on the code connection (login `m-gl`, name and email from the provider) | 1. Start a run as M. 2. Read the run pod log line `agentdesk: git identity`. | The identity is M's mapped provider name and email. |
| TC-19.2 | positive | local | M has no mapping on the code connection but has an Agent Desk name and email | 1. Start a run as M. 2. Read the identity line. | The identity is M's Agent Desk name and email. |
| TC-19.3 | negative | local | M has neither a usable mapping nor a usable user name or email | 1. Start a run. 2. Read the identity line. | The identity is the bot. |
| TC-19.4 | negative | local | M starts a run from a code-host comment; a different outside person commented on the merge request | 1. Read the identity line. | The commenter's login is not the identity; M's identity is. |

#### BR-20

Not e2e: sameness of the generic reply across refusal causes is proved by integration (spec ## Testing); TC-13.2 shows it at the surface for two causes.

#### BR-21

Not e2e: timing between comment and processing is proved by integration (spec ## Testing).

#### BR-22

Not e2e: a signature check with a query spy is proved by the API webhook test (spec ## Testing).

#### BR-23: Profile has no linked accounts

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-23.1 | positive | mock | Signed in member | 1. Open Profile. | Only "Sign-in methods" shows (each with Added or Not added, and Remove or Add); no linked-accounts section, no Link or Unlink action. |
| TC-23.2 | negative | mock | Member whose provider account is not mapped | 1. Open the project runs page, a run list and a run detail. | No "Link your <Provider> account" banner appears. |

#### BR-24

Not e2e: old routes answering 404 is proved by integration (spec ## Testing).

#### BR-25: Sign-in unchanged

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-25.1 | positive | local | GitHub sign-in available in the stack | 1. Sign in with GitHub. 2. Open Profile. | Sign-in succeeds; Profile lists the sign-in methods. |
| TC-25.2 | positive | local | Custom OIDC provider configured | 1. Sign in with it. 2. Add a sign-in method on Profile and remove it. | Sign-in works; Add and Remove work as before. |

#### BR-26

Not e2e: effects of the migration with seeded rows are proved by `migrate.int.test.ts` (spec ## Testing).

#### BR-27: OAuth connections removed

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-27.1 | positive | mock | Scenario `project-connection-missing`; signed in as an admin with `connection:create` | 1. Open the project runs page. | Warning notice "<Provider> is not connected" with "This project's <board|repository> connection was removed. Runs cannot start from it until an admin connects <Provider> again." and an "Open Connections" button. |
| TC-27.2 | permission | mock | Same scenario; signed in as a member without `connection:create` | 1. Open the project runs page. | The same title and text; no "Open Connections" button. |
| TC-27.3 | positive | mock | Same scenario; admin | 1. Open the Desk connection page. | The Board row shows Connection "No connection", Status "Not connected", the same text and an "Open Connect" action. |
| TC-27.4 | negative | mock | A project whose connections are token or app based | 1. Open the project runs page. | No "not connected" notice. |

#### BR-28: Connect offers token methods only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-28.1 | positive | mock | Admin on the connect form of each provider | 1. Open the connect form for GitHub, GitLab, Jira and Trello in turn. | Each offers only token-based methods (GitHub also the App install); no provider OAuth button appears. |

#### BR-29

Not e2e: audit rows are proved by the API test through `AuditInterceptor` (spec ## Testing).

#### BR-30

Not e2e: stored decision fields are proved by integration (spec ## Testing).

#### BR-31: Member list fails

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-31.1 | negative | mock | Member list answers 503 `provider-unavailable` | 1. Press "Add mapping". | An inline error "<Provider> could not be reached. Try again." with "Retry". |
| TC-31.2 | positive | mock | As TC-31.1; typed lookup allowed | 1. Press "Enter a login or id". 2. Look up a login and Save with an Agent Desk user. | The mapping is saved. |
| TC-31.3 | state | mock | As TC-31.1 | 1. Make the list answer succeed. 2. Press "Retry". | The member list shows. |
| TC-31.4 | negative | mock | Member list answers 409 `provider-reauthorization-required` | 1. Press "Add mapping". | A banner "<Provider> no longer accepts this connection." with a link to Connections; line "Reconnect it in Connections, then map users." |

#### BR-32: Empty state

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-32.1 | positive | mock | Admin; connection with no mappings | 1. Open Provider users. | Title "No provider users mapped yet"; body says comments from unmapped accounts start no runs; an "Add mapping" button. |
| TC-32.2 | permission | mock | Holder of `connection-user-mapping:read` only | 1. Open Provider users. | The empty state shows with no "Add mapping". |

#### BR-33

Not e2e: oldest-of-several selection is proved by unit and integration tests (spec ## Testing).

#### BR-34: Scenario, same identity across follow-up

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-34.1 | positive | local | A is mapped on a board connection (Trello-like) and a code connection (GitLab-like) of project P, with `run:create`; fake provider with separate board and code connections | 1. Post a command on the board ticket as A's board account. 2. Wait for run 1; read its identity line. 3. Post a command comment as the desk's bot on the merge request run 1 opened. 4. Wait for run 2; read its identity line. | Run 1 shows A's code-connection identity; run 2 starts owned by A and shows the same identity. |
| TC-34.2 | positive | local | As TC-34.1 but A has no code mapping | 1-4 as above. | Both runs show A's Agent Desk name and email. |

#### BR-35

Not e2e: fallback order with unusable values is proved by unit and integration tests; the fake pod runs no git (spec ## Testing).

#### BR-36

Not e2e: bot origin matching is proved by integration tests (spec ## Testing); TC-34.1 shows the bot follow-up at the surface.

#### BR-37

Not e2e: no-origin refusals are proved by integration tests (spec ## Testing).

#### BR-38

Not e2e: owner permission recheck is proved by integration tests (spec ## Testing).

#### BR-39

Not e2e: owner who left the org is proved by integration tests (spec ## Testing).

#### BR-40

Not e2e: origin scoping is proved by integration tests (spec ## Testing).

#### BR-41

Not e2e: commenter login never authoring is proved by unit and integration tests (spec ## Testing); TC-19.4 shows it at the surface.

### Open questions

- Q1 (BR-13, TC-13.1, TC-13.2): The sources give no text for the fixed generic reply to a refused commenter. Until answered, the cases assert only that the reply is identical across causes or absent.
- Q2 (BR-19, TC-19.1 to TC-19.4, TC-34.1, TC-34.2): The commit identity is observable only through the pod log line `agentdesk: git identity` named in spec ## Testing; the fake pod runs no git. Until answered, the cases read that log line.
- Q3 (BR-28, TC-28.1): No source names the connect-form labels per provider. Until answered, the case asserts only that no provider OAuth button appears and token methods remain.
- Q4 (BR-8): The API 403 on list, create and delete for a lower role cannot be proved in the mock env (MSW); TC-8.1 covers the page, and the API half is covered by TC-9.2 (local).
- Q5 (BR-5, TC-5.3): The 255-character bound is in the spec, but the field error text for an over-long id is not stated. Until answered, the case asserts a field error and no mapping.
- Q6 (BR-15, TC-15.2): Which project roles lack `run:create` is in the role matrix, not the spec. Until answered, the case uses the roles the rule names (viewer, member).
