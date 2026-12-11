import type { ConnectionHealth, ProviderDto } from '@agentdesk/contracts';
import type { InstalledProvider, ProviderRegistry } from './registry';

/** The API shape of an installed provider. Copies only the data fields, never the runtime or secret shapes. */
export function toProviderDto(p: InstalledProvider): ProviderDto {
  const m = p.manifest;
  return {
    id: m.id,
    displayName: m.displayName,
    logo: m.logo === null ? null : { viewBox: m.logo.viewBox, paths: [...m.logo.paths] },
    changeRequestLabel: m.changeRequestLabel,
    capabilities: { ...p.capabilities },
    connect: m.connect.map((c) => {
      if (c.kind === 'form') return { ...c, fields: c.fields.map((f) => ({ ...f })) };
      // A redirect method carries the fields the person fills in before the redirect.
      return c.setup ? { ...c, setup: c.setup.map((f) => ({ ...f })) } : { ...c };
    }),
    intake: [...m.intake],
    webhookSetup: m.webhookSetup
      ? {
          values: m.webhookSetup.values.map((v) => ({ ...v })),
          steps: [...(m.webhookSetup.steps ?? [])],
          usesSecret: m.webhookSetup.usesSecret,
        }
      : null,
    webhookTip: m.webhookTip ?? null,
    docsUrl: m.docsUrl ?? null,
  };
}

/**
 * What a person sees for a connection: `unavailable` when no installed plugin serves it (or a capability it uses),
 * `needs_reconnect` when it is suspended or revoked, else `working`.
 */
export function connectionHealth(
  row: { provider: string; status: string; capabilities: { code: boolean; board: boolean } },
  registry: ProviderRegistry,
): ConnectionHealth {
  const provider = registry.get(row.provider);
  if (!provider) return 'unavailable';
  if (
    (row.capabilities.code && !provider.capabilities.code) ||
    (row.capabilities.board && !provider.capabilities.board)
  ) {
    return 'unavailable';
  }
  return row.status === 'suspended' || row.status === 'revoked' ? 'needs_reconnect' : 'working';
}
