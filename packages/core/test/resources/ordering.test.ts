import { describe, expect, it } from 'vitest';
import { orderQueue } from '../../src/resources/admission';
import type { QueueEntry } from '../../src/resources/types';

const entry = (runId: string, seq: number, withinGuarantee: boolean, orgId = 'o1'): QueueEntry => ({
  runId,
  orgId,
  projectId: `${orgId}-p`,
  vector: { cpuMillicores: 500, memoryMiB: 1024 },
  seq,
  withinGuarantee,
});

describe('orderQueue', () => {
  it('a run inside its guarantee beats an older borrowed run', () => {
    const out = orderQueue([entry('old-borrowed', 1, false), entry('new-inside', 9, true)]);
    expect(out.map((e) => e.runId)).toEqual(['new-inside', 'old-borrowed']);
  });

  it('ties go oldest by seq', () => {
    const out = orderQueue([entry('c', 3, true), entry('a', 1, true), entry('b', 2, true)]);
    expect(out.map((e) => e.runId)).toEqual(['a', 'b', 'c']);
  });

  it('does not mutate its input', () => {
    const input = [entry('b', 2, true), entry('a', 1, true)];
    orderQueue(input);
    expect(input.map((e) => e.runId)).toEqual(['b', 'a']);
  });

  it('gives a stable order for every permutation across many tenants', () => {
    const entries = [
      entry('a', 1, false, 'o1'),
      entry('b', 2, true, 'o2'),
      entry('c', 3, false, 'o3'),
      entry('d', 4, true, 'o1'),
      entry('e', 5, true, 'o3'),
    ];
    const expected = ['b', 'd', 'e', 'a', 'c'];
    const permute = (xs: QueueEntry[]): QueueEntry[][] =>
      xs.length <= 1
        ? [xs]
        : xs.flatMap((x, i) => permute([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
    for (const p of permute(entries)) {
      expect(orderQueue(p).map((e) => e.runId)).toEqual(expected);
    }
  });
});
