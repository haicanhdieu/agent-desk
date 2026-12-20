import { useId, type ReactNode } from 'react';
import { Icon } from './Icon';
import styles from './Form.module.css';

const cx = (...c: Array<string | false | undefined>) => c.filter(Boolean).join(' ');

export interface CheckboxProps {
  checked: boolean;
  onChange(v: boolean): void;
  'aria-label'?: string;
  disabled?: boolean;
  /** Visible label beside the box; names the input. */
  label?: ReactNode;
  /** Help text under the label; tied to the input with aria-describedby. */
  description?: ReactNode;
}

export function Checkbox({ checked, onChange, disabled, label, description, ...aria }: CheckboxProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  const box = (
    <span className={styles.choice}>
      <input
        type="checkbox"
        className={styles.native}
        checked={checked}
        disabled={disabled}
        aria-labelledby={label ? labelId : undefined}
        aria-describedby={description ? descId : undefined}
        onChange={(e) => onChange(e.target.checked)}
        {...aria}
      />
      <span className={cx(styles.cbx, checked && styles.on)} aria-hidden="true">
        {checked && <Icon name="check" size={12} />}
      </span>
    </span>
  );
  if (!label && !description) return box;
  return (
    <label className={styles['cbx-row']}>
      {box}
      <span className={styles['cbx-body']}>
        {label && <span id={labelId}>{label}</span>}
        {description && (
          <span id={descId} className={styles['cbx-desc']}>
            {description}
          </span>
        )}
      </span>
    </label>
  );
}

export interface RadioCardProps {
  type: 'radio' | 'checkbox';
  name: string;
  checked: boolean;
  onChange(v: boolean): void;
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
  /** Description in --faint instead of --muted (setup repo and credential cards). */
  faintDescription?: boolean;
  disabled?: boolean;
  /** Vertically center the control with the title and aside (single-row cards such as the plugin picker). */
  centered?: boolean;
}

export function RadioCard({
  type,
  name,
  checked,
  onChange,
  title,
  description,
  aside,
  faintDescription,
  disabled,
  centered,
}: RadioCardProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const descId = `${id}-desc`;
  return (
    <div className={cx(styles['radio-card'], checked && styles.on, centered && styles['rc-centered'])}>
      <label className={styles['rc-label']}>
        <span className={styles.choice}>
          <input
            type={type}
            name={name}
            className={styles.native}
            checked={checked}
            disabled={disabled}
            aria-labelledby={titleId}
            aria-describedby={description ? descId : undefined}
            onChange={(e) => onChange(e.target.checked)}
          />
          {type === 'radio' ? (
            <span className={cx(styles.rdot, checked && styles.on)} aria-hidden="true" />
          ) : (
            <span className={cx(styles.cbx, checked && styles.on)} aria-hidden="true">
              {checked && <Icon name="check" size={12} />}
            </span>
          )}
        </span>
        <span className={styles['rc-body']}>
          <span id={titleId} className={styles['rc-title']}>
            {title}
          </span>
          {description && (
            <span id={descId} className={cx(styles['rc-desc'], faintDescription && styles.faint)}>
              {description}
            </span>
          )}
        </span>
      </label>
      {aside && <span className={styles['rc-aside']}>{aside}</span>}
    </div>
  );
}
