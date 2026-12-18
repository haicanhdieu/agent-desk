import { Inject, Injectable } from '@nestjs/common';
import {
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  type Client,
  type ScheduleOptions,
} from '@temporalio/client';
import type { SpawnerTriggerType } from '@agentdesk/contracts';
import { TASK_QUEUE, WORKFLOW, spawnScheduleId } from '@agentdesk/core';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

export interface SpawnerScheduleSpec {
  orgId: string;
  projectId: string;
  spawnerId: string;
  cron: string;
  timeZone: string;
}

export interface SpawnerScheduleState {
  orgId: string;
  projectId: string;
  spawnerId: string;
  triggerType: SpawnerTriggerType;
  enabled: boolean;
  cron: string | null;
  timeZone: string | null;
}

/** The Temporal Schedule `spawn-{spawnerId}`: fires SpawnerFireWorkflow on the cron, skipping a tick while one runs. */
export function spawnerScheduleOptions(s: SpawnerScheduleSpec): ScheduleOptions {
  return {
    scheduleId: spawnScheduleId(s.spawnerId),
    spec: { cronExpressions: [s.cron], timezone: s.timeZone },
    // A short catch-up window: after an outage a stale tick is dropped rather than fired late.
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1 minute' },
    action: {
      type: 'startWorkflow',
      workflowType: WORKFLOW.spawnerFire,
      taskQueue: TASK_QUEUE,
      args: [{ orgId: s.orgId, projectId: s.projectId, spawnerId: s.spawnerId }],
    },
  };
}

@Injectable()
export class SpawnerSchedules {
  constructor(@Inject(TEMPORAL_CLIENT) private readonly client: Client) {}

  /**
   * Makes the schedule match the spawner: present for a schedule spawner that is On, absent otherwise. It never pauses
   * or unpauses; Off is a deleted schedule.
   */
  async sync(s: SpawnerScheduleState): Promise<void> {
    if (s.triggerType !== 'schedule' || !s.enabled || s.cron === null || s.timeZone === null) {
      await this.remove(s.spawnerId);
      return;
    }
    const options = spawnerScheduleOptions({ ...s, cron: s.cron, timeZone: s.timeZone });
    const scheduleId = spawnScheduleId(s.spawnerId);
    const cron = s.cron;
    const timezone = s.timeZone;
    try {
      await this.client.schedule.create(options);
    } catch (err) {
      if (!(err instanceof ScheduleAlreadyRunning)) throw err;
      try {
        await this.client.schedule
          .getHandle(scheduleId)
          .update((prev) => ({ ...prev, spec: { ...prev.spec, cronExpressions: [cron], timezone } }));
      } catch (updateErr) {
        if (!(updateErr instanceof ScheduleNotFoundError)) throw updateErr;
        await this.client.schedule.create(options);
      }
    }
  }

  /** Deletes the spawner's schedule; a missing schedule is fine. */
  async remove(spawnerId: string): Promise<void> {
    try {
      await this.client.schedule.getHandle(spawnScheduleId(spawnerId)).delete();
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
    }
  }
}
