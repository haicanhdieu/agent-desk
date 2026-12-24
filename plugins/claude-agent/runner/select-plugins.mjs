// Chooses which Claude Code plugins to install in the runner, from the repo's .claude/settings.json.
// Plain ESM with no dependencies: it runs inside the runner image before the agent starts.
//
// The settings text is untrusted. It is only parsed as JSON, never evaluated or interpolated. Every id part must
// match ID_PART, else the id is listed in `failed` in a printable form. A plugin from any marketplace is selected. Its source is the runner's own for a
// marketplace the runner knows, else the one the repo's `extraKnownMarketplaces` declares, in the form
// `claude plugin marketplace add` takes. A source it cannot express is left out.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ID_PART = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// Marketplaces the runner knows (name to source). A null source is built in to the CLI, so there is nothing to register.
// The repo cannot redirect either.
const KNOWN_SOURCES = new Map([
  ['claude-plugins-official', 'anthropics/claude-plugins-official'],
  ['anthropic-plugin-directory', null],
]);

const GITHUB_REPO = /^[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_.-]+$/i;
const HTTP_URL = /^https?:\/\//;
// user@host:path, the SSH form the CLI takes (it refuses ssh://).
const SCP_URL = /^[a-z0-9_][a-z0-9_.-]*@[a-z0-9][a-z0-9.-]*:/i;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} a @param {string} b */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Repo text that may go to the CLI: not empty, no control characters (they would forge a line here) and not an option.
 * @param {unknown} v @returns {v is string}
 */
const isArgument = (v) => typeof v === 'string' && v !== '' && !v.startsWith('-') && !/\p{Cc}/u.test(v);

/**
 * The `marketplace add` argument for one extraKnownMarketplaces entry, or undefined when the CLI cannot express it.
 * Only the fields named here are read: a `headersHelper` runs a command, so such a source is refused.
 * @param {unknown} entry
 * @returns {string | undefined}
 */
function declaredSource(entry) {
  if (!isRecord(entry) || !isRecord(entry.source)) return undefined;
  const { source: type, repo, url, path, ref, headersHelper } = entry.source;
  if (headersHelper !== undefined || (ref !== undefined && !isArgument(ref))) return undefined;
  const suffix = ref === undefined ? '' : `#${ref}`;
  switch (type) {
    case 'github':
      // `path` names a marketplace file elsewhere in the repo, which `marketplace add` has no way to say.
      return path === undefined && isArgument(repo) && GITHUB_REPO.test(repo) ? repo + suffix : undefined;
    case 'git': {
      if (!isArgument(url) || path !== undefined) return undefined;
      if (SCP_URL.test(url)) return url + suffix;
      if (!HTTP_URL.test(url)) return undefined;
      // The CLI reads an http URL as a marketplace.json file unless it looks like a git repository.
      const bare = url.replace(/\/+$/, '');
      return (bare.endsWith('.git') || bare.includes('/_git/') ? bare : `${bare}.git`) + suffix;
    }
    case 'url':
      return isArgument(url) && HTTP_URL.test(url) ? url : undefined;
    case 'directory':
    case 'file':
      // Relative to the repo, which the install runs in.
      if (!isArgument(path)) return undefined;
      return path.startsWith('/') || path.startsWith('./') ? path : `./${path}`;
    default:
      return undefined;
  }
}

/**
 * A bad id as it may appear on a marker line: only id characters and `?`, at most two parts long. Text that looks like a
 * URL or a path is not shown at all, since it may hold credentials.
 * @param {string} id
 */
const printable = (id) =>
  id === '' || /[:/]/.test(id) ? 'invalid-id' : id.slice(0, 129).replace(/[^A-Za-z0-9._@-]/g, '?');

/**
 * The log and the plugins panel keep one result per id, so a repeated one gets `-2`, `-3`, and so on.
 * @param {string} id
 * @param {Map<string, number>} taken each taken id, with the next suffix to try for a repeat of it
 */
function uniqueId(id, taken) {
  let unique = id;
  let n = taken.get(id) ?? 2;
  for (; taken.has(unique); n += 1) unique = `${id.slice(0, 129 - `-${n}`.length)}-${n}`;
  if (unique !== id) taken.set(id, n);
  taken.set(unique, 2);
  return unique;
}

/**
 * @param {string | null} settingsText
 * @returns {{ install: { plugin: string; store: string; source?: string }[]; failed: string[] }}
 */
export function selectPlugins(settingsText) {
  /** @type {{ install: { plugin: string; store: string; source?: string }[]; failed: string[] }} */
  const result = { install: [], failed: [] };
  if (settingsText === null) return result;
  let settings;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    result.failed.push('invalid-config');
    return result;
  }
  if (!isRecord(settings) || !isRecord(settings.enabledPlugins)) return result;
  const declared = isRecord(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};

  for (const [id, enabled] of Object.entries(settings.enabledPlugins)) {
    if (enabled !== true) continue;
    const parts = id.split('@');
    const [plugin, store] = parts;
    if (parts.length !== 2 || !ID_PART.test(plugin) || !ID_PART.test(store)) {
      result.failed.push(printable(id));
      continue;
    }
    let source = KNOWN_SOURCES.get(store);
    if (source === undefined && Object.hasOwn(declared, store)) source = declaredSource(declared[store]);
    result.install.push(source ? { plugin, store, source } : { plugin, store });
  }
  result.install.sort((a, b) => compare(a.store, b.store) || compare(a.plugin, b.plugin));
  result.failed.sort(compare);
  const taken = new Map();
  result.failed = result.failed.map((id) => uniqueId(id, taken));
  return result;
}

function main() {
  const file = process.argv[2];
  if (!file) return;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // No settings file is not a failure; one that cannot be read is, and plugins.sh warns about it.
    const code = isRecord(error) ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  const { install, failed } = selectPlugins(text);
  const lines = [
    ...failed.map((id) => `failed\t${id}`),
    ...install.map((i) => ['install', i.plugin, i.store, ...(i.source === undefined ? [] : [i.source])].join('\t')),
  ];
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
