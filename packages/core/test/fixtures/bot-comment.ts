import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  pendingTriggers,
  runCommentClaims,
  withOrg,
  type Db,
  type PendingTriggerReason,
  type PendingTriggerStatus,
} from '@agentdesk/db';
import type { IntakeTicketEvent } from '../../src/intake/process-ticket-event';

/**
 * A trigger comment written by the desk's own bot on the same ticket as `base`, made at `createdAt`. It carries fresh
 * delivery and comment ids, so it is a new comment, and it is not trusted, like a bot account on a board.
 * Its owner is the owner of the one run that claimed its comment id (see `seedClaim`), never anything in the event.
 */
export function botTriggerEvent(
  base: IntakeTicketEvent,
  createdAt: string,
  botLogin = 'agentdesk[bot]',
): IntakeTicketEvent {
  const id = randomUUID();
  return {
    ...base,
    deliveryId: `d-${id}`,
    commentId: `c-${id}`,
    author: botLogin,
    authorId: botLogin,
    authorTrusted: false,
    createdAt,
  };
}

/** A run says it posted the comment: one `run_comment_claims` row, through `withOrg`. */
export async function seedClaim(
  db: Db,
  i: {
    orgId: string;
    projectId: string;
    runId: string;
    commentId: string;
    /** SHA-256 hex digests of the command words of a multi-post claim; omitted for a single-post claim. */
    commandDigests?: string[];
    /** Who saw the comment; the database default (`hook`) when omitted. */
    source?: 'broker' | 'hook';
    /** A hook claim of a run whose broker may still report the comment; false when omitted. */
    awaitsBroker?: boolean;
    /** Claim time in ISO form; the database default (now) when omitted. */
    createdAt?: string;
  },
): Promise<void> {
  await withOrg(db, i.orgId, (tx) =>
    tx.insert(runCommentClaims).values({
      orgId: i.orgId,
      projectId: i.projectId,
      runId: i.runId,
      commentId: i.commentId,
      ...(i.commandDigests ? { commandDigests: i.commandDigests } : {}),
      ...(i.source ? { source: i.source } : {}),
      ...(i.awaitsBroker === undefined ? {} : { awaitsBroker: i.awaitsBroker }),
      ...(i.createdAt ? { createdAt: new Date(i.createdAt) } : {}),
    }),
  );
}

/** A held or refused bot command, as intake stores it. `holdUntil` is set in SQL as `now() ± interval`. */
export async function seedPendingTrigger(
  db: Db,
  i: {
    orgId: string;
    projectId: string;
    inboundEventId: string | null;
    event: IntakeTicketEvent;
    channel: 'webhook' | 'poll';
    status: PendingTriggerStatus;
    reason?: PendingTriggerReason;
    holdUntil?: 'past' | 'future' | null;
    runId?: string;
  },
): Promise<string> {
  const { event } = i;
  const hold =
    i.holdUntil === 'past'
      ? sql`now() - interval '1 minute'`
      : i.holdUntil === 'future'
        ? sql`now() + interval '10 minutes'`
        : i.holdUntil === undefined && i.status === 'waiting'
          ? sql`now() + interval '10 minutes'`
          : null;
  return withOrg(db, i.orgId, async (tx) => {
    const [row] = await tx
      .insert(pendingTriggers)
      .values({
        orgId: i.orgId,
        projectId: i.projectId,
        inboundEventId: i.inboundEventId,
        commentId: event.commentId,
        side: event.side,
        ticketRef: event.ticketRef,
        ticketKind: event.ticketKind ?? null,
        command: event.body.trim().split(/\s+/)[0] ?? '',
        args: event.body.trim().split(/\s+/).slice(1).join(' ') || null,
        author: event.author,
        authorExternalId: event.authorId ?? null,
        commentCreatedAt: event.createdAt,
        channel: i.channel,
        status: i.status,
        reason: i.reason ?? null,
        holdUntil: hold,
        runId: i.runId ?? null,
      })
      .returning({ id: pendingTriggers.id });
    return row!.id;
  });
}
