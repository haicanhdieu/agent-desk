import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { createLocalTestEnv, createTimeSkippingTestEnv } from './temporal-env';
import { Worker } from '@temporalio/worker';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { WorkflowNotFoundError, type WorkflowHandle } from '@temporalio/client';
import {
  QUERY,
  TASK_QUEUE,
  WORKFLOW,
  resourceGateWorkflowId,
  runWorkflowId,
  type ResumeNoteInput,
} from '@agentdesk/core';
import type { RunStatus } from '@agentdesk/contracts';
import { cancel, type ResourceGateState, type RunState } from '../../src/workflows/signals';
import {
  type CommentKind,
  type FinishDetails,
  type FollowPodLogsResult,
  type RecordAutoResumeInput,
  type RunActivities,
  type RunContext,
} from '../../src/activities/run.activities';
import type { BrokerHealthActivities } from '../../src/activities/broker-health.activity';
import type { SetRunStatusInput } from '../../src/activities/run-status.activity';
import { requestProjectSlot, requestSlot } from '../../src/activities/slot.activity';

// Time-skipping cannot skip while an activity is in flight, and `followPodLogs` is in flight for most of a run. The
// timer tests therefore run on real time with short `timeoutSeconds` / `idleEndSeconds` supplied by `loadRun`.

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
  settled: boolean;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const d: Deferred<T> = {
    promise,
    settled: false,
    resolve: (v) => {
      d.settled = true;
      resolve(v);
    },
    reject: (e) => {
      d.settled = true;
      reject(e);
    },
  };
  promise.catch(() => undefined);
  return d;
}

export interface Script {
  ctx: RunContext;
  calls: string[];
  statuses: SetRunStatusInput[];
  comments: { kind: CommentKind; details?: FinishDetails }[];
  /** Settles `followPodLogs`. */
  logs: Deferred<FollowPodLogsResult>;
  /** The next N requestSlot attempts reach the gate and then throw, as when its answer cannot be read. */
  slotFailures?: number;
  /** When set, the next requestSlot attempt waits for it; rejecting it fails that attempt. */
  slotHold?: Deferred<void>;
  /** followPodLogs writes `running` (as the real one does on the first log line). */
  firstLine: boolean;
  /** endSession makes the pod exit with code 0 (as the runner entrypoint does). */
  endSessionExits: boolean;
  logsStarted: Deferred<void>;
  logsCancelled: boolean;
  jobCalled: Deferred<void>;
  /** When set, createRunSecretAndJob waits for it (or for cancellation). */
  jobHold?: Deferred<void>;
  /** When set, createRunSecretAndJob waits for it and does not see a cancel; rejecting it fails the try. */
  jobFailHold?: Deferred<void>;
  /** What the mock "wrote" into the run Secret. */
  secretData?: Record<string, string>;
  /** When set, createRunSecretAndJob ignores cancellation and lands after this many ms (records 'create:done'). */
  createLandsAfterMs?: number;
  /** When set, postComment('start') ignores cancellation and lands after this many ms. */
  startCommentLandsAfterMs?: number;
  endSessionAt?: number;
  endSessionCalled: Deferred<void>;
  /** When set, the first loadRun waits for it (or for cancellation); later calls return at once. */
  loadHold?: Deferred<void>;
  /** When set, the next workflow-written `running` status blocks on it (then the hold is cleared). */
  holdNextRunning?: Deferred<void>;
  /** The first N refreshWorkspaceToken attempts throw a retryable error (the activity retry policy retries them). */
  refreshFailFirst?: number;
  /** Every refreshWorkspaceToken attempt throws a non-retryable error. */
  refreshFailsForGood?: boolean;
  /** While true, every refreshWorkspaceToken attempt throws a non-retryable ProviderReauthRequired (the connection needs a reconnect). Set it to false to stand for the reconnect. */
  refreshNeedsReconnect?: boolean;
  /** While true, every refreshWorkspaceToken attempt throws a non-retryable OrgSuspended (the organization was suspended while the pod ran). */
  refreshOrgSuspended?: boolean;
  /** createRunSecretAndJob reports that the run keeps an agent sign-in alive. */
  keepsSignIn?: boolean;
  /** Every refreshAgentSignIn attempt throws the non-retryable AgentSignInReauth. */
  signInNeedsReauth?: boolean;
  /** How long parkRun says the session is kept (seconds from `at`); unset means nothing is kept (null expiry). */
  parkKeepSeconds?: number;
  /** What createRunSecretAndJob and refreshWorkspaceToken report as the next refresh delay (seconds). */
  plannedRefreshSeconds?: number;
  /** The options of every createRunSecretAndJob call, in order (undefined for the first pod). */
  createOpts: ({ resume?: boolean; deadlineSeconds?: number; note?: ResumeNoteInput } | undefined)[];
  /** The options of every followPodLogs call, in order. */
  followOpts: ({ resume?: boolean } | undefined)[];
  /** Settles the current resumed pod's `followPodLogs` (a fresh one per resume). */
  resumeLogs: Deferred<FollowPodLogsResult>;
  /** The resumed pod's followPodLogs has started. */
  resumeFollowStarted: Deferred<void>;
  /** When set, a resumed pod's followPodLogs returns this at once. */
  resumeResult?: FollowPodLogsResult;
  /** When set, the first start's createRunSecretAndJob throws a non-retryable failure with this message and type. */
  firstCreateFailure?: { message: string; type: string };
  /** When set, a resumed pod's createRunSecretAndJob throws a non-retryable failure of this type. */
  resumeCreateFailure?: string;
  /** The message of that failure (default: the missing-credential text). */
  resumeCreateMessage?: string;
  /** The first N followPodLogs attempts throw a retryable cluster error (`fetch failed`). */
  followFailFirst?: number;
  /** Every followPodLogs attempt throws a non-retryable ClusterPermanentError. */
  followPermanent?: boolean;
  /** The next N deleteJob attempts throw a retryable cluster error. */
  deleteJobFailFirst?: number;
  /** Every deleteJob attempt throws a non-retryable ClusterPermanentError (a 403 from the cluster). */
  deleteJobPermanent?: boolean;
  /** The next N endSession attempts throw a retryable cluster error. */
  endSessionFailFirst?: number;
  /** The first N resumed createRunSecretAndJob calls throw a non-retryable start failure (the pod could not start). */
  resumeCreateFailFirst?: number;
  /** Every resumed createRunSecretAndJob attempt throws a retryable cluster error. */
  resumeCreateFailsRetryable?: boolean;
  /** What endSession resolves: the current pod's logs. */
  currentLogs?: Deferred<FollowPodLogsResult>;
  /** The input of every recordAutoResume call, in order. */
  autoResumes: RecordAutoResumeInput[];
  /** The input of every setIdleDeadline call, in order. */
  idleDeadlines: { idleEndsAt: string | null; extensionsUsed: number }[];
  /** The input of every extendTimeLimit call, in order. */
  timeLimitExtensions: { limits: number }[];
  /** extendTimeLimit answers true (the project's Auto requeue is on). */
  autoRequeue?: boolean;
  /** extendTimeLimit fails this many times with a transient error before it answers. */
  extendFailFirst?: number;
  /** The input of every recordAutoRequeue call, in order. */
  autoRequeues: { at: string }[];
  /** The login of every recordTicketReply call, in order. */
  ticketReplies: { login: string }[];
  /** The inputs of every restoreParked call. */
  restores: { kind: string; sessionExpiresAt: string; reason: string }[];
  /** The expiry the latest parkRun reported. */
  lastExpiry?: string;
  /** The pause reason of every parkRun call, in order. */
  parkReasons: string[];
  /** The `closed` of every parkRun call (undefined when absent), in order. */
  parkClosed: (string | undefined)[];
  /** The `keepUntil` of every parkRun call (undefined when absent), in order. */
  parkKeepUntils: (string | undefined)[];
  /** The expiry every parkRun call reported, in order. */
  parkExpiries: (string | null)[];
  /** The input of every recordEndingDeadline call (without the timestamp). */
  endingDeadlines: { scrollbackSaved: boolean }[];
  /** Runs inside deleteJob, before it returns (stands in for the pod dying while the Job is being deleted). */
  onDeleteJob?: () => Promise<void>;
  /** When set, recordEndingDeadline throws a non-retryable failure. */
  recordEndingDeadlineFails?: boolean;
  /** Runs inside recordEndingDeadline, before it returns (a slow event write). */
  onRecordEndingDeadline?: () => Promise<void>;
}

export const scripts = new Map<string, Script>();
export let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
export const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}-history.json`, import.meta.url));

/**
 * Replays the history of a finished run (and, with UPDATE_REPLAY_FIXTURES=1, writes it as the `name` fixture). Called by
 * the case that ran it, so that no case depends on another one having run.
 */
export async function replayHistory(name: string, h: WorkflowHandle): Promise<void> {
  const history = await h.fetchHistory();
  await Worker.runReplayHistory({ workflowsPath }, history, h.workflowId);
  if (process.env.UPDATE_REPLAY_FIXTURES === '1') {
    // Worker identities are "pid@hostname": keep machine names out of the repo.
    const json = historyToJSON(history).replace(/"identity": "[^"]*"/g, '"identity": "replay-fixture"');
    await writeFile(fixture(name), json + '\n');
  }
}
export const TOKEN = 'test-token-must-not-leak';
export const workflowsPath = fileURLToPath(new URL('../../src/workflows/index.ts', import.meta.url));

export function script(runId: string): Script {
  const s = scripts.get(runId);
  if (!s) throw new Error(`no script for ${runId}`);
  return s;
}

/** Waits for the promise or for the activity to be cancelled, heartbeating so cancellation is delivered. */
export async function untilSettledOrCancelled<T>(p: Promise<T>, onCancel: () => void): Promise<T> {
  const c = Context.current();
  const hb = setInterval(() => c.heartbeat(), 100);
  try {
    return await Promise.race([p, c.cancelled]);
  } catch (err) {
    if (err instanceof CancelledFailure) onCancel();
    throw err;
  } finally {
    clearInterval(hb);
  }
}

export function activities(): RunActivities & BrokerHealthActivities {
  return {
    // The broker is off in these runs: always healthy, like the real activity.
    async checkBrokerHealth() {
      return { healthy: true };
    },
    async loadRun(_orgId, runId) {
      const s = script(runId);
      const first = count(s, 'loadRun') === 0;
      s.calls.push('loadRun');
      if (first && s.loadHold)
        await untilSettledOrCancelled(s.loadHold.promise, () => s.calls.push('loadRun:cancelled'));
      return s.ctx;
    },
    async requestSlot(input) {
      const s = script(input.runId);
      s.calls.push('requestSlot');
      // Like the real activity: a request with a `vector` goes to the resource gate, an older one to its project gate.
      const result = await ('vector' in input
        ? requestSlot(env.client.workflow, input)
        : requestProjectSlot(env.client.workflow, input));
      if (s.slotHold) {
        const hold = s.slotHold;
        s.slotHold = undefined;
        await hold.promise;
      }
      // The request reached the gate and the answer could not be read, so the gate holds the run while the try fails.
      if (s.slotFailures) {
        s.slotFailures -= 1;
        throw new Error('resource gate did not settle');
      }
      return result;
    },
    async setRunStatus(input) {
      const s = script(input.runId);
      if (input.status === 'running' && s.holdNextRunning) {
        const hold = s.holdNextRunning;
        s.holdNextRunning = undefined;
        await hold.promise;
      }
      s.statuses.push(input);
      return { seq: s.statuses.length };
    },
    async refreshWorkspaceToken(ctx) {
      const s = script(ctx.runId);
      s.calls.push('refreshWorkspaceToken');
      if (s.refreshFailsForGood) throw ApplicationFailure.nonRetryable('the run Secret is gone');
      if (s.refreshOrgSuspended) throw ApplicationFailure.nonRetryable('the organization is suspended', 'OrgSuspended');
      if (s.refreshNeedsReconnect) {
        throw ApplicationFailure.nonRetryable('the connection needs to be reconnected', 'ProviderReauthRequired');
      }
      if (s.refreshFailFirst !== undefined && count(s, 'refreshWorkspaceToken') <= s.refreshFailFirst) {
        throw new Error('transient');
      }
      s.calls.push('refreshWorkspaceToken:ok');
      return s.plannedRefreshSeconds === undefined ? undefined : { nextRefreshSeconds: s.plannedRefreshSeconds };
    },
    async refreshAgentSignIn(ctx) {
      const s = script(ctx.runId);
      s.calls.push('refreshAgentSignIn');
      if (s.signInNeedsReauth) throw ApplicationFailure.nonRetryable('set it again', 'AgentSignInReauth');
      return {};
    },
    async createRunSecretAndJob(ctx, opts) {
      const s = script(ctx.runId);
      s.calls.push('createRunSecretAndJob');
      s.createOpts.push(opts);
      if (!opts?.resume && s.firstCreateFailure) {
        throw ApplicationFailure.nonRetryable(s.firstCreateFailure.message, s.firstCreateFailure.type);
      }
      if (opts?.resume && s.resumeCreateFailsRetryable) throw new Error('fetch failed');
      if (opts?.resume && s.resumeCreateFailFirst !== undefined) {
        const resumed = s.createOpts.filter((o) => o?.resume).length;
        if (resumed <= s.resumeCreateFailFirst) throw ApplicationFailure.nonRetryable('quota exceeded', 'StartFailed');
      }
      if (opts?.resume && s.resumeCreateFailure !== undefined) {
        throw ApplicationFailure.nonRetryable(
          s.resumeCreateMessage ?? 'the agent or its credential is missing',
          s.resumeCreateFailure,
        );
      }
      // Stands in for the real mint: the token is used here (written to the run Secret) and never returned.
      s.secretData = { REPO_CLONE_URL: `https://x-access-token:${TOKEN}@example.test/repo.git` };
      s.jobCalled.resolve();
      if (s.jobFailHold) await s.jobFailHold.promise;
      if (s.createLandsAfterMs !== undefined) {
        await sleepReal(s.createLandsAfterMs);
        s.calls.push('create:done');
      }
      if (s.jobHold)
        await untilSettledOrCancelled(s.jobHold.promise, () => s.calls.push('createRunSecretAndJob:cancelled'));
      const plan = s.plannedRefreshSeconds === undefined ? undefined : { nextRefreshSeconds: s.plannedRefreshSeconds };
      return s.keepsSignIn ? { ...plan, agentSignIn: {} } : plan;
    },
    async postComment(ctx, kind, details) {
      const s = script(ctx.runId);
      s.calls.push(`postComment:${kind}`);
      if (kind === 'start' && s.startCommentLandsAfterMs !== undefined) {
        await sleepReal(s.startCommentLandsAfterMs);
        s.calls.push('postComment:start:done');
      }
      s.comments.push(details ? { kind, details } : { kind });
    },
    async followPodLogs(ctx, opts) {
      const s = script(ctx.runId);
      s.calls.push('followPodLogs');
      s.followOpts.push(opts);
      if (s.followPermanent) throw ApplicationFailure.nonRetryable('the cluster refused us', 'ClusterPermanentError');
      if (s.followFailFirst !== undefined && count(s, 'followPodLogs') <= s.followFailFirst) {
        throw new Error('fetch failed');
      }
      if (opts?.resume) {
        s.resumeFollowStarted.resolve();
        if (s.resumeResult) return s.resumeResult;
        s.resumeLogs = deferred();
        s.currentLogs = s.resumeLogs;
        return untilSettledOrCancelled(s.resumeLogs.promise, () => {
          s.logsCancelled = true;
        });
      }
      if (s.firstLine)
        s.statuses.push({ orgId: ctx.orgId, runId: ctx.runId, status: 'running', at: new Date().toISOString() });
      s.logsStarted.resolve();
      return untilSettledOrCancelled(s.logs.promise, () => {
        s.logsCancelled = true;
      });
    },
    async endSession(ctx) {
      const s = script(ctx.runId);
      s.calls.push('endSession');
      if (s.endSessionFailFirst) {
        s.endSessionFailFirst -= 1;
        throw new Error('fetch failed');
      }
      s.endSessionAt = Date.now();
      s.endSessionCalled.resolve();
      if (s.endSessionExits) (s.currentLogs ?? s.logs).resolve({ exitCode: 0 });
    },
    async deleteJob(ctx) {
      const s = script(ctx.runId);
      s.calls.push('deleteJob');
      if (s.deleteJobPermanent) throw ApplicationFailure.nonRetryable('cluster refused', 'ClusterPermanentError');
      if (s.deleteJobFailFirst) {
        s.deleteJobFailFirst -= 1;
        throw new Error('fetch failed');
      }
      await s.onDeleteJob?.();
    },
    async recordEndingDeadline(ctx, input) {
      const s = script(ctx.runId);
      s.calls.push('recordEndingDeadline');
      await s.onRecordEndingDeadline?.();
      if (s.recordEndingDeadlineFails) throw ApplicationFailure.nonRetryable('run not found');
      s.endingDeadlines.push({ scrollbackSaved: input.scrollbackSaved });
    },
    async ensureJobGone(ctx) {
      script(ctx.runId).calls.push('ensureJobGone');
    },
    async deleteRunVolume(ctx) {
      script(ctx.runId).calls.push('deleteRunVolume');
    },
    async parkRun(ctx, input) {
      const s = script(ctx.runId);
      s.calls.push(`parkRun:${input.kind}`);
      s.parkReasons.push(input.reason ?? 'idle_timeout');
      s.parkKeepUntils.push(input.keepUntil);
      s.parkClosed.push(input.closed);
      // Like the real activity, the expiry counts from the workflow's own `at`, so time skipping cannot make it stale.
      const fresh =
        s.parkKeepSeconds === undefined
          ? null
          : new Date(Date.parse(input.at) + s.parkKeepSeconds * 1000).toISOString();
      // Like the real activity: a `keepUntil` later than `at` is kept, whatever the retention would give.
      const sessionExpiresAt =
        fresh !== null && input.keepUntil !== undefined && Date.parse(input.keepUntil) > Date.parse(input.at)
          ? input.keepUntil
          : fresh;
      s.parkExpiries.push(sessionExpiresAt);
      if (sessionExpiresAt !== null) s.lastExpiry = sessionExpiresAt;
      return { status: input.kind === 'done' ? 'succeeded' : 'paused', sessionExpiresAt };
    },
    async endKeptSession(ctx, reason) {
      script(ctx.runId).calls.push(`endKeptSession:${reason}`);
    },
    async recordAutoResume(ctx, input) {
      const s = script(ctx.runId);
      s.calls.push('recordAutoResume');
      s.autoResumes.push(input);
    },
    async setIdleDeadline(ctx, input) {
      script(ctx.runId).idleDeadlines.push(input);
    },
    async extendTimeLimit(ctx, input) {
      const s = script(ctx.runId);
      s.timeLimitExtensions.push(input);
      if (s.timeLimitExtensions.length <= (s.extendFailFirst ?? 0)) {
        throw ApplicationFailure.retryable('the cluster API is not answering');
      }
      return { extended: s.autoRequeue === true };
    },
    async recordAutoRequeue(ctx, input) {
      script(ctx.runId).autoRequeues.push(input);
    },
    async recordTicketReply(ctx, input) {
      const s = script(ctx.runId);
      s.calls.push('recordTicketReply');
      s.ticketReplies.push({ login: input.login });
    },
    async restoreParked(ctx, input) {
      const s = script(ctx.runId);
      s.calls.push('restoreParked');
      s.restores.push({ kind: input.kind, sessionExpiresAt: input.sessionExpiresAt, reason: input.reason });
    },
  };
}

export function newRun(
  over: Partial<RunContext> = {},
  opts: Partial<Pick<Script, 'firstLine' | 'endSessionExits'>> = {},
) {
  const runId = randomUUID();
  const ctx: RunContext = {
    orgId: randomUUID(),
    runId,
    projectId: randomUUID(),
    agentId: randomUUID(),
    status: 'queued',
    timeoutSeconds: 1800,
    maxConcurrentRuns: 2,
    // Ample limits (the gate is real here); a test that needs the gate to say no passes its own `allocation`.
    allocation: {
      project: null,
      org: { cpu: { guaranteed: 0, maximum: 64000 }, memory: { guaranteed: 0, maximum: 131072 } },
      pool: { cpuMillicores: 64000, memoryMiB: 131072 },
      runner: { cpuMillicores: 500, memoryMiB: 1024 },
    },
    ...over,
  };
  const s: Script = {
    ctx,
    calls: [],
    statuses: [],
    comments: [],
    logs: deferred(),
    firstLine: opts.firstLine ?? true,
    endSessionExits: opts.endSessionExits ?? true,
    logsStarted: deferred(),
    logsCancelled: false,
    jobCalled: deferred(),
    endSessionCalled: deferred(),
    createOpts: [],
    followOpts: [],
    resumeLogs: deferred(),
    resumeFollowStarted: deferred(),
    restores: [],
    autoResumes: [],
    ticketReplies: [],
    idleDeadlines: [],
    timeLimitExtensions: [],
    autoRequeues: [],
    endingDeadlines: [],
    parkReasons: [],
    parkKeepUntils: [],
    parkClosed: [],
    parkExpiries: [],
  };
  scripts.set(runId, s);
  return s;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Waits until a gate that has run out of time is closed. With no run left, the test server skips to the next thing due,
 * which is the end of the gate's own 10-year limit, and closes the gate a moment after the clock has moved. A slot
 * request that lands in that moment is lost with it, and its run waits for a grant for good. Nothing in production skips
 * time, and the gate has no limit there.
 */
async function expiredGateClosed(): Promise<void> {
  await waitFor(async () => {
    try {
      const gate = await env.client.workflow.getHandle(resourceGateWorkflowId).describe();
      // The clock stands still between tests, so a gate far from its limit stays far from it.
      return gate.status.name !== 'RUNNING' || (await env.currentTimeMs()) - gate.startTime.getTime() < 365 * DAY_MS;
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) return true;
      throw err;
    }
  }, 'the expired gate to close');
}

export async function start(s: Script): Promise<WorkflowHandle> {
  await expiredGateClosed();
  return env.client.workflow.start(WORKFLOW.run, {
    taskQueue: TASK_QUEUE,
    workflowId: runWorkflowId(s.ctx.runId),
    args: [{ orgId: s.ctx.orgId, runId: s.ctx.runId }],
  });
}

export const statuses = (s: Script): RunStatus[] => s.statuses.map((x) => x.status);
export const count = (s: Script, call: string): number => s.calls.filter((c) => c === call).length;
export const state = (h: WorkflowHandle) => h.query<RunState>(QUERY.runState);
export const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Completed workflow tasks (proto EventType 7) whose scheduled event (5) is a first attempt; a missing attempt, or a
// scheduled event outside the list, counts as the first so the count errs on the strict side. Retried rounds (attempt
// above 1) are left out. Pure, so the history-cost test below can be checked on synthetic event lists.
export interface TaskEvent {
  eventId?: { toString(): string } | number | null;
  eventType?: number | null;
  workflowTaskScheduledEventAttributes?: { attempt?: number | null } | null;
  workflowTaskCompletedEventAttributes?: { scheduledEventId?: { toString(): string } | number | null } | null;
}
export function firstAttemptCompletedTasks(events: readonly TaskEvent[]): number {
  const retried = new Set(
    events
      .filter((e) => e.eventType === 5 && (e.workflowTaskScheduledEventAttributes?.attempt ?? 1) > 1)
      .map((e) => String(e.eventId)),
  );
  return events.filter(
    (e) => e.eventType === 7 && !retried.has(String(e.workflowTaskCompletedEventAttributes?.scheduledEventId)),
  ).length;
}

export async function waitFor(pred: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await pred()) return;
    await sleepReal(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function waitPhase(h: WorkflowHandle, phase: RunState['phase']): Promise<void> {
  await waitFor(async () => (await state(h)).phase === phase, `phase ${phase}`);
}

/**
 * Waits until the run has nothing under way but its log follower: no workflow task due and no other activity open.
 * A mock records its call before the server hears that the activity ended, so `count` and `statuses` alone run ahead.
 * Both are read from one history, so nothing can start between the two looks.
 */
async function settled(h: WorkflowHandle): Promise<void> {
  await waitFor(async () => {
    const open = new Map<string, string>();
    let taskDue = false;
    for (const e of (await h.fetchHistory()).events ?? []) {
      if (e.workflowTaskScheduledEventAttributes) taskDue = true;
      if (e.workflowTaskCompletedEventAttributes) taskDue = false;
      const scheduled = e.activityTaskScheduledEventAttributes;
      if (scheduled) open.set(String(e.eventId), scheduled.activityType?.name ?? '');
      const ended =
        e.activityTaskCompletedEventAttributes ??
        e.activityTaskFailedEventAttributes ??
        e.activityTaskTimedOutEventAttributes ??
        e.activityTaskCanceledEventAttributes;
      if (ended) open.delete(String(ended.scheduledEventId));
    }
    return !taskDue && [...open.values()].every((name) => name === 'followPodLogs');
  }, 'the run to settle');
}

/**
 * Cancels a run that has settled. The test server never recovers a run whose cancel meets an activity that is just
 * ending: it refuses the workflow task ("ACTIVITY_UNKNOWN") and the test hangs until its timeout. A real server hands
 * the workflow the end of the activity and goes on. A test about a cancel that meets a held activity signals itself.
 */
export async function cancelRun(h: WorkflowHandle): Promise<void> {
  await settled(h);
  await h.signal(cancel);
}

/** The gate holds no trace of the run (released, or never queued). */
export async function gateForgot(s: Script): Promise<void> {
  const gate = env.client.workflow.getHandle(resourceGateWorkflowId);
  await waitFor(async () => {
    const g = await gate.query<ResourceGateState>(QUERY.gateState);
    return g.settled && !g.leases.includes(s.ctx.runId) && !g.queue.some((q) => q.runId === s.ctx.runId);
  }, 'gate release');
}

/** An allocation whose project maximum fits `runs` runs of the default runner size (the org and pool stay ample). */
export function projectFits(runs: number): RunContext['allocation'] {
  const runner = { cpuMillicores: 500, memoryMiB: 1024 };
  return {
    project: {
      cpu: { guaranteed: 0, maximum: runs * runner.cpuMillicores },
      memory: { guaranteed: 0, maximum: runs * runner.memoryMiB },
    },
    org: { cpu: { guaranteed: 0, maximum: 64000 }, memory: { guaranteed: 0, maximum: 131072 } },
    pool: { cpuMillicores: 64000, memoryMiB: 131072 },
    runner,
  };
}

export function expectFinishOnce(s: Script): FinishDetails | undefined {
  expect(count(s, 'postComment:finish')).toBe(1);
  return s.comments.find((c) => c.kind === 'finish')?.details;
}

/**
 * Polls while letting the test server skip time: the retry backoff (1, 2, 4, 8, 16 s) is a server timer, and
 * real waiting would pass the 60 s test timeout. While the log follower is still in flight the server cannot skip,
 * so a test that needs the whole 31 s of backoff in real time sets its own, longer timeout.
 */
export async function skipUntil(pred: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await pred()) return;
    await env.sleep(2_000);
    await sleepReal(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
export const waitParked = (h: WorkflowHandle) =>
  skipUntil(async () => (await state(h)).phase === 'parked', 'phase parked');

export const startHarness = (): Promise<void> => startOn(createTimeSkippingTestEnv);
/** On the local dev server, for a case the time-skipping server cannot run. It runs on real time. */
export const startDevServerHarness = (): Promise<void> => startOn(createLocalTestEnv);

async function startOn(createEnv: () => Promise<TestWorkflowEnvironment>): Promise<void> {
  env = await createEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    // The real gate runs here; a fresh one asks to rebuild its leases, and this harness has no database.
    activities: { ...activities(), restoreGateState: async (): Promise<void> => undefined },
    // Heartbeats are throttled to 0.8 × heartbeatTimeout (48 s) by default; cancellation rides on them.
    maxHeartbeatThrottleInterval: 200,
    defaultHeartbeatThrottleInterval: 200,
  });
  running = worker.run();
}

export async function stopHarness(): Promise<void> {
  worker.shutdown();
  await running;
  await env.teardown();
}
