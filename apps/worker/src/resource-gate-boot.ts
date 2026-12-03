import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { TASK_QUEUE, WORKFLOW, resourceGateWorkflowId } from '@agentdesk/core';
import type { ResourceVector } from '@agentdesk/contracts';

/**
 * Starts the platform resource gate if it is not running, so it exists before the first run or limit save and the
 * Capacity page reads zero reserved instead of "unavailable". Idempotent and safe from several replicas: a gate that
 * already runs is left alone (its state is never replaced). A gate that starts fresh rebuilds its own leases and
 * limits (the `restoreGateState` activity, #374), so a gate started here after a reset does not read zero reserved.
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
