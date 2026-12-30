// What agent manifests declare about plugin config. Reading a config file is the agent package's job (`previewPlugins`).
import type { AgentManifest } from '@agentdesk/plugin-sdk';

// An app may not import the plugin SDK, so the preview's types reach it from here.
export type { PluginConfigFile, PluginPreview } from '@agentdesk/plugin-sdk';

export interface AgentPluginStores {
  agentId: string;
  /** The repo file the agent keeps its plugin settings in (`enabledPlugins` lives there). */
  settingsPath: string;
}

/** The agents whose plugin settings the host can preview: those whose manifest declares `agentPlugins`. */
export function agentPluginStores(
  manifests: readonly Pick<AgentManifest, 'id' | 'agentPlugins'>[],
): AgentPluginStores[] {
  return manifests.flatMap((m) =>
    m.agentPlugins ? [{ agentId: m.id, settingsPath: m.agentPlugins.settingsPath }] : [],
  );
}

export interface AgentConfigFiles {
  agentId: string;
  /** The repo files a run of this agent reads its plugins from. */
  configPaths: string[];
}

/** The plugin config files each agent manifest declares; an agent that names none is left out. */
export function agentConfigFiles(
  manifests: readonly Pick<AgentManifest, 'id' | 'agentPlugins' | 'pluginConfigPaths'>[],
): AgentConfigFiles[] {
  return manifests.flatMap((m) => {
    // A manifest built before `pluginConfigPaths` names only its settings file.
    const configPaths = m.pluginConfigPaths ?? (m.agentPlugins ? [m.agentPlugins.settingsPath] : undefined);
    return configPaths ? [{ agentId: m.id, configPaths }] : [];
  });
}
