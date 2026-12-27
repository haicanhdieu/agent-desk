import { useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { Icon } from '@/ds/Icon';
import { Select } from '@/ds/Select';
import type { DurationUnit } from './duration';
import { IconButton } from '@/ds/Button';
import type { IconName } from '@/ds/icons';
import styles from '@/ds/Form.module.css';

const cx = (...c: Array<string | false | undefined>) => c.filter(Boolean).join(' ');

export type TextInputProps = { mono?: boolean; numeric?: boolean } & InputHTMLAttributes<HTMLInputElement>;

export function TextInput({ mono, numeric, className, type = 'text', ...rest }: TextInputProps) {
  return (
    <input type={type} {...rest} className={cx(styles.input, mono && styles.mono, numeric && styles.num, className)} />
  );
}

export type TextAreaProps = { mono?: boolean } & TextareaHTMLAttributes<HTMLTextAreaElement>;

/** Multi-line text, e.g. a rule's custom prompt. Grows only by the user's resize handle. */
export function TextArea({ mono, className, rows = 6, ...rest }: TextAreaProps) {
  return (
    <textarea rows={rows} {...rest} className={cx(styles.input, styles.textarea, mono && styles.mono, className)} />
  );
}

/** `prefixId` lets the input's aria-describedby point at the prefix, which is hidden from the tree. */
export function PrefixInput({
  prefix,
  prefixId,
  className,
  ...rest
}: { prefix: string; prefixId?: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={cx(styles.wrap, styles.prefix, className)} aria-invalid={rest['aria-invalid']}>
      <span id={prefixId} aria-hidden="true">
        {prefix}
      </span>
      <input type="text" {...rest} />
    </div>
  );
}

export function UnitInput({ unit, className, ...rest }: { unit: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={cx(styles.unit, className)}>
      <input type="text" inputMode="numeric" {...rest} className={cx(styles.input, styles.num)} />
      <span>{unit}</span>
    </div>
  );
}

const DURATION_UNITS: readonly DurationUnit[] = ['minutes', 'hours', 'days'];

/** A number with a unit control (minutes / hours / days unless `units` says otherwise), e.g. the run time limit. */
export function DurationInput<U extends string = DurationUnit>({
  unit,
  onUnitChange,
  unitLabel,
  units,
  className,
  ...rest
}: {
  unit: U;
  onUnitChange: (unit: U) => void;
  /** Accessible name of the unit control. */
  unitLabel: string;
  units?: readonly U[];
} & InputHTMLAttributes<HTMLInputElement>) {
  // Without `units`, `U` is its default, `DurationUnit`: the compiler cannot tie the two together.
  const options = units ?? (DURATION_UNITS as readonly string[] as readonly U[]);
  return (
    <div className={cx(styles.unit, className)}>
      <input type="text" inputMode="numeric" {...rest} className={cx(styles.input, styles.num)} />
      <Select
        aria-label={unitLabel}
        aria-invalid={rest['aria-invalid']}
        disabled={rest.disabled}
        value={unit}
        onChange={(e) => {
          const next = options.find((u) => u === e.target.value);
          if (next) onUnitChange(next);
        }}
      >
        {options.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </Select>
    </div>
  );
}

/** `hideLabel` renames the button while the value is shown (and drops aria-pressed, the name carries the state). */
export function PasswordInput({
  revealLabel,
  hideLabel,
  className,
  ...rest
}: { revealLabel: string; hideLabel?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const [shown, setShown] = useState(false);
  return (
    <div className={cx(styles.wrap, styles.pw, className)} aria-invalid={rest['aria-invalid']}>
      <input
        autoComplete="new-password"
        data-1p-ignore
        data-lpignore="true"
        spellCheck={false}
        {...rest}
        type={shown ? 'text' : 'password'}
      />
      <IconButton
        icon="eye"
        size="sm"
        aria-label={shown && hideLabel ? hideLabel : revealLabel}
        aria-pressed={hideLabel ? undefined : shown}
        onClick={() => setShown((s) => !s)}
      />
    </div>
  );
}

/** A search box. With `onClear`, a trailing button (named `clearLabel`) clears a non-empty controlled value. */
export function SearchInput({
  placeholder,
  className,
  onClear,
  clearLabel = 'Clear search',
  ...rest
}: { placeholder: string; onClear?: () => void; clearLabel?: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={cx(styles.wrap, styles.search, className)}>
      <Icon name="search" size={14} />
      <input type="search" placeholder={placeholder} {...rest} />
      {onClear && rest.value !== undefined && rest.value !== '' && (
        <IconButton icon="x" size="sm" aria-label={clearLabel} onClick={onClear} />
      )}
    </div>
  );
}

export function StaticInput({
  icon,
  children,
  'aria-labelledby': labelledBy,
}: {
  icon?: IconName;
  children: ReactNode;
  'aria-labelledby'?: string;
}) {
  return (
    <div
      className={cx(styles.wrap, styles.static)}
      role={labelledBy ? 'group' : undefined}
      aria-labelledby={labelledBy}
    >
      {icon && <Icon name={icon} size={14} />}
      <span>{children}</span>
    </div>
  );
}
