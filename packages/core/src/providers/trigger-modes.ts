import { WebhookReason, type RegistrationDto, type TriggerMode, type WebhookDelivery } from '@agentdesk/contracts';
import type { WebhookTargetRow } from '@agentdesk/db';
import type { InstalledProvider } from './registry';

/** Pure availability rule for Webhook and Polling per side (spec "Availability rule"). No I/O. */

type TargetOutcome = { status: 'registered' | 'failed' | 'skipped'; reason: WebhookReason | null };

/**
 * How a connection's provider can deliver webhooks, a fact about the connection's plugin and method.
 * `method` is the connect method the connection was made with, or null when it is not known.
 */
export function webhookDeliveryOf(
  provider: InstalledProvider,
  method: { kind: 'redirect' | 'form'; actsAsPerson: boolean } | null,
): WebhookDelivery {
  if (!provider.manifest.intake.includes('webhook') || !method) return 'none';
  const runtime = provider.runtime();
  const registers = Boolean(runtime.connect.registerWebhookTarget ?? runtime.connect.registerWebhook);
  if (registers && (method.kind === 'form' || method.actsAsPerson)) return 'per_target';
  if (method.kind === 'redirect' && !method.actsAsPerson && runtime.webhook?.deploymentReady) return 'app_level';
  return 'none';
}

/** What `ConnectionDto.webhook` says: whether Webhook can be offered on this connection at all. */
export function connectionWebhookOf(i: {
  delivery: WebhookDelivery;
  connectionReason: WebhookReason | null;
  deploymentReady: boolean;
}): { delivery: WebhookDelivery; available: boolean; reason: WebhookReason | null } {
  if (i.delivery === 'app_level') {
    return {
      delivery: i.delivery,
      available: i.deploymentReady,
      reason: i.deploymentReady ? null : 'deployment_not_ready',
    };
  }
  if (i.delivery === 'per_target') {
    return { delivery: i.delivery, available: i.connectionReason === null, reason: i.connectionReason };
  }
  return { delivery: i.delivery, available: false, reason: null };
}

/** The modes a path can be saved with, and the last reason Webhook was refused or failed. */
export function triggerModesOf(i: {
  intake: readonly TriggerMode[];
  delivery: WebhookDelivery;
  deploymentReady: boolean;
  connectionReason: WebhookReason | null;
  target: TargetOutcome | null;
}): { modes: TriggerMode[]; webhookReason: WebhookReason | null } {
  const pollingOnly = (webhookReason: WebhookReason | null) => ({ modes: ['polling' as const], webhookReason });
  if (!i.intake.includes('webhook')) return pollingOnly(null);
  if (i.delivery === 'app_level') {
    return i.deploymentReady
      ? { modes: ['webhook', 'polling'], webhookReason: null }
      : pollingOnly('deployment_not_ready');
  }
  if (i.delivery === 'per_target') {
    if (i.connectionReason !== null) return pollingOnly(i.connectionReason);
    const webhookReason = i.target && i.target.status !== 'registered' ? i.target.reason : null;
    return { modes: ['webhook', 'polling'], webhookReason };
  }
  return pollingOnly(null);
}

/** The registration state shown for one side. */
export function sideRegistrationOf(i: {
  mode: TriggerMode;
  delivery: WebhookDelivery;
  deploymentReady: boolean;
  connectionReason: WebhookReason | null;
  target: WebhookTargetRow | null;
}): RegistrationDto {
  if (i.delivery === 'app_level') {
    return {
      status: 'not_applicable',
      reason: i.deploymentReady ? null : 'deployment_not_ready',
      checkedAt: null,
    };
  }
  if (i.target) {
    return {
      status: toStatus(i.target.status),
      reason: toReason(i.target.reason),
      checkedAt: i.target.checkedAt ? i.target.checkedAt.toISOString() : null,
    };
  }
  // A Polling side registers nothing: there is no row to wait for. A connection-wide skip still
  // carries its reason so the screen can say why Webhook is unavailable.
  if (i.mode !== 'webhook') {
    if (i.delivery === 'per_target' && i.connectionReason !== null) {
      return { status: 'skipped', reason: i.connectionReason, checkedAt: null };
    }
    return { status: 'not_applicable', reason: null, checkedAt: null };
  }
  // The worker only registers per_target connections, so a Webhook side on any other delivery never gets a row.
  if (i.delivery !== 'per_target') {
    return { status: 'skipped', reason: i.connectionReason ?? 'unavailable', checkedAt: null };
  }
  if (i.connectionReason !== null) return { status: 'skipped', reason: i.connectionReason, checkedAt: null };
  return { status: 'pending', reason: null, checkedAt: null };
}

/** True when a saved Webhook side needs the warning and the Switch to polling action. */
export function sideNeedsWarning(r: RegistrationDto, mode: TriggerMode): boolean {
  if (mode !== 'webhook') return false;
  return (
    r.status === 'failed' ||
    r.status === 'skipped' ||
    (r.status === 'not_applicable' && r.reason === 'deployment_not_ready')
  );
}

function toStatus(s: string): 'registered' | 'failed' | 'skipped' {
  // The column is check-constrained to these three values.
  return s === 'registered' || s === 'skipped' ? s : 'failed';
}

function toReason(r: string | null | undefined): WebhookReason | null {
  const parsed = WebhookReason.safeParse(r);
  return parsed.success ? parsed.data : null;
}

/** A stored reason column as a known reason code; anything else is null. */
export function webhookReasonOf(raw: string | null | undefined): WebhookReason | null {
  return toReason(raw);
}

/** A stored `webhook_targets` row as the outcome the availability rule reads. */
export function targetOutcomeOf(row: { status: string; reason: string | null }): TargetOutcome {
  return { status: toStatus(row.status), reason: toReason(row.reason) };
}

/** What decides whether Webhook can be offered on a connection: its plugin, its method and its stored reason. */
export function webhookFactsOf(
  row: { config: Record<string, unknown>; webhookReason: string | null } | null | undefined,
  provider: InstalledProvider | null | undefined,
): { delivery: WebhookDelivery; deploymentReady: boolean; connectionReason: WebhookReason | null } {
  const methodId: unknown = row?.config['method'];
  const method = provider?.manifest.connect.find((m) => m.id === methodId);
  const delivery =
    row && provider
      ? webhookDeliveryOf(provider, method ? { kind: method.kind, actsAsPerson: method.actsAsPerson } : null)
      : 'none';
  return {
    delivery,
    deploymentReady: provider?.runtime().webhook?.deploymentReady?.() ?? false,
    connectionReason: toReason(row?.webhookReason),
  };
}
