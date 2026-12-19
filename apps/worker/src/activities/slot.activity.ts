import type { WorkflowClient } from '@temporalio/client';
import type { ResourceVector, WaitReason } from '@agentdesk/contracts';
import { QUERY, SIGNAL, TASK_QUEUE, WORKFLOW, gateWorkflowId, resourceGateWorkflowId } from '@agentdesk/core';
import type { GateState, ResourceGateState } from '../workflows/signals';
import type { GateSeed, RunKind } from '../workflows/resource-gate-algo';
import type { ProjectSlotInput } from './run.activities';
import type { ReconcileLogger } from './reconcile.activity';

/** The slice of the Temporal workflow client `requestSlot` needs (`client.workflow` satisfies it). */
export type GateSignaller = Pick<WorkflowClient, 'signalWithStart' | 'getHandle'>;

/** What the run workflow asks the platform resource gate for. */
export interface SlotRequest {
  runId: string;
  /** The workflow the gate signals `granted` to when it is not `run-{runId}` (a setup test). */
  workflowId?: string;
  orgId: string;
  projectId: string;
  /** The project's runner size: what this run reserves. */
  vector: ResourceVector;
  kind: RunKind;
  /** The limits and platform total read from the database and the environment; see `GateSeed`. */
  seed?: GateSeed;
}

export interface SlotResult {
  /** The run waits in the gate's queue. */
  queued: boolean;
  /** Why it waits; null when it is not queued. */
  reason: WaitReason | null;
  /** Set when the run can never fit an allocation: the run fails at once. */
  failCode: 'run_exceeds_allocation' | null;
}

/** How long `requestSlot` waits for the gate to process the signal before it reads the queue. */
export const GATE_SETTLE_POLLS = 40;
export const GATE_SETTLE_POLL_MS = 25;

/**
 * `signalWithStart` on the platform `resource-gate` with `requestSlot`. Workflow code cannot start another workflow
 * without making it a child, so this is an activity. Safe to retry: the gate keeps one queue entry or lease per run and
 * re-sends `granted` to a run that already holds one.
 *
 * Reads the gate once it has processed the signal and reports whether the run waits (and why) or can never fit. A gate
 * that cannot be read, or one still unsettled after about a second, throws so the activity retries: a run is never
 * admitted without the gate, and a failure code must not be lost. The log carries the run id and the error kind only.
 */
export async function requestSlot(
  client: GateSignaller,
  input: SlotRequest,
  log?: ReconcileLogger,
): Promise<SlotResult> {
  const payload = {
    runId: input.runId,
    ...(input.workflowId === undefined ? {} : { workflowId: input.workflowId }),
    orgId: input.orgId,
    projectId: input.projectId,
    vector: input.vector,
    kind: input.kind,
  };
  const signalArgs: unknown[] = input.seed ? [payload, input.seed] : [payload];
  await client.signalWithStart(WORKFLOW.resourceGate, {
    workflowId: resourceGateWorkflowId,
    taskQueue: TASK_QUEUE,
    args: [{ pool: input.seed?.pool ?? null }],
    signal: SIGNAL.requestSlot,
    signalArgs,
  });
  try {
    const gate = client.getHandle(resourceGateWorkflowId);
    let state = await gate.query<ResourceGateState>(QUERY.gateState);
    // The gate admits in its main loop after the signal handler ran: wait until it has, or the run looks queued.
    for (let i = 0; !state.settled && i < GATE_SETTLE_POLLS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, GATE_SETTLE_POLL_MS));
      state = await gate.query<ResourceGateState>(QUERY.gateState);
    }
    if (!state.settled) throw new Error('resource gate did not settle');
    const failCode = state.failed[input.runId] ?? null;
    const waiting = state.queue.find((q) => q.runId === input.runId);
    return { queued: waiting !== undefined, reason: waiting?.reason ?? null, failCode };
  } catch (err) {
    log?.warn('requestSlot could not read the resource gate', {
      runId: input.runId,
      err: err instanceof Error ? err.name : 'unknown',
    });
    throw err;
  }
}

/**
 * The pre-resource-gate request, kept for runs whose history started before the gate: `signalWithStart` on
 * `gate-{projectId}` with `requestSlot(runId)`. Idempotent (the gate de-duplicates). The answer is informational and
 * errs towards `queued: false`; an unreadable gate is logged (run id and error kind only) and never fails the request.
 */
export async function requestProjectSlot(
  client: GateSignaller,
  input: ProjectSlotInput,
  log?: ReconcileLogger,
): Promise<SlotResult> {
  const workflowId = gateWorkflowId(input.projectId);
  await client.signalWithStart(WORKFLOW.projectGate, {
    workflowId,
    taskQueue: TASK_QUEUE,
    args: [{ projectId: input.projectId, limit: input.limit }],
    signal: SIGNAL.requestSlot,
    signalArgs: [input.runId],
  });
  try {
    const gate = client.getHandle(workflowId);
    let state = await gate.query<GateState>(QUERY.gateState);
    for (let i = 0; !state.settled && i < GATE_SETTLE_POLLS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, GATE_SETTLE_POLL_MS));
      state = await gate.query<GateState>(QUERY.gateState);
    }
    return { queued: state.settled && state.queue.includes(input.runId), reason: null, failCode: null };
  } catch (err) {
    log?.warn('requestSlot could not read the project gate', {
      runId: input.runId,
      err: err instanceof Error ? err.name : 'unknown',
    });
    return { queued: false, reason: null, failCode: null };
  }
}
