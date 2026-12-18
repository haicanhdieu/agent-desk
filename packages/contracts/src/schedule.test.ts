import { describe, expect, it } from 'vitest';
import {
  SPAWNER_MIN_GAP_MINUTES,
  isTimeZone,
  minGapMinutes,
  nextFireTimes,
  parseCron,
  presetFromCron,
  presetToCron,
  scheduleError,
  type SchedulePreset,
} from './schedule';

const NOW = new Date('2026-12-17T01:00:00Z'); // 08:00 Asia/Saigon
const iso = (dates: Date[]): string[] => dates.map((d) => d.toISOString());

describe('parseCron', () => {
  it.each([
    '0 9 * *',
    '0 0 9 * * 1',
    '0 9 * * MON',
    '0 9 * * 1; ls',
    '60 9 * * *',
    '0 24 * * *',
    '0 9 0 * *',
    '0 9 32 * *',
    '0 9 * 13 *',
    '0 9 * * 8',
    '*/0 * * * *',
    '5-1 * * * *',
    '',
  ])('returns null for %j', (expr) => {
    expect(parseCron(expr)).toBeNull();
  });

  it('expands lists, ranges and steps and reads weekday 7 as 0', () => {
    const f = parseCron('0,30 9-11 */10 * 5-7');
    expect(f).toEqual({
      minute: [0, 30],
      hour: [9, 10, 11],
      dayOfMonth: [1, 11, 21, 31],
      month: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      dayOfWeek: [0, 5, 6],
      dayOfMonthAny: true, // a field that starts with `*` counts as any (vixie cron)
      dayOfWeekAny: false,
    });
  });

  it('marks wildcard day fields as any', () => {
    const f = parseCron('0 9 * * *');
    expect(f?.dayOfMonthAny).toBe(true);
    expect(f?.dayOfWeekAny).toBe(true);
  });
});

describe('minGapMinutes', () => {
  it.each([
    // */14 fires at 0, 14, 28, 42, 56, then 0 of the next hour: the wrap gap is 4.
    ['*/14 * * * *', 4],
    ['*/15 * * * *', 15],
    ['* * * * *', 1],
    ['0,10 * * * *', 10],
    ['0,50 * * * *', 10],
    ['0 9 * * *', 1440],
  ])('gap of %s is %d', (cron, gap) => {
    expect(minGapMinutes(cron)).toBe(gap);
  });

  it('is null for a malformed cron', () => {
    expect(minGapMinutes('0 9 * *')).toBeNull();
  });

  it('is at least the minimum for a rare day-of-month cron', () => {
    expect(minGapMinutes('*/10 * 20 * *')).toBe(10);
  });
});

describe('nextFireTimes', () => {
  it('Daily 09:00 in Asia/Saigon', () => {
    expect(iso(nextFireTimes('0 9 * * *', 'Asia/Saigon', { now: NOW }))).toEqual([
      '2026-12-17T02:00:00.000Z',
      '2026-12-18T02:00:00.000Z',
      '2026-12-19T02:00:00.000Z',
    ]);
  });

  it('Daily 07:00 starts tomorrow once today has passed', () => {
    expect(iso(nextFireTimes('0 7 * * *', 'Asia/Saigon', { now: NOW }))).toEqual([
      '2026-12-18T00:00:00.000Z',
      '2026-12-19T00:00:00.000Z',
      '2026-12-20T00:00:00.000Z',
    ]);
  });

  it('Weekdays 09:00 skips the weekend', () => {
    expect(iso(nextFireTimes('0 9 * * 1-5', 'Asia/Saigon', { now: NOW }))).toEqual([
      '2026-12-17T02:00:00.000Z',
      '2026-12-18T02:00:00.000Z',
      '2026-12-21T02:00:00.000Z',
    ]);
  });

  it('Weekly Monday 09:00', () => {
    expect(iso(nextFireTimes('0 9 * * 1', 'Asia/Saigon', { now: NOW }))).toEqual([
      '2026-12-21T02:00:00.000Z',
      '2026-12-28T02:00:00.000Z',
      '2027-01-04T02:00:00.000Z',
    ]);
  });

  it('Hourly at :15', () => {
    expect(iso(nextFireTimes('15 * * * *', 'Asia/Saigon', { now: NOW }))).toEqual([
      '2026-12-17T01:15:00.000Z',
      '2026-12-17T02:15:00.000Z',
      '2026-12-17T03:15:00.000Z',
    ]);
  });

  it('reads the wall clock in the given zone (America/New_York)', () => {
    expect(iso(nextFireTimes('0 9 * * *', 'America/New_York', { now: NOW }))).toEqual([
      '2026-12-17T14:00:00.000Z',
      '2026-12-18T14:00:00.000Z',
      '2026-12-19T14:00:00.000Z',
    ]);
  });

  it('keeps 09:00 local across the March 2027 DST change', () => {
    const now = new Date('2027-03-12T20:00:00Z');
    expect(iso(nextFireTimes('0 9 * * *', 'America/New_York', { now }))).toEqual([
      '2027-03-13T14:00:00.000Z',
      '2027-03-14T13:00:00.000Z',
      '2027-03-15T13:00:00.000Z',
    ]);
  });

  it('uses the day-of-month OR day-of-week rule when both are set', () => {
    // 1st of the month or any Monday
    expect(iso(nextFireTimes('0 9 1 * 1', 'Asia/Saigon', { now: NOW, count: 3 }))).toEqual([
      '2026-12-21T02:00:00.000Z',
      '2026-12-28T02:00:00.000Z',
      '2027-01-01T02:00:00.000Z',
    ]);
  });

  it('fires only every other day for a star-step day of month with a star weekday', () => {
    expect(iso(nextFireTimes('0 9 */2 * *', 'Asia/Saigon', { now: NOW, count: 3 }))).toEqual([
      '2026-12-17T02:00:00.000Z',
      '2026-12-19T02:00:00.000Z',
      '2026-12-21T02:00:00.000Z',
    ]);
  });

  it('needs both a star-step day of month and the weekday to match', () => {
    expect(iso(nextFireTimes('0 9 */2 * 1', 'Asia/Saigon', { now: NOW, count: 3 }))).toEqual([
      '2026-12-21T02:00:00.000Z',
      '2027-01-11T02:00:00.000Z',
      '2027-01-25T02:00:00.000Z',
    ]);
  });

  it('honours count', () => {
    expect(nextFireTimes('0 9 * * *', 'Asia/Saigon', { now: NOW, count: 5 })).toHaveLength(5);
  });

  it('returns [] for an invalid cron or zone', () => {
    expect(nextFireTimes('0 9 * *', 'Asia/Saigon', { now: NOW })).toEqual([]);
    expect(nextFireTimes('0 9 * * *', 'Mars/Base', { now: NOW })).toEqual([]);
  });
});

describe('presets', () => {
  const presets: Array<[SchedulePreset, string]> = [
    [{ repeats: 'hourly', minute: 15 }, '15 * * * *'],
    [{ repeats: 'daily', time: '09:00' }, '0 9 * * *'],
    [{ repeats: 'weekdays', time: '07:30' }, '30 7 * * 1-5'],
    [{ repeats: 'weekly', day: 1, time: '09:00' }, '0 9 * * 1'],
    [{ repeats: 'weekly', day: 0, time: '23:45' }, '45 23 * * 0'],
    [{ repeats: 'custom', cron: '0,10 * * * *' }, '0,10 * * * *'],
  ];

  it.each(presets)('round-trips %j', (preset, cron) => {
    expect(presetToCron(preset)).toBe(cron);
    expect(presetFromCron(cron)).toEqual(preset);
  });

  it('reads a non-preset cron as custom', () => {
    expect(presetFromCron('*/20 9 * * *')).toEqual({ repeats: 'custom', cron: '*/20 9 * * *' });
  });
});

describe('isTimeZone', () => {
  it('accepts IANA zones and rejects others', () => {
    expect(isTimeZone('Asia/Saigon')).toBe(true);
    expect(isTimeZone('Mars/Base')).toBe(false);
    expect(isTimeZone('')).toBe(false);
    expect(isTimeZone('UTC')).toBe(true);
    expect(isTimeZone('Asia/Ho_Chi_Minh')).toBe(true);
  });

  it.each([
    '+05:00',
    '-08:00',
    'asia/saigon',
    'utc',
    'Asia/saigon',
    ' UTC',
    'AMERICA/NEW_YORK',
    'America/New_york',
    'Utc',
  ])('rejects %s', (tz) => {
    expect(isTimeZone(tz)).toBe(false);
  });
});

describe('scheduleError', () => {
  it('is null for a valid schedule', () => {
    expect(scheduleError('0 9 * * *', 'Asia/Saigon')).toBeNull();
    expect(SPAWNER_MIN_GAP_MINUTES).toBe(15);
  });

  it('flags a malformed cron on cron', () => {
    expect(scheduleError('0 9 * *', 'Asia/Saigon')).toEqual({
      path: 'cron',
      message: 'Use five fields: minute hour day month weekday.',
    });
  });

  it('flags a gap under 15 minutes on cron and names the shortest gap', () => {
    expect(scheduleError('*/14 * * * *', 'Asia/Saigon')).toEqual({
      path: 'cron',
      message: 'Runs at least 15 minutes apart. This cron runs every 4 minutes.',
    });
    expect(scheduleError('*/15 * * * *', 'Asia/Saigon')).toBeNull();
  });

  it('flags a bad zone on timeZone', () => {
    expect(scheduleError('0 9 * * *', 'Mars/Base')?.path).toBe('timeZone');
  });
});
