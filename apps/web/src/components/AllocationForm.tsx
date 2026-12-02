import { Field } from '@/ds';
import { formatCores, formatGb } from '@/features/resources/format';
import styles from './AllocationForm.module.css';
import { NOT_A_NUMBER, QuantityInput, useInvalidText } from './RunnerSizeFields';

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
  /** Tells the screen whether a box holds text that is not a number, so it can hold Save back. */
  onInvalidChange?: (invalid: boolean) => void;
}

export function AllocationForm({ value, readOnly, errors, onChange, onInvalidChange }: AllocationFormProps) {
  const { cpu, memory } = value;
  const { bad, mark } = useInvalidText(onInvalidChange);
  const err = (field: AllocationField) => errors[field] ?? (bad.has(field) ? NOT_A_NUMBER : undefined);
  return (
    <div className={styles.form}>
      <div className={styles.group}>
        <Field label="Guaranteed CPU (cores)" error={err('cpuGuaranteed')}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="cpuGuaranteed"
              onTextInvalid={mark}
              unit="cores"
              value={cpu.guaranteed}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(guaranteed) => onChange({ ...value, cpu: { ...cpu, guaranteed } })}
            />
          )}
        </Field>
        <Field label="Maximum CPU (cores)" error={err('cpuMaximum')}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="cpuMaximum"
              onTextInvalid={mark}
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
        <Field label="Guaranteed Memory (GB)" error={err('memoryGuaranteed')}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="memoryGuaranteed"
              onTextInvalid={mark}
              unit="gb"
              value={memory.guaranteed}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(guaranteed) => onChange({ ...value, memory: { ...memory, guaranteed } })}
            />
          )}
        </Field>
        <Field label="Maximum Memory (GB)" error={err('memoryMaximum')}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="memoryMaximum"
              onTextInvalid={mark}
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
