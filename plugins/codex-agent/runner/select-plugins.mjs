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
/** `<helper>::<address>` makes git run `git-remote-<helper>`; `ext::` runs any command. */
const REMOTE_HELPER = /^[a-z0-9+.-]+::/i;
const APP_SERVER_TIMEOUT_MS = 60_000;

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
  if (type !== 'git' || REMOTE_HELPER.test(source)) return undefined;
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
  const taken = new Map();
  plan.failed = plan.failed.map((id) => uniqueId(id, taken));
  return plan;
}

/**
 * Runs `talk` against one `codex app-server`, which is killed afterwards. `request` resolves to the method's result and
 * rejects when Codex answers with an error or not at all. Codex's stderr may quote repo text, so it is dropped.
 * @template T
 * @param {string[]} args
 * @param {string} cwd
 * @param {(request: (method: string, params: object) => Promise<unknown>) => Promise<T>} talk
 * @returns {Promise<T>}
 */
export async function withAppServer(args, cwd, talk) {
  const server = spawn('codex', [...args, 'app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  /** @param {object} message */
  const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  const timer = setTimeout(() => server.kill('SIGKILL'), APP_SERVER_TIMEOUT_MS);
  server.on('error', () => {});
  server.stdin.on('error', () => {});
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let lastId = 0;
  /** @param {string} method @param {object} params */
  const request = async (method, params) => {
    const id = ++lastId;
    send({ id, method, params });
    for (let next = await lines.next(); !next.done; next = await lines.next()) {
      const message = JSON.parse(next.value);
      if (message.id !== id) continue;
      if (message.result === undefined) break;
      return message.result;
    }
    throw new Error(`codex did not answer ${method}`);
  };
  try {
    await request('initialize', { clientInfo: { name: 'agentdesk', version: '1' } });
    send({ method: 'initialized' });
    return await talk(request);
  } finally {
    clearTimeout(timer);
    server.kill();
  }
}

/**
 * The repo's project layer, as Codex reads it. Rejects when Codex cannot read the config or does not answer.
 * @param {string} repoDir
 * @returns {Promise<unknown>}
 */
async function readProjectConfig(repoDir) {
  // The repo dir sits in a TOML string unescaped, as in commands.sh.
  const trust = `projects={"${repoDir}"={trust_level="trusted"}}`;
  return withAppServer(['-c', trust], repoDir, async (request) => {
    const result = await request('config/read', { cwd: repoDir, includeLayers: true });
    const layers = isRecord(result) ? result.layers : undefined;
    if (!Array.isArray(layers)) throw new Error('codex did not return its config');
    return layers.find((layer) => layer?.name?.type === 'project')?.config;
  });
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
