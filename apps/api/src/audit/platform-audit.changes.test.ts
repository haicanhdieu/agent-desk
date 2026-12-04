import { describe, expect, it } from 'vitest';
import { changesOf } from './platform-audit.service';

const limits = (cpuMax: number) => ({
  cpu: { guaranteed: 1, maximum: cpuMax },
  memory: { guaranteed: 4, maximum: 8 },
});

describe('platform audit changesOf resource_allocation.updated', () => {
  it('shows each changed limit with its old and new value', () => {
    expect(
      changesOf('resource_allocation.updated', {
        change: 'resource_allocation',
        before: limits(2),
        after: limits(3),
        version: 4,
      }),
    ).toEqual([{ field: 'cpuMaximum', from: '2', to: '3' }]);
  });

  it('shows none when there was no earlier saved value (an old value is never guessed)', () => {
    expect(changesOf('resource_allocation.updated', { before: null, after: limits(3) })).toEqual([]);
  });
});
