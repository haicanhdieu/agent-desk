import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import { Worker } from '@temporalio/worker';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { WorkflowFailedError, type WorkflowHandle } from '@temporalio/client';
import { SIGNAL, TASK_QUEUE, WORKFLOW, setupTestWorkflowId } from '@agentdesk/core';
import * as signals from '../src/workflows/signals';
import type { BrokerHealthActivities } from '../src/activities/broker-health.activity';
import type {
  SetupTestActivities,
  SetupTestRef,
  SetupTestResult,
  SetupTestSlotActivities,
} from '../src/activities/setup-test.activities';

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}-history.json`, import.meta.url));
const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

interface Script {
  calls: string[];
  args: unknown[][];
  /** `block`: `followSetupTestLogs` waits until cancelled (no result yet). */
  follow: 'result' | 'block' | 'throw';
  result: SetupTestResult;
  createThrows: boolean;
  followCancelled: boolean;
  /** What the capacity gate answers: `queued` leaves the test waiting until the spec sends `granted`. */
  slot: { queued: boolean; failCode: 'run_exceeds_allocation' | null };
  slotAsked: boolean;
  /** How many times the gate was asked. */
  slotAsks: number;
  /** This many of the first asks fail with a retryable error, as when the gate's answer cannot be read. */
  unreadableAsks: number;
  /** When set, an unreadable ask stays in flight until this settles. */
  unreadableAfter?: Promise<void>;
  /** What the gate does from the second ask on: `unreachable` makes the activity fail, `unreachableNotFoundText` fails it with an ordinary error whose text says "not found", `notFound` with the typed row-gone failure. */
  reask: {
    failCode: 'run_exceeds_allocation' | null;
    fails: 'no' | 'unreachable' | 'unreachableNotFoundText' | 'notFound';
  };
}
const scripts = new Map<string, Script>();
/** What the credential broker's health check answers (it takes no argument, so it is shared); reset by `newTest`. */
const broker = { healthy: true, throws: false, checks: 0 };
const script = (id: string): Script => {
  const s = scripts.get(id);
  if (!s) throw new Error('no script');
  return s;
};

function activities(): SetupTestActivities & SetupTestSlotActivities & BrokerHealthActivities {
  const note = (ref: SetupTestRef, name: string, args: unknown[]): Script => {
    const s = script(ref.setupTestId);
    s.calls.push(name);
    s.args.push(args);
    return s;
  };
  return {
    async checkBrokerHealth() {
      broker.checks += 1;
      if (broker.throws) throw new Error('check failed');
      return { healthy: broker.healthy };
    },
    async requestSetupTestSlot(ref) {
      const s = script(ref.setupTestId);
      s.slotAsked = true;
      s.slotAsks += 1;
      if (s.slotAsks <= s.unreadableAsks) {
        if (s.unreadableAfter) {
          await s.unreadableAfter;
          // A server does not retry a failure once cancel was asked. The test server drops a retryable one, so say so.
          throw ApplicationFailure.nonRetryable('resource gate did not settle');
        }
        throw new Error('resource gate did not settle');
      }
      if (s.slotAsks > 1) {
        if (s.reask.fails === 'unreachable') throw ApplicationFailure.nonRetryable('gate unreachable');
        if (s.reask.fails === 'unreachableNotFoundText') {
          throw ApplicationFailure.nonRetryable('workflow not found', 'WorkflowNotFound');
        }
        if (s.reask.fails === 'notFound') {
          throw ApplicationFailure.nonRetryable('setup test not found', 'SetupTestNotFound');
        }
        if (s.reask.failCode !== null) return { queued: false, reason: null, failCode: s.reask.failCode };
      }
      // The gate grants a test that fits by signalling the workflow; a queued one waits for the spec to do it.
      if (!s.slot.queued && s.slot.failCode === null) {
        await env.client.workflow.getHandle(setupTestWorkflowId(ref.setupTestId)).signal(signals.granted);
      }
      return { queued: s.slot.queued, reason: s.slot.queued ? 'org_full' : null, failCode: s.slot.failCode };
    },
    async createSetupTestJob(...args) {
      const s = note(args[0], 'create', args);
      if (s.createThrows) throw ApplicationFailure.nonRetryable('boom');
    },
    async followSetupTestLogs(...args) {
      const s = note(args[0], 'follow', args);
      if (s.follow === 'throw') throw ApplicationFailure.nonRetryable('pod never started');
      if (s.follow === 'block') {
        const c = Context.current();
        const hb = setInterval(() => c.heartbeat(), 100);
        try {
          await c.cancelled;
        } catch (err) {
          if (err instanceof CancelledFailure) s.followCancelled = true;
          throw err;
        } finally {
          clearInterval(hb);
        }
      }
      return s.result;
    },
    async finalizeSetupTest(...args) {
      note(args[0], 'finalize', args);
    },
  };
}

function newTest(over: Partial<Script> = {}) {
  const ref: SetupTestRef = { orgId: randomUUID(), setupTestId: randomUUID() };
  broker.healthy = true;
  broker.throws = false;
  broker.checks = 0;
  const s: Script = {
    calls: [],
    args: [],
    follow: 'result',
    result: { status: 'passed' },
    createThrows: false,
    followCancelled: false,
    slot: { queued: false, failCode: null },
    slotAsked: false,
    slotAsks: 0,
    unreadableAsks: 0,
    reask: { failCode: null, fails: 'no' },
    ...over,
  };
  scripts.set(ref.setupTestId, s);
  return { ref, s };
}

const start = (ref: SetupTestRef): Promise<WorkflowHandle> =>
  env.client.workflow.start(WORKFLOW.setupTest, {
    taskQueue: TASK_QUEUE,
    workflowId: setupTestWorkflowId(ref.setupTestId),
    args: [ref],
  });

const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, what: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return;
    await sleepReal(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities: activities(),
    maxHeartbeatThrottleInterval: 200,
    defaultHeartbeatThrottleInterval: 200,
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
});

describe('SetupTestWorkflow', () => {
  it('names are shared with the api', () => {
    expect(signals.endSetupTest.name).toBe(SIGNAL.endSetupTest);
    expect(WORKFLOW.setupTest).toBe('SetupTestWorkflow');
    expect(setupTestWorkflowId('abc')).toBe('setup-test-abc');
  });

  it('a passed test is finalized (pod deleted) as soon as the result is recorded, with no wait', async () => {
    const { ref, s } = newTest();
    const h = await start(ref);
    expect(await h.result()).toEqual({ status: 'passed' });
    expect(s.calls).toEqual(['create', 'follow', 'finalize']);
    const timers = ((await h.fetchHistory()).events ?? []).filter((e) => e.timerStartedEventAttributes);
    expect(timers).toHaveLength(0);
  });

  it('a failed test is finalized (pod deleted) as soon as the result is recorded, with no wait', async () => {
    const { ref, s } = newTest({ result: { status: 'failed' } });
    const h = await start(ref);
    expect(await h.result()).toEqual({ status: 'failed' });
    expect(s.calls).toEqual(['create', 'follow', 'finalize']);
    const timers = ((await h.fetchHistory()).events ?? []).filter((e) => e.timerStartedEventAttributes);
    expect(timers).toHaveLength(0);
  });

  it('a test that ends with no result (pod died before a result marker) finalizes at once', async () => {
    const { ref, s } = newTest({ result: null });
    const h = await start(ref);
    expect(await h.result()).toEqual({ status: 'ended' });
    expect(s.calls).toEqual(['create', 'follow', 'finalize']);
    const timers = ((await h.fetchHistory()).events ?? []).filter((e) => e.timerStartedEventAttributes);
    expect(timers).toHaveLength(0);
  });

  it('only the ids reach the activities: no script, no token in any argument', async () => {
    const { ref, s } = newTest();
    const h = await start(ref);
    await h.result();
    expect(s.args).toHaveLength(3);
    for (const a of s.args) expect(a).toEqual([{ orgId: ref.orgId, setupTestId: ref.setupTestId }]);
    // Workflow input and activity-scheduled inputs in the history carry the ids and nothing else.
    const payloads: string[] = [];
    for (const e of (await h.fetchHistory()).events ?? []) {
      const input = e.workflowExecutionStartedEventAttributes?.input ?? e.activityTaskScheduledEventAttributes?.input;
      for (const p of input?.payloads ?? []) payloads.push(Buffer.from(p.data ?? new Uint8Array()).toString('utf8'));
    }
    expect(payloads).toHaveLength(5); // workflow start + slot + create + follow + finalize
    for (const p of payloads) expect(JSON.parse(p)).toEqual({ orgId: ref.orgId, setupTestId: ref.setupTestId });
  });

  it('waits for a free slot in the capacity gate before it creates the pod', async () => {
    const { ref, s } = newTest({ slot: { queued: true, failCode: null } });
    const h = await start(ref);
    await waitFor(() => s.slotAsked, 'the slot request');
    await sleepReal(300);
    expect(s.calls).toEqual([]);
    await h.signal(signals.granted);
    expect(await h.result()).toEqual({ status: 'passed' });
    expect(s.calls).toEqual(['create', 'follow', 'finalize']);
  });

  describe('a test waits while the credential broker is unhealthy', () => {
    it('asks no slot and creates no pod until the broker answers, then goes on by itself', async () => {
      const { ref, s } = newTest();
      broker.healthy = false;
      const h = await start(ref);
      await waitFor(() => broker.checks === 1, 'the first health check');
      await env.sleep('31 seconds');
      await waitFor(() => broker.checks >= 2, 'a second health check');
      expect(s.slotAsked).toBe(false);
      expect(s.calls).toEqual([]);
      broker.healthy = true;
      expect(await h.result()).toEqual({ status: 'passed' });
      expect(s.slotAsked).toBe(true);
      expect(s.calls).toEqual(['create', 'follow', 'finalize']);
    });

    it('a health check that throws counts as unhealthy: no slot ask, no pod, and it goes on once the check answers', async () => {
      const { ref, s } = newTest();
      broker.throws = true;
      const h = await start(ref);
      await waitFor(() => broker.checks === 1, 'the first health check');
      await env.sleep('31 seconds');
      await waitFor(() => broker.checks >= 2, 'a second health check');
      expect(s.slotAsked).toBe(false);
      expect(s.calls).toEqual([]);
      broker.throws = false;
      expect(await h.result()).toEqual({ status: 'passed' });
      expect(s.slotAsked).toBe(true);
    });

    it('the end signal while it waits ends the test with no slot ask and no pod', async () => {
      const { ref, s } = newTest();
      broker.healthy = false;
      const h = await start(ref);
      await waitFor(() => broker.checks === 1, 'the first health check');
      await h.signal(signals.endSetupTest);
      expect(await h.result()).toEqual({ status: 'ended' });
      expect(s.slotAsked).toBe(false);
      expect(s.calls).toEqual(['finalize']);
    });
  });

  it('a test larger than any allocation fails without creating a pod, and still finalizes', async () => {
    const { ref, s } = newTest({ slot: { queued: false, failCode: 'run_exceeds_allocation' } });
    const h = await start(ref);
    await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(s.calls).toEqual(['finalize']);
  });

  it('an end signal while it waits for a slot ends the test without creating a pod', async () => {
    const { ref, s } = newTest({ slot: { queued: true, failCode: null } });
    const h = await start(ref);
    await waitFor(() => s.slotAsked, 'the slot request');
    await h.signal(signals.endSetupTest);
    expect(await h.result()).toEqual({ status: 'ended' });
    expect(s.calls).toEqual(['finalize']);
  });

  describe('a first slot request against a gate that cannot be read', () => {
    /** Skips server time, a few seconds at a go, until the predicate holds. */
    async function skipTo(pred: () => boolean, what: string): Promise<void> {
      for (let i = 0; i < 60; i += 1) {
        if (pred()) return;
        await env.sleep('5 seconds');
        await sleepReal(10);
      }
      throw new Error(`timed out waiting for ${what}`);
    }

    it('keeps asking past 5 failed tries and runs the test once the gate answers', async () => {
      const { ref, s } = newTest({ unreadableAsks: 7 });
      const h = await start(ref);
      expect(await h.result()).toEqual({ status: 'passed' });
      expect(s.slotAsks).toBe(8);
      expect(s.calls).toEqual(['create', 'follow', 'finalize']);
      await Worker.runReplayHistory({ workflowsPath }, await h.fetchHistory(), h.workflowId);
    });

    it('fails the test after about 15 minutes, with no pod and one finalize', async () => {
      const { ref, s } = newTest({ unreadableAsks: Infinity });
      const h = await start(ref);
      await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      const { startTime, closeTime } = await h.describe();
      const minutes = ((closeTime?.getTime() ?? 0) - startTime.getTime()) / 60_000;
      expect(minutes).toBeGreaterThanOrEqual(13);
      expect(minutes).toBeLessThanOrEqual(15.1);
      expect(s.slotAsks).toBeGreaterThan(5);
      expect(s.calls).toEqual(['finalize']);
    });

    it('the end signal between two tries stops the retries and ends the test with no pod', async () => {
      const { ref, s } = newTest({ unreadableAsks: Infinity });
      const h = await start(ref);
      await skipTo(() => s.slotAsks >= 6, 'six tries');
      await h.signal(signals.endSetupTest);
      expect(await h.result()).toEqual({ status: 'ended' });
      const asked = s.slotAsks;
      await env.sleep('3 minutes');
      expect(s.slotAsks).toBe(asked);
      expect(s.calls).toEqual(['finalize']);
    });

    it('the end signal while a try is in flight ends the test as ended when that try then fails', async () => {
      let failTheTry = (): void => undefined;
      const unreadableAfter = new Promise<void>((resolve) => {
        failTheTry = resolve;
      });
      const { ref, s } = newTest({ unreadableAsks: Infinity, unreadableAfter });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first try');
      await h.signal(signals.endSetupTest);
      // The workflow has handled the signal once it has asked to cancel the in-flight request.
      const until = Date.now() + 15_000;
      let cancelAsked = false;
      while (!cancelAsked && Date.now() < until) {
        const events = (await h.fetchHistory()).events ?? [];
        cancelAsked = events.some((e) => e.activityTaskCancelRequestedEventAttributes);
        if (!cancelAsked) await sleepReal(25);
      }
      expect(cancelAsked).toBe(true);
      failTheTry();
      expect(await h.result()).toEqual({ status: 'ended' });
      expect(s.slotAsks).toBe(1);
      expect(s.calls).toEqual(['finalize']);
    });
  });

  describe('a test that waits for a slot asks the gate again every 5 minutes', () => {
    it('asks again after the interval, and creates the pod only after the grant, then finalizes once', async () => {
      const { ref, s } = newTest({ slot: { queued: true, failCode: null } });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await env.sleep('6 minutes');
      await waitFor(() => s.slotAsks === 2, 'the second slot request');
      expect(s.calls).toEqual([]);
      await h.signal(signals.granted);
      expect(await h.result()).toEqual({ status: 'passed' });
      expect(s.calls).toEqual(['create', 'follow', 'finalize']);
      expect(s.slotAsks).toBe(2);
    });

    it('fails with the allocation error, and finalizes, when the gate says on a re-ask that the test is too large', async () => {
      const { ref, s } = newTest({
        slot: { queued: true, failCode: null },
        reask: { failCode: 'run_exceeds_allocation', fails: 'no' },
      });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await env.sleep('6 minutes');
      await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      expect(s.calls).toEqual(['finalize']);
    });

    it('the end signal cancels the wait: no further ask, no pod, one finalize', async () => {
      const { ref, s } = newTest({ slot: { queued: true, failCode: null } });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await h.signal(signals.endSetupTest);
      expect(await h.result()).toEqual({ status: 'ended' });
      await env.sleep('20 minutes');
      expect(s.slotAsks).toBe(1);
      expect(s.calls).toEqual(['finalize']);
    });

    it('keeps waiting when a re-ask cannot reach the gate', async () => {
      const { ref, s } = newTest({
        slot: { queued: true, failCode: null },
        reask: { failCode: null, fails: 'unreachable' },
      });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await env.sleep('6 minutes');
      await waitFor(() => s.slotAsks === 2, 'the failed re-ask');
      await sleepReal(300);
      expect(s.calls).toEqual([]);
      await h.signal(signals.granted);
      expect(await h.result()).toEqual({ status: 'passed' });
      expect(s.calls).toEqual(['create', 'follow', 'finalize']);
    });

    it('keeps waiting when a re-ask fails with an ordinary error whose text says not found', async () => {
      const { ref, s } = newTest({
        slot: { queued: true, failCode: null },
        reask: { failCode: null, fails: 'unreachableNotFoundText' },
      });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await env.sleep('6 minutes');
      await waitFor(() => s.slotAsks === 2, 'the failed re-ask');
      await sleepReal(300);
      expect(s.calls).toEqual([]);
      await h.signal(signals.granted);
      expect(await h.result()).toEqual({ status: 'passed' });
    });

    it('fails the test when a re-ask finds the setup test gone', async () => {
      const { ref, s } = newTest({
        slot: { queued: true, failCode: null },
        reask: { failCode: null, fails: 'notFound' },
      });
      const h = await start(ref);
      await waitFor(() => s.slotAsks === 1, 'the first slot request');
      await env.sleep('6 minutes');
      await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      expect(s.calls).toEqual(['finalize']);
    });
  });

  it('end signal before result ends immediately and finalizes once', async () => {
    const { ref, s } = newTest({ follow: 'block', result: null });
    const h = await start(ref);
    await waitFor(() => s.calls.includes('follow'), 'follow to start');
    await h.signal(signals.endSetupTest);
    expect(await h.result()).toEqual({ status: 'ended' });
    expect(s.calls.filter((c) => c === 'finalize')).toHaveLength(1);
    expect(s.calls.at(-1)).toBe('finalize');
    // The follower is told to stop (it may notice just after the workflow moved on to finalize).
    await waitFor(() => s.followCancelled, 'follow cancellation');
  });

  it('finalize runs even when create throws', async () => {
    const { ref, s } = newTest({ createThrows: true });
    const h = await start(ref);
    await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(s.calls).toEqual(['create', 'finalize']);
  });

  it('finalize runs even when following the logs fails', async () => {
    const { ref, s } = newTest({ follow: 'throw' });
    const h = await start(ref);
    await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(s.calls).toEqual(['create', 'follow', 'finalize']);
  });

  it('a workflow cancellation finalizes too', async () => {
    const { ref, s } = newTest({ follow: 'block', result: null });
    const h = await start(ref);
    await waitFor(() => s.calls.includes('follow'), 'follow');
    await h.cancel();
    await expect(h.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(s.calls.filter((c) => c === 'finalize')).toHaveLength(1);
  });

  it('replay: a history from this workflow, and one recorded before the TTL wait was removed, replay without nondeterminism', async () => {
    const { ref } = newTest();
    const h = await start(ref);
    await h.result();
    await Worker.runReplayHistory({ workflowsPath }, await h.fetchHistory(), h.workflowId);
    // `setup-test-ttl-timer` was recorded from the workflow that waited out the TTL after the result (create returned
    // `{ ttlSeconds }`, then a timer). An open test like it must replay on the old path: finalizing at once is a
    // non-determinism error.
    const json: unknown = JSON.parse(await readFile(fixture('setup-test-ttl-timer'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-setup-test-ttl-timer');
  });

  it('replay: a test that was queued, asked the gate again once after 5 minutes and was then granted replays without nondeterminism', async () => {
    // Recorded from this workflow with a queued first ask, one skipped 5-minute wait, a second ask, then `granted`.
    const json: unknown = JSON.parse(await readFile(fixture('setup-test-slot-reask'), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, json, 'fixture-setup-test-slot-reask');
  });
});
