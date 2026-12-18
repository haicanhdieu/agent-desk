import { SearchAttributeType, defineSearchAttributeKey } from '@temporalio/common';
import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { Activities } from '../activities/types';
import { ACTIVITY_RETRY } from './retry';

const act = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  retry: ACTIVITY_RETRY,
});

/** Temporal stamps this on a workflow a Schedule starts: the tick's nominal time, the same on every retry and replay. */
const scheduledStartTime = defineSearchAttributeKey('TemporalScheduledStartTime', SearchAttributeType.DATETIME);

export interface SpawnerFireInput {
  orgId: string;
  projectId: string;
  spawnerId: string;
}

/**
 * Started by a spawner's Schedule on every tick. It reads the tick's time from the workflow's search attributes (no
 * clock, no IO here) and hands it to `fireSpawner`, which starts the ticketless run once per tick.
 */
export async function SpawnerFireWorkflow(input: SpawnerFireInput): Promise<void> {
  const info = workflowInfo();
  // A workflow started by hand has no tick; its recorded start time is just as deterministic.
  const scheduledFor = info.typedSearchAttributes.get(scheduledStartTime) ?? info.startTime;
  await act.fireSpawner({ ...input, scheduledFor: scheduledFor.toISOString() });
}
