// Chooses which Codex plugins and marketplaces to install in the runner, from the repo's .codex/config.toml.
// Plain ESM with no dependencies: it runs inside the runner image before the agent starts.
//
// The runner does not read TOML: Codex does. `codex app-server` answers `config/read` with the project layer as JSON
// (it needs the trust override, or the layer is not loaded, and no sign-in). That JSON is untrusted: ids and marketplace
// values are checked here and reach the CLI only as separate argv elements.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const ID_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const READ_TIMEOUT_MS = 60_000;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} a @param {string} b */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {unknown} v @returns {[string, unknown][]} */
const entries = (v) => (isRecord(v) ? Object.entries(v).sort(([a], [b]) => compare(a, b)) : []);

/**
 * Repo text that may go to the CLI: not empty, no control characters (they would forge a line here) and not an option.
 * @param {unknown} v @returns {v is string}
 */
const isArgument = (v) => typeof v === 'string' && v !== '' && !v.startsWith('-') && !/\p{Cc}/u.test(v);

/**
 * The `marketplace add` arguments for one `[marketplaces.<name>]` table, or undefined when they are not safe or known.
 * @param {unknown} entry
 * @returns {string[] | undefined}
 */
function marketplaceArgs(entry) {
  if (!isRecord(entry)) return undefined;
  const { source_type: type, source, ref, sparse_paths: sparse } = entry;
  if (!isArgument(source)) return undefined;
  // A bare relative path would be read as owner/repo. It is relative to the repo, which the install runs in.
  if (type === 'local') return [source.startsWith('/') || source.startsWith('.') ? source : `./${source}`];
  if (type !== 'git') return undefined;
  const args = [source];
  if (ref !== undefined && ref !== null) {
    if (!isArgument(ref)) return undefined;
    args.push('--ref', ref);
  }
  if (sparse !== undefined && sparse !== null) {
    if (!Array.isArray(sparse) || !sparse.every(isArgument)) return undefined;
    for (const path of sparse) args.push('--sparse', path);
  }
  return args;
}

/**
 * A bad id as it may appear on a marker line: only id characters and `?`. Text that looks like a URL or a path is not
 * shown at all, since it may hold credentials.
 * @param {string} id
 */
const printable = (id) =>
  id === '' || /[:/]/.test(id) ? 'invalid-id' : id.slice(0, 129).replace(/[^A-Za-z0-9._@-]/g, '?');

/**
 * @param {unknown} config the project layer of the repo's Codex config
 * @returns {{ marketplaces: string[][]; install: string[]; failed: string[] }}
 */
export function planPlugins(config) {
  /** @type {{ marketplaces: string[][]; install: string[]; failed: string[] }} */
  const plan = { marketplaces: [], install: [], failed: [] };
  if (!isRecord(config)) return plan;
  for (const [, entry] of entries(config.marketplaces)) {
    const args = marketplaceArgs(entry);
    if (args) plan.marketplaces.push(args);
  }
  for (const [id, entry] of entries(config.plugins)) {
    if (isRecord(entry) && entry.enabled === false) continue;
    const parts = id.split('@');
    if (parts.length === 2 && parts.every((part) => ID_PART.test(part))) plan.install.push(id);
    else plan.failed.push(printable(id));
  }
  plan.failed.sort(compare);
  return plan;
}

/**
 * The repo's project layer, as Codex reads it. Rejects when Codex cannot read the config or does not answer.
 * @param {string} repoDir
 * @returns {Promise<unknown>}
 */
async function readProjectConfig(repoDir) {
  // The repo dir sits in a TOML string unescaped, as in commands.sh. Codex's stderr may quote repo text, so it is dropped.
  const trust = `projects={"${repoDir}"={trust_level="trusted"}}`;
  const server = spawn('codex', ['-c', trust, 'app-server'], { cwd: repoDir, stdio: ['pipe', 'pipe', 'ignore'] });
  /** @param {object} message */
  const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  const timer = setTimeout(() => server.kill('SIGKILL'), READ_TIMEOUT_MS);
  server.on('error', () => {});
  server.stdin.on('error', () => {});
  try {
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'agentdesk', version: '1' } } });
    for await (const line of createInterface({ input: server.stdout })) {
      const message = JSON.parse(line);
      if (message.id === 0) {
        send({ method: 'initialized' });
        send({ id: 1, method: 'config/read', params: { cwd: repoDir, includeLayers: true } });
      }
      if (message.id !== 1) continue;
      const layers = message.result?.layers;
      if (!Array.isArray(layers)) break;
      return layers.find((layer) => layer?.name?.type === 'project')?.config;
    }
    throw new Error('codex did not return its config');
  } finally {
    clearTimeout(timer);
    server.kill();
  }
}

async function main() {
  const repoDir = process.argv[2];
  if (!repoDir) return;
  const { marketplaces, install, failed } = planPlugins(await readProjectConfig(repoDir));
  const lines = [
    ...failed.map((id) => `failed\t${id}`),
    ...marketplaces.map((args) => ['marketplace', ...args].join('\t')),
    ...install.map((id) => `install\t${id}`),
  ];
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.exitCode = 1;
  });
}
