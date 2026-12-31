import type { RunReply } from '@agentdesk/contracts';
import { REPLY_REFUSED_TYPED, UPDATE, runWorkflowId } from '../temporal-names';
import type { IntakeLogger } from './start-run';

export type ReplyDelivery = 'delivered' | 'not_waiting' | 'typed_into' | 'error';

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
      const refused = notWaiting(err);
      if (refused) return refused.details.includes(REPLY_REFUSED_TYPED) ? 'typed_into' : 'not_waiting';
      // Never log the error message or the reply text: either may carry the answer.
      log?.warn({ orgId, runId, error: err instanceof Error ? err.name : 'unknown' }, 'reply delivery failed');
      return 'error';
    }
  };
}

/** A Temporal update failure whose cause is the workflow's `NotWaiting` refusal (checked by shape: core has no client). */
function notWaiting(err: unknown): { details: unknown[] } | undefined {
  if (typeof err !== 'object' || err === null || !('cause' in err)) return undefined;
  const cause: unknown = err.cause;
  if (typeof cause !== 'object' || cause === null || !('type' in cause) || cause.type !== 'NotWaiting')
    return undefined;
  return { details: 'details' in cause && Array.isArray(cause.details) ? cause.details : [] };
}
