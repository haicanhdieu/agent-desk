import { useEffect, useId, useRef, useState, type FocusEvent, type MouseEvent, type ReactNode } from 'react';
import { Icon, Popover } from '@/ds';
import styles from './InfoTip.module.css';

/** Time for the pointer to get from the button to the card, across the gap, before the card closes. */
const CLOSE_DELAY_MS = 200;

export interface InfoTipProps {
  /** The button's accessible name, and the tip's label ("Why is Webhook off?"). */
  label: string;
  /** The tip text. */
  children: ReactNode;
}

/**
 * An (i) button that explains something in a small card. A real button: it opens on click, Enter, Space, hover and
 * focus; Escape closes it and focus stays on the button. It stays open while the pointer or focus moves into the card,
 * so the card can hold a link.
 */
export function InfoTip({ label, children }: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const id = useId();
  const refocusing = useRef(false);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(closing.current), []);

  const onMouseEnter = () => {
    clearTimeout(closing.current);
    setOpen(true);
  };
  const onMouseLeave = (e: MouseEvent) => {
    // Keyboard focus inside the card keeps it open: closing would unmount the focused link.
    if (e.currentTarget.contains(document.activeElement)) return;
    closing.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };
  const onFocus = () => {
    if (refocusing.current) return;
    clearTimeout(closing.current);
    setOpen(true);
  };

  // Escape dismisses the card wherever focus is (hover opens it without focus); it must not also close a dialog around it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      if (wrap.current?.contains(document.activeElement)) {
        // Moving focus back to the (i) must not reopen the card through its onFocus.
        refocusing.current = true;
        try {
          button.current?.focus();
        } finally {
          refocusing.current = false;
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  const onBlur = (e: FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  };

  // Safari does not focus a clicked link: without this the press blurs the button and the card goes before the click.
  const onMouseDown = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('a')) e.preventDefault();
  };

  return (
    <span
      ref={wrap}
      className={styles.wrap}
      onBlur={onBlur}
      onMouseDown={onMouseDown}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <button
        ref={button}
        type="button"
        className={styles.button}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(true)}
        onFocus={onFocus}
      >
        <Icon name="info" size={14} />
      </button>
      <Popover open={open} id={id} label={label} role="status" width={260} style={{ top: 'calc(100% + 6px)', left: 0 }}>
        <span className={styles.tip}>{children}</span>
      </Popover>
    </span>
  );
}
