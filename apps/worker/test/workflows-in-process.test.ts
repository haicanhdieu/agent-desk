import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeContinueAsNew,
  failedActivity,
  fireTimer,
  resetRuntime,
  runQuery,
  runtime,
  sendSignal,
  settle,
} from './helpers/fake-workflow-runtime';

vi.mock('@temporalio/workflow', () => import('./helpers/fake-workflow-runtime'));

import { PollOnceWorkflow, resumePollWorkflow } from '../src/workflows/poll.workflow';
import { OutboxSweepWorkflow, ReconcileWorkflow } from '../src/workflows/schedules.workflow';
import { SetupTestWorkflow } from '../src/workflows/setup-test.workflow';
import { WebhookCheckWorkflow } from '../src/workflows/webhook-check.workflow';
import { CONTINUE_AS_NEW_AFTER, ProjectGateWorkflow } from '../src/workflows/gate.workflow';
import {
  endSetupTest,
  gateState,
  granted,
  releaseSlot,
  requestSlot,
  setLimit,
  type GateState,
} from '../src/workflows/signals';
import type { PollOutcome } from '../src/activities/poll.activity';

beforeEach(() => {
  resetRuntime();
});
afterEach(() => {
  vi.useRealTimers();
});

const poll = { orgId: 'o1', projectId: 'p1' };

describe('PollOnceWorkflow', () => {
  const run = async (outcome: PollOutcome) => {
    const calls: unknown[] = [];
    runtime.activities.pollOnce = () => Promise.resolve(outcome);
    runtime.activities.pausePollSchedule = (input) => {
      calls.push(input);
      return Promise.resolve();
    };
    const result = await PollOnceWorkflow(poll);
    return { result, calls };
  };

  it.each<PollOutcome>(['ok', 'not_modified', 'skipped', { backoffSeconds: 30 }])(
    'does not pause the schedule after %j',
    async (outcome) => {
      const { result, calls } = await run(outcome);
      expect(result).toEqual(outcome);
      expect(calls).toEqual([]);
    },
  );

  it('pauses with the reset time and starts the resume timer on a rate limit', async () => {
    const until = '2026-01-01T00:10:00.000Z';
    const { result, calls } = await run({ pause: 'rate_limited', until });
    expect(result).toEqual({ pause: 'rate_limited', until });
    expect(calls).toEqual([{ ...poll, note: 'rate limited', resumeAt: until }]);
  });

  it('pauses without a resume time when the token was revoked', async () => {
    const { calls } = await run({ pause: 'token_revoked' });
    expect(calls).toEqual([{ ...poll, note: 'token revoked' }]);
  });
});

describe('resumePollWorkflow', () => {
  it('sleeps until the reset time, then unpauses once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const resumed: unknown[] = [];
    runtime.activities.resumePollSchedule = (input) => {
      resumed.push(input);
      return Promise.resolve({ resumed: true });
    };
    await resumePollWorkflow({ ...poll, until: '2026-01-01T00:01:00.000Z' });
    expect(runtime.sleeps).toEqual([60_000]);
    expect(resumed).toEqual([poll]);
  });

  it('sleeps again when a later rate limit moved the reset time, and never for a negative span', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const answers = [{ waitUntil: '2026-01-01T00:05:00.000Z' }, { resumed: true }];
    runtime.activities.resumePollSchedule = () => Promise.resolve(answers.shift());
    // The first reset time is already past: the sleep is clamped to 0.
    await resumePollWorkflow({ ...poll, until: '2025-12-31T23:00:00.000Z' });
    expect(runtime.sleeps).toEqual([0, 300_000]);
    expect(answers).toEqual([]);
  });
});

describe('schedule workflows', () => {
  it('OutboxSweepWorkflow returns how many runs the sweep started', async () => {
    runtime.activities.sweepOutbox = () => Promise.resolve(3);
    expect(await OutboxSweepWorkflow()).toBe(3);
  });

  it('ReconcileWorkflow runs the reconcile activity', async () => {
    const reconcile = vi.fn(() => Promise.resolve());
    runtime.activities.reconcile = reconcile;
    runtime.activities.startLostWebhookChecks = () => Promise.resolve(0);
    await ReconcileWorkflow();
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('ReconcileWorkflow does not start webhook checks for a new run', async () => {
    const order: string[] = [];
    runtime.activities.reconcile = () => Promise.resolve().then(() => void order.push('reconcile'));
    runtime.activities.startLostWebhookChecks = () => Promise.resolve(2).then((n) => (order.push('checks'), n));
    await ReconcileWorkflow();
    expect(order).toEqual(['reconcile']);
  });

  it('ReconcileWorkflow replays the webhook checks step for a history that started before the stop', async () => {
    runtime.unpatched.add('webhook-check-stop');
    const order: string[] = [];
    runtime.activities.reconcile = () => Promise.resolve().then(() => void order.push('reconcile'));
    runtime.activities.startLostWebhookChecks = () => Promise.resolve(2).then((n) => (order.push('checks'), n));
    await ReconcileWorkflow();
    expect(order).toEqual(['reconcile', 'checks']);
  });

  it('ReconcileWorkflow skips the webhook checks for a history that started before the patch', async () => {
    runtime.unpatched.add('reconcile-restarts-webhook-checks');
    const order: string[] = [];
    runtime.activities.reconcile = () => Promise.resolve().then(() => void order.push('reconcile'));
    runtime.activities.startLostWebhookChecks = () => Promise.resolve(2).then((n) => (order.push('checks'), n));
    await ReconcileWorkflow();
    expect(order).toEqual(['reconcile']);
  });
});

describe('WebhookCheckWorkflow', () => {
  const input = { orgId: 'o1', connectionId: 'c1' };

  it('registers each unchecked path in order and counts them', async () => {
    const seen: string[] = [];
    runtime.activities.listUncheckedWebhookPaths = () => Promise.resolve(['acme/a', 'acme/b']);
    runtime.activities.registerWebhookPathActivity = (i: { path: string }) => {
      seen.push(i.path);
      return Promise.resolve({ status: 'registered', reason: null });
    };
    expect(await WebhookCheckWorkflow(input)).toEqual({ checked: 2 });
    expect(seen).toEqual(['acme/a', 'acme/b']);
  });

  it('sleeps for the provider wait time after a rate limit, then retries the path once', async () => {
    const seen: string[] = [];
    const answers = [{ status: 'failed', reason: 'rate_limited', retryAfterSeconds: 90 }, { status: 'registered' }];
    runtime.activities.listUncheckedWebhookPaths = () => Promise.resolve(['acme/a']);
    runtime.activities.registerWebhookPathActivity = (i: { path: string }) => {
      seen.push(i.path);
      return Promise.resolve(answers.shift());
    };
    expect(await WebhookCheckWorkflow(input)).toEqual({ checked: 1 });
    expect(runtime.sleeps).toEqual([90_000]);
    expect(seen).toEqual(['acme/a', 'acme/a']);
  });
});

describe('SetupTestWorkflow', () => {
  const ref = { orgId: 'o1', setupTestId: 's1' };
  const stub = (opts: {
    follow: () => Promise<{ status: 'passed' | 'failed' } | null>;
    create?: () => Promise<void>;
  }) => {
    const calls: string[] = [];
    // The test waits for a free capacity slot before its pod is created: grant it as the request lands.
    runtime.activities.requestSetupTestSlot = () => {
      calls.push('slot');
      void Promise.resolve().then(() => sendSignal(granted));
      return Promise.resolve({ failCode: null });
    };
    runtime.activities.createSetupTestJob = async () => {
      calls.push('create');
      await opts.create?.();
    };
    runtime.activities.followSetupTestLogs = async () => {
      calls.push('follow');
      return opts.follow();
    };
    runtime.activities.finalizeSetupTest = () => {
      calls.push('finalize');
      return Promise.resolve();
    };
    return calls;
  };

  it('finalizes (deletes the pod) as soon as a passed result is recorded', async () => {
    const calls = stub({ follow: () => Promise.resolve({ status: 'passed' }) });
    await expect(SetupTestWorkflow(ref)).resolves.toEqual({ status: 'passed' });
    expect(calls).toEqual(['slot', 'create', 'follow', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('finalizes at once on a failed result too, and keeps reporting it', async () => {
    const calls = stub({ follow: () => Promise.resolve({ status: 'failed' }) });
    await expect(SetupTestWorkflow(ref)).resolves.toEqual({ status: 'failed' });
    expect(calls).toEqual(['slot', 'create', 'follow', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('finalizes at once when there is no result', async () => {
    const calls = stub({ follow: () => Promise.resolve(null) });
    await expect(SetupTestWorkflow(ref)).resolves.toEqual({ status: 'ended' });
    expect(calls).toEqual(['slot', 'create', 'follow', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('endSetupTest while following cancels the follow, finalizes and ends without a result', async () => {
    const calls = stub({ follow: () => new Promise(() => undefined) });
    const done = SetupTestWorkflow(ref);
    await settle();
    sendSignal(endSetupTest);
    await expect(done).resolves.toEqual({ status: 'ended' });
    expect(calls).toEqual(['slot', 'create', 'follow', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('finalizes and then rethrows when create fails', async () => {
    const calls = stub({ follow: () => Promise.resolve(null), create: () => Promise.reject(new Error('no cluster')) });
    await expect(SetupTestWorkflow(ref)).rejects.toThrow('no cluster');
    expect(calls).toEqual(['slot', 'create', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('finalizes and then rethrows when following the logs fails', async () => {
    const calls = stub({ follow: () => Promise.reject(new Error('stream broke')) });
    await expect(SetupTestWorkflow(ref)).rejects.toThrow('stream broke');
    expect(calls).toEqual(['slot', 'create', 'follow', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });
});

describe('SetupTestWorkflow waiting for a slot', () => {
  const ref = { orgId: 'o1', setupTestId: 's1' };
  const REASK_MS = 5 * 60_000;
  /** A gate that queues the test: `ask` answers each request in turn (the first is the original request). */
  const queued = (ask: (n: number) => Promise<{ failCode: 'run_exceeds_allocation' | null }>) => {
    const calls: string[] = [];
    let asks = 0;
    runtime.manualTime = true;
    runtime.activities.requestSetupTestSlot = () => {
      asks += 1;
      calls.push('slot');
      return ask(asks);
    };
    runtime.activities.createSetupTestJob = () => {
      calls.push('create');
      return Promise.resolve();
    };
    runtime.activities.followSetupTestLogs = () => {
      calls.push('follow');
      return Promise.resolve({ status: 'passed' });
    };
    runtime.activities.finalizeSetupTest = () => {
      calls.push('finalize');
      return Promise.resolve();
    };
    return calls;
  };
  const queuedAnswer = () => Promise.resolve({ failCode: null });

  it('fails with the allocation error, creates no pod and gives the slot back when the first ask says the test never fits', async () => {
    const calls = queued(() => Promise.resolve({ failCode: 'run_exceeds_allocation' }));
    await expect(SetupTestWorkflow(ref)).rejects.toMatchObject({ type: 'RunExceedsAllocation' });
    expect(calls).toEqual(['slot', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('asks again after 5 minutes and fails with the allocation error when the gate now says the test never fits', async () => {
    const calls = queued((n) => Promise.resolve({ failCode: n === 1 ? null : 'run_exceeds_allocation' }));
    const done = SetupTestWorkflow(ref);
    const failed = expect(done).rejects.toMatchObject({ type: 'RunExceedsAllocation' });
    await settle();
    expect(calls).toEqual(['slot']);
    fireTimer(REASK_MS);
    await failed;
    expect(calls).toEqual(['slot', 'slot', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('keeps waiting when a re-ask fails with an ordinary error or an activity failure of another type, then runs once granted', async () => {
    const calls = queued((n) => {
      if (n === 2) return Promise.reject(new Error('gate unreachable'));
      if (n === 3) return Promise.reject(failedActivity('requestSetupTestSlot', 'gate busy', 'SomethingElse'));
      return queuedAnswer();
    });
    const done = SetupTestWorkflow(ref);
    await settle();
    fireTimer(REASK_MS);
    await settle();
    fireTimer(REASK_MS);
    await settle();
    expect(calls).toEqual(['slot', 'slot', 'slot']);
    sendSignal(granted);
    await expect(done).resolves.toEqual({ status: 'passed' });
    expect(calls).toEqual(['slot', 'slot', 'slot', 'create', 'follow', 'finalize']);
  });

  it('ends the wait with the failure when a re-ask finds the setup test gone, and finalizes', async () => {
    const calls = queued((n) =>
      n === 1 ? queuedAnswer() : Promise.reject(failedActivity('requestSetupTestSlot', 'gone', 'SetupTestNotFound')),
    );
    const done = SetupTestWorkflow(ref);
    const failed = expect(done).rejects.toMatchObject({ cause: { type: 'SetupTestNotFound' } });
    await settle();
    fireTimer(REASK_MS);
    await failed;
    expect(calls).toEqual(['slot', 'slot', 'finalize']);
    expect(runtime.externalSignals).toEqual(['resource-gate:releaseSlot:s1']);
  });

  it('still finalizes and ends when the gate is gone as the slot is given back', async () => {
    const calls = queued(queuedAnswer);
    runtime.externalGone.add('resource-gate');
    const done = SetupTestWorkflow(ref);
    await settle();
    sendSignal(endSetupTest);
    await expect(done).resolves.toEqual({ status: 'ended' });
    expect(calls).toEqual(['slot', 'finalize']);
    expect(runtime.externalSignals).toEqual([]);
  });
});

describe('ProjectGateWorkflow', () => {
  const start = (input: Parameters<typeof ProjectGateWorkflow>[0]) => {
    const failed: unknown[] = [];
    void ProjectGateWorkflow(input).catch((e: unknown) => failed.push(e));
    return failed;
  };
  const snapshot = () => runQuery<GateState>(gateState);

  it('grants FIFO up to the limit and hands a released slot to the next in line', async () => {
    start({ projectId: 'p1', limit: 1 });
    sendSignal(requestSlot, 'a');
    sendSignal(requestSlot, 'b');
    await settle();
    expect(runtime.externalSignals).toEqual(['run-a:granted']);
    expect(snapshot()).toMatchObject({ limit: 1, active: ['a'], queue: ['b'], settled: true });

    sendSignal(releaseSlot, 'a');
    await settle();
    expect(runtime.externalSignals).toEqual(['run-a:granted', 'run-b:granted']);
    expect(snapshot()).toMatchObject({ active: ['b'], queue: [] });
  });

  it('re-sends granted to an active run that asks again, and ignores a duplicate queue request', async () => {
    start({ projectId: 'p1', limit: 1 });
    sendSignal(requestSlot, 'a');
    sendSignal(requestSlot, 'b');
    await settle();
    sendSignal(requestSlot, 'a');
    sendSignal(requestSlot, 'a');
    sendSignal(requestSlot, 'b');
    await settle();
    expect(runtime.externalSignals).toEqual(['run-a:granted', 'run-a:granted']);
    expect(snapshot()).toMatchObject({ active: ['a'], queue: ['b'] });
  });

  it('release drops a queued run and forgets a pending re-grant', async () => {
    start({ projectId: 'p1', limit: 1 });
    sendSignal(requestSlot, 'a');
    sendSignal(requestSlot, 'b');
    await settle();
    // b leaves the queue; a asks again and then releases before the grant goes out.
    sendSignal(releaseSlot, 'b');
    sendSignal(requestSlot, 'a');
    sendSignal(releaseSlot, 'a');
    await settle();
    expect(runtime.externalSignals).toEqual(['run-a:granted']);
    expect(snapshot()).toMatchObject({ active: [], queue: [] });
  });

  it('setLimit grants the waiting runs; a bad limit is ignored or treated as zero', async () => {
    start({ projectId: 'p1', limit: Number.NaN });
    sendSignal(requestSlot, 'a');
    await settle();
    expect(snapshot()).toMatchObject({ limit: 0, active: [], queue: ['a'] });

    sendSignal(setLimit, Number.NaN);
    sendSignal(setLimit, 2.9);
    await settle();
    expect(snapshot()).toMatchObject({ limit: 2, active: ['a'] });
    sendSignal(setLimit, -4);
    expect(runQuery<GateState>(gateState).limit).toBe(0);
  });

  it('frees the slot of a run whose workflow is gone, so the next one is granted', async () => {
    runtime.externalGone.add('run-ghost');
    start({ projectId: 'p1', limit: 1 });
    sendSignal(requestSlot, 'ghost');
    sendSignal(requestSlot, 'b');
    await settle();
    expect(runtime.externalSignals).toEqual(['run-b:granted']);
    expect(snapshot()).toMatchObject({ active: ['b'], queue: [] });
  });

  it('resumes from the queue and active set it was handed', async () => {
    start({ projectId: 'p1', limit: 2, queue: ['c'], active: ['a'] });
    await settle();
    expect(runtime.externalSignals).toEqual(['run-c:granted']);
    expect(snapshot()).toMatchObject({ active: ['a', 'c'], queue: [] });
  });

  it('continues as new with its state after many signals', async () => {
    const failed = start({ projectId: 'p1', limit: 1 });
    for (let i = 0; i < CONTINUE_AS_NEW_AFTER; i++) sendSignal(requestSlot, `r${i}`);
    expect(snapshot().settled).toBe(false);
    await settle();
    const next = failed[0];
    expect(next).toBeInstanceOf(FakeContinueAsNew);
    const [carried] = (next as FakeContinueAsNew).args;
    expect(carried).toMatchObject({ projectId: 'p1', limit: 1, active: ['r0'] });
    expect((carried as { queue: string[] }).queue).toHaveLength(CONTINUE_AS_NEW_AFTER - 1);
  });
});
