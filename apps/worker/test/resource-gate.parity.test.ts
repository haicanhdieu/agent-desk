import { describe, expect, it } from 'vitest';
import {
  admit as coreAdmit,
  orderQueue as coreOrderQueue,
  effectiveProjectNode as coreEffective,
} from '@agentdesk/core';
import type {
  AdmitInput,
  QueueEntry as CoreQueueEntry,
  RequestSlotPayload,
  SetAllocationPayload,
} from '@agentdesk/core';
import {
  admit,
  effectiveProjectNode,
  orderQueue,
  type RequestSlotPayload as AlgoRequestSlotPayload,
  type SetAllocationPayload as AlgoSetAllocationPayload,
} from '../src/workflows/resource-gate-algo';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const node = (guaranteed: [number, number], maximum: [number, number], reserved: [number, number]) => ({
  guaranteed: v(...guaranteed),
  maximum: v(...maximum),
  reserved: v(...reserved),
});

const table: { name: string; input: AdmitInput }[] = [];
const base = {
  vector: v(500, 512),
  kind: 'new' as const,
  project: node([0, 0], [2000, 2048], [0, 0]),
  org: node([0, 0], [4000, 4096], [0, 0]),
  pool: node([0, 0], [8000, 8192], [0, 0]),
  lenderWaiting: false,
};
table.push({ name: 'fits everywhere', input: base });
table.push({ name: 'pool unset', input: { ...base, pool: null } });
table.push({ name: 'org has no allocation', input: { ...base, org: node([0, 0], [0, 0], [0, 0]) } });
table.push({ name: 'project has no allocation', input: { ...base, project: node([0, 0], [0, 0], [0, 0]) } });
table.push({ name: 'run larger than the project maximum', input: { ...base, vector: v(3000, 512) } });
table.push({ name: 'run larger than the pool maximum', input: { ...base, vector: v(500, 9000) } });
table.push({ name: 'project full', input: { ...base, project: node([0, 0], [2000, 2048], [1800, 0]) } });
table.push({ name: 'org full', input: { ...base, org: node([0, 0], [4000, 4096], [3800, 0]) } });
table.push({ name: 'platform full', input: { ...base, pool: node([0, 0], [8000, 8192], [7800, 0]) } });
table.push({
  name: 'project and org full',
  input: { ...base, project: node([0, 0], [2000, 2048], [1800, 0]), org: node([0, 0], [4000, 4096], [3800, 0]) },
});
table.push({
  name: 'org and platform full',
  input: { ...base, org: node([0, 0], [4000, 4096], [3800, 0]), pool: node([0, 0], [8000, 8192], [7800, 0]) },
});
table.push({
  name: 'every level full',
  input: {
    ...base,
    project: node([0, 0], [2000, 2048], [1800, 0]),
    org: node([0, 0], [4000, 4096], [3800, 0]),
    pool: node([0, 0], [8000, 8192], [7800, 0]),
  },
});
table.push({ name: 'memory is the full dimension', input: { ...base, pool: node([0, 0], [8000, 8192], [0, 8000]) } });
table.push({
  name: 'borrowing held back while a lender waits',
  input: { ...base, project: node([500, 512], [2000, 2048], [500, 512]), lenderWaiting: true },
});
table.push({
  name: 'within guarantee ignores a waiting lender',
  input: {
    ...base,
    project: node([1000, 1024], [2000, 2048], [0, 0]),
    org: node([1000, 1024], [4000, 4096], [0, 0]),
    lenderWaiting: true,
  },
});
table.push({
  name: 'org borrows while a lender waits',
  input: {
    ...base,
    org: node([500, 512], [4000, 4096], [500, 512]),
    project: node([1000, 1024], [2000, 2048], [0, 0]),
    lenderWaiting: true,
  },
});
for (const kind of ['restart', 'reopen'] as const) {
  table.push({
    name: `${kind} is exempt when full`,
    input: { ...base, kind, project: node([0, 0], [2000, 2048], [2000, 2048]) },
  });
  table.push({ name: `${kind} is exempt when the pool is unset`, input: { ...base, kind, pool: null } });
}
table.push({
  name: 'resume waits when full',
  input: { ...base, kind: 'resume', org: node([0, 0], [4000, 4096], [4000, 4096]) },
});

describe('resource gate algorithm parity with core', () => {
  it.each(table)('the algorithm file gives the same verdict as core admit: $name', ({ input }) => {
    expect(admit(input)).toEqual(coreAdmit(input));
  });

  it('keeps the old smallest-level-first reason for a gate recorded before the order changed', () => {
    const both = {
      ...base,
      project: node([0, 0], [2000, 2048], [1800, 0]),
      org: node([0, 0], [4000, 4096], [3800, 0]),
    };
    expect(admit({ ...both, legacyReasonOrder: true })).toEqual({ kind: 'wait', reason: 'project_full' });
    expect(admit(both)).toEqual({ kind: 'wait', reason: 'org_full' });
  });

  it('orders the queue the same way as core orderQueue', () => {
    const entries: CoreQueueEntry[] = [
      { runId: 'c', orgId: 'o', projectId: 'p', vector: v(1, 1), seq: 3, withinGuarantee: false },
      { runId: 'b', orgId: 'o', projectId: 'p', vector: v(1, 1), seq: 2, withinGuarantee: true },
      { runId: 'a', orgId: 'o', projectId: 'p', vector: v(1, 1), seq: 2, withinGuarantee: true },
      { runId: 'd', orgId: 'o', projectId: 'p', vector: v(1, 1), seq: 1, withinGuarantee: false },
    ];
    expect(orderQueue(entries)).toEqual(coreOrderQueue(entries));
    expect(orderQueue(entries).map((e) => e.runId)).toEqual(['a', 'b', 'd', 'c']);
  });

  it('builds the same effective project node as core', () => {
    const org = { cpu: { guaranteed: 1000, maximum: 4000 }, memory: { guaranteed: 1024, maximum: 4096 } };
    const project = { cpu: { guaranteed: 500, maximum: 2000 }, memory: { guaranteed: 512, maximum: 2048 } };
    for (const p of [project, null]) {
      expect(effectiveProjectNode(p, org, v(100, 100))).toEqual(
        coreEffective({ project: p, org, reserved: v(100, 100) }),
      );
    }
  });

  it('keeps the signal payload types equal to core', () => {
    const request: RequestSlotPayload = { runId: 'r', orgId: 'o', projectId: 'p', vector: v(1, 1), kind: 'new' };
    const asAlgo: AlgoRequestSlotPayload = request;
    const back: RequestSlotPayload = asAlgo;
    const alloc: SetAllocationPayload = {
      orgId: 'o',
      projectId: null,
      limits: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } },
    };
    const allocAlgo: AlgoSetAllocationPayload = alloc;
    expect(back).toEqual(request);
    expect(allocAlgo).toEqual(alloc);
  });
});
