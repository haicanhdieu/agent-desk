import type { ProjectDto } from '@agentdesk/contracts';
import { describe, expect, it, vi } from 'vitest';
import { projectFixtures } from '@/mocks/dto/projects';
import { limitsEveryday, limitsRanges } from '@/mocks/limits';
import type { LimitsDraft } from '@/components/LimitsPane';
import { capacityOf, LIMITS_MESSAGES, LIMITS_RANGES, limitsCheck, limitsDraftOf, limitValuesOf } from './limits.form';

function fixture<T>(list: T[]): T {
  const first = list[0];
  if (!first) throw new Error('no fixture');
  return first;
}
const project: ProjectDto = fixture(projectFixtures);
const saved = limitsEveryday;
const draft = (over: Partial<LimitsDraft> = {}): LimitsDraft => ({ ...limitsDraftOf(saved), ...over });

describe('limitValuesOf', () => {
  it('keeps the project limits in seconds, so 90 seconds stays 90 seconds', () => {
    const values = limitValuesOf({ ...project, idleEndSeconds: 90, timeoutSeconds: 5400 });
    expect(values).toEqual({
      maxRunsPerTicket: project.maxRunsPerTicket,
      timeoutSeconds: 5400,
      autoRequeue: project.autoRequeue,
      idleEndSeconds: 90,
      autoResumeMax: project.autoResumeMax,
      pausedKeepSeconds: project.pausedKeepSeconds,
      doneKeepSeconds: project.doneKeepSeconds,
      keptDoneSessionsMax: project.keptDoneSessionsMax,
    });
  });
});

describe('limitsDraftOf', () => {
  it('writes each time in the largest unit of its field that holds it exactly', () => {
    const made = limitsDraftOf({ ...saved, idleEndSeconds: 90, timeoutSeconds: 5400 });
    expect(made.idleEndSeconds).toEqual({ value: '90', unit: 'seconds' });
    expect(made.timeoutSeconds).toEqual({ value: '90', unit: 'minutes' });
    expect(made.pausedKeepSeconds).toEqual({ value: '7', unit: 'days' });
  });

  it('a setting that is off holds its default, ready for when it is turned on', () => {
    const made = limitsDraftOf({
      ...saved,
      maxRunsPerTicket: 0,
      autoResumeMax: 0,
      doneKeepSeconds: 0,
      keptDoneSessionsMax: 0,
    });
    expect(made.maxRunsPerTicket).toEqual({ on: false, value: '5' });
    expect(made.autoResumeMax).toEqual({ on: false, value: '5' });
    expect(made.doneKeepSeconds).toEqual({ on: false, value: '24', unit: 'hours' });
    expect(made.keptDoneSessionsMax).toEqual({ on: false, value: '10' });
  });
});

describe('LIMITS_RANGES', () => {
  it('reads the allowed values from the contracts, as the fields show them', () => {
    expect(LIMITS_RANGES).toEqual(limitsRanges);
  });
});

describe('limitsCheck', () => {
  it('nothing changed: Save is off and nothing is sent', () => {
    for (const card of ['fresh', 'live', 'saved'] as const) {
      expect(limitsCheck(card, draft(), saved)).toEqual({ body: {}, errors: {}, changed: false, canSave: false });
    }
  });

  it('sends only the changed fields of the pane', () => {
    const next = draft({
      timeoutSeconds: { value: '1.5', unit: 'hours' },
      autoRequeue: true,
      maxRunsPerTicket: { on: true, value: '9' },
    });
    expect(limitsCheck('live', next, saved)).toEqual({
      body: { timeoutSeconds: 5400, autoRequeue: true },
      errors: {},
      changed: true,
      canSave: true,
    });
    expect(limitsCheck('fresh', next, saved).body).toEqual({ maxRunsPerTicket: 9 });
  });

  it('typing the old value back turns Save off again, in another unit too', () => {
    const next = draft({ timeoutSeconds: { value: '1440', unit: 'minutes' } });
    expect(limitsCheck('live', next, saved)).toMatchObject({ changed: false, canSave: false });
  });

  it('Off and No limit send 0', () => {
    const off = draft({
      maxRunsPerTicket: { on: false, value: '5' },
      autoResumeMax: { on: false, value: '5' },
      doneKeepSeconds: { on: false, value: '24', unit: 'hours' },
      keptDoneSessionsMax: { on: false, value: '10' },
    });
    expect(limitsCheck('fresh', off, saved).body).toEqual({ maxRunsPerTicket: 0 });
    expect(limitsCheck('live', off, saved).body).toEqual({ autoResumeMax: 0 });
    // The sessions count is hidden with the switch off: it is neither checked nor sent.
    expect(limitsCheck('saved', off, saved).body).toEqual({ doneKeepSeconds: 0 });
  });

  it('a hidden or unused number is never a mistake', () => {
    const off = draft({
      maxRunsPerTicket: { on: false, value: 'x' },
      autoResumeMax: { on: false, value: '' },
      doneKeepSeconds: { on: false, value: '', unit: 'hours' },
      keptDoneSessionsMax: { on: true, value: 'x' },
    });
    expect(limitsCheck('fresh', off, saved).errors).toEqual({});
    expect(limitsCheck('live', off, saved).errors).toEqual({});
    expect(limitsCheck('saved', off, saved).errors).toEqual({});
  });

  it('turning a setting off and on again keeps what was typed and changes nothing', () => {
    const made = draft();
    const next = { ...made, doneKeepSeconds: { ...made.doneKeepSeconds, on: true } };
    expect(limitsCheck('saved', next, saved).changed).toBe(false);
  });

  const count = (value: string) => ({ on: true, value });
  const time = (value: string, unit: 'seconds' | 'minutes' | 'hours' | 'days') => ({ value, unit });

  it.each([
    ['fresh', { maxRunsPerTicket: count('1') }],
    ['fresh', { maxRunsPerTicket: count('50') }],
    ['live', { timeoutSeconds: time('1', 'minutes') }],
    ['live', { timeoutSeconds: time('7', 'days') }],
    ['live', { idleEndSeconds: time('30', 'seconds') }],
    ['live', { idleEndSeconds: time('10', 'minutes') }],
    ['live', { autoResumeMax: count('1') }],
    ['live', { autoResumeMax: count('10') }],
    ['saved', { pausedKeepSeconds: time('1', 'hours') }],
    ['saved', { pausedKeepSeconds: time('30', 'days') }],
    ['saved', { doneKeepSeconds: { on: true, ...time('1', 'minutes') } }],
    ['saved', { doneKeepSeconds: { on: true, ...time('7', 'days') } }],
    ['saved', { keptDoneSessionsMax: count('1') }],
    ['saved', { keptDoneSessionsMax: count('100000') }],
  ] as const)('%s accepts the end of a range: %j', (card, over) => {
    expect(limitsCheck(card, draft(over), saved)).toMatchObject({ errors: {}, canSave: true });
  });

  const WRONG = {
    maxRunsPerTicket: 'Enter a whole number from 1 to 50.',
    timeoutSeconds: 'Enter a time from 1 minute to 7 days.',
    idleEndSeconds: 'Enter a time from 30 seconds to 10 minutes.',
    autoResumeMax: 'Enter a whole number from 1 to 10.',
    pausedKeepSeconds: 'Enter a time from 1 hour to 30 days.',
    doneKeepSeconds: 'Enter a time from 1 minute to 7 days.',
    keptDoneSessionsMax: 'Enter a whole number, 1 or more.',
  } as const;

  it('has the message of every field', () => {
    expect(LIMITS_MESSAGES).toEqual(WRONG);
  });

  it.each([
    ['fresh', 'maxRunsPerTicket', count('0')],
    ['fresh', 'maxRunsPerTicket', count('51')],
    ['fresh', 'maxRunsPerTicket', count('2.5')],
    ['fresh', 'maxRunsPerTicket', count('')],
    ['live', 'timeoutSeconds', time('0.5', 'minutes')],
    ['live', 'timeoutSeconds', time('8', 'days')],
    ['live', 'timeoutSeconds', time('', 'hours')],
    ['live', 'idleEndSeconds', time('29', 'seconds')],
    ['live', 'idleEndSeconds', time('11', 'minutes')],
    ['live', 'idleEndSeconds', time('90.5', 'seconds')],
    ['live', 'autoResumeMax', count('0')],
    ['live', 'autoResumeMax', count('11')],
    ['saved', 'pausedKeepSeconds', time('59', 'minutes')],
    ['saved', 'pausedKeepSeconds', time('31', 'days')],
    ['saved', 'doneKeepSeconds', { on: true, ...time('0', 'minutes') }],
    ['saved', 'doneKeepSeconds', { on: true, ...time('two', 'hours') }],
    ['saved', 'doneKeepSeconds', { on: true, ...time('8', 'days') }],
    ['saved', 'keptDoneSessionsMax', count('0')],
    ['saved', 'keptDoneSessionsMax', count('-1')],
    ['saved', 'keptDoneSessionsMax', count('')],
  ] as const)('%s refuses %s %j and Save stays off', (card, field, typed) => {
    const result = limitsCheck(card, draft({ [field]: typed }), saved);
    expect(result.errors).toEqual({ [field]: WRONG[field] });
    expect(result.canSave).toBe(false);
    expect(result.body).toEqual({});
  });
});

describe('capacityOf', () => {
  const onRetry = vi.fn();
  const figures = { guaranteed: 1, maximum: 2, reserved: 1, borrowed: 0, available: 1 };
  const data = { cpu: figures, memory: figures, platformUnset: false };

  it('reads the state of the resources query', () => {
    expect(capacityOf({ resources: { status: 'pending' }, onRetry }).summary.state).toBe('loading');
    expect(capacityOf({ resources: { status: 'error' }, onRetry }).summary.state).toBe('error');
    expect(capacityOf({ resources: { status: 'success', data }, onRetry }).summary.state).toBe('ready');
  });

  it('tells no limits set from platform capacity not set', () => {
    const zero = { ...figures, guaranteed: 0, maximum: 0 };
    const empty = capacityOf({ resources: { status: 'success', data: { ...data, cpu: zero, memory: zero } }, onRetry });
    expect(empty.summary.state).toBe('empty');
    const unset = capacityOf({ resources: { status: 'success', data: { ...data, platformUnset: true } }, onRetry });
    expect(unset).toMatchObject({ platformUnset: true, summary: { state: 'unset', figures: null } });
  });
});
