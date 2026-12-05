import { randomUUID } from 'node:crypto';
import type { IntakeTicketEvent } from '../../src/intake/process-ticket-event';

/** A `/reply <text>` comment on the same ticket as `base`, with fresh delivery and comment ids. */
export function replyEvent(
  base: IntakeTicketEvent,
  text: string,
  over: Partial<IntakeTicketEvent> = {},
): IntakeTicketEvent {
  const id = randomUUID();
  return { ...base, deliveryId: `d-${id}`, commentId: `c-${id}`, body: `/reply ${text}`, ...over };
}
