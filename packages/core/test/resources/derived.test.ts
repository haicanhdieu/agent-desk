import { describe, expect, it } from 'vitest';
import { derivedMaxConcurrentRuns } from '../../src/resources/accounting';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });

describe('derivedMaxConcurrentRuns (BR-9)', () => {
  const big = v(100000, 100000);

  it('takes the lower of floor(max / runner) for CPU and RAM', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(1000, 2048), projectMax: v(4000, 8192), orgMax: big, poolMax: big }),
    ).toBe(4);
  });

  it('is CPU-bound when CPU allows fewer runs', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(2000, 2048), projectMax: v(4000, 8192), orgMax: big, poolMax: big }),
    ).toBe(2);
  });

  it('is RAM-bound when RAM allows fewer runs', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(1000, 3072), projectMax: v(4000, 8192), orgMax: big, poolMax: big }),
    ).toBe(2);
  });

  it('is 0 when no limits are set', () => {
    expect(derivedMaxConcurrentRuns({ runner: v(1000, 2048), projectMax: v(0, 0), orgMax: big, poolMax: big })).toBe(0);
  });

  it('is 0 when the maximum is less than one run', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(1000, 2048), projectMax: v(999, 8192), orgMax: big, poolMax: big }),
    ).toBe(0);
  });

  it('uses min(project, org, pool) as the effective maximum', () => {
    expect(
      derivedMaxConcurrentRuns({
        runner: v(1000, 1024),
        projectMax: v(8000, 8192),
        orgMax: v(3000, 8192),
        poolMax: v(8000, 2048),
      }),
    ).toBe(2);
  });

  it('ignores an unset pool', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(1000, 1024), projectMax: v(2000, 8192), orgMax: big, poolMax: null }),
    ).toBe(2);
  });

  it('is null (unlimited) when the runner size constrains no dimension', () => {
    expect(
      derivedMaxConcurrentRuns({ runner: v(0, 0), projectMax: v(4000, 8192), orgMax: big, poolMax: big }),
    ).toBeNull();
  });
});
