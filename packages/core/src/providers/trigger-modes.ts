import type { TriggerMode, WebhookReadyDto } from '@agentdesk/contracts';

/** What `webhookAvailableOf` reads of an installed provider (an `InstalledProvider` fits). */
export interface WebhookAvailabilitySource {
  manifest: { intake: readonly string[]; webhookSetup?: unknown };
  runtime(): { webhook?: { deploymentReady?(): boolean } | undefined };
}

/**
 * Whether the deployment can take webhooks for a provider: the plugin takes webhooks, declares how to set one up
 * (without it the Configure webhook dialog has nothing to show) and its deployment check passes.
 */
export function webhookAvailableOf(provider: WebhookAvailabilitySource | null | undefined): boolean {
  if (!provider?.manifest.intake.includes('webhook') || !provider.manifest.webhookSetup) return false;
  return provider.runtime().webhook?.deploymentReady?.() ?? true;
}

/**
 * Pure "ready" rule for a connection's webhook (ADR-0106). No I/O.
 * A connection is ready when its webhook configuration was saved (`configuredAt` is set) and the deployment can
 * take webhooks at all (`available`). Agent Desk registers nothing at any provider, so nothing else counts.
 */
export function webhookReadyOf(facts: { available: boolean; configuredAt: Date | null }): WebhookReadyDto {
  if (!facts.available) return { ready: false, reason: 'deployment_not_ready' };
  if (facts.configuredAt === null) return { ready: false, reason: 'not_configured' };
  return { ready: true, reason: null };
}

/**
 * The modes a side can be saved with: Webhook whenever the plugin takes webhooks (ready connection or not), and always
 * Polling and no automatic trigger.
 */
export function triggerModesOf(i: { intake: readonly TriggerMode[] }): TriggerMode[] {
  return i.intake.includes('webhook') ? ['webhook', 'polling', 'none'] : ['polling', 'none'];
}
