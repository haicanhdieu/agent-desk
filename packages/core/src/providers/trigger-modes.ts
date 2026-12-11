import type { TriggerMode, WebhookReadyDto } from '@agentdesk/contracts';

/**
 * Pure "ready" rule for a connection's webhook (ADR-0053). No I/O.
 * A connection is ready when its webhook configuration was saved (`configuredAt` is set) and the deployment can
 * take webhooks at all (`available`). Agent Desk registers nothing at any provider, so nothing else counts.
 */
export function webhookReadyOf(facts: { available: boolean; configuredAt: Date | null }): WebhookReadyDto {
  if (!facts.available) return { ready: false, reason: 'deployment_not_ready' };
  if (facts.configuredAt === null) return { ready: false, reason: 'not_configured' };
  return { ready: true, reason: null };
}

/** The modes a side can be saved with: both whenever the plugin takes webhooks, whether or not the connection is ready. */
export function triggerModesOf(i: { intake: readonly TriggerMode[] }): TriggerMode[] {
  return i.intake.includes('webhook') ? ['webhook', 'polling'] : ['polling'];
}
