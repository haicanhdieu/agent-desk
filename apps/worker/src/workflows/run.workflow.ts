import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import type { ResourceVector, RunStatus, SessionClosedHow, WaitReason } from '@agentdesk/contracts';
import type { RunKind } from '@agentdesk/core';
import type { BrokerHealthActivities } from '../activities/broker-health.activity';
import type {
  FinishDetails,
  FollowPodLogsResult,
  RequestSlotResult,
  RunActivities,
  RunContext,
} from '../activities/run.activities';
import {
  agentState,
  cancel,
  dropSession,
  finish,
  finishRun,
  granted,
  keepSession,
  waitReasonChanged,
  yieldSettled,
  personInput,
  releaseSlot,
  replyRun,
  resumed,
  resumeRun,
  runState,
  type RunReplyArg,
  sessionStarted,
  stopSession,
  terminalAttached,
  terminalDetached,
  terminalLease,
  turnFinished,
  slotOvertime,
  yieldSlot,
  type RunPhase,
} from './signals';
import {
  LEASE_TTL_MS,
  attach as attachLease,
  count as leaseCount,
  detach as detachLease,
  expire as expireLeases,
  nextExpiryMs,
  renew as renewLeases,
  type Leases,
} from './attach-leases';
import {
  autoResumeDecision,
  autoResumeWaitSeconds,
  cancelEffect,
  endOutcome,
  shouldRepark,
  parkKindOf,
  phaseOfParkKind,
  resumeRejection,
  sessionAllowanceSeconds,
  statusOfParkKind,
  unexpectedEndOf,
  type ParkKind,
  type PauseReason,
  type UnexpectedEnd,
  type AutoResumeDecision,
} from './park';
import { ACTIVITY_RETRY as RETRY, CLUSTER_RETRY, SLOT_REQUEST_OPTIONS } from './retry';
import { historyTooLong, refreshWaitSeconds, type RunStartPlan, type TokenRefreshPlan } from './token-refresh';

export { TOKEN_REFRESH_INTERVAL_SECONDS_DEFAULT } from './token-refresh';
import {
  acceptsLegacyFinish,
  atTurnBoundary,
  finishRunRejection,
  finishRunSettled,
  idleFixStatus,
  idleTimerApplies,
  keepSessionRejection,
  nextTurnState,
  replyRejection,
  REPLY_REFUSED_TYPED,
  TYPED_REPLY_REJECTION,
  stopSessionRejection,
  stopSessionSettled,
  stoppedStatus,
  type TurnEvent,
} from './agent-phase';

/** Mirrors IDLE_END_SECONDS in @agentdesk/core (workflow code cannot import core); used when loadRun gives none. */
export const IDLE_END_SECONDS_DEFAULT = 300;

/** Mirrors END_REASONS / EndReason in @agentdesk/core (workflow code cannot import core); a test asserts equality. */
export const END_REASONS = ['stop_request', 'agent_exit', 'session_gone', 'signal'] as const;
export type EndReason = (typeof END_REASONS)[number];
/** Mirrors ENDING_DEADLINE_SECONDS in @agentdesk/core; used when loadRun gives none. */
export const ENDING_DEADLINE_SECONDS_DEFAULT = 90;
/** Mirrors POD_PENDING_TIMEOUT in ../activities/run.activities (a value import would pull activity code in). */
const POD_PENDING_TIMEOUT = 'PodPendingTimeout';
/** Mirrors CLUSTER_PERMANENT_ERROR in @agentdesk/core (workflow code cannot import core): a 4xx the cluster will not change its mind about. */
const CLUSTER_PERMANENT_ERROR = 'ClusterPermanentError';
/** Mirrors the type `createRunSecretAndJob` throws for a resume whose agent or credential is gone. */
const NO_AGENT_CREDENTIAL = 'NoAgentCredential';
/** Type of the refusal for Exposed secrets turned off for the org; its message names the variables, never a value. */
const EXPOSED_SECRETS_FORBIDDEN = 'ExposedSecretsForbidden';
/** Mirrors NETWORK_LIMIT_REFUSED in ../activities/run.activities: the cluster or node cannot lock this pod. */
const NETWORK_LIMIT_REFUSED = 'NetworkLimitRefused';
/** Mirrors NETWORK_LIMIT_REASON in ../activities/run.activities. */
const NETWORK_LIMIT_REASON = 'the network limit could not be set up';
/** Why a resume is given up when the hard timer ends it before the session came up. */
const HARD_TIMER_REASON = 'the pod could not start';
/** followPodLogs may run for the whole run; it gets this much beyond the hard timer before Temporal gives up. */
const LOGS_TIMEOUT_MARGIN_SECONDS = 300;
/** With `idle-release` a pod may be extended past its limit, so the follower may run as long as the run CA lasts. */
const EXTENDED_LOGS_SECONDS = 30 * 24 * 3600;
/** An over-run run tells the gate again this often, so a gate that was reset learns it. */
const OVERTIME_RESEND_MS = 5 * 60 * 1000;
/** Marks runs that keep their agent's sign-in alive, so a run started before this existed replays unchanged. */
const SIGNIN_REFRESH_PATCH = 'agent-signin-refresh';
/** Marks runs that refresh their token, so a run started before this existed replays unchanged. */
const TOKEN_REFRESH_PATCH = 'token-refresh';
/** A refresh that needs a reconnect keeps the loop on its slow schedule; a history without the marker still ends it there. */
const TOKEN_REFRESH_REAUTH_PATCH = 'token-refresh-reauth';
/** Marks runs whose cleanup deletes the run volume, so a run already in `finalize` at deploy time replays unchanged. */
const RUN_VOLUME_PATCH = 'run-volume';
/** Marks runs whose `ending` has a deadline (then the Job is deleted), so a run already `ending` at deploy time replays unchanged. */
const ENDING_DEADLINE_PATCH = 'ending-deadline';
/** Marks runs whose time limit counts per pod (a resumed pod gets the whole limit), so a run parked at deploy time replays unchanged. */
const POD_LIMIT_PATCH = 'per-pod-limit';
/** How long an abandoned pod's log follower may keep reading after the Job delete, to catch the SIGTERM scrollback. */
const ABANDON_GRACE_MS = 5_000;
/** Marks runs that park a pod that was lost or whose agent crashed, and queue a resume sent while `ending`; read once, right after `per-pod-limit`. */
const POD_LOST_PATCH = 'pod-lost-parks';
/** Marks runs whose terminal attach state is a set of expiring leases, not a counter; read once, right after `podLostParks`. */
const ATTACH_LEASES_PATCH = 'attach-leases';
/** Marks runs whose follower and cluster cleanup calls retry without a cap (a brief API outage parks the run); read once, right after `attachLeases`. */
const FOLLOWER_RECONNECT_PATCH = 'follower-reconnect';
/** Marks runs that park on idle instead of ending; evaluated once, right after `loadRun`. */
const PAUSE_RESUME_PATCH = 'pause-resume';
/** Marks runs that accept the `stopSession` update; read once, right after `followerReconnect`. */
const STOP_SESSION_PATCH = 'stop-session';
/** Marks runs that resume themselves after an unexpected pod end; read once, right after `stopSessionPatch`. */
const AUTO_RESUME_PATCH = 'auto-resume';
/** Marks runs that accept the `replyRun` update (an answer from the ticket); read once, right after `reopenKeeps`. */
const TICKET_REPLY_PATCH = 'ticket-reply';
/** Marks runs that tell the ticket when they wait for a slot, so a run already waiting at deploy time replays unchanged. */
const QUEUED_COMMENT_PATCH = 'queued-comment';
/**
 * Marks runs that ask the platform resource gate (`resource-gate`) for their runner size. A run that started before
 * keeps asking the per-project `gate-{projectId}`: its history and the allocation it never loaded replay unchanged.
 */
const RESOURCE_GATE_PATCH = 'resource-gate';
/** Gates rewriting a queued run's wait reason when the gate signals a change; a run recorded before it keeps the first one. */
const WAIT_REASON_FOLLOWS_GATE_PATCH = 'wait-reason-follows-gate';
/**
 * Marks runs that wait while the credential broker is unhealthy, before they ask for a slot (ADR 0107). A run recorded
 * before it asks the gate at once, as it did.
 */
const BROKER_HEALTH_WAIT_PATCH = 'broker-health-wait';
/** A run waiting for the broker looks again this often. */
const BROKER_RECHECK_SECONDS = 30;
/** Workflow id of the platform resource gate (workflow code cannot import `resourceGateWorkflowId` from core). */
const RESOURCE_GATE_ID = 'resource-gate';
/** The error type of a run that can never fit its allocation; `failureCode` is derived from it. */
const EXCEEDS_ALLOCATION = 'RunExceedsAllocation';
/** Marks runs where a Finish after a done Re-open re-parks the kept session; read once, right after `autoResume`. */
const FINISH_REPARKS_PATCH = 'finish-reparks';
/**
 * Marks runs where a reopened session of a succeeded run never changes the result (ADR 0108): Close session, idle timeout,
 * pod crash and time limit re-park it as succeeded with a fresh keep time; Cancel and Stop are refused; a Finish on a
 * fresh Done run keeps the disk. Read once, right after `finishReparks`.
 */
const REOPEN_KEEPS_RESULT_PATCH = 'reopen-keeps-result';
/**
 * Marks runs with an explicit idle deadline: typing, "Keep session" and the agent working move it, an open terminal does
 * not. A run from before keeps the attach rule. Read once, right after `resourceGate`.
 */
const IDLE_RELEASE_PATCH = 'idle-release';
/**
 * Guards the reason "the network limit could not be set up". Read only where that reason would be used, so a history
 * without such a failure records no marker.
 */
const NETWORK_START_PATCH = 'network-start-refused';
/** Plain-language reason shown on the run when its history grew too long. */
export const HISTORY_TOO_LONG_REASON =
  'The run was stopped because its activity log grew too long for the scheduler to keep tracking. Start a new run to continue.';
const FAILURE_REASON_MAX = 1000;
const SCROLLBACK_TAIL_MAX = 4000;

type FinalStatus = 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'expired';
const FINAL: readonly string[] = ['succeeded', 'failed', 'cancelled', 'timed_out', 'expired'] satisfies FinalStatus[];
const isFinal = (s: RunStatus): s is FinalStatus => FINAL.includes(s);
const ALREADY_FINAL = 'already_final';

export interface RunWorkflowInput {
  orgId: string;
  runId: string;
}

export interface RunOutcome {
  status: FinalStatus;
  exitCode?: number;
  failureReason?: string;
}

/** One pod's `followPodLogs`, filled in when it ends. */
interface Pod {
  done: boolean;
  result?: FollowPodLogsResult;
  error?: unknown;
  /** `followPodLogs` runs inside it; cancelling it stops following a pod that will not exit. */
  scope: CancellationScope;
  /** The ending deadline passed: the pod was deleted and `done` set without a result. */
  abandoned: boolean;
}

interface Outcome extends RunOutcome {
  /** The container exited on its own, so the Job only needs to be confirmed gone; otherwise it is deleted. */
  podExited: boolean;
  /** The status and finish comment are already written (a parked run that ended): skip `finalize`. */
  settled?: true;
  scrollbackTail?: string;
  failureStage?: 'setup' | 'agent';
  failureCode?: 'no_credential' | 'run_exceeds_allocation';
}

const act = proxyActivities<RunActivities>({ startToCloseTimeout: '2 minutes', retry: RETRY });
/** One look at the broker: a single attempt, because the wait loop is the retry. */
const brokerAct = proxyActivities<BrokerHealthActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
});
/** The cluster calls that must outlast an API outage: retried without a cap, except for a permanent cluster error. */
const clusterAct = proxyActivities<Pick<RunActivities, 'deleteJob' | 'endSession' | 'ensureJobGone'>>({
  startToCloseTimeout: '2 minutes',
  retry: { ...CLUSTER_RETRY, nonRetryableErrorTypes: [CLUSTER_PERMANENT_ERROR] },
});
/**
 * Activities whose side effect must be settled before `finalize` runs: on cancel or hard timeout the workflow waits for
 * the in-flight attempt to finish (or acknowledge the cancel) instead of abandoning it. Otherwise a Job created after
 * finalize's `deleteJob` would be orphaned with live credentials, and a slot request landing after `releaseSlot` would
 * re-queue a dead run. Cancelling still stops retries.
 */
const settled = proxyActivities<Pick<RunActivities, 'createRunSecretAndJob' | 'postComment'>>({
  startToCloseTimeout: '2 minutes',
  retry: RETRY,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
const slots = proxyActivities<Pick<RunActivities, 'requestSlot'>>({
  ...SLOT_REQUEST_OPTIONS,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
/**
 * The question comment is posted from the main loop, so a board outage must not hold up Finish, Stop or the idle timer for
 * the long retry window: two short tries, then the run goes on without the comment (it is best effort).
 */
const questionAct = proxyActivities<Pick<RunActivities, 'postComment'>>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 2, initialInterval: '2 seconds' },
});

/** The idle deadline is only a mirror for the UI, so a database outage must not hold the main loop up for long. */
const deadlineAct = proxyActivities<Pick<RunActivities, 'setIdleDeadline'>>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 2, initialInterval: '2 seconds' },
});

/**
 * The Job deadline extension outlasts a short cluster or database outage: no attempt cap, for about as long as the Job's
 * 120 s margin past the limit. A refused or permanent cluster error is not a failure: the activity answers it.
 */
const extendAct = proxyActivities<Pick<RunActivities, 'extendTimeLimit'>>({
  startToCloseTimeout: '30 seconds',
  scheduleToCloseTimeout: '120 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '10 seconds', maximumAttempts: 0 },
});
/** An extension still unanswered after those retries is asked again after this long. */
const EXTEND_AGAIN_SECONDS = 10;

/** Why a resume sent while the session is ending cannot be queued, or `undefined` when it can. */
function queuedResumeRejection(
  finishRequested: boolean,
  alreadyQueued: boolean,
  willPark: boolean,
): string | undefined {
  if (finishRequested) return 'This run is being finished';
  if (alreadyQueued) return 'This run is already being resumed';
  if (!willPark) return 'Only a paused run, or a finished run whose session is still kept, can be resumed';
  return undefined;
}

/** The failure reason of a failed activity: its name, then its message, cut to `FAILURE_REASON_MAX`. */
function activityFailureReason(activityType: string, message: string): string {
  return `${activityType} failed: ${message}`.slice(0, FAILURE_REASON_MAX);
}

/** The agent had no usable credential: the activity says so with a typed failure. */
function isNoCredential(err: unknown): boolean {
  return (
    err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.type === NO_AGENT_CREDENTIAL
  );
}

/** The pod cannot be locked and would not be on a retry: the start or the log follower says so with a typed failure. */
function isNetworkRefused(err: unknown): boolean {
  return (
    err instanceof ActivityFailure &&
    err.cause instanceof ApplicationFailure &&
    err.cause.type === NETWORK_LIMIT_REFUSED
  );
}

function isExceedsAllocation(err: unknown): boolean {
  return err instanceof ApplicationFailure && err.type === EXCEEDS_ALLOCATION;
}

function failureReason(err: unknown): string {
  if (isNetworkRefused(err) && patched(NETWORK_START_PATCH)) return NETWORK_LIMIT_REASON;
  let reason: string;
  if (err instanceof ActivityFailure) {
    const cause = err.cause;
    if (cause instanceof ApplicationFailure && cause.type === POD_PENDING_TIMEOUT) reason = cause.message;
    else return activityFailureReason(err.activityType ?? 'activity', cause?.message ?? err.message);
  } else if (err instanceof Error) {
    reason = err.message;
  } else {
    reason = 'unknown error';
  }
  return reason.slice(0, FAILURE_REASON_MAX);
}

/**
 * ADR-0108. One run: acquire a project slot, create the Job, follow its logs, react to signals, and always finish
 * through `finalize` (non-cancellable), which removes the Job, writes the final status, posts the finish comment once
 * and releases the slot once.
 *
 * Cancellation model: everything before `finalize` runs in `body`. The `cancel` signal and the hard timer cancel that
 * scope; so does a Temporal-level cancellation of the workflow. The cancellation reaches whatever is in flight
 * (waiting for the slot, a starting activity, the main loop, followPodLogs) and lands in the same `finalize`.
 *
 * Status writes: the workflow writes `starting`, `running` after an agent `working` state (or the legacy `resumed`),
 * the final status, and re-writes `idle` or `done` after a turn ends when it had written `running` since (followPodLogs'
 * write may be older). `followPodLogs` writes `running` on the first log line and on each agent_state line (`working`,
 * and `waiting` with `waitingOn`), `idle` for `needs_input`, `done` for `done`, and signals `agentState` for each; the
 * workflow never writes `running` for `waiting`, so `waitingOn` survives. A declared `done` is the `agent_done` phase
 * (the idle timer and `finishRun` apply), distinct from the workflow's own `done`.
 */
export async function RunWorkflow(input: RunWorkflowInput): Promise<RunOutcome> {
  const { orgId, runId } = input;
  let phase: RunPhase = 'loading';
  /** Attach signals without a connection id (API pods that predate leases): a plain counter. */
  let legacyAttached = 0;
  /** Terminal connections by id, each with the time its lease runs out; used only with `attachLeases`. */
  let leases: Leases = new Map();
  /** `patched('attach-leases')`, read once right after `podLostParks`; false keeps the counter for runs that started before. */
  let attachLeases = false;
  /** `patched('follower-reconnect')`, read once right after `attachLeases`; false keeps the capped retries for runs that started before. */
  let followerReconnect = false;
  /** `patched('stop-session')`, read once right after `followerReconnect`; false refuses `stopSession`. */
  let stopSessionPatch = false;
  /** `patched('auto-resume')`, read once right after `stopSessionPatch`; false keeps today's behaviour for runs that started before. */
  let autoResume = false;
  /** `patched('finish-reparks')`, read once right after `autoResume`; false keeps deleting the volume on Finish. */
  let finishReparks = false;
  /** `patched('reopen-keeps-result')`, read once right after `finishReparks`; false keeps today's behaviour for runs that started before. */
  let reopenKeeps = false;
  /** `patched('ticket-reply')`, read once right after `reopenKeeps`; false refuses `replyRun`. */
  let ticketReply = false;
  /** `patched('resource-gate')`, read once right after `ticketReply`; false keeps the per-project gate for runs that started before. */
  let resourceGate = false;
  /** `patched('idle-release')`, read once right after `resourceGate`; false keeps the attach rule and writes no deadline. */
  let idleRelease = false;
  /** When the idle run is paused (workflow time, ms); set only at a turn boundary of an `idle-release` run. */
  let idleDeadlineMs: number | undefined;
  /** "Keep session" presses in a row. */
  let extensionsUsed = 0;
  /** When the agent started waiting; a keystroke before it does not block a ticket reply. */
  let waitingSinceMs = 0;
  let typedSinceIdle = false;
  /** The deadline or the count changed and the run row does not say so yet; the main loop writes it. */
  let deadlineDirty = false;
  /** `patched('wait-reason-follows-gate')`, read only when a run really queues (a run that starts at once records no marker); false keeps the reason written once. */
  let waitReasonFollowsGate = false;
  /** The newest reason the gate sent that the run has not written yet (kept from a signal that lands before the wait starts). */
  let pendingWaitReason: WaitReason | undefined;
  /** The reason `runs.wait_reason` holds now. */
  let shownWaitReason: WaitReason | undefined;
  /** The answer from the ticket the next resume carries as its note; cleared once the resume ends, either way. */
  let pendingReply: RunReplyArg | undefined;
  /** The run entered Needs you and the ticket has not been told yet; the main loop posts the question comment. */
  let questionPending = false;
  /** A reply was accepted while the pod is up and idle: the main loop ends the session now (the idle timer, fired early). */
  let replyRequested = false;
  /** The pod is a reopened session of a succeeded run (set when the reopen starts, cleared when the run is saved again). */
  let reopened = false;
  /** Why the reopened session is closing: a person's Close, the idle timer or the time limit; none means the pod ended by itself. */
  let closeHow: SessionClosedHow | undefined;
  /** A Finish was accepted on a fresh live Done run: with `reopenKeeps` the run parks as succeeded and keeps its disk. */
  let finishKeeps = false;
  /** The kept session the current pod was resumed from; cleared at the next park and when the run ends. */
  let resumedKeep: { kind: ParkKind; expiresAt: string } | undefined;
  /** Automatic resumes in a row since a person last interacted (Resume or typing). */
  let autoResumeStreak = 0;
  /** The latest unexpected pod end, until a resumed session comes up; the next resume's note says so. */
  let lastEnd: UnexpectedEnd | undefined;
  /** The resume under way was started by the workflow, not a person. */
  let resumeIsAutomatic = false;
  /** Automatic tries in a row whose pod could not start; reset when a session comes up or a person's Resume is accepted. */
  let failedStarts = 0;
  /** Milliseconds the parked loop waits before the next automatic try; set after a try whose pod could not start. */
  let retryWaitMs: number | undefined;
  /** The agent of the current pod was seen (`session_started` or an agent state): the time limit parks, not `timed_out`. */
  let agentSeen = false;
  /** Time limits the current pod's timer covers; only `idle-release` runs extend it. */
  let limits = 1;
  /** The time limit fired and the main loop has not acted on it yet. */
  let limitHit = false;
  /** When the current pod first went over its limit (Auto requeue on); undefined while it is within it. */
  let overSinceMs: number | undefined;
  /** The last limit the over-run pod passed: a run that yielded may take this pod only for a limit hit since. */
  let latestHitMs = 0;
  /** When the limit now being handled was due; kept while its extension is unanswered. */
  let limitDueAtMs: number | undefined;
  /** The gate asked for this over-run run's capacity. */
  let yieldRequested = false;
  /** The gate remembers asking; it is told when that is over. */
  let yieldOpen = false;
  /** The session end under way releases the pod for another run: the park queues this run again. */
  let requeueAfterPark = false;
  /** The resume under way is an automatic requeue. */
  let requeuing = false;
  let requeueTries = 0;
  /** The agent was waiting for an answer when the time limit parked it (the comment's wording). */
  let limitWaiting = false;
  /** A requested Finish was honoured by keeping the session as done; what a `finishRun` update also waits for. */
  let finishKept = false;
  /** A person's Stop was accepted: the main loop ends the session and parks it as `stopped`. */
  let stopRequested = false;
  /** Why the ending session parks; undefined means the idle timer. */
  let parkReason: PauseReason | undefined;
  /** The main loop began ending the session for a stop; what a `stopSession` update waits for. */
  let stopSessionEnding = false;
  /** The agent's session in the current pod reported `session_started` (only tracked with `stopSessionPatch`). */
  let podSessionStarted = false;
  const kubeAct = () => (followerReconnect ? clusterAct : act);
  let leaseTtlMs = LEASE_TTL_MS;
  /** Terminals the workflow counts as attached: the id-less counter plus the leases that have not run out. */
  const attached = (): number => legacyAttached + leaseCount(leases);
  /** A signal carries an id when the API is new enough to send one; null is how JSON spells "none". */
  const hasId = (id: string | null | undefined): id is string => id !== undefined && id !== null;
  let isGranted = false;
  let finishRequested = false;
  let resumePending = false;
  /** The Job's session is being ended (finish, idle end); also what a `finishRun` update waits for. */
  let ending = false;
  /** The phase when the hard timer fired: a run that had declared done counts as succeeded. */
  let phaseAtTimeout: RunPhase | undefined;
  /** The workflow wrote `running` (after `resumed`) since the last turn ended. */
  let wroteRunningSinceTurn = false;
  /** A turn ended after (or while) the workflow wrote `running`: followPodLogs' `idle` may be older, so write it again. */
  let idleFixPending = false;
  /** Bumped on every state change the idle timer cares about; a changed value restarts the timer. */
  let epoch = 0;
  let stopReason: 'cancelled' | 'timed_out' | undefined;
  /** `patched('pause-resume')`, read once after `loadRun`; false keeps today's behaviour for runs that started before. */
  let pauseResume = false;
  /** `patched('ending-deadline')`, read once right after `pauseResume`. */
  let endingDeadline = false;
  /** `patched('per-pod-limit')`: a resumed pod gets the whole limit instead of what earlier pods left. */
  let perPodLimit = false;
  /** `patched('pod-lost-parks')`, read once right after `perPodLimit`. */
  let podLostParks = false;
  /** When the session end began (workflow time); the deadline counts from it. */
  let endingStartedMs = 0;
  /** What the run was doing when the idle timer fired; set only with `pauseResume`. */
  let parkKind: ParkKind | undefined;
  /** `dropSession` arrived for a run that is (or is about to be) parked as done. */
  let dropRequested = false;
  /** Seconds the run's pods have used so far; only a run without the per-pod limit patch spends it from the next pod's allowance. */
  let usedSeconds = 0;
  let podStartedMs = 0;

  let ctx: RunContext | undefined;
  let slotRequested = false;
  let jobMayExist = false;

  const currentPhase = (): RunPhase => phase;
  const body = new CancellationScope();
  let hardTimer = new CancellationScope();
  /** A resume was accepted and not yet acted on; the parked wait turns the expiry timer off while it is set. */
  let resumeAccepted = false;
  /** Cancels the resume attempt only (the kept session survives); set while a resume is queued or starting. */
  let resumeScope: CancellationScope | undefined;
  /** Why the resume attempt was aborted from outside (a cancel); a plain reason for the run's event. */
  let resumeAbortReason: string | undefined;
  /** The resumed session reported it started. */
  let sessionUp = false;
  /** Agent states that arrived between that report and the end of the resume; applied once the run is out of `resuming`. */
  let turnsWhileResuming: TurnEvent[] = [];
  const stop = (reason: 'cancelled' | 'timed_out'): void => {
    if (stopReason !== undefined || phase === 'finalizing' || phase === 'done') return;
    // The result of a succeeded run is fixed: in its reopened session a cancel does nothing, and the time limit closes
    // the session (the run returns to succeeded). A resume that is not up yet is still cancelled or timed out below.
    if (reopenKeeps && reopened && !(phase === 'resuming' && !sessionUp)) {
      if (reason === 'timed_out' && !ending) {
        closeHow ??= 'time_limit';
        finishRequested = true;
        epoch += 1;
      }
      return;
    }
    if (reason === 'cancelled') {
      const effect = cancelEffect(phase, parkKind, sessionUp, resumeIsAutomatic);
      // A parked done run is a finished run: cancel does nothing to it.
      if (effect === 'ignore') return;
      // Before the resumed session is up a cancel only gives up the resume; the kept session stays.
      if (effect === 'abort_resume') {
        resumeAbortReason ??= 'the resume was cancelled';
        resumeScope?.cancel();
        return;
      }
    }
    if (reason === 'timed_out' && phase === 'resuming' && !sessionUp) {
      resumeAbortReason ??= HARD_TIMER_REASON;
      resumeScope?.cancel();
      return;
    }
    stopReason = reason;
    if (reason === 'timed_out') phaseAtTimeout = phase;
    body.cancel();
  };

  setHandler(runState, () => ({ phase, terminalAttached: attached() }));
  // A `granted` that arrives after the run stopped waiting (cancelled, or already granted) changes nothing.
  setHandler(granted, () => {
    isGranted = true;
  });
  // A reason that arrives once the run is granted changes nothing. One that lands before the wait starts (the run is
  // still writing its first reason) is kept and applied when the wait begins.
  setHandler(waitReasonChanged, (reason) => {
    if (!isGranted) pendingWaitReason = reason;
  });
  const idleMs = (): number => (ctx?.idleEndSeconds ?? IDLE_END_SECONDS_DEFAULT) * 1000;
  /** Sets the deadline one idle time from now. */
  const armDeadline = (): void => {
    if (!idleRelease) return;
    idleDeadlineMs = Date.now() + idleMs();
    deadlineDirty = true;
  };
  /** The run started waiting (or declared done) after the agent or a resume: a fresh count and nothing typed yet. */
  const startWaiting = (): void => {
    extensionsUsed = 0;
    typedSinceIdle = false;
    waitingSinceMs = Date.now();
    armDeadline();
  };
  // The decisions live in ./agent-phase (pure, unit-tested); this only applies the result and restarts the idle timer.
  const onTurn = (event: TurnEvent): void => {
    agentSeen = true;
    // A turn starts as soon as the session is up (a ticket reply), so it can be reported while still `resuming`.
    if (idleRelease && phase === 'resuming' && sessionUp) {
      turnsWhileResuming.push(event);
      return;
    }
    const next = nextTurnState({ phase, finishRequested, resumePending, wroteRunningSinceTurn, idleFixPending }, event);
    if (next === undefined) return;
    const wasIdle = phase === 'idle';
    const wasWaiting = atTurnBoundary(phase);
    ({ phase, resumePending, wroteRunningSinceTurn, idleFixPending } = next);
    if (idleRelease) {
      if (!atTurnBoundary(phase)) {
        idleDeadlineMs = undefined;
        extensionsUsed = 0;
        deadlineDirty = true;
      } else if (!wasWaiting) startWaiting();
      // Declared done while waiting: the idle time counts from here.
      else armDeadline();
    }
    // One question comment per entry into Needs you; the main loop posts it (the agent's note is stored before this signal).
    if (ticketReply && event === 'needs_input' && !wasIdle && phase === 'idle') questionPending = true;
    epoch += 1;
  };
  /** Forget an accepted ticket answer that did not get to park the run: the queued resume goes with it. */
  const dropAnswer = (): void => {
    replyRequested = false;
    pendingReply = undefined;
    resumeAccepted = false;
    resumeScope = undefined;
  };
  setHandler(agentState, onTurn);
  // Legacy signals, kept for histories recorded before `agentState`.
  setHandler(turnFinished, () => onTurn('needs_input'));
  setHandler(resumed, () => onTurn('working'));
  // Pure decisions live in ./attach-leases. An id (malformed ones are ignored there) is a lease; no id is the old counter.
  setHandler(terminalAttached, (connectionId?: string) => {
    if (attachLeases && hasId(connectionId)) leases = attachLease(leases, connectionId, Date.now(), leaseTtlMs);
    else legacyAttached += 1;
    epoch += 1;
  });
  setHandler(terminalDetached, (connectionId?: string) => {
    if (attachLeases && hasId(connectionId)) leases = detachLease(leases, connectionId);
    else legacyAttached = Math.max(0, legacyAttached - 1);
    epoch += 1;
  });
  // A renewal changes no count, so it does not restart the idle timer; the lease wait below re-reads the expiry.
  setHandler(terminalLease, (connectionIds: string[]) => {
    if (!attachLeases || !Array.isArray(connectionIds)) return;
    leases = renewLeases(leases, connectionIds, Date.now(), leaseTtlMs);
  });
  // Legacy signal: honoured only while idle or done; a finish sent while running is dropped, not deferred.
  setHandler(finish, () => {
    if (acceptsLegacyFinish(phase)) finishRequested = true;
  });
  // The API's finish: rejected unless the run needs a person or is done, else answered once the session is ending.
  setHandler(
    finishRun,
    async () => {
      finishRequested = true;
      finishKept = false;
      if (reopenKeeps) {
        if (reopened) closeHow ??= 'person';
        // Only a fresh run the agent declared done keeps its disk (ticket #203 "Done" decision). A Finish on a run that
        // needs an answer (`idle`), or on one resumed from a pause, still ends it for good (ADR 0108, unchanged).
        else if (phase === 'agent_done' && resumedKeep === undefined) finishKeeps = true;
      }
      await condition(() => finishRunSettled(ending, phase) || finishKept);
      // The run was finalized (pod exit, cancel, timeout) before the session could be ended.
      if (!ending && !finishKept) {
        throw ApplicationFailure.nonRetryable('The run finished before it could be ended', 'NotFinishable');
      }
      return { accepted: true as const };
    },
    {
      validator: () => {
        // A Stop accepted but not yet begun by the main loop: the session is already ending for it.
        if (stopRequested) throw ApplicationFailure.nonRetryable('The session is already ending', 'NotFinishable');
        const rejection = finishRunRejection(phase, ending, parkKind, reopenKeeps && reopened);
        if (rejection !== undefined) throw ApplicationFailure.nonRetryable(rejection, 'NotFinishable');
      },
    },
  );
  // The API's Stop session: ends a live session through the idle timer's park path, with reason `stopped`.
  setHandler(
    stopSession,
    async () => {
      stopRequested = true;
      stopSessionEnding = false;
      // Not `ending`: the session end can be over (parked) before this wait is re-evaluated.
      await condition(() => stopSessionSettled(stopSessionEnding, phase));
      // The run was finalized (pod exit, cancel, timeout) before the session could be ended.
      if (!stopSessionEnding) {
        throw ApplicationFailure.nonRetryable('The run finished before it could be stopped', 'NotStoppable');
      }
      return { accepted: true as const };
    },
    {
      validator: () => {
        const rejection = stopSessionRejection({
          phase,
          ending,
          finishRequested,
          stopRequested,
          sessionStarted: podSessionStarted,
          patched: stopSessionPatch,
          reopened: reopenKeeps && reopened,
        });
        if (rejection !== undefined) throw ApplicationFailure.nonRetryable(rejection, 'NotStoppable');
      },
    },
  );
  // Accepted at once: the API does not wait for the pod. The attempt itself runs from the parked wait.
  setHandler(
    resumeRun,
    () => {
      // A resume sent while the session is ending is queued: the phase stays `ending` until the pod's end is handled,
      // and the park loop runs the resume right after the park.
      if (phase !== 'ending') phase = 'resuming';
      resumeAccepted = true;
      requeuing = false;
      resumeScope = new CancellationScope();
      resumeAbortReason = undefined;
      if (autoResume) {
        autoResumeStreak = 0;
        resumeIsAutomatic = false;
        failedStarts = 0;
        retryWaitMs = undefined;
      }
      return { accepted: true as const };
    },
    {
      validator: () => {
        const rejection = resumeRejection(phase);
        if (rejection !== undefined) throw ApplicationFailure.nonRetryable(rejection, 'NotResumable');
        if (phase === 'ending') {
          // A queued resume only makes sense when the end will park the run: the idle timer began it (`parkKind` is set
          // only then), not a person Finish.
          const queuedRejection = queuedResumeRejection(finishRequested, resumeAccepted, parkKind !== undefined);
          if (queuedRejection !== undefined) throw ApplicationFailure.nonRetryable(queuedRejection, 'NotResumable');
        }
      },
    },
  );
  // A ticket answer to a waiting run: accepted at once like a Resume, with the answer as the resumed session's note. A run
  // whose pod is still up and idle parks first (the main loop ends the session now), then the queued resume runs.
  setHandler(
    replyRun,
    (arg: RunReplyArg) => {
      pendingReply = arg;
      extensionsUsed = 0;
      if (phase === 'idle') replyRequested = true;
      else if (phase !== 'ending') phase = 'resuming';
      resumeAccepted = true;
      requeuing = false;
      resumeScope = new CancellationScope();
      resumeAbortReason = undefined;
      if (autoResume) {
        autoResumeStreak = 0;
        resumeIsAutomatic = false;
        failedStarts = 0;
        retryWaitMs = undefined;
      }
      return { accepted: true as const };
    },
    {
      validator: (arg: RunReplyArg) => {
        const rejection = replyRejection({
          phase,
          // An open terminal is no activity for an `idle-release` run: only typing is.
          attached: idleRelease ? 0 : attached(),
          typedSinceIdle: idleRelease && typedSinceIdle,
          ending,
          finishRequested,
          stopRequested,
          resumeAccepted,
          parkKind,
          patched: ticketReply,
        });
        if (rejection !== undefined) {
          // The detail lets intake tell the ticket; a rejected update is not in history, so no patch is needed.
          const details = rejection === TYPED_REPLY_REJECTION ? [REPLY_REFUSED_TYPED] : [];
          throw ApplicationFailure.nonRetryable(rejection, 'NotWaiting', ...details);
        }
        if (typeof arg?.text !== 'string' || arg.text.trim() === '' || typeof arg.login !== 'string') {
          throw ApplicationFailure.nonRetryable('The reply has no text', 'InvalidReply');
        }
      },
    },
  );
  // Only matters while a resume waits for its session; the first pod's and repeated signals change nothing.
  let sessionStartedFlag = false;
  setHandler(sessionStarted, () => {
    agentSeen = true;
    if (stopSessionPatch) podSessionStarted = true;
    if (phase !== 'resuming') return;
    sessionStartedFlag = true;
    // From here a cancel ends the run instead of only giving up the resume.
    sessionUp = true;
  });
  // A person typing starts the automatic-resume count again, and with the idle release moves the deadline (a run from
  // before it keeps its timer: no epoch bump).
  setHandler(personInput, (atMs?: number) => {
    if (autoResume) autoResumeStreak = 0;
    if (!idleRelease || !atTurnBoundary(phase) || ending) return;
    if ((atMs ?? Date.now()) >= waitingSinceMs) typedSinceIdle = true;
    extensionsUsed = 0;
    armDeadline();
  });
  setHandler(
    keepSession,
    () => {
      extensionsUsed += 1;
      armDeadline();
      return { accepted: true as const };
    },
    {
      validator: () => {
        const rejection = keepSessionRejection({
          patched: idleRelease,
          phase,
          ending: ending || finishRequested || stopRequested || replyRequested,
          used: extensionsUsed,
        });
        if (rejection !== undefined) throw ApplicationFailure.nonRetryable(rejection, 'NotKeepable');
      },
    },
  );
  // Only an over-run run can be asked to give up its capacity.
  setHandler(yieldSlot, () => {
    yieldOpen = true;
    if (overSinceMs === undefined || ending) return;
    yieldRequested = true;
    epoch += 1;
  });
  setHandler(cancel, () => stop('cancelled'));
  // Only a done run's kept session is dropped (the per-project cap, a deleted project); a paused run keeps its own.
  setHandler(dropSession, () => {
    if (parkKind === 'done') dropRequested = true;
  });

  const status = (
    s: RunStatus,
    extra: {
      exitCode?: number;
      failureReason?: string;
      failureStage?: 'setup' | 'agent';
      failureCode?: 'no_credential' | 'run_exceeds_allocation';
      reserved?: ResourceVector;
      waitReason?: WaitReason | null;
      session?: null;
      keepAgentNote?: boolean;
      reopen?: boolean;
      reopened?: boolean;
    } = {},
  ) => act.setRunStatus({ orgId, runId, status: s, ...extra, at: new Date().toISOString() });

  /** What the run holds once granted: its runner size, written with `starting`. Nothing before the resource gate. */
  const reservation = (c: RunContext): { reserved?: ResourceVector } =>
    resourceGate ? { reserved: c.allocation.runner } : {};

  /** Asks the gate for a slot of the project's runner size. A run from before the resource gate asks its own gate. */
  async function requestGate(c: RunContext, kind: RunKind): Promise<RequestSlotResult | undefined> {
    if (!resourceGate) {
      // A run from before the resource gate keeps asking its own project gate (ADR 0109, rollout): its load result has
      // no allocation, so the platform gate would know no limits for it. Same activity name as its recorded calls.
      return slots.requestSlot({ projectId: c.projectId, runId, limit: c.maxConcurrentRuns });
    }
    const { runner, ...seed } = c.allocation;
    return slots.requestSlot({ orgId, projectId: c.projectId, runId, vector: runner, kind, seed });
  }

  /** A run too big for any maximum fails at once; a queued run records why it waits. */
  async function showQueueReason(slot: RequestSlotResult | undefined, extra: { keepAgentNote?: boolean } = {}) {
    if (!resourceGate || slot === undefined) return;
    if (slot.failCode !== null) {
      throw ApplicationFailure.nonRetryable('The run needs more than its allocation allows', EXCEEDS_ALLOCATION);
    }
    if (slot.queued && slot.reason !== null) {
      await status('queued', { ...extra, waitReason: slot.reason });
      shownWaitReason = slot.reason;
    }
  }

  /** Waits for `granted`; while it waits, a queued run's reason follows the gate (BR-10, BR-11). */
  async function waitForGrant(
    slot: RequestSlotResult | undefined,
    extra: { keepAgentNote?: boolean } = {},
  ): Promise<void> {
    waitReasonFollowsGate = slot?.queued === true && resourceGate && patched(WAIT_REASON_FOLLOWS_GATE_PATCH);
    if (!waitReasonFollowsGate) {
      pendingWaitReason = undefined;
      await condition(() => isGranted);
      return;
    }
    try {
      while (!isGranted) {
        await condition(() => isGranted || pendingWaitReason !== undefined);
        const next = pendingWaitReason;
        pendingWaitReason = undefined;
        if (isGranted || next === undefined || next === shownWaitReason) continue;
        await status('queued', { ...extra, waitReason: next });
        shownWaitReason = next;
      }
    } finally {
      pendingWaitReason = undefined;
    }
  }

  /** Whether the broker answers. A check that fails counts as unhealthy (fail closed): the run keeps waiting and looks again. A cancel ends the wait. */
  async function brokerHealthy(): Promise<boolean> {
    try {
      return (await brokerAct.checkBrokerHealth()).healthy;
    } catch (err) {
      if (isCancellation(err)) throw err;
      return false;
    }
  }

  /**
   * Before a slot is asked for: while the broker is unhealthy the run is `queued` with the reason `broker_unavailable`
   * and looks again every 30 s. It holds no lease meanwhile. The reason is cleared once the broker answers.
   */
  async function waitForBroker(extra: { keepAgentNote?: boolean } = {}): Promise<void> {
    if (!patched(BROKER_HEALTH_WAIT_PATCH)) return;
    let shown = false;
    while (!(await brokerHealthy())) {
      if (!shown) {
        await status('queued', { ...extra, waitReason: 'broker_unavailable' });
        shown = true;
      }
      await sleep(BROKER_RECHECK_SECONDS * 1000);
    }
    if (shown) await status('queued', { ...extra, waitReason: null });
  }

  /** Lets go of the run's slot (the gate drops a run it does not hold, so repeating is harmless). */
  const releaseGate = (c: RunContext) =>
    getExternalWorkflowHandle(resourceGate ? RESOURCE_GATE_ID : `gate-${c.projectId}`).signal(releaseSlot, runId);

  async function run(): Promise<Outcome | typeof ALREADY_FINAL> {
    ctx = await act.loadRun(orgId, runId);
    const c = ctx;
    // A run another execution already finished (a reset, or a start racing a finished run) is left alone.
    if (isFinal(c.status)) return ALREADY_FINAL;
    pauseResume = patched(PAUSE_RESUME_PATCH);
    endingDeadline = patched(ENDING_DEADLINE_PATCH);
    perPodLimit = patched(POD_LIMIT_PATCH);
    podLostParks = patched(POD_LOST_PATCH);
    attachLeases = patched(ATTACH_LEASES_PATCH);
    followerReconnect = patched(FOLLOWER_RECONNECT_PATCH);
    stopSessionPatch = patched(STOP_SESSION_PATCH);
    autoResume = patched(AUTO_RESUME_PATCH);
    finishReparks = patched(FINISH_REPARKS_PATCH);
    reopenKeeps = patched(REOPEN_KEEPS_RESULT_PATCH);
    ticketReply = patched(TICKET_REPLY_PATCH);
    resourceGate = patched(RESOURCE_GATE_PATCH);
    idleRelease = patched(IDLE_RELEASE_PATCH);
    if (c.leaseTtlSeconds !== undefined) leaseTtlMs = c.leaseTtlSeconds * 1000;

    // 1. Acquire a slot.
    phase = 'waiting_slot';
    await waitForBroker();
    slotRequested = true;
    // Race note: a cancel here waits for the request to land (WAIT_CANCELLATION_COMPLETED), so finalize's releaseSlot
    // is always signalled after requestSlot and the gate drops the run. A `granted` the gate sent before it saw the
    // release only flips `isGranted`, which nobody reads any more.
    const slot = await requestGate(c, 'new');
    await showQueueReason(slot);
    // Best effort: a ticket comment that cannot be posted must not hold up or fail the run.
    if (patched(QUEUED_COMMENT_PATCH) && slot?.queued === true) {
      await attempt('postComment(queued)', () => settled.postComment(c, 'queued'));
    }
    await waitForGrant(slot);

    // 2-3. Start. The hard timer covers everything from here on (up to 7 days; the token is refreshed meanwhile).
    phase = 'starting';
    const timeoutSeconds = c.timeoutSeconds;
    startHardTimer(timeoutSeconds, false);
    await status('starting', reservation(c));
    // The workspace token is minted inside this activity and never enters workflow history (ruling R19).
    jobMayExist = true;
    podStartedMs = Date.now();
    const created = await settled.createRunSecretAndJob(c);
    await settled.postComment(c, 'start');

    // 4. Follow the logs.
    phase = 'running';
    let pod = followPod(c, timeoutSeconds, created, false);
    // One pass per pod: a parked run that is resumed comes back here with the new pod.
    for (;;) {
      // 5. Main loop.
      const current = pod;
      /** The idle time passed: end the session the way the park path expects. */
      const endIdle = async (): Promise<void> => {
        // Recorded before `ending`: once the session end has begun nothing may bring the run back to `running`.
        if (pauseResume) parkKind = parkKindOf(currentPhase());
        if (reopenKeeps && reopened) closeHow ??= 'idle';
        ending = true;
        endingStartedMs = Date.now();
        phase = 'ending';
        await kubeAct().endSession(c);
      };
      while (!current.done) {
        // Temporal ends a workflow at 51,200 events with no cleanup; finish as failed well before that (history size).
        if (historyTooLong(workflowInfo().historyLength, c.historyEventLimit)) {
          throw ApplicationFailure.nonRetryable(HISTORY_TOO_LONG_REASON);
        }
        if (resumePending) {
          resumePending = false;
          wroteRunningSinceTurn = true;
          await status('running');
          continue;
        }
        if (questionPending) {
          questionPending = false;
          // Best effort: a ticket comment that cannot be posted must not hold up or fail the run.
          await attempt('postComment(question)', () => questionAct.postComment(c, 'question'));
          continue;
        }
        if (idleFixPending) {
          idleFixPending = false;
          const fix = idleFixStatus(currentPhase());
          if (fix !== undefined) await status(fix);
          continue;
        }
        if (stopRequested && !ending) {
          // A Stop that wins the pass over a ticket answer: the person's decision stands, the answer is dropped.
          if (replyRequested) dropAnswer();
          parkKind = 'needs_input';
          parkReason = 'stopped';
          stopSessionEnding = true;
          ending = true;
          endingStartedMs = Date.now();
          phase = 'ending';
          await kubeAct().endSession(c);
          continue;
        }
        // A Finish accepted in the same window wins over the answer: it is handled by the Finish branch below.
        if (replyRequested && !ending && !finishRequested) {
          if (currentPhase() !== 'idle') {
            // The agent went back to work (a person answered another way) before the loop got here: the answer is dropped.
            dropAnswer();
            continue;
          }
          replyRequested = false;
          // The idle timer, fired now: the same park path, then the queued resume carries the answer.
          parkKind = 'needs_input';
          ending = true;
          endingStartedMs = Date.now();
          phase = 'ending';
          await kubeAct().endSession(c);
          continue;
        }
        if (!ending && finishRequested) {
          // A Finish in the same window as a ticket answer: the Finish stands, so the answer must not resume or silence it.
          if (replyRequested) dropAnswer();
          ending = true;
          endingStartedMs = Date.now();
          phase = 'ending';
          await kubeAct().endSession(c);
          continue;
        }
        // A turn that ends while over time parks at once: only working earned the extension.
        if (!ending && overSinceMs !== undefined && atTurnBoundary(currentPhase())) {
          await endAtLimit(c);
          continue;
        }
        if (yieldRequested && !ending) {
          yieldRequested = false;
          // A run whose turn just ended is waiting or done: it is not requeued.
          if (currentPhase() === 'running') {
            requeueAfterPark = true;
            await endAtLimit(c);
          }
          continue;
        }
        // After the yield: a run asked to give up its pod is requeued even if this limit hit would pause it.
        if (limitHit && !ending) {
          limitHit = false;
          await onLimit(c, current);
          continue;
        }
        if (deadlineDirty && !ending) {
          deadlineDirty = false;
          const idleEndsAt = idleDeadlineMs === undefined ? null : new Date(idleDeadlineMs).toISOString();
          await attempt('setIdleDeadline', () => deadlineAct.setIdleDeadline(c, { idleEndsAt, extensionsUsed }));
          continue;
        }
        // An id nobody renewed stops counting, even if no timer was running when it ran out (the run was busy).
        if (attachLeases) leases = expireLeases(leases, Date.now());
        const seen = epoch;
        // Every term must turn false once handled, or condition() resolves at once and the loop spins.
        const wake = () =>
          epoch !== seen ||
          historyTooLong(workflowInfo().historyLength, c.historyEventLimit) ||
          current.done ||
          (finishRequested && !ending) ||
          (stopRequested && !ending) ||
          (replyRequested && !ending) ||
          questionPending ||
          resumePending ||
          idleFixPending ||
          (limitHit && !ending) ||
          (yieldRequested && !ending) ||
          (deadlineDirty && !ending);
        // phase is read through a call: signal handlers change it between awaits, which TS narrowing cannot see.
        const p = currentPhase();
        const deadline = idleDeadlineMs;
        if (idleRelease && !ending && atTurnBoundary(p) && deadline !== undefined) {
          const left = deadline - Date.now();
          // A deadline moved while the timer ran out (typing, Keep session) stands.
          if (left <= 0 || (!(await condition(wake, left)) && idleDeadlineMs === deadline)) await endIdle();
        } else if (!idleRelease && idleTimerApplies(p, attached(), ending)) {
          if (!(await condition(wake, idleMs()))) await endIdle();
        } else if (ending && endingDeadline) {
          const left =
            endingStartedMs + (c.endingDeadlineSeconds ?? ENDING_DEADLINE_SECONDS_DEFAULT) * 1000 - Date.now();
          if (left <= 0 || !(await condition(wake, left))) await abandonPod(c, current);
        } else if (!idleRelease && attachLeases && !ending && leases.size > 0 && atTurnBoundary(p)) {
          // Only where the idle timer would otherwise run: while the agent works no timer is needed (each costs history
          // events), and the `expireLeases` above drops ids that ran out the next time the loop runs.
          // Wake when the earliest lease runs out (its id may have been renewed meanwhile: the next pass re-reads it).
          const left = (nextExpiryMs(leases) ?? 0) - Date.now();
          await condition(wake, left);
        } else {
          await condition(wake);
        }
      }
      // The pod is gone: an answer accepted at idle in the same pass is carried by the queued resume (`pendingReply`),
      // and this flag only asks a live pod to end. Left set it would end the resumed pod, which starts idle, at once.
      replyRequested = false;
      if (current.error !== undefined) throw current.error;
      if (current.result === undefined && !current.abandoned) {
        throw ApplicationFailure.nonRetryable('followPodLogs returned nothing');
      }
      // An abandoned pod has no result: it is treated as exited while `ending`, so it parks or succeeds below.
      const {
        exitCode,
        scrollbackTail,
        failureStage,
        setupExitCode,
        agentStarted,
        endReason,
        podLost,
        lostText,
        podReason,
        networkFailed,
      } = current.result ?? {};
      // A reopened session never changes the result: whatever ended the pod (Close session, the idle timer, a crash, the
      // time limit), the run returns to succeeded and keeps its disk for a fresh keep time, with no ticket comment.
      if (reopenKeeps && reopened) {
        const how = closeHow ?? 'crash';
        finishRequested = false;
        // Recorded so a `dropSession` and the cancel rules treat the re-parked run like any other done run.
        parkKind = 'done';
        const parked = await park(c, 'done', 'idle_timeout', undefined, 'off', 0, undefined, how);
        if ('pod' in parked) {
          pod = parked.pod;
          continue;
        }
        return parked;
      }
      // The pod's lock failed before the agent started: nothing to park, and the Job may still be there.
      if (networkFailed === true && agentStarted !== true && patched(NETWORK_START_PATCH)) {
        return { status: 'failed', failureReason: NETWORK_LIMIT_REASON, podExited: false };
      }
      // The runner stopped the run before the agent started: report the setup failure. The run's exit code is the setup
      // script's (the runner's own 78 only when setup timed out or the script's code is unknown).
      if (failureStage === 'setup') {
        return {
          status: 'failed',
          exitCode: setupExitCode ?? exitCode,
          failureReason: setupExitCode !== undefined ? `setup failed (exit ${setupExitCode})` : 'setup timed out',
          failureStage: 'setup',
          podExited: true,
        };
      }
      // Only a pod that reported its agent started is parked or judged by `endOutcome`; a pod that died earlier (or a
      // result without the field) is a failure below. A Finish whose pod had to be abandoned keeps its files too.
      if (podLostParks && (agentStarted === true || (idleRelease && current.abandoned && finishRequested))) {
        const decision = endOutcome({
          ending,
          finishRequested,
          phase: currentPhase(),
          ...(parkKind !== undefined ? { parkKind } : {}),
          ...(parkReason !== undefined ? { parkReason } : {}),
          ...(endReason !== undefined ? { endReason } : {}),
          podLost: podLost === true,
          exitCode: exitCode ?? -1,
        });
        if (decision.kind === 'park') {
          // Recorded so a `dropSession` and the cancel rules treat the parked run like any other.
          parkKind = decision.parkKind;
          let auto: AutoResumeDecision = 'off';
          if (autoResume && (decision.reason === 'pod_lost' || decision.reason === 'agent_crashed')) {
            lastEnd = unexpectedEndOf({
              ending,
              finishRequested,
              phase: currentPhase(),
              ...(parkKind !== undefined ? { parkKind } : {}),
              ...(parkReason !== undefined ? { parkReason } : {}),
              ...(endReason !== undefined ? { endReason } : {}),
              podLost: podLost === true,
              exitCode: exitCode ?? -1,
              ...(podReason !== undefined ? { podReason } : {}),
            });
            auto = autoResumeDecision(autoResumeStreak, c.autoResumeMax ?? 0, decision.parkKind);
          }
          // The count is read here: a person typing while the run parks resets the live one, and `gave_up` reports this.
          const parked = await park(c, decision.parkKind, decision.reason, exitCode, auto, autoResumeStreak);
          if ('pod' in parked) {
            pod = parked.pod;
            continue;
          }
          return parked;
        }
        if (
          decision.kind === 'succeeded' &&
          finishReparks &&
          ending &&
          shouldRepark({ finishRequested, kept: resumedKeep, nowMs: Date.now() })
        ) {
          // Agent call: reason `idle_timeout`, the only generic PauseReason (the others say crash or Stop); no migration.
          const keepUntil = resumedKeep?.expiresAt;
          finishRequested = false;
          // Recorded so a `dropSession` and the cancel rules treat the re-parked run like any other done run.
          parkKind = 'done';
          const parked = await park(c, 'done', 'idle_timeout', undefined, 'off', 0, keepUntil);
          if ('pod' in parked) {
            pod = parked.pod;
            continue;
          }
          return parked;
        }
        if (
          decision.kind === 'succeeded' &&
          (idleRelease || (reopenKeeps && finishKeeps && ending && finishRequested))
        ) {
          // With the idle release every succeeded end (a Finish, the agent exiting 0) keeps the disk for the project's
          // done keep time (0 keeps nothing); before it only a Finish on a fresh live Done run did.
          if (finishRequested) finishKept = true;
          finishRequested = false;
          finishKeeps = false;
          parkKind = 'done';
          const parked = await park(c, 'done', 'idle_timeout');
          if ('pod' in parked) {
            pod = parked.pod;
            continue;
          }
          return parked;
        }
        if (decision.kind === 'succeeded') {
          return { status: 'succeeded', ...(exitCode !== undefined ? { exitCode } : {}), podExited: true };
        }
        // `failed` falls through to the failure below.
      }
      if (pauseResume && ending && parkKind !== undefined && !finishRequested) {
        const parked = await park(c, parkKind, parkReason ?? 'idle_timeout');
        if ('pod' in parked) {
          pod = parked.pod;
          continue;
        }
        return parked;
      }
      // Ended by us (finish or idle end): the session was idle, so the run succeeded whatever tmux's exit status was.
      if (ending || exitCode === 0) {
        return { status: 'succeeded', ...(exitCode !== undefined ? { exitCode } : {}), podExited: true };
      }
      // A run that started before `pod-lost-parks`: `followPodLogs` used to throw when the pod vanished after the agent
      // started, so the catch below wrote `followPodLogs failed: <text>` with no exit code, no stage and no scrollback.
      // Keep exactly that (the result now carries `podLost` and the same text in `lostText`; `exitCode` is a placeholder -1).
      if (podLost === true && !podLostParks) {
        return {
          status: 'failed',
          failureReason: activityFailureReason(
            'followPodLogs',
            lostText ?? 'the run pod disappeared before it reported an exit code',
          ),
          podExited: false,
        };
      }
      return {
        status: 'failed',
        exitCode,
        // `agentStarted` absent (a result from before the field existed) keeps the old labelling. False: the pod died in
        // checkout, plugins or setup without a setup marker, so it is neither a setup nor an agent failure.
        ...(agentStarted === false
          ? { failureReason: `run exited with code ${exitCode} before the agent started` }
          : { failureReason: `agent exited with code ${exitCode}`, failureStage: 'agent' as const }),
        podExited: true,
        ...(scrollbackTail !== undefined ? { scrollbackTail: scrollbackTail.slice(-SCROLLBACK_TAIL_MAX) } : {}),
      };
    }
  }

  /**
   * The ending deadline passed with the pod still running: delete the Job (the fallback that always ends it), stop
   * following its logs, say so in the run's events, and let the loop carry on as if the pod had exited.
   */
  async function abandonPod(c: RunContext, pod: Pod): Promise<void> {
    // A pod that exited on its own needs no abandon.
    if (pod.done) return;
    // Before the delete: while the Job is being killed the log follower may reject with "pod disappeared", and that
    // must not fail the run.
    pod.abandoned = true;
    // If deleteJob itself fails the run fails: the Job may still exist, so nothing may report it parked or done.
    await kubeAct().deleteJob(c);
    // The delete sends SIGTERM and the runner's trap prints the final scrollback: keep following for a short grace
    // (shorter than Kubernetes' default 30 s) so it is read, then stop following whatever is left.
    if (!(await condition(() => pod.done, ABANDON_GRACE_MS))) {
      pod.scope.cancel();
      pod.done = true;
    }
    try {
      await act.recordEndingDeadline(c, {
        scrollbackSaved: pod.result?.scrollbackTail !== undefined,
        at: new Date().toISOString(),
      });
    } catch (err) {
      // A cancel that lands while the event is being written wins; any other failure is informational only (the Job
      // is already gone, so the run must still park or succeed).
      if (isCancellation(err)) throw err;
    }
  }

  /**
   * The time limit of the current pod passed. With the idle release a pod whose agent ran is parked (or extended) by the
   * main loop; anything else times out or closes as before. A session already ending is left to end.
   */
  function onHardTimer(): void {
    if (!idleRelease || (reopenKeeps && reopened) || phase === 'finalizing' || phase === 'done') {
      stop('timed_out');
      return;
    }
    if (ending) return;
    if (!agentSeen || (phase === 'resuming' && !sessionUp)) {
      stop('timed_out');
      return;
    }
    limitDueAtMs ??= Date.now();
    limitHit = true;
    epoch += 1;
  }

  /**
   * Asks for the Job to be extended to `count` limits, if the project's Auto requeue is on. `refused` pauses the run;
   * `unanswered` (the retries ran out on a passing error) does not: a cluster outage that outlasts the Job's margin ends
   * the pod, and the run parks as lost.
   */
  async function extendLimit(c: RunContext, count: number): Promise<'extended' | 'refused' | 'unanswered'> {
    try {
      return (await extendAct.extendTimeLimit(c, { limits: count })).extended ? 'extended' : 'refused';
    } catch (err) {
      if (isCancellation(err)) throw err;
      log.warn('time limit extension failed', { error: errorKind(err) });
      const permanent =
        err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.nonRetryable === true;
      return permanent ? 'refused' : 'unanswered';
    }
  }

  async function onLimit(c: RunContext, pod: Pod): Promise<void> {
    const dueAtMs = limitDueAtMs ?? Date.now();
    // Only a working agent earns more time.
    const answer = phase === 'running' ? await extendLimit(c, limits + 1) : 'refused';
    if (answer === 'extended') {
      limits += 1;
      limitDueAtMs = undefined;
      // Counted from when this limit was due, so a slow extension does not push the next one past the Job's deadline.
      startHardTimer(Math.max(0, c.timeoutSeconds - Math.floor((Date.now() - dueAtMs) / 1000)), true);
      latestHitMs = dueAtMs;
      if (overSinceMs === undefined) {
        overSinceMs = dueAtMs;
        void tellGateOvertime(pod, dueAtMs);
      }
      return;
    }
    // A Finish or Stop that landed meanwhile is the main loop's to handle, and so is a pod that ended.
    if (ending || finishRequested || stopRequested) return;
    if (answer === 'unanswered') {
      if (pod.done) return;
      if (currentPhase() === 'running') {
        startHardTimer(EXTEND_AGAIN_SECONDS, true);
        return;
      }
    }
    await endAtLimit(c);
  }

  /** Tells the resource gate the yield is over; a gate that is gone has nothing to forget. */
  async function settleYield(): Promise<void> {
    if (!yieldOpen) return;
    yieldOpen = false;
    await attempt('yieldSettled', () => getExternalWorkflowHandle(RESOURCE_GATE_ID).signal(yieldSettled, runId));
  }

  /** Tells the resource gate, now, at each later limit hit and every few minutes, that this run holds capacity past its limit. */
  async function tellGateOvertime(pod: Pod, since: number): Promise<void> {
    const over = (): boolean => !pod.done && overSinceMs === since;
    try {
      while (over()) {
        const hit = latestHitMs;
        await attempt('slotOvertime', () =>
          getExternalWorkflowHandle(RESOURCE_GATE_ID).signal(slotOvertime, runId, since, ...(hit > since ? [hit] : [])),
        );
        await condition(() => !over() || latestHitMs !== hit, OVERTIME_RESEND_MS);
      }
    } catch (err) {
      if (!isCancellation(err)) log.warn('overtime signal loop stopped', { error: errorKind(err) });
    }
  }

  /** Ends the session because of the time limit, through the park path. */
  async function endAtLimit(c: RunContext): Promise<void> {
    limitWaiting = phase === 'idle';
    parkKind = parkKindOf(phase) ?? 'needs_input';
    parkReason = 'time_limit';
    overSinceMs = undefined;
    ending = true;
    endingStartedMs = Date.now();
    phase = 'ending';
    await kubeAct().endSession(c);
  }

  /** Accepts the requeue of an over-run run, like an automatic resume: it waits its turn and continues its task. */
  function startRequeue(): void {
    requeueTries += 1;
    requeuing = true;
    lastEnd = undefined;
    resumeAccepted = true;
    phase = 'resuming';
    resumeScope = new CancellationScope();
    resumeAbortReason = undefined;
    resumeIsAutomatic = true;
  }

  /** The paused comment of a run whose automatic restart or requeue is given up. */
  const postPaused = (c: RunContext) =>
    requeuing
      ? act.postComment(c, 'paused', { status: 'paused', timeLimit: { agentWaiting: false } })
      : act.postComment(c, 'paused');

  /** The hard timer for one pod. The first pod uses the scope made up front, so a run that never parks replays unchanged. */
  function startHardTimer(seconds: number, fresh: boolean): void {
    if (fresh) hardTimer = new CancellationScope();
    hardTimer.run(() => sleep(seconds * 1000)).then(onHardTimer, () => undefined);
  }

  /** Starts `followPodLogs` (and the token refresh loop) for a pod; the result lands in the returned object. */
  function followPod(c: RunContext, allowanceSeconds: number, created: RunStartPlan | undefined, resume: boolean): Pod {
    const logsActs = proxyActivities<Pick<RunActivities, 'followPodLogs'>>({
      startToCloseTimeout:
        ((idleRelease ? EXTENDED_LOGS_SECONDS : allowanceSeconds) + LOGS_TIMEOUT_MARGIN_SECONDS) * 1000,
      heartbeatTimeout: '60s',
      retry: followerReconnect
        ? { ...CLUSTER_RETRY, nonRetryableErrorTypes: [POD_PENDING_TIMEOUT, CLUSTER_PERMANENT_ERROR] }
        : { ...RETRY, nonRetryableErrorTypes: [POD_PENDING_TIMEOUT] },
    });
    const pod: Pod = { done: false, scope: new CancellationScope(), abandoned: false };
    pod.scope
      .run(() => (resume ? logsActs.followPodLogs(c, { resume: true }) : logsActs.followPodLogs(c)))
      .then(
        (r) => {
          pod.result = r;
          pod.done = true;
        },
        (err: unknown) => {
          // Cancelling the scope of an abandoned pod is not a failure of the run.
          if (!pod.abandoned) pod.error = err;
          pod.done = true;
        },
      );

    // 4b. Keep the workspace token fresh for as long as the pod runs (ADR 0107). A workflow that started before this
    // existed replays without it.
    if (patched(TOKEN_REFRESH_PATCH)) {
      // `created` is undefined for a result recorded before the activity reported a delay.
      void refreshTokenWhileRunning(
        c,
        created?.nextRefreshSeconds,
        () => pod.done,
        () => {
          // A reopened succeeded session keeps its result, so `stop` ignores this cancel (ADR 0108): say so in the log.
          if (reopenKeeps && reopened && !(phase === 'resuming' && !sessionUp)) {
            log.warn('organization suspended: the cancel is ignored for a reopened session, the pod keeps running');
          }
          stop('cancelled');
        },
      );
    }
    // 4c. Keep the agent's sign-in alive (ADR 0107): only a run whose start said it has one.
    if (created?.agentSignIn && patched(SIGNIN_REFRESH_PATCH)) {
      void refreshSignInWhileRunning(c, created.agentSignIn.nextRefreshSeconds, () => pod.done);
    }
    return pod;
  }

  /**
   * The idle timer stopped the pod: delete its Job and Secret (a finished Job left behind would be adopted by the resume's
   * `ensureJob`, so the resume would follow the old exited pod) and free the slot, keep the volume, then wait in `parked` for a finish, a cancel,
   * a drop or the expiry, or for a resume, which returns the resumed pod to the main loop.
   */
  async function park(
    c: RunContext,
    kind: ParkKind,
    reason: PauseReason,
    podExitCode?: number,
    auto: AutoResumeDecision = 'off',
    triesAtDecision = 0,
    keepUntil?: string,
    closed?: SessionClosedHow,
  ): Promise<Outcome | { pod: Pod }> {
    hardTimer.cancel();
    usedSeconds += Math.max(0, Math.floor((Date.now() - podStartedMs) / 1000));
    legacyAttached = 0;
    leases = new Map();
    sessionUp = false;
    podSessionStarted = false;
    idleDeadlineMs = undefined;
    extensionsUsed = 0;
    typedSinceIdle = false;
    deadlineDirty = false;
    agentSeen = false;
    limits = 1;
    limitHit = false;
    limitDueAtMs = undefined;
    overSinceMs = undefined;
    yieldRequested = false;
    const requeue = requeueAfterPark;
    requeueAfterPark = false;
    log.info('run parked', { usedSeconds });
    await kubeAct().deleteJob(c);
    slotRequested = false;
    await attempt('releaseSlot', () => releaseGate(c));
    if (!requeue) await settleYield();
    // `resumeAccepted` here is a Resume queued behind the ending: the activity records it if nothing is kept to resume from.
    resumedKeep = undefined;
    const parked = await act.parkRun(c, {
      kind,
      ...(keepUntil !== undefined ? { keepUntil } : {}),
      ...(closed !== undefined ? { closed } : {}),
      at: new Date().toISOString(),
      reason,
      // -1 is the placeholder for a pod that vanished: there is no exit code to report.
      ...(reason === 'pod_lost' && podExitCode !== undefined && podExitCode >= 0 ? { podExitCode } : {}),
      ...(resumeAccepted ? { resumeQueued: true } : {}),
    });
    if (
      reason === 'stopped' ||
      auto === 'resume' ||
      keepUntil !== undefined ||
      closed !== undefined ||
      pendingReply !== undefined ||
      requeue
    ) {
      // A requeue posts nothing. A person's Stop is not announced on the ticket, nor is a pause the workflow resumes from by itself, nor a
      // re-park after Finish or a closed reopened session (the finish comment was posted at the first park), nor a pause
      // that a ticket answer resumes at once.
    } else if (kind === 'needs_input') {
      if (reason === 'time_limit') {
        await act.postComment(c, 'paused', { status: 'paused', timeLimit: { agentWaiting: limitWaiting } });
      } else await act.postComment(c, 'paused');
    } else await act.postComment(c, 'finish', { status: 'succeeded' });
    // `ending` described the pod's session end, which is over; a person Finish sets it again.
    reopened = false;
    closeHow = undefined;
    ending = false;
    stopRequested = false;
    parkReason = undefined;
    phase = 'parked';
    if (parked.sessionExpiresAt === null) {
      await act.deleteRunVolume(c);
      return { status: 'succeeded', podExited: true, settled: true };
    }
    let expiresAt = parked.sessionExpiresAt;
    let expiresMs = Date.parse(expiresAt);
    if (requeue) {
      // A person's Resume queued behind the ending stands. Accepted before the event is written, so none lands between.
      if (!resumeAccepted) {
        requeueTries = 0;
        failedStarts = 0;
        startRequeue();
      }
      await attempt('recordAutoRequeue', () => act.recordAutoRequeue(c, { at: new Date().toISOString() }));
    } else if (auto === 'gave_up') {
      await act.recordAutoResume(c, { event: 'gave_up', tries: triesAtDecision, at: new Date().toISOString() });
    } else if (auto === 'resume' && lastEnd !== undefined && !resumeAccepted) {
      await startAutomaticTry(c, lastEnd);
    }
    for (;;) {
      if (resumeAccepted) {
        retryWaitMs = undefined;
        resumeAccepted = false;
        // A resume queued behind the ending left the phase alone; from here it is under way.
        phase = 'resuming';
        // The expiry timer is off while the resume runs; a failed attempt re-arms it with the same deadline.
        const resumedPod = await resumeAttempt(c, kind, expiresAt);
        if (resumedPod !== undefined) return { pod: resumedPod };
        continue;
      }
      const left = expiresMs - Date.now();
      if (retryWaitMs !== undefined && left > retryWaitMs && !finishRequested && !dropRequested) {
        // A durable timer, woken early by a finish, a drop or a person's Resume.
        const woken = await condition(() => finishRequested || dropRequested || resumeAccepted, retryWaitMs);
        if (!woken && requeuing) {
          retryWaitMs = undefined;
          startRequeue();
        } else if (!woken && lastEnd !== undefined) {
          retryWaitMs = undefined;
          await startAutomaticTry(c, lastEnd);
        }
        continue;
      }
      if (retryWaitMs !== undefined && !finishRequested && !dropRequested) {
        // The kept session would expire before the next try: no retry. The paused comment was skipped at the park, so
        // tell the person now, once.
        retryWaitMs = undefined;
        await settleYield();
        await postPaused(c);
      }
      if (left > 0 && !finishRequested && !dropRequested) {
        await condition(() => finishRequested || dropRequested || resumeAccepted, left);
        continue;
      }
      if (finishRequested && idleRelease && kind === 'needs_input') {
        // Person Finish on a paused run: the kept session becomes a done one, with the done keep time and the project's cap.
        ending = true;
        const kept = await act.parkRun(c, { kind: 'done', at: new Date().toISOString(), reason: 'idle_timeout' });
        finishKept = true;
        finishRequested = false;
        retryWaitMs = undefined;
        if (kept.sessionExpiresAt === null) {
          await act.deleteRunVolume(c);
          await act.postComment(c, 'finish', { status: 'succeeded' });
          return { status: 'succeeded', podExited: true, settled: true };
        }
        kind = 'done';
        parkKind = 'done';
        expiresAt = kept.sessionExpiresAt;
        expiresMs = Date.parse(expiresAt);
        ending = false;
        await act.postComment(c, 'finish', { status: 'succeeded' });
        continue;
      }
      if (finishRequested) {
        // Person Finish on a paused run of a run from before the idle release: nothing more to keep.
        ending = true;
        await act.deleteRunVolume(c);
        await status('succeeded', { session: null });
        await act.postComment(c, 'finish', { status: 'succeeded' });
        return { status: 'succeeded', podExited: true, settled: true };
      }
      const reason = dropRequested ? 'dropped' : 'expired';
      await act.endKeptSession(c, reason, new Date().toISOString());
      await act.deleteRunVolume(c);
      if (kind === 'needs_input') {
        await act.postComment(c, 'finish', { status: 'expired' });
        return { status: 'expired', podExited: true, settled: true };
      }
      return { status: 'succeeded', podExited: true, settled: true };
    }
  }

  /**
   * Accepts a resume itself and records it. Accepted before the event is written, with the phase `resuming`: a person's
   * Resume cannot land in between (it would be refused), so the count and the event always describe an automatic try.
   */
  async function startAutomaticTry(c: RunContext, end: UnexpectedEnd): Promise<void> {
    autoResumeStreak += 1;
    resumeAccepted = true;
    phase = 'resuming';
    resumeScope = new CancellationScope();
    resumeAbortReason = undefined;
    resumeIsAutomatic = true;
    await act.recordAutoResume(c, {
      event: 'resume',
      try: autoResumeStreak,
      max: c.autoResumeMax ?? 0,
      end,
      at: new Date().toISOString(),
    });
  }

  /**
   * Resume: queue through the gate, start a Job on the kept volume and wait for the runner to report the session. Returns
   * the new pod once the session is up (the main loop then supervises it); otherwise puts the run back as it was (the kept session is only given up
   * once the resumed session is really up) and returns `undefined`.
   */
  async function resumeAttempt(c: RunContext, kind: ParkKind, expiresAt: string): Promise<Pod | undefined> {
    sessionStartedFlag = false;
    podSessionStarted = false;
    turnsWhileResuming = [];
    let pod: Pod | undefined;
    let reason: string | undefined;
    let failure: 'could_not_start' | 'no_session' | 'no_credential' | 'forbidden' | 'network_refused' | 'aborted' =
      'could_not_start';
    // A resume that is not the requeue is not held to the yield.
    if (!requeuing) await settleYield();
    try {
      pod = await (resumeScope ?? new CancellationScope()).run(async () => {
        // A reopened succeeded run keeps its result: the flag is set with the reopen and cleared when it is saved again.
        if (reopenKeeps && kind === 'done') reopened = true;
        await status('queued', { reopen: true, keepAgentNote: true, ...(reopened ? { reopened: true } : {}) });
        await waitForBroker({ keepAgentNote: true });
        slotRequested = true;
        isGranted = false;
        shownWaitReason = undefined;
        // A person's Resume waits for capacity; a crash restart and a reopened session never do (BR-18).
        const slot = await requestGate(
          c,
          requeuing ? 'resume' : resumeIsAutomatic ? 'restart' : kind === 'done' ? 'reopen' : 'resume',
        );
        await showQueueReason(slot, { keepAgentNote: true });
        await waitForGrant(slot, { keepAgentNote: true });
        // A resume keeps the agent's last note until the agent says something new (#322).
        await status('starting', { keepAgentNote: true, ...reservation(c) });
        const allowance = perPodLimit
          ? c.timeoutSeconds
          : sessionAllowanceSeconds(c.timeoutSeconds, usedSeconds, true, c.resumeMinSeconds);
        podStartedMs = Date.now();
        jobMayExist = true;
        const created = await settled.createRunSecretAndJob(c, {
          resume: true,
          deadlineSeconds: allowance,
          ...(pendingReply !== undefined
            ? { note: { kind: 'reply' as const, login: pendingReply.login, text: pendingReply.text } }
            : requeuing
              ? { note: { kind: 'continue' as const } }
              : lastEnd !== undefined
                ? {
                    note: {
                      end: lastEnd,
                      ...(resumeIsAutomatic ? { try: autoResumeStreak, max: c.autoResumeMax ?? 0 } : {}),
                    },
                  }
                : {}),
        });
        startHardTimer(allowance, true);
        const started = followPod(c, allowance, created, true);
        await condition(() => sessionStartedFlag || started.done);
        return started;
      });
      if (!sessionStartedFlag) {
        failure = pod.result?.resumeFailed ? 'no_session' : 'could_not_start';
        reason = failure === 'no_session' ? 'no saved session was found' : 'the pod could not start';
        if (isNetworkRefused(pod.error) && patched(NETWORK_START_PATCH)) {
          failure = 'network_refused';
          reason = NETWORK_LIMIT_REASON;
        } else if (pod.result?.networkFailed === true && patched(NETWORK_START_PATCH)) {
          // Tried again like any pod that could not start: the next pod may lock.
          reason = NETWORK_LIMIT_REASON;
        }
      }
    } catch (err) {
      // A cancellation that is not the resume's own (a run-level stop) belongs to finalize.
      if (isCancellation(err) && resumeAbortReason === undefined) throw err;
      // A run too big for its allocation never fits: it fails now, and finalize frees the slot.
      if (isExceedsAllocation(err)) throw err;
      if (
        resumeAbortReason === undefined &&
        err instanceof ActivityFailure &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === NO_AGENT_CREDENTIAL
      ) {
        failure = 'no_credential';
        reason = 'the agent or its credential is missing';
      } else if (resumeAbortReason === undefined && isNetworkRefused(err) && patched(NETWORK_START_PATCH)) {
        failure = 'network_refused';
        reason = NETWORK_LIMIT_REASON;
      } else if (
        resumeAbortReason === undefined &&
        err instanceof ActivityFailure &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === EXPOSED_SECRETS_FORBIDDEN
      ) {
        failure = 'forbidden';
        reason = err.cause.message.slice(0, FAILURE_REASON_MAX);
      } else {
        // A person's cancel aborts with its own reason; the hard timer before the session says the pod could not start.
        failure =
          resumeAbortReason === undefined || resumeAbortReason === HARD_TIMER_REASON ? 'could_not_start' : 'aborted';
        reason = resumeAbortReason ?? 'the pod could not start';
      }
    }
    if (reason === undefined && pod !== undefined) {
      resumeScope = undefined;
      lastEnd = undefined;
      resumeIsAutomatic = false;
      failedStarts = 0;
      dropRequested = false;
      parkKind = undefined;
      legacyAttached = 0;
      leases = new Map();
      wroteRunningSinceTurn = false;
      resumePending = false;
      idleFixPending = false;
      // A requeued run continues its task: it comes up working, not waiting.
      const continuing = requeuing;
      requeuing = false;
      await settleYield();
      if (continuing) {
        phase = 'running';
        wroteRunningSinceTurn = true;
      } else {
        phase = phaseOfParkKind(kind);
        startWaiting();
      }
      resumedKeep = { kind, expiresAt };
      epoch += 1;
      const early = turnsWhileResuming.splice(0);
      for (const event of early) onTurn(event);
      // The status written below is the kept one: a turn that already ended differently is written again.
      if (early.length > 0 && atTurnBoundary(currentPhase())) idleFixPending = true;
      await status(continuing ? 'running' : statusOfParkKind(kind), { keepAgentNote: true, session: null });
      if (pendingReply !== undefined) {
        const answered = pendingReply;
        pendingReply = undefined;
        // Best effort: the event only tells the page the run was answered from the ticket; it never holds the text.
        await attempt('recordTicketReply', () =>
          act.recordTicketReply(c, { login: answered.login, at: new Date().toISOString() }),
        );
      }
      return pod;
    }
    // Back to the kept state: no Job, no slot, no time counted for the failed pod. The answer is not kept for a later Resume.
    const answerDropped = pendingReply !== undefined;
    pendingReply = undefined;
    reopened = false;
    hardTimer.cancel();
    await CancellationScope.nonCancellable(async () => {
      await kubeAct().deleteJob(c);
      if (slotRequested) {
        slotRequested = false;
        await attempt('releaseSlot', () => releaseGate(c));
      }
      await act.restoreParked(c, {
        kind,
        sessionExpiresAt: expiresAt,
        reason: reason ?? '',
        at: new Date().toISOString(),
      });
    });
    resumeScope = undefined;
    resumeAbortReason = undefined;
    sessionUp = false;
    sessionStartedFlag = false;
    phase = 'parked';
    // The paused comment was skipped at the park. A pod that could not start is tried again after a wait while tries are
    // left; any other failed automatic try, or the last one, hands the run to a person.
    if (resumeIsAutomatic) {
      resumeIsAutomatic = false;
      if (failure === 'could_not_start') {
        failedStarts += 1;
        const tries = requeuing ? requeueTries : autoResumeStreak;
        const next = autoResumeDecision(tries, c.autoResumeMax ?? 0, kind);
        if (next === 'resume') {
          retryWaitMs = autoResumeWaitSeconds(failedStarts) * 1000;
          return undefined;
        }
        if (next === 'gave_up') {
          await act.recordAutoResume(c, { event: 'gave_up', tries, at: new Date().toISOString() });
        }
      }
      await settleYield();
      await postPaused(c);
      requeuing = false;
      return undefined;
    }
    // A ticket answer that was dropped: the park skipped the paused comment, so tell the replier the run still waits.
    if (answerDropped) await act.postComment(c, 'reply_failed');
    return undefined;
  }

  let outcome: Outcome | typeof ALREADY_FINAL;
  try {
    outcome = await body.run(run);
  } catch (err) {
    // A step that was waited for can fail after the run was stopped (a slot request's try): the stop decides the status.
    if (isCancellation(err) || stopReason !== undefined) {
      outcome = { status: stoppedStatus(stopReason, phaseAtTimeout), podExited: false };
    } else {
      outcome = {
        status: 'failed',
        failureReason: failureReason(err),
        ...(isNoCredential(err) ? { failureCode: 'no_credential' as const } : {}),
        ...(isExceedsAllocation(err) ? { failureCode: 'run_exceeds_allocation' as const } : {}),
        podExited: false,
      };
    }
  }
  if (outcome === ALREADY_FINAL) {
    phase = 'done';
    hardTimer.cancel();
    return { status: ctx?.status && isFinal(ctx.status) ? ctx.status : 'failed' };
  }
  if (outcome.settled) {
    await settleYield();
    phase = 'done';
    return { status: outcome.status };
  }
  return finalize(outcome);

  async function finalize(ended: Outcome): Promise<RunOutcome> {
    // The result of a reopened succeeded run is fixed: if the run ends here (an error, a long history), it is still
    // succeeded, with no ticket comment and no disk kept (the workflow is over, so it could not be reopened).
    const keepsResult = reopenKeeps && reopened;
    const o: Outcome = keepsResult ? { status: 'succeeded', podExited: ended.podExited } : ended;
    phase = 'finalizing';
    hardTimer.cancel();
    if (ctx === undefined) {
      // Stopped before loadRun returned (a cancel while it was in flight): load the context now so the finish comment
      // still posts (ADR-0108). Best effort: without it the comment is skipped.
      const late = await CancellationScope.nonCancellable(async (): Promise<RunContext | undefined> => {
        try {
          return await act.loadRun(orgId, runId);
        } catch (err) {
          log.warn('run finalize step failed', { step: 'loadRun', error: errorKind(err) });
          return undefined;
        }
      });
      ctx = late;
      if (late !== undefined && isFinal(late.status)) {
        // Another execution already finished this run: leave it alone, as `run` would have.
        phase = 'done';
        return { status: late.status };
      }
    }
    let statusError: unknown;
    await CancellationScope.nonCancellable(async () => {
      const c = ctx;
      if (c && jobMayExist) {
        await attempt(o.podExited ? 'ensureJobGone' : 'deleteJob', () =>
          o.podExited ? kubeAct().ensureJobGone(c) : kubeAct().deleteJob(c),
        );
        // The claim is only deleted after the Job is gone, so no pod still has it mounted.
        if (patched(RUN_VOLUME_PATCH)) await attempt('deleteRunVolume', () => act.deleteRunVolume(c));
      }
      statusError = await attempt('setRunStatus', () =>
        status(o.status, {
          ...(pauseResume ? { session: null } : {}),
          ...(keepsResult ? { reopened: false } : {}),
          ...(o.exitCode !== undefined ? { exitCode: o.exitCode } : {}),
          ...(o.failureReason !== undefined ? { failureReason: o.failureReason } : {}),
          ...(o.failureStage !== undefined ? { failureStage: o.failureStage } : {}),
          ...(o.failureCode !== undefined ? { failureCode: o.failureCode } : {}),
        }),
      );
      if (c && !keepsResult) {
        const details: FinishDetails = {
          status: o.status,
          ...(o.exitCode !== undefined ? { exitCode: o.exitCode } : {}),
          ...(o.failureReason !== undefined ? { failureReason: o.failureReason } : {}),
          ...(o.failureStage !== undefined ? { failureStage: o.failureStage } : {}),
          ...(o.status === 'failed' && o.scrollbackTail !== undefined ? { scrollbackTail: o.scrollbackTail } : {}),
        };
        await attempt('postComment(finish)', () => act.postComment(c, 'finish', details));
      }
      if (c && slotRequested) {
        slotRequested = false;
        await attempt('releaseSlot', () => releaseGate(c));
      }
      await settleYield();
    });
    phase = 'done';
    if (statusError !== undefined) {
      throw ApplicationFailure.nonRetryable(`final setRunStatus(${o.status}) failed: ${failureReason(statusError)}`);
    }
    return {
      status: o.status,
      ...(o.exitCode !== undefined ? { exitCode: o.exitCode } : {}),
      ...(o.failureReason !== undefined ? { failureReason: o.failureReason } : {}),
    };
  }
}

/**
 * Keeps the agent's sign-in alive until the pod is done, on the same schedule as the token. A sign-in that must be set
 * again, or any other failure that can never succeed, ends the loop; the run goes on until the access token expires.
 */
async function refreshSignInWhileRunning(
  c: RunContext,
  firstPlannedSeconds: number | undefined,
  isDone: () => boolean,
): Promise<void> {
  let failures = 0;
  let plannedSeconds = firstPlannedSeconds;
  try {
    for (;;) {
      const waitSeconds = refreshWaitSeconds({ failures, overrideSeconds: c.tokenRefreshSeconds, plannedSeconds });
      if (await condition(isDone, waitSeconds * 1000)) return;
      try {
        plannedSeconds = (await act.refreshAgentSignIn(c)).nextRefreshSeconds;
        failures = 0;
      } catch (err) {
        if (isCancellation(err)) return;
        failures += 1;
        log.warn('agent sign-in refresh failed', { error: errorKind(err), failures });
        if (err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.nonRetryable) return;
      }
    }
  } catch (err) {
    if (!isCancellation(err)) log.warn('agent sign-in refresh loop stopped', { error: errorKind(err) });
  }
}

/**
 * Replaces the run's workspace token as often as `refreshWaitSeconds` says until `logsDone`. Durable timers, so a worker restart changes
 * nothing. A failure after the activity's retries is logged (the error kind only) and tried again; a failure that can
 * never succeed (the Secret is gone) ends the loop. A missed refresh never ends the run: git and `gh` only fail if the
 * token really expires. Cancelling the run cancels the wait.
 */
async function refreshTokenWhileRunning(
  c: RunContext,
  firstPlannedSeconds: number | undefined,
  isDone: () => boolean,
  onOrgSuspended: () => void,
): Promise<void> {
  let failures = 0;
  let plannedSeconds = firstPlannedSeconds;
  try {
    for (;;) {
      const waitSeconds = refreshWaitSeconds({ failures, overrideSeconds: c.tokenRefreshSeconds, plannedSeconds });
      if (await condition(isDone, waitSeconds * 1000)) return;
      try {
        const plan: TokenRefreshPlan | undefined = await act.refreshWorkspaceToken(c);
        plannedSeconds = plan?.nextRefreshSeconds;
        failures = 0;
      } catch (err) {
        if (isCancellation(err)) return;
        failures += 1;
        log.warn('workspace token refresh failed', { error: errorKind(err), failures });
        if (err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.nonRetryable) {
          // A suspended organization's live run is stopped, as a cancel stops it.
          if (err.cause.type === 'OrgSuspended') {
            onOrgSuspended();
            return;
          }
          // A rejected credential clears when the person reconnects: keep trying, slowly, until then.
          if (err.cause.type === 'ProviderReauthRequired' && patched(TOKEN_REFRESH_REAUTH_PATCH)) continue;
          return;
        }
      }
    }
  } catch (err) {
    if (!isCancellation(err)) log.warn('workspace token refresh loop stopped', { error: errorKind(err) });
  }
}

/**
 * Runs one cleanup step; a failure (after the activity's own retries) must not skip the steps after it. Logs only the
 * step and the error's kind: messages can quote provider responses and are not logged.
 */
async function attempt(step: string, fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    log.warn('run finalize step failed', { step, error: errorKind(err) });
    return err;
  }
}

function errorKind(err: unknown): string {
  if (err instanceof ActivityFailure) {
    const cause = err.cause;
    return `ActivityFailure(${cause instanceof ApplicationFailure ? (cause.type ?? cause.name) : (cause?.name ?? 'unknown')})`;
  }
  return err instanceof Error ? err.name : 'unknown';
}
