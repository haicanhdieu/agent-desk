import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { defaultPayloadConverter } from '@temporalio/common';
import { Worker } from '@temporalio/worker';
import type { WorkflowHandle, WorkflowHandleWithFirstExecutionRunId } from '@temporalio/client';
import {
  GATE_CONTINUE_AS_NEW_AFTER,
  QUERY,
  SIGNAL,
  WORKFLOW,
  resourceGateWorkflowId,
  runWorkflowId,
} from '@agentdesk/core';
import type { AllocationLimits, ResourceVector } from '@agentdesk/contracts';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import * as signals from '../src/workflows/signals';
import { gateTotals, resourceGateState, type ResourceGateState } from '../src/workflows/signals';
import { CONTINUE_AS_NEW_AFTER } from '../src/workflows/resource-gate.workflow';
import {
  pickYields,
  runPass,
  type GateSeed,
  type GateSnapshot,
  type GateTotals,
  type Lease,
  type RunKind,
  type Waiter,
} from '../src/workflows/resource-gate-algo';
import { grantsQuery } from './stub-workflows';

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
const TQ = 'resource-gate-test';
let n = 0;
/** What the `readPlatformPool` activity returns: the platform total in the worker's environment. */
let platformPool: ResourceVector | null = null;

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TQ,
    workflowsPath: fileURLToPath(new URL('./stub-workflows.ts', import.meta.url)),
    // The gate re-reads the platform total through this activity while it is unset.
    activities: {
      readPlatformPool: async (): Promise<ResourceVector | null> => platformPool,
      // No database here: nothing to rebuild (the restore itself is tested in resource-gate-reset.int.test.ts).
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

/** One "pod" is 1000 millicores and 1024 MiB. */
const pods = (count: number): ResourceVector => ({ cpuMillicores: count * 1000, memoryMiB: count * 1024 });
const limits = (guaranteed: number, maximum: number): AllocationLimits => ({
  cpu: { guaranteed: guaranteed * 1000, maximum: maximum * 1000 },
  memory: { guaranteed: guaranteed * 1024, maximum: maximum * 1024 },
});
const ORG = 'org-a';

interface Ctx {
  gate: WorkflowHandleWithFirstExecutionRunId;
  ids: (...names: string[]) => string[];
  stubs: Record<string, WorkflowHandle>;
}

/** A gate with `pool` pods and a stand-in run workflow for each named run. */
async function startGate(pool: number | null, runNames: string[]): Promise<Ctx> {
  n += 1;
  const tag = `t${n}-${Date.now()}`;
  const stubs: Record<string, WorkflowHandle> = {};
  for (const name of runNames) {
    stubs[name] = await env.client.workflow.start('RunStub', {
      taskQueue: TQ,
      workflowId: runWorkflowId(`${tag}-${name}`),
    });
  }
  const gate = await env.client.workflow.start(WORKFLOW.resourceGate, {
    taskQueue: TQ,
    workflowId: `${resourceGateWorkflowId}-${tag}`,
    args: [{ pool: pool === null ? null : pods(pool) }],
  });
  return { gate, stubs, ids: (...names) => names.map((name) => `${tag}-${name}`) };
}

const request = (
  c: Ctx,
  name: string,
  opts: { project?: string; org?: string; size?: number; kind?: RunKind; seed?: GateSeed } = {},
) =>
  c.gate.signal(
    signals.requestResourceSlot,
    {
      runId: c.ids(name)[0]!,
      orgId: opts.org ?? ORG,
      projectId: opts.project ?? 'p1',
      vector: pods(opts.size ?? 1),
      kind: opts.kind ?? 'new',
    },
    ...(opts.seed ? [opts.seed] : []),
  );

const allocate = (c: Ctx, projectId: string | null, l: AllocationLimits, org = ORG, version?: number) =>
  c.gate.signal(signals.setAllocation, {
    orgId: org,
    projectId,
    limits: l,
    ...(version === undefined ? {} : { version }),
  });

const grants = (c: Ctx, name: string) => c.stubs[name]!.query<number>(grantsQuery);

/**
 * Waits until the run has been told `count` times. `settle` alone cannot prove a signal was applied: the gate reports
 * settled before it has handled a signal the client already sent, so a count read right after it can be stale.
 */
async function untilGrants(c: Ctx, name: string, count: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await grants(c, name)) >= count) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${name} was not granted ${count} times`);
}

async function settle(h: WorkflowHandle): Promise<ResourceGateState> {
  for (let i = 0; i < 200; i += 1) {
    const st = await h.query<ResourceGateState>(resourceGateState);
    if (st.settled) return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('gate did not settle');
}

async function untilNewRun(h: WorkflowHandle, oldRunId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const d = await h.describe();
    if (d.runId !== oldRunId && d.status.name === 'RUNNING') return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('gate did not continue as new');
}

/** The reasons the gate signalled to a run (`waitReasonChanged`), read from the run's history, oldest first. */
async function reasonSignals(c: Ctx, name: string): Promise<unknown[]> {
  const history = await c.stubs[name]!.fetchHistory();
  const out: unknown[] = [];
  for (const e of history.events ?? []) {
    const a = e.workflowExecutionSignaledEventAttributes;
    if (a?.signalName !== 'waitReasonChanged') continue;
    const payload = a.input?.payloads?.[0];
    if (payload) out.push(defaultPayloadConverter.fromPayload(payload));
  }
  return out;
}

const queued = (st: ResourceGateState) => st.queue.map((q) => q.runId);

describe('constants', () => {
  it('signal, query and workflow names match the shared names', () => {
    expect(signals.requestResourceSlot.name).toBe(SIGNAL.requestSlot);
    expect(signals.releaseSlot.name).toBe(SIGNAL.releaseSlot);
    expect(signals.setAllocation.name).toBe(SIGNAL.setAllocation);
    expect(resourceGateState.name).toBe(QUERY.gateState);
    expect(gateTotals.name).toBe(QUERY.gateTotals);
    expect(CONTINUE_AS_NEW_AFTER).toBe(GATE_CONTINUE_AS_NEW_AFTER);
  });
});

describe('ResourceGateWorkflow', () => {
  it('third run queues with capacity for 2 pods and concurrency 3 (BR-11)', async () => {
    const c = await startGate(2, ['r1', 'r2', 'r3']);
    await allocate(c, null, limits(0, 3));
    await allocate(c, 'p1', limits(0, 3));
    await request(c, 'r1');
    await request(c, 'r2');
    await request(c, 'r3');
    const st = await settle(c.gate);
    expect(st.leases.sort()).toEqual(c.ids('r1', 'r2').sort());
    expect(st.queue).toEqual([{ runId: c.ids('r3')[0], reason: 'platform_full' }]);
    expect([await grants(c, 'r1'), await grants(c, 'r2'), await grants(c, 'r3')]).toEqual([1, 1, 0]);
    await c.gate.terminate();
  });

  it('release grants the oldest eligible run (BR-12)', async () => {
    const c = await startGate(1, ['r1', 'r2', 'r3']);
    await allocate(c, null, limits(0, 3));
    await allocate(c, 'p1', limits(0, 3));
    await request(c, 'r1');
    await request(c, 'r2');
    await request(c, 'r3');
    await settle(c.gate);
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r2'));
    expect(queued(st)).toEqual(c.ids('r3'));
    expect([await grants(c, 'r2'), await grants(c, 'r3')]).toEqual([1, 0]);
    await c.gate.terminate();
  });

  it('the same id asked twice while queued is queued once and granted once', async () => {
    const c = await startGate(1, ['r1', 'r2']);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 2));
    await request(c, 'r1');
    await untilGrants(c, 'r1', 1);
    await request(c, 'r2');
    await request(c, 'r2');
    const waiting = await settle(c.gate);
    expect(queued(waiting)).toEqual(c.ids('r2'));
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    await untilGrants(c, 'r2', 1);
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r2'));
    expect(queued(st)).toEqual([]);
    expect(await grants(c, 'r2')).toBe(1);
    await c.gate.terminate();
  });

  it('release is idempotent and a restart does not double-reserve', async () => {
    const c = await startGate(2, ['r1', 'r2']);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 2));
    await request(c, 'r1');
    await untilGrants(c, 'r1', 1);
    await settle(c.gate);
    // A restart after a pod crash asks again while the lease is still held: granted again, reserved once.
    await request(c, 'r1', { kind: 'restart' });
    await request(c, 'r1');
    await untilGrants(c, 'r1', 3);
    await settle(c.gate);
    expect(await grants(c, 'r1')).toBe(3);
    expect((await c.gate.query<GateTotals>(gateTotals)).poolReserved).toEqual(pods(1));
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    await settle(c.gate);
    expect((await c.gate.query<GateTotals>(gateTotals)).poolReserved).toEqual(pods(0));
    // Both slots are free: two more runs fit, which they would not if the release had gone negative or r1 counted twice.
    await request(c, 'r2');
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r2'));
    await c.gate.terminate();
  });

  it('cancel while queued holds nothing', async () => {
    const c = await startGate(1, ['r1', 'r2']);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 2));
    await request(c, 'r1');
    await request(c, 'r2');
    expect(queued(await settle(c.gate))).toEqual(c.ids('r2'));
    await c.gate.signal(signals.releaseSlot, c.ids('r2')[0]);
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    const st = await settle(c.gate);
    expect(st.queue).toEqual([]);
    expect(st.leases).toEqual([]);
    expect(await grants(c, 'r2')).toBe(0);
    expect((await c.gate.query<GateTotals>(gateTotals)).poolReserved).toEqual(pods(0));
    await c.gate.terminate();
  });

  it('lowered limit affects only future admissions (BR-16)', async () => {
    const c = await startGate(4, ['r1', 'r2', 'r3']);
    await allocate(c, null, limits(0, 4));
    await allocate(c, 'p1', limits(0, 2));
    await request(c, 'r1');
    await request(c, 'r2');
    await settle(c.gate);
    await allocate(c, 'p1', limits(0, 1));
    await request(c, 'r3');
    const st = await settle(c.gate);
    // The two running jobs keep their reservations; only the new run waits.
    expect(st.leases.sort()).toEqual(c.ids('r1', 'r2').sort());
    expect(st.queue).toEqual([{ runId: c.ids('r3')[0], reason: 'project_full' }]);
    await c.gate.terminate();
  });

  it('lender contention stops new borrowed grants and never stops a running job (BR-15)', async () => {
    const c = await startGate(3, ['b1', 'b2', 'a1', 'b3']);
    await allocate(c, null, limits(2, 2), 'org-a');
    await allocate(c, 'pa', limits(2, 2), 'org-a');
    await allocate(c, null, limits(0, 3), 'org-b');
    await allocate(c, 'pb', limits(0, 3), 'org-b');
    await request(c, 'b1', { org: 'org-b', project: 'pb' });
    await request(c, 'b2', { org: 'org-b', project: 'pb' });
    await settle(c.gate);
    // Org A needs 1.5 pods inside its guarantee and the pool has 1 free: it waits.
    await c.gate.signal(signals.requestResourceSlot, {
      runId: c.ids('a1')[0]!,
      orgId: 'org-a',
      projectId: 'pa',
      vector: { cpuMillicores: 1500, memoryMiB: 1536 },
      kind: 'new',
    });
    await settle(c.gate);
    // Org B asks for 0.5 pod, which would fit the pool, but it is borrowed and a lender waits.
    await c.gate.signal(signals.requestResourceSlot, {
      runId: c.ids('b3')[0]!,
      orgId: 'org-b',
      projectId: 'pb',
      vector: { cpuMillicores: 500, memoryMiB: 512 },
      kind: 'new',
    });
    const st = await settle(c.gate);
    expect(st.leases.sort()).toEqual(c.ids('b1', 'b2').sort());
    expect(st.queue.map((q) => q.runId).sort()).toEqual(c.ids('a1', 'b3').sort());
    expect(st.queue.find((q) => q.runId === c.ids('b3')[0])?.reason).toBe('platform_full');
    expect(await grants(c, 'b3')).toBe(0);
    // The running borrowed jobs were not touched.
    expect(await c.stubs['b1']!.describe().then((d) => d.status.name)).toBe('RUNNING');
    expect(await grants(c, 'b1')).toBe(1);
    await c.gate.terminate();
  });

  it('tells a queued run when its reason changes from project_full to org_full, and only then (BR-10)', async () => {
    const c = await startGate(4, ['r1', 'r2', 'r3', 'r4']);
    await allocate(c, null, limits(0, 3));
    await allocate(c, 'p1', limits(0, 1));
    await allocate(c, 'p2', limits(0, 2));
    await request(c, 'r1');
    await request(c, 'r3', { project: 'p2' });
    await request(c, 'r2');
    let st = await settle(c.gate);
    // The project is full; the org still has room, so the project is the level named.
    expect(st.queue).toEqual([{ runId: c.ids('r2')[0], reason: 'project_full' }]);
    // The first reason comes back from the request, so nothing is signalled for it.
    expect(await reasonSignals(c, 'r2')).toEqual([]);
    // The org's other project takes the last org slot: the org is now full as well, and the larger level is named.
    await request(c, 'r4', { project: 'p2' });
    st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r2')[0], reason: 'org_full' }]);
    expect(await reasonSignals(c, 'r2')).toEqual(['org_full']);
    // Another pass with the same reason sends nothing again.
    await allocate(c, 'p1', limits(0, 1));
    await settle(c.gate);
    expect(await reasonSignals(c, 'r2')).toEqual(['org_full']);
    expect([await reasonSignals(c, 'r1'), await reasonSignals(c, 'r3'), await reasonSignals(c, 'r4')]).toEqual([
      [],
      [],
      [],
    ]);
    await c.gate.terminate();
  });

  it('names the largest full level when the project and its org are both full (TC-16.3)', async () => {
    const c = await startGate(4, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1));
    await allocate(c, 'p1', limits(0, 1));
    await request(c, 'r1');
    await request(c, 'r2');
    const st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r2')[0], reason: 'org_full' }]);
    await c.gate.terminate();
  });

  it('names the platform when the platform, the org and the project are all full', async () => {
    const c = await startGate(1, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1));
    await allocate(c, 'p1', limits(0, 1));
    await request(c, 'r1');
    await request(c, 'r2');
    const st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r2')[0], reason: 'platform_full' }]);
    await c.gate.terminate();
  });

  it('unset pool keeps runs queued with pool_unset until the total and the limits arrive (BR-28)', async () => {
    const c = await startGate(null, ['r1', 'r2']);
    await request(c, 'r1');
    let st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r1')[0], reason: 'pool_unset' }]);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 2));
    st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r1')[0], reason: 'pool_unset' }]);
    // The next request carries the platform total the activity read from the environment.
    await request(c, 'r2', { seed: { pool: pods(2), org: null, project: null } });
    st = await settle(c.gate);
    expect(st.queue).toEqual([]);
    expect(st.leases.sort()).toEqual(c.ids('r1', 'r2').sort());
    expect([await grants(c, 'r1'), await grants(c, 'r2')]).toEqual([1, 1]);
    await c.gate.terminate();
  });

  it('grants a run queued as pool_unset once the platform total becomes set, with no new request or allocation (BR-28)', async () => {
    platformPool = null;
    const c = await startGate(null, ['r1']);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 2));
    await request(c, 'r1');
    let st = await settle(c.gate);
    expect(st.queue).toEqual([{ runId: c.ids('r1')[0], reason: 'pool_unset' }]);
    // An API restart with the total configured: the gate's own environment now reports it.
    platformPool = pods(2);
    await env.sleep('2 minutes');
    st = await settle(c.gate);
    expect(st.queue).toEqual([]);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(await grants(c, 'r1')).toBe(1);
    platformPool = null;
    await c.gate.terminate();
  });

  it('a seed fills in limits the gate lacks and never overwrites ones it has', async () => {
    const c = await startGate(2, ['r1', 'r2', 'r3']);
    await allocate(c, null, limits(0, 2));
    await allocate(c, 'p1', limits(0, 1));
    // The seed's project limit (2 pods) is stale next to the gate's own (1 pod): the gate's value stands.
    await request(c, 'r1', { seed: { pool: pods(2), org: limits(0, 1), project: limits(0, 2) } });
    await request(c, 'r2', { seed: { pool: pods(2), org: limits(0, 1), project: limits(0, 2) } });
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(st.queue).toEqual([{ runId: c.ids('r2')[0], reason: 'project_full' }]);
    // An org the gate has never heard of is taken from the seed.
    await request(c, 'r3', {
      org: 'org-new',
      project: 'pn',
      seed: { pool: pods(2), org: limits(0, 1), project: null },
    });
    const next = await settle(c.gate);
    expect(next.leases).toContain(c.ids('r3')[0]);
    await c.gate.terminate();
  });

  it('a run larger than a maximum fails at once and holds nothing', async () => {
    const c = await startGate(4, ['big']);
    await allocate(c, null, limits(0, 4));
    await allocate(c, 'p1', limits(0, 1));
    await request(c, 'big', { size: 2 });
    const st = await settle(c.gate);
    expect(st.failed).toEqual({ [c.ids('big')[0]!]: 'run_exceeds_allocation' });
    expect(st.queue).toEqual([]);
    expect(st.leases).toEqual([]);
    expect(await grants(c, 'big')).toBe(0);
    await c.gate.signal(signals.releaseSlot, c.ids('big')[0]);
    expect((await settle(c.gate)).failed).toEqual({});
    await c.gate.terminate();
  });

  it('a failed grant signal frees the lease', async () => {
    const c = await startGate(1, ['r2']);
    await allocate(c, null, limits(0, 1));
    await allocate(c, 'p1', limits(0, 1));
    // `ghost` has no run workflow, so the grant cannot be delivered and its reservation must not stay.
    await c.gate.signal(signals.requestResourceSlot, {
      runId: `${c.ids('r2')[0]}-ghost`,
      orgId: ORG,
      projectId: 'p1',
      vector: pods(1),
      kind: 'new',
    });
    await settle(c.gate);
    await request(c, 'r2');
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r2'));
    expect(await grants(c, 'r2')).toBe(1);
    await c.gate.terminate();
  });

  it('gateTotals returns pool reserved and per-org reserved', async () => {
    const c = await startGate(4, ['a1', 'a2', 'b1']);
    await allocate(c, null, limits(0, 4), 'org-a');
    await allocate(c, 'p1', limits(0, 4), 'org-a');
    await allocate(c, null, limits(0, 4), 'org-b');
    await allocate(c, 'p2', limits(0, 4), 'org-b');
    await request(c, 'a1');
    await request(c, 'a2');
    await request(c, 'b1', { org: 'org-b', project: 'p2' });
    await settle(c.gate);
    expect(await c.gate.query<GateTotals>(gateTotals)).toEqual({
      poolReserved: pods(3),
      byOrg: { 'org-a': pods(2), 'org-b': pods(1) },
    });
    await c.gate.terminate();
  });

  it('continue-as-new carries queue and leases', async () => {
    const c = await startGate(1, ['r1', 'r2', 'r3']);
    await allocate(c, null, limits(0, 3));
    await allocate(c, 'p1', limits(0, 3));
    await request(c, 'r1');
    await request(c, 'r2');
    await request(c, 'r3');
    // Noise: releasing unknown runs counts as handled signals without changing state. Stop exactly at the threshold.
    const sent = 5;
    const noise = Array.from({ length: GATE_CONTINUE_AS_NEW_AFTER - sent }, (_, i) => `noise-${i}`);
    for (let i = 0; i < noise.length; i += 50) {
      await Promise.all(noise.slice(i, i + 50).map((id) => c.gate.signal(signals.releaseSlot, id)));
    }
    const latest = env.client.workflow.getHandle(c.gate.workflowId);
    await untilNewRun(latest, c.gate.firstExecutionRunId);
    const st = await settle(latest);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(queued(st)).toEqual(c.ids('r2', 'r3'));
    await latest.signal(signals.releaseSlot, c.ids('r1')[0]);
    const after = await settle(latest);
    expect(after.leases).toEqual(c.ids('r2'));
    expect(queued(after)).toEqual(c.ids('r3'));
    expect(await grants(c, 'r2')).toBe(1);
    await latest.terminate();
  });
});

describe('limit versions (R1-2)', () => {
  it('a newer seed replaces limits whose setAllocation was lost, and the queued run is admitted', async () => {
    const c = await startGate(3, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1), ORG, 100);
    await allocate(c, 'p1', limits(0, 1), ORG, 100);
    await request(c, 'r1');
    await request(c, 'r2');
    expect(queued(await settle(c.gate))).toEqual(c.ids('r2'));

    // The raise was saved at version 200 but its signal never arrived; the next request carries it as a seed.
    await request(c, 'r2', {
      seed: { pool: pods(3), org: limits(0, 3), project: limits(0, 3), orgVersion: 200, projectVersion: 200 },
    });
    const st = await settle(c.gate);
    expect(st.leases.sort()).toEqual(c.ids('r1', 'r2').sort());
    await c.gate.terminate();
  });

  it('an older seed never overwrites newer limits', async () => {
    const c = await startGate(3, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1), ORG, 200);
    await allocate(c, 'p1', limits(0, 1), ORG, 200);
    await request(c, 'r1');
    await request(c, 'r2', {
      seed: { pool: pods(3), org: limits(0, 3), project: limits(0, 3), orgVersion: 100, projectVersion: 100 },
    });
    const st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(queued(st)).toEqual(c.ids('r2'));
    await c.gate.terminate();
  });

  it('an unversioned seed only fills a gap', async () => {
    const c = await startGate(3, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1), ORG, 200);
    await allocate(c, 'p1', limits(0, 1), ORG, 200);
    await request(c, 'r1');
    await request(c, 'r2', { seed: { pool: pods(3), org: limits(0, 3), project: limits(0, 3) } });
    expect(queued(await settle(c.gate))).toEqual(c.ids('r2'));
    await c.gate.terminate();
  });

  it('a setAllocation older than the limits the gate holds is dropped', async () => {
    const c = await startGate(3, ['r1', 'r2']);
    await allocate(c, null, limits(0, 3), ORG, 200);
    await allocate(c, 'p1', limits(0, 3), ORG, 200);
    await allocate(c, 'p1', limits(0, 1), ORG, 100);
    await request(c, 'r1');
    await request(c, 'r2');
    expect((await settle(c.gate)).leases.sort()).toEqual(c.ids('r1', 'r2').sort());
    await c.gate.terminate();
  });

  it('limit versions survive continue-as-new: an older seed after the rollover never overwrites newer limits', async () => {
    const c = await startGate(3, ['r1', 'r2']);
    await allocate(c, null, limits(0, 1), ORG, 200);
    await allocate(c, 'p1', limits(0, 1), ORG, 200);
    await request(c, 'r1');
    await settle(c.gate);
    // Noise: releasing unknown runs counts as handled signals. The gate rolls over once the budget is reached.
    const noise = Array.from({ length: GATE_CONTINUE_AS_NEW_AFTER - 3 }, (_, i) => `noise-${i}`);
    for (let i = 0; i < noise.length; i += 50) {
      await Promise.all(noise.slice(i, i + 50).map((id) => c.gate.signal(signals.releaseSlot, id)));
    }
    const latest = env.client.workflow.getHandle(c.gate.workflowId);
    await untilNewRun(latest, c.gate.firstExecutionRunId);
    await latest.signal(
      signals.requestResourceSlot,
      { runId: c.ids('r2')[0]!, orgId: ORG, projectId: 'p1', vector: pods(1), kind: 'new' },
      { pool: pods(3), org: limits(0, 3), project: limits(0, 3), orgVersion: 100, projectVersion: 100 },
    );
    const st = await settle(latest);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(queued(st)).toEqual(c.ids('r2'));
    await latest.terminate();
  });
});

const lease = (runId: string, projectId = 'p1', orgId = ORG, size = 1): Lease => ({
  runId,
  orgId,
  projectId,
  vector: pods(size),
});
const waiter = (runId: string, over: Partial<Waiter> & { size?: number } = {}): Waiter => {
  const { size = 1, ...rest } = over;
  return { runId, orgId: ORG, projectId: 'p1', vector: pods(size), kind: 'new', seq: 1, ...rest };
};
const snap = (s: Partial<GateSnapshot> = {}): GateSnapshot => ({
  pool: pods(10),
  orgLimits: { [ORG]: limits(0, 10), 'org-b': limits(0, 10) },
  projectLimits: {},
  leases: [],
  queue: [],
  ...s,
});

describe('pickYields', () => {
  it('yields the most recently over-run lease that shares the full level', () => {
    const over = { a: 100, b: 200, c: 300 };
    const full = snap({
      projectLimits: { [`${ORG}/p1`]: limits(0, 2) },
      leases: [lease('a'), lease('b'), lease('c', 'p2')],
      queue: [waiter('w')],
    });
    expect(pickYields(full, over, {})).toEqual([{ runId: 'b', forRunId: 'w' }]);
    // The org is full: any of its projects shares the level, another org does not.
    const orgFull = snap({
      orgLimits: { [ORG]: limits(0, 2), 'org-b': limits(0, 10) },
      leases: [lease('a'), lease('c', 'p2'), lease('d', 'p9', 'org-b')],
      queue: [waiter('w')],
    });
    expect(pickYields(orgFull, { ...over, d: 900 }, {})).toEqual([{ runId: 'c', forRunId: 'w' }]);
    // The platform is full: every over-run lease shares it, another tenant's too.
    const platformFull = snap({
      pool: pods(2),
      leases: [lease('a'), lease('d', 'p9', 'org-b')],
      queue: [waiter('w')],
    });
    expect(pickYields(platformFull, { a: 100, d: 900 }, {})).toEqual([{ runId: 'd', forRunId: 'w' }]);
  });

  it('stops only as many as the waiter needs, newest first', () => {
    const s = snap({
      pool: pods(4),
      leases: [lease('a'), lease('b'), lease('c'), lease('d')],
      queue: [waiter('w', { size: 2 })],
    });
    expect(pickYields(s, { a: 100, b: 200, c: 300 }, {})).toEqual([
      { runId: 'c', forRunId: 'w' },
      { runId: 'b', forRunId: 'w' },
    ]);
  });

  it('does not stop a newer run whose capacity the waiter turns out not to need', () => {
    // Platform and project are both full: the project's own lease frees both, so the other org's run keeps its pod.
    const s = snap({
      pool: pods(2),
      projectLimits: { [`${ORG}/p1`]: limits(0, 1) },
      leases: [lease('a'), lease('d', 'p9', 'org-b')],
      queue: [waiter('w')],
    });
    expect(pickYields(s, { a: 100, d: 900 }, {})).toEqual([{ runId: 'a', forRunId: 'w' }]);
  });

  it('stops none when all together would not fit it', () => {
    const s = snap({ pool: pods(3), leases: [lease('a'), lease('b'), lease('c')], queue: [waiter('w', { size: 2 })] });
    expect(pickYields(s, { a: 100 }, {})).toEqual([]);
  });

  it('lets an asked-to-yield waiter take a run that passed another limit since, still newest over first', () => {
    const s = snap({ pool: pods(2), leases: [lease('a'), lease('c')], queue: [waiter('w', { kind: 'resume' })] });
    const over = { a: 100, c: 200 };
    const askedAt = { w: 300 };
    expect(pickYields(s, over, {}, askedAt, { a: 100, c: 200 })).toEqual([]);
    expect(pickYields(s, over, {}, askedAt, { a: 400, c: 200 })).toEqual([{ runId: 'a', forRunId: 'w' }]);
    expect(pickYields(s, over, {}, askedAt, { a: 500, c: 400 })).toEqual([{ runId: 'c', forRunId: 'w' }]);
  });

  it('counts leases already asked to yield as freed', () => {
    const s = snap({ pool: pods(2), leases: [lease('a'), lease('b')], queue: [waiter('w')] });
    const over = { a: 100, b: 200 };
    expect(pickYields(s, over, { b: 'w' })).toEqual([]);
    // The freed capacity is spoken for by the first waiter, so a second one still needs its own.
    const two = snap({ ...s, queue: [waiter('w'), waiter('x', { seq: 2 })] });
    expect(pickYields(two, over, { b: 'w' })).toEqual([{ runId: 'a', forRunId: 'x' }]);
  });

  it('does not yield for broker_unavailable, pool_unset, no allocation, or another project full limit', () => {
    const over = { a: 100 };
    const held = [lease('a')];
    // A run waiting on the broker never asks the gate, so nothing is queued for it here.
    expect(pickYields(snap({ pool: pods(1), leases: held }), over, {})).toEqual([]);
    expect(pickYields(snap({ pool: null, leases: held, queue: [waiter('w')] }), over, {})).toEqual([]);
    const noOrg = snap({ pool: pods(1), leases: held, queue: [waiter('w', { orgId: 'org-none' })] });
    expect(pickYields(noOrg, over, {})).toEqual([]);
    const noProject = snap({
      pool: pods(1),
      projectLimits: { [`${ORG}/p2`]: limits(0, 0) },
      leases: held,
      queue: [waiter('w', { projectId: 'p2' })],
    });
    expect(pickYields(noProject, over, {})).toEqual([]);
    const otherProject = snap({
      projectLimits: { [`${ORG}/p2`]: limits(0, 1) },
      leases: [lease('a'), lease('b', 'p2')],
      queue: [waiter('w', { projectId: 'p2' })],
    });
    expect(pickYields(otherProject, over, {})).toEqual([]);
  });

  it('a yielded requeue is held back over-run and is not a waiting lender', () => {
    // `a` sits inside its guarantee, so as an ordinary waiter it would go first and stop `x` borrowing.
    const s = snap({
      pool: pods(2),
      orgLimits: { [ORG]: limits(1, 2), 'org-b': limits(0, 3) },
      projectLimits: { [`${ORG}/p1`]: limits(1, 2) },
      queue: [
        waiter('a', { kind: 'resume', seq: 1 }),
        waiter('w', { orgId: 'org-b', projectId: 'p9', size: 3, seq: 2 }),
        waiter('x', { orgId: 'org-b', projectId: 'p9', seq: 3 }),
      ],
      yielded: { a: 'w' },
    });
    const pass = runPass({ ...s, pool: pods(3), leases: [lease('h', 'p9', 'org-b')] });
    expect(pass.granted).toEqual(['x']);
    expect(pass.waiting.map((q) => q.runId).sort()).toEqual(['a', 'w']);
  });
});

/** The `yieldSlot` signals a run got, as their argument counts, read from its history. */
async function yieldSignals(c: Ctx, name: string): Promise<number[]> {
  const history = await c.stubs[name]!.fetchHistory();
  return (history.events ?? [])
    .map((e) => e.workflowExecutionSignaledEventAttributes)
    .filter((a) => a?.signalName === 'yieldSlot')
    .map((a) => a?.input?.payloads?.length ?? 0);
}

async function untilYield(c: Ctx, name: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await yieldSignals(c, name)).length > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${name} was not asked to yield`);
}

const overtime = (c: Ctx, name: string, sinceMs: number) =>
  c.gate.signal(signals.slotOvertime, c.ids(name)[0]!, sinceMs);

async function fullGate(pool: number, names: string[], holders: string[]): Promise<Ctx> {
  const c = await startGate(pool, names);
  await allocate(c, null, limits(0, 10));
  await allocate(c, 'p1', limits(0, 10));
  for (const name of holders) await request(c, name);
  for (const name of holders) await untilGrants(c, name, 1);
  return c;
}

describe('ResourceGateWorkflow over-run runs', () => {
  it('sends yieldSlot with no arguments, only to the yielded run', async () => {
    const c = await fullGate(2, ['r1', 'r2', 'r3'], ['r1', 'r2']);
    await overtime(c, 'r1', 100);
    await request(c, 'r3');
    await untilYield(c, 'r1');
    await settle(c.gate);
    // A re-signal and a second pass ask nothing more.
    await overtime(c, 'r1', 100);
    await settle(c.gate);
    expect(await yieldSignals(c, 'r1')).toEqual([0]);
    expect([await yieldSignals(c, 'r2'), await yieldSignals(c, 'r3')]).toEqual([[], []]);
    await c.gate.terminate();
  });

  it('does not grant a yielded run its requeue while the run it yielded for is queued', async () => {
    const c = await fullGate(2, ['r1', 'r2', 'w'], ['r1', 'r2']);
    await overtime(c, 'r1', 100);
    await overtime(c, 'r2', 200);
    await request(c, 'w', { size: 2 });
    await untilYield(c, 'r1');
    await untilYield(c, 'r2');
    // r2 parks first and queues its resume: the free pod is not enough for `w`, and r2 must not take it back.
    await c.gate.signal(signals.releaseSlot, c.ids('r2')[0]);
    await request(c, 'r2', { kind: 'resume' });
    let st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('r1'));
    expect(queued(st)).toEqual(c.ids('w', 'r2'));
    await c.gate.signal(signals.releaseSlot, c.ids('r1')[0]);
    await untilGrants(c, 'w', 1);
    st = await settle(c.gate);
    expect(st.leases).toEqual(c.ids('w'));
    expect(queued(st)).toEqual(c.ids('r2'));
    await c.gate.signal(signals.releaseSlot, c.ids('w')[0]);
    await untilGrants(c, 'r2', 2);
    await c.gate.terminate();
  });

  it('a released run takes no pod from a run that was already over when it was asked to yield (TC-39.1)', async () => {
    const c = await fullGate(2, ['a', 'b', 'c'], ['a', 'b']);
    await overtime(c, 'a', 100);
    await overtime(c, 'b', 200);
    await request(c, 'c');
    await untilYield(c, 'b');
    await c.gate.signal(signals.releaseSlot, c.ids('b')[0]);
    await untilGrants(c, 'c', 1);
    await request(c, 'b', { kind: 'resume' });
    let st = await settle(c.gate);
    expect(queued(st)).toEqual(c.ids('b'));
    expect(await yieldSignals(c, 'a')).toEqual([]);

    // The time B was asked at is carried across the rollover.
    const noise = Array.from({ length: GATE_CONTINUE_AS_NEW_AFTER }, (_, i) => `noise-${i}`);
    for (let i = 0; i < noise.length; i += 50) {
      await Promise.all(noise.slice(i, i + 50).map((id) => c.gate.signal(signals.releaseSlot, id)));
    }
    const latest = env.client.workflow.getHandle(c.gate.workflowId);
    await untilNewRun(latest, c.gate.firstExecutionRunId);
    await latest.signal(signals.slotOvertime, c.ids('a')[0]!, 100);
    st = await settle(latest);
    expect(st.leases.sort()).toEqual(c.ids('a', 'c').sort());
    expect(await yieldSignals(c, 'a')).toEqual([]);

    // Cancelling the queued run drops what the gate held for it: asked again, it is an ordinary waiter.
    await latest.signal(signals.releaseSlot, c.ids('b')[0]);
    await latest.signal(signals.requestResourceSlot, {
      runId: c.ids('b')[0]!,
      orgId: ORG,
      projectId: 'p1',
      vector: pods(1),
      kind: 'resume',
    });
    await untilYield(c, 'a');
    await latest.terminate();
  });

  it('a released run still takes the pod of a run that went over after it was asked to yield', async () => {
    const c = await fullGate(1, ['a', 'b'], ['a']);
    await overtime(c, 'a', 100);
    await request(c, 'b');
    await untilYield(c, 'a');
    await c.gate.signal(signals.releaseSlot, c.ids('a')[0]);
    await untilGrants(c, 'b', 1);
    await request(c, 'a', { kind: 'resume' });
    await settle(c.gate);
    // Far past the gate's clock, whatever the test server skipped.
    await overtime(c, 'b', Date.now() + 365 * 24 * 3_600_000);
    await untilYield(c, 'b');
    await c.gate.terminate();
  });

  it('a released run takes the pod of an already over run once that run passes another limit', async () => {
    const c = await fullGate(2, ['a', 'b', 'c'], ['a', 'b']);
    await overtime(c, 'a', 100);
    await overtime(c, 'b', 200);
    await request(c, 'c');
    await untilYield(c, 'b');
    await c.gate.signal(signals.releaseSlot, c.ids('b')[0]);
    await untilGrants(c, 'c', 1);
    await request(c, 'b', { kind: 'resume' });
    await settle(c.gate);
    expect(await yieldSignals(c, 'a')).toEqual([]);
    // Far past the gate's clock, whatever the test server skipped.
    await c.gate.signal(signals.slotOvertime, c.ids('a')[0]!, 100, Date.now() + 365 * 24 * 3_600_000);
    await untilYield(c, 'a');
    await c.gate.terminate();
  });

  it('keeps the yield restriction when the requeued pod fails and asks again, until the run says it is over', async () => {
    const c = await fullGate(2, ['a', 'b', 'c'], ['a', 'b']);
    await overtime(c, 'a', 100);
    await overtime(c, 'b', 200);
    await request(c, 'c');
    await untilYield(c, 'b');
    await c.gate.signal(signals.releaseSlot, c.ids('b')[0]);
    await untilGrants(c, 'c', 1);
    await request(c, 'b', { kind: 'resume' });
    await c.gate.signal(signals.releaseSlot, c.ids('c')[0]);
    await untilGrants(c, 'b', 2);
    // B's requeued pod cannot start: it frees the slot, the pool fills again and B retries.
    await c.gate.signal(signals.releaseSlot, c.ids('b')[0]);
    await request(c, 'c');
    await untilGrants(c, 'c', 2);
    await request(c, 'b', { kind: 'resume' });
    const st = await settle(c.gate);
    expect(queued(st)).toEqual(c.ids('b'));
    expect(await yieldSignals(c, 'a')).toEqual([]);

    await c.gate.signal('yieldSettled', c.ids('b')[0]);
    await untilYield(c, 'a');
    await c.gate.terminate();
  });

  it('keeps over-run order across a re-signal and continueAsNew', async () => {
    const c = await fullGate(2, ['r1', 'r2', 'r3'], ['r1', 'r2']);
    await overtime(c, 'r2', 200);
    await overtime(c, 'r1', 100);
    await overtime(c, 'r2', 200);
    await settle(c.gate);
    const noise = Array.from({ length: GATE_CONTINUE_AS_NEW_AFTER }, (_, i) => `noise-${i}`);
    for (let i = 0; i < noise.length; i += 50) {
      await Promise.all(noise.slice(i, i + 50).map((id) => c.gate.signal(signals.releaseSlot, id)));
    }
    const latest = env.client.workflow.getHandle(c.gate.workflowId);
    await untilNewRun(latest, c.gate.firstExecutionRunId);
    await latest.signal(signals.requestResourceSlot, {
      runId: c.ids('r3')[0]!,
      orgId: ORG,
      projectId: 'p1',
      vector: pods(1),
      kind: 'new',
    });
    await untilYield(c, 'r2');
    await settle(latest);
    expect(await yieldSignals(c, 'r1')).toEqual([]);
    await latest.terminate();
  });

  it('a re-sent slotOvertime after a reset restores the mark', async () => {
    const c = await startGate(1, ['r1', 'r2']);
    await allocate(c, null, limits(0, 10));
    await allocate(c, 'p1', limits(0, 10));
    // The fresh gate hears the mark before the restored lease.
    await overtime(c, 'r1', 100);
    await c.gate.signal(signals.restoreLeases, { leases: [lease(c.ids('r1')[0]!)] });
    await request(c, 'r2');
    await untilYield(c, 'r1');
    await c.gate.terminate();
  });

  it('forgets an over-run run it could not ask to yield and gives its capacity to the waiter', async () => {
    const c = await startGate(1, ['r2']);
    await allocate(c, null, limits(0, 10));
    await allocate(c, 'p1', limits(0, 10));
    const ghost = `${c.ids('r2')[0]}-ghost`;
    await c.gate.signal(signals.restoreLeases, { leases: [lease(ghost)] });
    await c.gate.signal(signals.slotOvertime, ghost, 100);
    await request(c, 'r2');
    await untilGrants(c, 'r2', 1);
    expect((await settle(c.gate)).leases).toEqual(c.ids('r2'));
    await c.gate.terminate();
  });
});
