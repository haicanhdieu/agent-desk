import { useCallback, useEffect, useState } from 'react';
import { Banner, Field, Icon, TextInput } from '@/ds';
import { formatCores, formatGb, parseCores, parseGb } from '@/features/resources/format';
import styles from './RunnerSizeFields.module.css';

export interface QuantityInputProps {
  id?: string;
  /** Millicores for `cores`, MiB for `gb`. */
  value: number;
  unit: 'cores' | 'gb';
  readOnly?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  'aria-label'?: string;
  onCommit: (value: number) => void;
  /** Tells whether the text in the box is not a number (`key` names this box). Pass a stable function. */
  onTextInvalid?: (key: string, invalid: boolean) => void;
  /** Names this box in `onTextInvalid`. */
  fieldKey?: string;
}

/** The message shown next to a box whose text is not a number. */
export const NOT_A_NUMBER = 'Enter a number';

/** Keeps the names of the boxes whose text is not a number, and tells the screen when any is. */
export function useInvalidText(onInvalidChange?: (invalid: boolean) => void) {
  const [bad, setBad] = useState<ReadonlySet<string>>(() => new Set());
  const mark = useCallback((key: string, isBad: boolean) => {
    setBad((prev) => {
      if (prev.has(key) === isBad) return prev;
      const next = new Set(prev);
      if (isBad) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const any = bad.size > 0;
  useEffect(() => {
    onInvalidChange?.(any);
  }, [any, onInvalidChange]);
  return { bad, mark };
}

/** A number box that shows cores or GB and reports millicores or MiB. Text that is not a number is kept, not reported as a value, and flagged through `onTextInvalid`. */
export function QuantityInput({
  value,
  unit,
  onCommit,
  invalid,
  describedBy,
  onTextInvalid,
  fieldKey = '',
  ...rest
}: QuantityInputProps) {
  const show = unit === 'cores' ? formatCores : formatGb;
  const parse = unit === 'cores' ? parseCores : parseGb;
  const [draft, setDraft] = useState(() => show(value));
  const [seen, setSeen] = useState(value);
  // A value changed from outside (not by this box's own typing) replaces the draft.
  if (seen !== value) {
    setSeen(value);
    if (parse(draft) !== value) setDraft(show(value));
  }
  const unparsed = parse(draft) === null;
  useEffect(() => {
    onTextInvalid?.(fieldKey, unparsed);
    return () => onTextInvalid?.(fieldKey, false);
  }, [unparsed, fieldKey, onTextInvalid]);
  return (
    <TextInput
      numeric
      inputMode="decimal"
      autoComplete="off"
      value={draft}
      aria-invalid={invalid || unparsed ? true : undefined}
      aria-describedby={describedBy}
      onChange={(e) => {
        setDraft(e.target.value);
        const next = parse(e.target.value);
        if (next !== null) onCommit(next);
      }}
      {...rest}
    />
  );
}

export interface RunnerSizeFieldsProps {
  /** Millicores and MiB reserved for each run. */
  value: { cpuMillicores: number; memoryMiB: number };
  /**
   * The project Maximum in the same units; 0 means no limits are set. `null` means the reader may not see it (no
   * `project:update`): Runs at once and the above-maximum banner are not drawn.
   */
  maximum: { cpuMillicores: number; memoryMiB: number } | null;
  readOnly: boolean;
  errors: { cpu?: string; memory?: string };
  onChange: (value: { cpuMillicores: number; memoryMiB: number }) => void;
  /** Tells the screen whether a box holds text that is not a number, so it can hold Save back. */
  onInvalidChange?: (invalid: boolean) => void;
}

function runsAtOnce(size: RunnerSizeFieldsProps['value'], max: NonNullable<RunnerSizeFieldsProps['maximum']>): number {
  if (size.cpuMillicores <= 0 || size.memoryMiB <= 0) return 0;
  return Math.min(Math.floor(max.cpuMillicores / size.cpuMillicores), Math.floor(max.memoryMiB / size.memoryMiB));
}

export function RunnerSizeFields({
  value,
  maximum,
  readOnly,
  errors,
  onChange,
  onInvalidChange,
}: RunnerSizeFieldsProps) {
  const { bad, mark } = useInvalidText(onInvalidChange);
  const noLimits = maximum !== null && maximum.cpuMillicores === 0 && maximum.memoryMiB === 0;
  const over =
    maximum !== null &&
    !noLimits &&
    (value.cpuMillicores > maximum.cpuMillicores || value.memoryMiB > maximum.memoryMiB);
  return (
    <div className={styles.fields}>
      <p className={styles.help}>
        CPU and memory reserved for each run.
        {maximum !== null && <> Runs at once is worked out from your project&apos;s maximum.</>}
      </p>
      {over && (
        <Banner tone="warn" icon={<Icon name="warning" size={16} />}>
          Runner size is above the project maximum. New runs on this runner will fail until you lower it.
        </Banner>
      )}
      <div className={styles.row}>
        <Field label="CPU (cores)" error={errors.cpu ?? (bad.has('cpu') ? NOT_A_NUMBER : undefined)}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="cpu"
              onTextInvalid={mark}
              unit="cores"
              value={value.cpuMillicores}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(cpuMillicores) => onChange({ ...value, cpuMillicores })}
            />
          )}
        </Field>
        <Field label="Memory (GB)" error={errors.memory ?? (bad.has('memory') ? NOT_A_NUMBER : undefined)}>
          {({ id, describedBy, invalid }) => (
            <QuantityInput
              id={id}
              fieldKey="memory"
              onTextInvalid={mark}
              unit="gb"
              value={value.memoryMiB}
              readOnly={readOnly}
              invalid={invalid}
              describedBy={describedBy}
              onCommit={(memoryMiB) => onChange({ ...value, memoryMiB })}
            />
          )}
        </Field>
        {maximum !== null && (
          <Field label="Runs at once" help={noLimits ? 'No limits set yet.' : undefined}>
            {({ id, describedBy }) => (
              <output id={id} aria-describedby={describedBy} className={styles.runs}>
                {runsAtOnce(value, maximum)}
              </output>
            )}
          </Field>
        )}
      </div>
    </div>
  );
}
