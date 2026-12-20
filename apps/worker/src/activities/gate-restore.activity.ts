import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { SIGNAL, setupTestWorkflowId } from '@agentdesk/core';
import type { ResourceVector } from '@agentdesk/contracts';
import {
  organization,
  platformOrgAllocations,
  resourceAllocations,
  runners,
  runs,
  setupTests,
  withOrg,
  type Db,
} from '@agentdesk/db';
import type { Lease, RestoreLeasesPayload, SetAllocationPayload } from '../workflows/resource-gate-algo';
import { limitsFrom, newestUpdate } from './run.activities.impl';
import { HOLDING_STATUSES } from './run-status.activity';

/** What the gate needs from its workflow handle: send one signal. */
export interface GateSignaller {
  signal(name: string, ...args: unknown[]): Promise<void>;
}

async function orgIds(db: Db): Promise<string[]> {
  const rows = await db.orm.select({ id: organization.id }).from(organization);
  return rows.map((r) => r.id);
}

/**
 * Runs that still hold capacity: a holding status and a full reservation. One `withOrg` per org. With `setupTestSize`,
 * also the setup tests whose pod lives (status `running`, not ended), each at the size recorded when it was admitted, else its runner's size, else that size, and signalled at its own workflow.
 */
export async function readHeldLeases(db: Db, setupTestSize?: ResourceVector): Promise<Lease[]> {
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
    if (setupTestSize === undefined) continue;
    const tests = await withOrg(db, orgId, (tx) =>
      tx
        .select({
          id: setupTests.id,
          projectId: setupTests.projectId,
          runnerSize: runners.size,
          reservedCpu: setupTests.reservedCpuMillicores,
          reservedMemory: setupTests.reservedMemoryMib,
        })
        .from(setupTests)
        .leftJoin(runners, eq(runners.id, setupTests.runnerId))
        .where(and(eq(setupTests.orgId, orgId), eq(setupTests.status, 'running'), isNull(setupTests.endedAt))),
    );
    for (const t of tests) {
      leases.push({
        runId: t.id,
        workflowId: setupTestWorkflowId(t.id),
        orgId,
        projectId: t.projectId,
        vector:
          t.reservedCpu !== null && t.reservedMemory !== null
            ? { cpuMillicores: t.reservedCpu, memoryMiB: t.reservedMemory }
            : t.runnerSize
              ? { cpuMillicores: t.runnerSize.cpuMillicores, memoryMiB: t.runnerSize.memoryMiB }
              : setupTestSize,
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
export async function restoreGate(deps: {
  db: Db;
  gate: GateSignaller;
  /** What a live setup test holds; absent means setup tests are not restored. */
  setupTestSize?: ResourceVector;
}): Promise<void> {
  const leases = await readHeldLeases(deps.db, deps.setupTestSize);
  if (leases.length === 0) return;
  for (const payload of await readRestoreLimits(deps.db, leases)) {
    await deps.gate.signal(SIGNAL.setAllocation, payload);
  }
  const restore: RestoreLeasesPayload = { leases };
  await deps.gate.signal(SIGNAL.restoreLeases, restore);
}
