import { patched, proxyActivities } from '@temporalio/workflow';
import type { Activities } from '../activities/types';
import { ACTIVITY_RETRY } from './retry';

const act = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  retry: ACTIVITY_RETRY,
});

/** Scheduled every 30 s: starts workflows for runs stuck `queued` without one. */
export async function OutboxSweepWorkflow(): Promise<number> {
  return act.sweepOutbox();
}

const RECONCILE_RESTARTS_WEBHOOK_CHECKS_PATCH = 'reconcile-restarts-webhook-checks';

/** Scheduled daily: cleans up orphaned cluster objects, then restarts webhook checks that were lost. */
export async function ReconcileWorkflow(): Promise<void> {
  await act.reconcile();
  // A reconcile already running when this shipped replays without the step.
  if (patched(RECONCILE_RESTARTS_WEBHOOK_CHECKS_PATCH)) await act.startLostWebhookChecks();
}
