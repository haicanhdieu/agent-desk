# 0044. Org allocations live in a platform table without `org_id`

- Status: Accepted
- Date: 2026-12-01
- Source: [Hierarchical resource allocation design](../superpowers/specs/2026-12-01-hierarchical-resource-allocation-design.md) (Architecture: Data model, Other decisions); [plan](../superpowers/plans/2026-12-01-hierarchical-resource-allocation.md); issue #367

## Context

A platform admin sets every org's guaranteed and maximum CPU and RAM in one save, and the save must check the sum of all guarantees against the pool atomically. Under RLS a `withOrg` transaction sees one org only. This amends the platform table list in [0037](0037-platform-admins-in-database.md) and `database.md` §2.

## Decision

- **New platform table `platform_org_allocations`** (`target_org_id`, `dimension`, `guaranteed`, `maximum`, `version`, audit columns). It has no `org_id` column and no RLS; `agentdesk_app` gets SELECT, INSERT and UPDATE. The precedent is `platform_audit_log`.
- **Access.** Platform admins reach it through `scope: 'platform'` routes (`platform-resource:read|update`). An org reads its own row only through api code that filters by the session `orgId`, and the run workflow's config load reads the org row by `orgId`. Every other limit table (`resource_allocations`) is project-scoped with RLS by `org_id`.
- **Why not a `SECURITY DEFINER` function.** The cross-org sum would need a sixth such function, the costlier security path.
- **Guards.** One transaction per bulk save, a `version` check for stale saves, and one `platform_audit_log` row per changed org. A missing row is read as 0/0 (fail closed).

## Consequences

The table is outside the tenant-isolation net, so reads by org code must filter by the session org and are covered by security tests. The change is a sensitive path: `review:sensitive` and a high-effort security review.
