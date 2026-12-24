// Chooses which Claude Code plugins to install in the runner, from the repo's .claude/settings.json.
// Plain ESM with no dependencies: it runs inside the runner image before the agent starts.
//
// The settings text is untrusted. It is only parsed as JSON, never evaluated or interpolated. Every id part must
// match ID_PART or it is dropped silently. A plugin from any marketplace is selected; a source is given only for the
// marketplaces the runner knows itself, never one the repo's `extraKnownMarketplaces` names.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ID_PART = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Marketplaces the runner registers itself (name to source). anthropic-plugin-directory is built in to the CLI.
const KNOWN_SOURCES = new Map([['claude-plugins-official', 'anthropics/claude-plugins-official']]);

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} a @param {string} b */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {string | null} settingsText
 * @returns {{ install: { plugin: string; store: string; source?: string }[] }}
 */
export function selectPlugins(settingsText) {
  /** @type {{ install: { plugin: string; store: string; source?: string }[] }} */
  const result = { install: [] };
  if (settingsText === null) return result;
  let settings;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    return result;
  }
  if (!isRecord(settings) || !isRecord(settings.enabledPlugins)) return result;

  for (const [id, enabled] of Object.entries(settings.enabledPlugins)) {
    if (enabled !== true) continue;
    const parts = id.split('@');
    if (parts.length !== 2) continue;
    const [plugin, store] = parts;
    if (!ID_PART.test(plugin) || !ID_PART.test(store)) continue;
    const source = KNOWN_SOURCES.get(store);
    result.install.push(source === undefined ? { plugin, store } : { plugin, store, source });
  }
  result.install.sort((a, b) => compare(a.store, b.store) || compare(a.plugin, b.plugin));
  return result;
}

function main() {
  const file = process.argv[2];
  if (!file) return;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const lines = selectPlugins(text).install.map((i) =>
    ['install', i.plugin, i.store, ...(i.source === undefined ? [] : [i.source])].join('\t'),
  );
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
