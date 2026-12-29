# 0104. Access control (RBAC)

- Status: Accepted
- Last verified: the public route kind on 2026-12-29 against d7c8a500; the hidden runner network profile request rows (Audit) on 2026-12-28 against 031e8864; the rest 2026-12-23 against cf45e5f4
- Replaces: ADR-0036, ADR-0031 (roles and assignments), ADR-0037 (platform permissions)

## Scope

The permission model and how every route, stream and terminal is checked against it: permissions and their levels, built-in roles, assignments and scope, grant rules, route-access kinds and the guard order. Sign-in, the active org, platform admins and suspension are in [0103](0103-identity-sign-in-and-orgs.md). RLS and `withOrg` are in [0102](0102-tenancy-and-data-access.md). Who may trigger a run from a ticket comment is in [0106](0106-ticket-intake-and-triggers.md).

## Decision

### Model

- RBAC has three parts. A **permission** is `resource:verb` with a condition `any` or `own`. A **role** is a named set of permission lines. A **scope** is the whole org or one project. An **assignment** is (user, role, scope) inside one org. Assignments add up; there is no deny. `packages/contracts/src/access.ts`
- Permissions and roles MUST change only in `packages/contracts/src/access.ts` plus a new migration that seeds the templates and every org's built-in roles, with this ADR updated. Never grant access in a handler. `packages/contracts/src/access.ts`, `packages/db/migrations/0026_seed_role_templates.sql`

### Permission levels

- Each permission has a level (`PERMISSION_LEVEL`). **Org level**, counted only from an org-scope grant: `project:create`, `project:delete`, `member:read|create|update|delete`, `org:update`, `org:delete`, `audit:read`, `resource-allocation:read|update`, `plugin-setting:read|update`, `secret-policy:read|update`. `packages/contracts/src/access.ts`
- `plugin-setting:read` and `plugin-setting:update` let an org switch plugins on or off for itself (`/api/orgs/:orgId/plugins`); `owner` and `admin` hold them. The platform switch uses `platform-setting:*` on platform routes ([0114](0114-plugin-availability.md)). `packages/contracts/src/route-access.ts`
- `secret-policy:read` and `secret-policy:update` read and set the org's rule for Exposed runner secrets (`allowed`, `owner_only`, `forbidden`; `/api/orgs/:orgId/secret-policy`); `owner` holds both, `admin` only the read. `owner_only` is decided with org-level `secret-policy:update`, so a project grant never lets someone add an Exposed secret under it. The project route that tells a caller what the rule means for them (`/api/projects/:projectId/secret-policy`) needs project-level `setup:read`. How the rule is applied is in [0107](0107-run-sandbox-and-secrets.md). `packages/contracts/src/route-access.ts`, `apps/api/src/orgs/secret-policy.service.ts`
- **Project level**, counted from an org-scope grant (every project) or a project grant (that project): every other tenant permission, including `connection:create|read`, `connection-user-mapping:read|create|delete`, `secret:update`, `assignment:*` and `project-audit:read`. So `admin` on P1 manages P1's connections but cannot delete P1, create projects or manage org members. `packages/contracts/src/access.ts`
- **Platform level** (`platform-*`) is never in a tenant role: `can` and `holdsAnywhere` always answer false for it, and `loadAccess` drops such a line with a warning. Platform routes check the platform-admin table instead ([0103](0103-identity-sign-in-and-orgs.md)). `packages/contracts/src/access.ts`, `packages/core/src/access/load-access.ts`
- `own` applies to `run:update`, `run:cancel` and `terminal:attach` (`OWNABLE_PERMISSIONS`). It matches when the target's owner is the caller: the run's owner, or the setup test's starter. An ownerless run matches only `any`. `packages/contracts/src/access.ts`, `apps/api/src/access/target-resolver.ts`

### Roles

- Roles are per-org rows copied from global templates (`role_templates`, `role_template_permissions`) when an org is created. The app may only SELECT and INSERT roles; no API edits a role. `packages/core/src/access/copy-role-templates.ts`, `packages/db/migrations/0025_rbac_rls_functions.sql`
- The built-in roles, as seeded by migrations 0026, 0032, 0035, 0036, 0053, 0062, 0075 and 0089:

| Role     | Assignable at | Holds                                                                                            |
| -------- | ------------- | ------------------------------------------------------------------------------------------------ |
| `owner`  | org only      | every tenant permission, `any`                                                                   |
| `admin`  | org, project  | every tenant permission except `org:delete` and `secret-policy:update`, `any`                    |
| `member` | org, project  | `project:read`, `run:read`, `run:create`; `run:update`, `run:cancel`, `terminal:attach` as `own` |
| `viewer` | org, project  | `project:read`, `run:read`                                                                       |

- `member` and `viewer` hold no Desk configuration read (`agent:read`, `skill:read`, `rule:read`, `setup:read`). The per-route result of each role is pinned by the role matrix test, which a seed change or route change that widens access fails. `packages/contracts/src/role-matrix.test.ts`, `packages/core/test/access/role-templates.int.test.ts`
- "Project admin" is `admin` on a project scope, not a separate role. Project members are the people with a project-scope assignment; there is no project membership table. Org-scope holders are listed on a project's Members page read-only. `apps/api/src/assignments/project-members.service.ts`

### Grant rules

- To grant or revoke a role at a scope, a member MUST hold `assignment:create` (or `:delete`) there, and MUST hold every line of that role that takes effect at that scope (`own` is covered by `own` or `any`; org-level lines are skipped at project scope). Only an org-scope `owner` grants or revokes `owner`. An invitation passes the same rules for its role and scope, and an org-scope invitation also needs `member:create`. `apps/api/src/access/grant-rules.ts`, `apps/api/src/invitations/invitations.service.ts`
- The person must already be an org member (a `member` row) to get an assignment; invitations create that row on acceptance. `apps/api/src/assignments/assignments.service.ts`
- A platform admin acting through `/api/platform/*` is not bound by the grant rules. `apps/api/src/assignments/assignments.service.ts`, `apps/api/src/invitations/invitations.service.ts`

### Route access

- Every contracts route MUST have a `routeAccess` entry. The table is typed `Record<RouteKey, RouteAccess>`, so a missing key fails typecheck, and tests pin each entry and check that every `/api` controller route has one. `packages/contracts/src/route-access.ts`, `packages/contracts/src/route-access.test.ts`, `apps/api/test/authz.int.test.ts`
- The guard finds the entry by HTTP method and the matched route pattern, never the raw URL. An `/api` route with no entry is 403 for a signed-in caller. `/dev/*` routes are their own kind. `apps/api/src/access/route-entry.ts`
- The kinds, and what each checks:

| Kind           | Checks                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `project`      | full guard order; the target's project comes from the named param (`projectId`, `runId`, `ruleId`, `agentId`, `setupTestId`, `runnerId`) |
| `project-list` | permission held anywhere; the handler scopes the list with `visibleProjects`                                                             |
| `org`          | permission held at org scope                                                                                                             |
| `org-admin`    | any one of the listed permissions held anywhere; the handler then narrows the result or applies the grant rules                          |
| `self`         | membership only (or empty grants with no active org); `GET /api/me/access`                                                               |
| `user`         | session only, no org, no membership, org header ignored; own invitations, `me.platform`, `providers.list`, the install callback          |
| `platform`     | session and a verified email in `platform_admins`; no org check                                                                          |
| `public`       | nothing; `GET /api/auth-methods`, `loginSetup.plugins`, `loginSetup.create` (the setup handler checks `x-setup-code`, 0103)              |

- The install callback (`GET /api/connections/:provider/callback`) is a `user` route because its org and project are in the signed state, not the session. Its service checks membership, suspension and `connection:create` on that project itself. `apps/api/src/access/route-entry.ts`, `apps/api/src/connections/connections.service.ts`

### Guard order

- For tenant routes the guard MUST decide in this order: 401 no session; 409 `org-mismatch`; 403 no active org; 403 not a member; 403 `org-suspended`; 404 path `:orgId` that is not the active org; 403 permission not held anywhere, before any id is looked up; 404 target missing, in another org or outside every scope of the caller; 403 visible but `can` is false (for example someone else's run under an `own` line). Another org's record is never 403. `apps/api/src/auth/session.guard.ts`, `apps/api/src/access/check-access.ts`, `apps/api/src/access/authorize.ts`
- A missing, foreign or malformed id gets the same answer as a real one; the 403 body never names the missing permission. `apps/api/src/access/authorize.ts`
- `runnerId` resolves to the runner's project in the target resolver; another project's or org's runner is 404 after the permission check. Duplicating a runner (`runners.create` with `sourceRunnerId`) needs `secret:update` as well as `setup:update`; the service checks it with `can` before it reads the source and refuses with 403. Changing a runner's size needs `project:update` (`runners.size`). `packages/contracts/src/route-access.ts`, `apps/api/src/access/target-resolver.ts`, `apps/api/src/runners/runners.service.ts`
- The terminal (run and setup test) runs the same `checkTenantAccess`. It closes 4401 when there is no session and 4412 on an org mismatch; every access refusal after those closes 4403, whatever the reason. `apps/api/src/terminal/terminal.gateway.ts`
- A comment on a ticket takes the bot-comment owner path ([0106](0106-ticket-intake-and-triggers.md)) only when it is from the desk's own account, decided by the plugin on a stable provider account id, never on display text; on a board with its own connection (not the code connection) a comment the plugin flags as the desk's own is treated as a person's, so the connected account's person is resolved through the provider-user mapping. `packages/core/src/router/desk-author.ts`, `personalBoardEvent` in `packages/core/src/intake/process-ticket-event.ts`
- Lists MUST be scoped with `visibleProjects`: `all` for an org-scope grant holding the permission, else the projects whose grant holds it. `packages/contracts/src/access.ts`, `apps/api/src/projects/projects.service.ts`

### Audit

- `audit:read` (org level) reads the org audit log; `project-audit:read` (project level) reads the rows tagged with that project in `audit_log.project_ids`. `apps/api/src/audit/audit.service.ts`
- Audit payloads are redacted on write and again on read, and the view is built field by field; change values come only from an explicit allow-list. The request rows of a runner network profile save (`PUT runners.networkProfile`, and `PUT runners.networkAccess` of the removed route, whose rows are still stored) are stored but listed on no audit page: the typed `project.runner_network.updated` entry says it and names the profile (`networkProfile`, read from that entry only), and an unchanged save shows nothing. An invitee email is shown only to an org-level `member:read` holder, or to a holder of `assignment:read` on every project the invitation lists. `apps/api/src/audit/audit-entry.ts`, `apps/api/src/audit/audit-view.ts`, `apps/api/src/audit/audit-changes.ts`, `apps/api/src/audit/audit.service.ts`

## Why

- One permission list in contracts drives the api guard, the terminal, intake and the web's show/hide, so they cannot disagree.
- Checking the permission before any lookup means a refusal never depends on whether a target exists.
- Project scope lives in the guard, not RLS, because it depends on per-user grants.
- Rejected: better-auth access control and its invitation plugin (one role string per member, no project scope); hard-coded roles (new orgs copy roles from data); project scope in RLS.

## Consequences and known gaps

- The examples "admin on P1 has full access to P1" are limited by levels: org-level permissions never come from a project grant.
- There is no `connection:update` or `connection:delete`: `connection:create` covers changing credentials, removing a connection and webhook configuration.
- `org:delete` is seeded for `owner` but has no route.
- An unauthenticated call to an unknown `/api` route gets 401, not 403.
- A comment on a separate board by the connected account counts as the mapped person, not the origin-run owner. A run pod could still post as that person (project secrets in the run Secret, or one provider account behind two connections); the mapping, permission and run limits still apply ([0106](0106-ticket-intake-and-triggers.md)).
- `role_permissions` cannot be updated or deleted by the app, so a role change needs a migration.

## Related

- [0102](0102-tenancy-and-data-access.md), [0103](0103-identity-sign-in-and-orgs.md), [0105](0105-provider-plugins-and-connections.md), [0114](0114-plugin-availability.md), [0106](0106-ticket-intake-and-triggers.md), [0110](0110-live-view-terminal-sse-transcript.md)
- Issues #216 (Desk configuration reads), #258 (org roles on project Members), #400 (public route kind), #440 (mapping permissions), #515 (plugin availability)
