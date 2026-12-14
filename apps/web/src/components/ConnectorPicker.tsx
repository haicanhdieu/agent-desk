import { useEffect, useRef } from 'react';
import type { ProviderDto } from '@agentdesk/contracts';
import { RadioCard } from '@/ds';
import { CapabilityChips } from '@/components/CapabilityChips';
import { ProviderMark } from '@/components/ProviderMark';
import styles from './ConnectorPicker.module.css';

export interface ConnectorPickerProps {
  /** The installed plugins, in the order they are offered. */
  providers: ProviderDto[];
  /** The plugin shown as selected; none while the person has not picked. */
  value?: ProviderDto['id'] | undefined;
  /** The person picked a plugin: the pane moves on to it. */
  onChange: (id: ProviderDto['id']) => void;
  /** Focus the first plugin choice when it mounts (the pane does, on open). */
  autoFocus?: boolean;
}

/**
 * The plugin choices of the Add connection pane: one radio card per installed plugin with its logo (or initials),
 * name and what it is used for. Text only; a plugin's name, logo and chips come from its `ProviderDto`.
 */
export function ConnectorPicker({ providers, value, onChange, autoFocus }: ConnectorPickerProps) {
  const group = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (autoFocus) group.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [autoFocus]);
  if (providers.length === 0) {
    return <p className={styles.empty}>No plugins are available to connect.</p>;
  }
  return (
    <fieldset ref={group} className={styles.group}>
      <legend className={styles.legend}>Connection</legend>
      <p className={styles.help}>Pick what to connect to this project.</p>
      <div className={styles.choices}>
        {providers.map((p) => (
          <RadioCard
            key={p.id}
            type="radio"
            name="connector"
            checked={p.id === value}
            onChange={() => onChange(p.id)}
            title={
              <span className={styles.title}>
                <ProviderMark provider={p} size="md" />
                <span className={styles.name}>{p.displayName}</span>
              </span>
            }
            aside={<CapabilityChips capabilities={p.capabilities} providerName={p.displayName} />}
          />
        ))}
      </div>
    </fieldset>
  );
}
