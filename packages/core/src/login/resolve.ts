import type { LoginDescriptor, LoginProfile, PluginFetch } from '@agentdesk/plugin-sdk';
import type { LoginRegistry } from './registry';

export interface LoginMethodRow {
  id: string;
  pluginId: string;
  slug: string;
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
}

export interface ResolvedLoginMethod {
  id: string;
  slug: string;
  name: string;
  pluginId: string;
  logo: string;
  clientId: string;
  clientSecret: string;
  descriptor: LoginDescriptor;
  profile(tokens: { accessToken: string; idToken?: string }): Promise<LoginProfile>;
}

export type LoginSkipReason = 'unknown-plugin' | 'invalid-config' | 'missing-secret';

export class LoginRuleError extends Error {
  constructor(readonly code: 'slug-takeover' | 'last-enabled') {
    super(code);
    this.name = 'LoginRuleError';
  }
}

/**
 * Turns the stored enabled rows into usable methods. A row that cannot be used is left out and reported by
 * slug and reason only, never with its config or secret values.
 */
export async function resolveLoginMethods(input: {
  registry: LoginRegistry;
  rows: readonly LoginMethodRow[];
  readSecrets(rowId: string): Promise<Record<string, string> | undefined>;
  fetch: PluginFetch;
  log(reason: { slug: string; reason: LoginSkipReason }): void;
}): Promise<ResolvedLoginMethod[]> {
  const out: ResolvedLoginMethod[] = [];
  for (const row of input.rows) {
    if (!row.enabled) continue;
    const skip = (reason: LoginSkipReason): void => input.log({ slug: row.slug, reason });
    const pkg = input.registry.get(row.pluginId);
    if (!pkg) {
      skip('unknown-plugin');
      continue;
    }
    const parsed = pkg.config.safeParse(row.config);
    if (!parsed.success) {
      skip('invalid-config');
      continue;
    }
    const config = parsed.data;
    const clientId = config['clientId'];
    const clientSecret = (await input.readSecrets(row.id))?.['clientSecret'];
    if (clientId === undefined || clientId === '') {
      skip('invalid-config');
      continue;
    }
    if (clientSecret === undefined || clientSecret === '') {
      skip('missing-secret');
      continue;
    }
    const runtime = pkg.create({ fetch: input.fetch });
    out.push({
      id: row.id,
      slug: row.slug,
      name: row.name,
      pluginId: row.pluginId,
      logo: pkg.manifest.logo,
      clientId,
      clientSecret,
      descriptor: runtime.describe(config),
      profile: (tokens) => runtime.profile({ tokens, fetch: input.fetch, config }),
    });
  }
  return out;
}

/** A slug is the plugin id or the plugin id plus a `-suffix`, so one plugin cannot take over another's sign-in path. */
export function assertSlugForPlugin(pluginId: string, slug: string): void {
  if (slug === pluginId || slug.startsWith(`${pluginId}-`)) return;
  throw new LoginRuleError('slug-takeover');
}

/** True when the change would leave no enabled login method. */
export function wouldLeaveNoEnabled(
  rows: readonly { id: string; enabled: boolean }[],
  change: { id: string; kind: 'disable' | 'delete' },
): boolean {
  return !rows.some((r) => r.enabled && r.id !== change.id);
}
