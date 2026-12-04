import { randomUUID } from 'node:crypto';
import type { IntakeTicketEvent } from '../../src/intake/process-ticket-event';

/**
 * A trigger comment written by the desk's own bot on the same ticket as `base`, made at `createdAt`. It carries fresh
 * delivery and comment ids, so it is a new comment, and it is not trusted, like a bot account on a board.
 * The origin run is found by the desk from the comment's time, not from anything in the event.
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
