import type { TicketEvent } from '@agentdesk/plugin-sdk';

/**
 * Whether a comment was written by the desk's own account. A provider that decides this on the stable account id sets
 * `authorIsDesk`, and that answer is final (false when the connection's account is unknown: fail closed); the author
 * text is then never compared. Only a provider that sets nothing is matched on the bot login.
 */
export function isDeskAuthor(event: Pick<TicketEvent, 'author' | 'authorIsDesk'>, botLogin: string): boolean {
  if (event.authorIsDesk !== undefined) return event.authorIsDesk;
  return botLogin !== '' && event.author === botLogin;
}
