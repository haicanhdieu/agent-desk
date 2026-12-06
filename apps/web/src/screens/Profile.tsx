import type { LinkedAccountDto, LinkedAccountsDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Dialog, Icon, Skeleton } from '@/ds';
import { EmptyState } from '@/components/EmptyState';
import { LinkedAccountGroup } from '@/components/LinkedAccountGroup';
import type { LinkedProvider } from '@/components/LinkedAccountRow';
import { PageHeader } from '@/components/PageHeader';
import { RouteLoadError } from '@/components/RouteStates';
import { SignInMethodRow, type SignInMethodView } from '@/components/SignInMethodRow';
import groupStyles from '@/components/LinkedAccountGroup.module.css';
import styles from './Screens.module.css';

/** What a link attempt or a removal says above the sections; the rows below are the truth and stay as they are. */
export type ProfileBanner =
  | { kind: 'linked'; login?: string | undefined }
  | { kind: 'already_yours'; login?: string | undefined }
  | { kind: 'linked_to_other'; providerId: string }
  | { kind: 'addFailed' }
  | { kind: 'removeFailed'; method: string; requestId?: string | undefined };

/** The unlink the person is asked about: confirming, in flight, or refused by the server (the dialog stays open). */
export interface ProfileUnlink {
  account: LinkedAccountDto;
  providerId: string;
  phase: 'confirm' | 'unlinking' | 'failed';
  requestId?: string | undefined;
}

export interface ProfileProps {
  state: 'loading' | 'error' | 'ready';
  /** The providers installed on this deployment: their names and logos come from their plugins. */
  providers: readonly ProviderDto[];
  groups: LinkedAccountsDto;
  methods: readonly SignInMethodView[];
  banner?: ProfileBanner | null | undefined;
  /** The support reference of a failed load. */
  requestId?: string | undefined;
  onRetry: () => void;
  /** The provider whose link is in flight (its button is busy). */
  linkingProviderId?: string | undefined;
  /** Providers of a group whose plugin is not installed: accounts can be unlinked, none linked. */
  unavailableProviderIds?: readonly string[] | undefined;
  onLink: (provider: LinkedProvider) => void;
  /** The method whose Add is in flight. */
  addingMethodId?: string | undefined;
  onAddMethod: (method: SignInMethodView) => void;
  onRemoveMethod: (method: SignInMethodView) => void;
  unlink: ProfileUnlink | null;
  /** Asks to unlink an account: opens the confirm. */
  onUnlink: (account: LinkedAccountDto, providerId: string) => void;
  onConfirmUnlink: () => void;
  onCancelUnlink: () => void;
}

/** A provider id as a name when no plugin tells it: "gitlab" reads "Gitlab". */
const nameOf = (id: string) => `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/**
 * Profile: the signed-in person's linked accounts per provider and their sign-in methods, in the shell without an
 * organization. Presentational: the route owns the data, the link and sign-in flows and the confirm.
 */
export function Profile({
  state,
  providers,
  groups,
  methods,
  banner,
  requestId,
  onRetry,
  linkingProviderId,
  unavailableProviderIds = [],
  onLink,
  addingMethodId,
  onAddMethod,
  onRemoveMethod,
  unlink,
  onUnlink,
  onConfirmUnlink,
  onCancelUnlink,
}: ProfileProps) {
  const providerOf = (id: string): LinkedProvider =>
    providers.find((p) => p.id === id) ?? { id, displayName: nameOf(id), logo: null };
  const unlinkProvider = unlink === null ? null : providerOf(unlink.providerId);

  return (
    <>
      <main className={styles.shellMain} id="main">
        <PageHeader title="Profile" />
        {state === 'loading' && (
          <div className={groupStyles.narrow}>
            <div className={groupStyles.loading} aria-busy="true" role="status" aria-label="Loading">
              <span aria-hidden="true">
                <Skeleton variant="block" height={22} width={160} />
              </span>
              <span aria-hidden="true">
                <Skeleton variant="block" height={96} width="100%" />
              </span>
              <span aria-hidden="true">
                <Skeleton variant="block" height={96} width="100%" />
              </span>
              <span aria-hidden="true">
                <Skeleton variant="block" height={22} width={160} />
              </span>
              <span aria-hidden="true">
                <Skeleton variant="block" height={52} width="100%" />
              </span>
            </div>
          </div>
        )}
        {state === 'error' && <RouteLoadError title="Internal server error" requestId={requestId} onRetry={onRetry} />}
        {state === 'ready' && (
          <div className={groupStyles.narrow}>
            {banner && <ProfileNotice banner={banner} providerOf={providerOf} />}
            <section className={groupStyles.section} aria-labelledby="profile-linked">
              <h2 id="profile-linked" className={groupStyles.sectionTitle}>
                Linked accounts
              </h2>
              {groups.length === 0 ? (
                <EmptyState
                  title="Nothing to link yet"
                  body="None of the tools connected in your organizations needs a linked account."
                />
              ) : (
                <>
                  <p className={`muted ${groupStyles.intro}`}>
                    Link your accounts at the tools your projects use, so a command you comment starts a run as you. You
                    can link more than one account per tool.
                  </p>
                  <ul className={groupStyles.list}>
                    {groups.map((g) => (
                      <li key={g.provider}>
                        <LinkedAccountGroup
                          provider={providerOf(g.provider)}
                          accounts={g.accounts}
                          neededBy={g.neededBy}
                          unavailable={unavailableProviderIds.includes(g.provider)}
                          linking={linkingProviderId === g.provider}
                          onLink={onLink}
                          onUnlink={(account, provider) => onUnlink(account, provider.id)}
                        />
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
            <section className={groupStyles.section} aria-labelledby="profile-methods">
              <h2 id="profile-methods" className={groupStyles.sectionTitle}>
                Sign-in methods
              </h2>
              <ul className={groupStyles.list}>
                {methods.map((m) => (
                  <SignInMethodRow
                    key={m.id}
                    name={m.name}
                    added={m.added}
                    isLast={m.added && m.last === true}
                    adding={addingMethodId === m.id}
                    onAdd={() => onAddMethod(m)}
                    onRemove={() => onRemoveMethod(m)}
                  />
                ))}
              </ul>
            </section>
          </div>
        )}
      </main>
      {state === 'ready' && unlink !== null && unlinkProvider !== null && (
        <Dialog
          open
          width={480}
          title={`Unlink @${unlink.account.login}?`}
          onClose={unlink.phase === 'unlinking' ? () => undefined : onCancelUnlink}
          footer={
            <>
              <Button variant="ghost" disabled={unlink.phase === 'unlinking'} onClick={onCancelUnlink}>
                Cancel
              </Button>
              <Button
                variant="solid-danger"
                disabled={unlink.phase === 'unlinking'}
                aria-busy={unlink.phase === 'unlinking' || undefined}
                onClick={onConfirmUnlink}
              >
                {unlink.phase === 'unlinking' ? 'Unlinking…' : 'Unlink'}
              </Button>
            </>
          }
        >
          <div className={groupStyles.confirmBody}>
            {unlink.phase === 'failed' && (
              <Banner
                tone="err"
                icon={<Icon name="warning" size={16} />}
                live="assertive"
                centered
                title={`Could not unlink ${unlinkProvider.displayName}`}
              >
                {unlink.requestId !== undefined && (
                  <span className={groupStyles.request}>Request ID: {unlink.requestId}</span>
                )}
              </Banner>
            )}
            <p className={`muted ${groupStyles.confirmText}`}>
              Commands you comment as @{unlink.account.login} on {unlinkProvider.displayName} stop starting runs. Your
              other {unlinkProvider.displayName} accounts keep working.
            </p>
          </div>
        </Dialog>
      )}
    </>
  );
}

function ProfileNotice({ banner, providerOf }: { banner: ProfileBanner; providerOf: (id: string) => LinkedProvider }) {
  if (banner.kind === 'linked') {
    return (
      <Banner
        tone="ok"
        icon={<Icon name="check" size={16} />}
        live="polite"
        centered
        title={banner.login === undefined ? 'Linked' : `Linked @${banner.login}`}
      />
    );
  }
  const icon = <Icon name="warning" size={16} />;
  if (banner.kind === 'already_yours') {
    return (
      <Banner
        tone="err"
        icon={icon}
        live="assertive"
        centered
        title={
          banner.login === undefined
            ? 'That account is already linked to you.'
            : `@${banner.login} is already linked to you.`
        }
      />
    );
  }
  if (banner.kind === 'linked_to_other') {
    return (
      <Banner
        tone="err"
        icon={icon}
        live="assertive"
        centered
        title={`That ${providerOf(banner.providerId).displayName} account is already linked to another Agent Desk user.`}
      />
    );
  }
  if (banner.kind === 'addFailed') {
    return (
      <Banner
        tone="err"
        icon={icon}
        live="assertive"
        centered
        title="Could not add that sign-in method. The provider refused it or its email does not match yours."
      />
    );
  }
  return (
    <Banner tone="err" icon={icon} live="assertive" centered title={`Could not remove ${banner.method}`}>
      {banner.requestId !== undefined && <span className={groupStyles.request}>Request ID: {banner.requestId}</span>}
    </Banner>
  );
}
