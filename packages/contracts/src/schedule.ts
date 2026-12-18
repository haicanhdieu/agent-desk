/**
 * Cron helper for spawner schedules. Pure: no machine clock and no machine
 * zone; callers inject `now` and the IANA zone.
 */

export const SPAWNER_MIN_GAP_MINUTES = 15;

export type CronFields = {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
  dayOfMonthAny: boolean;
  dayOfWeekAny: boolean;
};

const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const FIELD_CHARS = /^[0-9*,/-]+$/;
const DIGITS = /^\d+$/;

function parseNumber(s: string): number | null {
  return DIGITS.test(s) ? Number(s) : null;
}

function parsePart(part: string, min: number, max: number): number[] | null {
  const [rangePart, stepPart, ...extra] = part.split('/');
  if (rangePart === undefined || extra.length > 0) return null;
  let step = 1;
  if (stepPart !== undefined) {
    const n = parseNumber(stepPart);
    if (n === null || n < 1) return null;
    step = n;
  }
  let lo: number;
  let hi: number;
  if (rangePart === '*') {
    lo = min;
    hi = max;
  } else {
    const bounds = rangePart.split('-');
    if (bounds.length > 2) return null;
    const a = parseNumber(bounds[0] ?? '');
    if (a === null) return null;
    lo = a;
    if (bounds.length === 2) {
      const b = parseNumber(bounds[1] ?? '');
      if (b === null) return null;
      hi = b;
    } else {
      hi = stepPart === undefined ? a : max;
    }
  }
  if (lo < min || hi > max || lo > hi) return null;
  const out: number[] = [];
  for (let v = lo; v <= hi; v += step) out.push(v);
  return out;
}

function parseField(field: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const parsed = parsePart(part, min, max);
    if (parsed === null) return null;
    for (const v of parsed) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expr: string): CronFields | null {
  const fields = expr.split(' ');
  if (fields.length !== 5) return null;
  const parsed: number[][] = [];
  for (let i = 0; i < 5; i++) {
    const field = fields[i] ?? '';
    const range = FIELD_RANGES[i];
    if (range === undefined || !FIELD_CHARS.test(field)) return null;
    const values = parseField(field, range[0], range[1]);
    if (values === null) return null;
    parsed.push(values);
  }
  const [minute, hour, dayOfMonth, month, weekdayRaw] = parsed;
  if (!minute || !hour || !dayOfMonth || !month || !weekdayRaw) return null;
  const dayOfWeek = [...new Set(weekdayRaw.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b);
  return {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    dayOfMonthAny: (fields[2] ?? '').startsWith('*'),
    dayOfWeekAny: (fields[4] ?? '').startsWith('*'),
  };
}

const IANA_NAME = /^[A-Z][A-Za-z0-9_+-]*(\/[A-Z][A-Za-z0-9_+-]*)*$/;

export function isTimeZone(tz: string): boolean {
  // Intl alone also takes offsets ("+05:00") and any letter case. Intl reports a name in its canonical spelling, so a
  // name that differs from it only by letter case ("America/New_york") is rejected. An alias ("Asia/Ho_Chi_Minh"
  // resolves to "Asia/Saigon") differs by more than case and is accepted when each part starts with a capital.
  if (!IANA_NAME.test(tz)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
    return resolved === tz || resolved.toLowerCase() !== tz.toLowerCase() || tz === 'UTC';
  } catch {
    return false;
  }
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

function dayMatches(f: CronFields, day: Date): boolean {
  if (!f.month.includes(day.getUTCMonth() + 1)) return false;
  const domOk = f.dayOfMonth.includes(day.getUTCDate());
  const dowOk = f.dayOfWeek.includes(day.getUTCDay());
  // Vixie cron: a day field that starts with "*" makes the two fields AND; otherwise OR.
  if (f.dayOfMonthAny || f.dayOfWeekAny) return domOk && dowOk;
  return domOk || dowOk;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

/** The wall clock of an instant in `timeZone`, as a UTC-based "naive" timestamp. */
function naiveWallMs(instantMs: number, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
}

function offsetMs(instantMs: number, timeZone: string): number {
  const flooredMs = Math.floor(instantMs / 1000) * 1000;
  return naiveWallMs(flooredMs, timeZone) - flooredMs;
}

function wallToInstantMs(naiveMs: number, timeZone: string): number {
  const first = naiveMs - offsetMs(naiveMs, timeZone);
  const second = naiveMs - offsetMs(first, timeZone);
  return second;
}

export function nextFireTimes(cron: string, timeZone: string, opts: { now: Date; count?: number }): Date[] {
  const f = parseCron(cron);
  if (!f || !isTimeZone(timeZone)) return [];
  const count = opts.count ?? 3;
  const nowMs = opts.now.getTime();
  const out: Date[] = [];
  const startNaive = Math.floor(naiveWallMs(nowMs, timeZone) / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const lastDayMs = startNaive + 5 * 366 * DAY_MS;
  let day = Math.floor(startNaive / DAY_MS) * DAY_MS;
  while (day <= lastDayMs && out.length < count) {
    if (dayMatches(f, new Date(day))) {
      for (const h of f.hour) {
        for (const m of f.minute) {
          const naive = day + h * 60 * MINUTE_MS + m * MINUTE_MS;
          if (naive < startNaive) continue;
          const instant = wallToInstantMs(naive, timeZone);
          if (instant <= nowMs) continue;
          const last = out[out.length - 1];
          if (last && instant <= last.getTime()) continue;
          out.push(new Date(instant));
          if (out.length >= count) return out;
        }
      }
    }
    day += DAY_MS;
  }
  return out;
}

/** Wall-clock days scanned for the shortest gap: a leap year, so every date and weekday occurs. */
const GAP_SCAN_DAYS = 366;
const GAP_SCAN_START_MS = Date.UTC(2028, 0, 1);

export function minGapMinutes(cron: string): number | null {
  const f = parseCron(cron);
  if (!f) return null;
  let previous: number | null = null;
  let best = Number.POSITIVE_INFINITY;
  for (let d = 0; d < GAP_SCAN_DAYS && best > 1; d++) {
    const dayMs = GAP_SCAN_START_MS + d * DAY_MS;
    if (!dayMatches(f, new Date(dayMs))) continue;
    const base = d * 1440;
    for (const h of f.hour) {
      for (const m of f.minute) {
        const at = base + h * 60 + m;
        if (previous !== null) best = Math.min(best, at - previous);
        previous = at;
      }
    }
  }
  return Number.isFinite(best) ? best : GAP_SCAN_DAYS * 1440;
}

export type SchedulePreset =
  | { repeats: 'hourly'; minute: number }
  | { repeats: 'daily' | 'weekdays'; time: string }
  | { repeats: 'weekly'; day: 0 | 1 | 2 | 3 | 4 | 5 | 6; time: string }
  | { repeats: 'custom'; cron: string };

function splitTime(time: string): { minute: number; hour: number } {
  const [h, m] = time.split(':');
  return { hour: Number(h), minute: Number(m) };
}

function formatTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function presetToCron(p: SchedulePreset): string {
  switch (p.repeats) {
    case 'hourly':
      return `${p.minute} * * * *`;
    case 'daily': {
      const { hour, minute } = splitTime(p.time);
      return `${minute} ${hour} * * *`;
    }
    case 'weekdays': {
      const { hour, minute } = splitTime(p.time);
      return `${minute} ${hour} * * 1-5`;
    }
    case 'weekly': {
      const { hour, minute } = splitTime(p.time);
      return `${minute} ${hour} * * ${p.day}`;
    }
    case 'custom':
      return p.cron;
  }
}

const PLAIN_NUMBER = /^(0|[1-9]\d?)$/;

function plain(s: string | undefined, max: number): number | null {
  if (s === undefined || !PLAIN_NUMBER.test(s)) return null;
  const n = Number(s);
  return n <= max ? n : null;
}

export function presetFromCron(cron: string): SchedulePreset {
  const custom: SchedulePreset = { repeats: 'custom', cron };
  const [min, hr, dom, mon, dow, ...rest] = cron.split(' ');
  if (rest.length > 0 || dom !== '*' || mon !== '*') return custom;
  const minute = plain(min, 59);
  if (minute === null) return custom;
  if (hr === '*' && dow === '*') return { repeats: 'hourly', minute };
  const hour = plain(hr, 23);
  if (hour === null) return custom;
  const time = formatTime(hour, minute);
  if (dow === '*') return { repeats: 'daily', time };
  if (dow === '1-5') return { repeats: 'weekdays', time };
  const day = plain(dow, 6);
  if (!isWeekday(day)) return custom;
  return { repeats: 'weekly', day, time };
}

type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

function isWeekday(n: number | null): n is Weekday {
  return n !== null && Number.isInteger(n) && n >= 0 && n <= 6;
}

export function scheduleError(cron: string, timeZone: string): { path: 'cron' | 'timeZone'; message: string } | null {
  const gap = minGapMinutes(cron);
  if (gap === null) {
    return { path: 'cron', message: 'Use five fields: minute hour day month weekday.' };
  }
  if (gap < SPAWNER_MIN_GAP_MINUTES) {
    return {
      path: 'cron',
      message: `Runs at least ${SPAWNER_MIN_GAP_MINUTES} minutes apart. This cron runs every ${gap} minutes.`,
    };
  }
  if (!isTimeZone(timeZone)) {
    return { path: 'timeZone', message: 'Pick a valid time zone.' };
  }
  return null;
}
