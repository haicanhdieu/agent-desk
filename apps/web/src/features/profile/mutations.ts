import type { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { api } from '../api';
import { authCall, authClient } from '../auth/client';
import { rememberLinkingProvider } from './linkReturn';
import { authAccountsKey, linkedAccountsKey } from './queries';

// No optimistic updates: the server decides refusals, so a row changes only after it has answered.

/** The browser's address bar; a test replaces `assign` to see where the page would go. */
export const browser = {
  assign: (url: string): void => window.location.assign(url),
};

const PROFILE_PATH = '/profile';

/** Starts a link: the server answers with the provider's address, and the page goes there. */
export function useStartLink(): UseMutationResult<{ url: string }, ApiError, string> {
  return useMutation<{ url: string }, ApiError, string>({
    mutationFn: (provider) => api.me.startLink({ params: { provider } }),
    onSuccess: ({ url }, provider) => {
      // The way back names the outcome only; remember which provider was asked for.
      rememberLinkingProvider(provider);
      browser.assign(url);
    },
  });
}

/** Unlinks one account. The rows and every project's unlinked-provider notice are read again. */
export function useUnlinkAccount(): UseMutationResult<null, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, string>({
    mutationFn: (linkedAccountId) => api.me.unlink({ params: { linkedAccountId } }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: linkedAccountsKey }),
        queryClient.invalidateQueries({
          predicate: ({ queryKey }) => queryKey[0] === 'org' && queryKey[2] === 'projects',
        }),
      ]);
    },
  });
}

export interface SignInMethodTarget {
  id: string;
  /** `github` is better-auth's social provider; every other id is a configured OIDC provider. */
  kind: 'github' | 'oidc';
}

/** Adds a sign-in method: better-auth sends the page to the provider and brings it back to Profile. */
export function useAddSignInMethod(): UseMutationResult<unknown, ApiError, SignInMethodTarget> {
  const queryClient = useQueryClient();
  return useMutation<unknown, ApiError, SignInMethodTarget>({
    mutationFn: (method) =>
      method.kind === 'github'
        ? authCall(() => authClient.linkSocial({ provider: 'github', callbackURL: PROFILE_PATH }))
        : authCall(() =>
            authClient.$fetch('/oauth2/link', {
              method: 'POST',
              body: { providerId: method.id, callbackURL: PROFILE_PATH },
            }),
          ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: authAccountsKey }),
  });
}

/** Removes a sign-in method; better-auth refuses the last one (400 `FAILED_TO_UNLINK_LAST_ACCOUNT`). */
export function useRemoveSignInMethod(): UseMutationResult<unknown, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<unknown, ApiError, string>({
    mutationFn: (providerId) => authCall(() => authClient.unlinkAccount({ providerId })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: authAccountsKey }),
  });
}
