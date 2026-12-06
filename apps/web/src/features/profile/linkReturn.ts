import { LinkResult } from '@agentdesk/contracts';
import { z } from 'zod';

/** What the provider's redirect leaves in the Profile address: the outcome, and the account name when it is the person's own. */
export interface LinkReturn {
  result: LinkResult;
  login?: string;
}

/** sessionStorage key holding the provider whose Link was pressed: the return address names only the outcome. */
export const LINKING_PROVIDER_KEY = 'agentdesk.profile.linking';

const MAX_LOGIN = 120;

const Login = z.string().min(1).max(MAX_LOGIN);

/**
 * Reads the link result from the Profile search params. Anything but one of the four results is `null`. The account
 * name is kept only where it belongs to the person (`linked`, `already_yours`): a refusal never carries or shows a name,
 * so another person's account is never disclosed.
 */
export function parseLinkReturn(search: unknown): LinkReturn | null {
  const raw = z.record(z.string(), z.unknown()).safeParse(search ?? {});
  if (!raw.success) return null;
  const result = LinkResult.safeParse(raw.data.link);
  if (!result.success) return null;
  if (result.data !== 'linked' && result.data !== 'already_yours') return { result: result.data };
  const login = Login.safeParse(raw.data.login);
  return login.success ? { result: result.data, login: login.data } : { result: result.data };
}

/**
 * The returned account name, only when it is one of the person's own linked accounts. The address can be written by
 * anyone, so a name that matches no row is dropped and the banner says only that the account was linked.
 */
export function ownLoginOf(
  login: string | undefined,
  groups: readonly { accounts: readonly { login: string }[] }[] | undefined,
): string | undefined {
  if (login === undefined) return undefined;
  return groups?.some((g) => g.accounts.some((a) => a.login === login)) === true ? login : undefined;
}

/** The provider remembered at link start, or null (storage may be unavailable). */
export function readLinkingProvider(): string | null {
  try {
    return window.sessionStorage.getItem(LINKING_PROVIDER_KEY);
  } catch {
    return null;
  }
}

export function rememberLinkingProvider(providerId: string): void {
  try {
    window.sessionStorage.setItem(LINKING_PROVIDER_KEY, providerId);
  } catch {
    // Without storage the refusal banner names the first provider; nothing else depends on it.
  }
}

export function forgetLinkingProvider(): void {
  try {
    window.sessionStorage.removeItem(LINKING_PROVIDER_KEY);
  } catch {
    // Nothing to forget.
  }
}
