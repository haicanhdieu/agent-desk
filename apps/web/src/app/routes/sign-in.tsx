import { NO_INVITATION_CODE } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute, redirect as redirectTo } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { authClient } from '@/features/auth/client';
import { safeRedirect } from '@/features/auth/redirect';
import { sessionQuery } from '@/features/auth/session';
import { EMAIL_ALREADY_USED, isEmailUsedCode, signInWithOidc, useSignInMethods } from '@/features/auth/signInMethods';
import { SignIn, SignInNoInvitationError } from '@/screens';
import { SignInEmailUsedError, SignInFailedError } from '@/screens/SignIn';

// `redirect` keeps only same-origin relative paths; anything else (absolute, protocol-relative, `/\host`) is dropped.
// `error` (the refusal better-auth redirects with) keeps only whether it is the no-invitation code: any other value
// is `'other'`, so the value itself is never rendered.
type SignInError = 'no_invitation' | typeof EMAIL_ALREADY_USED | 'other';

const SignInSearch = z.object({
  redirect: z
    .unknown()
    .transform((v) => safeRedirect(v))
    .optional(),
  error: z
    .unknown()
    .transform((v): SignInError =>
      v === NO_INVITATION_CODE ? NO_INVITATION_CODE : isEmailUsedCode(v) ? EMAIL_ALREADY_USED : 'other',
    )
    .optional(),
  // The id of the request the api refused, so a person can quote it: kept only if it is a plain id.
  requestId: z
    .unknown()
    .transform((v) => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : undefined))
    .optional(),
});

export const Route = createFileRoute('/sign-in')({
  // Always returns the keys: match search merges over the root's raw params, so an omitted key would let the raw
  // `redirect`, `error` or `requestId` through.
  validateSearch: (
    search,
  ): { redirect?: string | undefined; error?: SignInError | undefined; requestId?: string | undefined } =>
    SignInSearch.parse(search),
  // Already signed in: on to the landing org (`/` redirects there). A failed session check shows the page.
  beforeLoad: async ({ context: { queryClient } }) => {
    const session = await queryClient.ensureQueryData(sessionQuery).catch(() => null);
    if (session) throw redirectTo({ to: '/' });
  },
  // The sign-in page draws its own layout: the shell never owns it, whatever a boundary reports.
  staticData: { chrome: { mode: 'none' } },
  component: SignInPage,
});

function SignInPage() {
  const { redirect, error, requestId } = Route.useSearch();
  const href = Route.fullPath + (redirect === undefined ? '' : `?redirect=${encodeURIComponent(redirect)}`);
  const [failed, setFailed] = useState(false);
  // better-auth answers with the GitHub authorize URL and its redirect plugin moves the page there. A failure comes
  // back as `error` (or a thrown network error): shown, so the click is never silently lost. A refusal after the
  // GitHub round trip comes back to this page as `?error=…` (`errorCallbackURL`), keeping `redirect`.
  const signIn = () => {
    setFailed(false);
    authClient.signIn
      .social({ provider: 'github', callbackURL: redirect ?? '/', errorCallbackURL: href })
      .then((res) => setFailed(Boolean(res.error)))
      .catch(() => setFailed(true));
  };
  const methods = useSignInMethods();
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ requestId?: string | undefined } | null>(null);
  // An OIDC provider: the same round trip as GitHub; its refusals come back as `?error=…` too.
  const signInWith = (providerId: string) => {
    setFailure(null);
    setPending(providerId);
    signInWithOidc(providerId, redirect ?? '/', href).catch((cause: unknown) => {
      setPending(null);
      setFailure({ requestId: cause instanceof ApiError ? cause.requestId : undefined });
    });
  };
  const shown =
    failure !== null ? (
      <SignInFailedError requestId={failure.requestId} />
    ) : error === 'other' && requestId !== undefined ? (
      <SignInFailedError requestId={requestId} />
    ) : failed || error === 'other' ? (
      'Sign-in failed'
    ) : error === NO_INVITATION_CODE ? (
      <SignInNoInvitationError />
    ) : error === EMAIL_ALREADY_USED ? (
      <SignInEmailUsedError />
    ) : undefined;
  return (
    <SignIn
      signInHref={href}
      onSignIn={signIn}
      {...(methods ? { methods } : {})}
      onSignInWith={signInWith}
      pending={pending}
      error={shown}
    />
  );
}
