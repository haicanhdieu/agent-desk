# 0102. Tenancy and data access

- Status: Accepted
- Last verified: the tenant table list, the tables outside RLS, the definer functions and the checksum list on 2026-12-29 against d7c8a500; the rest 2026-12-23 against cf45e5f4
- Replaces: ADR-0006, ADR-0007, ADR-0044 (table side), ADR-0048 (table side), ADR-0037 (table side), ADR-0040 §7 (price tables)

## Scope

How tenant data is stored and reached in Postgres: database roles, row-level security (RLS), `withOrg`, the tables that sit outside RLS, the `SECURITY DEFINER` functions that cross tenants, and how migrations are written. Who may call which route is in [0104](0104-access-control-rbac.md). Orgs, sign-in and platform admins are in [0103](0103-identity-sign-in-and-orgs.md). How the resource gate uses the allocation tables is in [0109](0109-capacity-and-admission.md).

## Decision

### Database roles

- `agentdesk_owner` owns the database and every table, and runs the migrations. `agentdesk_app` is the role the api and worker connect as: `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`, not an owner, with `USAGE` on `public` and per-table DML grants only. `packages/db/src/bootstrap.ts`, `apps/api/src/migrate.ts`
- `bootstrapDatabase` creates or alters both roles (and `temporal`) on every migrate run, so a rotated password takes effect. Role names are constants, and passwords are passed as escaped literals. `packages/db/src/bootstrap.ts`

### RLS on tenant tables

- Every tenant table MUST have `org_id uuid not null`, `ENABLE` and `FORCE ROW LEVEL SECURITY`, and the policy `org_isolation` with `USING` and `WITH CHECK` set to `org_id = nullif(current_setting('app.org_id', true), '')::uuid`. `packages/db/src/schema/app.ts`, `packages/db/src/schema/access.ts`
- A catalog test fails when any table with an `org_id` column lacks RLS, FORCE or an `org_isolation` policy for all commands. `packages/db/test/tenant-isolation-catalog.int.test.ts`
- The tenant tables today: `connections`, `webhook_targets`, `provider_user_mappings`, `projects`, `agents`, `rules`, `inbound_events`, `runs`, `run_events`, `run_transcript_entries`, `run_usage_entries`, `run_activity`, `run_activity_state`, `setup_tests`, `setup_test_events`, `poll_cursors`, `audit_log`, `setup_script_versions`, `project_env_vars`, `runners`, `runner_network_profiles`, `run_comment_claims`, `run_change_requests`, `run_blocked_sites`, `pending_triggers`, `resource_allocations`, `terminal_leases`, `roles`, `role_permissions`, `role_assignments`, `invitations`, `org_plugin_settings`, `org_secret_policies`. `packages/db/src/schema/app.ts`, `packages/db/src/schema/access.ts`
- `runners` (the named runners of a project: size and default flag; `project_env_vars`, `setup_script_versions`, `setup_tests`, `rules` and `runs` point at it by `runner_id`) is a project-scope tenant table under `org_isolation`. Its name is unique per project (case-insensitive) and at most one runner per project is the default. A trigger fills a null `runner_id` on env, script-version and setup-test inserts with the project's default runner. `packages/db/src/schema/app.ts`, `packages/db/migrations/0081_runners.sql`
- `inbound_events.org_id` is nullable. A second policy, `intake_null_org_insert`, lets the app insert a row with a null org (an event for no known project). That row is then invisible to every tenant, and the insert may not use `RETURNING`. `packages/db/src/schema/app.ts`, `packages/core/src/intake/process-ticket-event.ts`
- RLS covers the org only. Project data MUST also be filtered by `project_id` in the query, and the project must be checked against the caller's access ([0104](0104-access-control-rbac.md)). `apps/api/src/projects/project-access.ts`, `apps/api/src/access/target-resolver.ts`

### Reaching tenant data

- Tenant tables MUST be read and written only inside `withOrg(db, orgId, fn)`. It refuses an org id that is not a uuid, opens a transaction and sets `app.org_id` transaction-locally, so the setting never leaks to the next use of a pooled connection. `packages/db/src/withOrg.ts`
- The `orgId` comes from the session, a workflow input or a verified webhook route, never from a request body. `apps/api/src/auth/session.guard.ts`
- The plain handle (`db.orm`, `db.pool`) is allowed only for the non-tenant tables below and for the definer functions. On a tenant table it sees no rows and cannot write, because `app.org_id` is unset, except the null-org `inbound_events` insert. `packages/db/src/client.ts`
- A record of another org is hidden by RLS and answers 404, the same as a missing one. `apps/api/src/access/target-resolver.ts`

### Tables outside RLS

These have no `org_id` and no RLS. Access rests on the grants and on the code that reads them.

| Table                                                                                             | `agentdesk_app` grants         | Who reaches it                                        |
| ------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------- |
| better-auth: `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation` | SELECT, INSERT, UPDATE, DELETE | better-auth, the membership check, org services       |
| `role_templates`, `role_template_permissions`                                                     | SELECT                         | copied into each new org's roles                      |
| `platform_admins`                                                                                 | SELECT, INSERT, DELETE         | platform-admin check, sign-up gate, platform routes   |
| `platform_login_methods`                                                                          | SELECT, INSERT, UPDATE, DELETE | platform routes, sign-in                              |
| `platform_plugin_settings`                                                                        | SELECT, INSERT, UPDATE, DELETE | platform routes, plugin availability check            |
| `platform_audit_log`                                                                              | SELECT, INSERT                 | platform routes (append-only)                         |
| `platform_org_allocations`                                                                        | SELECT, INSERT, UPDATE         | platform routes; org code filtered by `target_org_id` |
| `platform_prompt_templates`                                                                       | SELECT, INSERT, UPDATE, DELETE | platform routes, intake                               |
| `model_price_versions`                                                                            | SELECT, INSERT, UPDATE         | worker only (price sync, usage recording)             |
| `model_prices`                                                                                    | SELECT, INSERT                 | worker only; rows never change                        |

- Code that reads one org's row from a table outside RLS MUST filter by that org itself (`organization.id`, `member.organization_id`, `platform_org_allocations.target_org_id`). `apps/api/src/access/check-access.ts`, `apps/api/src/projects/projects.service.ts`, `apps/worker/src/activities/gate-restore.activity.ts`
- A column that names an org on a platform table is called `target_org_id`, never `org_id`, so no RLS tooling treats the table as tenant data. `packages/db/src/schema/platform.ts`

### Cross-tenant functions

- Exactly six `SECURITY DEFINER` functions cross tenants. Each is owned by `agentdesk_owner`, pins `search_path = public, pg_temp`, has `EXECUTE` revoked from `PUBLIC` and granted to `agentdesk_app` only, and returns ids, counts or times, never text. `packages/db/src/functions.ts`

| Function                                             | Used by                            | Returns                                                                                                        |
| ---------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `resolve_project(provider, external_id, path, side)` | webhook and poll intake            | `(org_id, project_id)` of each project whose board or code side uses a connection that the project itself owns |
| `queued_runs_without_workflow(seconds)`              | outbox sweep                       | `(org_id, run_id)`                                                                                             |
| `waiting_pending_triggers()`                         | pending trigger sweep              | `(org_id, id)` of waiting pending triggers                                                                     |
| `pending_invitations_for_email(email)`               | sign-up gate, the invitee's list   | `(id, org_id)` of pending, unexpired invitations                                                               |
| `invitation_org_for_email(id, email)`                | the invitee's get, accept, decline | the org id, in any status, or null                                                                             |
| `platform_org_stats(org_ids)`                        | platform org directory             | counts, last queue time, earliest org owner; at most 100 ids                                                   |

- FORCE RLS binds the owner too, so the definer reads through `TO agentdesk_owner` SELECT policies, each matching only while its function runs (the function sets the transaction-local `agentdesk.definer_fn` to its own name and clears it afterwards, so the owner role sees no tenant row otherwise): `definer_resolve_project` on `connections` and `projects`; `definer_platform_stats` on `projects` and `runs`; `definer_queued_sweep` on `runs` (queued rows with no workflow only); `definer_waiting_triggers_sweep` on `pending_triggers` (waiting rows only); `definer_read` on `invitations` (pending and unexpired only); `definer_read_lookup` on `invitations` (only the id the function sets in `agentdesk.invitation_lookup`); `platform_stats_read` on `role_assignments` and `roles` (org-scope `owner` rows only). `packages/db/migrations/0001_roles_rls_functions.sql`, `packages/db/migrations/0025_rbac_rls_functions.sql`, `packages/db/migrations/0031_invitation_org_for_email.sql`, `packages/db/migrations/0042_platform_org_stats.sql`, `packages/db/migrations/0070_definer_read_narrow.sql`, `packages/db/migrations/0085_comment_claims_pending_triggers.sql`
- A new cross-tenant read MUST be a new definer function with the same hardening, and needs an ADR update. For data that is not tenant data, a platform table filtered by org (as `platform_org_allocations` is) MAY be used, only with a cross-org security test for each reader and `review:sensitive`. `packages/db/migrations/0066_resolve_project_owner_guard.sql`

### Schema and migrations

- Drizzle ORM and drizzle-kit in `packages/db`. drizzle-kit generates the tables, ENABLE and policies; `FORCE ROW LEVEL SECURITY`, grants, definer functions, owner policies and data seeds are written by hand in the migration SQL. `packages/db/drizzle.config.ts`, `packages/db/migrations`
- Migrations run as `agentdesk_owner` through the api image's migrate entrypoint, after `bootstrapDatabase`. `apps/api/src/migrate.ts`, `packages/db/src/migrate.ts`
- An applied migration MUST NOT be edited; add a new one. A data migration that touches tenant tables sets `app.org_id` per org inside a `DO` loop. `packages/db/test/applied-migrations.sha256`, `packages/db/migrations/0035_seed_audit_read.sql`
- Every new tenant table needs a cross-org RLS test (org A reads and writes nothing of org B, and a query without `withOrg` sees nothing). `packages/db/test/rls.int.test.ts`

## Why

- RLS makes the database, not each query, the tenant boundary. A missed `where org_id` still returns nothing, and a plain-handle query on a tenant table fails closed.
- FORCE RLS binds the table owner too, so even the definer functions see only what an explicit owner policy allows.
- Platform tables stay outside RLS because a platform admin acts across orgs.
- Project scope is not in RLS: it depends on per-user grants, which the api guard owns.
- Rejected: project scope in RLS; a single-owner schema without `org_id` (retrofitting a tenant key later is the expensive migration).

## Consequences and known gaps

- No lint rule stops code from using the plain handle on a tenant table; the catalog test and RLS cover the database side only. Not built.
- The checksum test that stops edits to applied migrations covers only the files listed in `packages/db/test/applied-migrations.sha256`: `0000` to `0046`, `0079` to `0082`, `0088` to `0092`, `0094` to `0098` and `0102` to `0105`. The others rely on review.
- The doc comment of `resolveProjects` in `packages/db/src/functions.ts` still describes orgs sharing one installation; the function now matches only projects that own the connection.

## Related

- [0103](0103-identity-sign-in-and-orgs.md), [0104](0104-access-control-rbac.md), [0106](0106-ticket-intake-and-triggers.md), [0109](0109-capacity-and-admission.md), [0111](0111-agents-models-prompts-usage.md)
- Issues #367 (org allocations), #406 (platform prompt templates)
