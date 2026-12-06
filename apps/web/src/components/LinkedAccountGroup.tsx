import { useEffect, useId, useRef } from 'react';
import type { LinkedAccountDto, LinkedAccountsDto } from '@agentdesk/contracts';
import { Button, Icon, InlineStatus } from '@/ds';
import { LinkedAccountRow, type LinkedProvider } from './LinkedAccountRow';
import { ProviderMark } from './ProviderMark';
import styles from './LinkedAccountGroup.module.css';

export interface LinkedAccountGroupProps {
  provider: LinkedProvider;
  /** The accounts the person linked at this provider; several are allowed. */
  accounts: LinkedAccountDto[];
  /** The projects that cannot start runs from this person until they link here; read only when `accounts` is empty. */
  neededBy: LinkedAccountsDto[number]['neededBy'];
  /** The provider's plugin is not installed on this deployment: accounts can be unlinked, none can be linked. */
  unavailable?: boolean;
  /** A link is in flight: the Link button is busy. */
  linking?: boolean;
  onLink: (provider: LinkedProvider) => void;
  /** Asks to unlink one account; the route confirms before it unlinks. */
  onUnlink: (account: LinkedAccountDto, provider: LinkedProvider) => void;
}

/**
 * One provider on Profile: its name as the heading of a section, one row per linked account, then Link (or "Link another")
 * with the reason for the extra account. An empty group reads "Not linked" and names the projects that need it. When an
 * account disappears and focus was lost with it, focus moves to the next row's Unlink, or to Link when none is left.
 */
export function LinkedAccountGroup({
  provider,
  accounts,
  neededBy,
  unavailable = false,
  linking = false,
  onLink,
  onUnlink,
}: LinkedAccountGroupProps) {
  const headingId = useId();
  const name = provider.displayName;
  const listRef = useRef<HTMLUListElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previous = useRef(accounts);

  useEffect(() => {
    const before = previous.current;
    previous.current = accounts;
    const goneAt = before.findIndex((b) => !accounts.some((a) => a.id === b.id));
    if (goneAt === -1) return;
    const active = document.activeElement;
    // Focus that is somewhere on purpose stays; only focus lost with the removed row is put back.
    if (active !== null && active !== document.body) return;
    const nextId = before.slice(goneAt + 1).find((b) => accounts.some((a) => a.id === b.id))?.id;
    const target =
      (nextId === undefined
        ? null
        : listRef.current?.querySelector<HTMLElement>(`[data-account-id="${nextId}"] button`)) ??
      actionsRef.current?.querySelector<HTMLElement>('button') ??
      headingRef.current;
    target?.focus();
  }, [accounts]);

  const linked = accounts.length > 0;
  return (
    <section className={styles.group} aria-labelledby={headingId}>
      <div className={styles.head}>
        <ProviderMark provider={provider} size="md" />
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className={styles.name}>
          {name}
        </h3>
        {unavailable && (
          <InlineStatus tone="off" icon={<Icon name="info" size={12} />}>
            Unavailable
          </InlineStatus>
        )}
      </div>
      {linked ? (
        <ul ref={listRef} className={styles.rows}>
          {accounts.map((a) => (
            <LinkedAccountRow key={a.id} account={a} provider={provider} onUnlink={(acc) => onUnlink(acc, provider)} />
          ))}
        </ul>
      ) : (
        <div className={styles.notLinked}>
          <span className="muted">Not linked</span>
          {neededBy.length > 0 && (
            <span className={styles.neededBy}>Needed by {neededBy.map((p) => p.projectName).join(', ')}</span>
          )}
        </div>
      )}
      {unavailable ? (
        <p className={`${styles.note} ${styles.unavailableNote}`}>
          {name} is unavailable on this deployment. You can still unlink an account, but you cannot link one until it is
          back.
        </p>
      ) : (
        <div ref={actionsRef} className={styles.actions}>
          <Button disabled={linking} aria-busy={linking || undefined} onClick={() => onLink(provider)}>
            {linking ? 'Linking…' : linked ? `Link another ${name} account` : 'Link'}
          </Button>
          {linked && (
            <span className={styles.note}>
              Sign out of {name} first, or pick another account there, to link a different one.
            </span>
          )}
        </div>
      )}
    </section>
  );
}
