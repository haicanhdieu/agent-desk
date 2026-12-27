import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Icon, Popover, RadioCard } from '@/ds';
import { useMenuNav } from './useMenuNav';
import styles from './CardSelect.module.css';

export interface CardSelectOption<T extends string> {
  value: T;
  title: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}

export interface CardSelectProps<T extends string> {
  /** Names the closed control, the list and its radio group. */
  label: string;
  /** The label is already on screen (a fieldset legend): keep it for screen readers only. */
  hideLabel?: boolean;
  /** Null: nothing is picked yet and the placeholder shows. */
  value: T | null;
  options: readonly CardSelectOption<T>[];
  onChange(value: T): void;
  disabled?: boolean;
  placeholder?: string;
  /** What the closed control shows when `options` may not hold the pick (a filtered list). */
  picked?: CardSelectOption<T>;
  /** Above the cards in the open list (a search box); it takes the focus on opening. */
  header?: ReactNode;
  /** Shown in place of the cards when there are no options. */
  emptyText?: string;
  onClose?(): void;
}

/** A dropdown of radio cards: closed it shows the picked one only; open it lists the options. */
export function CardSelect<T extends string>({
  label,
  hideLabel = false,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  picked,
  header,
  emptyText,
  onClose,
}: CardSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** Arrow keys move between the cards and pick as they go: the list stays open for them. */
  const arrowing = useRef(false);
  const id = useId();
  const labelId = `${id}-label`;
  const valueId = `${id}-value`;
  const listId = `${id}-list`;
  const { onTriggerKeyDown } = useMenuNav(open, setOpen, wrapRef);
  const selected = picked ?? options.find((o) => o.value === value);
  const hasHeader = Boolean(header);
  // Opening puts the focus on the picked card, not on the first one.
  useEffect(() => {
    if (open && !hasHeader) wrapRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
  }, [open, hasHeader]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) onClose?.();
    wasOpen.current = open;
  }, [open, onClose]);
  return (
    <div className={styles.group}>
      <span id={labelId} className={hideLabel ? 'sr-only' : styles.legend}>
        {label}
      </span>
      <div ref={wrapRef} className={styles.select}>
        <button
          type="button"
          className={styles.trigger}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-labelledby={`${labelId} ${valueId}`}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={onTriggerKeyDown}
        >
          <span id={valueId} className={styles.picked}>
            {selected ? (
              <>
                <span className={styles.pickedTitle}>{selected.title}</span>
                {selected.description && <span className={styles.pickedText}>{selected.description}</span>}
              </>
            ) : (
              <span className={styles.pickedText}>{placeholder}</span>
            )}
          </span>
          <Icon name="chevron-down" />
        </button>
        <Popover
          id={listId}
          open={open}
          label={label}
          onClose={() => setOpen(false)}
          style={{ top: 'calc(100% + 4px)', left: 0, right: 0 }}
          onKeyDown={(e) => {
            if (!(e.target instanceof HTMLInputElement && e.target.type === 'radio')) return;
            arrowing.current = e.key.startsWith('Arrow');
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              // The focused card may not be the picked one: the click picks it and closes the list.
              e.target.click();
            }
          }}
        >
          {header}
          {options.length === 0 ? (
            <span className="muted">{emptyText}</span>
          ) : (
            <div
              role="radiogroup"
              aria-labelledby={labelId}
              className={styles.options}
              onPointerDown={() => {
                arrowing.current = false;
              }}
              // A press on the card already picked changes nothing, so it only closes the list.
              onClick={(e) => {
                if (!arrowing.current && e.target instanceof HTMLInputElement) setOpen(false);
              }}
            >
              {options.map((option) => (
                <RadioCard
                  key={option.value}
                  type="radio"
                  name={`${id}-option`}
                  title={option.title}
                  description={option.description}
                  disabled={option.disabled}
                  checked={value === option.value}
                  onChange={() => onChange(option.value)}
                />
              ))}
            </div>
          )}
        </Popover>
      </div>
    </div>
  );
}
