import type { ResourceFigures } from '@agentdesk/contracts';
import { Banner, Button, Icon, Skeleton } from '../ds';
import { formatCores, formatGb } from '@/features/resources/format';
import { ResourceMeter } from './ResourceMeter';
import styles from './ResourceSummary.module.css';

export interface ResourceSummaryProps {
  figures: ResourceFigures | null;
  state: 'loading' | 'ready' | 'empty' | 'error' | 'unset';
  onRetry: () => void;
  /** The Limits page's wording and frame (its own card holds it). The organization's Resources page leaves it off. */
  detailed?: boolean;
}

function Legend({ detailed }: { detailed: boolean }) {
  return (
    <ul className={styles.legend} aria-label="Legend">
      <li>
        <span className={`${styles.key} ${styles.keyWithin}`} aria-hidden="true" />
        Within guarantee
      </li>
      <li>
        <span className={`${styles.key} ${styles.keyBorrowed}`} aria-hidden="true" />
        {detailed ? 'Borrowed, spare room above the guarantee' : 'Borrowed'}
      </li>
      <li>
        <span className={styles.key} aria-hidden="true" />
        Available
      </li>
    </ul>
  );
}

/** Shown instead of a figure the gate could not give: never a confident number. */
const DASH = '–';

export function ResourceSummary({ figures, state, onRetry, detailed = false }: ResourceSummaryProps) {
  const card = detailed ? styles.plain : styles.card;
  if (state === 'loading') {
    return (
      <div className={card} aria-busy="true" aria-label="Loading resources" role="group">
        <div className={styles.skeletons}>
          <Skeleton variant="text" width={120} />
          <Skeleton variant="block" height={8} />
          <Skeleton variant="text" width={120} />
          <Skeleton variant="block" height={8} />
        </div>
      </div>
    );
  }
  if (state === 'error') {
    return (
      <Banner
        tone="err"
        icon={<Icon name="warning" size={16} />}
        live="assertive"
        title="Couldn't load resource usage"
        actions={<Button onClick={onRetry}>Retry</Button>}
      />
    );
  }
  if (state === 'unset' || state === 'empty' || !figures) {
    return (
      <div className={card}>
        <div className={styles.rows}>
          {(['CPU', 'Memory'] as const).map((label) => (
            <div key={label} className={styles.row}>
              <div className={styles.head}>
                <span className={styles.name}>{label}</span>
                <span className={styles.value}>
                  {state === 'unset' ? 'Not set' : `0 of 0 ${label === 'CPU' ? 'CPU' : 'GB'}`}
                </span>
              </div>
            </div>
          ))}
        </div>
        {state !== 'unset' && (
          <span className={styles.muted}>
            {detailed
              ? 'No limits set yet. Runs wait until an organization admin sets a maximum.'
              : 'No limits set yet'}
          </span>
        )}
      </div>
    );
  }
  const { cpu, memory } = figures;
  return (
    <div className={card}>
      <div className={styles.rows}>
        <div className={styles.row}>
          <div className={styles.head}>
            <span className={styles.name}>CPU</span>
            <span className={styles.value}>
              {`${cpu.reserved === null ? DASH : formatCores(cpu.reserved)} of ${formatCores(cpu.maximum)} CPU`}
            </span>
          </div>
          <ResourceMeter label="CPU" figures={cpu} detailed={detailed} />
        </div>
        <div className={styles.row}>
          <div className={styles.head}>
            <span className={styles.name}>Memory</span>
            <span className={styles.value}>
              {`${memory.reserved === null ? DASH : formatGb(memory.reserved)} of ${formatGb(memory.maximum)} GB`}
            </span>
          </div>
          <ResourceMeter label="Memory" figures={memory} detailed={detailed} />
        </div>
      </div>
      <Legend detailed={detailed} />
      {!detailed && <span className={styles.muted}>Based on reserved size, not live usage.</span>}
    </div>
  );
}
