# 0047. Platform prompt templates live in a table without `org_id`, snapshotted per run at intake

- Status: Accepted
- Date: 2026-12-05
- Source: [Admin ticket prompt design](../superpowers/specs/2026-12-05-admin-ticket-prompt-design.md); [plan](../superpowers/plans/2026-12-05-admin-ticket-prompt.md); issue #406

## Context

A platform admin edits the system part of the prompt that every ticket run receives. The text belongs to the platform, not to an org, so it has no tenant to scope it to. This amends the platform table list in [0037](0037-platform-admins-in-database.md) and `database.md` §2, as [0044](0044-platform-org-allocations-table.md) did.

## Decision

- **New platform table `platform_prompt_templates`** (`id`, `purpose`, `template`, `updated_at`, `updated_by`). It has no `org_id` column and no RLS; `agentdesk_app` gets SELECT, INSERT, UPDATE and DELETE. `purpose` is unique and checked against `('ticket-execution')`, so there is at most one row per purpose. A missing row means the built-in default text. The precedent is `platform_org_allocations`.
- **Access.** Platform admins reach it through `scope: 'platform'` routes. Intake reads it through the plain db handle (no `withOrg`, there is no org).
- **Snapshot at intake.** Intake copies the saved text into `runs.prompt_template` (null for the default) when it creates the run, inside the org-scoped `runs` row. The worker renders that snapshot, so a later save, restore or delete never changes a run that already exists, and a retry or resume renders the same prompt.

## Consequences

The table is outside the tenant-isolation net, so it is reachable only through platform routes and the intake reader, and is covered by security tests. The text is shared by all orgs, so it must never hold secrets or tenant data. The change touches migrations and intake: a sensitive path, `review:sensitive` and a high-effort security review.
