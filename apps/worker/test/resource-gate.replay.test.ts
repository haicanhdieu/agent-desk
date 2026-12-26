import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Worker } from '@temporalio/worker';
import { resetRuntime, runtime, sendSignal, settle } from './helpers/fake-workflow-runtime';
import { ResourceGateWorkflow } from '../src/workflows/resource-gate.workflow';
import { requestResourceSlot, slotOvertime } from '../src/workflows/signals';

// Only the direct workflow call below sees the fake; the replays run the real runtime in Temporal's own bundle.
vi.mock('@temporalio/workflow', () => import('./helpers/fake-workflow-runtime'));

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}-history.json`, import.meta.url));

describe('ResourceGateWorkflow replay', () => {
  it('a history recorded before the gate re-read the platform total replays without nondeterminism', async () => {
    // `resource-gate-pool-unset` was recorded from the gate before `gate-reads-pool`: pool unset, one run queued as
    // `pool_unset`, no timer and no activity. Scheduling a poll on replay is a non-determinism error.
    const json: unknown = JSON.parse(await readFile(fixture('resource-gate-pool-unset'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-resource-gate-pool-unset');
  });

  it('a history recorded before the gate signalled reason changes replays without nondeterminism', async () => {
    // `resource-gate-reason-change` was recorded from the gate before `gate-signals-reason`: a run queued as
    // `project_full` whose reason became `org_full` after a limit change, with no signal sent to it. Sending one on
    // replay is a non-determinism error.
    const json: unknown = JSON.parse(await readFile(fixture('resource-gate-reason-change'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-resource-gate-reason-change');
  });

  it('a history of a gate that asked an over-run run to yield replays without nondeterminism', async () => {
    const json: unknown = JSON.parse(await readFile(fixture('resource-gate-overrun'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-resource-gate-overrun');
  });

  it('a pre-patch gate never yields an over-run run', async () => {
    resetRuntime();
    runtime.unpatched.add('gate-yields-overrun');
    const vector = { cpuMillicores: 1000, memoryMiB: 1024 };
    const limits = { cpu: { guaranteed: 0, maximum: 1000 }, memory: { guaranteed: 0, maximum: 1024 } };
    void ResourceGateWorkflow({
      rebuilt: true,
      pool: vector,
      orgLimits: { o1: limits },
      leases: [{ runId: 'a', orgId: 'o1', projectId: 'p1', vector }],
    });
    await settle();
    sendSignal(slotOvertime, 'a', 100);
    sendSignal(requestResourceSlot, { runId: 'w', orgId: 'o1', projectId: 'p1', vector, kind: 'new' });
    await settle();
    expect(runtime.externalSignals).toEqual([]);
  });
});
