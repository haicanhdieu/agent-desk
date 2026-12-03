import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { TASK_QUEUE, WORKFLOW, resourceGateWorkflowId } from '@agentdesk/core';
import type { ResourceVector } from '@agentdesk/contracts';

/**
 * Starts the platform resource gate if it is not running, so it exists before the first run or limit save and the
 * Capacity page reads zero reserved instead of "unavailable". Idempotent and safe from several replicas: a gate that
 * already runs is left alone (its state is never replaced). Leases a lost gate held are rebuilt by the run seeds, not here.
 *
 * Trade-off with #374: after a gate reset or termination, the next worker boot starts an empty gate, so the Capacity
 * page reads zero reserved while runs may still hold capacity (a missing gate used to read "unavailable"). The lease
 * rebuild in #374 must also cover a gate started here.
 */
export async function ensureResourceGate(client: Client, pool: ResourceVector | null): Promise<void> {
  try {
    await client.workflow.start(WORKFLOW.resourceGate, {
      workflowId: resourceGateWorkflowId,
      taskQueue: TASK_QUEUE,
      args: [{ pool }],
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}
