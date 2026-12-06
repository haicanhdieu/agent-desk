# 0036. RBAC has three dimensions: permissions, roles and scope

- Status: Accepted
- Date: 2026-11-22
- Source: [RBAC foundation design](../superpowers/specs/2026-11-20-rbac-foundation-design.md) (Tenancy and permission); [org onboarding design](../superpowers/specs/2026-11-21-org-onboarding-design.md); the code in `packages/contracts/src/access.ts`

## Context

[ADR-0031](0031-scoped-rbac-roles-assignments.md) decided scoped RBAC, but its model is spread across bullets about permissions, roles, assignments and the guard. People reading the code or adding a route need one short statement of the model and of how a request is checked against it. This ADR restates and clarifies 0031's model. It does not change any of 0031's decisions.

## Decision

RBAC has three dimensions: **permissions**, **roles** and **scope**.

| Dimension      | What it is                                                                                 | Example                              |
| -------------- | ------------------------------------------------------------------------------------------ | ------------------------------------ |
| **Permission** | One action on one entity: `resource:verb`, with a condition `any` or `own`                 | `run:cancel` (own)                   |
| **Role**       | A named group of permissions; it defines which actions on which entities a user is granted | `admin`, `member`, `viewer`, `owner` |
| **Scope**      | Where the user may use those permissions: the whole org, or one project                    | org, or project P1                   |

An **assignment** is (user, role, scope). Assignments add up; nothing restricts. There is no deny rule.

```text
user ──assignment──► role ──holds──► permissions (resource:verb, any|own)
            │
            └──► scope: org (every project) | project P
```

| Assignment            | Result                                                                 |
| --------------------- | ---------------------------------------------------------------------- |
| `admin` on project P1 | Full permission on every resource inside P1; nothing in other projects |
| `admin` on the org    | Full permission on every resource in every project of the org          |

Two rules from the code make the examples exact:

- **Each permission has a level** (`PERMISSION_LEVEL`). Project-level permissions (project data: runs, agents, skills, rules, setup, `project:read|update`, assignments, `project-audit:read`) count from an org-scope grant (all projects) or a project grant (that project). Org-level permissions (`project:create`, `project:delete`, `connection:*`, `member:*`, `org:update`, `org:delete`, `audit:read`) count only from an org-scope grant. So `admin` on P1 cannot delete P1, create projects, read connections or manage org members.
- **`own`** means the target's owner is the caller: the run's owner, or the setup test's starter. An ownerless run matches only `any`.

### How a request is checked

The route table (`routeAccess` in `packages/contracts/src/route-access.ts`) names the permission and, for project routes, the path param that leads to the project. The guard (`apps/api/src/auth/session.guard.ts` calling `checkTenantAccess` in `apps/api/src/access/check-access.ts`) then decides in this order:

1. Not a member of the active org: 403. A path `:orgId` that is not the active org: 404.
   - Org active ([ADR-0038](0038-suspended-orgs-refused-at-guard-intake-and-first-start.md)): a member of a suspended org, whatever their role, gets 403 with problem type `org-suspended`, before any permission is read. A non-member never reaches this step, so the status is not told to them.
2. Load the caller's grants under `withOrg` (`loadAccess`).
3. The permission is not held anywhere in the org (`holdsAnywhere`, any condition): 403, before any id is looked up. A missing, foreign or malformed id gets the same answer as a real one.
4. Project routes: resolve the target's project and owner in one lookup (`resolveTarget`). Missing, in another org, or outside every scope of the caller (`inScope`): 404.
5. Visible, but `can(access, permission, target)` is false (for example someone else's run under an `own` line): 403.

Lists use `visibleProjects`: `all` with an org-scope grant, else the projects whose grant holds the permission. The terminal follows the same model but closes 4403 for both a missing permission and an out-of-scope project (ADR-0031).

### Where each dimension lives

| Dimension   | Code                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Permission  | `Permission`, `PermissionCondition`, `OWNABLE_PERMISSIONS`, `PERMISSION_LEVEL` in `packages/contracts/src/access.ts`; checks `can`, `holdsAnywhere`, `inScope`, `visibleProjects`                                              |
| Role        | Global templates `role_templates` and `role_template_permissions` (seeded by migration `0026`), copied into per-org `roles` and `role_permissions` by `copyRoleTemplates` (`packages/core/src/access/`) when an org is created |
| Scope       | `role_assignments.scope_type` (`org` or `project`) and `project_id` (migration `0024`); `Scope` in contracts; read per request by `loadAccess`                                                                                 |
| Enforcement | `apps/api/src/access/` (`authorize.ts`, `check-access.ts`, `target-resolver.ts`, `grant-rules.ts`). RLS stays org-only; project scope is enforced in the API guard only                                                        |

"Project admin" is `admin` granted on a project scope, not a separate role. `owner` is assignable only at org scope. Platform permissions (`platform-*`) are never in a tenant role.

### Note: org-wide roles are visible on a project (issue #258, 2026-11-24)

An org-scope role is access to every project, so the project Members page lists the people holding one, read-only and labelled "Organization", next to the people with a project-scope role. The guard is unchanged: `assignment:read` on the project, a project-level permission, 403 before any lookup and 404 for a project out of scope. What a project admin now reads is the role name of an org-scope assignment held by someone in their own org (never its grantor or time, other projects' roles or org-level screens). This does not make any org-level permission come from a project grant: the rows are read-only, and changing or removing an org role stays with `member:update` at org scope. Detail: [project admin space spec](../superpowers/specs/2026-11-23-rbac-project-admin-space-design.md) (BR-4).

### Note: the `public` route kind (issue #400, 2026-12-05)

A route entry can have the kind `public`: no session, no membership, no permission, and no tenant data. Only `GET /api/auth-methods` (`auth.methods`) has it: the sign-in page reads the list of sign-in method ids and display names before anyone has a session. The guard reads the kind from the route entry (`routeEntryFor`), not from a path list, so every `/api` route still has an entry and `apps/api/test/authz.int.test.ts` pins the public set to this one route. Nothing is granted: the guard order above is unchanged for every other kind, and a `public` entry never reaches `checkTenantAccess` (it refuses one).

### Not decided here

- Part of the built-in roles' contents was decided in GitHub issue #216 (2026-11-22): `member` and `viewer` hold no Desk configuration read (`agent:read`, `skill:read`, `rule:read`, `setup:read`), removed by migration `0032`; the resulting matrix is in the [Desk access matrix](../superpowers/specs/2026-11-22-desk-access-matrix.md). Still open: whether the lowest role becomes own-runs-only, and whether `run:read` gains an `own` condition. Until a later decision lands, migrations `0026` and `0032` together are the truth.

## Alternatives considered

No alternatives were weighed for this ADR: it restates the model ADR-0031 chose. 0031's alternatives (better-auth access control, hardcoded roles, project scope in RLS) still apply.

## Consequences

### Positive

- One short statement of the model for reviewers, route authors and the role revision in #216.
- The guard order is written down, so a new route or check can be compared against it.

### Negative

- The word "full" in the examples is limited by permission levels: org-level permissions never take effect from a project grant. Readers must read the level rule, not only the examples.

## Links

- Restates and clarifies: [0031](0031-scoped-rbac-roles-assignments.md)
- Related: [0006](0006-tenant-ready-schema-with-rls.md) (RLS stays org-only), [0035](0035-per-request-org-check-and-auth-allow-list.md) (org check before the access check)
- [RBAC foundation design](../superpowers/specs/2026-11-20-rbac-foundation-design.md) (v1 role matrix)
