import { Button, Skeleton } from '@/ds';
import styles from './Screens.module.css';

export type ProviderReturnView = { kind: 'working' } | { kind: 'missing' } | { kind: 'failed'; requestId?: string };

export interface ProviderReturnProps {
  state: ProviderReturnView;
  /** What is being finished, in words: "connection" or "account link". */
  what: string;
  /** Where the person can start again. */
  restartHref: string;
  restartLabel: string;
}

/** The landing page for a provider that hands its result back in the address: finishing, nothing to finish, or failed. */
export function ProviderReturn({ state, what, restartHref, restartLabel }: ProviderReturnProps) {
  if (state.kind === 'working') {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol} role="status" aria-busy="true">
          <Skeleton variant="block" height={32} width={260} />
          <p className="muted">{`Finishing your ${what}…`}</p>
        </div>
      </main>
    );
  }
  const title = state.kind === 'missing' ? `Nothing to finish` : `The ${what} was not finished`;
  const text =
    state.kind === 'missing'
      ? `This page finishes a ${what} after the provider sends you back. Start again from Agent Desk.`
      : `The provider's answer was refused or has expired. Start again.${state.requestId ? ` Request ${state.requestId}.` : ''}`;
  return (
    <main id="main" className={styles.emptyNotice}>
      <div className={styles.emptyNoticeCol}>
        <h1>{title}</h1>
        <p className="muted" role={state.kind === 'failed' ? 'alert' : undefined}>
          {text}
        </p>
        <div className={styles.welcomeActions}>
          <Button variant="primary" size="lg" href={restartHref}>
            {restartLabel}
          </Button>
        </div>
      </div>
    </main>
  );
}
