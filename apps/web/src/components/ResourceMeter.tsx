import type { DimensionFigures } from '@agentdesk/contracts';
import { formatCores, formatGb } from '@/features/resources/format';
import styles from './ResourceMeter.module.css';

export interface ResourceMeterProps {
  figures: DimensionFigures;
  label: 'CPU' | 'Memory';
  /** True when usage cannot be read: the bar shows the limits only. */
  unavailable?: boolean;
  /** The Limits page's wording: borrowed as a part of "Running now", the guarantee, and what is above the maximum. */
  detailed?: boolean;
}

const pct = (part: number, whole: number) => `${whole > 0 ? Math.min(100, (part / whole) * 100) : 0}%`;

/** Bar scale 0..Maximum: within guarantee (solid), borrowed (striped), available (the empty rest). */
export function ResourceMeter({ figures, label, unavailable, detailed }: ResourceMeterProps) {
  const cpu = label === 'CPU';
  const show = cpu ? formatCores : formatGb;
  const unit = cpu ? 'cores' : 'GB';
  const { guaranteed, maximum, reserved } = figures;
  const readable = !unavailable && reserved !== null;
  const used = readable ? reserved : 0;
  const within = Math.min(used, guaranteed);
  const borrowed = readable ? (figures.borrowed ?? Math.max(0, used - guaranteed)) : 0;
  const available = readable ? (figures.available ?? Math.max(0, maximum - used)) : 0;
  const guarantee = detailed ? `, ${show(guaranteed)} ${unit} guaranteed` : '';
  const name = readable
    ? `${label}: ${show(used)} of ${show(maximum)} ${unit} running now, ${show(borrowed)} ${unit} borrowed, ${show(available)} ${unit} available${guarantee}`
    : `${label}: usage unavailable`;
  return (
    <div className={styles.wrap}>
      <div
        className={[styles.bar, used > maximum && styles.over, detailed && styles.detailed].filter(Boolean).join(' ')}
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={Number(show(maximum))}
        aria-valuenow={Number(show(Math.min(used, maximum)))}
      >
        <i data-segment="within" className={styles.within} style={{ width: pct(within, maximum) }} />
        <i data-segment="borrowed" className={styles.borrowed} style={{ width: pct(borrowed, maximum) }} />
        <i data-segment="available" style={{ width: pct(available, maximum) }} />
        <span data-marker="guaranteed" className={styles.tick} style={{ left: pct(guaranteed, maximum) }} />
      </div>
      {readable ? (
        <ul className={styles.text} aria-hidden="true">
          <li>
            Running now <b>{show(used)}</b>
            {detailed && borrowed > 0 && (
              <>
                , <b>{show(borrowed)}</b> of it borrowed
              </>
            )}
          </li>
          {!detailed && (
            <li>
              Borrowed <b>{show(borrowed)}</b>
            </li>
          )}
          <li>
            Available <b>{show(available)}</b>
          </li>
          {detailed && (
            <li>
              Guaranteed <b>{show(guaranteed)}</b>
            </li>
          )}
        </ul>
      ) : (
        <span className={styles.unavailable}>Usage unavailable</span>
      )}
      {detailed && used > maximum && (
        <span className={styles.above}>
          {`${show(used - maximum)} ${cpu ? 'CPU' : 'GB'} above the maximum. New and resumed runs wait.`}
        </span>
      )}
    </div>
  );
}
