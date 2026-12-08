import { proxyActivities, sleep } from '@temporalio/workflow';
import type { Activities } from '../activities/types';
import type { WebhookCheckInput } from '../activities/webhook-check.activity';
import { ACTIVITY_RETRY } from './retry';

const act = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  retry: ACTIVITY_RETRY,
});

/**
 * Registers the delivery hook for each path of one connection that a Webhook side uses and has no recorded target,
 * one path at a time. A rate limit that says how long to wait sleeps that long, then tries the path once more.
 * Every activity is idempotent, so a terminated or restarted run just continues with what is still unchecked.
 */
export async function WebhookCheckWorkflow(input: WebhookCheckInput): Promise<{ checked: number }> {
  const paths = await act.listUncheckedWebhookPaths(input);
  let checked = 0;
  for (const path of paths) {
    const result = await act.registerWebhookPathActivity({ ...input, path });
    if (result.reason === 'rate_limited' && result.retryAfterSeconds !== undefined) {
      await sleep(result.retryAfterSeconds * 1000);
      await act.registerWebhookPathActivity({ ...input, path });
    }
    checked += 1;
  }
  return { checked };
}
