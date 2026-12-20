import { describe, expect, it } from 'vitest';
import { runCapacity } from '../../src/resources/accounting';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const big = v(100000, 100000);

describe('runCapacity', () => {
  it('totals the lowest maximum and sums what the live runs hold', () => {
    const c = runCapacity({
      projectMax: v(6000, 9216),
      orgMax: big,
      poolMax: null,
      live: [v(1000, 2048), v(1000, 2048)],
      spawners: [],
    });
    expect(c.total).toEqual(v(6000, 9216));
    expect(c.used).toEqual(v(2000, 4096));
  });

  it('says how many more runs of each spawner fit, by its own runner size', () => {
    const c = runCapacity({
      projectMax: v(6000, 9216),
      orgMax: big,
      poolMax: null,
      live: [v(2000, 4096)],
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
      poolMax: null,
      live: [v(2000, 2048)],
      spawners: [{ id: 'a', name: 'x', runner: v(500, 512) }],
    });
    expect(c.used).toEqual(v(2000, 2048));
    expect(c.free).toEqual([{ id: 'a', name: 'x', count: 0 }]);
  });
});
