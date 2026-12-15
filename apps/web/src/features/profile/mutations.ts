import type { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { z } from 'zod';
import { authCall, authClient } from '../auth/client';
import { authAccountsKey } from './queries';

// No optimistic updates: the server decides refusals, so a row changes only after it has answered.

/** The browser's address bar; a test replaces `assign` to see where the page would go. */
export const browser = {
  assign: (url: string): void => window.location.assign(url),
};

const PROFILE_PATH = '/profile';

const AuthAccountIds = z.array(z.object({ id: z.string(), providerId: z.string() }));

export interface SignInMethodTarget {
  /** The login method's slug. */
  id: string;
}

/** Adds a sign-in method: better-auth sends the page to the provider and brings it back to Profile. */
export function useAddSignInMethod(): UseMutationResult<unknown, ApiError, SignInMethodTarget> {
  const queryClient = useQueryClient();
  return useMutation<unknown, ApiError, SignInMethodTarget>({
    mutationFn: (method) =>
      authCall(() =>
        // better-auth links every login method through `link-social`, by its slug.
        authClient.$fetch('/link-social', {
          method: 'POST',
          body: { provider: method.id, callbackURL: PROFILE_PATH, errorCallbackURL: PROFILE_PATH },
        }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: authAccountsKey }),
  });
}

/** Removes a sign-in method; better-auth refuses the last one (400 `FAILED_TO_UNLINK_LAST_ACCOUNT`). */
export function useRemoveSignInMethod(): UseMutationResult<unknown, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<unknown, ApiError, string>({
    // better-auth removes an account by its own id, so the person's account for this provider is looked up first.
    mutationFn: async (providerId) => {
      const accounts = AuthAccountIds.parse(await authCall(() => authClient.listAccounts()));
      const account = accounts.find((a) => a.providerId === providerId);
      // No account for this provider: the id is passed as is and better-auth answers ACCOUNT_NOT_FOUND.
      return authCall(() => authClient.unlinkAccount({ accountId: account?.id ?? providerId }));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: authAccountsKey }),
  });
}
