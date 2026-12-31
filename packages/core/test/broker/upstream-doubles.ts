import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRunCa, issueLeaf, type PemPair } from '../../src/broker';

/** Loopback HTTPS doubles for the broker tests: certs from ca.ts, port 0, a connection counter, explicit chunk writers. */

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface UpstreamDouble {
  port: number;
  /** `localhost:<port>`, the host a route declares. */
  host: string;
  /** TCP connections the double has accepted. */
  readonly connections: number;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export interface UpstreamCa {
  ca: PemPair;
}

const clock = { now: () => new Date() };

/** A CA the broker trusts through `upstreamCa`. */
export async function createUpstreamCa(): Promise<UpstreamCa> {
  return { ca: await createRunCa({ clock, validForMs: 3_600_000 }) };
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer, rec: RecordedRequest) => void;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks);
}

/** Starts one HTTPS double on 127.0.0.1 with a `localhost` leaf signed by `upstream`. `leafFrom` overrides the signer. */
export async function startDouble(
  upstream: UpstreamCa,
  handler: Handler,
  o: { leafFrom?: PemPair; rawBody?: boolean; hostname?: string } = {},
): Promise<UpstreamDouble> {
  const leaf = await issueLeaf(o.leafFrom ?? upstream.ca, o.hostname ?? 'localhost', { clock });
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    void (async () => {
      // A request broken off never arrived: it is not recorded.
      const body = await readBody(req).catch(() => null);
      if (body === null) return;
      const rec: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: { ...req.headers },
        body: body.toString('utf8'),
      };
      requests.push(rec);
      handler(req, res, body, rec);
    })();
  });
  server.on('connection', (s: Socket) => {
    connections++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    host: `localhost:${port}`,
    get connections() {
      return connections;
    },
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}

/** Echoes the method, url, the Authorization header and the body as JSON. */
export function startApiEcho(upstream: UpstreamCa): Promise<UpstreamDouble> {
  return startDouble(upstream, (_req, res, _body, rec) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-echo-authorization', String(rec.headers.authorization ?? ''));
    res.end(
      JSON.stringify({
        method: rec.method,
        url: rec.url,
        authorization: rec.headers.authorization ?? null,
        acceptEncoding: rec.headers['accept-encoding'] ?? null,
        body: rec.body,
      }),
    );
  });
}

/** Answers the first request with a head and then lets the test write body chunks one by one. */
export interface ChunkWriter {
  double: UpstreamDouble;
  /** Resolves once a request has arrived and its head is sent. */
  ready: Promise<void>;
  write(chunk: string | Buffer): Promise<void>;
  end(): void;
  /** Cuts the connection without ending the body. */
  destroy(): void;
}

export async function startChunkWriter(
  upstream: UpstreamCa,
  head: { status?: number; headers?: Record<string, string> } = {},
): Promise<ChunkWriter> {
  let current: ServerResponse | undefined;
  let signal: () => void = () => undefined;
  const ready = new Promise<void>((r) => (signal = r));
  const double = await startDouble(upstream, (_req, res) => {
    res.writeHead(head.status ?? 200, { 'content-type': 'text/plain', ...head.headers });
    res.flushHeaders();
    current = res;
    signal();
  });
  return {
    double,
    ready,
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        if (current === undefined) return reject(new Error('no request yet'));
        current.write(chunk, (err: Error | null | undefined) => (err ? reject(err) : resolve()));
      }),
    end: () => current?.end(),
    destroy: () => current?.socket?.destroy(),
  };
}

/** A token endpoint: answers a POST with the Authorization it saw, as JSON. */
export function startTokenEndpoint(upstream: UpstreamCa): Promise<UpstreamDouble> {
  return startDouble(upstream, (_req, res, _body, rec) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ seen: rec.headers.authorization ?? null, form: rec.body }));
  });
}

export interface GitDouble extends UpstreamDouble {
  /** Bare repository the double serves as `/repo.git`. */
  repoDir: string;
}

/**
 * Smart-HTTP git through `git http-backend`; Basic auth must carry `username` (default `x-access-token`) and
 * `password`, otherwise 401. The repository is served as `/<repoPath>.git` (default `repo`); `hostname` is the name
 * on the leaf certificate (default `localhost`).
 */
export async function startGitHttp(
  upstream: UpstreamCa,
  o: { password: string; username?: string; repoPath?: string; hostname?: string },
): Promise<GitDouble> {
  const username = o.username ?? 'x-access-token';
  const root = await mkdtemp(join(tmpdir(), 'broker-git-'));
  const repoDir = join(root, `${o.repoPath ?? 'repo'}.git`);
  const git = (args: string[], cwd?: string): void => {
    execFileSync('git', args, {
      cwd,
      stdio: 'ignore',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: root },
    });
  };
  await mkdir(dirname(repoDir), { recursive: true });
  git(['init', '--bare', '-b', 'main', repoDir]);
  git(['config', 'http.receivepack', 'true'], repoDir);
  const seed = join(root, 'seed');
  git(['init', '-b', 'main', seed]);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'first'], seed);
  git(['push', repoDir, 'main'], seed);

  const double = await startDouble(
    upstream,
    (req, res, body) => {
      const want = `Basic ${Buffer.from(`${username}:${o.password}`).toString('base64')}`;
      if (req.headers.authorization !== want) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' });
        res.end();
        return;
      }
      const url = new URL(req.url ?? '/', 'https://localhost');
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
          REMOTE_USER: username,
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
        const head = raw.subarray(0, split === -1 ? 0 : split).toString('utf8');
        const payload = raw.subarray(split === -1 ? 0 : split + 4);
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head.split('\r\n')) {
          const at = line.indexOf(':');
          if (at === -1) continue;
          const name = line.slice(0, at).toLowerCase();
          const value = line.slice(at + 1).trim();
          if (name === 'status') status = Number.parseInt(value, 10);
          else headers[name] = value;
        }
        res.writeHead(status, headers);
        res.end(payload);
      });
    },
    o.hostname === undefined ? {} : { hostname: o.hostname },
  );
  return Object.assign(double, { repoDir });
}

/**
 * The Trello API double on a leaf for `hostname`: `GET /1/cards/<idShort>` serves the recorded card and
 * `/1/cards/<idShort>/actions` the recorded comments; anything else is 404.
 */
export function startTrelloApi(
  upstream: UpstreamCa,
  o: { hostname: string; idShort: string; card: string; actions: string },
): Promise<UpstreamDouble> {
  return startDouble(
    upstream,
    (_req, res, _body, rec) => {
      const path = rec.url.split('?')[0] ?? '';
      const payload =
        path === `/1/cards/${o.idShort}` ? o.card : path === `/1/cards/${o.idShort}/actions` ? o.actions : null;
      res.setHeader('content-type', 'application/json');
      res.statusCode = payload === null ? 404 : 200;
      res.end(payload ?? '{}');
    },
    { hostname: o.hostname },
  );
}
