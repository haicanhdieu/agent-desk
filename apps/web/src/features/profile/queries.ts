import { SignInMethodsDto } from '@agentdesk/contracts';
import { apiErrorFromResponse } from '@agentdesk/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import { z } from 'zod';
import type { SignInMethodView } from '@/components/SignInMethodRow';
import { api } from '../api';
import { authCall, authClient } from '../auth/client';

// Profile belongs to the person, not to an org: every key starts with `['session']` (frontend.md §3).

export const linkedAccountsKey = ['session', 'linkedAccounts'] as const;
export const profileProvidersKey = ['session', 'providers'] as const;
export const signInMethodsKey = ['session', 'signInMethods'] as const;
export const authAccountsKey = ['session', 'authAccounts'] as const;

/** The person's linked accounts per identity provider, and the projects that need one. */
export const linkedAccountsQuery = queryOptions({
  queryKey: linkedAccountsKey,
  queryFn: () => api.me.linkedAccounts(),
});

/** The providers installed on this deployment: their names and logos label the groups. */
export const profileProvidersQuery = queryOptions({
  queryKey: profileProvidersKey,
  queryFn: () => api.providers.list(),
});

/**
 * The methods the deployment offers (GitHub and the configured OIDC providers). The route is public and sits outside the
 * route table (spec: allow-listed like `/auth`), so it is read here and parsed with the contracts schema.
 */
export const offeredSignInMethodsQuery = queryOptions({
  queryKey: signInMethodsKey,
  queryFn: async (): Promise<SignInMethodsDto> => {
    const res = await fetch('/api/auth-methods', { headers: { accept: 'application/json' } });
    if (!res.ok) throw await apiErrorFromResponse(res);
    return SignInMethodsDto.parse(await res.json());
  },
});

const AuthAccounts = z.array(z.object({ providerId: z.string() }));

/** The better-auth provider ids the person signs in with. */
export const authAccountsQuery = queryOptions({
  queryKey: authAccountsKey,
  queryFn: async (): Promise<string[]> =>
    AuthAccounts.parse(await authCall(() => authClient.listAccounts())).map((a) => a.providerId),
});

/** One row per method the deployment offers: added when the person signs in with it; the only added one is `last`. */
export function toSignInMethodViews(offered: SignInMethodsDto, added: readonly string[]): SignInMethodView[] {
  const methods = [
    ...(offered.github ? [{ id: 'github', name: 'GitHub' }] : []),
    ...offered.oidc.map((m) => ({ id: m.id, name: m.name })),
  ];
  return methods.map((m) => {
    const isAdded = added.includes(m.id);
    // Counted over everything the person signs in with, even a method no longer offered: it still is a way in.
    return { ...m, added: isAdded, ...(isAdded && added.length === 1 && { last: true }) };
  });
}
