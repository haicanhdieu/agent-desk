import {
  CONTRACT_VERSION,
  capabilityPluginIds,
  type PluginDeps,
  type ProviderManifest,
  type ProviderPackage,
  type ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import { parsePluginConfig, type Config } from '../config';
import type { Clock } from '../clock';
import { setSecretShapes } from '../redact';
import { BUILTIN_PROVIDER_PACKAGES } from './builtin';

export interface InstalledProvider {
  manifest: ProviderManifest;
  /**
   * `code` and `board` are on when that capability's plugin id is enabled; `identity` and `directory` follow the
   * manifest of an installed provider.
   */
  capabilities: { code: boolean; board: boolean; identity: boolean; directory: boolean };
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
}): ProviderRegistry {
  const enabled = new Set(i.enabled);
  const known = new Set(i.packages.flatMap((p) => capabilityPluginIds(p.manifest)));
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
      capabilities: { code, board, identity: manifest.offers.identity, directory: manifest.offers.directory === true },
      runtime: () => (runtime ??= pkg.create(i.deps(manifest))),
    });
  }
  setSecretShapes([...installed.values()].flatMap((p) => p.manifest.secretShapes));

  return {
    get: (id) => installed.get(id) ?? null,
    list: () => [...installed.values()],
  };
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
): ProviderRegistry {
  const pluginConfig = resolvePluginConfig(config, env);
  return createProviderRegistry({
    enabled: config.PROVIDER_PLUGINS,
    packages: BUILTIN_PROVIDER_PACKAGES,
    deps: () => ({
      config: pluginConfig,
      fetch: globalThis.fetch,
      now: () => clock.now(),
      publicOrigin: config.PUBLIC_ORIGIN,
      log: { warn: (f, m) => log.warn(f, m) },
    }),
    log,
  });
}
