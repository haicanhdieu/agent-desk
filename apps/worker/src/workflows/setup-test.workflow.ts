import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  getExternalWorkflowHandle,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import type { BrokerHealthActivities } from '../activities/broker-health.activity';
import type {
  SetupTestActivities,
  SetupTestRef,
  SetupTestResult,
  SetupTestSlotActivities,
} from '../activities/setup-test.activities';
import { ACTIVITY_RETRY as RETRY, SLOT_REQUEST_OPTIONS } from './retry';
import { endSetupTest, granted, releaseSlot } from './signals';

export type SetupTestWorkflowInput = SetupTestRef;

export interface SetupTestOutcome {
  status: 'passed' | 'failed' | 'ended';
}

/** The pod is given up to this long to reach a setup result (pod Pending limit plus the longest setup timeout). */
const FOLLOW_TIMEOUT = '1 hour';
/** `followSetupTestLogs` heartbeats every 10 s. */
const FOLLOW_HEARTBEAT_TIMEOUT = '1 minute';

/**
 * Executions started before the result stopped being kept for a TTL recorded a timer after the follow step. They
 * replay on that path (create's `{ ttlSeconds }` result, then the wait); new ones finalize at once.
 */
const NO_TTL_PATCH = 'setup-test-no-ttl';

/**
 * Gates the capacity gate (ADR 0109): a test waits for a slot before it creates its pod and gives the slot back at
 * finalize. An execution started before it replays without either step.
 */
const GATES_CAPACITY_PATCH = 'setup-test-gates-capacity';
/**
 * Gates the wait for the credential broker (ADR 0107): a test whose broker is unhealthy waits, before it asks for a slot.
 * An execution started before it asks the gate at once.
 */
const BROKER_HEALTH_WAIT_PATCH = 'broker-health-wait';
/** A test waiting for the broker looks again this often. */
const BROKER_RECHECK_MS = 30_000;
/** The platform resource gate's workflow id (workflow code cannot import core). */
const RESOURCE_GATE_ID = 'resource-gate';
/** Set on a failure of the slot request: the test is larger than any allocation allows. */
const EXCEEDS_ALLOCATION = 'RunExceedsAllocation';
/** The failure type of the slot request when the setup test row is gone (`SETUP_TEST_NOT_FOUND` in the activity). */
const SETUP_TEST_NOT_FOUND = 'SetupTestNotFound';

/**
 * A setup test still waiting for its slot asks the gate again this often, so a gate that was reset (and lost its queue)
 * does not strand it. The gate treats a repeated ask for the same setup test as a no-op or a fresh queue entry.
 */
const SLOT_REASK_INTERVAL = '5 minutes';

/** A failed re-ask ends the wait only when retrying cannot help: the test is too large or its row is gone. */
function endsTheWait(err: unknown): boolean {
  if (isCancellation(err)) return true;
  if (!(err instanceof ActivityFailure) || !(err.cause instanceof ApplicationFailure)) return false;
  return err.cause.type === EXCEEDS_ALLOCATION || err.cause.type === SETUP_TEST_NOT_FOUND;
}

/**
 * Create must settle before `finalize` runs: a Job created after finalize's deletes would be orphaned with a live
 * token. On cancel the workflow waits for the in-flight attempt (cancelling still stops retries).
 */
const settled = proxyActivities<{
  /** The activity now returns nothing; an execution started before `NO_TTL_PATCH` recorded `{ ttlSeconds }`. */
  createSetupTestJob(ref: SetupTestRef): Promise<{ ttlSeconds?: number } | undefined>;
}>({
  startToCloseTimeout: '2 minutes',
  retry: RETRY,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
const slotAct = proxyActivities<SetupTestSlotActivities>({
  startToCloseTimeout: '2 minutes',
  retry: RETRY,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
/** The first request only: a re-ask gives up sooner, so the wait goes back to watching for the grant. */
const firstSlotAct = proxyActivities<SetupTestSlotActivities>({
  ...SLOT_REQUEST_OPTIONS,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
/** One look at the broker: a single attempt, because the wait loop is the retry. */
const brokerAct = proxyActivities<BrokerHealthActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
});
const follow = proxyActivities<Pick<SetupTestActivities, 'followSetupTestLogs'>>({
  startToCloseTimeout: FOLLOW_TIMEOUT,
  heartbeatTimeout: FOLLOW_HEARTBEAT_TIMEOUT,
  retry: RETRY,
});
const fin = proxyActivities<Pick<SetupTestActivities, 'finalizeSetupTest'>>({
  startToCloseTimeout: '2 minutes',
  retry: RETRY,
});

/** Whether the broker answers. A check that fails counts as unhealthy (fail closed); a cancel ends the wait. */
async function brokerHealthy(): Promise<boolean> {
  try {
    return (await brokerAct.checkBrokerHealth()).healthy;
  } catch (err) {
    if (isCancellation(err)) throw err;
    return false;
  }
}

/**
 * ADR 0108. One setup test: create the Job, follow its logs until the setup result is recorded, then always
 * `finalize` (non-cancellable), which deletes the Job and Secret, clears the script and marks the test ended. The pod
 * is not kept after the result (pass or fail): the stored result and log are what the UI shows.
 *
 * The `endSetupTest` signal cancels steps 1-2 of a test still in flight (the user ended it, or a newer test
 * superseded it) and goes on to finalize. A failure of create or follow (or a cancellation of the workflow itself)
 * still finalizes, then fails the workflow. Only the ids enter the workflow input and every activity argument: the
 * script body is read from the database inside the activities.
 */
export async function SetupTestWorkflow(input: SetupTestWorkflowInput): Promise<SetupTestOutcome> {
  const ref: SetupTestRef = { orgId: input.orgId, setupTestId: input.setupTestId };
  let ended = false;
  const noTtl = patched(NO_TTL_PATCH);
  const gatesCapacity = patched(GATES_CAPACITY_PATCH);
  const waitsForBroker = patched(BROKER_HEALTH_WAIT_PATCH);
  let isGranted = false;
  let slotRequested = false;
  let legacyTtlSeconds = 0;
  const state: { result: SetupTestResult } = { result: null };
  const body = new CancellationScope();
  setHandler(granted, () => {
    isGranted = true;
  });
  setHandler(endSetupTest, () => {
    ended = true;
    body.cancel();
  });

  try {
    try {
      await body.run(async () => {
        // No slot is asked for while the broker is down, so the test holds no lease; the end signal cancels the wait.
        if (waitsForBroker) {
          while (!(await brokerHealthy())) await sleep(BROKER_RECHECK_MS);
        }
        if (gatesCapacity) {
          // A cancel here waits for the request to land, so the release below always follows it.
          slotRequested = true;
          const slot = await firstSlotAct.requestSetupTestSlot(ref);
          if (slot.failCode !== null) {
            throw ApplicationFailure.nonRetryable(
              'The setup test needs more than its allocation allows',
              EXCEEDS_ALLOCATION,
            );
          }
          while (!(await condition(() => isGranted, SLOT_REASK_INTERVAL))) {
            try {
              const again = await slotAct.requestSetupTestSlot(ref);
              if (again.failCode !== null) {
                throw ApplicationFailure.nonRetryable(
                  'The setup test needs more than its allocation allows',
                  EXCEEDS_ALLOCATION,
                );
              }
            } catch (err) {
              // The gate may be unreachable for a while: keep waiting and ask at the next tick.
              if (err instanceof ApplicationFailure || endsTheWait(err)) throw err;
            }
          }
        }
        legacyTtlSeconds = (await settled.createSetupTestJob(ref))?.ttlSeconds ?? 0;
        state.result = await follow.followSetupTestLogs(ref);
      });
    } catch (err) {
      // The end signal decides the outcome: a step it cancelled, or one already in flight that then failed, carries on to
      // finalize. Without it (including a cancel of the whole workflow) the error is rethrown after finalize.
      if (!ended) throw err;
    }
    // Pre-patch executions keep the workspace for the TTL once there is a result, or until the end signal.
    if (!noTtl && state.result !== null) await condition(() => ended, legacyTtlSeconds * 1000);
  } finally {
    await CancellationScope.nonCancellable(async () => {
      await fin.finalizeSetupTest(ref);
      // The pod is gone: give the slot back (the gate drops a test it does not hold, so repeating is harmless).
      if (slotRequested) {
        await getExternalWorkflowHandle(RESOURCE_GATE_ID)
          .signal(releaseSlot, ref.setupTestId)
          .catch(() => undefined);
      }
    });
  }
  return { status: state.result?.status ?? 'ended' };
}
