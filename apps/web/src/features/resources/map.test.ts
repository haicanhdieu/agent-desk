import { describe, expect, it } from 'vitest';
import type { AllocationTableRow, AllocationValue } from '@/components';
import { PLATFORM_ERROR_COPY, validateAllocations } from './map';

const value = (cg: number, cm: number): AllocationValue => ({
  cpu: { guaranteed: cg, maximum: cm },
  memory: { guaranteed: 0, maximum: 0 },
});
const row = (id: string, limits: AllocationValue): AllocationTableRow => ({
  id,
  name: id,
  limits,
  reserved: null,
  borrowed: null,
});

describe('validateAllocations: a total below the guarantees (BR-25, BR-6)', () => {
  // The total was lowered to 12: the guarantees add up to 20, and org a's maximum (15) sits above the total.
  const parent = value(12, 12);
  const rows = [row('a', value(10, 15)), row('b', value(10, 12))];

  it('accepts a save that only lowers a guarantee on a row whose maximum is above the total (TC-25.3)', () => {
    expect(validateAllocations(rows, { a: value(9, 15) }, parent, PLATFORM_ERROR_COPY)).toEqual({});
  });

  it('refuses a raised maximum above the total (TC-6.4)', () => {
    expect(validateAllocations(rows, { a: value(9, 16) }, parent, PLATFORM_ERROR_COPY)).toEqual({
      a: { cpuMaximum: PLATFORM_ERROR_COPY.overMaximum },
    });
  });

  it('refuses a raised guarantee while the total stays over (TC-25.4)', () => {
    expect(validateAllocations(rows, { a: value(11, 15) }, parent, PLATFORM_ERROR_COPY)).toEqual({
      a: { cpuGuaranteed: PLATFORM_ERROR_COPY.notReducing },
    });
  });

  it('refuses a maximum above the total once the save brings the sum within it (BR-6)', () => {
    expect(
      validateAllocations(rows, { a: value(6, 15), b: value(6, 12) }, parent, PLATFORM_ERROR_COPY),
    ).toEqual({ a: { cpuMaximum: PLATFORM_ERROR_COPY.overMaximum } });
  });

  it('still refuses a maximum above the total when nothing is over-allocated (TC-6.4)', () => {
    const fine = [row('a', value(1, 5)), row('b', value(1, 5))];
    expect(validateAllocations(fine, { a: value(1, 13) }, parent, PLATFORM_ERROR_COPY)).toEqual({
      a: { cpuMaximum: PLATFORM_ERROR_COPY.overMaximum },
    });
  });
});
