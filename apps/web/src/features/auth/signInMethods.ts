import { useQuery } from '@tanstack/react-query';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import { offeredSignInMethodsQuery } from '../profile/queries';
import { authCall, authClient } from './client';

/** The code better-auth redirects back with when a new sign-in method's email belongs to an existing account. */
export const EMAIL_ALREADY_USED = 'EMAIL_ALREADY_USED';

/**
 * Reads the `error` a sign-in refusal comes back with: only whether it is the email-used code, never the value itself,
 * so nothing from the address bar is rendered. Compared case-insensitively (better-auth may lower-case codes).
 */
export function isEmailUsedCode(value: unknown): boolean {
  return typeof value === 'string' && value.toUpperCase() === EMAIL_ALREADY_USED;
}

/** The methods the deployment offers; `undefined` while loading or when the read fails (the page then offers GitHub). */
export function useSignInMethods(): SignInMethodsDto | undefined {
  return useQuery(offeredSignInMethodsQuery).data;
}

/**
 * Starts the sign-in with one OIDC provider: better-auth 1.7 serves generic OAuth providers through `sign-in/social`
 * (the provider id is the `provider`), answers with the authorize URL and the page moves there.
 */
export function signInWithOidc(providerId: string, callbackURL: string, errorCallbackURL: string): Promise<unknown> {
  return authCall(() =>
    authClient.$fetch('/sign-in/social', {
      method: 'POST',
      body: { provider: providerId, callbackURL, errorCallbackURL },
    }),
  );
}
