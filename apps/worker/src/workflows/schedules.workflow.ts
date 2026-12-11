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

// Same value as `WEBHOOK_CHECK_STOP_PATCH` in core (a workflow bundle cannot import core); a test keeps them equal.
const WEBHOOK_CHECK_STOP_PATCH = 'webhook-check-stop';

/** Scheduled daily: cleans up orphaned cluster objects. It no longer restarts webhook checks. */
export async function ReconcileWorkflow(): Promise<void> {
  await act.reconcile();
  // A reconcile already running before the stop replays its recorded history, which has the step.
  if (!patched(WEBHOOK_CHECK_STOP_PATCH) && patched(RECONCILE_RESTARTS_WEBHOOK_CHECKS_PATCH)) {
    await act.startLostWebhookChecks();
  }
}
