// TS twin of plugins/opencode-agent/runner/select-plugins.mjs: the plugins panel previews what the runner will install.
// The runner gets the config as OpenCode reads it; the API has no OpenCode, so it reads the JSONC itself. Both are pinned
// by the shared fixture plugins/opencode-agent/runner/test/fixtures/plugin-selection.json; change them together.
//
// The config text is repo content, so it is untrusted: it is only parsed as JSON, never evaluated or interpolated.
import type { PluginConfigFile, PluginPreview } from '@agentdesk/plugin-sdk';

const PACKAGE = /^((?:@[A-Za-z0-9~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~][A-Za-z0-9._~-]*)(?:@(.*))?$/;
const GIT_SPEC = /^(?:[a-z][a-z0-9+.-]*:|git@|[^@/]+\/)/i;
/** A version that is itself a source: the part before it is the package's name. Anything else with `:` or `/` may be an
 * scp address (`token@host:path`), whose first part is a credential. */
const SOURCE = /^(?:npm|file|github|gitlab|bitbucket|workspace|link|https?|ssh|git(?:\+[a-z]+)?):/i;
const LOCAL = /^(?:\.{1,2}(?:\/|$)|\/|file:)/;
const REMOTE_HELPER = /(?:^|@)[a-z0-9+.-]+::/i;
/** OpenCode replaces these before it reads the config, with values the API does not have. */
const SUBSTITUTION = /\{(?:env|file):/;
const ID_MAX = 129;

// An unclosed string or comment is matched to the end of the text, so each is scanned once.
const STRING_OR_COMMENT = /("(?:\\.|[^"\\\n])*"?)|\/\/[^\n\r]*|\/\*[\s\S]*?(\*\/|$)/g;
const STRING_OR_TRAILING_COMMA = /("(?:\\.|[^"\\\n])*"?)|,(?<![[{,]\s*,)(?=\s*[\]}])/g;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Throws when the text is not JSON with comments and trailing commas. */
function parseJsonc(text: string): unknown {
  const json = text
    .replace(/^\uFEFF/, '')
    .replace(STRING_OR_COMMENT, (_match, string?: string, commentEnd?: string) => {
      if (string !== undefined) return string;
      // A block comment with no end stays unreadable.
      return commentEnd === '' ? '\0' : ' ';
    })
    .replace(STRING_OR_TRAILING_COMMA, (_match, string?: string) => string ?? '');
  return JSON.parse(json);
}

/** The package specs of one file, in OpenCode's order: the `plugin` key, then `plugins`. */
function specsOf(config: Record<string, unknown>): { specs: string[]; unreadable: boolean } {
  const specs: string[] = [];
  let unreadable = false;
  const read = (list: unknown, specOf: (entry: unknown) => unknown): void => {
    if (list === undefined) return;
    if (!Array.isArray(list)) {
      unreadable = true;
      return;
    }
    for (const entry of list) {
      const spec = typeof entry === 'string' ? entry : specOf(entry);
      if (typeof spec !== 'string' || SUBSTITUTION.test(spec)) unreadable = true;
      else specs.push(spec);
    }
  };
  // `plugin` also takes a [name, options] pair, `plugins` an object with a `package`.
  read(config.plugin, (entry) => (Array.isArray(entry) ? (entry as unknown[])[0] : undefined));
  read(config.plugins, (entry) => (isRecord(entry) ? entry.package : undefined));
  return { specs, unreadable };
}

/** The last path part of a git address, without the host, credentials, query or ref. */
function gitId(spec: string): string {
  const scheme = spec.indexOf('://');
  const address = (scheme < 0 ? spec.replace(/^[^:/]*:/, '') : spec.slice(scheme + 3)).split(/[?#]/)[0] ?? '';
  const parts = address.split('/').filter((part) => part !== '');
  if (scheme >= 0) parts.shift();
  const name = (parts.at(-1) ?? '').replace(/\.git$/, '');
  return /^[A-Za-z0-9._-]+$/.test(name) ? `git-${name}`.slice(0, ID_MAX) : 'invalid-id';
}

/** The runner's name for a package spec. No source address is ever part of it, since it may hold credentials. */
function packageId(spec: string): string {
  if (GIT_SPEC.test(spec)) return gitId(spec);
  const match = PACKAGE.exec(spec);
  const name = match?.[1];
  if (!name) return 'invalid-id';
  const version = match[2] ?? '';
  if (/[:/]/.test(version)) return SOURCE.test(version) ? name.slice(0, ID_MAX) : 'invalid-id';
  const shown = version === '' ? name : `${name}@${version.replace(/[^A-Za-z0-9._-]/g, '?')}`;
  return shown.slice(0, ID_MAX);
}

/** A repeated id gets `-2`, `-3`, and so on, as the runner names it. */
function uniqueId(id: string, taken: Map<string, number>): string {
  let unique = id;
  let n = taken.get(id) ?? 2;
  for (; taken.has(unique); n += 1) unique = `${id.slice(0, ID_MAX - `-${n}`.length)}-${n}`;
  if (unique !== id) taken.set(id, n);
  taken.set(unique, 2);
  return unique;
}

/**
 * The packages a run installs from the repo's OpenCode config files, in the order given. Local plugin files are loaded
 * where they are, `-name` entries switch a plugin off and unsafe specs are refused, so none of those is listed.
 */
export function previewOpencodePlugins(files: readonly PluginConfigFile[]): PluginPreview {
  let unreadable = false;
  const specs: string[] = [];
  for (const { text } of files) {
    let config: unknown;
    try {
      config = parseJsonc(text);
    } catch {
      unreadable = true;
      continue;
    }
    if (!isRecord(config)) {
      unreadable = true;
      continue;
    }
    const read = specsOf(config);
    unreadable ||= read.unreadable;
    // Not `push(...read.specs)`: a very long list would overflow the argument stack.
    for (const spec of read.specs) specs.push(spec);
  }

  // The runner names its refused specs `invalid-id` before it names the packages, so they take those ids first.
  const taken = new Map<string, number>();
  const install: string[] = [];
  for (const spec of new Set(specs)) {
    if (spec === '' || /\p{Cc}/u.test(spec) || REMOTE_HELPER.test(spec)) uniqueId('invalid-id', taken);
    else if (!spec.startsWith('-') && !LOCAL.test(spec)) install.push(spec);
  }
  const plugins = install.map((spec) => {
    const id = uniqueId(packageId(spec), taken);
    return { id, name: id, store: '' };
  });
  return { plugins, unreadable };
}
