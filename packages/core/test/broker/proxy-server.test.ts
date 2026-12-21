import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  GrantReader,
  GrantWriter,
  MemoryGrantBackend,
  createBrokerProxy,
  createRunCa,
  grantSecretName,
  hashProxyKey,
  newPlaceholder,
  newProxyKey,
  skipPodDirectory,
  type BrokerLogLine,
  type CompiledRoute,
  type Grant,
  type PemPair,
} from '../../src/broker';
import { ORG_A, ORG_B, PROJECT, RUN_A, RUN_B } from './source-pod-cases';
import {
  createUpstreamCa,
  startApiEcho,
  startChunkWriter,
  startDouble,
  startGitHttp,
  startTokenEndpoint,
  type UpstreamCa,
  type UpstreamDouble,
} from './upstream-doubles';

const clock = { now: () => new Date() };
const REAL = 'rea"l/sec+ret=value';
const OTHER_REAL = 'other-real-value-9999';
const LOOPBACK = ['127.0.0.0/8'];

let upstream: UpstreamCa;
let tmp: string;
beforeAll(async () => {
  upstream = await createUpstreamCa();
  tmp = await mkdtemp(join(tmpdir(), 'broker-proxy-'));
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Harness {
  port: number;
  logs: BrokerLogLine[];
  backend: MemoryGrantBackend;
  writer: GrantWriter;
}

async function startProxy(o: { allowCidrs?: string[]; skipPodCheck?: boolean } = {}): Promise<Harness> {
  const backend = new MemoryGrantBackend();
  const logs: BrokerLogLine[] = [];
  const proxy = createBrokerProxy({
    grants: new GrantReader(backend, { ttlMs: 0, clock }),
    pods: skipPodDirectory(),
    runsNamespace: 'agentdesk-runs',
    skipPodCheck: o.skipPodCheck ?? true,
    allowCidrs: o.allowCidrs ?? LOOPBACK,
    upstreamCa: [upstream.ca.certPem],
    resolve: () => Promise.resolve(['127.0.0.1']),
    log: (line) => logs.push(line),
    clock,
  });
  await new Promise<void>((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => proxy.close());
  return { port: (proxy.server.address() as AddressInfo).port, logs, backend, writer: new GrantWriter(backend) };
}

interface Run {
  name: string;
  key: string;
  ca: PemPair;
  placeholder: string;
  grant: Grant;
}

function headerRoute(host: string, extra: Partial<CompiledRoute> = {}): CompiledRoute {
  return {
    index: 0,
    credentialKey: 'secret.API',
    hosts: [host],
    methods: ['GET', 'POST'],
    paths: ['/v1/**'],
    attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    ...extra,
  };
}

async function addRun(
  h: Harness,
  o: { orgId?: string; runId?: string; routes: CompiledRoute[]; value?: string; credentialKey?: string },
): Promise<Run> {
  const orgId = o.orgId ?? ORG_A;
  const runId = o.runId ?? RUN_A;
  const key = newProxyKey();
  const placeholder = newPlaceholder();
  const ca = await createRunCa({ clock, validForMs: 3_600_000 });
  const credentialKey = o.credentialKey ?? 'secret.API';
  const grant: Grant = {
    version: 1,
    orgId,
    projectId: PROJECT,
    subject: 'run',
    subjectId: runId,
    routes: o.routes,
    values: { [credentialKey]: o.value ?? REAL },
    placeholders: { [credentialKey]: placeholder },
    proxyKeySha256: hashProxyKey(key),
    ca,
    createdAt: new Date().toISOString(),
  };
  await h.writer.write(grant);
  return { name: grantSecretName(orgId, 'run', runId), key, ca, placeholder, grant };
}

function basic(name: string, key: string): string {
  return `Basic ${Buffer.from(`${name}:${key}`).toString('base64')}`;
}

function readHead(socket: Socket): Promise<{ status: number; head: string }> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (c: Buffer): void => {
      buf += c.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      socket.pause();
      resolve({ status: Number(buf.slice(9, 12)), head: buf.slice(0, end) });
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('closed before a head')));
  });
}

async function tunnel(
  h: Harness,
  target: string,
  auth: string | null,
): Promise<{ status: number; head: string; socket: Socket }> {
  const socket = netConnect(h.port, '127.0.0.1');
  cleanups.push(() => void socket.destroy());
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
  if (auth !== null) lines.push(`Proxy-Authorization: ${auth}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const got = await readHead(socket);
  return { ...got, socket };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One HTTPS request through the broker, like a pod: CONNECT with the proxy key, TLS trusting `trust`. */
async function viaProxy(
  h: Harness,
  run: { name: string; key: string },
  o: {
    target: string;
    trust: string;
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    keepOpen?: (done: Promise<Reply>) => Promise<void>;
  },
): Promise<Reply> {
  const t = await tunnel(h, o.target, basic(run.name, run.key));
  if (t.status !== 200) return { status: t.status, headers: {}, body: '' };
  t.socket.resume();
  const hostname = o.target.split(':')[0] ?? '';
  const tls = tlsConnect({ socket: t.socket, servername: hostname, ca: o.trust });
  cleanups.push(() => void tls.destroy());
  const done = new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({
      createConnection: () => tls,
      method: o.method ?? 'GET',
      path: o.path,
      headers: { host: o.target, ...o.headers },
    });
    req.on('error', reject);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) return reject(new Error('connection closed before the body ended'));
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.end(o.body);
  });
  done.catch(() => undefined);
  if (o.keepOpen) await o.keepOpen(done);
  return done;
}

function curl(args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve) => {
    execFile('curl', ['-sS', '--max-time', '20', ...args], { env: { PATH: process.env.PATH } }, (err, stdout) => {
      resolve({ stdout, code: err === null ? 0 : typeof err.code === 'number' ? err.code : 1 });
    });
  });
}

async function caFile(ca: PemPair, name: string): Promise<string> {
  const file = join(tmp, name);
  await writeFile(file, ca.certPem);
  return file;
}

async function apiEcho(): Promise<UpstreamDouble> {
  const d = await startApiEcho(upstream);
  cleanups.push(() => d.close());
  return d;
}

const noValue = (text: string): void => {
  expect(text).not.toContain(REAL);
  expect(text).not.toContain(encodeURIComponent(REAL));
  expect(text).not.toContain(JSON.stringify(REAL).slice(1, -1));
  expect(text).not.toContain(Buffer.from(`:${REAL}`).toString('base64'));
};

describe('createBrokerProxy: swap per attach kind through curl and HTTPS_PROXY', () => {
  it('swaps a header placeholder and scrubs the echoed header and body', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const ca = await caFile(run.ca, 'ca-header.pem');
    const out = await curl([
      '--proxy',
      `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
      '--cacert',
      ca,
      '-D',
      '-',
      '-H',
      `Authorization: Bearer ${run.placeholder}`,
      `https://${api.host}/v1/things`,
    ]);
    expect(out.code).toBe(0);
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(api.requests[0]?.headers['accept-encoding']).toBe('identity');
    noValue(out.stdout);
    expect(out.stdout).toContain(`Bearer ${run.placeholder}`);
  });

  it('swaps a Basic password and scrubs the echoed Basic header in its user:value form', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [headerRoute(api.host, { attach: { kind: 'basic', username: 'x-access-token' } })],
    });
    const ca = await caFile(run.ca, 'ca-basic.pem');
    const out = await curl([
      '--proxy',
      `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
      '--cacert',
      ca,
      '-D',
      '-',
      '-u',
      `anyone:${run.placeholder}`,
      `https://${api.host}/v1/things`,
    ]);
    expect(out.code).toBe(0);
    const sent = api.requests[0]?.headers.authorization;
    expect(sent).toBe(`Basic ${Buffer.from(`x-access-token:${REAL}`).toString('base64')}`);
    expect(out.stdout).not.toContain(String(sent));
    expect(out.stdout).toContain(`Basic ${Buffer.from(`x-access-token:${run.placeholder}`).toString('base64')}`);
    noValue(out.stdout);
  });

  it('swaps a query placeholder', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [headerRoute(api.host, { attach: { kind: 'query', name: 'api_key' } })],
    });
    const ca = await caFile(run.ca, 'ca-query.pem');
    const out = await curl([
      '--proxy',
      `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
      '--cacert',
      ca,
      `https://${api.host}/v1/things?api_key=${run.placeholder}&other=1`,
    ]);
    expect(out.code).toBe(0);
    expect(api.requests[0]?.url).toContain(`api_key=${encodeURIComponent(REAL).replace(/%20/g, '+')}`);
    expect(api.requests[0]?.url).toContain('other=1');
    noValue(out.stdout);
  });
});

describe('createBrokerProxy: request and response handling', () => {
  it('sends a placeholder in a request body unchanged', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'POST',
      path: '/v1/comment',
      headers: { authorization: `Bearer ${run.placeholder}`, 'content-type': 'text/plain' },
      body: `see ${run.placeholder}`,
    });
    expect(api.requests[0]?.body).toBe(`see ${run.placeholder}`);
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
  });

  it('scrubs every form of the value in a streamed body, across chunk splits', async () => {
    const writer = await startChunkWriter(upstream);
    cleanups.push(() => writer.double.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(writer.double.host)] });
    const b64 = Buffer.from(`:${REAL}`).toString('base64');
    const url = encodeURIComponent(REAL);
    const json = JSON.stringify(REAL).slice(1, -1);
    const text = `raw:${REAL} b64:${b64} url:${url} json:${json} end`;
    const reply = await viaProxy(h, run, {
      target: writer.double.host,
      trust: run.ca.certPem,
      path: '/v1/stream',
      headers: { authorization: `Bearer ${run.placeholder}` },
      keepOpen: async () => {
        await writer.ready;
        for (let i = 0; i < text.length; i += 5) await writer.write(text.slice(i, i + 5));
        writer.end();
      },
    });
    noValue(reply.body);
    expect(reply.body).toContain(`raw:${run.placeholder}`);
    expect(reply.body).toContain(`url:${encodeURIComponent(run.placeholder)}`);
  });

  it.each([
    ['gzip', gzipSync, 'gzip'],
    ['deflate', deflateSync, 'deflate'],
    ['br', brotliCompressSync, 'br'],
  ])('decodes a %s response and scrubs it', async (_name, compress, encoding) => {
    const d = await startDouble(upstream, (_req, res) => {
      res.setHeader('content-encoding', encoding);
      res.end(compress(Buffer.from(`token ${REAL} done`)));
    });
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host)] });
    const reply = await viaProxy(h, run, {
      target: d.host,
      trust: run.ca.certPem,
      path: '/v1/zip',
      headers: { authorization: `Bearer ${run.placeholder}`, 'accept-encoding': 'gzip, br' },
    });
    expect(reply.body).toBe(`token ${run.placeholder} done`);
    expect(reply.headers['content-encoding']).toBeUndefined();
  });

  it('refuses Upgrade on a swapped request', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: '/v1/ws',
      headers: { authorization: `Bearer ${run.placeholder}`, connection: 'Upgrade', upgrade: 'websocket' },
    });
    expect(reply.status).toBe(400);
    expect(api.requests).toHaveLength(0);
    expect(h.logs.some((l) => l.reason === 'upgrade')).toBe(true);
  });

  it('answers 403 with fixed text for another path and another method, and reaches no upstream', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const headers = { authorization: `Bearer ${run.placeholder}` };
    const path = await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, path: '/admin', headers });
    const method = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'DELETE',
      path: '/v1/things',
      headers,
    });
    expect(path.status).toBe(403);
    expect(method.status).toBe(403);
    expect(path.body).toBe(method.body);
    expect(path.body).not.toContain(run.placeholder);
    expect(api.requests).toHaveLength(0);
  });

  it('answers a token endpoint call with the credential scrubbed', async () => {
    const d = await startTokenEndpoint(upstream);
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host, { paths: ['/oauth/token'] })] });
    const reply = await viaProxy(h, run, {
      target: d.host,
      trust: run.ca.certPem,
      method: 'POST',
      path: '/oauth/token',
      headers: { authorization: `Bearer ${run.placeholder}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    expect(reply.status).toBe(200);
    noValue(reply.body);
    expect(d.requests[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
  });
});

describe('createBrokerProxy: refusals', () => {
  it('answers 407 for a missing header, a missing grant, a wrong key and a removed grant', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const none = await tunnel(h, api.host, null);
    expect(none.status).toBe(407);
    expect(none.head.toLowerCase()).toContain('proxy-authenticate');
    const unknown = await tunnel(h, api.host, basic(grantSecretName(ORG_A, 'run', RUN_B), run.key));
    expect(unknown.status).toBe(407);
    const wrong = await tunnel(h, api.host, basic(run.name, newProxyKey()));
    expect(wrong.status).toBe(407);
    const ok = await tunnel(h, api.host, basic(run.name, run.key));
    expect(ok.status).toBe(200);
    await h.writer.remove(ORG_A, 'run', RUN_A);
    const removed = await tunnel(h, api.host, basic(run.name, run.key));
    expect(removed.status).toBe(407);
    expect(h.logs.filter((l) => l.status === 407).map((l) => l.reason)).toEqual([
      'no_grant',
      'no_grant',
      'bad_key',
      'no_grant',
    ]);
  });

  it('answers 407 to a plain absolute-URI request without a valid key, and 400 once authenticated (no plaintext upstream)', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const noKey = await curl([
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '--proxy',
      `http://127.0.0.1:${h.port}`,
      'http://example.test/',
    ]);
    expect(noKey.stdout).toBe('407');
    const keyed = await curl([
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '--proxy',
      `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
      `http://${api.host}/v1/things`,
    ]);
    expect(keyed.stdout).toBe('400');
    expect(api.requests).toHaveLength(0);
  });

  it('answers 407 when the source pod is not the pod of the grant', async () => {
    const api = await apiEcho();
    const h = await startProxy({ skipPodCheck: false });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const t = await tunnel(h, api.host, basic(run.name, run.key));
    expect(t.status).toBe(407);
    expect(h.logs.at(-1)?.reason).toBe('not_run_pod');
  });

  it('answers 502 for a declared host that resolves to a blocked address', async () => {
    const api = await apiEcho();
    const h = await startProxy({ allowCidrs: [] });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(502);
    expect(api.connections).toBe(0);
    expect(h.logs.at(-1)?.reason).toBe('blocked');
  });

  it('answers 502 when the upstream certificate is not signed by a trusted root (no plaintext fallback)', async () => {
    const stranger = await createUpstreamCa();
    const d = await startDouble(upstream, (_req, res) => res.end('x'), { leafFrom: stranger.ca });
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host)] });
    const reply = await viaProxy(h, run, {
      target: d.host,
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(502);
    expect(d.requests).toHaveLength(0);
    expect(h.logs.at(-1)?.reason).toBe('upstream');
  });

  it('gives the client a connection error when the upstream closes mid body', async () => {
    const writer = await startChunkWriter(upstream);
    cleanups.push(() => writer.double.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(writer.double.host)] });
    await expect(
      viaProxy(h, run, {
        target: writer.double.host,
        trust: run.ca.certPem,
        path: '/v1/stream',
        headers: { authorization: `Bearer ${run.placeholder}` },
        keepOpen: async (done) => {
          await writer.ready;
          await writer.write('partial');
          writer.destroy();
          await done.catch(() => undefined);
        },
      }),
    ).rejects.toThrow();
  });

  it('rejects, in a client that trusts only run B, the leaf of run A', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const a = await addRun(h, { runId: RUN_A, routes: [headerRoute(api.host)] });
    const b = await addRun(h, { runId: RUN_B, routes: [headerRoute(api.host)] });
    await expect(viaProxy(h, a, { target: api.host, trust: b.ca.certPem, path: '/v1/things' })).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
  });
});

describe('createBrokerProxy: undeclared hosts', () => {
  it('tunnels to an undeclared host and adds nothing', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute('declared.example:443')] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: upstream.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(200);
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${run.placeholder}`);
    expect(h.logs.some((l) => l.host === api.host && l.status === 200)).toBe(true);
  });

  it('refuses a private address with 502 before connecting', async () => {
    const api = await apiEcho();
    const h = await startProxy({ allowCidrs: [] });
    const run = await addRun(h, { routes: [headerRoute('declared.example:443')] });
    const t = await tunnel(h, api.host, basic(run.name, run.key));
    expect(t.status).toBe(502);
    expect(api.connections).toBe(0);
    expect(h.logs.at(-1)?.reason).toBe('blocked');
  });
});

describe('createBrokerProxy: git through the broker', () => {
  it('clones and pushes with a placeholder password the broker swaps', async () => {
    const git = await startGitHttp(upstream, { password: REAL });
    cleanups.push(() => git.close());
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [
        headerRoute(git.host, {
          methods: ['GET', 'POST'],
          paths: ['/repo.git/**'],
          attach: { kind: 'basic', username: 'x-access-token' },
        }),
      ],
    });
    const ca = await caFile(run.ca, 'ca-git.pem');
    const work = join(tmp, `work-${Date.now()}`);
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      HTTPS_PROXY: `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
    };
    const run_git = (args: string[], cwd?: string): Promise<{ code: number; err: string }> =>
      new Promise((resolve) => {
        execFile(
          'git',
          [
            '-c',
            `http.sslCAInfo=${ca}`,
            '-c',
            'http.proxyAuthMethod=basic',
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@e.test',
            ...args,
          ],
          { env, ...(cwd ? { cwd } : {}) },
          (err, _out, stderr) => resolve({ code: err === null ? 0 : 1, err: stderr }),
        );
      });
    const url = `https://x:${run.placeholder}@${git.host}/repo.git`;
    const clone = await run_git(['clone', url, work]);
    expect(clone.err).not.toContain('fatal');
    expect(clone.code).toBe(0);
    await run_git(['commit', '--allow-empty', '-m', 'second'], work);
    const push = await run_git(['push', 'origin', 'HEAD:refs/heads/feature'], work);
    expect(push.code).toBe(0);
    const seen = git.requests.map((r) => r.headers.authorization).filter((a) => a !== undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a === `Basic ${Buffer.from(`x-access-token:${REAL}`).toString('base64')}`)).toBe(true);
  });
});

describe('createBrokerProxy: logs', () => {
  it('holds no value, key, query, header or body in a log line', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [headerRoute(api.host), headerRoute(api.host, { index: 1, attach: { kind: 'query', name: 'k' } })],
    });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'POST',
      path: `/v1/things?secret-query=1`,
      headers: { authorization: `Bearer ${run.placeholder}`, 'x-secret-header': 'header-secret' },
      body: 'body-secret',
    });
    await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, path: '/nope' });
    await tunnel(h, api.host, basic(run.name, 'wrong-key-value'));
    const text = JSON.stringify(h.logs);
    expect(h.logs.length).toBeGreaterThanOrEqual(3);
    for (const secret of [
      REAL,
      run.key,
      run.placeholder,
      'secret-query',
      'header-secret',
      'body-secret',
      'wrong-key-value',
    ]) {
      expect(text).not.toContain(secret);
    }
    const first = h.logs.find((l) => l.status === 200);
    expect(first).toMatchObject({
      orgId: ORG_A,
      subject: 'run',
      subjectId: RUN_A,
      host: api.host,
      method: 'POST',
      route: 0,
    });
  });

  it('keeps two runs of two orgs apart (the key of run A does not open run B)', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const a = await addRun(h, { orgId: ORG_A, runId: RUN_A, routes: [headerRoute(api.host)] });
    const b = await addRun(h, { orgId: ORG_B, runId: RUN_B, routes: [headerRoute(api.host)], value: OTHER_REAL });
    const cross = await tunnel(h, api.host, basic(b.name, a.key));
    expect(cross.status).toBe(407);
    await viaProxy(h, b, {
      target: api.host,
      trust: b.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${b.placeholder}` },
    });
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${OTHER_REAL}`);
  });
});
