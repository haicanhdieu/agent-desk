import { useEffect, useId, useRef } from 'react';
import { ProviderMark } from '@/components/ProviderMark';
import styles from './LoginPluginPicker.module.css';

export interface LoginPluginPickerOption {
  id: string;
  label: string;
  /** The logo key of `providerLogos`. */
  logo: string;
}

export interface LoginPluginPickerProps {
  options: LoginPluginPickerOption[];
  value: string | null;
  onChange: (id: string) => void;
  error?: string;
  autoFocus?: boolean;
  legend?: string;
}

/** Radio cards for the login plugins: the radio, the mark and the name share one vertical centre. */
export function LoginPluginPicker({
  options,
  value,
  onChange,
  error,
  autoFocus,
  legend = 'Login plugin',
}: LoginPluginPickerProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const root = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (autoFocus) root.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus();
  }, [autoFocus]);
  return (
    <fieldset
      ref={root}
      className={styles.picker}
      aria-describedby={error ? errorId : undefined}
      aria-invalid={error ? true : undefined}
    >
      <legend className={styles.legend}>{legend}</legend>
      {options.map((o) => (
        <label key={o.id} className={`${styles.card} ${value === o.id ? styles.on : ''}`}>
          <input
            type="radio"
            className={styles.radio}
            name={`${id}-plugin`}
            checked={value === o.id}
            onChange={() => onChange(o.id)}
          />
          <span className={styles.name}>
            <ProviderMark kind={o.logo} label={o.label} size="md" />
            {o.label}
          </span>
        </label>
      ))}
      {error && (
        <span id={errorId} className={styles.error}>
          {error}
        </span>
      )}
    </fieldset>
  );
}
