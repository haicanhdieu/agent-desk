import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { TASK_QUEUE, WORKFLOW, webhookCheckWorkflowId } from '@agentdesk/core';
import type { Clock, PluginHost, ProviderRegistry } from '@agentdesk/core';
import { organization, type Db } from '@agentdesk/db';

export interface WebhookCheckInput {
  orgId: string;
  connectionId: string;
}

/** What one registration attempt came to: reason codes only, never provider text or a secret (rule 5). */
export interface WebhookCheckResult {
  status: 'registered' | 'failed' | 'skipped';
  reason: string | null;
  /** Seconds until a rate limit lifts, when the provider said so. */
  retryAfterSeconds?: number;
}

/**
 * The webhook check is stopped: webhooks are set up by a person (Configure webhook), never registered for them. The
 * workflow and these activities stay registered so a check already running, or replayed from history, still completes.
 */
export interface WebhookCheckActivities {
  /** Always empty now: no path is checked. */
  listUncheckedWebhookPaths(i: WebhookCheckInput): Promise<string[]>;
  /** Registers nothing; answers `skipped`. */
  registerWebhookPathActivity(i: WebhookCheckInput & { path: string }): Promise<WebhookCheckResult>;
  /** Always empty now: no connection needs a check. */
  listConnectionsNeedingCheck(i: { orgId: string }): Promise<string[]>;
  /** Starts a check for every connection that still needs one (none now); returns how many were started. */
  startLostWebhookChecks(): Promise<number>;
}

/** What listing the unchecked paths reads: the database and the installed plugins (which deliver how). */
export interface WebhookCheckLists {
  db: Db;
  registry: ProviderRegistry;
}

export interface WebhookCheckDeps {
  db: Db;
  host: PluginHost;
  publicOrigin: string;
  clock: Clock;
  log: { info(fields: object, msg: string): void };
}

export async function listUncheckedWebhookPaths(_d: WebhookCheckLists, _i: WebhookCheckInput): Promise<string[]> {
  return [];
}

export async function listConnectionsNeedingCheck(_d: WebhookCheckLists, _i: { orgId: string }): Promise<string[]> {
  return [];
}

export async function registerWebhookPathActivity(
  _deps: WebhookCheckDeps,
  _i: WebhookCheckInput & { path: string },
): Promise<WebhookCheckResult> {
  return { status: 'skipped', reason: null };
}

/** Where the orgs and the connections that need a check come from; the database in production. */
export interface WebhookCheckSources {
  orgIds(db: Db): Promise<string[]>;
  connectionsNeedingCheck(db: Db, orgId: string): Promise<string[]>;
}

export function dbWebhookCheckSources(registry: ProviderRegistry): WebhookCheckSources {
  return {
    orgIds: async (db) => (await db.orm.select({ id: organization.id }).from(organization)).map((r) => r.id),
    connectionsNeedingCheck: (db, orgId) => listConnectionsNeedingCheck({ db, registry }, { orgId }),
  };
}

/** The one call of a Temporal client that starts a check. */
export interface WebhookCheckStarter {
  start(
    workflowType: string,
    options: { taskQueue: string; workflowId: string; args: [WebhookCheckInput] },
  ): Promise<unknown>;
}

/**
 * Starts a `WebhookCheckWorkflow` for every connection with a Webhook path that has no row. A check that already runs
 * (same workflow id) is left alone. Returns how many were started now.
 */
export async function startWebhookChecks(
  starter: WebhookCheckStarter,
  db: Db,
  sources: WebhookCheckSources,
): Promise<number> {
  let started = 0;
  for (const orgId of await sources.orgIds(db)) {
    for (const connectionId of await sources.connectionsNeedingCheck(db, orgId)) {
      try {
        await starter.start(WORKFLOW.webhookCheck, {
          taskQueue: TASK_QUEUE,
          workflowId: webhookCheckWorkflowId(connectionId),
          args: [{ orgId, connectionId }],
        });
        started += 1;
      } catch (err) {
        if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      }
    }
  }
  return started;
}
