import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Client } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { resourceGateWorkflowId } from '@agentdesk/core';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import { ensureResourceGate } from '../src/resource-gate-boot';
import { gateTotals } from '../src/workflows/signals';

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: 'agentdesk',
    workflowsPath: fileURLToPath(new URL('./stub-workflows.ts', import.meta.url)),
    activities: { readPlatformPool: async () => null, restoreGateState: async () => undefined },
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
});

describe('ensureResourceGate', () => {
  it('starts the gate with no run and no limit save, so usage reads zero reserved', async () => {
    await ensureResourceGate(env.client, { cpuMillicores: 4000, memoryMiB: 8192 });
    const totals = await env.client.workflow.getHandle(resourceGateWorkflowId).query(gateTotals);
    expect(totals.poolReserved).toEqual({ cpuMillicores: 0, memoryMiB: 0 });
    expect(totals.byOrg).toEqual({});
  });

  it('is idempotent: a second boot keeps the running gate', async () => {
    await ensureResourceGate(env.client, null);
    const before = await env.client.workflow.getHandle(resourceGateWorkflowId).describe();
    await ensureResourceGate(env.client, null);
    await ensureResourceGate(env.client, null);
    const after = await env.client.workflow.getHandle(resourceGateWorkflowId).describe();
    expect(after.runId).toBe(before.runId);
    expect(after.status.name).toBe('RUNNING');
  });

  it('rethrows an error other than "already started"', async () => {
    const boom = new Error('temporal unavailable');
    const client = { workflow: { start: vi.fn().mockRejectedValue(boom) } } as unknown as Client;
    await expect(ensureResourceGate(client, null)).rejects.toBe(boom);
  });
});
