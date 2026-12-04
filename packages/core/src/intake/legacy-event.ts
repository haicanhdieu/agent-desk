import type { TicketEvent as LegacyTicketEvent } from '../adapters/types';
import type { IntakeTicketEvent } from './process-ticket-event';

/** The association values the old adapters reported for a commenter who may trigger runs. */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Placeholder that keeps the old-adapter callers compiling (the webhooks controller until Task 15, the dev fake
 * controller until Task 19 and the poll activity until Task 20). Task 22 deletes it with the old adapters.
 * Old events are always board-side.
 */
export function fromLegacyEvent(e: LegacyTicketEvent): IntakeTicketEvent {
  return {
    provider: e.provider,
    side: 'board',
    deliveryId: e.deliveryId,
    commentId: e.commentId,
    externalId: e.externalId,
    path: e.repoPath,
    ticketRef: e.ticketRef,
    ...(e.ticketKind !== undefined ? { ticketKind: e.ticketKind } : {}),
    body: e.body,
    author: e.author,
    ...(e.authorId !== undefined ? { authorId: e.authorId } : {}),
    authorTrusted: TRUSTED_ASSOCIATIONS.has(e.authorAssociation),
    createdAt: e.createdAt,
  };
}
