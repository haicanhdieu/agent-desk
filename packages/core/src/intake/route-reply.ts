import { and, eq, gt, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { runs, type Tx } from '@agentdesk/db';
import { can, type RunReply } from '@agentdesk/contracts';
import type { IntakeTicketEvent } from './process-ticket-event';
import { findProviderUserMapping } from '../access/provider-user-mapping';
import { loadAccess } from '../access/load-access';
import { isDeskAuthor } from '../router/desk-author';
import { isAuthorizedAuthor } from '../router/route-event';
import { parseReply } from '../router/parse-reply';

export interface ReplyRouting {
  outcome: string;
  detail?: string;
  runId?: string;
  /** The Agent Desk user the author maps to, when a mapping was found (kept on the decision row). */
  mappedUserId?: string;
  /** Present only when the reply is to be delivered: the run is known and the author may answer it. */
  reply?: RunReply;
}

const ignore = (outcome: string, detail: string): ReplyRouting => ({ outcome, detail });

/**
 * Decides what a `/reply` comment does, inside the intake transaction. Order (ADR-0104): the desk's own comments, empty
 * text, author association, linked Agent Desk user, the one waiting run of this project and ticket (404-equivalent: no
 * detail about other tickets, projects or orgs), then `run:update` (own or any) against the run's owner. Nothing is
 * delivered here; the caller delivers `reply` after the transaction commits.
 */
export async function routeReply(
  tx: Tx,
  input: {
    event: IntakeTicketEvent;
    projectId: string;
    connectionId: string;
    botLogin: string;
    now: Date;
    /** The runs of the reply's side (`runsOfSide`). */
    onSide: SQL | undefined;
  },
): Promise<ReplyRouting> {
  const { event, projectId, connectionId, botLogin } = input;
  const parsed = parseReply(event.body);
  if (!parsed) return ignore('ignored_no_command', 'first line is not a reply');

  if (isDeskAuthor(event, botLogin)) return ignore('ignored_reply_bot', 'the desk never answers itself');
  if (parsed.kind === 'empty') return ignore('ignored_reply_empty', 'no text after /reply');
  if (!isAuthorizedAuthor(event, '')) {
    return ignore('ignored_unauthorized', 'the comment author is not trusted on this ticket');
  }
  if (!event.authorId) return ignore('ignored_owner_unlinked', 'commenter has no provider user id');
  const mapping = await findProviderUserMapping(tx, connectionId, event.authorId);
  if (!mapping) return ignore('ignored_owner_unlinked', 'commenter is not mapped to an Agent Desk user');
  const { userId } = mapping;
  const decided = (r: ReplyRouting): ReplyRouting => ({ ...r, mappedUserId: userId });

  const commentAt = new Date(event.createdAt);
  const questionStart = sql`coalesce(${runs.idleSince}, ${runs.pausedAt})`;
  const waiting = await tx
    .select({ id: runs.id, ownerUserId: runs.ownerUserId, status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.projectId, projectId),
        eq(runs.ticketRef, event.ticketRef),
        // A ref is only unique within a side: a board ticket and a change request can share one.
        input.onSide,
        or(
          and(eq(runs.status, 'idle'), or(isNull(runs.idleSince), lt(runs.idleSince, commentAt))),
          and(
            eq(runs.status, 'paused'),
            // The question began when the run entered Needs you (`idleSince`, kept while paused); a reply written before
            // the idle timer parked it but ingested after still answers it.
            or(isNull(questionStart), lt(questionStart, commentAt)),
            or(isNull(runs.sessionExpiresAt), gt(runs.sessionExpiresAt, input.now)),
          ),
        ),
      ),
    )
    .limit(2);
  const [run] = waiting;
  if (!run) return decided(ignore('ignored_reply_no_run', 'no run is waiting on this ticket'));
  if (waiting.length > 1)
    return decided(ignore('ignored_reply_ambiguous', 'more than one run is waiting on this ticket'));

  const access = await loadAccess(tx, userId);
  if (!can(access, 'run:update', { projectId, ownerUserId: run.ownerUserId })) {
    return decided({ ...ignore('ignored_reply_not_permitted', 'commenter may not answer this run'), runId: run.id });
  }
  return decided({
    outcome: 'reply_pending',
    runId: run.id,
    reply: { text: parsed.text, commentId: event.commentId, login: event.author },
  });
}
