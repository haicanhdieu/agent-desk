import type { ReactNode } from 'react';
import { Banner, Button, Icon, Skeleton } from '@/ds';
import { Brand } from '@/components';
import { FirstRunSetup, type FirstRunView } from '@/components/FirstRunSetup';
import { ProviderMark } from '@/components/ProviderMark';
import type { SignInOffers } from '@/features/auth/signInOffers';
import styles from '@/screens/SignInPage.module.css';

/** What the sign-in page knows about the enabled methods. */
export type SignInMethodsView =
  { kind: 'loading' } | { kind: 'error'; onRetry: () => void } | { kind: 'ready'; offers: SignInOffers };

export interface SignInProps {
  methods: SignInMethodsView;
  /** Starts the sign-in with one method (its slug). */
  onSignInWith?: (methodId: string) => void;
  /** The method whose sign-in is in flight (its button reads "Signing in…"). */
  pending?: string | null;
  /**
   * A failed sign-in (announced); the buttons stay so the user can try again. A string becomes the banner title;
   * any other node (such as `SignInNoInvitationError`) is rendered as given.
   */
  error?: ReactNode;
  /** The first-run setup panel; shown instead of the buttons while `offers.setupRequired`. */
  setup?: FirstRunView;
}

const PRODUCT_VALUE = 'Hand tickets to Claude Code, and watch every run live in its own container.';

/** The sign-in page: one centered column with a button per enabled method, or the first-run setup panel. */
export function SignIn({ methods, onSignInWith, pending = null, error, setup }: SignInProps) {
  const settingUp = methods.kind === 'ready' && methods.offers.setupRequired && setup !== undefined;
  return (
    <main id="main" className={styles.page}>
      <div className={styles.column}>
        <Brand size={26} />
        <h1>{settingUp ? 'Set up how people sign in' : 'Sign in to Agent Desk'}</h1>
        <p className={`muted ${styles.lead}`}>
          {settingUp
            ? 'No sign-in method exists yet. Create the first one with the setup code from your operator.'
            : PRODUCT_VALUE}
        </p>
        {error && (typeof error === 'string' ? <Banner tone="err" live="assertive" title={error} /> : error)}
        {methods.kind === 'loading' && (
          <div className={styles.methods} aria-busy="true" role="status" aria-label="Loading sign-in methods">
            <span aria-hidden="true">
              <Skeleton variant="block" height={40} width="100%" />
            </span>
            <span aria-hidden="true">
              <Skeleton variant="block" height={40} width="100%" />
            </span>
          </div>
        )}
        {methods.kind === 'error' && (
          <Banner
            tone="err"
            live="assertive"
            icon={<Icon name="warning" size={18} />}
            title="Could not load sign-in methods"
            actions={
              <Button size="sm" onClick={methods.onRetry}>
                Retry
              </Button>
            }
          />
        )}
        {methods.kind === 'ready' && settingUp && <FirstRunSetup view={setup} />}
        {methods.kind === 'ready' && !settingUp && methods.offers.methods.length === 0 && (
          <Banner
            tone="warn"
            live="polite"
            icon={<Icon name="warning" size={18} />}
            title="No sign-in method is set up. Ask a platform admin."
          />
        )}
        {methods.kind === 'ready' && !settingUp && methods.offers.methods.length > 0 && (
          <div className={styles.methods}>
            {methods.offers.methods.map((m, i) => {
              const busy = pending === m.id;
              return (
                <Button
                  key={m.id}
                  variant={i === 0 ? 'primary' : 'default'}
                  size="lg"
                  disabled={busy}
                  aria-busy={busy || undefined}
                  onClick={() => onSignInWith?.(m.id)}
                >
                  <ProviderMark kind={m.logo} label={m.name} size="sm" />
                  {busy ? 'Signing in…' : `Sign in with ${m.name}`}
                </Button>
              );
            })}
          </div>
        )}
        {methods.kind === 'ready' && !settingUp && methods.offers.methods.length > 0 && (
          <p className={`faint ${styles.privacy}`}>
            We read your name and email from the account you choose. Nothing else.
          </p>
        )}
      </div>
    </main>
  );
}

/** The refusal after a sign-up without an invitation (`/sign-in?error=no_invitation`). */
export function SignInNoInvitationError() {
  return (
    <Banner
      tone="err"
      live="assertive"
      icon={<Icon name="warning" size={18} />}
      title="No invitation found for your email"
    >
      Ask an owner or admin of your organization to invite you, then sign in again.
    </Banner>
  );
}

/** A failed sign-in (`Sign-in failed`) with the support reference, when the server sent one. */
export function SignInFailedError({ requestId }: { requestId?: string | undefined }) {
  return (
    <Banner tone="err" live="assertive" icon={<Icon name="warning" size={18} />} title="Sign-in failed">
      {requestId !== undefined && <span style={{ fontSize: 'var(--fs-12)' }}>Request ID: {requestId}</span>}
    </Banner>
  );
}

/** The refusal when a new sign-in method's email belongs to an existing account: nothing is merged or created. */
export function SignInEmailUsedError() {
  return (
    <Banner
      tone="err"
      live="assertive"
      icon={<Icon name="warning" size={18} />}
      title="This email already has an Agent Desk account."
    >
      Sign in the way you did before, then add this method from your profile.
    </Banner>
  );
}
