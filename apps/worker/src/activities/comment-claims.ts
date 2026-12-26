import { resolvePendingTrigger, runPodConfigFrom, startRunWorkflow, type PendingTriggerDeps } from '@agentdesk/core';
import { pendingTriggers, runCommentClaims, runs, withOrg } from '@agentdesk/db';
import { and, eq, inArray, or } from 'drizzle-orm';
import type { RunContext } from './run.activities';
import type { RunActivityDeps } from './run.activities.impl';

/** Most comment claims one run can store. */
export const MAX_COMMENT_CLAIMS_PER_RUN = 100;

export type CommentClaimDeps = Pick<RunActivityDeps, 'db' | 'host' | 'clock' | 'config' | 'starter'> & {
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
};

/**
 * Who reported the ids. The broker saw the host create the comments; the hook only saw the ids in some output, maybe
 * from a call that posted several comments (`commandDigests`), in a run whose broker may still report them
 * (`awaitsBroker`).
 */
export type CommentClaimSource =
  { source: 'broker' } | { source: 'hook'; commandDigests?: string[]; awaitsBroker: boolean };

/**
 * Stores the ids of comments this run posted as its claims (org, project and run come from the followed run, never from
 * what reported them), then settles the held bot commands those comments name. A broker report turns a claim the run
 * already has into a broker claim with no command limit; a hook report never changes a stored claim. A resolve failure
 * is logged and never fails the caller: the sweep settles it later.
 */
export async function storeCommentClaims(
  deps: CommentClaimDeps,
  ctx: RunContext,
  allIds: string[],
  from: CommentClaimSource,
): Promise<void> {
  const { db, clock, log } = deps;
  const reported = [...new Set(allIds)];
  const commentIds = await withOrg(db, ctx.orgId, async (tx) => {
    // The run row is locked first, so two stores at once cannot both count the same free room.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, ctx.runId)).for('no key update');
    const rows = await tx
      .select({ commentId: runCommentClaims.commentId })
      .from(runCommentClaims)
      .where(eq(runCommentClaims.runId, ctx.runId));
    const stored = new Set(rows.map((r) => r.commentId));
    // A run reports a bounded number of claims: the rest of a hostile run's ids are dropped. Only an id the run does not
    // have yet takes up room.
    const fresh = reported.filter((id) => !stored.has(id));
    const added = fresh.slice(0, Math.max(0, MAX_COMMENT_CLAIMS_PER_RUN - stored.size));
    if (added.length < fresh.length) {
      log.warn('comment claims over the per-run cap dropped', {
        runId: ctx.runId,
        dropped: fresh.length - added.length,
      });
    }
    const ids = [...reported.filter((id) => stored.has(id)), ...added];
    if (ids.length === 0) return ids;
    const claim = (commentId: string) => ({
      orgId: ctx.orgId,
      projectId: ctx.projectId,
      runId: ctx.runId,
      commentId,
    });
    if (from.source === 'broker') {
      const broker = { source: 'broker' as const, commandDigests: null, awaitsBroker: false };
      await tx
        .insert(runCommentClaims)
        .values(ids.map((id) => ({ ...claim(id), ...broker })))
        .onConflictDoUpdate({ target: [runCommentClaims.runId, runCommentClaims.commentId], set: broker });
    } else {
      const { commandDigests, awaitsBroker } = from;
      await tx
        .insert(runCommentClaims)
        .values(ids.map((id) => ({ ...claim(id), commandDigests, awaitsBroker })))
        .onConflictDoNothing();
    }
    return ids;
  });
  if (commentIds.length === 0) return;
  log.info('comment claims stored', { runId: ctx.runId, count: commentIds.length });
  const starter = deps.starter;
  if (!starter) return;
  const intakeLog = { warn: (obj: object, msg: string) => log.warn(msg, Object.fromEntries(Object.entries(obj))) };
  const pending: PendingTriggerDeps = {
    db,
    host: deps.host,
    clock,
    botLogin: deps.config.BOT_NAME,
    pod: runPodConfigFrom(deps.config),
    log: intakeLog,
    startRun: async (orgId, runId) => void (await startRunWorkflow(starter, db, orgId, runId, intakeLog)),
  };
  const waiting = await withOrg(db, ctx.orgId, (tx) =>
    tx
      .select({ id: pendingTriggers.id })
      .from(pendingTriggers)
      .where(
        and(
          eq(pendingTriggers.projectId, ctx.projectId),
          inArray(pendingTriggers.commentId, commentIds),
          or(
            eq(pendingTriggers.status, 'waiting'),
            and(eq(pendingTriggers.status, 'refused'), eq(pendingTriggers.reason, 'ignored_owner_unlinked')),
          ),
        ),
      ),
  );
  for (const { id } of waiting) {
    try {
      await resolvePendingTrigger(pending, { orgId: ctx.orgId, projectId: ctx.projectId, pendingTriggerId: id });
    } catch (err) {
      log.warn('pending trigger resolve failed', {
        pendingTriggerId: id,
        err: err instanceof Error ? err.name : 'unknown',
      });
    }
  }
}
