import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { TASK_QUEUE, WEBHOOK_CHECK_STOP_PATCH, WORKFLOW } from '@agentdesk/core';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

const oldReconcileHistory = fileURLToPath(
  new URL('./fixtures/reconcile-restarts-webhook-checks-history.json', import.meta.url),
);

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

  it('the webhook check lists no path, so a new check starts no registration', async () => {
    const real = await import('../src/activities/webhook-check.activity');
    const lists = { db: {} as never, registry: {} as never };
    expect(await real.listUncheckedWebhookPaths(lists, { orgId: 'o1', connectionId: 'c1' })).toEqual([]);
    expect(await real.listConnectionsNeedingCheck(lists, { orgId: 'o1' })).toEqual([]);
    expect(
      await real.registerWebhookPathActivity({} as never, { orgId: 'o1', connectionId: 'c1', path: 'acme/a' }),
    ).toEqual({ status: 'skipped', reason: null });
  });
});

describe('ReconcileWorkflow after the webhook check stop', () => {
  it('a new run does not start lost webhook checks, and records the stop patch', async () => {
    const calls: string[] = [];
    const taskQueue = `${TASK_QUEUE}-reconcile-stop-${randomUUID()}`;
    const reconcileWorker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities: {
        reconcile: async () => void calls.push('reconcile'),
        startLostWebhookChecks: async () => {
          calls.push('startLostWebhookChecks');
          return 0;
        },
      },
    });
    const handle = await reconcileWorker.runUntil(async () => {
      const h = await env.client.workflow.start(WORKFLOW.reconcile, { taskQueue, workflowId: `rec-${randomUUID()}` });
      await h.result();
      return h;
    });
    expect(calls).toEqual(['reconcile']);
    const history = await handle.fetchHistory();
    // A patch marker's payload is JSON `{ id, deprecated }`.
    const patchIds = (history.events ?? []).flatMap((e) =>
      (e.markerRecordedEventAttributes?.details?.['patch-data']?.payloads ?? []).map((p) =>
        Buffer.from(p.data ?? new Uint8Array()).toString('utf8'),
      ),
    );
    expect(patchIds.join('')).toContain(WEBHOOK_CHECK_STOP_PATCH);
    await Worker.runReplayHistory({ workflowsPath }, history, handle.workflowId);
  });

  it('a history recorded before the stop (marker and startLostWebhookChecks) replays without nondeterminism', async () => {
    // `reconcile-restarts-webhook-checks` was recorded from the workflow before `webhook-check-stop`: the old patch
    // marker, then the reconcile and startLostWebhookChecks activities. The stop must keep that step on replay.
    const json: unknown = JSON.parse(await readFile(oldReconcileHistory, 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-reconcile-restarts-webhook-checks');
  });
});
