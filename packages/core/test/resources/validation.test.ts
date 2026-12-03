import { describe, expect, it } from 'vitest';
import { validateOrgAllocations, validateProjectAllocations, validateRunnerSize } from '../../src/resources/validation';
import type { AllocationRowInput } from '../../src/resources/types';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const limits = (cg: number, cm: number, mg: number, mm: number) => ({
  cpu: { guaranteed: cg, maximum: cm },
  memory: { guaranteed: mg, maximum: mm },
});
const row = (
  rowId: string,
  parentId: string | null,
  l: ReturnType<typeof limits>,
  extra: Partial<AllocationRowInput> = {},
): AllocationRowInput => ({ rowId, parentId, limits: l, ...extra });

describe('validateRunnerSize (BR-8, BR-31)', () => {
  it('accepts a runner size within the project maximum', () => {
    expect(validateRunnerSize({ runner: v(1000, 2048), projectMax: v(4000, 8192) })).toEqual([]);
  });

  it('rejects a runner size above the project maximum', () => {
    expect(validateRunnerSize({ runner: v(5000, 2048), projectMax: v(4000, 8192) })).toEqual([
      { rowId: 'runner', field: 'cpuMillicores', code: 'runner_over_maximum' },
    ]);
    expect(validateRunnerSize({ runner: v(1000, 9000), projectMax: v(4000, 8192) })).toEqual([
      { rowId: 'runner', field: 'memoryMiB', code: 'runner_over_maximum' },
    ]);
  });

  it('rejects zero', () => {
    expect(validateRunnerSize({ runner: v(0, 0), projectMax: v(4000, 8192) })).toEqual([
      { rowId: 'runner', field: 'cpuMillicores', code: 'runner_zero' },
      { rowId: 'runner', field: 'memoryMiB', code: 'runner_zero' },
    ]);
  });

  it('does not reject against a project maximum of 0 (no limits set)', () => {
    expect(validateRunnerSize({ runner: v(1000, 2048), projectMax: v(0, 0) })).toEqual([]);
  });
});

describe('validateProjectAllocations (BR-6, BR-7, BR-31)', () => {
  const org = limits(4000, 8000, 8192, 16384);
  const input = (rows: AllocationRowInput[], current: AllocationRowInput[]) => ({
    orgId: 'o1',
    org,
    rows,
    current,
  });

  it('rejects guaranteed above its own maximum', () => {
    const r = row('p1', 'o1', limits(3000, 2000, 0, 1024));
    expect(validateProjectAllocations(input([r], [r]))).toEqual([
      { rowId: 'p1', field: 'cpu.guaranteed', code: 'maximum_below_guaranteed' },
    ]);
  });

  it('rejects a child maximum above the parent maximum', () => {
    const r = row('p1', 'o1', limits(0, 9000, 0, 1024));
    expect(validateProjectAllocations(input([r], [r]))).toEqual([
      { rowId: 'p1', field: 'cpu.maximum', code: 'over_parent_maximum' },
    ]);
  });

  it('rejects guarantees summing above the parent guarantee, counting rows not being edited', () => {
    const untouched = row('p2', 'o1', limits(3000, 8000, 0, 1024));
    const before = row('p1', 'o1', limits(0, 8000, 0, 1024));
    const edited = row('p1', 'o1', limits(2000, 8000, 0, 1024));
    expect(validateProjectAllocations(input([edited], [before, untouched]))).toEqual([
      { rowId: 'p1', field: 'cpu.guaranteed', code: 'over_parent_guarantee' },
    ]);
  });

  it('accepts guarantees that sum exactly to the parent guarantee', () => {
    const untouched = row('p2', 'o1', limits(3000, 8000, 0, 1024));
    const before = row('p1', 'o1', limits(0, 8000, 0, 1024));
    const edited = row('p1', 'o1', limits(1000, 8000, 0, 1024));
    expect(validateProjectAllocations(input([edited], [before, untouched]))).toEqual([]);
  });

  it('accepts lowering a maximum below a runner size already set', () => {
    const before = row('p1', 'o1', limits(0, 8000, 0, 8192));
    const edited = row('p1', 'o1', limits(0, 500, 0, 512));
    expect(validateProjectAllocations(input([edited], [before]))).toEqual([]);
  });

  it('rejects a row whose parent is another org and never counts it', () => {
    const foreign = row('px', 'o2', limits(0, 1000, 0, 1024));
    expect(validateProjectAllocations(input([foreign], []))).toEqual([
      { rowId: 'px', field: 'parentId', code: 'unknown_parent' },
    ]);
  });

  it('rejects a stale version', () => {
    const r = row('p1', 'o1', limits(0, 1000, 0, 1024), { version: 1, currentVersion: 2 });
    expect(validateProjectAllocations(input([r], [r]))).toEqual([
      { rowId: 'p1', field: 'version', code: 'stale_version' },
    ]);
  });

  it('returns every error from a mixed save, so nothing is partial', () => {
    const good = row('p1', 'o1', limits(0, 1000, 0, 1024));
    const bad = row('p2', 'o1', limits(0, 9000, 0, 1024));
    const errors = validateProjectAllocations(input([good, bad], [good, bad]));
    expect(errors).toEqual([{ rowId: 'p2', field: 'cpu.maximum', code: 'over_parent_maximum' }]);
  });
});

describe('validateProjectAllocations: an org total below the project guarantees (BR-25, BR-6)', () => {
  const org = limits(10000, 12000, 8192, 16384);
  const p1 = row('p1', 'o1', limits(8000, 15000, 0, 1024));
  const p2 = row('p2', 'o1', limits(8000, 12000, 0, 1024));
  const input = (rows: AllocationRowInput[]) => ({ orgId: 'o1', org, rows, current: [p1, p2] });

  it('accepts a lowering that leaves the maximum as it was while the sum stays over', () => {
    expect(validateProjectAllocations(input([row('p1', 'o1', limits(7000, 15000, 0, 1024))]))).toEqual([]);
  });

  it('rejects that maximum once the sum fits', () => {
    const a = row('p1', 'o1', limits(5000, 15000, 0, 1024));
    const b = row('p2', 'o1', limits(5000, 12000, 0, 1024));
    expect(validateProjectAllocations(input([a, b]))).toEqual([
      { rowId: 'p1', field: 'cpu.maximum', code: 'over_parent_maximum' },
    ]);
  });
});

describe('validateOrgAllocations (BR-6, BR-7, BR-25, BR-26)', () => {
  const pool = v(16000, 32768);

  it('rejects an org maximum above the platform total', () => {
    const r = row('o1', null, limits(0, 20000, 0, 1024));
    expect(validateOrgAllocations({ rows: [r], current: [r], pool })).toEqual([
      { rowId: 'o1', field: 'cpu.maximum', code: 'over_parent_maximum' },
    ]);
  });

  it('rejects guarantees summing above the pool, counting all orgs and not only edited rows', () => {
    const o2 = row('o2', null, limits(10000, 12000, 0, 1024));
    const o1Before = row('o1', null, limits(0, 12000, 0, 1024));
    const o1 = row('o1', null, limits(8000, 12000, 0, 1024));
    expect(validateOrgAllocations({ rows: [o1], current: [o1Before, o2], pool })).toEqual([
      { rowId: 'o1', field: 'cpu.guaranteed', code: 'over_parent_guarantee' },
    ]);
  });

  it('pool unset rejects a guarantee above 0 but accepts 0 and 0', () => {
    const bad = row('o1', null, limits(1000, 1000, 0, 0));
    expect(validateOrgAllocations({ rows: [bad], current: [bad], pool: null })).toEqual([
      { rowId: 'o1', field: 'cpu.guaranteed', code: 'pool_unset' },
    ]);
    const zero = row('o1', null, limits(0, 0, 0, 0));
    expect(validateOrgAllocations({ rows: [zero], current: [zero], pool: null })).toEqual([]);
  });

  describe('over-allocated pool', () => {
    const o1 = row('o1', null, limits(10000, 12000, 0, 1024));
    const o2 = row('o2', null, limits(10000, 12000, 0, 1024));
    const lowerPool = v(12000, 32768);

    it('accepts a save that raises no guarantee, even when the total stays over', () => {
      const lowered = row('o1', null, limits(9000, 12000, 0, 1024));
      expect(validateOrgAllocations({ rows: [lowered], current: [o1, o2], pool: lowerPool })).toEqual([]);
    });

    it('rejects a save that raises any guarantee while the total stays over', () => {
      const raised = row('o1', null, limits(10500, 12000, 0, 1024));
      expect(validateOrgAllocations({ rows: [raised], current: [o1, o2], pool: lowerPool })).toEqual([
        { rowId: 'o1', field: 'cpu.guaranteed', code: 'not_reducing' },
      ]);
    });

    describe('a maximum that already sits above the lowered total', () => {
      const big1 = row('o1', null, limits(10000, 15000, 0, 1024));

      it('accepts a lowering that leaves that maximum as it was (BR-25, TC-25.3)', () => {
        const lowered = row('o1', null, limits(9000, 15000, 0, 1024));
        expect(validateOrgAllocations({ rows: [lowered], current: [big1, o2], pool: lowerPool })).toEqual([]);
      });

      it('still rejects raising a maximum above the total (BR-6)', () => {
        const raised = row('o1', null, limits(9000, 16000, 0, 1024));
        expect(validateOrgAllocations({ rows: [raised], current: [big1, o2], pool: lowerPool })).toEqual([
          { rowId: 'o1', field: 'cpu.maximum', code: 'over_parent_maximum' },
        ]);
      });

      it('still rejects a raise of the guarantee on that row', () => {
        const raised = row('o1', null, limits(10500, 15000, 0, 1024));
        expect(validateOrgAllocations({ rows: [raised], current: [big1, o2], pool: lowerPool })).toEqual([
          { rowId: 'o1', field: 'cpu.guaranteed', code: 'not_reducing' },
        ]);
      });
    });

    it('rejects a maximum above the total once the save brings the sum within it (BR-6, R1-1)', () => {
      const big1 = row('o1', null, limits(10000, 15000, 0, 1024));
      const a = row('o1', null, limits(6000, 15000, 0, 1024));
      const b = row('o2', null, limits(6000, 12000, 0, 1024));
      expect(validateOrgAllocations({ rows: [a, b], current: [big1, o2], pool: lowerPool })).toEqual([
        { rowId: 'o1', field: 'cpu.maximum', code: 'over_parent_maximum' },
      ]);
    });

    describe('memory dimension', () => {
      const memPool = v(16000, 12000);
      const m1 = row('o1', null, limits(0, 1000, 10000, 15000));
      const m2 = row('o2', null, limits(0, 1000, 10000, 12000));

      it('accepts a lowering that leaves the maximum as it was while the sum stays over', () => {
        const lowered = row('o1', null, limits(0, 1000, 9000, 15000));
        expect(validateOrgAllocations({ rows: [lowered], current: [m1, m2], pool: memPool })).toEqual([]);
      });

      it('rejects that maximum once the sum fits', () => {
        const a = row('o1', null, limits(0, 1000, 6000, 15000));
        const b = row('o2', null, limits(0, 1000, 6000, 12000));
        expect(validateOrgAllocations({ rows: [a, b], current: [m1, m2], pool: memPool })).toEqual([
          { rowId: 'o1', field: 'memory.maximum', code: 'over_parent_maximum' },
        ]);
      });
    });

    it('accepts a save that brings the sum within the total', () => {
      const a = row('o1', null, limits(6000, 12000, 0, 1024));
      const b = row('o2', null, limits(6000, 12000, 0, 1024));
      expect(validateOrgAllocations({ rows: [a, b], current: [o1, o2], pool: lowerPool })).toEqual([]);
    });
  });

  it('rejects a stale version', () => {
    const r = row('o1', null, limits(0, 1000, 0, 1024), { version: 3, currentVersion: 4 });
    expect(validateOrgAllocations({ rows: [r], current: [r], pool })).toEqual([
      { rowId: 'o1', field: 'version', code: 'stale_version' },
    ]);
  });
});
