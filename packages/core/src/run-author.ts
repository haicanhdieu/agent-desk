/** The one thing resolveRunAuthor needs from a code host: the git identity that credits a person. */
import type { ProviderId, TicketSide } from '@agentdesk/contracts';

export interface CommitIdentityResolver {
  /** Null when the login or id is not valid for the provider. */
  commitIdentity(user: { login: string; externalId: string }): { name: string; email: string } | null;
}

export interface RunAuthor {
  name: string;
  email: string;
  authorizedBy: string;
}

// The identity ends up as env values and git arguments in the run pod. The adapter validates the provider's own
// syntax; this guard is the floor for an adapter that forgets: no whitespace, no control characters, no leading dash.
const hasUnsafeChar = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    // Space and below are whitespace or control characters; 0x7f is DEL. Unicode whitespace is checked below.
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(v);
};
const isSafeValue = (v: string): boolean => v.length > 0 && !v.startsWith('-') && !hasUnsafeChar(v);

/**
 * The identity a run's commits carry and the name its PR says authorized it. The trigger person when there is one
 * (a recorded login that is not the bot, with a provider user id, that the code host accepts); otherwise the bot, so
 * nobody is credited who did not authorize the run. The login is untrusted text, so anything the adapter refuses or
 * that fails the generic guard falls back to the bot too.
 */
export function resolveRunAuthor(
  run: {
    triggeredBy: string | null;
    triggeredByExternalId: string | null;
    ticketSide: TicketSide;
    ownerUserId: string | null;
  },
  // The provider of the project's code connection; the owner's accounts passed in are already limited to it.
  _codeProvider: ProviderId,
  ownerCodeAccounts: { login: string; externalId: string }[],
  bot: { name: string; email: string },
  code: CommitIdentityResolver,
): RunAuthor {
  const fallback: RunAuthor = { ...bot, authorizedBy: bot.name };
  const { triggeredBy, triggeredByExternalId } = run;
  let person: { login: string; externalId: string } | null = null;
  if (run.ticketSide === 'code') {
    // The comment is on the code host: the commenter is the account that wrote it.
    if (triggeredBy !== null && triggeredBy !== bot.name && triggeredByExternalId !== null) {
      person = { login: triggeredBy, externalId: triggeredByExternalId };
    }
  } else if (run.ownerUserId !== null && ownerCodeAccounts.length === 1) {
    // Board-side: never guess between a person's accounts, so with none or several there it is the bot (BR-44).
    person = ownerCodeAccounts[0] ?? null;
  }
  if (person === null) return fallback;
  const identity = code.commitIdentity(person);
  if (identity === null || !isSafeValue(identity.name) || !isSafeValue(identity.email)) return fallback;
  return { name: identity.name, email: identity.email, authorizedBy: person.login };
}
