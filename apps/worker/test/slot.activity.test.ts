import { describe, expect, it } from 'vitest';
import { QUERY, SIGNAL, TASK_QUEUE, WORKFLOW, resourceGateWorkflowId } from '@agentdesk/core';
import type { ResourceGateState } from '../src/workflows/signals';
import { requestProjectSlot, requestSlot, type GateSignaller, type SlotRequest } from '../src/activities/slot.activity';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const input: SlotRequest = {
  runId: 'r1',
  orgId: 'org-a',
  projectId: 'p1',
  vector: v(1000, 1024),
  kind: 'new',
  seed: { pool: v(4000, 4096), org: null, project: null },
};

const unsettled = (): ResourceGateState => ({ queue: [], leases: [], failed: {}, settled: false });
const settled = (state: Partial<ResourceGateState>): ResourceGateState => ({
  queue: [],
  leases: [],
  failed: {},
  ...state,
  settled: true,
});

interface Recorded {
  signalWithStart: unknown[];
  queries: string[];
}

/** A gate client whose `gateState` query answers with `states` in order (the last one repeats). */
function fakeGate(states: (ResourceGateState | Error)[]) {
  const rec: Recorded = { signalWithStart: [], queries: [] };
  let i = 0;
  const client: GateSignaller = {
    signalWithStart: async (...args: unknown[]) => {
      rec.signalWithStart.push(args);
      return undefined as never;
    },
    getHandle: (id: string) =>
      ({
        query: async (name: string) => {
          rec.queries.push(`${id}:${name}`);
          const next = states[Math.min(i, states.length - 1)];
          i += 1;
          if (next instanceof Error) throw next;
          return next;
        },
      }) as never,
  };
  return { client, rec };
}

describe('requestSlot', () => {
  it('signals the platform resource gate with the run, its size and the seed', async () => {
    const { client, rec } = fakeGate([settled({ leases: ['r1'] })]);
    await requestSlot(client, input);
    expect(rec.signalWithStart).toEqual([
      [
        WORKFLOW.resourceGate,
        {
          workflowId: resourceGateWorkflowId,
          taskQueue: TASK_QUEUE,
          args: [{ pool: input.seed?.pool }],
          signal: SIGNAL.requestSlot,
          signalArgs: [
            { runId: 'r1', orgId: 'org-a', projectId: 'p1', vector: v(1000, 1024), kind: 'new' },
            input.seed,
          ],
        },
      ],
    ]);
    expect(rec.queries).toEqual([`${resourceGateWorkflowId}:${QUERY.gateState}`]);
  });

  it('reports queued with the reason when the gate settled with the run still waiting', async () => {
    const { client } = fakeGate([settled({ leases: ['other'], queue: [{ runId: 'r1', reason: 'org_full' }] })]);
    await expect(requestSlot(client, input)).resolves.toEqual({ queued: true, reason: 'org_full', failCode: null });
  });

  it('reports not queued when the gate granted the run', async () => {
    const { client } = fakeGate([settled({ leases: ['r1'] })]);
    await expect(requestSlot(client, input)).resolves.toEqual({ queued: false, reason: null, failCode: null });
  });

  it('returns the failure code for a run bigger than a maximum', async () => {
    const { client } = fakeGate([settled({ failed: { r1: 'run_exceeds_allocation' } })]);
    await expect(requestSlot(client, input)).resolves.toEqual({
      queued: false,
      reason: null,
      failCode: 'run_exceeds_allocation',
    });
  });

  it('waits for the gate to process the signal before reading the queue', async () => {
    const { client, rec } = fakeGate([unsettled(), unsettled(), settled({ leases: ['r1'] })]);
    await expect(requestSlot(client, input)).resolves.toEqual({ queued: false, reason: null, failCode: null });
    expect(rec.queries).toHaveLength(3);
  });

  it('fails, so the activity retries, when the gate cannot be queried', async () => {
    const { client } = fakeGate([new Error('query failed')]);
    await expect(requestSlot(client, input)).rejects.toThrow('query failed');
  });

  it('logs a warning with the run and the error kind, never the error text, when the gate cannot be queried', async () => {
    const { client } = fakeGate([new TypeError('secret-looking detail')]);
    const warnings: { msg: string; meta?: Record<string, unknown> }[] = [];
    const log = { warn: (msg: string, meta?: Record<string, unknown>) => void warnings.push({ msg, meta }) };
    await expect(requestSlot(client, input, log)).rejects.toThrow(TypeError);
    expect(warnings).toEqual([
      { msg: 'requestSlot could not read the resource gate', meta: { runId: 'r1', err: 'TypeError' } },
    ]);
  });

  it('fails, so the activity retries, when the gate never settles', async () => {
    const { client } = fakeGate([unsettled()]);
    await expect(requestSlot(client, input)).rejects.toThrow('resource gate did not settle');
  });

  it('logs nothing when the gate answers', async () => {
    const { client } = fakeGate([settled({ leases: ['r1'] })]);
    const warnings: string[] = [];
    await requestSlot(client, input, { warn: (msg) => void warnings.push(msg) });
    expect(warnings).toEqual([]);
  });
});

describe('requestProjectSlot', () => {
  const legacy = { projectId: 'p1', runId: 'r1', limit: 2 };
  const projectState = (over: { queue?: string[]; settled?: boolean }) => ({
    limit: 2,
    queue: [],
    active: [],
    settled: true,
    ...over,
  });

  it('signals the run own project gate, not the platform gate (R1-3)', async () => {
    const { client, rec } = fakeGate([projectState({}) as never]);
    await requestProjectSlot(client, legacy);
    expect(rec.signalWithStart).toEqual([
      [
        WORKFLOW.projectGate,
        {
          workflowId: 'gate-p1',
          taskQueue: TASK_QUEUE,
          args: [{ projectId: 'p1', limit: 2 }],
          signal: SIGNAL.requestSlot,
          signalArgs: ['r1'],
        },
      ],
    ]);
  });

  it('reports a run in the project gate queue as queued, with no reason', async () => {
    const { client } = fakeGate([projectState({ queue: ['r1'] }) as never]);
    expect(await requestProjectSlot(client, legacy)).toEqual({ queued: true, reason: null, failCode: null });
  });

  it('errs towards not queued when the gate cannot be read', async () => {
    const { client } = fakeGate([new Error('boom')]);
    expect(await requestProjectSlot(client, legacy)).toEqual({ queued: false, reason: null, failCode: null });
  });
});
