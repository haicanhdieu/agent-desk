import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/common';
import { TASK_QUEUE, WORKFLOW, spawnScheduleId } from '@agentdesk/core';
import { createLocalTestEnv } from './helpers/temporal-env';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

const ORG = '99999999-9999-4999-8999-999999999991';
const PROJECT = '99999999-9999-4999-8999-999999999992';

interface FireInput {
  orgId: string;
  projectId: string;
  spawnerId: string;
  scheduledFor: string;
}

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
let taskQueue: string;
let calls: FireInput[] = [];
let failFirst = 0;

const stub = {
  async fireSpawner(input: FireInput): Promise<{ outcome: 'started'; runId: string }> {
    calls.push(input);
    if (calls.length <= failFirst) throw ApplicationFailure.retryable('database down');
    return { outcome: 'started', runId: 'r1' };
  },
};

beforeAll(async () => {
  env = await createLocalTestEnv();
  taskQueue = `${TASK_QUEUE}-spawner-${randomUUID()}`;
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowsPath,
    activities: stub,
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker?.shutdown();
  await running;
  await env?.teardown();
});

beforeEach(() => {
  calls = [];
  failFirst = 0;
});

/** Temporal stamps the tick with whole-second precision. */
const tickTime = (at: Date): string => new Date(Math.floor(at.getTime() / 1000) * 1000).toISOString();

/** What the Schedule does on a tick: starts the workflow, which Temporal stamps with `TemporalScheduledStartTime`. */
async function fireOnce(spawnerId: string): Promise<string> {
  const id = spawnScheduleId(spawnerId);
  const handle = await env.client.schedule.create({
    scheduleId: id,
    spec: { cronExpressions: ['0 0 1 1 *'] },
    action: {
      type: 'startWorkflow',
      workflowType: WORKFLOW.spawnerFire,
      taskQueue,
      args: [{ orgId: ORG, projectId: PROJECT, spawnerId }],
    },
  });
  try {
    await handle.trigger();
    for (let i = 0; i < 100; i++) {
      const info = (await handle.describe()).info;
      const action = info.recentActions[0];
      if (action !== undefined && calls.length > failFirst) return tickTime(action.scheduledAt);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the schedule did not fire the workflow within 10 s');
  } finally {
    await handle.delete();
  }
}

describe('SpawnerFireWorkflow', () => {
  it('hands the activity the schedule start time, not the wall clock', async () => {
    const scheduledAt = await fireOnce(randomUUID());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.scheduledFor).toBe(scheduledAt);
    expect(calls[0]).toMatchObject({ orgId: ORG, projectId: PROJECT });
  });

  it('a retried activity gets the same scheduledFor', async () => {
    failFirst = 1;
    const scheduledAt = await fireOnce(randomUUID());
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.scheduledFor)).toEqual([scheduledAt, scheduledAt]);
  });
});
