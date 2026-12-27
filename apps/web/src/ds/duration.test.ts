import { describe, expect, it } from 'vitest';
import { splitSeconds } from './duration';

describe('splitSeconds', () => {
  it.each([
    [90, '90', 'seconds'],
    [300, '5', 'minutes'],
    [5400, '90', 'minutes'],
    [86400, '24', 'hours'],
    [259200, '3', 'days'],
  ] as const)('%i s is %s %s', (seconds, value, unit) => {
    expect(splitSeconds(seconds, ['seconds', 'minutes', 'hours', 'days'])).toEqual({ value, unit });
  });

  it('writes a decimal in the smallest offered unit when none holds the value exactly', () => {
    expect(splitSeconds(90)).toEqual({ value: '1.5', unit: 'minutes' });
  });
});
