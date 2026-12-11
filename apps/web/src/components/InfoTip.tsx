import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, Popover } from '@/ds';
import styles from './InfoTip.module.css';

export interface InfoTipProps {
  /** The button's accessible name, and the tip's label ("Why is Webhook off?"). */
  label: string;
  /** The tip text. */
  children: ReactNode;
}

/**
 * An (i) button that explains something in a small card. A real button: it opens on click, Enter, Space, hover and
 * focus; Escape closes it and focus stays on the button.
 */
export function InfoTip({ label, children }: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    setOpen(false);
    button.current?.focus();
  };

  return (
    <span
      className={styles.wrap}
      onKeyDown={onKeyDown}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        className={styles.button}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        <Icon name="info" size={14} />
      </button>
      <Popover open={open} id={id} label={label} role="status" width={260} style={{ top: 'calc(100% + 6px)', left: 0 }}>
        <span className={styles.tip}>{children}</span>
      </Popover>
    </span>
  );
}
