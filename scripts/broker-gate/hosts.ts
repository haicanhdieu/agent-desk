/**
 * The broker gate's fake hosts: one HTTPS listener that answers under every host the gate specs name, by SNI. A spec's
 * handler answers first, then its git repositories (`git http-backend`). Every request is recorded with a verdict.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { createRunCa, issueLeaf } from '../../packages/core/src/broker/ca';
import type { PemPair } from '../../packages/core/src/broker/ca';
import type { BrokerGateSpec, GateGitRepo, GateHost } from '../../packages/plugin-sdk/src/testkit/broker-gate';
import type { Recorded } from './check';

/**
 * The authority behind the fake hosts. It carries its own name: a pod trusts it beside the run CA, and git cannot tell
 * two authorities of one name apart.
 */
export async function createGateCa(): Promise<{ ca: PemPair }> {
  const name = 'CN=Agent Desk gate fake hosts';
  return { ca: await createRunCa({ clock: { now: () => new Date() }, validForMs: 3_600_000, name }) };
}

export interface HostsOptions {
  specs: BrokerGateSpec[];
  upstream: { ca: PemPair };
  /** The running case: its id, its secrets, and the spec whose hosts answer (all of `specs` when absent). */
  current: () => { case: string; secrets: Record<string, string>; spec?: BrokerGateSpec };
  record: (caseId: string, r: Recorded) => void;
  port?: number;
}

const hostsOf = (spec: BrokerGateSpec): GateHost[] => ('hosts' in spec ? spec.hosts : []);
const reposOf = (spec: BrokerGateSpec): GateGitRepo[] => ('repos' in spec ? spec.repos : []);
const hostname = (value: string): string => value.toLowerCase().replace(/:\d+$/, '');

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks);
}

function text(body: Buffer, encoding: string | undefined): string {
  if (encoding === 'zstd') return zstdDecompressSync(body).toString('utf8');
  return (encoding === 'gzip' ? gunzipSync(body) : body).toString('utf8');
}

/** A fresh bare repository at `<root>/<path>.git` with one commit on `main`. */
async function seed(root: string, repo: GateGitRepo): Promise<void> {
  const bare = join(root, `${repo.path}.git`);
  const work = await mkdtemp(join(tmpdir(), 'gate-seed-'));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: root };
  const git = (args: string[], cwd?: string): void => void execFileSync('git', args, { cwd, stdio: 'ignore', env });
  await mkdir(dirname(bare), { recursive: true });
  git(['init', '--bare', '-b', 'main', bare]);
  git(['config', 'http.receivepack', 'true'], bare);
  git(['init', '-b', 'main', work]);
  for (const [name, content] of Object.entries(repo.files ?? { 'README.md': `${repo.path}\n` })) {
    await mkdir(dirname(join(work, name)), { recursive: true });
    await writeFile(join(work, name), content);
  }
  git(['add', '-A'], work);
  git(['-c', 'user.name=gate', '-c', 'user.email=gate@example.test', 'commit', '-q', '-m', 'first'], work);
  git(['push', '-q', bare, 'main'], work);
}

function gitBackend(root: string, req: IncomingMessage, url: URL, body: Buffer, res: ServerResponse): void {
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH ?? '',
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method ?? 'GET',
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: String(req.headers['content-type'] ?? ''),
      CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
      GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      REMOTE_USER: 'gate',
      REMOTE_ADDR: '127.0.0.1',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: root,
    },
  });
  const out: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => out.push(c));
  child.stdin.on('error', () => undefined);
  child.stdin.end(body);
  child.on('close', () => {
    const raw = Buffer.concat(out);
    const split = raw.indexOf('\r\n\r\n');
    let status = split === -1 ? 500 : 200;
    const headers: Record<string, string> = {};
    for (const line of raw.subarray(0, Math.max(split, 0)).toString('utf8').split('\r\n')) {
      const at = line.indexOf(':');
      if (at === -1) continue;
      const name = line.slice(0, at).toLowerCase();
      const value = line.slice(at + 1).trim();
      if (name === 'status') status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.end(split === -1 ? undefined : raw.subarray(split + 4));
  });
}

export async function startHosts(o: HostsOptions): Promise<{ port: number; close(): Promise<void> }> {
  const contexts = new Map<string, SecureContext>();
  for (const spec of o.specs) {
    for (const { host } of [...hostsOf(spec), ...reposOf(spec)]) {
      const name = hostname(host);
      if (contexts.has(name)) continue;
      const leaf = await issueLeaf(o.upstream.ca, name, { clock: { now: () => new Date() } });
      contexts.set(name, createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }));
    }
  }
  // Repositories are seeded once per case, so one case's push never breaks the next one's.
  const roots = new Map<string, Promise<string>>();
  const rootFor = (caseId: string, repo: GateGitRepo): Promise<string> => {
    const key = `${caseId} ${hostname(repo.host)} ${repo.path}`;
    let root = roots.get(key);
    if (root === undefined) {
      root = mkdtemp(join(tmpdir(), 'gate-git-')).then(async (dir) => {
        await seed(dir, repo);
        return dir;
      });
      roots.set(key, root);
    }
    return root;
  };

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const { case: caseId, secrets, spec } = o.current();
    const active = spec === undefined ? o.specs : [spec];
    const host = hostname(req.headers.host ?? '');
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'https://host.invalid');
    const decoded = text(body, req.headers['content-encoding']);
    const record = (verdict: Recorded['verdict']): void =>
      o.record(caseId, {
        method,
        host: req.headers.host ?? '',
        url: req.url ?? '/',
        headers: { ...req.headers },
        body: decoded,
        verdict,
      });

    for (const h of active.flatMap(hostsOf)) {
      if (hostname(h.host) !== host) continue;
      const answer = h.handle(
        {
          method,
          host,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: { ...req.headers },
          body: decoded,
        },
        secrets,
      );
      if (answer === null) continue;
      record(answer.verdict ?? 'ok');
      res.writeHead(answer.status, answer.headers ?? { 'content-type': 'application/json' });
      for (const chunk of answer.chunks ?? []) res.write(chunk);
      res.end(answer.body);
      return;
    }

    const repo = active
      .flatMap(reposOf)
      .find((r) => hostname(r.host) === host && url.pathname.startsWith(`/${r.path}.git/`));
    if (repo === undefined) {
      record('unknown');
      res.writeHead(501).end();
      return;
    }
    if (repo.credentialKey !== null) {
      const value = secrets[repo.credentialKey] ?? '';
      const want = `Basic ${Buffer.from(`${repo.username}:${value}`).toString('base64')}`;
      if (req.headers.authorization !== want) {
        // Real git asks without a credential first; only a wrong value is a fault.
        record(req.headers.authorization === undefined ? 'challenge' : 'missing');
        res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
        return;
      }
    }
    record('ok');
    gitBackend(await rootFor(caseId, repo), req, url, body, res);
  }

  const server = createServer(
    {
      SNICallback: (name, cb) => {
        const context = contexts.get(name.toLowerCase());
        if (context === undefined) cb(new Error(`no fake host ${name}`));
        else cb(null, context);
      },
    },
    (req, res) => {
      serve(req, res).catch((err: unknown) => {
        console.error('gate hosts:', err instanceof Error ? err.message : err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 443, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
