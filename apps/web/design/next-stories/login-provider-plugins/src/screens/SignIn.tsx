import type { ReactNode } from 'react';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import { Banner, Button, CommandChip, Icon, StatusBadge, TicketRef } from '@/ds';
import { Brand, StepLine, StepList } from '@/components';
import { ProviderMark } from '@/components/ProviderMark';
import styles from '@/screens/Screens.module.css';

const GITHUB_ONLY_TITLE = 'Hand GitHub issues to Claude Code, and watch every run live.';

export interface SignInProps {
  signInHref: string;
  /** Starts the sign-in in script (the app's GitHub social sign-in); the link stays the no-script fallback. */
  onSignIn?: () => void;
  /** The sign-in methods the deployment offers; GitHub alone when absent. */
  methods?: SignInMethodsDto;
  /** Starts the sign-in with one configured OIDC provider (its id). */
  onSignInWith?: (methodId: string) => void;
  /** The OIDC provider whose sign-in is in flight (its button reads "Signing in…"). */
  pending?: string | null;
  /**
   * A failed sign-in (announced); the button stays so the user can try again. A string becomes the banner title;
   * any other node (such as `SignInNoInvitationError`) is rendered as given.
   */
  error?: ReactNode;
}

export function SignIn({
  signInHref,
  onSignIn,
  methods = { github: true, oidc: [] },
  onSignInWith,
  pending = null,
  error,
}: SignInProps) {
  // With an operator-configured identity provider the page no longer speaks of GitHub alone.
  const several = methods.oidc.length > 0;
  return (
    <main id="main" className={styles.signIn}>
      <div className={styles.signInLeft}>
        <Brand size={26} />
        <div className={styles.signInCopy}>
          <h1>{several ? 'Hand tickets to Claude Code, and watch every run live.' : GITHUB_ONLY_TITLE}</h1>
          <p className={`muted ${styles.lead}`}>
            {several ? 'Comment a command on a ticket' : 'Comment a command on an issue'}. Agent Desk starts the
            matching skill in its own container, links the run back to the ticket, and lets you step into the terminal
            when the agent needs you.
          </p>
          <div className={styles.cta}>
            {error && (typeof error === 'string' ? <Banner tone="err" live="assertive" title={error} /> : error)}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {methods.github && (
                <Button
                  variant="primary"
                  size="lg"
                  icon="github"
                  href={signInHref}
                  onClick={
                    onSignIn &&
                    ((e) => {
                      e.preventDefault();
                      onSignIn();
                    })
                  }
                >
                  Sign in with GitHub
                </Button>
              )}
              {methods.oidc.map((m) => {
                const busy = pending === m.id;
                return (
                  <Button
                    key={m.id}
                    size="lg"
                    disabled={busy}
                    aria-busy={busy || undefined}
                    onClick={() => onSignInWith?.(m.id)}
                  >
                    <ProviderMark provider={{ id: m.id, displayName: m.name, logo: null }} size="sm" />
                    {busy ? 'Signing in…' : `Sign in with ${m.name}`}
                  </Button>
                );
              })}
            </div>
            <p className={`faint ${styles.privacy}`}>
              {several
                ? 'We read your name and email from the account you choose. Nothing else.'
                : 'We read your GitHub login and the repositories you install the app on. Nothing else.'}
            </p>
          </div>
        </div>
        <p className={`faint ${styles.poc}`}>Proof of concept.</p>
      </div>
      <section className={styles.signInRight} aria-labelledby="two-runs">
        <p id="two-runs" className={`muted ${styles.kicker}`}>
          One ticket, two runs
        </p>
        <StepList
          items={[
            <>
              <span>
                You comment <CommandChip>/code-build</CommandChip> on
              </span>
              <StepLine>
                <TicketRef kind="issue" number={142} />
                <b style={{ fontWeight: 600 }}>Export invoices as CSV from the billing page</b>
              </StepLine>
            </>,
            <StepLine>
              <StatusBadge status="running" />
              <span className="muted">Run 60 builds the feature and opens</span>
              <TicketRef kind="pr" number={148} />
            </StepLine>,
            <span>
              The agent comments <CommandChip>/code-review</CommandChip> on the PR, which starts the next run
            </span>,
            <StepLine>
              <StatusBadge status="idle" variant="pill">
                Needs you
              </StatusBadge>
              <span className="muted">Run 62 asks you one question in the terminal</span>
            </StepLine>,
          ]}
        />
      </section>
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
