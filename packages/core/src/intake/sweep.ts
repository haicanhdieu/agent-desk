import { queuedRunsWithoutWorkflow, type Db } from '@agentdesk/db';
import type { PluginHost } from '../providers/host';
import { systemClock, type Clock } from '../clock';
import type { RunPodConfig } from '../kube/job-spec';
import { settleWaitingPendingTriggers } from './pending-trigger';
import { startRunWorkflow, type IntakeLogger, type WorkflowStarter } from './start-run';

export const SWEEP_MIN_AGE_SECONDS = 30;

/**
 * Outbox sweep: starts `RunWorkflow` for runs left `queued` without a workflow (api crash or Temporal outage between
 * the insert and the start), then settles the waiting pending triggers (a bot command whose wait is over is refused;
 * one with a claim starts). The age cut-off is evaluated by the database clock; returns how many runs were started.
 */
export async function sweepOutbox(
  deps: {
    db: Db;
    starter: WorkflowStarter;
    host: PluginHost;
    pod: RunPodConfig;
    botLogin: string;
    clock?: Clock;
    log?: IntakeLogger;
  },
  olderThanSeconds: number = SWEEP_MIN_AGE_SECONDS,
): Promise<number> {
  const pending = await queuedRunsWithoutWorkflow(deps.db, olderThanSeconds);
  let started = 0;
  for (const { orgId, runId } of pending) {
    if (await startRunWorkflow(deps.starter, deps.db, orgId, runId, deps.log)) started += 1;
  }
  started += await settleWaitingPendingTriggers({
    db: deps.db,
    host: deps.host,
    pod: deps.pod,
    botLogin: deps.botLogin,
    clock: deps.clock ?? systemClock,
    startRun: async (orgId, runId) => {
      await startRunWorkflow(deps.starter, deps.db, orgId, runId, deps.log);
    },
    ...(deps.log ? { log: deps.log } : {}),
  });
  return started;
}
