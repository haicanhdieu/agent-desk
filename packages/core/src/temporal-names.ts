/** Temporal identifiers shared by the api (client side) and the worker, so neither imports the other. */
export const TASK_QUEUE = 'agentdesk';

export const WORKFLOW = {
  run: 'RunWorkflow',
  projectGate: 'ProjectGateWorkflow',
  /** The one platform-wide gate that admits runs against the resource allocations. */
  resourceGate: 'ResourceGateWorkflow',
  pollOnce: 'PollOnceWorkflow',
  /** One-shot timer: unpauses a project's poll Schedule when its rate limit lifts. */
  resumePoll: 'resumePollWorkflow',
  outboxSweep: 'OutboxSweepWorkflow',
  reconcile: 'ReconcileWorkflow',
  setupTest: 'SetupTestWorkflow',
  priceSync: 'PriceSyncWorkflow',
  /** Registers and re-checks the delivery hooks of the Webhook sides of one connection. */
  webhookCheck: 'WebhookCheckWorkflow',
  /** One firing of a schedule spawner: starts its run when its Temporal Schedule fires. */
  spawnerFire: 'SpawnerFireWorkflow',
} as const;

export const SIGNAL = {
  /** ProjectGateWorkflow: change the concurrency limit. Args: [limit]. */
  setLimit: 'setLimit',
  /** ProjectGateWorkflow: a run asks for a slot. Args: [runId]. */
  requestSlot: 'requestSlot',
  /** ProjectGateWorkflow: a run gives its slot back (or leaves the queue). Args: [runId]. */
  releaseSlot: 'releaseSlot',
  /** ResourceGateWorkflow: a tenant's allocation changed. Args: [SetAllocationPayload]. */
  setAllocation: 'setAllocation',
  /** ResourceGateWorkflow: rebuild leases of runs that still hold capacity. Args: [RestoreLeasesPayload]. */
  restoreLeases: 'restoreLeases',
  /** RunWorkflow: the gate granted a slot. */
  granted: 'granted',
  /** RunWorkflow: the agent declared its state. Args: ['working' | 'waiting' | 'needs_input' | 'done']. */
  agentState: 'agentState',
  turnFinished: 'turnFinished',
  resumed: 'resumed',
  /** RunWorkflow: the runner reported `session_started` (the run's pod is up). */
  sessionStarted: 'sessionStarted',
  /** RunWorkflow: drop a kept done-session (the per-project cap); ignored for a paused run. */
  dropSession: 'dropSession',
  terminalAttached: 'terminalAttached',
  terminalDetached: 'terminalDetached',
  /** RunWorkflow: the connection ids of the sockets the API holds open for this run. Args: [string[]]. */
  terminalLease: 'terminalLease',
  /** RunWorkflow: a person typed into the run's terminal; resets the automatic-resume count. No args. */
  personInput: 'personInput',
  /** ResourceGateWorkflow: a run is past its time limit and may be asked to yield. Args: [runId, overSinceMs, latestHitMs?]; the last is when a later limit was hit. */
  slotOvertime: 'slotOvertime',
  /** RunWorkflow: the gate asks an over-time run to give its capacity to a waiting run. No args. */
  yieldSlot: 'yieldSlot',
  finish: 'finish',
  cancel: 'cancel',
  /** SetupTestWorkflow: end the test now (cancels setup, then deletes the workspace). */
  endSetupTest: 'endSetupTest',
} as const;

export const UPDATE = {
  /** RunWorkflow: end an idle or done run; resolves `{ accepted: true }` or fails `NotFinishable`. */
  finishRun: 'finishRun',
  /** RunWorkflow: resume a paused run, or re-open a succeeded run with a kept session. */
  resumeRun: 'resumeRun',
  /** RunWorkflow: stop a live session (park as paused/stopped); resolves `{ accepted: true }` or fails `NotStoppable`. */
  stopSession: 'stopSession',
  /** RunWorkflow: answer a waiting run (idle, or parked on a question) from a ticket comment; fails `NotWaiting`. */
  replyRun: 'replyRun',
  /** RunWorkflow: give an idle or done run one more idle period; fails `NotKeepable`. */
  keepSession: 'keepSession',
} as const;

export const QUERY = {
  /** RunWorkflow: `{ phase, terminalAttached }`. */
  runState: 'state',
  /** ProjectGateWorkflow: `{ limit, queue, active, settled }`. */
  gateState: 'gateState',
  /** ResourceGateWorkflow: `{ poolReserved, byOrg }`. */
  gateTotals: 'gateTotals',
} as const;

/** RunWorkflow ends an idle session after this long with no activity. */
export const IDLE_END_SECONDS = 300;

/** The API tells a run's workflow which terminal sockets are open this often (seconds). */
export const TERMINAL_LEASE_INTERVAL_SECONDS = 120;

/** RunWorkflow drops a terminal connection id it has not heard about for this long (seconds): an API crash stops blocking the idle timer. */
export const TERMINAL_LEASE_TTL_SECONDS = 300;

/** After the session end begins (`ending`), RunWorkflow waits this long for the pod to exit, then deletes the Job. */
export const ENDING_DEADLINE_SECONDS = 90;

/** How long the log follower keeps reconnecting after losing the cluster before it parks the run (seconds). */
export const RECONNECT_WINDOW_SECONDS = 1800;

/** Gate state is carried through continueAsNew after this many handled signals. */
export const GATE_CONTINUE_AS_NEW_AFTER = 1000;

export const runWorkflowId = (runId: string): string => `run-${runId}`;
export const setupTestWorkflowId = (setupTestId: string): string => `setup-test-${setupTestId}`;
export const gateWorkflowId = (projectId: string): string => `gate-${projectId}`;
export const resourceGateWorkflowId = 'resource-gate';
export const pollScheduleId = (projectId: string): string => `poll-${projectId}`;
/** A manual Check now: one at a time per project. */
export const pollNowWorkflowId = (projectId: string): string => `poll-now-${projectId}`;
export const pollResumeWorkflowId = (projectId: string): string => `poll-resume-${projectId}`;
/** The `patched` id for the reconcile change that stops starting webhook checks (ADR-0106); old histories replay without it. */
export const WEBHOOK_CHECK_STOP_PATCH = 'webhook-check-stop';
export const webhookCheckWorkflowId = (connectionId: string): string => `webhook-check-${connectionId}`;
/** The one-off poll when a side switches from Polling to Webhook. */
export const pollFinalWorkflowId = (projectId: string, side: 'board' | 'code'): string =>
  `poll-final-${projectId}-${side}`;
/** The Temporal Schedule of one schedule spawner. */
export const spawnScheduleId = (spawnerId: string): string => `spawn-${spawnerId}`;
export const OUTBOX_SWEEP_SCHEDULE_ID = 'outbox-sweep';
export const RECONCILE_SCHEDULE_ID = 'reconcile-daily';
export const PRICE_SYNC_SCHEDULE_ID = 'price-sync';
export const PRICE_SYNC_WORKFLOW_ID = 'price-sync-run';

/** The detail of a `replyRun` `NotWaiting` refusal made because a person typed in the run's terminal; the ticket is told. */
export const REPLY_REFUSED_TYPED = 'typed_into';
