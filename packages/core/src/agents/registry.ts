import { CONTRACT_VERSION, agentPluginId, type AgentManifest, type AgentPackage } from '@agentdesk/plugin-sdk';
import { setSecretShapes } from '../redact';

const major = (v: string): string => v.split('.')[0] ?? '';

/** The manifest fields the host reads about an installed agent. */
export type AgentHostInfo = Pick<
  AgentManifest,
  'id' | 'skillFolder' | 'reservedEnvPrefixes' | 'terminal' | 'agentPlugins'
>;

export interface AgentRegistry {
  get(id: string): AgentPackage | undefined;
  list(): AgentPackage[];
  /** `skillFolder`, `reservedEnvPrefixes`, `terminal` and `agentPlugins` of one installed agent. */
  info(id: string): AgentHostInfo | undefined;
  /** The distinct skill folders of the installed agents, in install order. */
  skillFolders(): string[];
  /** The distinct reserved env prefixes of the installed agents, in install order. */
  reservedEnvPrefixes(): string[];
}

/**
 * The agent packages the operator installed (`PROVIDER_PLUGINS` names agent ids next to connector ids). A package of
 * another contract major is left out with a warning, like the provider registry. Whether an installed agent is
 * enabled for an org is `PluginAvailability`'s question, not the registry's.
 */
export function createAgentRegistry(i: {
  enabled: readonly string[];
  packages: readonly AgentPackage[];
  log: { warn(f: object, m: string): void };
}): AgentRegistry {
  const enabled = new Set(i.enabled);
  const installed = new Map<string, AgentPackage>();
  for (const pkg of i.packages) {
    const { manifest } = pkg;
    if (!enabled.has(agentPluginId(manifest))) continue;
    if (major(manifest.contractVersion) !== major(CONTRACT_VERSION)) {
      i.log.warn(
        { agent: manifest.id, contractVersion: manifest.contractVersion, supported: CONTRACT_VERSION },
        'agent plugin left out: unsupported contract version',
      );
      continue;
    }
    installed.set(manifest.id, pkg);
  }
  if (i.enabled.length > 0 && installed.size === 0) {
    i.log.warn(
      { enabled: [...i.enabled] },
      'no agent plugin installed (none is named in PROVIDER_PLUGINS, or each was left out above): every run will fail with plugin_disabled',
    );
  }
  const manifests = (): AgentManifest[] => [...installed.values()].map((p) => p.manifest);
  setSecretShapes(
    manifests().flatMap((m) => m.secretShapes),
    'agents',
  );
  return {
    get: (id) => installed.get(id),
    list: () => [...installed.values()],
    info: (id) => {
      const m = installed.get(id)?.manifest;
      if (m === undefined) return undefined;
      return {
        id: m.id,
        skillFolder: m.skillFolder,
        reservedEnvPrefixes: m.reservedEnvPrefixes,
        terminal: m.terminal,
        agentPlugins: m.agentPlugins,
      };
    },
    skillFolders: () => [...new Set(manifests().map((m) => m.skillFolder))],
    reservedEnvPrefixes: () => [...new Set(manifests().flatMap((m) => m.reservedEnvPrefixes))],
  };
}
