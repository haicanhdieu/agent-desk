import { CONTRACT_VERSION, agentPluginId, type AgentPackage } from '@agentdesk/plugin-sdk';

const major = (v: string): string => v.split('.')[0] ?? '';

export interface AgentRegistry {
  get(id: string): AgentPackage | undefined;
  list(): AgentPackage[];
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
  return {
    get: (id) => installed.get(id),
    list: () => [...installed.values()],
  };
}
