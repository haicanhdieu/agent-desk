// Unit conversion for DurationInput: a limit typed as a number plus minutes, hours or days.

export type DurationUnit = 'minutes' | 'hours' | 'days';

export const MINUTES_PER_HOUR = 60;
export const MINUTES_PER_DAY = 1440;
/** From two days on, a duration reads in days ("2 d 3 h"); below, in hours ("36 h"), so 24 h stays "24 h". */
export const DAYS_FROM_MINUTES = 2 * MINUTES_PER_DAY;

const UNIT_MINUTES: Record<DurationUnit, number> = { minutes: 1, hours: MINUTES_PER_HOUR, days: MINUTES_PER_DAY };

/** The largest unit that holds `minutes` exactly (days only from two days). */
export function splitMinutes(minutes: number): { value: string; unit: DurationUnit } {
  if (minutes >= DAYS_FROM_MINUTES && minutes % MINUTES_PER_DAY === 0) {
    return { value: String(minutes / MINUTES_PER_DAY), unit: 'days' };
  }
  if (minutes >= MINUTES_PER_HOUR && minutes % MINUTES_PER_HOUR === 0) {
    return { value: String(minutes / MINUTES_PER_HOUR), unit: 'hours' };
  }
  return { value: String(minutes), unit: 'minutes' };
}

/** A typed value in `unit` as minutes; NaN when it is not a number (the server then rejects it with a message). */
export function minutesIn(value: string, unit: DurationUnit): number {
  return Number(value) * UNIT_MINUTES[unit];
}

/** A unit a time field can offer. */
export type TimeUnit = DurationUnit | 'seconds';

const UNIT_SECONDS: Record<TimeUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

/**
 * The largest of `units` (smallest first) that holds `seconds` exactly, days only from two days. When none does, the
 * value is a decimal in the smallest unit offered.
 */
export function splitSeconds(
  seconds: number,
  units: readonly TimeUnit[] = ['minutes', 'hours', 'days'],
): { value: string; unit: TimeUnit } {
  const holds = (unit: TimeUnit) =>
    seconds % UNIT_SECONDS[unit] === 0 && seconds >= (unit === 'days' ? 2 : 1) * UNIT_SECONDS[unit];
  const unit = [...units].reverse().find(holds) ?? units[0] ?? 'seconds';
  return { value: String(seconds / UNIT_SECONDS[unit]), unit };
}
