import { Field, Select } from '@/ds';

export const DEFAULT_EFFORT_LABEL = 'Default';

export interface EffortPickerProps {
  /** The levels the chosen agent kind accepts. Empty means it has no effort setting: nothing is rendered. */
  levels: readonly string[];
  /** The chosen level; null follows the agent's own default. */
  value: string | null;
  onChange(value: string | null): void;
  help?: string;
  /** A field-level message (e.g. from a problem+json response). */
  error?: string;
}

const DEFAULT_VALUE = '';

/** The rule form's Effort field: Default (null) first, then the levels of the agent kind. */
export function EffortPicker({ levels, value, onChange, help, error }: EffortPickerProps) {
  if (levels.length === 0) return null;
  // A saved level the agent no longer lists stays selectable, so the form never shows a different value than the rule's.
  const unlisted = value !== null && !levels.includes(value);
  return (
    <Field label="Effort" help={help} error={error}>
      {({ id, describedBy, invalid }) => (
        <Select
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          value={value ?? DEFAULT_VALUE}
          onChange={(e) => onChange(e.target.value === DEFAULT_VALUE ? null : e.target.value)}
        >
          <option value={DEFAULT_VALUE}>{DEFAULT_EFFORT_LABEL}</option>
          {unlisted && <option value={value}>{value}</option>}
          {levels.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}
