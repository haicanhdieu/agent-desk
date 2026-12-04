import { useId, useState, type KeyboardEvent } from 'react';
import styles from './RangeSlider.module.css';

export interface RangeSliderValue {
  guaranteed: number;
  maximum: number;
}

export interface RangeSliderProps {
  /** Names the group, for example "CPU". */
  title: string;
  /** Accessible names of the two handles. */
  labels: { guaranteed: string; maximum: string };
  /** The track runs from 0 to this (the parent's Maximum); never below the values shown. */
  ceiling: number;
  step: number;
  /** The most Guaranteed may take: the parent's guarantee left after the siblings. */
  guaranteeLeft: number;
  guaranteed: number;
  maximum: number;
  /** Text for a value with its unit, for example "1.5 CPU". */
  format: (value: number) => string;
  /** Running now and Borrowed; null when the gate cannot be read. */
  usage: { running: number; borrowed: number } | null;
  errors?: { guaranteed?: string | undefined; maximum?: string | undefined };
  disabled?: boolean;
  /** Values and range only, no handles. */
  readOnly?: boolean;
  onChange: (next: RangeSliderValue) => void;
}

const PAGE_STEPS = 10;

export function RangeSlider({
  title,
  labels,
  ceiling,
  step,
  guaranteeLeft,
  guaranteed,
  maximum,
  format,
  usage,
  errors = {},
  disabled = false,
  readOnly = false,
  onChange,
}: RangeSliderProps) {
  const id = useId();
  const [reason, setReason] = useState<string | undefined>();
  const trackMax = Math.max(ceiling, maximum, guaranteed, step);
  const pct = (v: number) => `${Math.min(100, Math.max(0, (v / trackMax) * 100))}%`;

  const moveGuaranteed = (raw: number) => {
    const limit = Math.max(guaranteeLeft, guaranteed);
    const next = Math.max(0, Math.min(raw, maximum, limit));
    setReason(raw > limit && limit <= maximum ? `Stopped at the guarantee left to give: ${format(limit)}` : undefined);
    onChange({ guaranteed: next, maximum });
  };
  const moveMaximum = (raw: number) => {
    setReason(undefined);
    onChange({ guaranteed, maximum: Math.min(trackMax, Math.max(raw, guaranteed)) });
  };
  const paged = (value: number, move: (raw: number) => void) => (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'PageUp' && event.key !== 'PageDown') return;
    event.preventDefault();
    move(value + (event.key === 'PageUp' ? 1 : -1) * PAGE_STEPS * step);
  };

  const gId = `${id}-g`;
  const mId = `${id}-m`;
  const handle = (
    kind: 'guaranteed' | 'maximum',
    value: number,
    move: (raw: number) => void,
    err: string | undefined,
  ) => (
    <input
      type="range"
      className={`${styles.input} ${kind === 'guaranteed' ? styles.guaranteed : styles.maximum}`}
      style={{ zIndex: (kind === 'guaranteed') === guaranteed * 2 >= trackMax ? 2 : 1 }}
      min={0}
      max={trackMax}
      step={step}
      value={value}
      disabled={disabled}
      aria-label={labels[kind]}
      aria-valuetext={format(value)}
      aria-invalid={err ? true : undefined}
      aria-describedby={err ? (kind === 'guaranteed' ? gId : mId) : undefined}
      onChange={(event) => move(Number(event.target.value))}
      onKeyDown={paged(value, move)}
    />
  );

  return (
    <div role="group" aria-label={title} className={styles.root}>
      <span className={styles.title} aria-hidden="true">
        {title}
      </span>
      <div className={styles.body}>
        <div className={styles.track}>
          <div className={styles.inset}>
            <div className={styles.rail} />
            <div
              className={styles.span}
              style={{ left: pct(guaranteed), width: pct(Math.max(0, maximum - guaranteed)) }}
            />
            {readOnly && (
              <>
                <span className={`${styles.dot} ${styles.solid}`} style={{ left: pct(guaranteed) }} />
                <span className={`${styles.dot} ${styles.ring}`} style={{ left: pct(maximum) }} />
              </>
            )}
          </div>
          {!readOnly && (
            <>
              {handle('guaranteed', guaranteed, moveGuaranteed, errors.guaranteed)}
              {handle('maximum', maximum, moveMaximum, errors.maximum)}
            </>
          )}
        </div>
        <div className={styles.values}>
          <span>{`Guaranteed ${format(guaranteed)}`}</span>
          <span>{`Maximum ${format(maximum)}`}</span>
        </div>
        {usage && (
          <div className={styles.usageInset} aria-hidden="true">
            <div className={styles.usage}>
              <span className={styles.running} style={{ width: pct(usage.running) }} />
              <span className={styles.borrowed} style={{ width: pct(usage.borrowed) }} />
            </div>
          </div>
        )}
        <span className={styles.caption}>
          {usage ? `Running now ${format(usage.running)} · Borrowed ${format(usage.borrowed)}` : 'Usage unavailable'}
        </span>
        {reason && (
          <span role="status" className={styles.note}>
            {reason}
          </span>
        )}
        {errors.guaranteed && (
          <span id={gId} className={styles.err}>
            {errors.guaranteed}
          </span>
        )}
        {errors.maximum && (
          <span id={mId} className={styles.err}>
            {errors.maximum}
          </span>
        )}
      </div>
    </div>
  );
}
