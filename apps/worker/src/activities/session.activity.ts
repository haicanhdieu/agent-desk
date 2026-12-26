import { ApplicationFailure } from '@temporalio/common';
import { and, desc, eq, gt, ne } from 'drizzle-orm';
import {
  AGENT_DONE_KEEP_SECONDS_DEFAULT,
  AGENT_PAUSED_KEEP_SECONDS_DEFAULT,
  RunStatus,
  type PauseReason,
  type SessionClosedHow,
} from '@agentdesk/contracts';
import { SIGNAL, autoResumeEventText, autoResumeGaveUpText, redact, type Config } from '@agentdesk/core';
import { notifyRunStatus, projects, runs, withOrg, type Db } from '@agentdesk/db';
import { ERROR_MESSAGE_MAX, oneLine } from './activity-utils';
import { appendRunEvent } from './run-events';
import { setRunStatusTx } from './run-status.activity';
import type { ParkKind, ParkResult, RecordAutoResumeInput, RunActivities, RunContext } from './run.activities';

/** What the session activities need. `signalRun` is the run-workflow signaller of the other run activities. */
export interface SessionActivityDeps {
  db: Db;
  config: Pick<Config, 'RUN_POD_MEMORY_LIMIT'>;
  signaller: { signalRun(runId: string, signal: string, arg?: string): Promise<void> };
  /** Values to redact from a stored reason (the agent credential); a read error propagates (fail closed). */
  redactionValues(ctx: RunContext): Promise<string[]>;
}

export type SessionActivityImpls = Pick<
  RunActivities,
  'parkRun' | 'endKeptSession' | 'restoreParked' | 'recordAutoResume' | 'recordTicketReply'
>;

const parseAt = (at: string): Date => {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) throw ApplicationFailure.nonRetryable('invalid timestamp');
  return d;
};

export function createSessionActivities(deps: SessionActivityDeps): SessionActivityImpls {
  const { db } = deps;

  async function parkRun(
    ctx: RunContext,
    // `reason` is optional: a parkRun scheduled by workflow code from before it existed has none, and idle_timeout was the only reason then.
    input: {
      kind: ParkKind;
      at: string;
      reason?: PauseReason;
      resumeQueued?: boolean;
      podExitCode?: number;
      /** An earlier session deadline to keep, never extended: when it is not after `at`, nothing is kept. */
      keepUntil?: string;
      /** The park closes a reopened session (ADR 0108): the run stays succeeded, the flag is cleared, the event says how. */
      closed?: SessionClosedHow;
    },
  ): Promise<ParkResult> {
    const at = parseAt(input.at);
    const keepUntil = input.keepUntil === undefined ? undefined : parseAt(input.keepUntil);
    const { result, drop } = await withOrg(db, ctx.orgId, async (tx) => {
      // The keep times are the project's, so a deleted agent changes nothing; the defaults apply only to a missing row.
      const [agent] = await tx
        .select({
          paused: projects.pausedKeepSeconds,
          done: projects.doneKeepSeconds,
          keptDone: projects.keptDoneSessionsMax,
        })
        .from(projects)
        .where(eq(projects.id, ctx.projectId));
      const keepSeconds =
        input.kind === 'needs_input'
          ? (agent?.paused ?? AGENT_PAUSED_KEEP_SECONDS_DEFAULT)
          : (agent?.done ?? AGENT_DONE_KEEP_SECONDS_DEFAULT);
      // A deadline that fell due between the workflow's check and this write keeps nothing (no fresh retention).
      const keep = keepUntil ? keepUntil.getTime() > at.getTime() : keepSeconds > 0;
      const expiresAt = keepUntil ?? new Date(at.getTime() + keepSeconds * 1000);
      const status = input.kind === 'needs_input' ? 'paused' : 'succeeded';
      const written = await setRunStatusTx(tx, {
        orgId: ctx.orgId,
        runId: ctx.runId,
        status,
        at: input.at,
        // The park is the end of any reopened session: the flag goes whether or not a session is kept.
        reopened: false,
        // Nothing kept: clear any earlier session (a re-opened run) and let the note go like any final status.
        ...(keep ? { session: { expiresAt: expiresAt.toISOString() }, keepAgentNote: true } : { session: null }),
      });

      // Why it parked (the status write also cleared `session_ending_at`). A run that was already final is left alone.
      if (written.changed) {
        await tx
          .update(runs)
          .set({ pauseReason: input.reason ?? 'idle_timeout' })
          .where(eq(runs.id, ctx.runId));
        if (input.closed !== undefined) {
          await appendRunEvent(tx, ctx.orgId, {
            runId: ctx.runId,
            type: 'lifecycle',
            payload: { kind: 'session_closed', how: input.closed },
            ts: at,
          });
        }
        // The pod's own exit code, as the cluster reported it (not the agent's end line, which the agent could forge).
        // Every pod_lost park writes one, with code null when there is no usable code (a vanished pod), so the page
        // never reads the code of an earlier pause's pod_exit for this one.
        if (input.reason === 'pod_lost') {
          const code = input.podExitCode;
          const valid = code !== undefined && Number.isInteger(code) && code >= 0 && code <= 255;
          await appendRunEvent(tx, ctx.orgId, {
            runId: ctx.runId,
            type: 'lifecycle',
            payload: { kind: 'pod_exit', code: valid ? code : null },
            ts: at,
          });
        }
        // A Resume was accepted while the session was ending, and this park keeps nothing to resume from: say so, so
        // the person who was told "accepted" can see why no pod started. Fixed text only (no run or user text).
        if (input.resumeQueued === true && !keep) {
          await appendRunEvent(tx, ctx.orgId, {
            runId: ctx.runId,
            type: 'lifecycle',
            payload: {
              kind: 'resume_failed',
              reason: 'nothing was kept to resume from',
              text: 'The resume could not run: nothing was kept to resume from.',
            },
            ts: at,
          });
        }
      }

      // The project's cap (0 = unlimited): succeeded runs with a kept session, newest first; all beyond the newest
      // `cap - 1` (this run is the cap-th) are told to drop theirs. Paused runs are never counted.
      const drop: string[] = [];
      const cap = agent?.keptDone ?? 0;
      if (input.kind === 'done' && keep && cap > 0) {
        const older = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.projectId, ctx.projectId),
              eq(runs.status, 'succeeded'),
              gt(runs.sessionExpiresAt, at),
              ne(runs.id, ctx.runId),
            ),
          )
          .orderBy(desc(runs.sessionExpiresAt))
          .offset(cap - 1);
        drop.push(...older.map((r) => r.id));
      }
      const result: ParkResult = { status, sessionExpiresAt: keep ? expiresAt.toISOString() : null };
      return { result, drop };
    });
    // After the commit: a signal to a workflow that already closed is harmless (the signaller swallows it).
    for (const runId of drop) await deps.signaller.signalRun(runId, SIGNAL.dropSession);
    return result;
  }

  async function endKeptSession(ctx: RunContext, reason: 'expired' | 'dropped', at: string): Promise<void> {
    const when = parseAt(at);
    await withOrg(db, ctx.orgId, async (tx) => {
      const [run] = await tx
        .select({
          status: runs.status,
          sessionExpiresAt: runs.sessionExpiresAt,
          pausedAt: runs.pausedAt,
          agentNote: runs.agentNote,
          exitCode: runs.exitCode,
          failureReason: runs.failureReason,
        })
        .from(runs)
        .where(eq(runs.id, ctx.runId))
        .for('update');
      // The row is gone when its project was deleted: nothing to end, and the workflow still deletes the volume next.
      if (!run) return;
      const status = RunStatus.parse(run.status);
      if (status === 'paused') {
        // A paused run is never dropped early.
        if (reason === 'expired') {
          await setRunStatusTx(
            tx,
            { orgId: ctx.orgId, runId: ctx.runId, status: 'expired', at },
            { onlyFrom: ['paused'] },
          );
        }
        return;
      }
      if (status !== 'succeeded' || run.sessionExpiresAt === null) return;
      // `setRunStatus` leaves a final row alone, so the session of a done run is cleared here, with its own event.
      await tx.update(runs).set({ sessionExpiresAt: null }).where(eq(runs.id, ctx.runId));
      const ev = await appendRunEvent(tx, ctx.orgId, {
        runId: ctx.runId,
        type: 'status',
        payload: {
          status: 'succeeded',
          exitCode: run.exitCode ?? null,
          failureReason: run.failureReason ?? null,
          waitingOn: null,
          agentNote: run.agentNote,
          pausedAt: run.pausedAt?.toISOString() ?? null,
          sessionExpiresAt: null,
        },
        ts: when,
      });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
      await notifyRunStatus(tx, { orgId: ctx.orgId, runId: ctx.runId, seq: ev.seq });
    });
  }

  async function recordAutoResume(ctx: RunContext, input: RecordAutoResumeInput): Promise<void> {
    const ts = parseAt(input.at);
    const bad = (): never => {
      throw ApplicationFailure.nonRetryable('invalid auto resume input');
    };
    const whole = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;
    let payload: Record<string, unknown>;
    if (input.event === 'resume') {
      if (!whole(input.max, 1, 10) || !whole(input.try, 1, input.max)) bad();
      payload = {
        kind: 'auto_resume',
        try: input.try,
        max: input.max,
        text: autoResumeEventText({ end: input.end, try: input.try, max: input.max }, deps.config.RUN_POD_MEMORY_LIMIT),
      };
    } else {
      if (!whole(input.tries, 1, 10)) bad();
      payload = { kind: 'auto_resume_gave_up', tries: input.tries, text: autoResumeGaveUpText(input.tries) };
    }
    await withOrg(db, ctx.orgId, async (tx) => {
      const ev = await appendRunEvent(tx, ctx.orgId, { runId: ctx.runId, type: 'lifecycle', payload, ts });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
    });
  }

  async function restoreParked(
    ctx: RunContext,
    input: { kind: ParkKind; sessionExpiresAt: string; reason: string; at: string },
  ): Promise<void> {
    const at = parseAt(input.at);
    // Redact the whole reason first, then cap: cutting first could split a secret and leave a prefix behind.
    const reason = oneLine(redact(input.reason, await deps.redactionValues(ctx))).slice(0, ERROR_MESSAGE_MAX);
    await withOrg(db, ctx.orgId, async (tx) => {
      const [run] = await tx
        .select({ sessionExpiresAt: runs.sessionExpiresAt })
        .from(runs)
        .where(eq(runs.id, ctx.runId))
        .for('update');
      if (!run) throw ApplicationFailure.nonRetryable('run not found');
      // The resume leaves the stored expiry alone; only write it (which also stamps paused_at) if it went missing.
      const keptAsIs = run.sessionExpiresAt?.toISOString() === new Date(input.sessionExpiresAt).toISOString();
      await setRunStatusTx(tx, {
        orgId: ctx.orgId,
        runId: ctx.runId,
        status: input.kind === 'needs_input' ? 'paused' : 'succeeded',
        keepAgentNote: true,
        restored: true,
        // A failed reopen leaves the run as it was: succeeded, not reopened.
        reopened: false,
        ...(keptAsIs ? {} : { session: { expiresAt: input.sessionExpiresAt } }),
        at: input.at,
      });
      await appendRunEvent(tx, ctx.orgId, {
        runId: ctx.runId,
        type: 'lifecycle',
        payload: { kind: 'resume_failed', reason },
        ts: at,
      });
    });
  }

  async function recordTicketReply(ctx: RunContext, input: { login: string; at: string }): Promise<void> {
    const ts = parseAt(input.at);
    // The login is the ticket author's name: data. Control characters are dropped and the length bounded; the reply text is never stored.
    // eslint-disable-next-line no-control-regex -- the point is to match control characters
    const login = input.login.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100);
    const payload = { kind: 'ticket_reply', text: `Answered from the ticket by @${login}` };
    await withOrg(db, ctx.orgId, async (tx) => {
      const ev = await appendRunEvent(tx, ctx.orgId, { runId: ctx.runId, type: 'lifecycle', payload, ts });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
    });
  }

  return { parkRun, endKeptSession, restoreParked, recordAutoResume, recordTicketReply };
}
