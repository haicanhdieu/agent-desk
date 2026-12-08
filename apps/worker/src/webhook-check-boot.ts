import type { Client } from '@temporalio/client';
import type { Db } from '@agentdesk/db';
import { startWebhookChecks, type WebhookCheckSources } from './activities/webhook-check.activity';

/**
 * Starts a webhook check for every connection that has a Webhook side and no recorded target, so a deploy that
 * adds the check (or a project upgraded from one shared mode) registers its hooks without a user action. Idempotent
 * and safe from several replicas: a check that already runs (workflow id per connection) is left alone. Lists the orgs
 * as the gate restore does, and each org's connections under `withOrg`.
 */
export async function ensureWebhookChecks(client: Client, db: Db, sources?: WebhookCheckSources): Promise<void> {
  await startWebhookChecks(client.workflow, db, sources);
}
