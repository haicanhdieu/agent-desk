import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { TASK_QUEUE, WORKFLOW, webhookCheckWorkflowId } from '@agentdesk/core';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import type { Activities } from '../src/activities/types';

type Registered = Awaited<ReturnType<Activities['registerWebhookPathActivity']>>;

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

const ORG = '99999999-9999-4999-8999-999999999991';
const CONNECTION = '99999999-9999-4999-8999-999999999992';

/** What the stubbed activities see and answer. Each activity is idempotent, like the real ones. */
let unchecked: string[] = [];
let calls: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
let outcomes: Record<string, Registered[]> = {};

const stub = {
  async listUncheckedWebhookPaths(): Promise<string[]> {
    return [...unchecked];
  },
  async registerWebhookPathActivity(i: { path: string }): Promise<Registered> {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    calls.push(i.path);
    inFlight -= 1;
    return outcomes[i.path]?.shift() ?? { status: 'registered', reason: null };
  },
};

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities: stub as unknown as Record<string, (...args: unknown[]) => unknown>,
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
});

beforeEach(() => {
  unchecked = [];
  calls = [];
  inFlight = 0;
  maxInFlight = 0;
  outcomes = {};
});

const start = (workflowId = `${webhookCheckWorkflowId(CONNECTION)}-${randomUUID()}`) =>
  env.client.workflow.start(WORKFLOW.webhookCheck, {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [{ orgId: ORG, connectionId: CONNECTION }],
  });

describe('WebhookCheckWorkflow', () => {
  it('checks paths one at a time', async () => {
    unchecked = ['acme/a', 'acme/b', 'acme/c'];
    const h = await start();
    expect(await h.result()).toEqual({ checked: 3 });
    expect(calls).toEqual(['acme/a', 'acme/b', 'acme/c']);
    expect(maxInFlight).toBe(1);
  });

  it('a rate_limited result sleeps then retries the path', async () => {
    unchecked = ['acme/a'];
    outcomes['acme/a'] = [{ status: 'failed', reason: 'rate_limited', retryAfterSeconds: 3600 }];
    const before = await env.currentTimeMs();
    const h = await start();
    expect(await h.result()).toEqual({ checked: 1 });
    expect(calls).toEqual(['acme/a', 'acme/a']);
    expect((await env.currentTimeMs()) - before).toBeGreaterThanOrEqual(3_600_000);
  });

  it('caps the rate-limit sleep at one hour', async () => {
    unchecked = ['acme/a'];
    outcomes['acme/a'] = [{ status: 'failed', reason: 'rate_limited', retryAfterSeconds: 30 * 86_400 }];
    const h = await start();
    expect(await h.result()).toEqual({ checked: 1 });
    expect(calls).toEqual(['acme/a', 'acme/a']);
    // The time-skipping clock also jumps on its own, so the wait is read from the timer the workflow started.
    const history = await h.fetchHistory();
    const timers = (history.events ?? []).flatMap((e) =>
      e.timerStartedEventAttributes?.startToFireTimeout?.seconds === undefined ||
      e.timerStartedEventAttributes.startToFireTimeout.seconds === null
        ? []
        : [Number(String(e.timerStartedEventAttributes.startToFireTimeout.seconds))],
    );
    expect(timers).toEqual([3600]);
  });

  it('retries a rate limited path once more, not for ever', async () => {
    unchecked = ['acme/a'];
    outcomes['acme/a'] = [
      { status: 'failed', reason: 'rate_limited', retryAfterSeconds: 10 },
      { status: 'failed', reason: 'rate_limited', retryAfterSeconds: 10 },
      { status: 'failed', reason: 'rate_limited', retryAfterSeconds: 10 },
    ];
    const h = await start();
    expect(await h.result()).toEqual({ checked: 1 });
    expect(calls).toEqual(['acme/a', 'acme/a']);
  });

  it('does not sleep for a failure that carries no wait time', async () => {
    unchecked = ['acme/a'];
    outcomes['acme/a'] = [{ status: 'failed', reason: 'unavailable' }];
    const h = await start();
    expect(await h.result()).toEqual({ checked: 1 });
    expect(calls).toEqual(['acme/a']);
  });

  it('a second run with no unchecked paths makes no register call', async () => {
    unchecked = ['acme/a'];
    const first = await start();
    expect(await first.result()).toEqual({ checked: 1 });
    unchecked = [];
    calls = [];
    const second = await start();
    expect(await second.result()).toEqual({ checked: 0 });
    expect(calls).toEqual([]);
  });

  it('terminated run leaves rows consistent', async () => {
    // A run cut off after its first path: the next run lists what is still unchecked and finishes the rest. Each path
    // is registered once in total because the list shrinks as rows are written.
    unchecked = ['acme/a', 'acme/b'];
    const first = await start();
    await first.terminate('test');
    await expect(first.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    const written = new Set(calls);
    unchecked = unchecked.filter((p) => !written.has(p));
    const second = await start();
    expect(await second.result()).toEqual({ checked: unchecked.length });
    expect(new Set([...calls])).toEqual(new Set(['acme/a', 'acme/b']));
  });
});
