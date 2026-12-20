import { describe, expect, it } from 'vitest';
import { runCapacity } from '../../src/resources/accounting';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const big = v(100000, 100000);
const none = v(0, 0);

describe('runCapacity', () => {
  it('totals the lower of the project and org maximums and reports what the project holds', () => {
    const c = runCapacity({
      projectMax: v(6000, 9216),
      orgMax: big,
      poolMax: big,
      used: v(2000, 4096),
      orgUsed: v(2000, 4096),
      poolUsed: null,
      spawners: [],
    });
    expect(c.total).toEqual(v(6000, 9216));
    expect(c.used).toEqual(v(2000, 4096));
  });

  it('says how many more runs of each spawner fit, by its own runner size', () => {
    const c = runCapacity({
      projectMax: v(6000, 9216),
      orgMax: big,
      poolMax: big,
      used: v(2000, 4096),
      orgUsed: v(2000, 4096),
      poolUsed: null,
      spawners: [
        { id: 'a', name: 'dev-build', runner: v(2000, 2048) },
        { id: 'b', name: 'dev-review', runner: v(1000, 1024) },
      ],
    });
    expect(c.free).toEqual([
      { id: 'a', name: 'dev-build', count: 2 },
      { id: 'b', name: 'dev-review', count: 4 },
    ]);
  });

  it('never goes below zero when the live runs hold more than the maximum', () => {
    const c = runCapacity({
      projectMax: v(1000, 1024),
      orgMax: big,
      poolMax: big,
      used: v(2000, 2048),
      orgUsed: v(2000, 2048),
      poolUsed: null,
      spawners: [{ id: 'a', name: 'x', runner: v(500, 512) }],
    });
    expect(c.used).toEqual(v(2000, 2048));
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 0 }]);
  });

  it('is bounded by the org when other projects hold its room', () => {
    const c = runCapacity({
      projectMax: v(6000, 6000),
      orgMax: v(4000, 4000),
      poolMax: big,
      used: v(1000, 1000),
      orgUsed: v(3000, 3000),
      poolUsed: null,
      spawners: [{ id: 'a', name: 'x', runner: v(1000, 1000) }],
    });
    expect(c.total).toEqual(v(4000, 4000));
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 1 }]);
  });

  it('is bounded by the pool, using the pool figure when known', () => {
    const c = runCapacity({
      projectMax: v(6000, 6000),
      orgMax: big,
      poolMax: v(5000, 5000),
      used: v(1000, 1000),
      orgUsed: v(1000, 1000),
      poolUsed: v(4000, 4000),
      spawners: [{ id: 'a', name: 'x', runner: v(1000, 1000) }],
    });
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 1 }]);
  });

  it('keeps the pool maximum out of the total while the pool still bounds the free counts', () => {
    const c = runCapacity({
      projectMax: v(6000, 6000),
      orgMax: v(8000, 8000),
      poolMax: v(3000, 3000),
      used: none,
      orgUsed: none,
      poolUsed: v(1000, 1000),
      spawners: [{ id: 'a', name: 'x', runner: v(1000, 1000) }],
    });
    expect(c.total).toEqual(v(6000, 6000));
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 2 }]);
  });

  it('has no room when the pool is unset, as the gate waits with pool_unset', () => {
    const c = runCapacity({
      projectMax: v(6000, 6000),
      orgMax: big,
      poolMax: null,
      used: none,
      orgUsed: none,
      poolUsed: null,
      spawners: [{ id: 'a', name: 'x', runner: v(1000, 1000) }],
    });
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 0 }]);
  });

  it('counts a runner by the dimension it uses, and none for a runner of size zero', () => {
    const c = runCapacity({
      projectMax: v(4000, 4000),
      orgMax: big,
      poolMax: big,
      used: none,
      orgUsed: none,
      poolUsed: null,
      spawners: [
        { id: 'cpu', name: 'cpu-only', runner: v(1000, 0) },
        { id: 'mem', name: 'mem-only', runner: v(0, 2000) },
        { id: 'zero', name: 'zero', runner: none },
      ],
    });
    expect(c.free.map((f) => f.count)).toEqual([4, 2, 0]);
  });
});
