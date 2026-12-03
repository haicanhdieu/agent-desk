import { useId } from 'react';
import { formatCores, formatGb } from '@/features/resources/format';
import type { AllocationErrors, AllocationField, AllocationValue } from './AllocationForm';
import { NOT_A_NUMBER, QuantityInput, useInvalidText } from './RunnerSizeFields';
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

export interface AllocationTableProps {
  rows: AllocationTableRow[];
  editable: boolean;
  /** Edited rows by id; they replace the saved limits on screen. */
  staged: Record<string, AllocationValue>;
  errors: Record<string, AllocationErrors>;
  /** "Budget: <used> of <total> guaranteed"; null hides it. */
  footer: { used: string; total: string } | null;
  /** Inputs are disabled and this hint shows once above the table. */
  disabledHint?: string;
  onChange: (id: string, limits: AllocationValue) => void;
  /** Tells the screen whether a cell holds text that is not a number, so it can hold Save back. */
  onInvalidChange?: (invalid: boolean) => void;
}

const GROUPS = ['Guaranteed', 'Maximum', 'Running now', 'Borrowed'] as const;

/** One CPU or Memory reading of the gate, with its unit; Unavailable when the gate cannot be read. */
const reading = (v: { cpu: number; memory: number } | null, dim: 'cpu' | 'memory') => (
  <td>
    {v ? (
      dim === 'cpu' ? (
        `${formatCores(v.cpu)} CPU`
      ) : (
        `${formatGb(v.memory)} GB`
      )
    ) : (
      <span className={styles.muted}>Unavailable</span>
    )}
  </td>
);
const isZero = (l: AllocationValue) => l.cpu.guaranteed + l.cpu.maximum + l.memory.guaranteed + l.memory.maximum === 0;

function Cell({
  row,
  limits,
  field,
  editable,
  disabled,
  error,
  bad,
  onTextInvalid,
  onChange,
}: {
  row: AllocationTableRow;
  limits: AllocationValue;
  field: AllocationField;
  editable: boolean;
  disabled: boolean;
  error?: string;
  bad: boolean;
  onTextInvalid: (key: string, invalid: boolean) => void;
  onChange: AllocationTableProps['onChange'];
}) {
  const errorId = useId();
  const cpu = field.startsWith('cpu');
  const key = field.endsWith('Guaranteed') ? 'guaranteed' : 'maximum';
  const value = cpu ? limits.cpu[key] : limits.memory[key];
  if (!editable) return <span>{cpu ? `${formatCores(value)} CPU` : `${formatGb(value)} GB`}</span>;
  const shown = error ?? (bad ? NOT_A_NUMBER : undefined);
  const label = `${row.name} ${key === 'guaranteed' ? 'Guaranteed' : 'Maximum'} ${cpu ? 'CPU (cores)' : 'Memory (GB)'}`;
  return (
    <div className={styles.cell}>
      <QuantityInput
        unit={cpu ? 'cores' : 'gb'}
        value={value}
        disabled={disabled}
        invalid={Boolean(shown)}
        describedBy={shown ? errorId : undefined}
        fieldKey={`${row.id}:${field}`}
        onTextInvalid={onTextInvalid}
        aria-label={label}
        onCommit={(next) =>
          onChange(
            row.id,
            cpu
              ? { ...limits, cpu: { ...limits.cpu, [key]: next } }
              : { ...limits, memory: { ...limits.memory, [key]: next } },
          )
        }
      />
      {shown && (
        <span id={errorId} className={styles.err}>
          {shown}
        </span>
      )}
    </div>
  );
}

export function AllocationTable({
  rows,
  editable,
  staged,
  errors,
  footer,
  disabledHint,
  onChange,
  onInvalidChange,
}: AllocationTableProps) {
  const { bad, mark } = useInvalidText(onInvalidChange);
  if (rows.length === 0) return <div className={styles.empty}>Nothing to allocate yet</div>;
  return (
    <div className={styles.wrap}>
      {disabledHint && <p className={styles.muted}>{disabledHint}</p>}
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col" rowSpan={2}>
              Name
            </th>
            {GROUPS.map((group) => (
              <th key={group} scope="colgroup" colSpan={2} className={styles.group}>
                {group}
              </th>
            ))}
          </tr>
          <tr>
            {GROUPS.flatMap((group) => [
              <th key={`${group}-cpu`} scope="col">
                CPU (cores)
              </th>,
              <th key={`${group}-memory`} scope="col">
                Memory (GB)
              </th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const edited = staged[row.id];
            const limits = edited ?? row.limits;
            const rowErrors = errors[row.id] ?? {};
            const cell = (field: AllocationField) => (
              <Cell
                row={row}
                limits={limits}
                field={field}
                editable={editable}
                disabled={Boolean(disabledHint)}
                error={rowErrors[field]}
                bad={bad.has(`${row.id}:${field}`)}
                onTextInvalid={mark}
                onChange={onChange}
              />
            );
            return (
              <tr key={row.id} className={edited ? styles.staged : undefined} data-staged={edited ? 'true' : undefined}>
                <th scope="row">
                  <span className={styles.name}>
                    {row.name}
                    {edited && <span className={styles.chip}>Changed</span>}
                    {isZero(limits) && <span className={styles.muted}>No limits set yet</span>}
                  </span>
                </th>
                <td>{cell('cpuGuaranteed')}</td>
                <td>{cell('memoryGuaranteed')}</td>
                <td>{cell('cpuMaximum')}</td>
                <td>{cell('memoryMaximum')}</td>
                {reading(row.reserved, 'cpu')}
                {reading(row.reserved, 'memory')}
                {reading(row.borrowed, 'cpu')}
                {reading(row.borrowed, 'memory')}
              </tr>
            );
          })}
        </tbody>
      </table>
      {footer && <p className={styles.footer}>{`Budget: ${footer.used} of ${footer.total} guaranteed`}</p>}
    </div>
  );
}
