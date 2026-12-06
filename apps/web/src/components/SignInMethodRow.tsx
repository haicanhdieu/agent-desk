import { useId } from 'react';
import { Button, Icon, InlineStatus } from '@/ds';
import { ProviderMark } from './ProviderMark';
import styles from './LinkedAccountGroup.module.css';

/** One way to sign in, as Profile lists it: the name (from config for an OIDC provider) and whether it is added. */
export interface SignInMethodView {
  id: string;
  name: string;
  added: boolean;
  /** The only method the person has added: it cannot be removed. Decided by whoever holds the list (the route). */
  last?: boolean;
}

export interface SignInMethodRowProps {
  name: string;
  added: boolean;
  /** The only added method: it cannot be removed, or the person could not sign in again. */
  isLast: boolean;
  /** Adding is in flight: the Add button is busy. */
  adding: boolean;
  onAdd: () => void;
  onRemove: () => void;
}

/** One sign-in method as a list item: "Added" with Remove, or "Not added" with Add. */
export function SignInMethodRow({ name, added, isLast, adding, onAdd, onRemove }: SignInMethodRowProps) {
  const hintId = useId();
  const blocked = added && isLast;
  return (
    <li className={styles.method}>
      <ProviderMark provider={{ id: name, displayName: name, logo: null }} size="md" />
      <b className={styles.methodName}>{name}</b>
      {added ? (
        <InlineStatus tone="ok" icon={<Icon name="check" size={12} />}>
          Added
        </InlineStatus>
      ) : (
        <span className={styles.methodOff}>Not added</span>
      )}
      {added ? (
        <Button disabled={blocked} aria-describedby={blocked ? hintId : undefined} onClick={onRemove}>
          Remove
        </Button>
      ) : (
        <Button disabled={adding} aria-busy={adding || undefined} onClick={onAdd}>
          {adding ? 'Adding…' : 'Add'}
        </Button>
      )}
      {blocked && (
        <p id={hintId} className={styles.methodHint}>
          You need at least one way to sign in.
        </p>
      )}
    </li>
  );
}
