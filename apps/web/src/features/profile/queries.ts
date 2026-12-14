import type { SignInMethodsDto } from '@agentdesk/contracts';
import { queryOptions } from '@tanstack/react-query';
import { z } from 'zod';
import type { SignInMethodView } from '@/components/SignInMethodRow';
import { authCall, authClient } from '../auth/client';

// Profile belongs to the person, not to an org: every key starts with `['session']` (frontend.md §3).

export const authAccountsKey = ['session', 'authAccounts'] as const;

const AuthAccounts = z.array(z.object({ providerId: z.string() }));

/** The better-auth provider ids the person signs in with. */
export const authAccountsQuery = queryOptions({
  queryKey: authAccountsKey,
  queryFn: async (): Promise<string[]> =>
    AuthAccounts.parse(await authCall(() => authClient.listAccounts())).map((a) => a.providerId),
});

/** One row per enabled login method: added when the person signs in with it; the only added one is `last`. */
export function toSignInMethodViews(offered: SignInMethodsDto, added: readonly string[]): SignInMethodView[] {
  return offered.methods.map((m) => {
    const isAdded = added.includes(m.id);
    // Counted over everything the person signs in with, even a method no longer offered: it still is a way in.
    return { id: m.id, name: m.name, added: isAdded, ...(isAdded && added.length === 1 && { last: true }) };
  });
}
