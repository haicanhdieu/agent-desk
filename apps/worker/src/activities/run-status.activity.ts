import { ApplicationFailure } from '@temporalio/activity';
import { and, eq, sql } from 'drizzle-orm';
import {
  FINAL_RUN_STATUSES,
  RunStatus,
  toAgentNote,
  type ResourceVector,
  type WaitingOn,
  type WaitReason,
} from '@agentdesk/contracts';
import { notifyRunStatus, runActivity, runActivityState, runs, withOrg, type Db, type Tx } from '@agentdesk/db';
import { appendRunEvent, currentSeq } from './run-events';

const isFinal = (s: string): boolean => (FINAL_RUN_STATUSES as readonly string[]).includes(s);
/** Statuses in which a run holds its resources at the gate. */
export const HOLDING_STATUSES: readonly string[] = ['starting', 'running', 'idle', 'done'];

export interface SetRunStatusInput {
  orgId: string;
  runId: string;
  status: RunStatus;
  exitCode?: number;
  failureReason?: string;
  /** Written with the final status: `setup` (workspace setup failed), `agent` (the agent exited non-zero); else null. */
  failureStage?: 'setup' | 'agent';
  /** Written with the final status: a structured failure kind (`no_credential`); else null. */
  failureCode?: 'no_credential' | 'run_exceeds_allocation';
  /**
   * What the run holds at the gate. Written with `starting`, `running`, `idle` and `done` (a holding status without it
   * keeps what is held); `paused` and every final status clear it. Never written for another status.
   */
  reserved?: ResourceVector;
  /** Why a `queued` run waits (a code only). Written only with `queued`; every other status clears it. */
  waitReason?: WaitReason | null;
  /** Why a `running` run is not busy with the agent itself. Written only with `running`; else cleared. */
  waitingOn?: WaitingOn | null;
  /** Agent's note, already redacted. Written only with `idle` or `done` (collapsed to one line, capped); else cleared. */
  agentNote?: string | null;
  /** Set or clear the kept session. `{ expiresAt }` sets session_expires_at and paused_at = at; `null` clears session_expires_at. Absent leaves both alone. */
  session?: { expiresAt: string } | null;
  /** Leave agent_note as it is (used for paused, and for the statuses of a resume). */
  keepAgentNote?: boolean;
  /** Allow leaving `succeeded` when the row has session_expires_at in the future at `at` (re-open). */
  reopen?: boolean;
  /**
   * `true` with `reopen`: the reopen sets `reopened_at` (the run stays a succeeded run with its session open, ADR 0108).
   * `false`: clears it (the run was saved again). Absent leaves it alone.
   */
  reopened?: boolean;
  /** The status puts a parked run back after a resume or reopen failed: a pod still `starting` never ran and is not counted. */
  restored?: boolean;
  /** ISO timestamp of the transition. */
  at: string;
}

export interface SetRunStatusResult {
  seq: number;
}

/**
 * The only writer of `runs.status` after insert. One transaction: lock the run row, update it, append a `status`
 * run_event with the next per-run seq, and queue the NOTIFY. A transition out of a final status is a no-op, except
 * re-opening a `succeeded` run that still has a kept session (`reopen`).
 */
export async function setRunStatus(db: Db, input: SetRunStatusInput): Promise<SetRunStatusResult> {
  const { seq } = await withOrg(db, input.orgId, (tx) => setRunStatusTx(tx, input));
  return { seq };
}

export interface SetRunStatusTxOptions {
  /** Write only when the current status is one of these (checked under the row lock); otherwise a no-op. */
  onlyFrom?: readonly RunStatus[];
}

/**
 * A parked or finished run has no live work: cancel its `running` activity items in the caller's transaction. The
 * `run_activity_state` row is the writer lock and rev counter; no row means the run never reported activity.
 */
async function closeRunningActivity(tx: Tx, runId: string, at: Date): Promise<void> {
  const [state] = await tx
    .select({ rev: runActivityState.rev })
    .from(runActivityState)
    .where(eq(runActivityState.runId, runId))
    .for('update');
  if (!state) return;
  const closed = await tx
    .update(runActivity)
    .set({ status: 'cancelled', endedAt: at, rev: state.rev + 1, updatedAt: at })
    .where(and(eq(runActivity.runId, runId), eq(runActivity.status, 'running')))
    .returning({ itemId: runActivity.itemId });
  if (closed.length > 0) {
    await tx
      .update(runActivityState)
      .set({ rev: sql`${runActivityState.rev} + 1` })
      .where(eq(runActivityState.runId, runId));
  }
}

/**
 * `setRunStatus` inside an existing `withOrg` transaction, so a caller can make the status change atomic with its own
 * writes. `changed` is false when nothing was written (final status, or `onlyFrom` did not match); `previous` is the
 * status found under the lock.
 */
export async function setRunStatusTx(
  tx: Tx,
  input: SetRunStatusInput,
  opts: SetRunStatusTxOptions = {},
): Promise<SetRunStatusResult & { changed: boolean; previous: RunStatus }> {
  const { orgId, runId } = input;
  const parsed = RunStatus.safeParse(input.status);
  if (!parsed.success) throw ApplicationFailure.nonRetryable(`unknown run status: ${String(input.status)}`);
  const status = parsed.data;
  const at = new Date(input.at);
  if (Number.isNaN(at.getTime())) throw ApplicationFailure.nonRetryable('setRunStatus: invalid timestamp');

  let sessionExpiresAt: Date | null | undefined;
  if (input.session) {
    sessionExpiresAt = new Date(input.session.expiresAt);
    if (Number.isNaN(sessionExpiresAt.getTime())) {
      throw ApplicationFailure.nonRetryable('setRunStatus: invalid session expiry');
    }
  } else if (input.session === null) {
    sessionExpiresAt = null;
  }

  const [run] = await tx
    .select({
      status: runs.status,
      startedAt: runs.startedAt,
      agentNote: runs.agentNote,
      pausedAt: runs.pausedAt,
      podStartedAt: runs.podStartedAt,
      podSeconds: runs.podSeconds,
      sessionExpiresAt: runs.sessionExpiresAt,
      reopenedAt: runs.reopenedAt,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run) throw ApplicationFailure.nonRetryable('setRunStatus: run not found');
  const previous = RunStatus.parse(run.status);
  const reopening =
    input.reopen === true &&
    previous === 'succeeded' &&
    status === 'queued' &&
    run.sessionExpiresAt !== null &&
    run.sessionExpiresAt.getTime() > at.getTime();
  if ((isFinal(previous) && !reopening) || (opts.onlyFrom && !opts.onlyFrom.includes(previous))) {
    return { seq: await currentSeq(tx, runId), changed: false, previous };
  }
  // Once a run succeeds its result is fixed: while its session is reopened only `succeeded` may be written as a final status.
  if (run.reopenedAt !== null && isFinal(status) && status !== 'succeeded') {
    return { seq: await currentSeq(tx, runId), changed: false, previous };
  }
  const setReopened = reopening && input.reopened === true;
  const clearReopened = input.reopened === false;
  const reopenedNow = setReopened ? at : clearReopened ? null : run.reopenedAt;

  const parked = status === 'idle' || status === 'done';
  const waitingOn = status === 'running' ? (input.waitingOn ?? null) : null;
  const agentNote = input.keepAgentNote
    ? run.agentNote
    : parked && input.agentNote != null
      ? toAgentNote(input.agentNote)
      : null;
  // A final status other than `succeeded` ends the kept session; `succeeded` keeps whatever is set or given.
  const endsSession = isFinal(status) && status !== 'succeeded';
  const newExpiry = endsSession ? null : sessionExpiresAt === undefined ? run.sessionExpiresAt : sessionExpiresAt;
  // paused_at means "the pod was last stopped by the idle timer". A session sets it; `session: null` on a live status
  // (the resume succeeded, the kept session is over) clears it. Everything else keeps it: queued/starting are written
  // mid-resume and a failed resume restores the parked run as it was, and finals keep it as history.
  const pausedAt = input.session ? at : input.session === null && !isFinal(status) ? null : run.pausedAt;

  const holding = HOLDING_STATUSES.includes(status);
  // Pod time (#641): a pod is up in a holding status. It starts when the run enters one and stops when it leaves, so the
  // time between pods (paused, queued for a resume) is in no counter.
  const podStopped = !holding && run.podStartedAt !== null;
  // A resume or reopen that fails while its pod is still `starting` restores the parked run (paused, or succeeded with
  // `restored`): that pod never ran, so it is in neither counter and the last run stays the pod before it.
  const neverRan = podStopped && previous === 'starting' && (status === 'paused' || input.restored === true);
  const podSecondsOfLast = podStopped
    ? Math.max(0, Math.floor((at.getTime() - (run.podStartedAt?.getTime() ?? at.getTime())) / 1000))
    : 0;
  const podTime = neverRan
    ? { podStartedAt: null }
    : podStopped
      ? { podStartedAt: null, podSeconds: run.podSeconds + podSecondsOfLast, lastPodSeconds: podSecondsOfLast }
      : holding && run.podStartedAt === null
        ? { podStartedAt: at }
        : {};
  const reservation =
    status === 'paused' || isFinal(status)
      ? { reservedCpuMillicores: null, reservedMemoryMib: null }
      : holding && input.reserved
        ? {
            reservedCpuMillicores: input.reserved.cpuMillicores,
            reservedMemoryMib: input.reserved.memoryMiB,
            // The size the run is given, kept after the reservation is cleared and shown on run detail (#554).
            runnerSize: { cpuMillicores: input.reserved.cpuMillicores, memoryMiB: input.reserved.memoryMiB },
          }
        : {};

  await tx
    .update(runs)
    .set({
      status,
      ...reservation,
      waitReason: status === 'queued' ? (input.waitReason ?? null) : null,
      ...(status === 'running' && run.startedAt === null ? { startedAt: at } : {}),
      ...(isFinal(status) ? { finishedAt: at } : {}),
      ...(reopening ? { finishedAt: null, exitCode: null } : {}),
      ...(setReopened ? { reopenedAt: at } : {}),
      ...(clearReopened ? { reopenedAt: null } : {}),
      pausedAt,
      ...podTime,
      ...(endsSession || sessionExpiresAt !== undefined ? { sessionExpiresAt: newExpiry } : {}),
      // The session end is over once the run is parked or final; `endSession` sets it again for the next one.
      ...(status === 'paused' || isFinal(status) ? { sessionEndingAt: null } : {}),
      // The resume made the run live again: the pause reason no longer applies. Finals keep it as history.
      ...(input.session === null && !isFinal(status) ? { pauseReason: null } : {}),
      // `paused` is parked: idle_since stays as the idle write left it.
      ...(status === 'paused' ? {} : { idleSince: parked ? at : null }),
      // Only a waiting or done run counts down to its idle end.
      ...(parked ? {} : { idleEndsAt: null }),
      waitingOn,
      agentNote,
      ...(input.exitCode !== undefined && !reopening ? { exitCode: input.exitCode } : {}),
      ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
      ...(input.failureStage !== undefined && isFinal(status) ? { failureStage: input.failureStage } : {}),
      ...(input.failureCode !== undefined && isFinal(status) ? { failureCode: input.failureCode } : {}),
    })
    .where(eq(runs.id, runId));
  if (status === 'paused' || isFinal(status)) await closeRunningActivity(tx, runId, at);
  const ev = await appendRunEvent(tx, orgId, {
    runId,
    type: 'status',
    payload: {
      status,
      exitCode: input.exitCode ?? null,
      failureReason: input.failureReason ?? null,
      waitingOn,
      agentNote,
      pausedAt: pausedAt?.toISOString() ?? null,
      sessionExpiresAt: newExpiry?.toISOString() ?? null,
      // Only while the session is reopened (absent means not reopened), so the payload of every other run is unchanged.
      ...(reopenedNow !== null ? { reopenedAt: reopenedNow.toISOString() } : {}),
    },
    ts: at,
  });
  if (!ev) throw ApplicationFailure.nonRetryable('setRunStatus: run not found');
  let notifySeq = ev.seq;
  if (setReopened) {
    const reopenedEv = await appendRunEvent(tx, orgId, {
      runId,
      type: 'lifecycle',
      payload: { kind: 'session_reopened' },
      ts: at,
    });
    if (reopenedEv) notifySeq = reopenedEv.seq;
  }
  await notifyRunStatus(tx, { orgId, runId, seq: notifySeq });
  return { seq: notifySeq, changed: true, previous };
}
