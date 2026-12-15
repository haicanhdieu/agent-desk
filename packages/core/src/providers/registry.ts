import {
  CONTRACT_VERSION,
  agentPluginId,
  capabilityPluginIds,
  type AgentPackage,
  type PluginDeps,
  type ProviderManifest,
  type ProviderPackage,
  type ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import { isBlockedIp } from '@agentdesk/contracts';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { parsePluginConfig, type Config } from '../config';
import type { Clock } from '../clock';
import { setSecretShapes } from '../redact';
import { createGuardedAgent, GuardedHttpError } from '../net/guarded-http';
import { assertKnownPluginIds } from '../plugins/ids';
import { BUILTIN_AGENT_PACKAGES, BUILTIN_PROVIDER_PACKAGES } from './builtin';

export interface InstalledProvider {
  manifest: ProviderManifest;
  /**
   * `code` and `board` are on when that capability's plugin id is enabled; `directory` follows the manifest
   * of an installed provider.
   */
  capabilities: { code: boolean; board: boolean; directory: boolean };
  /** The plugin's runtime, created on the first call and kept. */
  runtime(): ProviderRuntime;
}

export interface ProviderRegistry {
  get(id: string): InstalledProvider | null;
  list(): InstalledProvider[];
}

const major = (v: string): string => v.split('.')[0] ?? '';

export function createProviderRegistry(i: {
  enabled: readonly string[];
  packages: readonly ProviderPackage[];
  deps: (m: ProviderManifest) => PluginDeps;
  log: { warn(f: object, m: string): void };
  /** Plugin ids of the agent namespace: they share the `PROVIDER_PLUGINS` list and are not this registry's to judge. */
  agentIds?: readonly string[];
}): ProviderRegistry {
  const enabled = new Set(i.enabled);
  const known = new Set([...i.packages.flatMap((p) => capabilityPluginIds(p.manifest)), ...(i.agentIds ?? [])]);
  const unknown = i.enabled.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`PROVIDER_PLUGINS names unknown plugin ids: ${unknown.join(', ')}`);

  const installed = new Map<string, InstalledProvider>();
  for (const pkg of i.packages) {
    const { manifest } = pkg;
    const code = manifest.offers.code && enabled.has(`${manifest.id}-code`);
    const board = manifest.offers.board && enabled.has(`${manifest.id}-board`);
    if (!code && !board) continue;
    if (major(manifest.contractVersion) !== major(CONTRACT_VERSION)) {
      i.log.warn(
        { provider: manifest.id, contractVersion: manifest.contractVersion, supported: CONTRACT_VERSION },
        'provider plugin left out: unsupported contract version',
      );
      continue;
    }
    let runtime: ProviderRuntime | null = null;
    installed.set(manifest.id, {
      manifest,
      capabilities: { code, board, directory: manifest.offers.directory === true },
      runtime: () => (runtime ??= pkg.create(i.deps(manifest))),
    });
  }
  setSecretShapes([...installed.values()].flatMap((p) => p.manifest.secretShapes));

  return {
    get: (id) => installed.get(id) ?? null,
    list: () => [...installed.values()],
  };
}

const MAX_PLUGIN_REDIRECTS = 5;

const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

/** A copy of `headers` (a plain object, an array of pairs or a `Headers`) without the credential headers. */
function withoutCredentialHeaders(headers: NonNullable<RequestInit['headers']>): Headers {
  const out = new Headers(headers);
  for (const name of CREDENTIAL_HEADERS) out.delete(name);
  return out;
}

function assertPublicTarget(url: URL): void {
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  const web = url.protocol === 'https:' || url.protocol === 'http:';
  if (!web || host === '' || host === 'localhost' || host.endsWith('.localhost') || isBlockedIp(host)) {
    throw new GuardedHttpError('blocked_address');
  }
}

/**
 * The `fetch` handed to plugins. Refuses a request whose host is localhost or an IP literal that is private,
 * loopback, link-local or otherwise not public, and a name that resolves to such an address when it connects.
 * Redirects are followed by hand so every hop is checked. `dispatcher` is a test seam.
 */
export function createGuardedPluginFetch(opts?: { dispatcher?: Dispatcher }): typeof fetch {
  const dispatcher = opts?.dispatcher ?? createGuardedAgent();
  const guarded = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    // A Request would carry its own headers and body, which this loop does not forward: refuse it so the gap is loud.
    if (input instanceof Request)
      throw new Error('guarded plugin fetch does not accept a Request; pass a URL and init');
    let url = new URL(String(input));
    let method = init?.method ?? 'GET';
    let body = init?.body;
    let headers = init?.headers;
    const wantsFollow = (init?.redirect ?? 'follow') === 'follow';
    for (let hop = 0; ; hop++) {
      assertPublicTarget(url);
      // Cast: undici's fetch types and the DOM lib types describe the same call shape.
      const res = (await undiciFetch(url, {
        ...(init as object),
        headers,
        method,
        body: body as undefined,
        redirect: 'manual',
        dispatcher,
      }).catch((err: unknown) => {
        for (let e: unknown = err, i = 0; i < 5 && e instanceof Error; i++, e = e.cause) {
          if (e.name === 'BlockedLookupError') throw new GuardedHttpError('blocked_address');
        }
        throw err;
      })) as unknown as Response;
      const location = res.headers.get('location');
      if (!wantsFollow || res.status < 300 || res.status >= 400 || location === null) return res;
      if (hop >= MAX_PLUGIN_REDIRECTS) throw new GuardedHttpError('redirect');
      await res.body?.cancel();
      const next = new URL(location, url);
      // Like the global fetch, never carry credentials to another origin.
      if (next.origin !== url.origin && headers !== undefined) headers = withoutCredentialHeaders(headers);
      url = next;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
    }
  };
  return guarded as typeof fetch;
}

/**
 * The plugins' settings from `env`, except the fake state dir: the deployment config resolves a relative one against
 * the repo root, so the api and the worker (which run in different folders) share one state dir. The env value is
 * kept when the config has none.
 */
export function resolvePluginConfig(
  config: Partial<Pick<Config, 'FAKE_STATE_DIR'>>,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const fromEnv = parsePluginConfig(env);
  return config.FAKE_STATE_DIR === undefined ? fromEnv : { ...fromEnv, FAKE_STATE_DIR: config.FAKE_STATE_DIR };
}

/** The registry of this deployment: the builtin packages, the plugin ids in `PROVIDER_PLUGINS`, and their config from `env`. */
export function createConfiguredProviderRegistry(
  config: Pick<Config, 'PROVIDER_PLUGINS' | 'PUBLIC_ORIGIN'> & Partial<Pick<Config, 'FAKE_STATE_DIR'>>,
  env: Record<string, string | undefined>,
  clock: Clock,
  log: { warn(f: object, m: string): void },
  /** Test seam: the `fetch` plugins get. Deployments never pass it and get the guarded one. */
  pluginFetch: typeof fetch = createGuardedPluginFetch(),
  /** Test seam: the agent packages of this deployment. */
  agentPackages: readonly AgentPackage[] = BUILTIN_AGENT_PACKAGES,
): ProviderRegistry {
  const pluginConfig = resolvePluginConfig(config, env);
  const agentIds = agentPackages.map((p) => agentPluginId(p.manifest));
  assertKnownPluginIds(
    config.PROVIDER_PLUGINS,
    BUILTIN_PROVIDER_PACKAGES.flatMap((p) => capabilityPluginIds(p.manifest)),
    agentIds,
  );
  return createProviderRegistry({
    enabled: config.PROVIDER_PLUGINS,
    agentIds,
    packages: BUILTIN_PROVIDER_PACKAGES,
    deps: () => ({
      config: pluginConfig,
      fetch: pluginFetch,
      now: () => clock.now(),
      publicOrigin: config.PUBLIC_ORIGIN,
      log: { warn: (f, m) => log.warn(f, m) },
    }),
    log,
  });
}
