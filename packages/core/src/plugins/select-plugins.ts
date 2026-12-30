// TS twin of plugins/claude-agent/runner/select-plugins.mjs: the plugins panel previews exactly what the runner will install.
// Both are pinned by the shared fixture plugins/claude-agent/runner/test/fixtures/plugin-selection.json; change them together.
//
// The settings text is repo content, so it is untrusted: it is only parsed as JSON, never evaluated or interpolated.
import type { AgentManifest } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const ID_PART = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface PluginSelection {
  install: { plugin: string; store: string }[];
}

const Settings = z.object({ enabledPlugins: z.record(z.string(), z.unknown()) });

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Chooses the plugins to install from a repo's `.claude/settings.json` text. Only `enabledPlugins` entries set to
 * `true` count, from any marketplace. Unparseable or unexpected text selects nothing. Sorted by store, then plugin.
 */
export function selectPlugins(settingsText: string | null): PluginSelection {
  const result: PluginSelection = { install: [] };
  if (settingsText === null) return result;
  let json: unknown;
  try {
    json = JSON.parse(settingsText);
  } catch {
    return result;
  }
  const settings = Settings.safeParse(json);
  if (!settings.success) return result;

  for (const [id, enabled] of Object.entries(settings.data.enabledPlugins)) {
    if (enabled !== true) continue;
    const parts = id.split('@');
    const [plugin, store] = parts;
    if (parts.length !== 2 || plugin === undefined || store === undefined) continue;
    if (!ID_PART.test(plugin) || !ID_PART.test(store)) continue;
    result.install.push({ plugin, store });
  }
  result.install.sort((a, b) => compare(a.store, b.store) || compare(a.plugin, b.plugin));
  return result;
}

export interface AgentPluginStores {
  agentId: string;
  /** The repo file the agent keeps its plugin settings in (`enabledPlugins` lives there). */
  settingsPath: string;
}

/** The agents whose plugin settings the host can preview: those whose manifest names a `settingsPath`. */
export function agentPluginStores(
  manifests: readonly Pick<AgentManifest, 'id' | 'agentPlugins'>[],
): AgentPluginStores[] {
  return manifests.flatMap((m) => {
    const settingsPath = m.agentPlugins?.settingsPath;
    return settingsPath === undefined ? [] : [{ agentId: m.id, settingsPath }];
  });
}

export interface AgentConfigFiles {
  agentId: string;
  /** The repo files a run of this agent reads its plugins from. */
  configPaths: string[];
}

/** The plugin config files each agent manifest declares; an agent with no CLI plugins is left out. */
export function agentConfigFiles(manifests: readonly Pick<AgentManifest, 'id' | 'agentPlugins'>[]): AgentConfigFiles[] {
  return manifests.flatMap((m) => {
    const { settingsPath, configPaths } = m.agentPlugins ?? {};
    // A manifest built before `configPaths` names only its settings file.
    const paths = configPaths ?? (settingsPath === undefined ? undefined : [settingsPath]);
    return paths === undefined ? [] : [{ agentId: m.id, configPaths: paths }];
  });
}
