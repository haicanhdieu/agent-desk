import { LabelChip } from '@/ds';
import styles from './ProviderCard.module.css';

export interface CapabilityChipsProps {
  /** What the provider (or the connection) can do; a tool with neither shows no chips. */
  capabilities: { code: boolean; board: boolean };
  /** Names the list for a screen reader ("Capabilities of GitHub"). */
  providerName?: string;
}

const CHIPS = [
  ['code', 'Code'],
  ['board', 'Board'],
] as const;

/** What a tool is used for in a project: Code (a repository), Board (tickets). Text only. */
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
