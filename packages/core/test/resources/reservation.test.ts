import { describe, expect, it } from 'vitest';
import { runnerSizeOrDefault } from '../../src/resources/reservation';

const defaults = { cpuMillicores: 500, memoryMiB: 1024 };

describe('runnerSizeOrDefault', () => {
  it('returns the default for null and the runner size otherwise', () => {
    expect(runnerSizeOrDefault(null, defaults)).toEqual(defaults);
    expect(runnerSizeOrDefault({ cpuMillicores: 2000, memoryMiB: 4096 }, defaults)).toEqual({
      cpuMillicores: 2000,
      memoryMiB: 4096,
    });
  });
});
