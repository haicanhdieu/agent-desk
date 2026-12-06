import { ApiError } from '@agentdesk/contracts/client';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { toastFromError } from '@/app/boundaries';
import { useToast } from '@/ds';
import { orgsQuery, sessionQuery } from '@/features/auth/session';
import {
  forgetLinkingProvider,
  parseLinkReturn,
  readLinkingProvider,
  ownLoginOf,
  type LinkReturn,
} from '@/features/profile/linkReturn';
import {
  useAddSignInMethod,
  useRemoveSignInMethod,
  useStartLink,
  useUnlinkAccount,
} from '@/features/profile/mutations';
import {
  authAccountsQuery,
  linkedAccountsQuery,
  offeredSignInMethodsQuery,
  profileProvidersQuery,
  toSignInMethodViews,
} from '@/features/profile/queries';
import { Profile, type ProfileBanner, type ProfileUnlink } from '@/screens/Profile';

// The person's own page, outside `/o/$org` like `/invitations`: linked accounts per identity provider and the ways to
// sign in. Session-scoped data only. The provider's redirect comes back here with `?link=<result>[&login=<name>]`;
// the result is read once into a banner and the query is cleared, so a reload does not repeat it.
interface ProfileSearch {
  link?: string;
  login?: string;
  /** better-auth's refusal code for adding a sign-in method (`errorCallbackURL`); only its presence is used. */
  error?: string;
}

export const Route = createFileRoute('/profile')({
  staticData: { chrome: { mode: 'standard', scope: 'personal', crumb: 'Profile' } },
  // Keeps only the two plain strings the return can carry; `parseLinkReturn` decides what they mean.
  validateSearch: (search): ProfileSearch => {
    const { link, login, error } = search;
    return {
      ...(typeof link === 'string' && { link }),
      ...(typeof login === 'string' && { login }),
      ...(typeof error === 'string' && { error }),
    };
  },
  loader: ({ context: { queryClient } }) =>
    Promise.all([queryClient.ensureQueryData(sessionQuery), queryClient.ensureQueryData(orgsQuery)]).then(() => null),
  component: ProfilePage,
});

const requestIdOf = (e: unknown): string | undefined => (e instanceof ApiError ? e.requestId : undefined);

/**
 * What the return shows above the sections; a refusal names the provider the person asked for. A name from the address
 * is shown only when it is one of the person's own accounts (`own`).
 */
function bannerOf(ret: LinkReturn, providerId: string, own: string | undefined): ProfileBanner | null {
  if (ret.result === 'linked') return { kind: 'linked', login: own };
  if (ret.result === 'already_yours') return { kind: 'already_yours', login: own };
  if (ret.result === 'linked_to_other') return { kind: 'linked_to_other', providerId };
  return null;
}

function ProfilePage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const toast = useToast();
  const linked = useQuery(linkedAccountsQuery);
  const providers = useQuery(profileProvidersQuery);
  const offered = useQuery(offeredSignInMethodsQuery);
  const authAccounts = useQuery(authAccountsQuery);
  const startLink = useStartLink();
  const unlinkAccount = useUnlinkAccount();
  const addMethod = useAddSignInMethod();
  const removeMethod = useRemoveSignInMethod();
  const toastError = (e: unknown) => toast.show(toastFromError(e));

  // The return is read once, on arrival. The provider remembered at link start names a refusal.
  const [returned] = useState(() => ({
    ret: parseLinkReturn(search),
    providerId: readLinkingProvider(),
    addFailed: search.error !== undefined,
  }));
  const [notice, setNotice] = useState<ProfileBanner | null | undefined>(undefined);
  const [unlink, setUnlink] = useState<ProfileUnlink | null>(null);
  // The page draws its own loading and error states, so the queries do not suspend.
  const firstProvider = linked.data?.[0]?.provider ?? '';
  const banner: ProfileBanner | null =
    notice !== undefined
      ? notice
      : returned.addFailed
        ? { kind: 'addFailed' }
        : returned.ret === null
          ? null
          : bannerOf(returned.ret, returned.providerId ?? firstProvider, ownLoginOf(returned.ret.login, linked.data));

  useEffect(() => {
    if (returned.ret === null && !returned.addFailed) return;
    forgetLinkingProvider();
    if (returned.ret?.result === 'failed') toast.show({ tone: 'err', title: 'Could not link the account' });
    document.getElementById('main')?.querySelector('h1')?.focus();
    void navigate({ to: '/profile', search: {}, replace: true });
    // Once, on arrival: the return is state from then on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const failed = [linked, providers, offered, authAccounts].find((q) => q.isError);
  const ready =
    linked.data !== undefined &&
    providers.data !== undefined &&
    offered.data !== undefined &&
    authAccounts.data !== undefined;
  const state = failed ? 'error' : ready ? 'ready' : 'loading';

  const installed = new Set((providers.data ?? []).map((p) => p.id));
  const groups = linked.data ?? [];

  const confirmUnlink = () => {
    if (unlink === null) return;
    const { account, providerId } = unlink;
    setUnlink({ account, providerId, phase: 'unlinking' });
    unlinkAccount.mutate(account.id, {
      onSuccess: () => setUnlink(null),
      onError: (e) =>
        setUnlink({ account, providerId, phase: 'failed', ...(requestIdOf(e) && { requestId: requestIdOf(e) }) }),
    });
  };

  return (
    <Profile
      state={state}
      providers={providers.data ?? []}
      groups={groups}
      methods={offered.data && authAccounts.data ? toSignInMethodViews(offered.data, authAccounts.data) : []}
      banner={banner}
      requestId={requestIdOf(failed?.error)}
      onRetry={() => {
        for (const q of [linked, providers, offered, authAccounts]) if (q.isError) void q.refetch();
      }}
      linkingProviderId={startLink.isPending ? startLink.variables : undefined}
      unavailableProviderIds={groups.map((g) => g.provider).filter((id) => !installed.has(id))}
      onLink={(provider) => startLink.mutate(provider.id, { onError: toastError })}
      addingMethodId={addMethod.isPending ? addMethod.variables.id : undefined}
      onAddMethod={(m) => {
        setNotice(null);
        addMethod.mutate({ id: m.id, kind: m.id === 'github' ? 'github' : 'oidc' }, { onError: toastError });
      }}
      onRemoveMethod={(m) => {
        setNotice(null);
        removeMethod.mutate(m.id, {
          onError: (e) =>
            setNotice({ kind: 'removeFailed', method: m.name, ...(requestIdOf(e) && { requestId: requestIdOf(e) }) }),
        });
      }}
      unlink={unlink}
      onUnlink={(account, providerId) => setUnlink({ account, providerId, phase: 'confirm' })}
      onConfirmUnlink={confirmUnlink}
      onCancelUnlink={() => setUnlink(null)}
    />
  );
}
