// Chooses which OpenCode plugin packages to install in the runner, from the repo's opencode.json(c) and .opencode/.
// Plain ESM with no dependencies: it runs inside the runner image before the agent starts.
//
// The runner does not read JSONC: OpenCode does. `opencode debug config --standalone` prints the config layers as JSON (a
// private server, so nothing is installed or left running, and no sign-in). That JSON is untrusted: each entry is checked
// here and reaches the CLI only as one argv element.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFIG_FILES = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
const PACKAGE = /^((?:@[A-Za-z0-9~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~][A-Za-z0-9._~-]*)(?:@(.*))?$/;
/** A protocol (`git+https:`, `github:`), an scp address (`git@host:`) or a bare `owner/repo`: never a registry name. */
const GIT_SPEC = /^(?:[a-z][a-z0-9+.-]*:|git@|[^@/]+\/)/i;
/** A version that is itself a source: the part before it is the package's name. Anything else with `:` or `/` may be an
 * scp address (`token@host:path`), whose first part is a credential. */
const SOURCE = /^(?:npm|file|github|gitlab|bitbucket|workspace|link|https?|ssh|git(?:\+[a-z]+)?):/i;
const LOCAL = /^(?:\.{1,2}(?:\/|$)|\/|file:)/;
/** `<helper>::<address>` makes git run `git-remote-<helper>` (`ext::` runs any command), alone or as an alias target. */
const REMOTE_HELPER = /(?:^|@)[a-z0-9+.-]+::/i;
const ID_MAX = 129;
const READ_TIMEOUT_MS = 60_000;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} text */
const sanitise = (text) => text.replace(/[^A-Za-z0-9._-]/g, '?');

/**
 * The last path part of a git address, without the host, credentials, query or ref; `invalid-id` when unclear.
 * @param {string} spec
 */
function gitId(spec) {
  const scheme = spec.indexOf('://');
  const address = (scheme < 0 ? spec.replace(/^[^:/]*:/, '') : spec.slice(scheme + 3)).split(/[?#]/)[0] ?? '';
  const parts = address.split('/').filter((part) => part !== '');
  if (scheme >= 0) parts.shift();
  const name = (parts.at(-1) ?? '').replace(/\.git$/, '');
  return /^[A-Za-z0-9._-]+$/.test(name) ? `git-${name}`.slice(0, ID_MAX) : 'invalid-id';
}

/**
 * The name a package spec gets on a marker line. No source address is ever part of it, since it may hold credentials.
 * @param {string} spec
 */
function packageId(spec) {
  if (GIT_SPEC.test(spec)) return gitId(spec);
  const match = PACKAGE.exec(spec);
  const name = match?.[1];
  if (!name) return 'invalid-id';
  const version = match[2] ?? '';
  if (/[:/]/.test(version)) return SOURCE.test(version) ? name.slice(0, ID_MAX) : 'invalid-id';
  return (version === '' ? name : `${name}@${sanitise(version)}`).slice(0, ID_MAX);
}

/**
 * The log and the plugins panel keep one result per id, so a repeated one gets `-2`, `-3`, and so on.
 * @param {string} id
 * @param {Map<string, number>} taken each taken id, with the next suffix to try for a repeat of it
 */
function uniqueId(id, taken) {
  let unique = id;
  let n = taken.get(id) ?? 2;
  for (; taken.has(unique); n += 1) unique = `${id.slice(0, ID_MAX - `-${n}`.length)}-${n}`;
  if (unique !== id) taken.set(id, n);
  taken.set(unique, 2);
  return unique;
}

/** @param {string} spec @param {string} configDir */
function localPath(spec, configDir) {
  try {
    return spec.startsWith('file:') ? fileURLToPath(spec) : resolve(configDir, spec);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} layers the output of `opencode debug config`
 * @param {string} repoDir
 * @param {(path: string) => boolean} exists
 * @returns {{ install: { spec: string; id: string }[]; failed: string[] }}
 */
export function planPlugins(layers, repoDir, exists) {
  /** @type {{ install: { spec: string; id: string }[]; failed: string[] }} */
  const plan = { install: [], failed: [] };
  if (!Array.isArray(layers)) return plan;
  const seen = new Set();
  const loaded = new Set();
  for (const layer of layers) {
    if (!isRecord(layer) || layer.type !== 'document') continue;
    const { path, info } = layer;
    // Only the repo's own files: the global and system layers are the runner's.
    if (typeof path !== 'string' || !path.startsWith(`${repoDir}${sep}`)) continue;
    loaded.add(path);
    if (!isRecord(info) || !Array.isArray(info.plugins)) continue;
    for (const entry of info.plugins) {
      const spec = isRecord(entry) ? entry.package : entry;
      // Control characters would forge a line in the list handed to the shell.
      if (typeof spec !== 'string' || spec === '' || /\p{Cc}/u.test(spec) || REMOTE_HELPER.test(spec)) {
        plan.failed.push('invalid-id');
        continue;
      }
      // `-name` switches a plugin off; there is nothing to install, and it never reaches the CLI as an option.
      if (spec.startsWith('-') || seen.has(spec)) continue;
      seen.add(spec);
      if (LOCAL.test(spec)) {
        // A file of the repo (or the image): OpenCode loads it where it is.
        const file = localPath(spec, dirname(path));
        // Named by its file name only, so the person can tell which one is missing.
        if (file === undefined) plan.failed.push('invalid-id');
        else if (!exists(file)) plan.failed.push(sanitise(basename(file)).slice(0, ID_MAX) || 'invalid-id');
      } else {
        plan.install.push({ spec, id: packageId(spec) });
      }
    }
  }
  // OpenCode leaves a file it cannot read out of its answer without saying so.
  if (CONFIG_FILES.map((file) => join(repoDir, file)).some((path) => exists(path) && !loaded.has(path))) {
    plan.failed.push('invalid-config');
  }
  const taken = new Map();
  plan.failed = plan.failed.map((id) => uniqueId(id, taken));
  for (const plugin of plan.install) plugin.id = uniqueId(plugin.id, taken);
  return plan;
}

function main() {
  const arg = process.argv[2];
  if (!arg) return;
  // OpenCode reports the paths of its own working directory, which has no symlinks.
  const repoDir = realpathSync(arg);
  // The CLI's stderr may quote repo text, so it is dropped.
  const read = spawnSync('opencode', ['debug', 'config', '--standalone'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: READ_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (read.status !== 0) throw new Error('opencode did not return its config');
  const { install, failed } = planPlugins(JSON.parse(read.stdout), repoDir, existsSync);
  const lines = [...failed.map((id) => `failed\t${id}`), ...install.map(({ spec, id }) => `install\t${id}\t${spec}`)];
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    process.exitCode = 1;
  }
}
