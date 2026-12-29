import type { ConnectionHealth, ProviderDto } from '@agentdesk/contracts';
import { connectCallbackUrl, fillGuide } from './guide';
import type { InstalledProvider, ProviderRegistry } from './registry';

/** The API shape of an installed provider. Copies only the data fields, never the runtime or secret shapes. */
export function toProviderDto(p: InstalledProvider, opts?: { publicOrigin?: string }): ProviderDto {
  const m = p.manifest;
  const publicOrigin = opts?.publicOrigin;
  const origin = originOf(publicOrigin);
  const filled = (guide: string | undefined) =>
    guide !== undefined && publicOrigin ? { guide: fillGuide(guide, publicOrigin) } : {};
  return {
    id: m.id,
    displayName: m.displayName,
    logo: m.logo === null ? null : { viewBox: m.logo.viewBox, paths: [...m.logo.paths] },
    changeRequestLabel: m.changeRequestLabel,
    capabilities: { ...p.capabilities },
    connect: m.connect.map((c) => {
      if (c.kind === 'form') {
        const fields = c.fields.map((f) => ({ ...f }));
        // The allowed origin is the one the desk serves; the plugin only says how to describe it.
        return c.origin && origin !== null
          ? { ...c, ...filled(c.guide), fields, origin: { ...c.origin, value: origin } }
          : { ...c, ...filled(c.guide), fields };
      }
      // A redirect method carries the fields the person fills in before the redirect.
      const { callback, setup, ...rest } = c;
      return {
        ...rest,
        ...filled(c.guide),
        ...(setup ? { setup: setup.map((f) => ({ ...f })) } : {}),
        ...(callback && publicOrigin
          ? {
              callback: {
                label: callback.label,
                value: connectCallbackUrl(publicOrigin, m.id),
                help: callback.help,
              },
            }
          : {}),
      };
    }),
    intake: [...m.intake],
    webhookSetup: m.webhookSetup
      ? {
          values: m.webhookSetup.values.map((v) => ({ ...v })),
          steps: [...(m.webhookSetup.steps ?? [])],
          usesSecret: m.webhookSetup.usesSecret,
          ...(m.webhookSetup.issuedSecret ? { issuedSecret: { ...m.webhookSetup.issuedSecret } } : {}),
          ...(m.webhookSetup.managed
            ? {
                managed: {
                  listensFor: m.webhookSetup.managed.listensFor,
                  ...(m.webhookSetup.managed.messages ? { messages: { ...m.webhookSetup.managed.messages } } : {}),
                },
              }
            : {}),
        }
      : null,
    webhookTip: m.webhookTip ?? null,
    docsUrl: m.docsUrl ?? null,
  };
}

/** Scheme, host and port of a public address, no path; null when it is absent or not a URL. */
function originOf(publicOrigin: string | undefined): string | null {
  if (!publicOrigin) return null;
  try {
    return new URL(publicOrigin).origin;
  } catch {
    return null;
  }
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
