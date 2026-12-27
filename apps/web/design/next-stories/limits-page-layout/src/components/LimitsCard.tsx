import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Button } from '../ds';
import styles from './LimitsCard.module.css';

export interface LimitsCardRow {
  label: string;
  value: string;
  /** The grey line under the value. */
  detail: string;
}

export interface LimitsCardProps {
  title: string;
  description: string;
  /** Saved values only, as text. */
  rows: LimitsCardRow[];
  /** Absent for a person who may only look, and on a card nobody edits here. */
  onEdit?: (() => void) | undefined;
  /** The card a link points at: it gets the selected border and is scrolled into view. */
  highlighted?: boolean;
  /** A note above the values. */
  note?: ReactNode;
  /** A line under the values. */
  footnote?: string | undefined;
  /** A mark beside the title (who sets the card). */
  mark?: ReactNode;
  children?: ReactNode;
}

/** One group of limits: what is saved, and the way to change it. */
export function LimitsCard({
  title,
  description,
  rows,
  onEdit,
  highlighted,
  note,
  footnote,
  mark,
  children,
}: LimitsCardProps) {
  const id = useId();
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (highlighted) card.current?.scrollIntoView?.({ block: 'start' });
  }, [highlighted]);
  return (
    <section ref={card} className={`${styles.card} ${highlighted ? styles.highlighted : ''}`} aria-labelledby={id}>
      <div className={styles.head}>
        <div className={styles.title}>
          <h2 id={id}>{title}</h2>
          <span className="muted">{description}</span>
        </div>
        {onEdit && (
          <Button size="sm" onClick={onEdit} aria-label={`Edit ${title.toLowerCase()}`}>
            Edit
          </Button>
        )}
        {mark}
      </div>
      {note}
      {rows.length > 0 && (
        <dl className={styles.rows}>
          {rows.map((row) => (
            <div key={row.label} className={styles.row}>
              <dt>{row.label}</dt>
              <dd>
                <span className={styles.value}>{row.value}</span>
                <span className={styles.detail}>{row.detail}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {children}
      {footnote && <p className={styles.footnote}>{footnote}</p>}
    </section>
  );
}
