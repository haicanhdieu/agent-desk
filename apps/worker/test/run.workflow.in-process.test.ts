// RunWorkflow run in-process against the fake `@temporalio/workflow` (see test/helpers/fake-workflow-runtime.ts), so its
// pause/resume code is measured by v8 coverage. The real-runtime checks (ordering, retries, cancellation, replay) are
// in run.workflow.test.ts; this file asserts the workflow's own decisions: which activities run, with what, in what order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  failedActivity,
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

import { ActivityFailure, ApplicationFailure } from '@temporalio/workflow';
import { HISTORY_TOO_LONG_REASON, RunWorkflow, type RunOutcome } from '../src/workflows/run.workflow';
import {
  agentState,
  personInput,
  cancel,
  dropSession,
  finishRun,
  granted,
  replyRun,
  resumeRun,
  runState,
  sessionStarted,
  stopSession,
  yieldSlot,
  terminalAttached,
  terminalDetached,
  terminalLease,
  type RunState,
} from '../src/workflows/signals';
import type {
  CommentKind,
  RecordAutoResumeInput,
  FinishDetails,
  FollowPodLogsResult,
  ParkResult,
  RunContext,
  RunActivities,
} from '../src/activities/run.activities';
import type { SetRunStatusInput } from '../src/activities/run-status.activity';
import type { ResumeNoteInput } from '@agentdesk/core';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const KEEP = 3600;

interface Pod {
  opts: { resume?: boolean } | undefined;
  exit: (result: FollowPodLogsResult) => void;
}

interface Harness {
  ctx: RunContext;
  /** Every activity call, as `name` or `name:detail`, in order. */
  calls: string[];
  statuses: SetRunStatusInput[];
  comments: { kind: CommentKind; details?: FinishDetails }[];
  pods: Pod[];
  createOpts: ({ resume?: boolean; deadlineSeconds?: number; note?: ResumeNoteInput } | undefined)[];
  /** The input of every recordAutoResume call, in order. */
  autoResumes: RecordAutoResumeInput[];
  /** The login of every recordTicketReply call, in order. */
  ticketReplies: string[];
  parks: { kind: string; reason?: string; resumeQueued?: boolean; keepUntil?: string; closed?: string }[];
  restores: { kind: string; sessionExpiresAt: string; reason: string }[];
  kept: string[];
  /** The input of every setIdleDeadline call, in order. */
  deadlines: Parameters<RunActivities['setIdleDeadline']>[1][];
  /** `parkRun` keeps the session this many seconds; undefined keeps nothing. */
  keepSeconds: number | undefined;
  /** What `extendTimeLimit` answers (the project's Auto requeue), or the failure it throws. */
  autoRequeue: boolean | Error;
  /** The `limits` of every extendTimeLimit call, in order. */
  extensions: number[];
  /** The kind of every slot request, in order. */
  slotKinds: string[];
  /** endSession leaves the pod running. */
  endSessionHangs: boolean;
  /** A resume's createRunSecretAndJob throws this. */
  resumeCreateError: Error | undefined;
  /** The first start's createRunSecretAndJob throws this. */
  startCreateError: Error | undefined;
  /** A resume's requestSlot is not granted until `grant` is called. */
  holdResumeSlot: boolean;
  /** The first requestSlot reports the run as queued behind a full gate, and is not granted until `grant` is called. */
  firstSlotQueued: boolean;
  /** postComment('queued') throws a non-retryable failure. */
  queuedCommentFails: boolean;
  slotRequests: number;
  grant: () => void;
  outcome: RunOutcome | undefined;
  failure: unknown;
  done: Promise<RunOutcome>;
}

const ORG = 'org1';
const RUN = 'run1';

function start(
  overrides: Partial<RunContext> = {},
  config: { keepSeconds?: number | null; loadRun?: () => Promise<RunContext> } = {},
): Harness {
  const h: Harness = {
    ctx: {
      orgId: ORG,
      runId: RUN,
      projectId: 'p1',
      agentId: 'a1',
      status: 'queued',
      timeoutSeconds: 7200,
      maxConcurrentRuns: 2,
      allocation: {
        project: null,
        org: { cpu: { guaranteed: 0, maximum: 8000 }, memory: { guaranteed: 0, maximum: 16384 } },
        pool: { cpuMillicores: 8000, memoryMiB: 16384 },
        runner: { cpuMillicores: 500, memoryMiB: 1024 },
      },
      idleEndSeconds: 600,
      ...overrides,
    },
    calls: [],
    statuses: [],
    comments: [],
    pods: [],
    createOpts: [],
    autoResumes: [],
    ticketReplies: [],
    parks: [],
    restores: [],
    kept: [],
    deadlines: [],
    autoRequeue: false,
    extensions: [],
    slotKinds: [],
    endSessionHangs: false,
    keepSeconds: config.keepSeconds === null ? undefined : (config.keepSeconds ?? KEEP),
    resumeCreateError: undefined,
    startCreateError: undefined,
    holdResumeSlot: false,
    firstSlotQueued: false,
    queuedCommentFails: false,
    slotRequests: 0,
    grant: () => sendSignal(granted),
    outcome: undefined,
    failure: undefined,
    done: Promise.resolve({ status: 'failed' }),
  };
  runtime.manualTime = true;
  const a = runtime.activities;
  a.loadRun = () => {
    h.calls.push('loadRun');
    return config.loadRun ? config.loadRun() : Promise.resolve(h.ctx);
  };
  a.setIdleDeadline = (_c: RunContext, input: Harness['deadlines'][number]) => {
    h.deadlines.push(input);
    return Promise.resolve();
  };
  a.extendTimeLimit = (_c: RunContext, input: { limits: number }) => {
    h.extensions.push(input.limits);
    h.calls.push('extendTimeLimit');
    if (h.autoRequeue instanceof Error) return Promise.reject(h.autoRequeue);
    return Promise.resolve({ extended: h.autoRequeue });
  };
  a.recordAutoRequeue = () => {
    h.calls.push('recordAutoRequeue');
    return Promise.resolve();
  };
  a.requestSlot = (input: { kind?: string }) => {
    h.slotKinds.push(input.kind ?? '');
    h.slotRequests += 1;
    h.calls.push('requestSlot');
    const queued = h.firstSlotQueued && h.slotRequests === 1;
    if (!queued && !(h.holdResumeSlot && h.slotRequests > 1)) queueMicrotask(h.grant);
    return Promise.resolve({ queued, reason: null, failCode: null });
  };
  a.setRunStatus = (input: SetRunStatusInput) => {
    h.statuses.push(input);
    h.calls.push(`setRunStatus:${input.status}`);
    return Promise.resolve({});
  };
  a.createRunSecretAndJob = (
    _c: RunContext,
    opts?: { resume?: boolean; deadlineSeconds?: number; note?: ResumeNoteInput },
  ) => {
    h.createOpts.push(opts);
    h.calls.push(opts?.resume ? 'createRunSecretAndJob:resume' : 'createRunSecretAndJob');
    if (opts?.resume && h.resumeCreateError) return Promise.reject(h.resumeCreateError);
    if (!opts?.resume && h.startCreateError) return Promise.reject(h.startCreateError);
    return Promise.resolve(undefined);
  };
  a.postComment = (_c: RunContext, kind: CommentKind, details?: FinishDetails) => {
    if (kind === 'queued' && h.queuedCommentFails) {
      h.calls.push('postComment:queued:failed');
      return Promise.reject(ApplicationFailure.nonRetryable('provider is down', 'ProviderError'));
    }
    h.comments.push({ kind, ...(details ? { details } : {}) });
    h.calls.push(`postComment:${kind}${details ? `:${details.status}` : ''}`);
    return Promise.resolve();
  };
  a.followPodLogs = (_c: RunContext, opts?: { resume?: boolean }) =>
    new Promise<FollowPodLogsResult>((resolve) => {
      h.calls.push(opts?.resume ? 'followPodLogs:resume' : 'followPodLogs');
      h.pods.push({ opts, exit: resolve });
    });
  a.endSession = () => {
    h.calls.push('endSession');
    // As the runner does: ending the session makes the pod exit cleanly.
    if (!h.endSessionHangs) h.pods[h.pods.length - 1]?.exit({ exitCode: 0, agentStarted: true });
    return Promise.resolve();
  };
  for (const name of ['deleteJob', 'ensureJobGone', 'deleteRunVolume', 'refreshWorkspaceToken']) {
    a[name] = () => {
      h.calls.push(name);
      return Promise.resolve(undefined);
    };
  }
  a.parkRun = (
    _c: RunContext,
    input: { kind: string; reason?: string; resumeQueued?: boolean; podExitCode?: number; keepUntil?: string },
  ): Promise<ParkResult> => {
    h.parks.push(input);
    h.calls.push(`parkRun:${input.kind}`);
    const expiry = h.keepSeconds === undefined ? null : new Date(Date.now() + h.keepSeconds * 1000).toISOString();
    return Promise.resolve({ status: input.kind === 'done' ? 'succeeded' : 'paused', sessionExpiresAt: expiry });
  };
  a.recordAutoResume = (_c: RunContext, input: RecordAutoResumeInput) => {
    h.autoResumes.push(input);
    h.calls.push(`recordAutoResume:${input.event}`);
    return Promise.resolve();
  };
  a.recordTicketReply = (_c: RunContext, input: { login: string }) => {
    h.ticketReplies.push(input.login);
    h.calls.push('recordTicketReply');
    return Promise.resolve();
  };
  a.endKeptSession = (_c: RunContext, reason: string) => {
    h.kept.push(reason);
    h.calls.push(`endKeptSession:${reason}`);
    return Promise.resolve();
  };
  a.restoreParked = (_c: RunContext, input: { kind: string; sessionExpiresAt: string; reason: string }) => {
    h.restores.push(input);
    h.calls.push('restoreParked');
    return Promise.resolve();
  };
  h.done = RunWorkflow({ orgId: ORG, runId: RUN });
  h.done.then(
    (o) => (h.outcome = o),
    (e: unknown) => (h.failure = e),
  );
  return h;
}

const phase = (): string => runQuery<RunState>(runState).phase;
const afterCalls = (h: Harness, name: string): string[] => h.calls.slice(h.calls.lastIndexOf(name) + 1);

/** Runs to the first pod's first line: the run is `running`. */
async function toRunning(h: Harness): Promise<void> {
  await waitFor('first pod', () => h.pods.length === 1);
  await waitFor('phase running', () => phase() === 'running');
}

/** The first pod reaches a turn boundary and the idle timer fires: the run parks. `usedSeconds` pass first. */
async function toParked(h: Harness, boundary: 'needs_input' | 'done', usedSeconds = 900): Promise<void> {
  await toRunning(h);
  sendSignal(agentState, boundary);
  await waitFor('idle timer', () => pendingTimers().includes(600_000));
  vi.setSystemTime(new Date(T0.getTime() + usedSeconds * 1000));
  fireTimer(600_000);
  await waitFor('parked', () => phase() === 'parked');
}

/** Accepts a resume and brings the resumed session up. */
async function resumeToSessionUp(h: Harness): Promise<void> {
  await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
  await waitFor('resumed pod', () => h.pods.length === 2);
  sendSignal(sessionStarted);
  await waitFor('resume finished', () => phase() !== 'resuming');
}

beforeEach(() => {
  resetRuntime();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('an answer from the ticket (replyRun)', () => {
  const answer = { text: 'Use Postgres', commentId: 'c1', login: 'octo' };
  const note = { kind: 'reply', login: 'octo', text: 'Use Postgres' };

  it('a parked run resumes with the answer as the note, records the event, and posts no second paused comment', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    await expect(sendUpdate(replyRun, answer)).resolves.toEqual({ accepted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);
    expect(h.createOpts[1]).toMatchObject({ resume: true, note });
    sendSignal(sessionStarted);
    await waitFor('event recorded', () => h.ticketReplies.length === 1);
    expect(h.ticketReplies).toEqual(['octo']);
    expect(h.comments.filter((c) => c.kind === 'paused')).toHaveLength(1);
  });

  it('an idle run with its pod up parks now and the queued resume carries the answer', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    await expect(sendUpdate(replyRun, answer)).resolves.toEqual({ accepted: true });
    await waitFor('session ended', () => h.calls.includes('endSession'));
    h.pods[0]?.exit({ exitCode: 0 });
    await waitFor('resumed pod', () => h.pods.length === 2);
    expect(h.createOpts[1]).toMatchObject({ resume: true, note });
    // The pause the answer resumes at once is not announced a second time.
    expect(h.comments.filter((c) => c.kind === 'paused')).toHaveLength(0);
    expect(h.parks[0]).toMatchObject({ kind: 'needs_input', resumeQueued: true });
  });

  it('a resumed agent that starts working before the resume is done stays running with no deadline', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    const sessionEnds = h.calls.filter((c) => c === 'endSession').length;
    await sendUpdate(replyRun, answer);
    await waitFor('resumed pod', () => h.pods.length === 2);
    // The follower reports both at once: the reply starts a turn as soon as the session is up.
    sendSignal(sessionStarted);
    sendSignal(agentState, 'working');
    await waitFor('event recorded', () => h.ticketReplies.length === 1);
    await settle();
    expect(phase()).toBe('running');
    expect(h.statuses.at(-1)?.status).toBe('running');
    expect(h.deadlines.at(-1)?.idleEndsAt ?? null).toBeNull();
    expect(h.calls.filter((c) => c === 'endSession')).toHaveLength(sessionEnds);
  });

  it('a turn that already ended when the resume is done is written as it ended', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    const sessionEnds = h.calls.filter((c) => c === 'endSession').length;
    await sendUpdate(replyRun, answer);
    await waitFor('resumed pod', () => h.pods.length === 2);
    sendSignal(sessionStarted);
    sendSignal(agentState, 'working');
    sendSignal(agentState, 'done');
    await waitFor('event recorded', () => h.ticketReplies.length === 1);
    await settle();
    expect(phase()).toBe('agent_done');
    expect(h.statuses.at(-1)?.status).toBe('done');
    expect(h.deadlines.at(-1)?.idleEndsAt).toEqual(expect.any(String));
    expect(h.calls.filter((c) => c === 'endSession')).toHaveLength(sessionEnds);
  });

  it('a reply is refused while running, after a person typed, and when sent twice; an open terminal is no block', async () => {
    const h = start();
    await toRunning(h);
    await expect(sendUpdate(replyRun, answer)).rejects.toThrow('not waiting for an answer');
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    sendSignal(terminalAttached);
    sendSignal(personInput, Date.now());
    await expect(sendUpdate(replyRun, answer)).rejects.toThrow('typed');
    // The agent worked again and waits again: nothing typed since, and the terminal is still open.
    sendSignal(agentState, 'working');
    vi.setSystemTime(new Date(T0.getTime() + 1000));
    sendSignal(agentState, 'needs_input');
    await waitFor('idle again', () => phase() === 'idle');
    await expect(sendUpdate(replyRun, answer)).resolves.toEqual({ accepted: true });
    await expect(sendUpdate(replyRun, { ...answer, commentId: 'c2' })).rejects.toThrow('already being resumed');
  });

  it('a pre-patch run refuses a reply while a person is attached to an idle run', async () => {
    runtime.unpatched.add('idle-release');
    const h = start();
    await toRunning(h);
    await expect(sendUpdate(replyRun, answer)).rejects.toThrow('not waiting for an answer');
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    sendSignal(terminalAttached);
    await expect(sendUpdate(replyRun, answer)).rejects.toThrow('attached');
    sendSignal(terminalDetached);
    await expect(sendUpdate(replyRun, answer)).resolves.toEqual({ accepted: true });
    await expect(sendUpdate(replyRun, { ...answer, commentId: 'c2' })).rejects.toThrow('already being resumed');
  });

  it('a reply with no text is refused', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    await expect(sendUpdate(replyRun, { ...answer, text: '  ' })).rejects.toThrow('no text');
    expect(h.pods).toHaveLength(1);
  });

  it('an answer given in the terminal first drops the reply: the agent is working again', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    const accepted = sendUpdate(replyRun, answer);
    sendSignal(agentState, 'working');
    await expect(accepted).resolves.toEqual({ accepted: true });
    await settle();
    expect(h.calls).not.toContain('endSession');
    expect(h.pods).toHaveLength(1);
  });

  it('a pod that cannot start puts the run back to its kept state and the answer is not kept for a later resume', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    h.resumeCreateError = ApplicationFailure.nonRetryable('quota exceeded', 'StartFailed');
    await sendUpdate(replyRun, answer);
    await waitFor('restored', () => h.restores.length === 1);
    expect(h.ticketReplies).toEqual([]);
    h.resumeCreateError = undefined;
    await waitFor('parked again', () => phase() === 'parked');
    await sendUpdate(resumeRun);
    await waitFor('second resumed pod', () => h.createOpts.length === 3);
    expect(h.createOpts[2]?.note).toBeUndefined();
  });

  it('a Stop accepted in the same window as the answer wins: the run parks as stopped and the answer is not resumed', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(sessionStarted);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    const reply = sendUpdate(replyRun, answer);
    const stop = sendUpdate(stopSession);
    await expect(reply).resolves.toEqual({ accepted: true });
    await expect(stop).resolves.toEqual({ accepted: true });
    h.pods[0]?.exit({ exitCode: 0 });
    await waitFor('parked', () => phase() === 'parked');
    await settle();
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'stopped' })]);
    expect(h.parks[0]).not.toHaveProperty('resumeQueued');
    expect(h.pods).toHaveLength(1);
    expect(h.ticketReplies).toEqual([]);
  });

  it('a Finish accepted in the same window as the answer wins: the run ends and the answer is not resumed', async () => {
    runtime.unpatched.add('idle-release');
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    const reply = sendUpdate(replyRun, answer);
    const finished = sendUpdate(finishRun);
    await expect(reply).resolves.toEqual({ accepted: true });
    await expect(finished).resolves.toEqual({ accepted: true });
    h.pods[0]?.exit({ exitCode: 0 });
    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(h.pods).toHaveLength(1);
    expect(h.ticketReplies).toEqual([]);
    expect(h.comments.map((c) => c.kind)).toContain('finish');
  });

  it('an answer accepted at idle in the same pass as a pod loss resumes once and the new pod is not ended', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    const reply = sendUpdate(replyRun, answer);
    h.pods[0]?.exit({ exitCode: -1, agentStarted: true, podLost: true });
    await expect(reply).resolves.toEqual({ accepted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);
    expect(h.createOpts[1]).toMatchObject({ resume: true, note });
    sendSignal(sessionStarted);
    await waitFor('event recorded', () => h.ticketReplies.length === 1);
    await settle();
    // The stale answer flag must not end the resumed session at once.
    expect(h.calls).not.toContain('endSession');
    expect(h.pods).toHaveLength(2);
    expect(phase()).toBe('idle');
  });

  it('a cancel after the answer was accepted ends the run cancelled and resumes nothing', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    await sendUpdate(replyRun, answer);
    sendSignal(cancel);
    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.pods).toHaveLength(1);
    expect(h.ticketReplies).toEqual([]);
  });

  it('a failed resume with an answer posts a reply_failed comment so the ticket shows the run still waits', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    expect(h.comments.filter((c) => c.kind === 'paused')).toHaveLength(1);
    h.resumeCreateError = ApplicationFailure.nonRetryable('quota exceeded', 'StartFailed');
    await sendUpdate(replyRun, answer);
    await waitFor('restored', () => h.restores.length === 1);
    await waitFor('reply_failed comment', () => h.comments.filter((c) => c.kind === 'reply_failed').length === 1);
    expect(h.comments.filter((c) => c.kind === 'paused')).toHaveLength(1);
    expect(h.ticketReplies).toEqual([]);
  });
});

describe('a run queued behind a full project gate', () => {
  it('posts the queued comment while it waits for a slot, then starts and posts the start comment', async () => {
    const h = start();
    h.firstSlotQueued = true;
    await waitFor('queued comment', () => h.comments.some((c) => c.kind === 'queued'));
    expect(phase()).toBe('waiting_slot');
    expect(h.calls).toEqual(['loadRun', 'requestSlot', 'postComment:queued']);

    h.grant();
    await toRunning(h);
    expect(h.calls).toEqual([
      'loadRun',
      'requestSlot',
      'postComment:queued',
      'setRunStatus:starting',
      'createRunSecretAndJob',
      'postComment:start',
      'followPodLogs',
    ]);
  });

  it('posts no queued comment when the slot is granted at once', async () => {
    const h = start();
    await toRunning(h);
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
  });

  it('keeps waiting and starts when the queued comment cannot be posted', async () => {
    const h = start();
    h.firstSlotQueued = true;
    h.queuedCommentFails = true;
    await waitFor('queued comment attempt', () => h.calls.includes('postComment:queued:failed'));
    expect(phase()).toBe('waiting_slot');

    h.grant();
    await toRunning(h);
    expect(h.failure).toBeUndefined();
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
  });

  it('posts no queued comment for a run that started before the queued comment existed', async () => {
    runtime.unpatched.add('queued-comment');
    const h = start();
    h.firstSlotQueued = true;
    await waitFor('slot request', () => h.slotRequests === 1);
    await settle();
    expect(h.comments).toEqual([]);

    h.grant();
    await toRunning(h);
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
  });
});

describe('parking on idle', () => {
  it('a run waiting for a person stops its pod, frees the slot, keeps the volume and waits paused', async () => {
    const h = start();
    await toParked(h, 'needs_input');

    // Entering Needs you told the ticket the agent is waiting (one question comment) before the idle end began.
    expect(afterCalls(h, 'followPodLogs')).toEqual([
      'postComment:question',
      'endSession',
      'deleteJob',
      'parkRun:needs_input',
      'postComment:paused',
    ]);
    expect(runtime.externalSignals).toContain('resource-gate:releaseSlot:run1');
    // The volume is kept and nothing is finalized: the workflow is still open.
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.calls).not.toContain('ensureJobGone');
    expect(h.outcome).toBeUndefined();
    // The hard timer of the first pod is off.
    expect(pendingTimers()).not.toContain(7200 * 1000);
  });

  it('a run that declared done parks as succeeded with the finish comment', async () => {
    const h = start();
    await toParked(h, 'done');

    expect(h.parks).toEqual([expect.objectContaining({ kind: 'done' })]);
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'succeeded' } });
    expect(h.comments.map((c) => c.kind)).not.toContain('paused');
  });

  it('keeps nothing when the agent keeps no session: the volume goes and the run ends succeeded', async () => {
    const h = start({}, { keepSeconds: null });
    await toRunning(h);
    sendSignal(agentState, 'done');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(afterCalls(h, 'parkRun:done')).toEqual(['postComment:finish:succeeded', 'deleteRunVolume']);
    // The status and comment were written by parking: finalize is skipped.
    expect(h.calls).not.toContain('ensureJobGone');
    expect(h.statuses.map((s) => s.status)).toEqual(['starting']);
  });

  it('an attached terminal does not hold the idle timer off', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    sendSignal(terminalAttached, '11111111-1111-4111-8111-111111111111');
    await settle();
    expect(pendingTimers()).toContain(600_000);
    expect(pendingTimers()).not.toContain(300_000);
    expect(h.deadlines).toEqual([{ idleEndsAt: new Date(T0.getTime() + 600_000).toISOString(), extensionsUsed: 0 }]);
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
  });

  it('a pre-patch run never calls setIdleDeadline and keeps the attach rule', async () => {
    runtime.unpatched.add('idle-release');
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    sendSignal(terminalAttached);
    await settle();
    expect(pendingTimers()).not.toContain(600_000);
    expect(phase()).toBe('idle');
    expect(h.deadlines).toEqual([]);
  });
});

describe('keep-time expiry and drop', () => {
  it('a paused run whose kept session runs out ends expired, with the volume deleted and a finish comment', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    expect(pendingTimers()).toContain(KEEP * 1000);

    vi.setSystemTime(new Date(T0.getTime() + (900 + KEEP + 1) * 1000));
    fireTimer(KEEP * 1000);

    await expect(h.done).resolves.toEqual({ status: 'expired' });
    expect(afterCalls(h, 'postComment:paused')).toEqual([
      'endKeptSession:expired',
      'deleteRunVolume',
      'postComment:finish:expired',
    ]);
  });

  it('a done run whose kept session runs out stays succeeded and posts no second finish comment', async () => {
    const h = start();
    await toParked(h, 'done');
    vi.setSystemTime(new Date(T0.getTime() + (900 + KEEP + 1) * 1000));
    fireTimer(KEEP * 1000);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.kept).toEqual(['expired']);
    expect(h.comments.filter((c) => c.kind === 'finish')).toHaveLength(1);
    expect(h.calls).toContain('deleteRunVolume');
  });

  it('dropSession on a kept succeeded run gives the session up at once', async () => {
    const h = start();
    await toParked(h, 'done');
    sendSignal(dropSession);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.kept).toEqual(['dropped']);
    expect(afterCalls(h, 'postComment:finish:succeeded')).toEqual(['endKeptSession:dropped', 'deleteRunVolume']);
  });

  it('dropSession is ignored for a paused run, which keeps its own session', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    sendSignal(dropSession);
    await settle();

    expect(h.kept).toEqual([]);
    expect(h.outcome).toBeUndefined();
    expect(phase()).toBe('parked');
  });
});

describe('cancel and finish while parked', () => {
  it('cancel on a paused run cancels it: Job and volume cleaned, session cleared, finish comment posted', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    const last = h.statuses.at(-1);
    expect(last).toMatchObject({ status: 'cancelled', session: null });
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'cancelled' } });
    expect(h.calls).toContain('deleteRunVolume');
    // The slot was already freed when the run parked, so it is not released twice.
    expect(runtime.externalSignals.filter((s) => s.includes('releaseSlot'))).toHaveLength(1);
  });

  it('cancel does nothing to a parked done run: it is a finished run', async () => {
    const h = start();
    await toParked(h, 'done');
    const before = h.calls.length;
    sendSignal(cancel);
    await settle();

    expect(h.calls).toHaveLength(before);
    expect(h.outcome).toBeUndefined();
    expect(phase()).toBe('parked');
  });

  it('a person Finish on a paused run ends it succeeded, deleting the volume and clearing the session', async () => {
    // Runs from before the idle release; a later run keeps its files (see "kept endings").
    runtime.unpatched.add('idle-release');
    const h = start();
    await toParked(h, 'needs_input');
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(afterCalls(h, 'postComment:paused')).toEqual([
      'deleteRunVolume',
      'setRunStatus:succeeded',
      'postComment:finish:succeeded',
    ]);
    expect(h.statuses.at(-1)).toMatchObject({ status: 'succeeded', session: null });
  });

  it('Finish is refused on a parked done run (it already finished) and on a run that is not at a turn boundary', async () => {
    const h = start();
    await toParked(h, 'done');
    await expect(sendUpdate(finishRun)).rejects.toThrow('This run already finished');
  });

  it('Finish is refused while the agent is still working', async () => {
    const h = start();
    await toRunning(h);
    await expect(sendUpdate(finishRun)).rejects.toThrow('Only a run that needs you or is done can be finished');
  });
});

/**
 * A person Finish whose pod keeps running until the test ends it: the real pod needs time to exit, and the update is
 * answered only while the session is still ending, which the re-park clears.
 */
async function finishWithoutPodExit(h: Harness): Promise<void> {
  runtime.activities.endSession = () => {
    h.calls.push('endSession');
    return Promise.resolve();
  };
  await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
}

describe('resume', () => {
  it.each([
    ['needs_input', 'idle', 'idle'],
    ['done', 'agent_done', 'done'],
  ] as const)(
    'a parked %s run resumes: queued, starting, session up, back to %s with the session cleared',
    async (boundary, expectedPhase, expectedStatus) => {
      const h = start();
      await toParked(h, boundary);
      const slotsBefore = h.slotRequests;
      await resumeToSessionUp(h);

      expect(afterCalls(h, boundary === 'done' ? 'postComment:finish:succeeded' : 'postComment:paused')).toEqual([
        'setRunStatus:queued',
        'requestSlot',
        'setRunStatus:starting',
        'createRunSecretAndJob:resume',
        'followPodLogs:resume',
        `setRunStatus:${expectedStatus}`,
      ]);
      expect(h.slotRequests).toBe(slotsBefore + 1);
      expect(h.statuses.find((s) => s.status === 'queued')).toMatchObject({ reopen: true, keepAgentNote: true });
      expect(h.statuses.at(-1)).toMatchObject({ status: expectedStatus, keepAgentNote: true, session: null });
      expect(h.pods[1]?.opts).toEqual({ resume: true });
      expect(phase()).toBe(expectedPhase);
    },
  );

  it('a run that started before finish-reparks existed still deletes the volume on Finish after a done Re-open', async () => {
    runtime.unpatched.add('finish-reparks');
    runtime.unpatched.add('reopen-keeps-result');
    runtime.unpatched.add('idle-release');
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'done');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
    await resumeToSessionUp(h);
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });

    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(h.calls).toContain('deleteRunVolume');
    expect(h.calls.filter((c) => c.startsWith('parkRun'))).toHaveLength(1);
  });

  it('a Close session after a done Reopen re-parks with a fresh keep time: the volume stays and no second finish comment', async () => {
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    await finishWithoutPodExit(h);
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('re-parked', () => h.parks.length === 2);

    expect(h.parks[1]).toMatchObject({ kind: 'done', reason: 'idle_timeout', closed: 'person' });
    expect(h.parks[1]?.keepUntil).toBeUndefined();
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.comments.filter((c) => c.kind === 'finish')).toHaveLength(1);
    expect(h.outcome).toBeUndefined();
  });

  it('a Cancel in a reopened session of a succeeded run is ignored: the session stays up and the run is not cancelled', async () => {
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    sendSignal(cancel);
    await settle();

    expect(phase()).toBe('agent_done');
    expect(h.statuses.map((s) => s.status)).not.toContain('cancelled');
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it('the time limit in a reopened session closes it: the run re-parks as succeeded, never timed_out', async () => {
    const h = start({ timeoutSeconds: 7200 });
    await toParked(h, 'done', 900);
    vi.setSystemTime(new Date(T0.getTime() + 900 * 1000));
    await resumeToSessionUp(h);
    fireTimer(7200 * 1000);
    await waitFor('re-parked', () => h.parks.length === 2);

    expect(h.parks[1]).toMatchObject({ kind: 'done', closed: 'time_limit' });
    expect(h.statuses.map((s) => s.status)).not.toContain('timed_out');
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.comments.filter((c) => c.kind === 'finish')).toHaveLength(1);
  });

  it('a Finish on a fresh live Done run keeps the disk: the run parks as succeeded for the keep time', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(agentState, 'done');
    await waitFor('phase done', () => phase() === 'agent_done');
    await finishWithoutPodExit(h);
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('parked', () => h.parks.length === 1);

    expect(h.parks[0]).toMatchObject({ kind: 'done', reason: 'idle_timeout' });
    expect(h.parks[0]?.closed).toBeUndefined();
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it('a run that started before reopen-keeps-result existed keeps the original deadline on Finish after a done Reopen (ADR 0108)', async () => {
    runtime.unpatched.add('reopen-keeps-result');
    const h = start();
    await toParked(h, 'done');
    const expiry = new Date(T0.getTime() + (900 + KEEP) * 1000).toISOString();
    await resumeToSessionUp(h);
    await finishWithoutPodExit(h);
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('re-parked', () => h.parks.length === 2);

    expect(h.parks[1]).toMatchObject({ kind: 'done', reason: 'idle_timeout', keepUntil: expiry });
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.comments.filter((c) => c.kind === 'finish')).toHaveLength(1);
    expect(h.outcome).toBeUndefined();
  });

  it('a re-parked run can be re-opened again: a third pod resumes the kept session', async () => {
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    await finishWithoutPodExit(h);
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('re-parked', () => h.parks.length === 2);
    await resumeToSessionUp3(h);

    expect(h.pods[2]?.opts).toEqual({ resume: true });
    expect(h.outcome).toBeUndefined();
    expect(h.calls).not.toContain('deleteRunVolume');
  });

  it('a dropSession after the re-park ends the run succeeded and deletes the volume', async () => {
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    await finishWithoutPodExit(h);
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('re-parked', () => h.parks.length === 2);
    sendSignal(dropSession);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.kept).toEqual(['dropped']);
    expect(h.calls).toContain('deleteRunVolume');
  });

  it('a Finish after a done Re-open whose pod result lacks agentStarted is not re-parked: the volume is deleted (before reopen-keeps-result)', async () => {
    runtime.unpatched.add('reopen-keeps-result');
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    // The default fake ends the pod with agentStarted true; this pod's result carries no such field.
    runtime.activities.endSession = () => {
      h.calls.push('endSession');
      return Promise.resolve();
    };
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    await waitFor('end requested', () => h.calls.includes('endSession'));
    h.pods[1]?.exit({ exitCode: 0 });

    await h.done;
    expect(h.calls).toContain('deleteRunVolume');
    expect(h.calls.filter((c) => c.startsWith('parkRun'))).toHaveLength(1);
  });

  it('the resumed pod gets the whole time limit again (the limit counts per pod), and a fresh hard timer for exactly that', async () => {
    const h = start({ timeoutSeconds: 7200 });
    await toParked(h, 'needs_input', 900);
    vi.setSystemTime(new Date(T0.getTime() + 900 * 1000));
    await resumeToSessionUp(h);

    expect(h.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 7200 });
    expect(pendingTimers()).toContain(7200 * 1000);
  });

  it('a pod that used almost all of the limit does not shorten the next pod', async () => {
    const h = start({ timeoutSeconds: 1000 });
    await toParked(h, 'needs_input', 900);
    await resumeToSessionUp(h);

    expect(h.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 1000 });
  });

  it('a second resume is refused while one is under way, and one on a running run is refused', async () => {
    const h = start();
    await toRunning(h);
    await expect(sendUpdate(resumeRun)).rejects.toThrow('Only a paused run');

    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
    h.holdResumeSlot = true;
    await sendUpdate(resumeRun);
    await expect(sendUpdate(resumeRun)).rejects.toThrow('already being resumed');
  });

  it('the resumed run then ends like any run: exit 0 finalizes succeeded and deletes the volume', async () => {
    runtime.unpatched.add('idle-release');
    const h = start();
    await toParked(h, 'needs_input');
    await resumeToSessionUp(h);
    h.pods[1]?.exit({ exitCode: 0, agentStarted: true });

    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(afterCalls(h, 'setRunStatus:idle')).toEqual([
      'ensureJobGone',
      'deleteRunVolume',
      'setRunStatus:succeeded',
      'postComment:finish:succeeded',
    ]);
    expect(h.statuses.at(-1)).toMatchObject({ status: 'succeeded', session: null });
  });

  it('a re-opened succeeded run whose agent then crashes is parked again with its work kept (D1)', async () => {
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    h.pods[1]?.exit({ exitCode: 1, endReason: 'agent_exit', agentStarted: true });

    await waitFor('parked again', () => phase() === 'parked');
    // A reopened session never changes the result: the crash closes it (no pause reason, no auto resume).
    expect(h.parks.at(-1)).toMatchObject({ kind: 'done', closed: 'crash' });
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it('a run that started before reopen-keeps-result existed parks a crashed reopened session with the crash reason', async () => {
    runtime.unpatched.add('reopen-keeps-result');
    const h = start();
    await toParked(h, 'done');
    await resumeToSessionUp(h);
    h.pods[1]?.exit({ exitCode: 1, endReason: 'agent_exit', agentStarted: true });

    await waitFor('parked again', () => phase() === 'parked');
    expect(h.parks.at(-1)).toMatchObject({ kind: 'done', reason: 'agent_crashed' });
    expect(h.parks.at(-1)?.closed).toBeUndefined();
  });

  it('a run parked before per-pod-limit existed gives a resumed pod the rest of the limit, never less than an hour', async () => {
    runtime.unpatched.add('per-pod-limit');
    const h = start({ timeoutSeconds: 7200 });
    await toParked(h, 'needs_input', 900);
    vi.setSystemTime(new Date(T0.getTime() + 1000 * 1000));
    await resumeToSessionUp(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    vi.setSystemTime(new Date(T0.getTime() + 1300 * 1000));
    fireTimer(600_000);
    await waitFor('parked again', () => phase() === 'parked' && h.parks.length === 2);

    // Pod one used 900 s, pod two 300 s: a third pod gets 7200 - 1200.
    await resumeToSessionUp3(h);
    expect(h.createOpts[2]).toEqual({ resume: true, deadlineSeconds: 6000 });
  });

  it('a resumed run can park again from the new pod, and every pod gets the whole time limit', async () => {
    const h = start({ timeoutSeconds: 7200 });
    await toParked(h, 'needs_input', 900);
    vi.setSystemTime(new Date(T0.getTime() + 1000 * 1000));
    await resumeToSessionUp(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    vi.setSystemTime(new Date(T0.getTime() + 1300 * 1000));
    fireTimer(600_000);
    await waitFor('parked again', () => phase() === 'parked' && h.parks.length === 2);

    // The limit counts per pod: a third pod gets the whole limit, whatever pods one and two used.
    await resumeToSessionUp3(h);
    expect(h.createOpts[2]).toEqual({ resume: true, deadlineSeconds: 7200 });
  });

  it('cancel after the resumed session is up ends the run, not just the resume', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    await resumeToSessionUp(h);
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.calls).toContain('deleteRunVolume');
    expect(h.restores).toEqual([]);
  });
});

/** The run ended succeeded with its files kept: parked as done, nothing deleted. */
async function keptAsDone(h: Harness): Promise<void> {
  await waitFor('kept as done', () => phase() === 'parked' && h.parks.at(-1)?.kind === 'done');
  await settle();
  expect(h.calls).not.toContain('deleteRunVolume');
  expect(h.outcome).toBeUndefined();
}

async function resumeToSessionUp3(h: Harness): Promise<void> {
  await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
  await waitFor('third pod', () => h.pods.length === 3);
  sendSignal(sessionStarted);
  await waitFor('resume finished', () => phase() !== 'resuming');
}

describe('a resume that fails goes back to the parked state', () => {
  const failsWith = async (h: Harness, reason: string, kind: 'needs_input' | 'done'): Promise<void> => {
    await waitFor('restoreParked', () => h.restores.length === 1);
    await waitFor('parked again', () => phase() === 'parked');
    expect(h.restores[0]).toMatchObject({ kind, reason });
    // The same deadline: the kept session is not extended by a failed attempt.
    expect(Date.parse(h.restores[0]?.sessionExpiresAt ?? '')).toBe(T0.getTime() + (900 + KEEP) * 1000);
    expect(h.outcome).toBeUndefined();
  };

  it('no saved session (the pod exited 79 before the session started)', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    h.pods[1]?.exit({ exitCode: 79, resumeFailed: true });

    await failsWith(h, 'no saved session was found', 'needs_input');
    // Cleanup of the failed attempt, in order: Job gone, slot released, state restored.
    expect(afterCalls(h, 'followPodLogs:resume')).toEqual(['deleteJob', 'restoreParked']);
    expect(runtime.externalSignals.filter((s) => s.includes('releaseSlot'))).toHaveLength(2);
    // The kept volume survives: nothing deleted it.
    expect(h.calls).not.toContain('deleteRunVolume');
  });

  it('the pod exits without a session for another reason', async () => {
    const h = start();
    await toParked(h, 'done');
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    h.pods[1]?.exit({ exitCode: 1 });

    await failsWith(h, 'the pod could not start', 'done');
  });

  it('the Job cannot be created', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'quota exceeded');
    await sendUpdate(resumeRun);

    await failsWith(h, 'the pod could not start', 'needs_input');
    expect(h.pods).toHaveLength(1);
  });

  it('the agent or its credential is gone', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'no credential', 'NoAgentCredential');
    await sendUpdate(resumeRun);

    await failsWith(h, 'the agent or its credential is missing', 'needs_input');
  });

  it('the pod never reports a session before the resume allowance runs out', async () => {
    const h = start({ timeoutSeconds: 7200 });
    await toParked(h, 'needs_input');
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    fireTimer(7200 * 1000);

    await failsWith(h, 'the pod could not start', 'needs_input');
  });

  it('cancel while the resume is queued gives up the resume only: the run stays paused and can be resumed again', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    h.holdResumeSlot = true;
    await sendUpdate(resumeRun);
    await waitFor('resume queued', () => h.slotRequests === 2);
    sendSignal(cancel);

    await failsWith(h, 'the resume was cancelled', 'needs_input');
    expect(h.calls).not.toContain('createRunSecretAndJob:resume');
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.statuses.map((s) => s.status)).not.toContain('cancelled');

    // Still parked and resumable.
    h.holdResumeSlot = false;
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
  });
});

describe('the run ends before or without parking', () => {
  it('a cancel before loadRun returned still loads the run so the finish comment posts', async () => {
    // First loadRun never answers; the second (from finalize) does.
    let loads = 0;
    const h = start(
      {},
      {
        loadRun: () => {
          loads += 1;
          return loads === 1 ? new Promise<RunContext>(() => undefined) : Promise.resolve(h.ctx);
        },
      },
    );
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'cancelled' } });
    expect(h.calls).not.toContain('ensureJobGone');
  });

  it('a run another execution already finished is left alone', async () => {
    const h = start({ status: 'failed' });
    await expect(h.done).resolves.toEqual({ status: 'failed' });
    expect(h.calls).toEqual(['loadRun']);
  });

  it('a history near Temporal limit finishes the run failed with a plain reason', async () => {
    runtime.historyLength = 100;
    const h = start({ historyEventLimit: 50 });
    await expect(h.done).resolves.toMatchObject({ status: 'failed', failureReason: HISTORY_TOO_LONG_REASON });
  });

  it('a pod that fails setup finishes the run failed with the setup reason', async () => {
    const h = start();
    await waitFor('first pod', () => h.pods.length === 1);
    h.pods[0]?.exit({ exitCode: 78, failureStage: 'setup', setupExitCode: 3 });
    await expect(h.done).resolves.toEqual({ status: 'failed', exitCode: 3, failureReason: 'setup failed (exit 3)' });
  });

  it('a first start refused for a missing credential fails the run with the no_credential code', async () => {
    const h = start();
    h.startCreateError = failedActivity(
      'createRunSecretAndJob',
      'the agent has no credential set',
      'NoAgentCredential',
    );
    await expect(h.done).resolves.toMatchObject({ status: 'failed' });
    expect(h.statuses.find((x) => x.status === 'failed')).toMatchObject({ failureCode: 'no_credential' });
  });

  it('a first start that fails for another reason carries no failure code', async () => {
    const h = start();
    h.startCreateError = failedActivity('createRunSecretAndJob', 'quota exceeded');
    await expect(h.done).resolves.toMatchObject({ status: 'failed' });
    expect(h.statuses.find((x) => x.status === 'failed')).not.toHaveProperty('failureCode');
  });

  it('the hard timer firing while the run is running times it out', async () => {
    const h = start({ timeoutSeconds: 600 });
    await toRunning(h);
    fireTimer(600 * 1000);
    await expect(h.done).resolves.toEqual({ status: 'timed_out' });
  });
});

describe('the ending deadline', () => {
  const DEADLINE_MS = 120 * 1000;
  /** ABANDON_GRACE_MS in the workflow: how long a follower that never returns is waited for after the Job delete. */
  const GRACE_MS = 5 * 1000;

  /** The deadline passes; a follower that never returns is given up on once the grace after the delete runs out. */
  async function passDeadlineAndGrace(): Promise<void> {
    await waitFor('deadline timer', () => pendingTimers().includes(DEADLINE_MS));
    fireTimer(DEADLINE_MS);
    await waitFor('grace timer', () => pendingTimers().includes(GRACE_MS));
    fireTimer(GRACE_MS);
  }

  /** A person Finish on a run that is waiting for them, with a pod that ignores the session end and keeps running. */
  async function finishWithStuckPod(h: Harness): Promise<void> {
    runtime.activities.endSession = () => {
      h.calls.push('endSession');
      return Promise.resolve();
    };
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    await waitFor('ending', () => phase() === 'ending');
  }

  /** Finish on a waiting run keeps the session as done: the workflow is over once the keep time runs out. */
  async function passKeepTime(h: Harness): Promise<void> {
    await waitFor('kept as done', () => phase() === 'parked' && h.parks.at(-1)?.kind === 'done');
    await waitFor('keep timer', () => pendingTimers().includes(KEEP * 1000));
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'succeeded' } });
    vi.setSystemTime(new Date(Date.now() + (KEEP + 1) * 1000));
    fireTimer(KEEP * 1000);
  }

  it('a pod still running when the deadline passes is abandoned: Job deleted, event recorded, run succeeds', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    const recorded: { scrollbackSaved: boolean; at: string }[] = [];
    runtime.activities.recordEndingDeadline = (_c: RunContext, input: { scrollbackSaved: boolean; at: string }) => {
      h.calls.push('recordEndingDeadline');
      recorded.push(input);
      return Promise.resolve();
    };
    await finishWithStuckPod(h);
    await passDeadlineAndGrace();
    await passKeepTime(h);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(afterCalls(h, 'endSession').slice(0, 2)).toEqual(['deleteJob', 'recordEndingDeadline']);
    expect(recorded).toEqual([{ scrollbackSaved: false, at: expect.any(String) }]);
  });

  it('scrollback the pod prints while the Job is being deleted is kept: the follower is not cancelled first', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    const recorded: { scrollbackSaved: boolean; at: string }[] = [];
    runtime.activities.recordEndingDeadline = (_c: RunContext, input: { scrollbackSaved: boolean; at: string }) => {
      h.calls.push('recordEndingDeadline');
      recorded.push(input);
      return Promise.resolve();
    };
    // As the pod does on SIGTERM: the trap prints the scrollback, the follower reads it and returns.
    runtime.activities.deleteJob = () => {
      h.calls.push('deleteJob');
      h.pods[0]?.exit({ exitCode: 143, agentStarted: true, scrollbackTail: 'last lines' });
      return Promise.resolve();
    };
    await finishWithStuckPod(h);
    await waitFor('deadline timer', () => pendingTimers().includes(DEADLINE_MS));
    fireTimer(DEADLINE_MS);
    await passKeepTime(h);

    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(recorded).toEqual([{ scrollbackSaved: true, at: expect.any(String) }]);
  });

  it('a deadline that has already passed abandons the pod without waiting for a timer', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    runtime.activities.recordEndingDeadline = () => {
      h.calls.push('recordEndingDeadline');
      return Promise.resolve();
    };
    await finishWithStuckPod(h);
    // The next loop turn reads a clock past the deadline.
    runtime.activities.endSession = () => Promise.resolve();
    vi.setSystemTime(new Date(T0.getTime() + 500 * 1000));
    h.pods[0]?.exit({ exitCode: 0 });
    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('a failing event write does not fail the run: the Job is gone, so it still succeeds', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    runtime.activities.recordEndingDeadline = () => {
      h.calls.push('recordEndingDeadline');
      return Promise.reject(new Error('run not found'));
    };
    await finishWithStuckPod(h);
    await passDeadlineAndGrace();
    await passKeepTime(h);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.calls).toContain('recordEndingDeadline');
  });

  it('a cancel that lands while the event is being written ends the run cancelled', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    runtime.activities.recordEndingDeadline = () => {
      h.calls.push('recordEndingDeadline');
      return new Promise<void>(() => undefined);
    };
    await finishWithStuckPod(h);
    await passDeadlineAndGrace();
    await waitFor('event write', () => h.calls.includes('recordEndingDeadline'));
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
  });

  it('a pod that exits on its own before the deadline needs no abandon', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    await finishWithStuckPod(h);
    h.pods[0]?.exit({ exitCode: 0 });

    await expect(h.done).resolves.toEqual({ status: 'succeeded', exitCode: 0 });
    expect(h.calls).not.toContain('recordEndingDeadline');
  });
});

describe('a pod that ends without being asked to', () => {
  /** The first pod reaches a turn boundary (or keeps working) and then ends by itself. */
  async function podEnds(h: Harness, result: FollowPodLogsResult, boundary?: 'needs_input' | 'done'): Promise<void> {
    await toRunning(h);
    if (boundary) {
      sendSignal(agentState, boundary);
      await waitFor('turn boundary', () => phase() === (boundary === 'done' ? 'agent_done' : 'idle'));
    }
    h.pods[0]?.exit(result);
    await waitFor('parked', () => phase() === 'parked');
  }

  it.each([
    ['running', undefined, { exitCode: 137, agentStarted: true }, 'needs_input'],
    ['idle', 'needs_input', { exitCode: 137, agentStarted: true }, 'needs_input'],
    [
      'running and the pod vanished',
      undefined,
      { exitCode: -1, agentStarted: true, podLost: true as const },
      'needs_input',
    ],
    ['done', 'done', { exitCode: 137, agentStarted: true }, 'done'],
    ['done and the pod vanished', 'done', { exitCode: -1, agentStarted: true, podLost: true as const }, 'done'],
  ] as const)('a pod lost while %s parks as pod_lost with the volume kept', async (_when, boundary, result, kind) => {
    const h = start();
    await podEnds(h, result, boundary);

    expect(h.parks).toEqual([expect.objectContaining({ kind, reason: 'pod_lost' })]);
    // The pod's real exit code goes with the park (137 is what an OOM kill leaves); the -1 placeholder of a vanished pod does not.
    if (result.exitCode >= 0) expect(h.parks[0]).toMatchObject({ podExitCode: result.exitCode });
    else expect(h.parks[0]).not.toHaveProperty('podExitCode');
    expect(afterCalls(h, 'followPodLogs')).toEqual([
      // A run that was already waiting on a question told the ticket when it entered Needs you.
      ...(boundary === 'needs_input' ? ['postComment:question'] : []),
      'deleteJob',
      `parkRun:${kind}`,
      kind === 'done' ? 'postComment:finish:succeeded' : 'postComment:paused',
    ]);
    expect(runtime.externalSignals).toContain('resource-gate:releaseSlot:run1');
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it.each([
    ['running', undefined, 'needs_input'],
    ['idle', 'needs_input', 'needs_input'],
    ['done', 'done', 'done'],
  ] as const)(
    'an agent that exits non-zero while %s parks as agent_crashed with the volume kept (D1)',
    async (_w, boundary, kind) => {
      const h = start();
      await podEnds(h, { exitCode: 1, endReason: 'agent_exit', agentStarted: true }, boundary);

      expect(h.parks).toEqual([expect.objectContaining({ kind, reason: 'agent_crashed' })]);
      expect(h.calls).not.toContain('deleteRunVolume');
      expect(h.calls).not.toContain('ensureJobGone');
      expect(h.outcome).toBeUndefined();
    },
  );

  it('a crashed done run is a kept done run: a drop gives its session up', async () => {
    const h = start();
    await podEnds(h, { exitCode: 3, endReason: 'agent_exit', agentStarted: true }, 'done');
    sendSignal(dropSession);

    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.kept).toEqual(['dropped']);
  });

  it('a crashed run can be resumed', async () => {
    const h = start();
    await podEnds(h, { exitCode: 1, endReason: 'agent_exit', agentStarted: true });
    await resumeToSessionUp(h);

    expect(h.pods[1]?.opts).toEqual({ resume: true });
    expect(phase()).toBe('idle');
  });

  it('an agent that exits 0 still succeeds and the run is finalized', async () => {
    runtime.unpatched.add('idle-release');
    const h = start();
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: 0, endReason: 'agent_exit', agentStarted: true });

    await expect(h.done).resolves.toEqual({ status: 'succeeded', exitCode: 0 });
    expect(h.parks).toEqual([]);
    expect(h.calls).toContain('deleteRunVolume');
  });

  it('a pod that died before the agent started still fails the run', async () => {
    const h = start();
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: 1, agentStarted: false });

    await expect(h.done).resolves.toMatchObject({
      status: 'failed',
      failureReason: 'run exited with code 1 before the agent started',
    });
    expect(h.parks).toEqual([]);
  });

  it('a run that started before pod-lost-parks existed keeps failing on a non-zero exit', async () => {
    runtime.unpatched.add('pod-lost-parks');
    const h = start();
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: 137, agentStarted: true });

    await expect(h.done).resolves.toMatchObject({ status: 'failed', failureReason: 'agent exited with code 137' });
    expect(h.parks).toEqual([]);
  });

  // origin/main: `followPodLogs` threw these two texts, and the workflow wrote `failureReason(err)`, which prefixes the
  // activity name. No stage, no exit code, no scrollback tail.
  it.each([
    ['the pod disappeared', 'the run pod disappeared before it reported an exit code'],
    ['the pod ended without an exit code', 'the run pod ended (Unknown) without an exit code: NodeLost'],
  ])('a run that started before pod-lost-parks existed keeps the old failure text when %s', async (_name, lostText) => {
    runtime.unpatched.add('pod-lost-parks');
    const h = start();
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: -1, agentStarted: true, podLost: true, lostText, scrollbackTail: 'last lines' });

    const outcome = await h.done;
    expect(outcome).toMatchObject({ status: 'failed', failureReason: `followPodLogs failed: ${lostText}` });
    expect(outcome).not.toHaveProperty('failureStage');
    expect(outcome).not.toHaveProperty('exitCode');
    expect(outcome).not.toHaveProperty('scrollbackTail');
    expect(h.parks).toEqual([]);
  });
});

describe('the session ending', () => {
  /** A pod that ignores the end request and keeps running until the test makes it exit. */
  async function endingWithStuckPod(h: Harness): Promise<void> {
    runtime.activities.endSession = () => {
      h.calls.push('endSession');
      return Promise.resolve();
    };
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('ending', () => phase() === 'ending');
  }

  it('the idle timer parks the run with the idle_timeout reason', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'idle_timeout' })]);
  });

  it('a run that started before pod-lost-parks existed still parks on the idle timer, with the idle_timeout reason', async () => {
    runtime.unpatched.add('pod-lost-parks');
    const h = start();
    await toParked(h, 'needs_input');
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'idle_timeout' })]);
  });

  it('a resume sent while the session is ending is accepted and starts a new pod right after the park', async () => {
    const h = start();
    await endingWithStuckPod(h);
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    // Still ending: the pod has not ended yet, so nothing is parked or started.
    expect(phase()).toBe('ending');
    expect(h.pods).toHaveLength(1);

    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);
    sendSignal(sessionStarted);
    await waitFor('resume finished', () => phase() === 'idle');

    expect(afterCalls(h, 'endSession').slice(0, 4)).toEqual([
      'deleteJob',
      'parkRun:needs_input',
      'postComment:paused',
      'setRunStatus:queued',
    ]);
    expect(h.createOpts[1]).toMatchObject({ resume: true });
  });

  it('a queued resume that finds nothing kept is told to parkRun, so the run records why it could not run', async () => {
    const h = start({}, { keepSeconds: null }); // the park keeps nothing
    await endingWithStuckPod(h);
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });

    await expect(h.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', resumeQueued: true })]);
    expect(h.pods).toHaveLength(1); // no pod was started
    expect(afterCalls(h, 'endSession').slice(0, 3)).toEqual(['deleteJob', 'parkRun:needs_input', 'postComment:paused']);
  });

  it('a park with no resume queued does not mention one', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    expect(h.parks).toHaveLength(1);
    expect(h.parks[0]).not.toHaveProperty('resumeQueued');
  });

  it('a second resume while one is queued behind the ending is refused', async () => {
    const h = start();
    await endingWithStuckPod(h);
    await sendUpdate(resumeRun);
    await expect(sendUpdate(resumeRun)).rejects.toThrow('already being resumed');
  });

  it('a resume is refused while a person Finish is ending the session', async () => {
    const h = start();
    runtime.activities.endSession = () => {
      h.calls.push('endSession');
      return Promise.resolve();
    };
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await sendUpdate(finishRun);
    await waitFor('ending', () => phase() === 'ending');
    await expect(sendUpdate(resumeRun)).rejects.toThrow('being finished');

    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await keptAsDone(h);
  });

  it('a resume is refused while a run that cannot park is ending (it started before pause and resume existed)', async () => {
    runtime.unpatched.add('pause-resume');
    const h = start();
    await endingWithStuckPod(h);
    await expect(sendUpdate(resumeRun)).rejects.toThrow('Only a paused run');
  });

  it('a cancel while the session is ending still wins: cancelled, Job and volume deleted, a queued resume dropped', async () => {
    const h = start();
    await endingWithStuckPod(h);
    await sendUpdate(resumeRun);
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.calls).toEqual(expect.arrayContaining(['deleteJob', 'deleteRunVolume']));
    expect(h.calls).not.toContain('createRunSecretAndJob:resume');
    expect(h.parks).toEqual([]);
  });
});

describe('attach leases (attach-leases)', () => {
  const ID_A = '11111111-1111-4111-8111-111111111111';
  const ID_B = '22222222-2222-4222-8222-222222222222';
  const TTL = 300_000;
  const attached = (): number => runQuery<RunState>(runState).terminalAttached;
  const at = (seconds: number): void => {
    vi.setSystemTime(new Date(T0.getTime() + seconds * 1000));
  };

  // Leases hold the idle timer only for runs from before the idle release; a new run ignores open terminals.
  beforeEach(() => {
    runtime.unpatched.add('idle-release');
  });

  /** A running pod that needs a person, with the idle timer armed. */
  async function idleRun(overrides: Partial<RunContext> = {}): Promise<Harness> {
    const h = start(overrides);
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    return h;
  }

  it('an id that never renews expires after the lease time and the idle timer then parks the run', async () => {
    const h = await idleRun();
    sendSignal(terminalAttached, ID_A);
    await waitFor('lease timer', () => pendingTimers().includes(TTL));
    expect(pendingTimers()).not.toContain(600_000);
    expect(attached()).toBe(1);

    at(300);
    fireTimer(TTL);
    await waitFor('idle timer back', () => pendingTimers().includes(600_000));
    expect(attached()).toBe(0);

    at(900);
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input' })]);
  });

  it('a renewed id keeps the idle timer off until its renewed lease runs out', async () => {
    await idleRun();
    sendSignal(terminalAttached, ID_A);
    await waitFor('lease timer', () => pendingTimers().includes(TTL));

    at(120);
    sendSignal(terminalLease, [ID_A]);
    at(300);
    fireTimer(TTL);
    // The old timer fired, but the lease was renewed to 420 s: 120 s remain.
    await waitFor('shorter lease timer', () => pendingTimers().includes(120_000));
    expect(attached()).toBe(1);
    expect(pendingTimers()).not.toContain(600_000);

    at(420);
    fireTimer(120_000);
    await waitFor('idle timer back', () => pendingTimers().includes(600_000));
    expect(attached()).toBe(0);
  });

  it('a lease for an unknown id holds nothing, and a malformed id is ignored', async () => {
    await idleRun();
    sendSignal(terminalLease, [ID_A]);
    sendSignal(terminalAttached, 'not-an-id');
    sendSignal(terminalAttached, 42 as unknown as string);
    sendSignal(terminalLease, 'nope' as unknown as string[]);
    await settle();
    expect(attached()).toBe(0);
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
  });

  it('a detach with the id frees the idle timer at once; a second detach and a detach before attach change nothing', async () => {
    await idleRun();
    sendSignal(terminalDetached, ID_B);
    sendSignal(terminalAttached, ID_A);
    await waitFor('lease timer', () => pendingTimers().includes(TTL));
    sendSignal(terminalDetached, ID_A);
    sendSignal(terminalDetached, ID_A);
    await waitFor('idle timer back', () => pendingTimers().includes(600_000));
    expect(attached()).toBe(0);
  });

  it('legacy signals without an id still count, next to leases', async () => {
    await idleRun();
    sendSignal(terminalAttached);
    sendSignal(terminalAttached, ID_A);
    await settle();
    expect(attached()).toBe(2);
    sendSignal(terminalDetached, ID_A);
    await settle();
    // The id-less attach is a plain counter: no lease expiry applies to it.
    expect(attached()).toBe(1);
    expect(pendingTimers()).not.toContain(600_000);
    sendSignal(terminalDetached);
    sendSignal(terminalDetached);
    await waitFor('idle timer back', () => pendingTimers().includes(600_000));
    expect(attached()).toBe(0);
  });

  it('the lease time is a test seam from loadRun', async () => {
    await idleRun({ leaseTtlSeconds: 60 });
    sendSignal(terminalAttached, ID_A);
    await waitFor('short lease timer', () => pendingTimers().includes(60_000));
  });

  it('a run that started before attach-leases counts every attach as a plain counter and ignores lease signals', async () => {
    runtime.unpatched.add('attach-leases');
    await idleRun();
    sendSignal(terminalAttached, ID_A);
    sendSignal(terminalLease, [ID_A]);
    await settle();
    expect(attached()).toBe(1);
    expect(pendingTimers()).not.toContain(TTL);
    expect(pendingTimers()).not.toContain(600_000);
    sendSignal(terminalDetached);
    await waitFor('idle timer back', () => pendingTimers().includes(600_000));
  });

  it('no lease timer is scheduled while the agent works: expired ids are dropped when the loop next runs', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(terminalAttached, ID_A);
    await settle();
    expect(phase()).toBe('running');
    expect(attached()).toBe(1);
    expect(pendingTimers()).not.toContain(TTL);
    // A renewal while working also starts nothing.
    sendSignal(terminalLease, [ID_A]);
    await settle();
    expect(pendingTimers()).not.toContain(TTL);
    // At the turn boundary the lease timer starts, counting from the last renewal.
    sendSignal(agentState, 'needs_input');
    await waitFor('lease timer', () => pendingTimers().includes(TTL));
  });

  it('a lease that expires while the agent works is gone by the time the turn ends', async () => {
    const h = start();
    await toRunning(h);
    sendSignal(terminalAttached, ID_A);
    at(400);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    expect(attached()).toBe(0);
  });

  it('a pod that dies while a terminal is attached parks the run with no leases left', async () => {
    const h = start({}, { keepSeconds: 3600 });
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    sendSignal(terminalAttached, ID_A);
    await waitFor('lease timer', () => pendingTimers().includes(TTL));
    h.pods[0]?.exit({ exitCode: 137, agentStarted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(attached()).toBe(0);
  });
});

describe('stop session', () => {
  const DEADLINE_MS = 120 * 1000;
  const GRACE_MS = 5 * 1000;
  type Boundary = 'running' | 'needs_input' | 'done';

  /** The first pod is up, its session reported started, and the run sits in `boundary`. */
  async function toStoppable(h: Harness, boundary: Boundary = 'running'): Promise<void> {
    await toRunning(h);
    sendSignal(sessionStarted);
    if (boundary !== 'running') {
      sendSignal(agentState, boundary);
      await waitFor('turn boundary', () => phase() === (boundary === 'done' ? 'agent_done' : 'idle'));
    }
  }

  /** From now on the pod ignores the session end and keeps running until the test makes it exit. */
  function stuckPod(h: Harness): void {
    runtime.activities.endSession = () => {
      h.calls.push('endSession');
      return Promise.resolve();
    };
  }

  async function stopStuck(h: Harness, boundary: Boundary = 'needs_input'): Promise<void> {
    stuckPod(h);
    await toStoppable(h, boundary);
    await expect(sendUpdate(stopSession)).resolves.toEqual({ accepted: true });
    await waitFor('ending', () => phase() === 'ending');
  }

  it.each<[Boundary]>([['running'], ['needs_input'], ['done']])(
    'stop from %s parks paused with reason stopped and posts no paused comment',
    async (boundary) => {
      const h = start();
      await toStoppable(h, boundary);
      await expect(sendUpdate(stopSession)).resolves.toEqual({ accepted: true });
      await waitFor('parked', () => phase() === 'parked');

      expect(h.calls).toContain('endSession');
      expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'stopped' })]);
      expect(h.comments.map((c) => c.kind)).not.toContain('paused');
      expect(h.outcome).toBeUndefined();
    },
  );

  it('a stopped run resumes as Needs you and Finish then ends it succeeded with the files kept', async () => {
    const h = start();
    await toStoppable(h);
    await sendUpdate(stopSession);
    await waitFor('parked', () => phase() === 'parked');
    await resumeToSessionUp(h);
    expect(phase()).toBe('idle');

    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    await keptAsDone(h);
  });

  it('a second stopSession before the main loop runs is rejected as already ending', async () => {
    const h = start();
    await toStoppable(h);
    const first = sendUpdate(stopSession);
    await expect(sendUpdate(stopSession)).rejects.toThrow('The session is already ending');
    await expect(first).resolves.toEqual({ accepted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toHaveLength(1);
  });

  it('a finishRun sent right after stopSession, before the main loop runs, is rejected and the run parks as stopped', async () => {
    const h = start();
    await toStoppable(h, 'needs_input');
    const first = sendUpdate(stopSession);
    await expect(sendUpdate(finishRun)).rejects.toThrow('The session is already ending');
    await expect(first).resolves.toEqual({ accepted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'stopped' })]);
    expect(h.outcome).toBeUndefined();
  });

  it('Finish while a stop is ending is rejected, and the run parks as stopped', async () => {
    const h = start();
    await stopStuck(h);
    await expect(sendUpdate(finishRun)).rejects.toThrow();
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'stopped' })]);
  });

  it('Stop while a Finish is ending is rejected and the run succeeds', async () => {
    const h = start();
    stuckPod(h);
    await toStoppable(h, 'needs_input');
    await sendUpdate(finishRun);
    await waitFor('ending', () => phase() === 'ending');
    await expect(sendUpdate(stopSession)).rejects.toThrow('The session is already ending');
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await keptAsDone(h);
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'done' })]);
  });

  it('the idle timer ending first makes stopSession fail as already ending and parks with idle_timeout', async () => {
    const h = start();
    stuckPod(h);
    await toStoppable(h, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('ending', () => phase() === 'ending');
    await expect(sendUpdate(stopSession)).rejects.toThrow('The session is already ending');
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'idle_timeout' })]);
  });

  it('an idle park in the same task as an accepted stop fails the update instead of leaving it waiting', async () => {
    const h = start();
    await toStoppable(h, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    const settled = sendUpdate(stopSession).then(
      () => 'accepted',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    await waitFor('parked', () => phase() === 'parked');
    await expect(settled).resolves.toContain('The run finished before it could be stopped');
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'idle_timeout' })]);
  });

  it('Cancel while a stop is ending ends the run cancelled', async () => {
    const h = start();
    await stopStuck(h);
    sendSignal(cancel);
    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.parks).toEqual([]);
  });

  it('a pod lost while a stop is ending parks with reason stopped', async () => {
    const h = start();
    await stopStuck(h);
    h.pods[0]?.exit({ exitCode: -1, agentStarted: true, podLost: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'stopped' })]);
  });

  it('the ending deadline while a stop is ending deletes the Job and parks with reason stopped', async () => {
    const h = start({ endingDeadlineSeconds: 120 });
    runtime.activities.recordEndingDeadline = () => Promise.resolve();
    await stopStuck(h);
    await waitFor('deadline timer', () => pendingTimers().includes(DEADLINE_MS));
    fireTimer(DEADLINE_MS);
    await waitFor('grace timer', () => pendingTimers().includes(GRACE_MS));
    fireTimer(GRACE_MS);
    await waitFor('parked', () => phase() === 'parked');
    expect(h.calls).toContain('deleteJob');
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'stopped' })]);
  });

  it('a Resume queued while a stop is ending runs right after the park', async () => {
    const h = start();
    await stopStuck(h);
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);
    sendSignal(sessionStarted);
    await waitFor('resume finished', () => phase() === 'idle');
    expect(h.parks).toEqual([expect.objectContaining({ reason: 'stopped', resumeQueued: true })]);
  });

  it('stop before the pod reported session_started is rejected, and accepted after it', async () => {
    const h = start();
    await toRunning(h);
    await expect(sendUpdate(stopSession)).rejects.toThrow('The agent has not started yet');
    sendSignal(sessionStarted);
    await expect(sendUpdate(stopSession)).resolves.toEqual({ accepted: true });
  });

  it('a resumed pod must report session_started again before it can be stopped', async () => {
    const h = start();
    await toStoppable(h);
    await sendUpdate(stopSession);
    await waitFor('parked', () => phase() === 'parked');
    await expect(sendUpdate(resumeRun)).resolves.toEqual({ accepted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);
    sendSignal(sessionStarted);
    await waitFor('resume finished', () => phase() === 'idle');
    // The resumed pod's own report counts: stop is accepted now.
    await expect(sendUpdate(stopSession)).resolves.toEqual({ accepted: true });
  });

  it('the started flag resets on park: a stale report does not let a second stop through before the next pod starts', async () => {
    const h = start();
    await toStoppable(h);
    await sendUpdate(stopSession);
    await waitFor('parked', () => phase() === 'parked');
    // Parked is not a live phase; once resuming, the new pod has not reported yet.
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    await expect(sendUpdate(stopSession)).rejects.toThrow('Only a live session can be stopped');
  });

  it("a run that started before stop-session rejects stopSession and keeps today's sessionStarted rule", async () => {
    runtime.unpatched.add('stop-session');
    const h = start();
    await toRunning(h);
    sendSignal(sessionStarted);
    await expect(sendUpdate(stopSession)).rejects.toThrow('started before Stop session was available');
    // Today's rule: the signal only counts while resuming, so a later resume is not satisfied early.
    await settle();
    expect(phase()).toBe('running');
  });
});

describe('automatic resume after an unexpected pod end', () => {
  const OOM = { exitCode: 137, agentStarted: true, podReason: 'OOMKilled' } as const;
  const KILLED_OOM = { kind: 'killed', exitCode: 137, podReason: 'OOMKilled' } as const;
  const KILLED = { kind: 'killed', exitCode: 137 } as const;
  const paused = (h: Harness): number => h.comments.filter((c) => c.kind === 'paused').length;

  /** Pod `n` ends with `result`; the workflow parks and, when it resumes by itself, starts pod `n + 1`. */
  async function podEnds(h: Harness, n: number, result: FollowPodLogsResult): Promise<void> {
    await waitFor(`pod ${n}`, () => h.pods.length === n + 1);
    h.pods[n]?.exit(result);
  }

  /** The automatically resumed pod `n` reports its session: the run is back (idle). */
  async function sessionUp(h: Harness, n: number): Promise<void> {
    await waitFor(`resumed pod ${n}`, () => h.pods.length === n + 1);
    sendSignal(sessionStarted);
    await waitFor('resume finished', () => phase() !== 'resuming');
  }

  it('a pod_lost park with autoResumeMax 5 resumes at once, without the paused comment', async () => {
    const h = start({ autoResumeMax: 5 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('resumed pod', () => h.pods.length === 2);

    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'pod_lost' })]);
    expect(h.autoResumes).toEqual([{ event: 'resume', try: 1, max: 5, end: KILLED_OOM, at: expect.any(String) }]);
    expect(h.comments.map((c) => c.kind)).not.toContain('paused');
    expect(h.createOpts.at(-1)).toMatchObject({ resume: true, note: { end: KILLED_OOM, try: 1, max: 5 } });
    sendSignal(sessionStarted);
    await waitFor('idle', () => phase() === 'idle');
    expect(h.statuses.map((s) => s.status)).toEqual(['starting', 'queued', 'starting', 'idle']);
  });

  it("a person's Resume cannot land while the automatic try is being recorded, so it never counts as automatic", async () => {
    const h = start({ autoResumeMax: 5 });
    let release: () => void = () => undefined;
    runtime.activities.recordAutoResume = (_c: RunContext, input: RecordAutoResumeInput) => {
      h.autoResumes.push(input);
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('event being recorded', () => h.autoResumes.length === 1);

    await expect(sendUpdate(resumeRun)).rejects.toThrow('already being resumed');
    release();
    await waitFor('resumed pod', () => h.pods.length === 2);
    expect(h.autoResumes).toHaveLength(1);
    expect(h.createOpts.at(-1)).toMatchObject({ note: { try: 1, max: 5 } });
  });

  it('agent_crashed (agent_exit 1) also resumes, with kind agent_exit', async () => {
    const h = start({ autoResumeMax: 5 });
    await podEnds(h, 0, { exitCode: 1, endReason: 'agent_exit', agentStarted: true });
    await waitFor('resumed pod', () => h.pods.length === 2);

    expect(h.parks).toEqual([expect.objectContaining({ reason: 'agent_crashed' })]);
    expect(h.autoResumes).toEqual([
      { event: 'resume', try: 1, max: 5, end: { kind: 'agent_exit', exitCode: 1 }, at: expect.any(String) },
    ]);
  });

  it('the try number goes up while nobody interacts', async () => {
    const h = start({ autoResumeMax: 5 });
    await podEnds(h, 0, OOM);
    await sessionUp(h, 1);
    h.pods[1]?.exit(OOM);
    await sessionUp(h, 2);
    h.pods[2]?.exit(OOM);
    await waitFor('third resume', () => h.pods.length === 4);

    expect(h.autoResumes.map((r) => (r.event === 'resume' ? r.try : -1))).toEqual([1, 2, 3]);
  });

  it('at the limit the run stays paused with the gave_up event and the paused comment', async () => {
    const h = start({ autoResumeMax: 2 });
    await podEnds(h, 0, OOM);
    await sessionUp(h, 1);
    h.pods[1]?.exit(OOM);
    await sessionUp(h, 2);
    h.pods[2]?.exit(OOM);
    await waitFor('gave up', () => h.autoResumes.length === 3);
    await waitFor('parked', () => phase() === 'parked');

    expect(h.autoResumes).toEqual([
      expect.objectContaining({ event: 'resume', try: 1 }),
      expect.objectContaining({ event: 'resume', try: 2 }),
      { event: 'gave_up', tries: 2, at: expect.any(String) },
    ]);
    expect(paused(h)).toBe(1);
    expect(h.pods).toHaveLength(3);
  });

  it('a person typing while the run parks does not change the tries in the gave_up event', async () => {
    const h = start({ autoResumeMax: 1 });
    await podEnds(h, 0, OOM);
    await sessionUp(h, 1);
    const parkRun = runtime.activities.parkRun as (...args: unknown[]) => Promise<unknown>;
    runtime.activities.parkRun = (...args: unknown[]) => {
      sendSignal(personInput);
      return parkRun(...args);
    };
    h.pods[1]?.exit(OOM);
    await waitFor('gave up', () => h.autoResumes.length === 2);
    await waitFor('parked', () => phase() === 'parked');

    expect(h.autoResumes[1]).toEqual({ event: 'gave_up', tries: 1, at: expect.any(String) });
    expect(h.outcome).toBeUndefined();
  });

  it('personInput resets the count', async () => {
    const h = start({ autoResumeMax: 1 });
    await podEnds(h, 0, OOM);
    await sessionUp(h, 1);
    sendSignal(personInput);
    h.pods[1]?.exit(OOM);
    await waitFor('second resume', () => h.pods.length === 3);

    expect(h.autoResumes.map((r) => r.event)).toEqual(['resume', 'resume']);
    expect(h.autoResumes[1]).toMatchObject({ try: 1 });
  });

  it("a person's Resume resets the count", async () => {
    const h = start({ autoResumeMax: 1 });
    await podEnds(h, 0, OOM);
    await sessionUp(h, 1);
    h.pods[1]?.exit(OOM);
    await waitFor('gave up', () => h.autoResumes.length === 2);
    await waitFor('parked', () => phase() === 'parked');
    expect(h.autoResumes[1]).toMatchObject({ event: 'gave_up' });

    await sendUpdate(resumeRun);
    await sessionUp(h, 2);
    h.pods[2]?.exit(OOM);
    await waitFor('resume again', () => h.pods.length === 4);

    expect(h.autoResumes.at(-1)).toMatchObject({ event: 'resume', try: 1 });
  });

  it("a person's Resume after an unexpected end sends the note without try", async () => {
    const h = start({ autoResumeMax: 0 });
    await toRunning(h);
    h.pods[0]?.exit({ exitCode: 137, agentStarted: true });
    await waitFor('parked', () => phase() === 'parked');
    expect(h.autoResumes).toEqual([]);
    expect(paused(h)).toBe(1);

    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    expect(h.createOpts.at(-1)?.note).toEqual({ end: KILLED });
  });

  it('after a resumed session came up, a later idle park sends no note on the next Resume', async () => {
    const h = start({ autoResumeMax: 0 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('parked', () => phase() === 'parked');
    await resumeToSessionUp(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('parked again', () => h.parks.length === 2 && phase() === 'parked');
    expect(h.parks[1]).toMatchObject({ reason: 'idle_timeout' });

    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 3);
    expect(h.createOpts.at(-1)).not.toHaveProperty('note');
  });

  it.each([
    ['0', { autoResumeMax: 0 }],
    ['absent', {}],
  ])('autoResumeMax %s behaves as today', async (_name, over) => {
    const h = start(over);
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('parked', () => phase() === 'parked');
    await settle();

    expect(h.calls.filter((c) => c.startsWith('recordAutoResume'))).toEqual([]);
    expect(paused(h)).toBe(1);
    expect(h.pods).toHaveLength(1);
  });

  it('a done park is not resumed', async () => {
    const h = start({ autoResumeMax: 5 });
    await toRunning(h);
    sendSignal(agentState, 'done');
    await waitFor('agent_done', () => phase() === 'agent_done');
    h.pods[0]?.exit(OOM);
    await waitFor('parked', () => phase() === 'parked');
    await settle();

    expect(h.parks).toEqual([expect.objectContaining({ kind: 'done', reason: 'pod_lost' })]);
    expect(h.autoResumes).toEqual([]);
    expect(h.pods).toHaveLength(1);
  });

  it('an idle-timer park never resumes automatically', async () => {
    const idle = start({ autoResumeMax: 5 });
    await toParked(idle, 'needs_input');
    await settle();
    expect(idle.autoResumes).toEqual([]);
    expect(idle.pods).toHaveLength(1);
    expect(phase()).toBe('parked');
  });

  it('a Stop never resumes automatically', async () => {
    const stopped = start({ autoResumeMax: 5 });
    await toRunning(stopped);
    sendSignal(sessionStarted);
    await sendUpdate(stopSession);
    await waitFor('parked', () => phase() === 'parked');
    await settle();
    expect(stopped.autoResumes).toEqual([]);
    expect(stopped.pods).toHaveLength(1);
  });

  it('a Finish never resumes automatically', async () => {
    const finished = start({ autoResumeMax: 5 });
    await toRunning(finished);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle', () => phase() === 'idle');
    await sendUpdate(finishRun);
    await keptAsDone(finished);
    expect(finished.autoResumes).toEqual([]);
  });

  it('Cancel during an automatic try cancels the run', async () => {
    const h = start({ autoResumeMax: 5 });
    h.holdResumeSlot = true;
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('resume queued', () => h.slotRequests === 2);
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.calls).not.toContain('restoreParked');
  });

  it("Cancel during a person's Resume still only takes it back", async () => {
    const h = start({ autoResumeMax: 5 });
    await toRunning(h);
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('parked', () => phase() === 'parked');
    h.holdResumeSlot = true;
    await sendUpdate(resumeRun);
    await waitFor('resume queued', () => h.slotRequests === 2);
    sendSignal(cancel);

    await waitFor('restoreParked', () => h.restores.length === 1);
    await waitFor('parked again', () => phase() === 'parked');
    expect(h.outcome).toBeUndefined();
  });

  it('a failed automatic try posts the paused comment once and waits', async () => {
    const h = start({ autoResumeMax: 5 });
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'no credential', 'NoAgentCredential');
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('restoreParked', () => h.restores.length === 1);
    await waitFor('parked again', () => phase() === 'parked');
    await settle();

    expect(paused(h)).toBe(1);
    expect(h.autoResumes).toHaveLength(1);
    expect(h.outcome).toBeUndefined();
  });

  it("a run started before the patch keeps today's behaviour", async () => {
    runtime.unpatched.add('auto-resume');
    const h = start({ autoResumeMax: 5 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('parked', () => phase() === 'parked');
    await settle();

    expect(h.autoResumes).toEqual([]);
    expect(paused(h)).toBe(1);
    expect(h.pods).toHaveLength(1);
    expect(h.createOpts).toHaveLength(1);
  });
});

describe('retrying an automatic try whose pod could not start', () => {
  const OOM = { exitCode: 137, agentStarted: true, podReason: 'OOMKilled' } as const;
  const START_FAILS = failedActivity('createRunSecretAndJob', 'quota exceeded');
  const paused = (h: Harness): number => h.comments.filter((c) => c.kind === 'paused').length;
  const tries = (h: Harness): number[] => h.autoResumes.map((r) => (r.event === 'resume' ? r.try : -1));

  /** The first pod ends and the first automatic try fails to start; the run waits for the retry timer. */
  async function toRetryWait(h: Harness, ms = 60_000): Promise<void> {
    h.resumeCreateError = START_FAILS;
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('first try failed', () => h.restores.length === 1);
    await waitFor('retry timer', () => pendingTimers().includes(ms));
  }

  it('a try whose pod could not start uses a try and is retried after 1 minute', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRetryWait(h);

    expect(h.restores).toEqual([expect.objectContaining({ reason: 'the pod could not start' })]);
    expect(paused(h)).toBe(0);
    expect(phase()).toBe('parked');
    h.resumeCreateError = undefined;
    fireTimer(60_000);
    await waitFor('second try', () => h.pods.length === 2);

    expect(tries(h)).toEqual([1, 2]);
    expect(h.createOpts.at(-1)).toMatchObject({ resume: true, note: { try: 2, max: 3 } });
    sendSignal(sessionStarted);
    await waitFor('idle', () => phase() === 'idle');
  });

  it('the waits grow 1, 2, 4, 8, 10 minutes', async () => {
    const h = start({ autoResumeMax: 10 });
    await toRetryWait(h);
    const waits = [60_000, 120_000, 240_000, 480_000, 600_000, 600_000];
    for (const [i, ms] of waits.entries()) {
      await waitFor(`wait ${i + 1}`, () => h.restores.length === i + 1 && pendingTimers().includes(ms));
      fireTimer(ms);
    }
    await waitFor('seventh try failed', () => h.restores.length === waits.length + 1);

    expect(tries(h)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('at the limit after failed starts it gives up with gave_up and one paused comment', async () => {
    const h = start({ autoResumeMax: 2 });
    await toRetryWait(h);
    fireTimer(60_000);
    await waitFor('gave up', () => h.autoResumes.length === 3);
    await waitFor('paused comment', () => paused(h) === 1);
    await settle();

    expect(h.autoResumes).toEqual([
      expect.objectContaining({ event: 'resume', try: 1 }),
      expect.objectContaining({ event: 'resume', try: 2 }),
      { event: 'gave_up', tries: 2, at: expect.any(String) },
    ]);
    expect(pendingTimers()).not.toContain(120_000);
    expect(phase()).toBe('parked');
  });

  it('a resumed pod that exits 137 before session started uses a try and is retried after 1 minute', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('resumed pod', () => h.pods.length === 2);
    h.pods[1]?.exit({ exitCode: 137 });
    await waitFor('retry timer', () => pendingTimers().includes(60_000));

    expect(h.restores).toEqual([expect.objectContaining({ reason: 'the pod could not start' })]);
    expect(paused(h)).toBe(0);
    fireTimer(60_000);
    await waitFor('second try', () => h.pods.length === 3);
    expect(tries(h)).toEqual([1, 2]);
  });

  it('the hard timer firing before the session came up uses a try and is retried after 1 minute', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('resumed pod', () => h.pods.length === 2);
    const allowance = h.createOpts.at(-1)?.deadlineSeconds;
    expect(allowance).toBeGreaterThan(0);
    fireTimer((allowance ?? 0) * 1000);
    await waitFor('retry timer', () => pendingTimers().includes(60_000));

    expect(h.restores).toEqual([expect.objectContaining({ reason: 'the pod could not start' })]);
    expect(paused(h)).toBe(0);
    fireTimer(60_000);
    await waitFor('second try', () => h.pods.length === 3);
    expect(tries(h)).toEqual([1, 2]);
  });

  it('no saved session is not retried and posts the paused comment', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('resumed pod', () => h.pods.length === 2);
    h.pods[1]?.exit({ exitCode: 79, resumeFailed: true });
    await waitFor('paused comment', () => paused(h) === 1);
    await settle();

    expect(h.restores).toEqual([expect.objectContaining({ reason: 'no saved session was found' })]);
    expect(pendingTimers()).not.toContain(60_000);
    expect(tries(h)).toEqual([1]);
  });

  it('a missing agent or credential is not retried and posts the paused comment', async () => {
    const h = start({ autoResumeMax: 3 });
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'no credential', 'NoAgentCredential');
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('paused comment', () => paused(h) === 1);
    await settle();

    expect(h.restores).toEqual([expect.objectContaining({ reason: 'the agent or its credential is missing' })]);
    expect(pendingTimers()).not.toContain(60_000);
    expect(tries(h)).toEqual([1]);
  });

  it('Finish during the retry wait succeeds and no try starts after 1 minute', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRetryWait(h);
    await sendUpdate(finishRun);

    await keptAsDone(h);
    if (pendingTimers().includes(60_000)) fireTimer(60_000);
    await settle();
    expect(tries(h)).toEqual([1]);
    expect(h.pods).toHaveLength(1);
  });

  it("a person's Resume during the retry wait runs at once and resets the count", async () => {
    const h = start({ autoResumeMax: 3 });
    await toRetryWait(h);
    h.resumeCreateError = undefined;
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);

    expect(h.createOpts.at(-1)?.note).toEqual({ end: { kind: 'killed', exitCode: 137, podReason: 'OOMKilled' } });
    sendSignal(sessionStarted);
    await waitFor('idle', () => phase() === 'idle');
    expect(pendingTimers()).not.toContain(60_000);
    h.pods[1]?.exit(OOM);
    await waitFor('next automatic try', () => h.pods.length === 3);
    expect(tries(h)).toEqual([1, 1]);
  });

  it("a person's Resume that fails during the retry wait is not retried automatically", async () => {
    const h = start({ autoResumeMax: 3 });
    await toRetryWait(h);
    await sendUpdate(resumeRun);
    await waitFor('second restore', () => h.restores.length === 2);
    await settle();

    expect(pendingTimers()).not.toContain(60_000);
    expect(tries(h)).toEqual([1]);
    expect(phase()).toBe('parked');
  });

  it('Cancel during the retry wait cancels the run', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRetryWait(h);
    sendSignal(cancel);

    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
  });

  it("the kept session's expiry during the wait expires the run as today", async () => {
    const h = start({ autoResumeMax: 5 }, { keepSeconds: 90 });
    await toRetryWait(h);
    vi.setSystemTime(new Date(T0.getTime() + 60_000));
    fireTimer(60_000);
    await waitFor('second try failed', () => h.restores.length === 2);
    await waitFor('expiry timer', () => pendingTimers().includes(30_000));
    // The next wait would outlast the kept session, so the retry is dropped and the person is told once.
    expect(paused(h)).toBe(1);
    expect(tries(h)).toEqual([1, 2]);
    vi.setSystemTime(new Date(T0.getTime() + 91_000));
    fireTimer(30_000);

    await expect(h.done).resolves.toMatchObject({ status: 'expired' });
    expect(h.kept).toEqual(['expired']);
  });
});

const LIMIT = 7200 * 1000;
const paused = (agentWaiting: boolean) => ({
  kind: 'paused',
  details: { status: 'paused', timeLimit: { agentWaiting } },
});

/** A first pod whose agent session is up and working. */
async function working(overrides: Partial<RunContext> = {}): Promise<Harness> {
  const h = start(overrides);
  await toRunning(h);
  sendSignal(sessionStarted);
  return h;
}
async function hitLimit(): Promise<void> {
  await waitFor('hard timer', () => pendingTimers().includes(LIMIT));
  fireTimer(LIMIT);
  await settle();
}
const parkedTimes = (h: Harness, n = 1) => waitFor('parked', () => h.parks.length === n && phase() === 'parked');
const overtimeSignals = () => runtime.externalSignals.filter((s) => s.startsWith('resource-gate:slotOvertime'));

/** A run that is over its limit (Auto requeue on) and still working. */
async function overRun(overrides: Partial<RunContext> = {}): Promise<Harness> {
  const h = await working(overrides);
  h.autoRequeue = true;
  await hitLimit();
  await waitFor('gate told', () => overtimeSignals().length === 1);
  return h;
}

describe('the time limit (idle-release)', () => {
  it('pauses a working run as time_limit with the working comment and keeps its files', async () => {
    const h = await working();
    await hitLimit();
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'needs_input', reason: 'time_limit' });
    expect(h.comments.at(-1)).toEqual(paused(false));
    expect(h.extensions).toEqual([2]);
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it('pauses a waiting run as time_limit with the waiting comment', async () => {
    const h = await working();
    sendSignal(agentState, 'needs_input');
    await hitLimit();
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'needs_input', reason: 'time_limit' });
    expect(h.comments.at(-1)).toEqual(paused(true));
    expect(h.extensions).toEqual([]);
  });

  it('ends a done run succeeded with its session kept', async () => {
    const h = await working();
    sendSignal(agentState, 'done');
    await hitLimit();
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'done' });
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'succeeded' } });
    expect(h.calls).not.toContain('deleteRunVolume');
  });

  it('restores the parked state when the limit fires while a resume is still starting', async () => {
    const h = await working();
    await hitLimit();
    await parkedTimes(h);
    await sendUpdate(resumeRun);
    await waitFor('resumed pod', () => h.pods.length === 2);
    await hitLimit();
    await waitFor('restored', () => h.restores.length === 1);
    expect(h.outcome).toBeUndefined();
  });

  it('does not park twice when the limit fires while the idle park is ending', async () => {
    const h = await working();
    h.endSessionHangs = true;
    sendSignal(agentState, 'needs_input');
    await waitFor('idle timer', () => pendingTimers().includes(600_000));
    fireTimer(600_000);
    await waitFor('ending', () => phase() === 'ending');
    await hitLimit();
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true });
    await parkedTimes(h);
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'idle_timeout' })]);
    expect(h.calls.filter((c) => c.startsWith('postComment:paused'))).toEqual(['postComment:paused']);
    expect(h.calls.filter((c) => c === 'endSession')).toHaveLength(1);
    expect(h.calls).not.toContain('recordAutoRequeue');
  });

  it('parks when the extension fails', async () => {
    const h = await working();
    h.autoRequeue = failedActivity('extendTimeLimit', 'refused');
    await hitLimit();
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ reason: 'time_limit' });
  });

  it('does not park on a transient failure: asks again and counts the next limit from when this one was due', async () => {
    const h = await working();
    h.autoRequeue = new ActivityFailure(
      'Activity task timed out',
      'extendTimeLimit',
      '1',
      'TIMEOUT',
      'worker',
      ApplicationFailure.retryable('extend time limit: fetch failed'),
    );
    await hitLimit();
    await waitFor('asks again', () => pendingTimers().includes(10_000) || h.parks.length > 0);
    expect(h.parks).toEqual([]);
    expect(phase()).toBe('running');
    h.autoRequeue = true;
    vi.setSystemTime(new Date(T0.getTime() + 100_000));
    fireTimer(10_000);
    await waitFor('gate told', () => overtimeSignals().length === 1);
    expect(h.extensions).toEqual([2, 2]);
    expect(overtimeSignals()).toEqual([`resource-gate:slotOvertime:run1,${T0.getTime()}`]);
    expect(pendingTimers()).toContain(LIMIT - 100_000);
    expect(h.parks).toEqual([]);
  });

  // The Job's own deadline (the backstop, hit after a long cluster outage) kills the pod before the workflow's timer
  // does anything: the pod is either already deleted, or still there with the kill's exit code.
  it.each([
    ['deleted', { exitCode: -1, podLost: true as const }],
    ['still readable', { exitCode: 137 }],
  ])('parks a pod killed by its Job deadline (%s) as pod_lost and keeps its files', async (_pod, end) => {
    const h = await working();
    h.pods[0]?.exit({ ...end, agentStarted: true, podReason: 'DeadlineExceeded' });
    await parkedTimes(h);
    expect(h.parks).toEqual([expect.objectContaining({ kind: 'needs_input', reason: 'pod_lost' })]);
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
  });

  it('a run from before the patch still ends timed_out and deletes its files', async () => {
    runtime.unpatched.add('idle-release');
    const h = await working();
    await hitLimit();
    await expect(h.done).resolves.toEqual({ status: 'timed_out' });
    expect(h.calls).toContain('deleteRunVolume');
  });
});

describe('over the time limit with Auto requeue on', () => {
  it('keeps working, extends one limit at a time and tells the gate since when, every 5 minutes', async () => {
    const h = await overRun();
    const first = `resource-gate:slotOvertime:run1,${T0.getTime()}`;
    expect(overtimeSignals()).toEqual([first]);
    expect(h.extensions).toEqual([2]);
    expect(h.calls).not.toContain('endSession');
    vi.setSystemTime(new Date(T0.getTime() + 300_000));
    fireTimer(300_000);
    await waitFor('told again', () => overtimeSignals().length === 2);
    await hitLimit();
    expect(h.extensions).toEqual([2, 3]);
    // The later hit is told at once, with its time.
    await waitFor('told the later hit', () => overtimeSignals().length === 3);
    expect(overtimeSignals()).toEqual([first, first, `${first},${T0.getTime() + 300_000}`]);
    expect(phase()).toBe('running');
  });

  it('tells the gate the time of a later limit hit at once, keeping the first as when it went over', async () => {
    const h = await overRun();
    vi.setSystemTime(new Date(T0.getTime() + LIMIT));
    await hitLimit();
    await waitFor('told the later hit', () => overtimeSignals().length === 2);
    expect(h.extensions).toEqual([2, 3]);
    expect(overtimeSignals()[1]).toBe(`resource-gate:slotOvertime:run1,${T0.getTime()},${T0.getTime() + LIMIT}`);
  });

  it('pauses at the next hit once the setting is off', async () => {
    const h = await overRun();
    h.autoRequeue = false;
    await hitLimit();
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ reason: 'time_limit' });
    expect(h.comments.at(-1)).toEqual(paused(false));
    expect(h.calls).not.toContain('recordAutoRequeue');
  });

  it('parks at once when a turn ends over time, waiting with the waiting comment', async () => {
    const h = await overRun();
    sendSignal(agentState, 'needs_input');
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'needs_input', reason: 'time_limit' });
    expect(h.comments.at(-1)).toEqual(paused(true));
    expect(h.calls).not.toContain('recordAutoRequeue');
  });

  it('ends succeeded at once when the agent declares done over time', async () => {
    const h = await overRun();
    sendSignal(agentState, 'done');
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'done' });
    expect(h.comments.at(-1)).toEqual({ kind: 'finish', details: { status: 'succeeded' } });
  });

  it('a yield parks with no comment and requeues with the continue note, running again', async () => {
    const h = await overRun();
    h.autoRequeue = false;
    sendSignal(yieldSlot);
    await waitFor('requeued pod', () => h.pods.length === 2);
    expect(h.parks[0]).toMatchObject({ kind: 'needs_input', reason: 'time_limit' });
    expect(h.calls).toContain('recordAutoRequeue');
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
    expect(h.slotKinds.at(-1)).toBe('resume');
    expect(h.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 7200, note: { kind: 'continue' } });
    sendSignal(sessionStarted);
    await waitFor('running', () => h.statuses.at(-1)?.status === 'running');
    expect(phase()).toBe('running');
    expect(h.statuses.at(-1)).toMatchObject({ status: 'running', session: null });
  });

  it('has no cap on repeated requeues', async () => {
    const h = await overRun({ autoResumeMax: 1 });
    for (const n of [2, 3, 4]) {
      sendSignal(yieldSlot);
      await waitFor('requeued pod', () => h.pods.length === n);
      sendSignal(sessionStarted);
      await waitFor('running', () => phase() === 'running');
      await hitLimit();
      await waitFor('over again', () => h.extensions.length === n);
      await settle();
    }
    expect(h.calls.filter((c) => c === 'recordAutoRequeue')).toHaveLength(3);
  });

  it('retries a requeue pod that cannot start, then stays paused with the time-limit comment', async () => {
    const h = await overRun({ autoResumeMax: 2 });
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'quota', 'StartFailed');
    sendSignal(yieldSlot);
    await waitFor('backoff', () => pendingTimers().includes(60_000));
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
    fireTimer(60_000);
    await waitFor('gave up', () => h.comments.length === 2);
    expect(h.comments.at(-1)).toEqual(paused(false));
    expect(h.createOpts[2]).toMatchObject({ note: { kind: 'continue' } });
    expect(h.autoResumes).toEqual([expect.objectContaining({ event: 'gave_up', tries: 2 })]);
    expect(phase()).toBe('parked');
  });

  it('ignores a yield when the run is not over its limit', async () => {
    const h = await working();
    sendSignal(yieldSlot);
    await settle();
    expect(h.calls).not.toContain('endSession');
  });

  it('requeues a yielded run when its limit hit is pending in the same pass, with Auto requeue now off', async () => {
    const h = await overRun();
    h.autoRequeue = false;
    fireTimer(LIMIT);
    // Microtasks only: the hard timer's callback has run, the main loop has not been woken yet.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    sendSignal(yieldSlot);
    await waitFor('parked', () => h.parks.length === 1);
    await settle();
    expect(h.calls).toContain('recordAutoRequeue');
    expect(h.comments.map((c) => c.kind)).toEqual(['start']);
    expect(h.pods).toHaveLength(2);
  });

  const settledSignals = () => runtime.externalSignals.filter((s) => s === 'resource-gate:yieldSettled:run1');

  it('tells the gate the yield is over once the requeued session is up', async () => {
    const h = await overRun();
    sendSignal(yieldSlot);
    await waitFor('requeued pod', () => h.pods.length === 2);
    expect(settledSignals()).toEqual([]);
    sendSignal(sessionStarted);
    await waitFor('running', () => phase() === 'running');
    await settle();
    expect(settledSignals()).toHaveLength(1);
  });

  it('keeps the yield open while a requeue pod is retried, and closes it when it gives up', async () => {
    const h = await overRun({ autoResumeMax: 2 });
    h.resumeCreateError = failedActivity('createRunSecretAndJob', 'quota', 'StartFailed');
    sendSignal(yieldSlot);
    await waitFor('backoff', () => pendingTimers().includes(60_000));
    expect(settledSignals()).toEqual([]);
    fireTimer(60_000);
    await waitFor('gave up', () => h.comments.length === 2);
    await settle();
    expect(settledSignals()).toHaveLength(1);
  });

  it('closes the yield when the queued requeue is cancelled', async () => {
    const h = await overRun();
    h.holdResumeSlot = true;
    sendSignal(yieldSlot);
    await waitFor('queued', () => h.slotRequests === 2);
    sendSignal(cancel);
    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(settledSignals()).toHaveLength(1);
  });

  it('closes a yield it does not act on because the turn just ended', async () => {
    const h = await overRun();
    sendSignal(agentState, 'needs_input');
    sendSignal(yieldSlot);
    await parkedTimes(h);
    await settle();
    expect(settledSignals()).toHaveLength(1);
  });

  it('does not requeue when the turn ends as the yield arrives', async () => {
    const h = await overRun();
    sendSignal(agentState, 'needs_input');
    sendSignal(yieldSlot);
    await parkedTimes(h);
    expect(h.pods).toHaveLength(1);
    expect(h.calls).not.toContain('recordAutoRequeue');
  });

  it('does not requeue a run a person stops over time', async () => {
    const h = await overRun();
    const stopped = sendUpdate(stopSession);
    sendSignal(yieldSlot);
    await expect(stopped).resolves.toEqual({ accepted: true });
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ reason: 'stopped' });
    expect(h.calls).not.toContain('recordAutoRequeue');
  });

  it('a cancel against a queued requeue cancels the run', async () => {
    const h = await overRun();
    h.holdResumeSlot = true;
    sendSignal(yieldSlot);
    await waitFor('queued', () => h.slotRequests === 2);
    sendSignal(cancel);
    await expect(h.done).resolves.toEqual({ status: 'cancelled' });
    expect(h.pods).toHaveLength(1);
  });

  it('a lost pod over time pauses as pod_lost and restarts automatically', async () => {
    const h = await overRun({ autoResumeMax: 1 });
    h.pods[0]?.exit({ exitCode: -1, agentStarted: true, podLost: true });
    await waitFor('restart', () => h.pods.length === 2);
    expect(h.parks[0]).toMatchObject({ reason: 'pod_lost' });
    expect(h.slotKinds.at(-1)).toBe('restart');
    expect(h.calls).not.toContain('recordAutoRequeue');
  });
});

describe('kept endings (idle-release)', () => {
  it('parks done when the agent program exits 0', async () => {
    const h = await working();
    h.pods[0]?.exit({ exitCode: 0, agentStarted: true, endReason: 'agent_exit' });
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'done' });
    expect(h.calls).not.toContain('deleteRunVolume');
  });

  it('a Finish on a waiting run ends it succeeded with its files kept', async () => {
    const h = await working();
    sendSignal(agentState, 'needs_input');
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    await parkedTimes(h);
    expect(h.parks[0]).toMatchObject({ kind: 'done' });
    expect(h.calls).not.toContain('deleteRunVolume');
  });

  it('a Finish on a paused run rewrites the kept session to done and keeps it', async () => {
    const h = await working();
    await hitLimit();
    await parkedTimes(h);
    await expect(sendUpdate(finishRun)).resolves.toEqual({ accepted: true });
    await waitFor('rewritten', () => h.comments.at(-1)?.kind === 'finish');
    await settle();
    expect(h.parks.at(-1)).toMatchObject({ kind: 'done' });
    expect(h.calls).not.toContain('deleteRunVolume');
    expect(h.outcome).toBeUndefined();
    await expect(sendUpdate(finishRun)).rejects.toThrow('already finished');
    await resumeToSessionUp(h);
    expect(h.slotKinds.at(-1)).toBe('reopen');
  });

  it('a Finish on a paused run with a done keep time of 0 keeps nothing', async () => {
    const h = await working();
    await hitLimit();
    await parkedTimes(h);
    h.keepSeconds = undefined;
    await sendUpdate(finishRun);
    await expect(h.done).resolves.toEqual({ status: 'succeeded' });
    expect(h.calls).toContain('deleteRunVolume');
  });

  it('a kept run whose keep time is over cannot be resumed', async () => {
    const h = await working();
    await hitLimit();
    await parkedTimes(h);
    vi.setSystemTime(new Date(T0.getTime() + (KEEP + 1) * 1000));
    fireTimer(KEEP * 1000);
    await expect(h.done).resolves.toEqual({ status: 'expired' });
    await expect(sendUpdate(resumeRun)).rejects.toThrow('Only a paused run');
  });
});

describe('a network limit that cannot be set up', () => {
  const REASON = 'the network limit could not be set up';
  const OOM = { exitCode: 137, agentStarted: true, podReason: 'OOMKilled' } as const;
  const LOCK_FAILED = { exitCode: 84, agentStarted: false, networkFailed: true } as const;
  const refused = (activity = 'createRunSecretAndJob'): Error =>
    failedActivity(activity, REASON, 'NetworkLimitRefused');
  const paused = (h: Harness): number => h.comments.filter((c) => c.kind === 'paused').length;
  const starts = (h: Harness): number => h.createOpts.filter((o) => o?.resume).length;
  const releases = (): number => runtime.externalSignals.filter((s) => s.includes('releaseSlot')).length;

  /** The follower of every pod fails with the cluster's refusal. */
  function refuseInFollow(): void {
    runtime.activities.followPodLogs = () => Promise.reject(refused('followPodLogs'));
  }

  it.each([
    ['the start is refused', (h: Harness) => void (h.startCreateError = refused())],
    ['the follower is refused', () => refuseInFollow()],
  ])('a new run fails with the reason when %s', async (_name, arrange) => {
    const h = start();
    arrange(h);
    const outcome = await h.done;

    expect(outcome).toEqual({ status: 'failed', failureReason: REASON });
    expect(h.statuses.at(-1)).toMatchObject({ status: 'failed', failureReason: REASON });
    expect(releases()).toBe(1);
  });

  it('a new run whose first pod could not be locked fails with the reason and its Job is deleted', async () => {
    const h = start();
    await toRunning(h);
    h.pods[0]?.exit(LOCK_FAILED);

    await expect(h.done).resolves.toEqual({ status: 'failed', failureReason: REASON });
    expect(h.calls).toContain('deleteJob');
    expect(releases()).toBe(1);
  });

  it('a history without the patch keeps the old reason for a refused start', async () => {
    runtime.unpatched.add('network-start-refused');
    const h = start();
    h.startCreateError = refused();

    await expect(h.done).resolves.toMatchObject({ failureReason: `createRunSecretAndJob failed: ${REASON}` });
  });

  it('a history without the patch keeps the old reason for a refused resume', async () => {
    runtime.unpatched.add('network-start-refused');
    const h = start();
    await toParked(h, 'needs_input');
    h.resumeCreateError = refused();
    await sendUpdate(resumeRun);
    await waitFor('restoreParked', () => h.restores.length === 1);

    expect(h.restores[0]?.reason).toBe('the pod could not start');
  });

  it.each([
    ['a person Resume', 'needs_input', () => sendUpdate(resumeRun)],
    ['a ticket reply', 'needs_input', () => sendUpdate(replyRun, { text: 'yes', commentId: 'c1', login: 'octo' })],
    ['a reopen', 'done', () => sendUpdate(resumeRun)],
  ] as const)('refused %s is put back as %s with the reason', async (_name, kind, act) => {
    const h = start();
    await toParked(h, kind);
    h.resumeCreateError = refused();
    await act();
    await waitFor('restoreParked', () => h.restores.length === 1);
    await waitFor('parked again', () => phase() === 'parked');
    await settle();

    expect(h.restores).toEqual([expect.objectContaining({ kind, reason: REASON })]);
    expect(starts(h)).toBe(1);
    expect(h.outcome).toBeUndefined();
  });

  it('a refused automatic resume is not tried again', async () => {
    const h = start({ autoResumeMax: 3 });
    await toRunning(h);
    h.resumeCreateError = refused();
    h.pods[0]?.exit(OOM);
    await waitFor('paused comment', () => paused(h) === 1);
    await settle();

    expect(starts(h)).toBe(1);
    expect(h.autoResumes.map((r) => r.event)).toEqual(['resume']);
    expect(h.restores).toEqual([expect.objectContaining({ reason: REASON })]);
    expect(pendingTimers()).not.toContain(60_000);
  });

  it('a refused requeue is not tried again and gives its yield back', async () => {
    const h = await overRun({ autoResumeMax: 3 });
    h.resumeCreateError = refused();
    sendSignal(yieldSlot);
    await waitFor('paused comment', () => paused(h) === 1);
    await settle();

    expect(starts(h)).toBe(1);
    expect(h.autoResumes).toEqual([]);
    expect(runtime.externalSignals.filter((s) => s.startsWith('resource-gate:yieldSettled'))).toHaveLength(1);
    expect(releases()).toBe(2);
    expect(pendingTimers()).not.toContain(60_000);
  });

  it('a resumed pod refused by the follower puts the run back with the reason', async () => {
    const h = start();
    await toParked(h, 'needs_input');
    refuseInFollow();
    await sendUpdate(resumeRun);
    await waitFor('restoreParked', () => h.restores.length === 1);

    expect(h.restores[0]?.reason).toBe(REASON);
  });

  it('a failure inside the pod is tried again, and the last try says it was the network', async () => {
    const h = start({ autoResumeMax: 2 });
    await toRunning(h);
    h.pods[0]?.exit(OOM);
    await waitFor('first try', () => h.pods.length === 2);
    h.pods[1]?.exit(LOCK_FAILED);
    await waitFor('retry timer', () => pendingTimers().includes(60_000));
    fireTimer(60_000);
    await waitFor('second try', () => h.pods.length === 3);
    h.pods[2]?.exit(LOCK_FAILED);
    await waitFor('gave up', () => paused(h) === 1);

    expect(h.restores.map((r) => r.reason)).toEqual([REASON, REASON]);
    expect(h.autoResumes.map((r) => r.event)).toEqual(['resume', 'resume', 'gave_up']);
  });
});
