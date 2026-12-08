import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { TASK_QUEUE, WORKFLOW } from '@agentdesk/core';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
let attempts = 0;

const stub = {
  async listUncheckedWebhookPaths(): Promise<string[]> {
    return ['acme/a', 'acme/b'];
  },
  async registerWebhookPathActivity(i: { path: string }) {
    // The first path is rate limited once, so the history holds an activity, a timer and a retry.
    attempts += 1;
    return i.path === 'acme/a' && attempts === 1
      ? { status: 'failed', reason: 'rate_limited', retryAfterSeconds: 60 }
      : { status: 'registered', reason: null };
  },
};

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities: stub,
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
});

describe('WebhookCheckWorkflow replay', () => {
  it('replays a recorded history without nondeterminism', async () => {
    const handle = await env.client.workflow.start(WORKFLOW.webhookCheck, {
      taskQueue: TASK_QUEUE,
      workflowId: `webhook-check-replay-${randomUUID()}`,
      args: [{ orgId: 'o1', connectionId: 'c1' }],
    });
    await handle.result();
    const history = await handle.fetchHistory();
    await Worker.runReplayHistory({ workflowsPath }, history, handle.workflowId);
  });
});
