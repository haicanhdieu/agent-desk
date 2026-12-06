import type { LinkedAccountDto, ProviderDto } from '@agentdesk/contracts';
import { Button } from '@/ds';
import styles from './LinkedAccountGroup.module.css';

/** What a linked-account group needs of a provider: its id, its name and its logo (from the provider's plugin). */
export type LinkedProvider = Pick<ProviderDto, 'id' | 'displayName' | 'logo'>;

export interface LinkedAccountRowProps {
  account: LinkedAccountDto;
  provider: LinkedProvider;
  onUnlink: (account: LinkedAccountDto) => void;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "3 Nov 2026", in UTC so the same instant reads the same for everyone. */
function linkedOn(iso: string): string {
  const at = new Date(iso);
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
}

/**
 * One account the person linked at a provider: "@login", when it was linked and Unlink, which asks first. As a list
 * item; the login is the provider's text and is shown as text only.
 */
export function LinkedAccountRow({ account, provider, onUnlink }: LinkedAccountRowProps) {
  return (
    <li className={styles.row} data-account-id={account.id}>
      <div className={styles.who}>
        <span className={styles.login}>@{account.login}</span>
        <span className={styles.linkedAt}>Linked {linkedOn(account.linkedAt)}</span>
      </div>
      <Button aria-label={`Unlink @${account.login} (${provider.displayName})`} onClick={() => onUnlink(account)}>
        Unlink
      </Button>
    </li>
  );
}
