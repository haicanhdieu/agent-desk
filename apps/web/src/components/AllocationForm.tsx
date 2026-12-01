import { Field } from '@/ds';
import { formatCores, formatGb } from '@/features/resources/format';
import styles from './AllocationForm.module.css';
import { QuantityInput } from './RunnerSizeFields';

/** Millicores for CPU, MiB for memory. */
export interface AllocationValue {
  cpu: { guaranteed: number; maximum: number };
  memory: { guaranteed: number; maximum: number };
}

export type AllocationField = 'cpuGuaranteed' | 'cpuMaximum' | 'memoryGuaranteed' | 'memoryMaximum';
export type AllocationErrors = Partial<Record<AllocationField, string>>;

export interface AllocationFormProps {
  value: AllocationValue;
  readOnly: boolean;
  errors: AllocationErrors;
  onChange: (value: AllocationValue) => void;
}

export function AllocationForm({ value, readOnly, errors, onChange }: AllocationFormProps) {
  const { cpu, memory } = value;
  return (
    <div className={styles.form}>
      <div className={styles.group}>
        <Field label="Guaranteed CPU (cores)" error={errors.cpuGuaranteed}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              unit="cores"
              value={cpu.guaranteed}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(guaranteed) => onChange({ ...value, cpu: { ...cpu, guaranteed } })}
            />
          )}
        </Field>
        <Field label="Maximum CPU (cores)" error={errors.cpuMaximum}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              unit="cores"
              value={cpu.maximum}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(maximum) => onChange({ ...value, cpu: { ...cpu, maximum } })}
            />
          )}
        </Field>
      </div>
      <p
        className={styles.derived}
      >{`Borrowable CPU: ${formatCores(Math.max(0, cpu.maximum - cpu.guaranteed))} cores`}</p>
      <div className={styles.group}>
        <Field label="Guaranteed Memory (GB)" error={errors.memoryGuaranteed}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              unit="gb"
              value={memory.guaranteed}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(guaranteed) => onChange({ ...value, memory: { ...memory, guaranteed } })}
            />
          )}
        </Field>
        <Field label="Maximum Memory (GB)" error={errors.memoryMaximum}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              unit="gb"
              value={memory.maximum}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(maximum) => onChange({ ...value, memory: { ...memory, maximum } })}
            />
          )}
        </Field>
      </div>
      <p
        className={styles.derived}
      >{`Borrowable Memory: ${formatGb(Math.max(0, memory.maximum - memory.guaranteed))} GB`}</p>
    </div>
  );
}
