import type { RunReply } from '@agentdesk/contracts';
import { UPDATE, runWorkflowId } from '../temporal-names';
import type { IntakeLogger } from './start-run';

export type ReplyDelivery = 'delivered' | 'not_waiting' | 'error';

/** Sends a ticket reply to the run's workflow. Called by intake after its transaction commits. */
export type DeliverReply = (orgId: string, runId: string, reply: RunReply) => Promise<ReplyDelivery>;

/** The part of a Temporal client `makeDeliverReply` needs: a workflow handle that can run an update. */
export interface ReplyUpdater {
  getHandle(workflowId: string): {
    executeUpdate(name: string, opts: { updateId: string; args: [RunReply] }): Promise<unknown>;
  };
}

/** Sends the reply as the `replyRun` update; the update id comes from the comment id, so a redelivery is idempotent. */
export function makeDeliverReply(client: ReplyUpdater, log?: IntakeLogger): DeliverReply {
  return async (orgId, runId, reply) => {
    try {
      await client
        .getHandle(runWorkflowId(runId))
        .executeUpdate(UPDATE.replyRun, { updateId: `reply-${reply.commentId}`, args: [reply] });
      return 'delivered';
    } catch (err) {
      if (isNotWaiting(err)) return 'not_waiting';
      // Never log the error message or the reply text: either may carry the answer.
      log?.warn({ orgId, runId, error: err instanceof Error ? err.name : 'unknown' }, 'reply delivery failed');
      return 'error';
    }
  };
}

/** A Temporal update failure whose cause is the workflow's `NotWaiting` refusal (checked by shape: core has no client). */
function isNotWaiting(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('cause' in err)) return false;
  const cause = (err as { cause?: unknown }).cause;
  return typeof cause === 'object' && cause !== null && (cause as { type?: unknown }).type === 'NotWaiting';
}
