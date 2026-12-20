import { ApplicationFailure } from '@temporalio/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { ResourceVector } from '@agentdesk/contracts';
import {
  poolFromConfig,
  runPodConfigFrom,
  setupTestReservation,
  setupTestWorkflowId,
  type Config,
} from '@agentdesk/core';
import { platformOrgAllocations, resourceAllocations, runners, setupTests, withOrg, type Db } from '@agentdesk/db';
import type { ReconcileLogger } from './reconcile.activity';
import type { RequestSlotResult } from './run.activities';
import { limitsFrom, newestUpdate } from './run.activities.impl';
import { requestSlot, type GateSignaller } from './slot.activity';
import type { SetupTestRef } from './setup-test.activities';

export type SetupTestSlotConfig = Pick<
  Config,
  | 'RESOURCE_POOL_CPU_MILLICORES'
  | 'RESOURCE_POOL_MEMORY_MIB'
  | 'RUN_POD_CPU_REQUEST'
  | 'RUN_POD_CPU_LIMIT'
  | 'RUN_POD_MEMORY_REQUEST'
  | 'RUN_POD_MEMORY_LIMIT'
  | 'RUN_POD_EPHEMERAL_STORAGE_LIMIT'
  | 'RUN_POD_WORKSPACE_SIZE_LIMIT'
  | 'RUN_POD_NODE_SELECTOR'
  | 'RUN_POD_TOLERATIONS'
  | 'RUN_POD_RUNTIME_CLASS'
  | 'RUN_POD_USER_NAMESPACE'
>;

/** The failure type of a slot request for a setup test whose row is gone or already ended; the workflow ends its wait on it. */
export const SETUP_TEST_NOT_FOUND = 'SetupTestNotFound';

/**
 * Asks the platform resource gate for the slot a setup test's pod needs: the test's runner's size, else the default test size (`setupTestReservation`) counted
 * against the test's own project, org and the platform pool, like a run's. The limits are read under `withOrg`, filtered
 * by the test's project; the gate's id for the test is its setup test id, and it signals `granted` to the test's workflow.
 */
export async function requestSetupTestSlot(
  deps: { db: Db; gate: GateSignaller; config: SetupTestSlotConfig; log?: ReconcileLogger },
  ref: SetupTestRef,
): Promise<RequestSlotResult> {
  const found = await withOrg(deps.db, ref.orgId, async (tx) => {
    const [test] = await tx
      .select({
        projectId: setupTests.projectId,
        endedAt: setupTests.endedAt,
        runnerSize: runners.size,
        reservedCpu: setupTests.reservedCpuMillicores,
        reservedMemory: setupTests.reservedMemoryMib,
      })
      .from(setupTests)
      .leftJoin(runners, eq(runners.id, setupTests.runnerId))
      .where(and(eq(setupTests.id, ref.setupTestId), eq(setupTests.orgId, ref.orgId)));
    // A test the API already closed (superseded before its workflow started) is as good as gone: it must not queue.
    if (!test || test.endedAt !== null) return undefined;
    const projectRows = await tx
      .select({
        dimension: resourceAllocations.dimension,
        guaranteed: resourceAllocations.guaranteed,
        maximum: resourceAllocations.maximum,
        updatedAt: resourceAllocations.updatedAt,
      })
      .from(resourceAllocations)
      .where(and(eq(resourceAllocations.orgId, ref.orgId), eq(resourceAllocations.projectId, test.projectId)));
    // Platform data without RLS: only this org's rows are read.
    const orgRows = await tx
      .select({
        dimension: platformOrgAllocations.dimension,
        guaranteed: platformOrgAllocations.guaranteed,
        maximum: platformOrgAllocations.maximum,
        updatedAt: platformOrgAllocations.updatedAt,
      })
      .from(platformOrgAllocations)
      .where(eq(platformOrgAllocations.targetOrgId, ref.orgId));
    // One size for the whole test: the first admission records it, and every later ask, the pod and a restored lease use it.
    let vector: ResourceVector;
    if (test.reservedCpu !== null && test.reservedMemory !== null) {
      vector = { cpuMillicores: test.reservedCpu, memoryMiB: test.reservedMemory };
    } else {
      vector = setupTestReservation(runPodConfigFrom(deps.config), test.runnerSize ?? null);
      const written = await tx
        .update(setupTests)
        .set({ reservedCpuMillicores: vector.cpuMillicores, reservedMemoryMib: vector.memoryMiB })
        .where(
          and(
            eq(setupTests.id, ref.setupTestId),
            eq(setupTests.orgId, ref.orgId),
            isNull(setupTests.reservedCpuMillicores),
          ),
        )
        .returning({ id: setupTests.id });
      // Another attempt recorded a size first: ask for that one, so the gate, the pod and a restored lease agree.
      if (written.length === 0) {
        const [stored] = await tx
          .select({ cpu: setupTests.reservedCpuMillicores, memory: setupTests.reservedMemoryMib })
          .from(setupTests)
          .where(and(eq(setupTests.id, ref.setupTestId), eq(setupTests.orgId, ref.orgId)));
        if (stored?.cpu != null && stored.memory != null) {
          vector = { cpuMillicores: stored.cpu, memoryMiB: stored.memory };
        }
      }
    }
    return { projectId: test.projectId, vector, projectRows, orgRows };
  });
  if (!found) throw ApplicationFailure.nonRetryable('setup test not found', SETUP_TEST_NOT_FOUND);
  const orgVersion = newestUpdate(found.orgRows);
  const projectVersion = newestUpdate(found.projectRows);
  return requestSlot(
    deps.gate,
    {
      runId: ref.setupTestId,
      workflowId: setupTestWorkflowId(ref.setupTestId),
      orgId: ref.orgId,
      projectId: found.projectId,
      vector: found.vector,
      kind: 'new',
      seed: {
        project: found.projectRows.length === 0 ? null : limitsFrom(found.projectRows),
        org: limitsFrom(found.orgRows),
        pool: poolFromConfig(deps.config),
        ...(orgVersion === undefined ? {} : { orgVersion }),
        ...(projectVersion === undefined ? {} : { projectVersion }),
      },
    },
    deps.log,
  );
}
