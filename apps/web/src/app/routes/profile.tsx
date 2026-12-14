import { ApiError } from '@agentdesk/contracts/client';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { toastFromError } from '@/app/boundaries';
import { useToast } from '@/ds';
import { orgsQuery, sessionQuery } from '@/features/auth/session';
import { useAddSignInMethod, useRemoveSignInMethod } from '@/features/profile/mutations';
import { offeredSignInMethodsQuery } from '@/features/auth/signInMethods';
import { authAccountsQuery, toSignInMethodViews } from '@/features/profile/queries';
import { Profile, type ProfileBanner } from '@/screens/Profile';

// The person's own page, outside `/o/$org` like `/invitations`: the ways to sign in. Session-scoped data only. A refused
// add comes back here with `?error=<code>`; it is read once into a banner and the query is cleared, so a reload does
// not repeat it.

interface ProfileSearch {
  /** better-auth's refusal code for adding a sign-in method (`errorCallbackURL`); only its presence is used. */
  error?: string;
}

export const Route = createFileRoute('/profile')({
  staticData: { chrome: { mode: 'standard', scope: 'personal', crumb: 'Profile' } },
  // Keeps only the plain string the return can carry; everything else in the address is dropped.
  validateSearch: (search): ProfileSearch => {
    const { error } = search;
    return typeof error === 'string' ? { error } : {};
  },
  loader: ({ context: { queryClient } }) =>
    Promise.all([queryClient.ensureQueryData(sessionQuery), queryClient.ensureQueryData(orgsQuery)]).then(() => null),
  component: ProfilePage,
});

const requestIdOf = (e: unknown): string | undefined => (e instanceof ApiError ? e.requestId : undefined);

function ProfilePage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const toast = useToast();
  const offered = useQuery(offeredSignInMethodsQuery);
  const authAccounts = useQuery(authAccountsQuery);
  const addMethod = useAddSignInMethod();
  const removeMethod = useRemoveSignInMethod();
  const toastError = (e: unknown) => toast.show(toastFromError(e));

  // The refusal is read once, on arrival.
  const [addFailed] = useState(() => search.error !== undefined);
  const [notice, setNotice] = useState<ProfileBanner | null | undefined>(undefined);
  const banner: ProfileBanner | null = notice !== undefined ? notice : addFailed ? { kind: 'addFailed' } : null;

  useEffect(() => {
    if (!addFailed) return;
    document.getElementById('main')?.querySelector('h1')?.focus();
    void navigate({ to: '/profile', search: {}, replace: true });
    // Once, on arrival: the refusal is state from then on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The page draws its own loading and error states, so the queries do not suspend.
  const failed = [offered, authAccounts].find((q) => q.isError);
  const ready = offered.data !== undefined && authAccounts.data !== undefined;
  const state = failed ? 'error' : ready ? 'ready' : 'loading';

  return (
    <Profile
      state={state}
      methods={offered.data && authAccounts.data ? toSignInMethodViews(offered.data, authAccounts.data) : []}
      banner={banner}
      requestId={requestIdOf(failed?.error)}
      onRetry={() => {
        for (const q of [offered, authAccounts]) if (q.isError) void q.refetch();
      }}
      addingMethodId={addMethod.isPending ? addMethod.variables.id : undefined}
      onAddMethod={(m) => {
        setNotice(null);
        addMethod.mutate({ id: m.id }, { onError: toastError });
      }}
      onRemoveMethod={(m) => {
        setNotice(null);
        removeMethod.mutate(m.id, {
          onError: (e) =>
            setNotice({ kind: 'removeFailed', method: m.name, ...(requestIdOf(e) && { requestId: requestIdOf(e) }) }),
        });
      }}
    />
  );
}
