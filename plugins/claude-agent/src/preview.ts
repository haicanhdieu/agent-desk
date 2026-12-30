// TS twin of plugins/claude-agent/runner/select-plugins.mjs: the plugins panel previews exactly what the runner will install.
// Both are pinned by the shared fixture plugins/claude-agent/runner/test/fixtures/plugin-selection.json; change them together.
//
// The settings text is repo content, so it is untrusted: it is only parsed as JSON, never evaluated or interpolated.
import type { PluginConfigFile, PluginPreview } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

const ID_PART = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const Settings = z.object({ enabledPlugins: z.record(z.string(), z.unknown()) });

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The plugins a run installs from the repo's `.claude/settings.json`. Only `enabledPlugins` entries set to `true`
 * count, from any marketplace. Text that is not JSON is unreadable; JSON of another shape selects nothing. Sorted by
 * store, then plugin.
 */
export function previewClaudePlugins(files: readonly PluginConfigFile[]): PluginPreview {
  const preview: PluginPreview = { plugins: [], unreadable: false };
  const [file] = files;
  if (file === undefined) return preview;
  let json: unknown;
  try {
    json = JSON.parse(file.text);
  } catch {
    return { plugins: [], unreadable: true };
  }
  const settings = Settings.safeParse(json);
  if (!settings.success) return preview;

  for (const [id, enabled] of Object.entries(settings.data.enabledPlugins)) {
    if (enabled !== true) continue;
    const parts = id.split('@');
    const [name, store] = parts;
    if (parts.length !== 2 || name === undefined || store === undefined) continue;
    if (!ID_PART.test(name) || !ID_PART.test(store)) continue;
    preview.plugins.push({ id, name, store });
  }
  preview.plugins.sort((a, b) => compare(a.store, b.store) || compare(a.name, b.name));
  return preview;
}
