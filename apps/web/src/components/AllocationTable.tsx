import { formatCores, formatGb } from '@/features/resources/format';
import type { AllocationErrors, AllocationValue } from './AllocationForm';
import { RangeSlider } from './RangeSlider';
import styles from './AllocationTable.module.css';

export interface AllocationTableRow {
  id: string;
  name: string;
  /** The saved limits. */
  limits: AllocationValue;
  /** Running now; null when the gate cannot be read. */
  reserved: { cpu: number; memory: number } | null;
  borrowed: { cpu: number; memory: number } | null;
}

/** What one row may take of one resource: the parent's Maximum and the parent's guarantee left. */
export interface DimensionBounds {
  ceiling: number;
  guaranteeLeft: number;
}

export type RowBounds = Record<'cpu' | 'memory', DimensionBounds>;

export interface AllocationTableProps {
  rows: AllocationTableRow[];
  editable: boolean;
  /** Edited rows by id; they replace the saved limits on screen. */
  staged: Record<string, AllocationValue>;
  errors: Record<string, AllocationErrors>;
  /** "Budget: <used> of <total> guaranteed"; null hides it. */
  footer: { used: string; total: string } | null;
  /** Row bounds by id. Without them the track ends at the largest Maximum in the table and the guarantee is not capped. */
  bounds?: Record<string, RowBounds> | undefined;
  /** Handles are disabled and this hint shows once above the rows. */
  disabledHint?: string;
  onChange: (id: string, limits: AllocationValue) => void;
}

/** 0.25 cores and 0.5 GB per step. */
const CPU_STEP = 250;
const MEMORY_STEP = 512;

const isZero = (l: AllocationValue) => l.cpu.guaranteed + l.cpu.maximum + l.memory.guaranteed + l.memory.maximum === 0;
const cpuText = (v: number) => `${formatCores(v)} CPU`;
const memoryText = (v: number) => `${formatGb(v)} GB`;

export function AllocationTable({
  rows,
  editable,
  staged,
  errors,
  footer,
  bounds,
  disabledHint,
  onChange,
}: AllocationTableProps) {
  if (rows.length === 0) return <div className={styles.empty}>Nothing to allocate yet</div>;
  const widest = (d: 'cpu' | 'memory') => Math.max(...rows.map((r) => (staged[r.id] ?? r.limits)[d].maximum));
  const fallback: RowBounds = {
    cpu: { ceiling: widest('cpu'), guaranteeLeft: Infinity },
    memory: { ceiling: widest('memory'), guaranteeLeft: Infinity },
  };
  return (
    <div className={styles.wrap}>
      {disabledHint && <p className={styles.muted}>{disabledHint}</p>}
      <ul className={styles.list}>
        {rows.map((row) => {
          const edited = staged[row.id];
          const limits = edited ?? row.limits;
          const rowErrors = errors[row.id] ?? {};
          const rowBounds = bounds?.[row.id] ?? fallback;
          return (
            <li
              key={row.id}
              aria-label={row.name}
              className={`${styles.row}${edited ? ` ${styles.staged}` : ''}`}
              data-staged={edited ? 'true' : undefined}
            >
              <div className={styles.name}>
                <span className={styles.title}>{row.name}</span>
                {edited && <span className={styles.chip}>Changed</span>}
                {isZero(limits) && <span className={styles.muted}>No limits set yet</span>}
              </div>
              <RangeSlider
                title="CPU"
                labels={{
                  guaranteed: `${row.name} Guaranteed CPU (cores)`,
                  maximum: `${row.name} Maximum CPU (cores)`,
                }}
                ceiling={rowBounds.cpu.ceiling}
                guaranteeLeft={rowBounds.cpu.guaranteeLeft}
                step={CPU_STEP}
                guaranteed={limits.cpu.guaranteed}
                maximum={limits.cpu.maximum}
                format={cpuText}
                usage={row.reserved && row.borrowed ? { running: row.reserved.cpu, borrowed: row.borrowed.cpu } : null}
                errors={{ guaranteed: rowErrors.cpuGuaranteed, maximum: rowErrors.cpuMaximum }}
                disabled={Boolean(disabledHint)}
                readOnly={!editable}
                onChange={(next) => onChange(row.id, { ...limits, cpu: next })}
              />
              <RangeSlider
                title="Memory"
                labels={{
                  guaranteed: `${row.name} Guaranteed Memory (GB)`,
                  maximum: `${row.name} Maximum Memory (GB)`,
                }}
                ceiling={rowBounds.memory.ceiling}
                guaranteeLeft={rowBounds.memory.guaranteeLeft}
                step={MEMORY_STEP}
                guaranteed={limits.memory.guaranteed}
                maximum={limits.memory.maximum}
                format={memoryText}
                usage={
                  row.reserved && row.borrowed ? { running: row.reserved.memory, borrowed: row.borrowed.memory } : null
                }
                errors={{ guaranteed: rowErrors.memoryGuaranteed, maximum: rowErrors.memoryMaximum }}
                disabled={Boolean(disabledHint)}
                readOnly={!editable}
                onChange={(next) => onChange(row.id, { ...limits, memory: next })}
              />
            </li>
          );
        })}
      </ul>
      {footer && <p className={styles.footer}>{`Budget: ${footer.used} of ${footer.total} guaranteed`}</p>}
    </div>
  );
}
