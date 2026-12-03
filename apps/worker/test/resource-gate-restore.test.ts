import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import type { WorkflowHandle, WorkflowHandleWithFirstExecutionRunId } from '@temporalio/client';
import { WORKFLOW, resourceGateWorkflowId, runWorkflowId } from '@agentdesk/core';
import type { AllocationLimits, ResourceVector } from '@agentdesk/contracts';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import * as signals from '../src/workflows/signals';
import { grantsQuery, stopSignal } from './stub-workflows';
import { gateTotals, resourceGateState, type ResourceGateState } from '../src/workflows/signals';
import type { GateTotals, Lease } from '../src/workflows/resource-gate-algo';

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
const TQ = 'resource-gate-restore-test';
let n = 0;

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TQ,
    workflowsPath: fileURLToPath(new URL('./stub-workflows.ts', import.meta.url)),
    activities: {
      readPlatformPool: async (): Promise<ResourceVector | null> => null,
      restoreGateState: async (): Promise<void> => undefined,
    },
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
});

const vec = (count: number): ResourceVector => ({ cpuMillicores: count * 1000, memoryMiB: count * 1024 });

/** A gate with no pool, as a gate that restarted empty. */
async function startEmptyGate(pool: ResourceVector | null = null): Promise<WorkflowHandleWithFirstExecutionRunId> {
  n += 1;
  return env.client.workflow.start(WORKFLOW.resourceGate, {
    taskQueue: TQ,
    workflowId: `${resourceGateWorkflowId}-restore-${n}-${Date.now()}`,
    args: [pool === null ? {} : { pool }],
  });
}

async function settle(h: WorkflowHandle): Promise<ResourceGateState> {
  for (let i = 0; i < 200; i += 1) {
    const st = await h.query<ResourceGateState>(resourceGateState);
    if (st.settled) return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('gate did not settle');
}

const leaseA: Lease = { runId: 'run-a', orgId: 'org-a', projectId: 'p1', vector: vec(1) };
const leaseB: Lease = { runId: 'run-b', orgId: 'org-b', projectId: 'p2', vector: vec(2) };

describe('restoreLeases', () => {
  it('restores leases into an empty gate', async () => {
    const gate = await startEmptyGate();
    await gate.signal(signals.restoreLeases, { leases: [leaseA, leaseB] });
    const st = await settle(gate);
    const totals = await gate.query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual(vec(3));
    expect(totals.byOrg).toEqual({ 'org-a': vec(1), 'org-b': vec(2) });
    expect([...st.leases].sort()).toEqual(['run-a', 'run-b']);
  });

  it('is idempotent', async () => {
    const gate = await startEmptyGate();
    await gate.signal(signals.restoreLeases, { leases: [leaseA, leaseB] });
    await gate.signal(signals.restoreLeases, { leases: [leaseA, leaseB] });
    const st = await settle(gate);
    const totals = await gate.query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual(vec(3));
    expect(st.leases).toHaveLength(2);
  });

  it('moves a queued run to a lease and tells it granted, once', async () => {
    // A live run workflow, as a reopened or resumed run that asked after the reset (a gone run's lease is dropped).
    const stub = await env.client.workflow.start('RunStub', {
      taskQueue: TQ,
      workflowId: runWorkflowId(leaseA.runId),
    });
    const gate = await startEmptyGate();
    await gate.signal(signals.requestResourceSlot, {
      runId: 'run-a',
      orgId: 'org-a',
      projectId: 'p1',
      vector: vec(1),
      kind: 'new',
    });
    const before = await settle(gate);
    expect(before.queue.map((q) => q.runId)).toEqual(['run-a']);
    await gate.signal(signals.restoreLeases, { leases: [leaseA] });
    const st = await settle(gate);
    expect(st.queue).toEqual([]);
    expect(st.leases).toEqual(['run-a']);
    const totals = await gate.query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual(vec(1));
    expect(await stub.query<number>(grantsQuery)).toBe(1);
    await stub.signal(stopSignal);
  });

  it('clears a failed mark', async () => {
    const gate = await startEmptyGate(vec(10));
    const org: AllocationLimits = {
      cpu: { guaranteed: 0, maximum: 4000 },
      memory: { guaranteed: 0, maximum: 4096 },
    };
    const tight: AllocationLimits = {
      cpu: { guaranteed: 0, maximum: 1000 },
      memory: { guaranteed: 0, maximum: 1024 },
    };
    await gate.signal(signals.setAllocation, { orgId: 'org-a', projectId: null, limits: org });
    await gate.signal(signals.setAllocation, { orgId: 'org-a', projectId: 'p1', limits: tight });
    await gate.signal(signals.requestResourceSlot, {
      runId: 'run-a',
      orgId: 'org-a',
      projectId: 'p1',
      vector: vec(2),
      kind: 'new',
    });
    const before = await settle(gate);
    expect(before.failed).toEqual({ 'run-a': 'run_exceeds_allocation' });
    await gate.signal(signals.restoreLeases, { leases: [{ ...leaseA, vector: vec(2) }] });
    const st = await settle(gate);
    expect(st.failed).toEqual({});
    expect(st.leases).toEqual(['run-a']);
  });
});
