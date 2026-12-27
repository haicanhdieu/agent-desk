import { describe, expect, it } from 'vitest';
import { limitsEveryday } from '../mocks/limits';
import { limitRows, timeWords } from './limitsWords';

const values = (card: 'fresh' | 'live' | 'saved', over: Partial<typeof limitsEveryday> = {}) =>
  limitRows(card, { ...limitsEveryday, ...over }).map((row) => [row.label, row.value, row.detail]);

describe('timeWords', () => {
  it.each([
    [1, '1 second'],
    [60, '1 minute'],
    [90, '90 seconds'],
    [5400, '90 minutes'],
    [86400, '24 hours'],
    [259200, '3 days'],
  ])('%i s reads "%s"', (seconds, words) => {
    expect(timeWords(seconds)).toBe(words);
  });
});

describe('limitRows', () => {
  it('words the product defaults', () => {
    expect(values('fresh')).toEqual([['Runs per ticket', 'At most 5', 'Further commands on that ticket are ignored.']]);
    expect(values('live')).toEqual([
      ['Run time limit', '24 hours, then the run is paused', 'Its work is saved. Press Resume to continue.'],
      ['Pause after no activity', '5 minutes', 'A run in Needs you becomes Paused. A Done run becomes Succeeded.'],
      ['Automatic resumes after a crash', 'Up to 5 times in a row', 'After the last try the run stays Paused.'],
    ]);
    expect(values('saved')).toEqual([
      ['Keep paused runs for', '7 days', 'Then the run expires and its session is deleted for good.'],
      [
        'Keep succeeded sessions for',
        '24 hours, at most 10 sessions',
        'Whichever comes first. Until then you can reopen the run.',
      ],
    ]);
  });

  it('writes Off and No limit, never 0', () => {
    expect(values('fresh', { maxRunsPerTicket: 0 })).toEqual([
      ['Runs per ticket', 'No limit', 'A ticket can start any number of runs.'],
    ]);
    expect(values('live', { autoResumeMax: 0 })[2]).toEqual([
      'Automatic resumes after a crash',
      'Off',
      'A crashed run stays Paused until someone resumes it.',
    ]);
    expect(values('saved', { keptDoneSessionsMax: 0 })[1]).toEqual([
      'Keep succeeded sessions for',
      '24 hours, no limit on the number',
      'Until then you can reopen the run.',
    ]);
    expect(values('saved', { doneKeepSeconds: 0 })[1]).toEqual([
      'Keep succeeded sessions',
      'Off',
      "New succeeded runs can't be reopened.",
    ]);
  });

  it('writes the other sentence when the run keeps going', () => {
    expect(values('live', { autoRequeue: true })[0]).toEqual([
      'Run time limit',
      '24 hours, then a working run keeps going',
      'It gives way when another run needs the room, and continues by itself. A run in Needs you is paused.',
    ]);
  });

  it('uses the singular for one', () => {
    expect(values('live', { autoResumeMax: 1 })[2]?.[1]).toBe('Up to 1 time in a row');
    expect(values('saved', { keptDoneSessionsMax: 1 })[1]?.[1]).toBe('24 hours, at most 1 session');
  });
});
