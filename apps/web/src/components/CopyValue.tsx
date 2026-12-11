import { useState } from 'react';
import { IconButton } from '@/ds';
import styles from './CopyValue.module.css';

export type CopyState = 'idle' | 'copied' | 'failed';

export const copyCopy = {
  copied: 'Copied',
  failed: 'Could not copy. Select the value and copy it by hand.',
} as const;

/** Copies text to the clipboard and says how it went. The clipboard can refuse (no permission, not a secure page). */
export function useCopy(value: string): { state: CopyState; copy: () => Promise<void> } {
  // The outcome is kept with the value it was for, so a changed value reads as idle again.
  const [result, setResult] = useState<{ state: CopyState; value: string }>({ state: 'idle', value });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setResult({ state: 'copied', value });
    } catch {
      setResult({ state: 'failed', value });
    }
  };
  return { state: result.value === value ? result.state : 'idle', copy };
}

/** "Copied", or what to do when the copy failed. Nothing while idle. */
export function CopyStatus({ state }: { state: CopyState }) {
  if (state === 'idle') return null;
  return (
    <span role="status" className={state === 'failed' ? `${styles.status} ${styles.failed}` : styles.status}>
      {copyCopy[state]}
    </span>
  );
}

export interface CopyValueProps {
  label: string;
  value: string;
}

/** A labelled value to copy into another tool, with a copy button. The value is text, never markup. */
export function CopyValue({ label, value }: CopyValueProps) {
  const { state, copy } = useCopy(value);
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <div className={styles.line}>
        <code className={styles.value}>{value}</code>
        <IconButton icon="copy" aria-label={`Copy ${label}`} onClick={() => void copy()} />
      </div>
      <CopyStatus state={state} />
    </div>
  );
}
