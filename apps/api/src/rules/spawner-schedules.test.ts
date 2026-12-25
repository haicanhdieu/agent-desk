import { beforeEach, describe, expect, it } from 'vitest';
import { ScheduleAlreadyRunning, ScheduleNotFoundError, ScheduleOverlapPolicy } from '@temporalio/client';
import { TASK_QUEUE, WORKFLOW } from '@agentdesk/core';
import { FakeTemporalClient } from '../../test/helpers/fake-temporal';
import { SpawnerSchedules, spawnerScheduleOptions } from './spawner-schedules';

const base = { orgId: 'org-1', projectId: 'proj-1', spawnerId: 'sp-1' };
const scheduleOn = {
  ...base,
  triggerType: 'schedule' as const,
  enabled: true,
  cron: '0 9 * * 1',
  timeZone: 'Europe/Berlin',
};

describe('spawner schedules (BR-25)', () => {
  let fake: FakeTemporalClient;
  let schedules: SpawnerSchedules;

  beforeEach(() => {
    fake = new FakeTemporalClient();
    schedules = new SpawnerSchedules(fake.client);
  });

  it('options builder sets id, cron, zone, overlap SKIP and the fire action', () => {
    const options = spawnerScheduleOptions({ ...base, cron: '0 9 * * 1', timeZone: 'Europe/Berlin' });
    expect(options.scheduleId).toBe('spawn-sp-1');
    expect(options.spec).toEqual({ cronExpressions: ['0 9 * * 1'], timezone: 'Europe/Berlin' });
    expect(options.policies).toEqual({ overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1 minute' });
    expect(options.action).toEqual({
      type: 'startWorkflow',
      workflowType: WORKFLOW.spawnerFire,
      taskQueue: TASK_QUEUE,
      args: [{ orgId: 'org-1', projectId: 'proj-1', spawnerId: 'sp-1' }],
    });
  });

  it('sync of an On schedule spawner creates the schedule', async () => {
    await schedules.sync(scheduleOn);
    expect(fake.callsOfKind('scheduleCreate').map((c) => c.scheduleId)).toEqual(['spawn-sp-1']);
    expect(fake.callsOfKind('scheduleDelete')).toHaveLength(0);
  });

  it('sync falls back to update when create meets an existing schedule', async () => {
    fake.scheduleCreateError = new ScheduleAlreadyRunning('exists', 'spawn-sp-1');
    await schedules.sync(scheduleOn);
    expect(fake.callsOfKind('scheduleUpdate').map((c) => c.scheduleId)).toEqual(['spawn-sp-1']);
  });

  it('sync of an edited cron replaces the whole spec, dropping what describe compiled from the old cron', async () => {
    fake.scheduleCreateError = new ScheduleAlreadyRunning('exists', 'spawn-sp-1');
    await schedules.sync(scheduleOn);
    const update = fake.callsOfKind('scheduleUpdate')[0]?.args[0] as (prev: object) => { spec: unknown };
    // Temporal's describe() returns a cron as `calendars`, never as `cronExpressions`.
    const described = { calendars: [{ hour: [{ start: 5 }] }], intervals: [], skip: [], timezone: 'UTC' };
    const next = update({ spec: described, state: { paused: false } });
    expect(next.spec).toEqual({ cronExpressions: ['0 9 * * 1'], timezone: 'Europe/Berlin' });
    expect(next).toMatchObject({ state: { paused: false } });
  });

  it('sync recreates the schedule when update meets not-found', async () => {
    fake.scheduleCreateError = new ScheduleAlreadyRunning('exists', 'spawn-sp-1');
    fake.scheduleUpdateError = new ScheduleNotFoundError('gone', 'spawn-sp-1');
    await schedules.sync(scheduleOn);
    expect(fake.callsOfKind('scheduleUpdate')).toHaveLength(0);
    expect(fake.callsOfKind('scheduleCreate').map((c) => c.scheduleId)).toEqual(['spawn-sp-1']);
  });

  it('sync of an Off schedule spawner deletes the schedule', async () => {
    await schedules.sync({ ...scheduleOn, enabled: false });
    expect(fake.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual(['spawn-sp-1']);
    expect(fake.callsOfKind('scheduleCreate')).toHaveLength(0);
  });

  it('sync of a command spawner deletes the schedule', async () => {
    await schedules.sync({ ...scheduleOn, triggerType: 'command', cron: null, timeZone: null });
    expect(fake.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual(['spawn-sp-1']);
  });

  it('delete meeting not-found resolves', async () => {
    fake.scheduleDeleteError = new ScheduleNotFoundError('gone', 'spawn-sp-1');
    await expect(schedules.sync({ ...scheduleOn, enabled: false })).resolves.toBeUndefined();
    await expect(schedules.remove('sp-1')).resolves.toBeUndefined();
  });

  it('delete meeting another error rejects', async () => {
    fake.scheduleDeleteError = new Error('boom');
    await expect(schedules.remove('sp-1')).rejects.toThrow('boom');
  });

  it('never pauses or unpauses', async () => {
    await schedules.sync(scheduleOn);
    fake.scheduleCreateError = new ScheduleAlreadyRunning('exists', 'spawn-sp-1');
    await schedules.sync(scheduleOn);
    await schedules.sync({ ...scheduleOn, enabled: false });
    expect(fake.callsOfKind('schedulePause')).toHaveLength(0);
    expect(fake.callsOfKind('scheduleUnpause')).toHaveLength(0);
  });
});
