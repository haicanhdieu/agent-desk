import { Field, Select, TextInput } from '@/ds';
import type { ScheduleDraft, ScheduleRepeats, Weekday } from './RuleSentence';
import styles from '@/components/Composites.module.css';

export interface ScheduleFieldsProps {
  value: ScheduleDraft;
  onChange(next: ScheduleDraft): void;
  /** The zones the Time zone select offers (`Intl.supportedValuesOf('timeZone')` in the app). The saved zone stays selectable. */
  timeZones: readonly string[];
  /** Field-level messages from a save (problem pointers `/schedule/cron`, `/schedule/timeZone`) or the request schema. */
  errors?: Partial<Record<'repeats' | 'minute' | 'time' | 'cron' | 'timeZone', string>>;
}

const REPEATS: { value: ScheduleRepeats; label: string }[] = [
  { value: 'hourly', label: 'Hourly' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'custom', label: 'Custom (cron)' },
];

const DAYS: { value: Weekday; label: string }[] = [
  { value: 'mon', label: 'Monday' },
  { value: 'tue', label: 'Tuesday' },
  { value: 'wed', label: 'Wednesday' },
  { value: 'thu', label: 'Thursday' },
  { value: 'fri', label: 'Friday' },
  { value: 'sat', label: 'Saturday' },
  { value: 'sun', label: 'Sunday' },
];

const isRepeats = (v: string): v is ScheduleRepeats => REPEATS.some((r) => r.value === v);
const isWeekday = (v: string): v is Weekday => DAYS.some((d) => d.value === v);

/** The When fields of a scheduled spawner: Repeats, then that preset's fields, then Time zone. Controlled. */
export function ScheduleFields({ value, onChange, timeZones, errors }: ScheduleFieldsProps) {
  const set = (patch: Partial<ScheduleDraft>) => onChange({ ...value, ...patch });
  const zones = timeZones.includes(value.timeZone) ? timeZones : [value.timeZone, ...timeZones];
  const { repeats } = value;
  return (
    <div className={styles.grid2}>
      <Field label="Repeats" error={errors?.repeats}>
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={repeats}
            onChange={(e) => isRepeats(e.target.value) && set({ repeats: e.target.value })}
          >
            {REPEATS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {repeats === 'hourly' && (
        <Field label="Minute past the hour" help="0 to 59." error={errors?.minute}>
          {({ id, describedBy, invalid }) => (
            <TextInput
              numeric
              type="number"
              min={0}
              max={59}
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              value={value.minute}
              onChange={(e) => set({ minute: Number(e.target.value) })}
            />
          )}
        </Field>
      )}
      {repeats === 'weekly' && (
        <Field label="On">
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={value.day}
              onChange={(e) => isWeekday(e.target.value) && set({ day: e.target.value })}
            >
              {DAYS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {(repeats === 'daily' || repeats === 'weekdays' || repeats === 'weekly') && (
        <Field label="At" error={errors?.time}>
          {({ id, describedBy, invalid }) => (
            <TextInput
              numeric
              type="time"
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              value={value.time}
              onChange={(e) => set({ time: e.target.value })}
            />
          )}
        </Field>
      )}
      {repeats === 'custom' && (
        <Field
          className={styles.full}
          label="Cron"
          help="Five fields: minute hour day month weekday. Runs at least 15 minutes apart."
          error={errors?.cron}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              mono
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              placeholder="0 9 * * 1"
              value={value.cron}
              onChange={(e) => set({ cron: e.target.value })}
            />
          )}
        </Field>
      )}
      <Field label="Time zone" error={errors?.timeZone}>
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={value.timeZone}
            onChange={(e) => set({ timeZone: e.target.value })}
          >
            {zones.map((z) => (
              <option key={z}>{z}</option>
            ))}
          </Select>
        )}
      </Field>
    </div>
  );
}
