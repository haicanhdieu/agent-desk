import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { SIGNAL } from '@agentdesk/core';
import { organization, platformOrgAllocations, resourceAllocations, runs, withOrg, type Db } from '@agentdesk/db';
import type { Lease, RestoreLeasesPayload, SetAllocationPayload } from '../workflows/resource-gate-algo';
import { limitsFrom, newestUpdate } from './run.activities.impl';

/** Statuses in which a run holds its resources at the gate (the same list as HOLDING_STATUSES in run-status.activity). */
const HOLDING_STATUSES = ['starting', 'running', 'idle', 'done'];

/** What the gate needs from its workflow handle: send one signal. */
export interface GateSignaller {
  signal(name: string, ...args: unknown[]): Promise<void>;
}

async function orgIds(db: Db): Promise<string[]> {
  const rows = await db.orm.select({ id: organization.id }).from(organization);
  return rows.map((r) => r.id);
}

/** Runs that still hold capacity: a holding status and a full reservation. One `withOrg` per org. */
export async function readHeldLeases(db: Db): Promise<Lease[]> {
  const leases: Lease[] = [];
  for (const orgId of await orgIds(db)) {
    const rows = await withOrg(db, orgId, (tx) =>
      tx
        .select({
          runId: runs.id,
          projectId: runs.projectId,
          cpu: runs.reservedCpuMillicores,
          mem: runs.reservedMemoryMib,
        })
        .from(runs)
        .where(
          and(
            eq(runs.orgId, orgId),
            inArray(runs.status, HOLDING_STATUSES),
            isNotNull(runs.reservedCpuMillicores),
            isNotNull(runs.reservedMemoryMib),
          ),
        ),
    );
    for (const r of rows) {
      if (r.cpu === null || r.mem === null) continue;
      leases.push({
        runId: r.runId,
        orgId,
        projectId: r.projectId,
        vector: { cpuMillicores: r.cpu, memoryMiB: r.mem },
      });
    }
  }
  return leases;
}

/**
 * The saved limits of the orgs and projects the leases belong to, as `setAllocation` payloads. A tenant with no saved
 * rows yields no payload (the next seed fills it). Reads only the lease orgs' rows, each through `withOrg`.
 */
export async function readRestoreLimits(db: Db, leases: readonly Lease[]): Promise<SetAllocationPayload[]> {
  const projectsByOrg = new Map<string, Set<string>>();
  for (const l of leases) projectsByOrg.set(l.orgId, (projectsByOrg.get(l.orgId) ?? new Set()).add(l.projectId));
  const out: SetAllocationPayload[] = [];
  for (const [orgId, projectIds] of projectsByOrg) {
    const { orgRows, projectRows } = await withOrg(db, orgId, async (tx) => {
      // Platform data without RLS: only this org's rows are read.
      const orgRows = await tx
        .select({
          dimension: platformOrgAllocations.dimension,
          guaranteed: platformOrgAllocations.guaranteed,
          maximum: platformOrgAllocations.maximum,
          updatedAt: platformOrgAllocations.updatedAt,
        })
        .from(platformOrgAllocations)
        .where(eq(platformOrgAllocations.targetOrgId, orgId));
      const projectRows = await tx
        .select({
          projectId: resourceAllocations.projectId,
          dimension: resourceAllocations.dimension,
          guaranteed: resourceAllocations.guaranteed,
          maximum: resourceAllocations.maximum,
          updatedAt: resourceAllocations.updatedAt,
        })
        .from(resourceAllocations)
        .where(and(eq(resourceAllocations.orgId, orgId), inArray(resourceAllocations.projectId, [...projectIds])));
      return { orgRows, projectRows };
    });
    const orgVersion = newestUpdate(orgRows);
    if (orgVersion !== undefined) {
      out.push({ orgId, projectId: null, limits: limitsFrom(orgRows), version: orgVersion });
    }
    for (const projectId of projectIds) {
      const rows = projectRows.filter((r) => r.projectId === projectId);
      const version = newestUpdate(rows);
      if (version !== undefined) out.push({ orgId, projectId, limits: limitsFrom(rows), version });
    }
  }
  return out;
}

/** Re-send limits (versioned, so stale ones are dropped), then the leases in one signal. Nothing held, nothing sent. */
export async function restoreGate(deps: { db: Db; gate: GateSignaller }): Promise<void> {
  const leases = await readHeldLeases(deps.db);
  if (leases.length === 0) return;
  for (const payload of await readRestoreLimits(deps.db, leases)) {
    await deps.gate.signal(SIGNAL.setAllocation, payload);
  }
  const restore: RestoreLeasesPayload = { leases };
  await deps.gate.signal(SIGNAL.restoreLeases, restore);
}
