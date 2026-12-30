import { useEffect, useId, useRef } from 'react';
import { RadioCard } from '@/ds';
import { ProviderMark } from './ProviderMark';
import styles from './ProviderPicker.module.css';

export interface ProviderPickerOption {
  /** The provider's kind. */
  kind: string;
  label: string;
  /** The logo key of the capability table. */
  logo: string;
}

export interface ProviderPickerProps {
  options: ProviderPickerOption[];
  value: string | null;
  onChange(kind: string): void;
  /** The choice is fixed (Edit pane): the radios are disabled. */
  readOnly?: boolean;
  error?: string;
  /** Focus the first card on mount (the Add pane). */
  autoFocus?: boolean;
  /** The group's name. Default "Provider" (the wizard says "Agent"). */
  legend?: string;
  /** What the pane says when no agent is enabled for the organization. */
  emptyText?: string;
}

/** Radio cards for the providers a person can pick. Names come from props. */
export function ProviderPicker({
  options,
  value,
  onChange,
  readOnly,
  error,
  autoFocus,
  legend = 'Provider',
  emptyText = 'No agents are enabled for this organization. Ask an organization admin.',
}: ProviderPickerProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const root = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (autoFocus) root.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus();
  }, [autoFocus]);
  if (options.length === 0) {
    return <p className={styles.empty}>{emptyText}</p>;
  }
  return (
    <fieldset
      ref={root}
      className={styles.picker}
      aria-describedby={error ? errorId : undefined}
      aria-invalid={error ? true : undefined}
    >
      <legend className={styles.legend}>{legend}</legend>
      <div className={styles.cards}>
        {options.map((o) => (
          <RadioCard
            key={o.kind}
            type="radio"
            name={`${id}-provider`}
            checked={value === o.kind}
            disabled={readOnly}
            onChange={() => onChange(o.kind)}
            title={
              <span className={styles.name}>
                <ProviderMark kind={o.logo} label={o.label} size="md" />
                {o.label}
              </span>
            }
          />
        ))}
      </div>
      {error && (
        <span id={errorId} className={styles.error}>
          {error}
        </span>
      )}
    </fieldset>
  );
}
