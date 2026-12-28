// RunWorkflow run in-process against the fake `@temporalio/workflow` (see test/helpers/fake-workflow-runtime.ts): the
// run's side of the platform resource gate (what it asks for, which kinds queue, when it lets go). The gate itself is
// tested in resource-gate.workflow.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calledWith,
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
import {
  agentState,
  cancel,
  granted,
  resumeRun,
  runState,
  sessionStarted,
  waitReasonChanged,
  type RunState,
} from '../src/workflows/signals';
import type {
  ProjectSlotInput,
  RequestSlotInput,
  RequestSlotResult,
  RunContext,
} from '../src/activities/run.activities';
import type { SetRunStatusInput } from '../src/activities/run-status.activity';
import type { FollowPodLogsResult } from '../src/activities/run.activities';

const ORG = 'org1';
const RUN = 'run1';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const LIMITS = { cpu: { guaranteed: 1000, maximum: 4000 }, memory: { guaranteed: 2048, maximum: 8192 } };
const POOL = { cpuMillicores: 8000, memoryMiB: 16384 };

interface Harness {
  requests: RequestSlotInput[];
  /** What a run from before the resource gate sends: its own project gate's request (no vector). */
  projectRequests: ProjectSlotInput[];
  statuses: SetRunStatusInput[];
  calls: string[];
  pods: { exit: (r: FollowPodLogsResult) => void }[];
  /** What the next requestSlot answers; the run is granted at once unless it is queued or failed. */
  answer: RequestSlotResult;
  outcome: RunOutcome | undefined;
  failure: unknown;
}

function start(over: Partial<RunContext> = {}, legacy = false): Harness {
  const h: Harness = {
    requests: [],
    projectRequests: [],
    statuses: [],
    calls: [],
    pods: [],
    answer: { queued: false, reason: null, failCode: null },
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
    ...over,
  };
  // The history of a run that started before the gate holds a load result without an allocation.
  if (legacy) {
    const loose: Partial<RunContext> = ctx;
    delete loose.allocation;
  }
  runtime.manualTime = true;
  const a = runtime.activities;
  a.loadRun = () => Promise.resolve(ctx);
  a.requestSlot = (input: RequestSlotInput | ProjectSlotInput) => {
    if ('vector' in input) h.requests.push(input);
    else h.projectRequests.push(input);
    if (!h.answer.queued && h.answer.failCode === null) queueMicrotask(() => sendSignal(granted));
    return Promise.resolve(h.answer);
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
  a.parkRun = (_c: RunContext, input: { kind: string }) =>
    Promise.resolve({
      status: input.kind === 'done' ? 'succeeded' : 'paused',
      sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
  a.recordAutoResume = () => Promise.resolve();
  a.restoreParked = () => Promise.resolve();
  RunWorkflow({ orgId: ORG, runId: RUN }).then(
    (o) => (h.outcome = o),
    (e: unknown) => (h.failure = e),
  );
  return h;
}

const phase = (): string => runQuery<RunState>(runState).phase;
const statusNames = (h: Harness): string[] => h.statuses.map((s) => s.status);
const released = (id: string): string[] => runtime.externalSignals.filter((s) => s === `${id}:releaseSlot:${RUN}`);

async function toRunning(h: Harness): Promise<void> {
  await waitFor('first pod', () => h.pods.length === 1);
  await waitFor('phase running', () => phase() === 'running');
}

async function toParked(h: Harness): Promise<void> {
  await toRunning(h);
  sendSignal(agentState, 'needs_input');
  await waitFor('idle timer', () => pendingTimers().includes(600_000));
  fireTimer(600_000);
  await waitFor('parked', () => phase() === 'parked');
}

beforeEach(() => {
  resetRuntime();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the run asks the resource gate for its runner size', () => {
  it('requests a new run with the runner size, its org and the limits to start the gate from', async () => {
    const h = start();
    await toRunning(h);

    expect(h.requests).toEqual([
      {
        orgId: ORG,
        projectId: 'p1',
        runId: RUN,
        vector: RUNNER,
        kind: 'new',
        seed: { project: LIMITS, org: LIMITS, pool: POOL },
      },
    ]);
    expect(h.statuses.find((s) => s.status === 'starting')?.reserved).toEqual(RUNNER);
  });

  it('a queued run with a reason shows it, stays queued, then starts after a release', async () => {
    const h = start();
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('queued reason written', () => h.statuses.some((s) => s.waitReason === 'project_full'));
    expect(h.statuses.find((s) => s.waitReason === 'project_full')?.status).toBe('queued');
    expect(phase()).toBe('waiting_slot');
    expect(h.calls).not.toContain('createRunSecretAndJob');

    sendSignal(granted);
    await toRunning(h);
    expect(statusNames(h)).toEqual(['queued', 'starting']);
  });

  it('rewrites the queued reason when the gate says it changed, and starts after the grant (BR-10)', async () => {
    const h = start();
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('queued reason written', () => h.statuses.some((s) => s.waitReason === 'project_full'));

    sendSignal(waitReasonChanged, 'org_full');
    await waitFor('new reason written', () => h.statuses.some((s) => s.waitReason === 'org_full'));
    expect(h.statuses.map((s) => [s.status, s.waitReason])).toEqual([
      ['queued', 'project_full'],
      ['queued', 'org_full'],
    ]);

    sendSignal(granted);
    await toRunning(h);
    expect(statusNames(h)).toEqual(['queued', 'queued', 'starting']);
  });

  it('applies a reason that arrives while the first one is still being written', async () => {
    const h = start();
    const a = runtime.activities;
    let finishFirst: () => void = () => undefined;
    let first = true;
    a.setRunStatus = (input: SetRunStatusInput) => {
      h.statuses.push(input);
      if (!first) return Promise.resolve({});
      first = false;
      return new Promise((resolve) => {
        finishFirst = () => resolve({});
      });
    };
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('first write started', () => h.statuses.length === 1);

    sendSignal(waitReasonChanged, 'org_full');
    finishFirst();
    await waitFor('new reason written', () => h.statuses.some((s) => s.waitReason === 'org_full'));
    expect(h.statuses.map((s) => s.waitReason)).toEqual(['project_full', 'org_full']);
  });

  it('writes nothing for a reason the run already shows', async () => {
    const h = start();
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('queued reason written', () => h.statuses.length === 1);

    sendSignal(waitReasonChanged, 'project_full');
    await settle();
    expect(h.statuses).toHaveLength(1);
    sendSignal(waitReasonChanged, 'org_full');
    sendSignal(waitReasonChanged, 'org_full');
    await waitFor('new reason written', () => h.statuses.length === 2);
    await settle();
    expect(h.statuses).toHaveLength(2);
  });

  it('ignores a reason that arrives after the run was granted', async () => {
    const h = start();
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('queued reason written', () => h.statuses.length === 1);
    sendSignal(granted);
    sendSignal(waitReasonChanged, 'org_full');
    await toRunning(h);
    expect(h.statuses.map((s) => s.waitReason ?? null)).toEqual(['project_full', null]);
  });

  it('rewrites the queued reason of a resume too', async () => {
    const h = start();
    await toParked(h);
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await sendUpdate(resumeRun);
    await waitFor('resume queued', () => h.statuses.some((s) => s.waitReason === 'project_full'));
    sendSignal(waitReasonChanged, 'org_full');
    await waitFor('new reason written', () => h.statuses.some((s) => s.waitReason === 'org_full'));
    expect(h.statuses.find((s) => s.waitReason === 'org_full')?.keepAgentNote).toBe(true);
  });

  it('keeps the write-once reason for a run recorded before the signal existed', async () => {
    runtime.unpatched.add('wait-reason-follows-gate');
    const h = start();
    h.answer = { queued: true, reason: 'project_full', failCode: null };
    await waitFor('queued reason written', () => h.statuses.length === 1);
    sendSignal(waitReasonChanged, 'org_full');
    await settle();
    expect(h.statuses).toHaveLength(1);
  });

  it('a run bigger than a maximum fails at once with the code and starts nothing', async () => {
    const h = start();
    h.answer = { queued: false, reason: null, failCode: 'run_exceeds_allocation' };
    await waitFor('outcome', () => h.outcome !== undefined || h.failure !== undefined);

    expect(h.outcome).toMatchObject({ status: 'failed' });
    expect(h.calls).not.toContain('createRunSecretAndJob');
    const failed = h.statuses.find((s) => s.status === 'failed');
    expect(failed?.failureCode).toBe('run_exceeds_allocation');
    expect(failed?.failureReason).toMatch(/allocation/);
    expect(released('resource-gate')).toHaveLength(1);
  });
});

describe('a slot request against a slow gate', () => {
  it('keeps retrying for 15 minutes in total, with no attempt cap', async () => {
    const h = start();
    await waitFor('the slot request', () => h.requests.length === 1);

    expect(calledWith.requestSlot).toMatchObject({
      scheduleToCloseTimeout: '15 minutes',
      retry: { initialInterval: '1s', maximumInterval: '1m', maximumAttempts: 0 },
    });
  });
});

describe('which runs wait for capacity', () => {
  it('a restart after a pod crash is requested as restart, which never waits (BR-18)', async () => {
    const h = start({ autoResumeMax: 5 });
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: 137, agentStarted: true, podReason: 'OOMKilled' });
    await waitFor('resumed pod', () => h.pods.length === 2);

    expect(h.requests.map((r) => r.kind)).toEqual(['new', 'restart']);
  });

  it('a resume of a paused run is requested as resume and waits when the gate is full', async () => {
    const h = start();
    await toParked(h);
    h.answer = { queued: true, reason: 'org_full', failCode: null };
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    await waitFor('resume queued', () => h.statuses.some((s) => s.waitReason === 'org_full'));

    expect(h.requests.map((r) => r.kind)).toEqual(['new', 'resume']);
    expect(phase()).toBe('resuming');
    sendSignal(granted);
    await waitFor('resumed pod', () => h.pods.length === 2);
    sendSignal(sessionStarted);
    await waitFor('resume finished', () => phase() !== 'resuming');
    const starting = h.statuses.filter((s) => s.status === 'starting');
    expect(starting.at(-1)?.reserved).toEqual(RUNNER);
  });
});

describe('the run lets go of its slot on the resource gate', () => {
  it.each([
    // Exit 0 parks the run as done (its files are kept): it has no outcome yet, but the slot is already free.
    ['done', (h: Harness) => h.pods[0]?.exit({ exitCode: 0, agentStarted: true })],
    ['failed', (h: Harness) => h.pods[0]?.exit({ exitCode: 78, failureStage: 'setup', setupExitCode: 3 })],
    ['cancelled', () => sendSignal(cancel)],
  ])('once when the run ends %s', async (_name, end) => {
    const h = start();
    await toRunning(h);
    end(h);
    await waitFor('run ended or parked', () => h.outcome !== undefined || phase() === 'parked');
    await settle();

    expect(released('resource-gate')).toHaveLength(1);
    expect(released('gate-p1')).toHaveLength(0);
  });

  it('when the run parks', async () => {
    const h = start();
    await toParked(h);

    expect(released('resource-gate')).toHaveLength(1);
    expect(released('gate-p1')).toHaveLength(0);
  });
});

describe('a run that started before the resource gate', () => {
  it('still releases to gate-{projectId}', async () => {
    runtime.unpatched.add('resource-gate');
    const h = start({}, true);
    await toParked(h);

    expect(released('gate-p1')).toHaveLength(1);
    expect(released('resource-gate')).toHaveLength(0);
  });

  it('asks its own project gate for a slot on start and on resume, never the platform gate (R1-3)', async () => {
    runtime.unpatched.add('resource-gate');
    const h = start({}, true);
    await toParked(h);
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);

    expect(h.requests).toEqual([]);
    expect(h.projectRequests).toEqual([
      { projectId: 'p1', runId: RUN, limit: 2 },
      { projectId: 'p1', runId: RUN, limit: 2 },
    ]);
  });
});
