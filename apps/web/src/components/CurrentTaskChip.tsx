import type { ActivitySource } from '../mocks/types';
import styles from './CurrentTaskChip.module.css';

export const SOURCE_LABEL: Record<ActivitySource, string> = {
  declared: 'Declared',
  delegated: 'Delegated',
  observed: 'Observed',
};

export interface CurrentTaskChipProps {
  /** "Working on" while the run is running; "Still on" while it is idle with an active helper. */
  lead: 'Working on' | 'Still on';
  /** Untrusted agent text: plain text only, already redacted and cut by the worker. */
  text: string;
  source: ActivitySource;
}

/** The run header's current task. The caller draws nothing when the run has no task to show. */
export function CurrentTaskChip({ lead, text, source }: CurrentTaskChipProps) {
  return (
    <span
      className={[styles.chip, lead === 'Still on' && styles.still].filter(Boolean).join(' ')}
      role="group"
      aria-label={`${lead}: ${text} (${SOURCE_LABEL[source]})`}
      title={text}
    >
      <span className={styles.lead}>{lead}</span>
      <span className={styles.text}>{text}</span>
      <span className={styles.src}>{SOURCE_LABEL[source]}</span>
    </span>
  );
}
