import { randomUUID } from 'node:crypto';
import type { TicketEvent } from '../../src/adapters/types';

/** A `/reply <text>` comment on the same ticket as `base`, with fresh delivery and comment ids. */
export function replyEvent(base: TicketEvent, text: string, over: Partial<TicketEvent> = {}): TicketEvent {
  const id = randomUUID();
  return { ...base, deliveryId: `d-${id}`, commentId: `c-${id}`, body: `/reply ${text}`, ...over };
}
