import { LabelChip } from '@/ds';
import styles from './CapabilityChips.module.css';

export interface CapabilityChipsProps {
  /** What the provider (or the connection) can do; a tool with neither shows no chips. */
  capabilities: { code: boolean; board: boolean };
  /** Names the list for a screen reader ("Capabilities of GitHub"). */
  providerName?: string;
}

const CHIPS = [
  ['code', 'Repository'],
  ['board', 'Board'],
] as const;

/** What a plugin offers: Repository (a code host), Board (tickets). Text only. */
export function CapabilityChips({ capabilities, providerName }: CapabilityChipsProps) {
  return (
    <ul
      className={styles.chips}
      aria-label={providerName === undefined ? 'Capabilities' : `Capabilities of ${providerName}`}
    >
      {CHIPS.filter(([key]) => capabilities[key]).map(([key, label]) => (
        <li key={key}>
          <LabelChip name={label} />
        </li>
      ))}
    </ul>
  );
}
