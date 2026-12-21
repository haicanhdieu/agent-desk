import { describe, expect, it, vi } from 'vitest';
import { sweepOutbox } from '@agentdesk/core';
import type { RunContext } from '../src/activities/run.activities';
import { build, newRecorded, type Recorded } from './helpers/activity-deps';

vi.mock('@agentdesk/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentdesk/core')>()),
  sweepOutbox: vi.fn(async () => 0),
}));

describe('createActivities', () => {
  it('registers every activity the workflows call', () => {
    const acts = build();
    for (const name of [
      'setRunStatus',
      'requestSlot',
      'requestSetupTestSlot',
      'pollOnce',
      'pausePollSchedule',
      'resumePollSchedule',
      'sweepOutbox',
      'reconcile',
      'syncModelPrices',
      'fireSpawner',
      'loadRun',
      'followPodLogs',
      'parkRun',
      'endKeptSession',
      'restoreParked',
      'deleteRunVolume',
    ] as const) {
      expect(acts[name], name).toBeTypeOf('function');
    }
  });

  it('sweepOutbox is built with the plugin host, the pod config and the bot login', async () => {
    await expect(build().sweepOutbox()).resolves.toBe(0);
    expect(sweepOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        host: expect.objectContaining({ registry: expect.anything() }),
        pod: expect.objectContaining({ cpuRequest: expect.anything() }),
        botLogin: 'agentdesk[bot]',
      }),
    );
  });

  it('requestSlot signals the platform resource gate with the run vector and kind', async () => {
    const rec: Recorded = newRecorded();
    const vector = { cpuMillicores: 500, memoryMiB: 512 };
    await build(undefined, rec).requestSlot({ orgId: 'o1', projectId: 'p1', runId: 'r1', vector, kind: 'new' });
    expect(rec.gate).toEqual([
      [
        expect.any(String),
        expect.objectContaining({
          workflowId: 'resource-gate',
          signalArgs: [{ runId: 'r1', orgId: 'o1', projectId: 'p1', vector, kind: 'new' }],
        }),
      ],
    ]);
  });

  it('pausePollSchedule pauses the schedule and, for a rate limit, starts the resume timer', async () => {
    const rec: Recorded = newRecorded();
    const acts = build(undefined, rec);
    await acts.pausePollSchedule({ orgId: 'o1', projectId: 'p1', note: 'manual' });
    await acts.pausePollSchedule({
      orgId: 'o1',
      projectId: 'p1',
      note: 'rate limited',
      resumeAt: '2026-01-01T01:00:00Z',
    });
    expect(rec.schedules).toEqual(['pause:p1:manual', 'pause:p1:rate limited', 'resume:p1:2026-01-01T01:00:00Z']);
  });

  it('reconcile runs against the bound kube and temporal dependencies', async () => {
    await expect(build().reconcile()).resolves.toBeUndefined();
    await expect(build([]).reconcile()).resolves.toBeUndefined();
  });

  it('deleteRunVolume reports a plain, retryable failure when the cluster refuses', async () => {
    // The shared kube stub's deleteVolumeClaim throws `unused`.
    const ctx: RunContext = {
      orgId: 'o1',
      runId: '11111111-1111-4111-8111-111111111111',
      projectId: 'p1',
      agentId: null,
      status: 'running',
      timeoutSeconds: 600,
      maxConcurrentRuns: 1,
      allocation: {
        project: null,
        org: null,
        pool: null,
        runner: { cpuMillicores: 500, memoryMiB: 512 },
      },
    };
    await expect(build().deleteRunVolume(ctx)).rejects.toMatchObject({
      message: 'delete run volume: unused',
      nonRetryable: false,
    });
  });
});
