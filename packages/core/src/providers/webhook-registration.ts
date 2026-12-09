import { and, eq } from 'drizzle-orm';
import type { WebhookReason } from '@agentdesk/contracts';
import { connections, webhookTargets, withOrg, type Db } from '@agentdesk/db';
import { WebhookTargetResultSchema, type WebhookTargetResult } from '@agentdesk/plugin-sdk';
import {
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  SkillConflictError,
  SkillNotFoundError,
} from '../adapters/types';
import type { Clock } from '../clock';
import { ConnectionUnavailableError } from './errors';
import type { BoundConnection, PluginHost } from './host';
import { webhookFactsOf } from './trigger-modes';

export type WebhookRegistrationOutcome = {
  status: 'registered' | 'failed' | 'skipped';
  reason: WebhookReason | null;
  scope: 'target' | 'account' | 'connection';
  /** Seconds until a rate limit lifts, when the provider said so. */
  retryAfterSeconds?: number;
};

/** The reason code for a failed plugin call; never the provider's own text. */
function failureOf(e: unknown): { reason: WebhookReason; retryAfter?: string } {
  if (e instanceof ProviderReauthRequiredError) return { reason: 'reauth' };
  if (e instanceof ProviderUnavailableError) {
    return e.rateLimited
      ? { reason: 'rate_limited', ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) }
      : { reason: 'unavailable' };
  }
  if (e instanceof SkillNotFoundError) return { reason: 'not_found' };
  if (e instanceof SkillConflictError) return { reason: 'conflict' };
  return { reason: 'unavailable' };
}

async function callPlugin(
  d: { host: PluginHost },
  bound: BoundConnection,
  i: { orgId: string; connectionId: string; path: string; url: string },
): Promise<{ result: WebhookTargetResult } | { error: unknown } | { noSecret: true }> {
  const secret = await d.host.webhookSecret(i.orgId, i.connectionId);
  if (secret === null) return { noSecret: true };
  try {
    const raw: unknown = await bound.registerWebhookTarget({ url: i.url, secret, path: i.path });
    // A plugin is third-party code: its answer is parsed here, so free text never reaches the `reason` column.
    const parsed = WebhookTargetResultSchema.safeParse(raw);
    if (!parsed.success) return { error: new Error('webhook registration result is invalid') };
    return { result: parsed.data };
  } catch (e) {
    if (e instanceof ConnectionUnavailableError) throw e;
    return { error: e };
  }
}

/**
 * Registers the delivery hook for one repository or board path with one plugin call, then records the outcome
 * under `withOrg`: a row per path (account scope: path ''), or `connections.webhook_reason` for a connection-wide
 * skip. Provider outcomes never throw; a connection that is not in the org throws `ConnectionUnavailableError`.
 * Only reason codes are stored and logged (rule 5).
 */
export async function registerWebhookPath(
  d: { db: Db; host: PluginHost; publicOrigin: string; clock: Clock; log: { info(f: object, m: string): void } },
  i: { orgId: string; connectionId: string; path: string },
): Promise<WebhookRegistrationOutcome> {
  // Binding reads the credential and may refresh it, so a revoked or rate-limited provider fails here, not in the call.
  let bound: Awaited<ReturnType<PluginHost['load']>>;
  let loadError: unknown;
  try {
    bound = await d.host.load(i.orgId, i.connectionId);
  } catch (e) {
    if (!(e instanceof ProviderReauthRequiredError || e instanceof ProviderUnavailableError)) throw e;
    bound = null;
    loadError = e;
  }
  if (!bound && loadError === undefined) {
    throw new ConnectionUnavailableError('the connection is not in this organization');
  }
  // An app-level connection (or one with no per-target delivery) has no hook of its own to register: no plugin call, no row.
  if (bound?.provider) {
    const { delivery } = webhookFactsOf({ config: bound.row.config, webhookReason: null }, bound.provider);
    if (delivery !== 'per_target') return { status: 'skipped', reason: null, scope: 'connection' };
  }
  const provider = bound?.row.provider ?? 'unknown';
  const url = `${d.publicOrigin}/webhooks/${encodeURIComponent(provider)}/${i.orgId}/${i.connectionId}`;
  const called = bound ? await callPlugin(d, bound, { ...i, url }) : { error: loadError };

  let outcome: WebhookRegistrationOutcome;
  if ('noSecret' in called) {
    // Without the connection's webhook secret no hook can be registered; reconnecting issues a new one.
    outcome = { status: 'skipped', reason: 'secret_missing', scope: 'connection' };
  } else if ('error' in called) {
    const f = failureOf(called.error);
    outcome = { status: 'failed', reason: f.reason, scope: 'target' };
    const seconds = f.retryAfter ? Math.ceil((Date.parse(f.retryAfter) - d.clock.now().getTime()) / 1000) : NaN;
    if (Number.isFinite(seconds)) outcome.retryAfterSeconds = Math.max(0, seconds);
  } else if (called.result.status === 'registered') {
    outcome = { status: 'registered', reason: null, scope: called.result.scope };
  } else {
    outcome = { status: 'skipped', reason: called.result.reason, scope: called.result.scope };
  }

  await withOrg(d.db, i.orgId, async (tx) => {
    if (outcome.scope === 'connection') {
      await tx
        .update(connections)
        .set({ webhookReason: outcome.reason })
        .where(and(eq(connections.id, i.connectionId), eq(connections.orgId, i.orgId)));
      return;
    }
    const row = {
      orgId: i.orgId,
      connectionId: i.connectionId,
      path: outcome.scope === 'account' ? '' : i.path,
      status: outcome.status,
      reason: outcome.reason,
      checkedAt: d.clock.now(),
    };
    await tx
      .insert(webhookTargets)
      .values(row)
      .onConflictDoUpdate({
        target: [webhookTargets.connectionId, webhookTargets.path],
        set: { status: row.status, reason: row.reason, checkedAt: row.checkedAt },
      });
  });

  d.log.info(
    {
      provider,
      connectionId: i.connectionId,
      status: outcome.status,
      reason: outcome.reason,
      scope: outcome.scope,
    },
    'webhook registration',
  );
  return outcome;
}
