import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { inboundEvents, pendingTriggers, waitingPendingTriggers, withOrg, type Tx } from '@agentdesk/db';
import type { Ticket } from '@agentdesk/plugin-sdk';
import { resolveRunOwner } from '../access/run-owner';
import {
  TICKET_TIMEOUT_MS,
  fetchBySide,
  isOrgSuspended,
  loadProjectContext,
  postOwnerNotice,
  repositoryReadsIssues,
  routeStoredEventInTx,
  sideConnectionId,
  withTimeout,
  type IntakeDeps,
  type IntakeTicketEvent,
  type OwnerNotice,
  type ProjectContext,
} from './process-ticket-event';

/** How long a bot command without a claim waits for a run to claim it. Measured on the database clock by the sweep. */
export const PENDING_TRIGGER_HOLD_SECONDS = 600;

/** Extra time a waiting trigger whose ticket cannot be read gets past its hold, before it is settled as refused. */
export const PENDING_TRIGGER_UNREADABLE_GRACE_SECONDS = 600;

export type PendingTriggerDeps = Pick<
  IntakeDeps,
  'db' | 'host' | 'startRun' | 'clock' | 'botLogin' | 'pod' | 'log' | 'ticketTimeoutMs'
>;

export interface PendingTriggerRef {
  orgId: string;
  projectId: string;
  pendingTriggerId: string;
}

export type ResolveOutcome =
  'started' | 'refused_unlinked' | 'refused_not_permitted' | 'waiting' | 'unchanged' | 'refused_router';

type Row = typeof pendingTriggers.$inferSelect;
type RowWithHold = Row & { holdOver: boolean };

const NO_CLAIM_DETAIL = 'no run claimed the comment before the wait ended';

/** One transaction at a time per comment, the same key the intake takes. */
async function lockComment(tx: Tx, projectId: string, commentId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${projectId}:${commentId}`}, 0))`);
}

/** The row of this project, with whether its hold is over on the database clock. RLS covers the org. */
async function readRow(tx: Tx, ref: PendingTriggerRef): Promise<RowWithHold | undefined> {
  const [row] = await tx
    .select({
      ...getTableColumns(pendingTriggers),
      holdOver: sql<boolean>`coalesce(${pendingTriggers.holdUntil} <= now(), false)`,
    })
    .from(pendingTriggers)
    .where(and(eq(pendingTriggers.id, ref.pendingTriggerId), eq(pendingTriggers.projectId, ref.projectId)))
    .limit(1);
  return row;
}

/** The stored comment as the event the router judges: the desk's own bot, never trusted by author alone. */
function eventOf(row: Row, proj: ProjectContext): IntakeTicketEvent {
  const conn = row.side === 'code' || !proj.board ? proj.code : proj.board;
  const command = row.command.startsWith('/') ? row.command : `/${row.command}`;
  return {
    provider: conn.provider,
    side: row.side === 'code' ? 'code' : 'board',
    deliveryId: `pending-${row.id}`,
    commentId: row.commentId,
    externalId: conn.externalId,
    path: row.side === 'code' ? proj.repoPath : proj.boardPath,
    ticketRef: row.ticketRef,
    ...(row.ticketKind === 'issue' || row.ticketKind === 'pr' ? { ticketKind: row.ticketKind } : {}),
    body: row.args ? `${command} ${row.args}` : command,
    author: row.author,
    ...(row.authorExternalId !== null ? { authorId: row.authorExternalId } : {}),
    authorIsDesk: true,
    authorTrusted: false,
    createdAt: row.commentCreatedAt,
  };
}

type Verdict =
  | { kind: 'start'; userId: string; originRunId: string | null }
  | { kind: 'unlinked'; detail: string }
  | { kind: 'not_permitted'; detail: string }
  | { kind: 'unclaimed' };

/**
 * What the claims say about the comment right now. Claim rows decide; the only time read is whether the row's hold is
 * over (a refused row has none left), after which a hook claim that waited for the broker counts.
 */
async function verdictOf(
  tx: Tx,
  deps: Pick<IntakeDeps, 'botLogin'>,
  row: RowWithHold,
  proj: ProjectContext,
): Promise<Verdict> {
  const event = eventOf(row, proj);
  const owner = await resolveRunOwner(tx, {
    projectId: row.projectId,
    connectionId: sideConnectionId(proj, event),
    event,
    botLogin: deps.botLogin,
    holdOver: row.holdOver || row.status === 'refused',
  });
  if (owner.kind === 'owner') return { kind: 'start', userId: owner.userId, originRunId: owner.originRunId };
  if (owner.kind === 'unclaimed') return { kind: 'unclaimed' };
  return owner.outcome === 'ignored_owner_unlinked'
    ? { kind: 'unlinked', detail: owner.detail }
    : { kind: 'not_permitted', detail: owner.detail };
}

/** Marks a trigger refused and gives its inbound event the outcome the Ignored list shows. */
async function settleRefused(
  tx: Tx,
  row: Row,
  reason: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted',
  outcome: string,
  detail: string | null,
): Promise<void> {
  await tx
    .update(pendingTriggers)
    .set({ status: 'refused', reason, holdUntil: null, updatedAt: sql`now()` })
    .where(eq(pendingTriggers.id, row.id));
  if (row.inboundEventId !== null) {
    await tx.update(inboundEvents).set({ outcome, detail }).where(eq(inboundEvents.id, row.inboundEventId));
  }
}

/** A trigger can still be resolved while it waits, or after it was refused as unlinked. */
const resolvable = (row: Row): boolean =>
  row.status === 'waiting' || (row.status === 'refused' && row.reason === 'ignored_owner_unlinked');

/** Reads the ticket the way intake does: bounded, and any failure is the caller's to handle. */
function fetchStored(deps: PendingTriggerDeps, proj: ProjectContext, event: IntakeTicketEvent): Promise<Ticket> {
  return withTimeout(
    fetchBySide(deps, proj, event.side, event.ticketRef, event.ticketKind),
    deps.ticketTimeoutMs ?? TICKET_TIMEOUT_MS,
  );
}

/**
 * A waiting trigger whose ticket cannot be read, once its hold and the grace are over on the database clock, settles
 * as the terminal not-permitted refusal. Returns whether it did.
 */
async function settleUnreadable(deps: PendingTriggerDeps, ref: PendingTriggerRef): Promise<boolean> {
  return withOrg(deps.db, ref.orgId, async (tx) => {
    const first = await readRow(tx, ref);
    if (!first) return false;
    await lockComment(tx, ref.projectId, first.commentId);
    const row = await readRow(tx, ref);
    if (!row || row.status !== 'waiting') return false;
    const [over] = await tx
      .select({
        over: sql<boolean>`${pendingTriggers.holdUntil} + make_interval(secs => ${PENDING_TRIGGER_UNREADABLE_GRACE_SECONDS}) <= now()`,
      })
      .from(pendingTriggers)
      .where(eq(pendingTriggers.id, row.id));
    if (over?.over !== true) return false;
    await settleRefused(
      tx,
      row,
      'ignored_owner_not_permitted',
      'ignored_owner_not_permitted',
      'the ticket could not be read',
    );
    return true;
  });
}

/**
 * Settles one pending trigger from its claims, under the comment's advisory lock. Called by the claim writer, by a
 * redelivery and by the sweep (`holdOver`: the wait may be ended). Only `waiting` and refused-as-unlinked triggers
 * move; started, adopted and refused-not-permitted ones never do.
 */
export async function resolvePendingTrigger(
  deps: PendingTriggerDeps,
  ref: PendingTriggerRef,
  opts: { holdOver?: boolean } = {},
): Promise<{ outcome: ResolveOutcome; runId?: string }> {
  const { orgId, projectId } = ref;
  // The ticket is fetched before the transaction opens, and only when a run looks about to start.
  const pre = await withOrg(deps.db, orgId, async (tx) => {
    const row = await readRow(tx, ref);
    if (!row || !resolvable(row)) return undefined;
    const proj = await loadProjectContext(tx, projectId);
    if (!proj || (row.side === 'board' && !proj.board)) return undefined;
    const at = eventOf(row, proj);
    // A suspended org starts nothing, so its ticket is not fetched (the transaction below settles the row).
    if (await isOrgSuspended(tx, orgId)) return { at, proj: undefined, event: undefined };
    const verdict = await verdictOf(tx, deps, row, proj);
    return verdict.kind === 'start' ? { at, proj, event: at } : { at, proj: undefined, event: undefined };
  });
  if (!pre) return { outcome: 'unchanged' };
  const readsIssues = await repositoryReadsIssues(deps, pre.at, ref);
  let prefetched: Ticket | undefined;
  if (pre.proj && pre.event) {
    try {
      prefetched = await fetchStored(deps, pre.proj, pre.event);
    } catch (err) {
      // The trigger stays as it is: the next claim, redelivery or sweep tries again, until the hold and the grace
      // are both over (a deleted ticket would otherwise keep a claimed row waiting for ever).
      deps.log?.warn(
        { pendingTriggerId: ref.pendingTriggerId, err: err instanceof Error ? err.name : 'unknown' },
        'pending trigger ticket unavailable',
      );
      if (opts.holdOver === true && (await settleUnreadable(deps, ref))) return { outcome: 'refused_not_permitted' };
      return { outcome: 'unchanged' };
    }
  }

  const done = await withOrg(
    deps.db,
    orgId,
    async (tx): Promise<{ outcome: ResolveOutcome; runId?: string; notice?: OwnerNotice }> => {
      const first = await readRow(tx, ref);
      if (!first) return { outcome: 'unchanged' };
      await lockComment(tx, projectId, first.commentId);
      const row = await readRow(tx, ref);
      if (!row || !resolvable(row)) return { outcome: 'unchanged' };
      const proj = await loadProjectContext(tx, projectId);
      if (!proj || (row.side === 'board' && !proj.board)) return { outcome: 'unchanged' };
      // A suspended org starts nothing, as at intake: a waiting command settles as refused, terminal; a refused
      // one stays as it is.
      if (await isOrgSuspended(tx, orgId)) {
        if (row.status !== 'waiting') return { outcome: 'unchanged' };
        await settleRefused(tx, row, 'ignored_owner_not_permitted', 'ignored_org_suspended', 'organization suspended');
        return { outcome: 'refused_not_permitted' };
      }
      const verdict = await verdictOf(tx, deps, row, proj);

      if (verdict.kind === 'start') {
        const event = eventOf(row, proj);
        const routed = await routeStoredEventInTx(deps, tx, {
          event,
          channel: row.channel === 'poll' ? 'poll' : 'webhook',
          target: { orgId, projectId },
          inboundId: row.inboundEventId,
          owner: { userId: verdict.userId, originRunId: verdict.originRunId },
          project: proj,
          readsIssues,
          ...(prefetched ? { fetchTicket: () => Promise.resolve(prefetched) } : {}),
        });
        if (routed.outcome !== 'run_created' || routed.runId === undefined) {
          // The router's guards (active run, max runs, connection...) refused it: the command settles as on the
          // claim-first path. The row has no status for this, so it takes the terminal not-permitted refusal (never
          // adoptable, never resolved again); the inbound event keeps the router's own outcome for the Ignored list.
          if (row.status !== 'waiting') return { outcome: 'unchanged' };
          await settleRefused(tx, row, 'ignored_owner_not_permitted', routed.outcome, routed.detail ?? null);
          return { outcome: 'refused_router' };
        }
        await tx
          .update(pendingTriggers)
          .set({ status: 'started', reason: null, runId: routed.runId, updatedAt: sql`now()` })
          .where(eq(pendingTriggers.id, row.id));
        return { outcome: 'started', runId: routed.runId };
      }

      // A refused trigger changes only when the winning claim is by a permitted owner.
      if (row.status !== 'waiting') return { outcome: 'unchanged' };

      const refuse = (reason: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted', detail: string) =>
        settleRefused(tx, row, reason, reason, detail);
      const { side, ticketKind } = eventOf(row, proj);
      const notice: OwnerNotice = { side, project: proj, ticketRef: row.ticketRef, ticketKind };
      if (verdict.kind === 'unlinked') {
        await refuse('ignored_owner_unlinked', verdict.detail);
        return { outcome: 'refused_unlinked', notice };
      }
      if (verdict.kind === 'not_permitted') {
        await refuse('ignored_owner_not_permitted', verdict.detail);
        return { outcome: 'refused_not_permitted' };
      }
      if (opts.holdOver === true && row.holdOver) {
        await refuse('ignored_owner_unlinked', NO_CLAIM_DETAIL);
        return { outcome: 'refused_unlinked', notice };
      }
      return { outcome: 'waiting' };
    },
  );

  if (done.notice) await postOwnerNotice(deps, done.notice);
  if (done.outcome === 'started' && done.runId !== undefined) {
    await deps.startRun(orgId, done.runId);
    return { outcome: 'started', runId: done.runId };
  }
  return { outcome: done.outcome };
}

/**
 * The sweep step: every waiting trigger is resolved once, with its wait allowed to end. One that throws is logged and
 * the loop goes on. Returns how many runs it started.
 */
export async function settleWaitingPendingTriggers(deps: PendingTriggerDeps): Promise<number> {
  let started = 0;
  for (const { orgId, id } of await waitingPendingTriggers(deps.db)) {
    try {
      const [found] = await withOrg(deps.db, orgId, (tx) =>
        tx.select({ projectId: pendingTriggers.projectId }).from(pendingTriggers).where(eq(pendingTriggers.id, id)),
      );
      if (!found) continue;
      const r = await resolvePendingTrigger(
        deps,
        { orgId, projectId: found.projectId, pendingTriggerId: id },
        { holdOver: true },
      );
      if (r.outcome === 'started') started += 1;
    } catch (err) {
      deps.log?.warn(
        { pendingTriggerId: id, err: err instanceof Error ? err.name : 'unknown' },
        'pending trigger resolve failed',
      );
    }
  }
  return started;
}

export type AdoptResult =
  { kind: 'started'; runId: string } | { kind: 'not_found' } | { kind: 'conflict'; detail: string };

/**
 * "Start as me": a refused-as-unlinked bot command becomes a run owned by the presser, with no origin run. The command
 * and args are the stored ones; the router's guards (spawner, connection, max runs, active run) apply now. The caller
 * has checked `run:create` on the project. Never reads a time.
 */
export async function adoptPendingTrigger(
  deps: PendingTriggerDeps,
  i: { orgId: string; projectId: string; pendingTriggerId: string; userId: string; login: string },
): Promise<AdoptResult> {
  const { orgId, projectId } = i;
  const ref: PendingTriggerRef = { orgId, projectId, pendingTriggerId: i.pendingTriggerId };
  const pre = await withOrg(deps.db, orgId, async (tx) => {
    const row = await readRow(tx, ref);
    if (!row) return { kind: 'not_found' as const };
    if (!(row.status === 'refused' && row.reason === 'ignored_owner_unlinked')) return { kind: 'busy' as const, row };
    const proj = await loadProjectContext(tx, projectId);
    if (!proj || (row.side === 'board' && !proj.board)) return { kind: 'busy' as const, row };
    return { kind: 'ready' as const, proj, event: eventOf(row, proj) };
  });
  if (pre.kind === 'not_found') return { kind: 'not_found' };
  if (pre.kind === 'busy') return { kind: 'conflict', detail: stateDetail(pre.row) };
  const readsIssues = await repositoryReadsIssues(deps, pre.event, ref);
  let prefetched: Ticket;
  try {
    prefetched = await fetchStored(deps, pre.proj, pre.event);
  } catch (err) {
    deps.log?.warn(
      { pendingTriggerId: i.pendingTriggerId, err: err instanceof Error ? err.name : 'unknown' },
      'pending trigger ticket unavailable',
    );
    return { kind: 'conflict', detail: 'the ticket could not be read, try again' };
  }

  const done = await withOrg(deps.db, orgId, async (tx): Promise<AdoptResult> => {
    const first = await readRow(tx, ref);
    if (!first) return { kind: 'not_found' };
    await lockComment(tx, projectId, first.commentId);
    const row = await readRow(tx, ref);
    if (!row) return { kind: 'not_found' };
    if (!(row.status === 'refused' && row.reason === 'ignored_owner_unlinked')) {
      return { kind: 'conflict', detail: stateDetail(row) };
    }
    const proj = await loadProjectContext(tx, projectId);
    if (!proj || (row.side === 'board' && !proj.board)) {
      return { kind: 'conflict', detail: 'the project can no longer take this command' };
    }
    const routed = await routeStoredEventInTx(deps, tx, {
      event: eventOf(row, proj),
      channel: row.channel === 'poll' ? 'poll' : 'webhook',
      target: { orgId, projectId },
      inboundId: row.inboundEventId,
      owner: { userId: i.userId, originRunId: null },
      source: 'manual',
      triggeredBy: { login: i.login, externalId: null },
      project: proj,
      readsIssues,
      fetchTicket: () => Promise.resolve(prefetched),
    });
    if (routed.outcome !== 'run_created' || routed.runId === undefined) {
      return { kind: 'conflict', detail: routed.detail ?? routed.outcome };
    }
    await tx
      .update(pendingTriggers)
      .set({
        status: 'adopted',
        reason: null,
        runId: routed.runId,
        adoptedByUserId: i.userId,
        updatedAt: sql`now()`,
      })
      .where(eq(pendingTriggers.id, row.id));
    return { kind: 'started', runId: routed.runId };
  });
  if (done.kind === 'started') await deps.startRun(orgId, done.runId);
  return done;
}

/** Why a trigger cannot be adopted now: its state, in fixed words. */
function stateDetail(row: Row): string {
  if (row.status === 'refused') return `the command was refused (${row.reason ?? 'refused'}) and cannot be adopted`;
  return `the command is ${row.status}`;
}
