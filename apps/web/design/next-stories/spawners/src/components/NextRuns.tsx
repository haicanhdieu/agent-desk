import { useId } from 'react';
import { Skeleton } from '@/ds';
import styles from './NextRuns.module.css';

/** `valid`: the next three fire times, already in the chosen zone; `invalid`: the schedule cannot be read yet. */
export type NextRunsState =
  { kind: 'valid'; times: string[]; timeZone: string } | { kind: 'invalid' } | { kind: 'computing' };

export interface NextRunsProps {
  state: NextRunsState;
}

/** Next runs of a draft schedule, worked out in the browser from the form's fields (the contracts cron helper). */
export function NextRuns({ state }: NextRunsProps) {
  const titleId = useId();
  return (
    <section className={styles.nextRuns} aria-labelledby={titleId}>
      <h4 id={titleId} className={styles.title}>
        Next runs
        {state.kind === 'valid' && <span className={styles.zone}>{state.timeZone}</span>}
      </h4>
      <div aria-live="polite">
        {state.kind === 'valid' && (
          <ol className={styles.list}>
            {state.times.map((t) => (
              <li key={t} className={styles.time}>
                {t}
              </li>
            ))}
          </ol>
        )}
        {state.kind === 'invalid' && <p className={styles.hint}>Fix the schedule to see the next runs.</p>}
        {state.kind === 'computing' && (
          <div className={styles.list} aria-busy="true">
            <Skeleton variant="text" lines={3} width={160} />
          </div>
        )}
      </div>
    </section>
  );
}
