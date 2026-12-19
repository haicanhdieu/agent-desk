// ResourceGateWorkflow run in-process against the fake `@temporalio/workflow` (see test/helpers/fake-workflow-runtime.ts),
// so v8 coverage sees the lease rebuild. Ordering across real history, retries and replay stays covered by
// resource-gate.workflow.test.ts and resource-gate.replay.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceVector } from '@agentdesk/contracts';
import { resetRuntime, runQuery, runtime, sendSignal, settle } from './helpers/fake-workflow-runtime';

vi.mock('@temporalio/workflow', () => import('./helpers/fake-workflow-runtime'));

import { ResourceGateWorkflow } from '../src/workflows/resource-gate.workflow';
import type { Lease, Waiter } from '../src/workflows/resource-gate-algo';
import { releaseSlot, requestResourceSlot, resourceGateState, restoreLeases } from '../src/workflows/signals';
import type { ResourceGateState } from '../src/workflows/signals';

beforeEach(() => {
  resetRuntime();
});

const vec = (count: number): ResourceVector => ({ cpuMillicores: count * 1000, memoryMiB: count * 1024 });
const lease = (runId: string, count = 1): Lease => ({ runId, orgId: 'o1', projectId: 'p1', vector: vec(count) });
const state = () => runQuery<ResourceGateState>(resourceGateState);

function start(input: Parameters<typeof ResourceGateWorkflow>[0]): unknown[] {
  const failed: unknown[] = [];
  void ResourceGateWorkflow(input).catch((e: unknown) => failed.push(e));
  return failed;
}

describe('ResourceGateWorkflow lease rebuild', () => {
  it('admits nothing until the rebuild finished, then keeps the restored holders without a grant', async () => {
    let settledDuringRebuild: boolean | null = null;
    runtime.activities.restoreGateState = async () => {
      sendSignal(requestResourceSlot, { runId: 'new', orgId: 'o1', projectId: 'p1', vector: vec(1), kind: 'new' });
      settledDuringRebuild = state().settled;
      sendSignal(restoreLeases, { leases: [lease('held', 2)] });
    };
    start({ pool: vec(2) });
    await settle();

    expect(settledDuringRebuild).toBe(false);
    // The pool is full of the restored holder, so the run that asked meanwhile still waits and nobody is told granted.
    expect(state()).toMatchObject({ leases: ['held'], queue: [{ runId: 'new' }], settled: true });
    expect(runtime.externalSignals).toEqual([]);
  });

  it('does not bring back a run that was released after the database read', async () => {
    runtime.activities.restoreGateState = async () => {
      sendSignal(releaseSlot, 'gone');
      sendSignal(restoreLeases, { leases: [lease('gone'), lease('kept')] });
    };
    start({ pool: vec(4) });
    await settle();

    expect(state().leases).toEqual(['kept']);
  });

  it('counts a lease it already holds once and takes a queued run into its lease', async () => {
    const waiting: Waiter = { runId: 'b', orgId: 'o1', projectId: 'p1', vector: vec(1), kind: 'new', seq: 1 };
    start({ rebuilt: true, pool: vec(1), leases: [lease('a')], queue: [waiting], seq: 1 });
    await settle();
    expect(state()).toMatchObject({ leases: ['a'], queue: [{ runId: 'b' }] });

    sendSignal(restoreLeases, { leases: [lease('a'), lease('b')] });
    await settle();

    expect(state()).toMatchObject({ leases: ['a', 'b'], queue: [] });
    // `b` asked and is waiting for a grant (a reopened or resumed run), so it is told; `a` is not.
    expect(runtime.externalSignals).toEqual(['run-b:granted']);
  });

  it('does not rebuild a gate that continued as new', async () => {
    const rebuilt = vi.fn();
    runtime.activities.restoreGateState = async () => void rebuilt();
    start({ rebuilt: true, pool: vec(1) });
    await settle();

    expect(rebuilt).not.toHaveBeenCalled();
  });
});

describe('ResourceGateWorkflow setup tests', () => {
  const limits = { cpu: { guaranteed: 0, maximum: 2000 }, memory: { guaranteed: 0, maximum: 2048 } };
  const seed = { pool: vec(2), org: limits, project: null };
  it('grants a setup test through its own workflow id and holds its capacity like a run', async () => {
    runtime.activities.restoreGateState = async () => undefined;
    start({ pool: vec(2) });
    await settle();
    sendSignal(
      requestResourceSlot,
      {
        runId: 't1',
        workflowId: 'setup-test-t1',
        orgId: 'o1',
        projectId: 'p1',
        vector: vec(2),
        kind: 'new',
      },
      seed,
    );
    sendSignal(requestResourceSlot, { runId: 'r2', orgId: 'o1', projectId: 'p1', vector: vec(1), kind: 'new' }, seed);
    await settle();

    expect(runtime.externalSignals).toEqual(['setup-test-t1:granted']);
    expect(state()).toMatchObject({ leases: ['t1'], queue: [{ runId: 'r2' }] });

    sendSignal(releaseSlot, 't1');
    await settle();
    expect(runtime.externalSignals).toEqual(['setup-test-t1:granted', 'run-r2:granted']);
  });

  it('tells a queued setup test why it waits, at its own workflow id, when the reason changes', async () => {
    runtime.activities.restoreGateState = async () => undefined;
    start({ pool: vec(2) });
    await settle();
    const oneUnit = { cpu: { guaranteed: 0, maximum: 1000 }, memory: { guaranteed: 0, maximum: 1024 } };
    const small = { pool: vec(2), org: oneUnit, project: null };
    sendSignal(requestResourceSlot, { runId: 'r1', orgId: 'o1', projectId: 'p1', vector: vec(1), kind: 'new' }, small);
    sendSignal(
      requestResourceSlot,
      { runId: 't2', workflowId: 'setup-test-t2', orgId: 'o1', projectId: 'p1', vector: vec(1), kind: 'new' },
      small,
    );
    await settle();
    // The org is full, and the first reason comes back with the request: nothing is signalled for it.
    expect(state().queue).toEqual([{ runId: 't2', reason: 'org_full' }]);
    expect(runtime.externalSignals).toEqual(['run-r1:granted']);

    // Another org takes the last of the pool: the larger level is named now, and the setup test is told.
    sendSignal(requestResourceSlot, { runId: 'r3', orgId: 'o2', projectId: 'p2', vector: vec(1), kind: 'new' }, seed);
    await settle();
    expect(state().queue).toEqual([{ runId: 't2', reason: 'platform_full' }]);
    expect(runtime.externalSignals).toEqual([
      'run-r1:granted',
      'run-r3:granted',
      'setup-test-t2:waitReasonChanged:platform_full',
    ]);
  });
});
