// TS twin of plugins/codex-agent/runner/select-plugins.mjs: the plugins panel previews what the runner will install.
// The runner gets the config as Codex reads it; the API has no Codex, so it reads the TOML itself. Both are pinned by the
// shared fixture plugins/codex-agent/runner/test/fixtures/plugin-selection.json; change them together.
//
// The config text is repo content, so it is untrusted: it is only parsed, never evaluated or interpolated.
import type { PluginConfigFile, PluginPreview } from '@agentdesk/plugin-sdk';
import { parseToml, type TomlTable } from './toml';

const ID_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The plugins a run installs from the repo's `.codex/config.toml`: every `plugins` table that is not `enabled = false`,
 * sorted by id as the runner does. An id the runner would refuse is left out.
 */
export function previewCodexPlugins(files: readonly PluginConfigFile[]): PluginPreview {
  const preview: PluginPreview = { plugins: [], unreadable: false };
  const [file] = files;
  if (file === undefined) return preview;
  let config: TomlTable;
  try {
    config = parseToml(file.text);
  } catch {
    return { plugins: [], unreadable: true };
  }
  const plugins = config.get('plugins');
  if (plugins === undefined) return preview;
  if (!(plugins instanceof Map)) return { plugins: [], unreadable: true };

  for (const [id, entry] of [...plugins].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const enabled = entry instanceof Map ? entry.get('enabled') : null;
    if (enabled === false) continue;
    if (enabled !== undefined && enabled !== true) {
      preview.unreadable = true;
      continue;
    }
    const parts = id.split('@');
    const [name, store] = parts;
    if (parts.length !== 2 || name === undefined || store === undefined) continue;
    if (ID_PART.test(name) && ID_PART.test(store)) preview.plugins.push({ id, name, store });
  }
  return preview;
}
