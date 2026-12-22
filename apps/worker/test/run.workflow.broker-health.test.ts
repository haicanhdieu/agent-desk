// RunWorkflow run in-process against the fake `@temporalio/workflow`: a run waits while the credential broker is
// unhealthy, before it asks the resource gate for a slot (so it holds no lease while it waits).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fireTimer,
  pendingTimers,
  resetRuntime,
  runQuery,
  runtime,
  sendSignal,
  sendUpdate,
  settle,
  waitFor,
} from './helpers/fake-workflow-runtime';

vi.mock('@temporalio/workflow', () => import('./helpers/fake-workflow-runtime'));

import { RunWorkflow, type RunOutcome } from '../src/workflows/run.workflow';
import { agentState, cancel, granted, resumeRun, runState, type RunState } from '../src/workflows/signals';
import type {
  FollowPodLogsResult,
  ProjectSlotInput,
  RequestSlotInput,
  RunContext,
} from '../src/activities/run.activities';
import type { SetRunStatusInput } from '../src/activities/run-status.activity';

const ORG = 'org1';
const RUN = 'run1';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const LIMITS = { cpu: { guaranteed: 1000, maximum: 4000 }, memory: { guaranteed: 2048, maximum: 8192 } };
const POOL = { cpuMillicores: 8000, memoryMiB: 16384 };
const RECHECK_MS = 30_000;

interface Harness {
  requests: RequestSlotInput[];
  statuses: SetRunStatusInput[];
  calls: string[];
  pods: { exit: (r: FollowPodLogsResult) => void }[];
  /** What the next health check answers. */
  healthy: boolean;
  healthChecks: number;
  outcome: RunOutcome | undefined;
  failure: unknown;
}

function start(): Harness {
  const h: Harness = {
    requests: [],
    statuses: [],
    calls: [],
    pods: [],
    healthy: true,
    healthChecks: 0,
    outcome: undefined,
    failure: undefined,
  };
  const ctx: RunContext = {
    orgId: ORG,
    runId: RUN,
    projectId: 'p1',
    agentId: 'a1',
    status: 'queued',
    timeoutSeconds: 7200,
    maxConcurrentRuns: 2,
    idleEndSeconds: 600,
    allocation: { project: LIMITS, org: LIMITS, pool: POOL, runner: RUNNER },
  };
  runtime.manualTime = true;
  const a = runtime.activities;
  a.loadRun = () => Promise.resolve(ctx);
  a.checkBrokerHealth = () => {
    h.healthChecks += 1;
    return Promise.resolve({ healthy: h.healthy });
  };
  a.requestSlot = (input: RequestSlotInput | ProjectSlotInput) => {
    if ('vector' in input) h.requests.push(input);
    queueMicrotask(() => sendSignal(granted));
    return Promise.resolve({ queued: false, reason: null, failCode: null });
  };
  a.setRunStatus = (input: SetRunStatusInput) => {
    h.statuses.push(input);
    return Promise.resolve({});
  };
  a.createRunSecretAndJob = () => {
    h.calls.push('createRunSecretAndJob');
    return Promise.resolve(undefined);
  };
  a.postComment = () => Promise.resolve();
  a.followPodLogs = () =>
    new Promise<FollowPodLogsResult>((resolve) => {
      h.pods.push({ exit: resolve });
    });
  a.endSession = () => {
    h.pods[h.pods.length - 1]?.exit({ exitCode: 0, agentStarted: true });
    return Promise.resolve();
  };
  for (const name of ['deleteJob', 'ensureJobGone', 'deleteRunVolume', 'refreshWorkspaceToken']) {
    a[name] = () => Promise.resolve(undefined);
  }
  a.parkRun = () =>
    Promise.resolve({ status: 'paused', sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString() });
  a.recordAutoResume = () => Promise.resolve();
  a.restoreParked = () => Promise.resolve();
  RunWorkflow({ orgId: ORG, runId: RUN }).then(
    (o) => (h.outcome = o),
    (e: unknown) => (h.failure = e),
  );
  return h;
}

const phase = (): string => runQuery<RunState>(runState).phase;
const reasons = (h: Harness): [string, string | null | undefined][] => h.statuses.map((s) => [s.status, s.waitReason]);

async function toRunning(h: Harness): Promise<void> {
  await waitFor('first pod', () => h.pods.length === 1);
  await waitFor('phase running', () => phase() === 'running');
}

beforeEach(() => {
  resetRuntime();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a run waits for the credential broker', () => {
  it('starts at once, with no status written for the wait, when the broker is healthy', async () => {
    const h = start();
    await toRunning(h);
    expect(h.healthChecks).toBe(1);
    expect(h.statuses.map((s) => s.status)).toEqual(['starting']);
  });

  it('waits queued with the broker_unavailable reason, asks no slot, then starts by itself and clears the reason (BR-8)', async () => {
    const h = start();
    h.healthy = false;
    await waitFor('reason written', () => h.statuses.length === 1);
    expect(reasons(h)).toEqual([['queued', 'broker_unavailable']]);
    await waitFor('re-check timer', () => pendingTimers().includes(RECHECK_MS));
    expect(h.requests).toEqual([]);
    expect(phase()).toBe('waiting_slot');

    // Still unhealthy: another re-check, no second write.
    fireTimer(RECHECK_MS);
    await waitFor('second check', () => h.healthChecks === 2);
    await waitFor('re-check timer again', () => pendingTimers().includes(RECHECK_MS));
    expect(h.statuses).toHaveLength(1);
    expect(h.requests).toEqual([]);

    h.healthy = true;
    fireTimer(RECHECK_MS);
    await toRunning(h);
    expect(reasons(h)).toEqual([
      ['queued', 'broker_unavailable'],
      ['queued', null],
      ['starting', undefined],
    ]);
    expect(h.requests).toHaveLength(1);
    expect(runtime.externalSignals.filter((s) => s.includes('releaseSlot'))).toEqual([]);
  });

  it('a resume waits the same way before it asks for a slot', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
    expect(h.requests).toHaveLength(1);

    h.healthy = false;
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    await waitFor('resume waits', () => h.statuses.some((s) => s.waitReason === 'broker_unavailable'));
    expect(h.statuses.find((s) => s.waitReason === 'broker_unavailable')?.keepAgentNote).toBe(true);
    await settle();
    expect(h.requests).toHaveLength(1);

    h.healthy = true;
    await waitFor('re-check timer', () => pendingTimers().includes(RECHECK_MS));
    fireTimer(RECHECK_MS);
    await waitFor('resume asks a slot', () => h.requests.length === 2);
    expect(h.requests[1]?.kind).toBe('resume');
  });

  it('a cancel while it waits ends the run without asking a slot', async () => {
    const h = start();
    h.healthy = false;
    await waitFor('re-check timer', () => pendingTimers().includes(RECHECK_MS));
    sendSignal(cancel);
    await waitFor('outcome', () => h.outcome !== undefined);
    expect(h.outcome).toMatchObject({ status: 'cancelled' });
    expect(h.requests).toEqual([]);
    expect(h.calls).not.toContain('createRunSecretAndJob');
  });

  it('a broker outage after the pod started changes no status and asks nothing more (BR-9)', async () => {
    const h = start();
    await toRunning(h);
    const before = h.statuses.length;
    h.healthy = false;
    await settle();
    sendSignal(agentState, 'working');
    await settle();
    expect(h.statuses).toHaveLength(before);
    expect(h.healthChecks).toBe(1);
    expect(phase()).toBe('running');
  });

  it('a history recorded before the patch takes the old path: no check, a slot at once', async () => {
    runtime.unpatched.add('broker-health-wait');
    const h = start();
    h.healthy = false;
    await toRunning(h);
    expect(h.healthChecks).toBe(0);
    expect(h.requests).toHaveLength(1);
  });

  it('a health check that throws counts as unhealthy: the run waits, asks no slot, and starts once the answer is healthy', async () => {
    const h = start();
    let throws = true;
    runtime.activities.checkBrokerHealth = () => {
      h.healthChecks += 1;
      return throws ? Promise.reject(new Error('check failed')) : Promise.resolve({ healthy: true });
    };
    await waitFor('reason written', () => h.statuses.length === 1);
    expect(reasons(h)).toEqual([['queued', 'broker_unavailable']]);
    await waitFor('re-check timer', () => pendingTimers().includes(RECHECK_MS));
    expect(h.requests).toEqual([]);

    throws = false;
    fireTimer(RECHECK_MS);
    await toRunning(h);
    expect(h.requests).toHaveLength(1);
    expect(reasons(h).slice(0, 2)).toEqual([
      ['queued', 'broker_unavailable'],
      ['queued', null],
    ]);
  });
});
