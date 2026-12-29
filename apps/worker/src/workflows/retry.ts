import type { RetryPolicy } from '@temporalio/workflow';

/** Global activity retry policy (plan Global Constraints): initial 1 s, max interval 1 min, 5 attempts. */
export const ACTIVITY_RETRY: RetryPolicy = { initialInterval: '1s', maximumInterval: '1m', maximumAttempts: 5 };

/** Cluster calls (follower, Job delete, session end): no attempt cap, so an API outage parks the run instead of failing it. */
export const CLUSTER_RETRY: RetryPolicy = { initialInterval: '1s', maximumInterval: '1m', maximumAttempts: 0 };

/**
 * Asking the capacity gate for a slot, for a run and for a setup test's first request: retried for up to 15 minutes
 * (waits of 1, 2, 4, 8, 16, 32 s, then 60 s), so a gate that is slow to replay does not fail the run or the test. Safe
 * to repeat: the gate keeps one queue entry or lease per run. Cancelling stops the retries.
 */
export const SLOT_REQUEST_OPTIONS = {
  startToCloseTimeout: '2 minutes',
  scheduleToCloseTimeout: '15 minutes',
  retry: { initialInterval: '1s', maximumInterval: '1m', maximumAttempts: 0 },
} as const;
