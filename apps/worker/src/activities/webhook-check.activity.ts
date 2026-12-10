import { ApplicationFailure } from '@temporalio/activity';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { and, eq } from 'drizzle-orm';
import {
  ConnectionUnavailableError,
  TASK_QUEUE,
  WORKFLOW,
  registerWebhookPath,
  webhookCheckWorkflowId,
  webhookFactsOf,
} from '@agentdesk/core';
import type { Clock, PluginHost, ProviderRegistry } from '@agentdesk/core';
import { connections, organization, projects, webhookTargets, withOrg, type Db } from '@agentdesk/db';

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

export interface WebhookCheckActivities {
  /** Paths of the connection a Webhook side uses that have no `webhook_targets` row yet, sorted. */
  listUncheckedWebhookPaths(i: WebhookCheckInput): Promise<string[]>;
  /** Registers the hook for one path and records the outcome; provider failures are results, not errors. */
  registerWebhookPathActivity(i: WebhookCheckInput & { path: string }): Promise<WebhookCheckResult>;
  listConnectionsNeedingCheck(i: { orgId: string }): Promise<string[]>;
  /** Starts a check for every connection that still needs one; returns how many were started. */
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

/**
 * The unchecked paths per connection of one org (only `onlyConnectionId` when given). A path is used by a side whose
 * mode is Webhook: the board side's `board_path` (the repository path while that is empty) on its board connection,
 * the code side's `repo_path` on its code connection. A connection with an account-scope row (path '') is checked
 * for every path. One `withOrg` read, so another org's projects and rows are never seen.
 */
async function uncheckedPaths(
  d: WebhookCheckLists,
  orgId: string,
  onlyConnectionId?: string,
): Promise<Map<string, string[]>> {
  const { projectRows, connectionRows, targetRows } = await withOrg(d.db, orgId, async (tx) => ({
    projectRows: await tx
      .select({
        repoPath: projects.repoPath,
        boardPath: projects.boardPath,
        codeConnectionId: projects.codeConnectionId,
        boardConnectionId: projects.boardConnectionId,
        triggerMode: projects.triggerMode,
        codeTriggerMode: projects.codeTriggerMode,
      })
      .from(projects)
      .where(eq(projects.orgId, orgId)),
    connectionRows: await tx
      .select({
        id: connections.id,
        provider: connections.provider,
        config: connections.config,
        webhookReason: connections.webhookReason,
      })
      .from(connections)
      .where(
        onlyConnectionId
          ? and(eq(connections.orgId, orgId), eq(connections.id, onlyConnectionId))
          : eq(connections.orgId, orgId),
      ),
    targetRows: await tx
      .select({
        connectionId: webhookTargets.connectionId,
        path: webhookTargets.path,
        status: webhookTargets.status,
        reason: webhookTargets.reason,
      })
      .from(webhookTargets)
      .where(
        onlyConnectionId
          ? and(eq(webhookTargets.orgId, orgId), eq(webhookTargets.connectionId, onlyConnectionId))
          : eq(webhookTargets.orgId, orgId),
      ),
  }));
  // Only a connection whose hooks are registered per target needs a check, and one the provider refused for the whole
  // connection (webhook_reason) is not asked again until it is reconnected. An app-level hook is the app's own.
  const checkable = new Set(
    connectionRows
      .filter(
        (c) => c.webhookReason === null && webhookFactsOf(c, d.registry.get(c.provider)).delivery === 'per_target',
      )
      .map((c) => c.id),
  );
  const wanted = new Map<string, Set<string>>();
  const want = (connectionId: string | null, path: string): void => {
    // A side that is not set (no connection) has no hook to check.
    if (connectionId === null) return;
    if (onlyConnectionId && connectionId !== onlyConnectionId) return;
    if (!checkable.has(connectionId)) return;
    wanted.set(connectionId, (wanted.get(connectionId) ?? new Set()).add(path));
  };
  for (const p of projectRows) {
    if (p.triggerMode === 'webhook') want(p.boardConnectionId, p.boardPath || p.repoPath);
    if (p.codeTriggerMode === 'webhook') want(p.codeConnectionId, p.repoPath);
  }
  // A row that failed on a rate limit or an outage has not been checked: it is listed again (BR-41). The list is
  // read once per boot or per connection check, so a relisted row cannot loop inside one run. Other refusals stay
  // until Register again or a reconnect.
  const checked = new Map<string, Set<string>>();
  for (const t of targetRows) {
    if (t.status === 'failed' && (t.reason === 'rate_limited' || t.reason === 'unavailable')) continue;
    checked.set(t.connectionId, (checked.get(t.connectionId) ?? new Set()).add(t.path));
  }
  const out = new Map<string, string[]>();
  for (const [connectionId, paths] of wanted) {
    const done = checked.get(connectionId);
    if (done?.has('')) continue;
    const open = [...paths].filter((p) => !done?.has(p)).sort();
    if (open.length > 0) out.set(connectionId, open);
  }
  return out;
}

export async function listUncheckedWebhookPaths(d: WebhookCheckLists, i: WebhookCheckInput): Promise<string[]> {
  return (await uncheckedPaths(d, i.orgId, i.connectionId)).get(i.connectionId) ?? [];
}

export async function listConnectionsNeedingCheck(d: WebhookCheckLists, i: { orgId: string }): Promise<string[]> {
  return [...(await uncheckedPaths(d, i.orgId)).keys()].sort();
}

export async function registerWebhookPathActivity(
  deps: WebhookCheckDeps,
  i: WebhookCheckInput & { path: string },
): Promise<WebhookCheckResult> {
  try {
    const out = await registerWebhookPath(deps, i);
    return {
      status: out.status,
      reason: out.reason,
      ...(out.retryAfterSeconds !== undefined ? { retryAfterSeconds: out.retryAfterSeconds } : {}),
    };
  } catch (err) {
    // A connection that is gone or not in this org will not come back by retrying.
    if (err instanceof ConnectionUnavailableError) {
      throw ApplicationFailure.nonRetryable('webhook check: the connection is not available', 'ConnectionUnavailable');
    }
    throw err;
  }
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
