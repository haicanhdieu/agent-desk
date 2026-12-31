import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest, Server as HttpServer, ServerResponse } from 'node:http';
import { connect as netConnect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect as tlsConnect, createServer as createTlsServer } from 'node:tls';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GrantReader,
  GrantWriter,
  MemoryGrantBackend,
  compileGrant,
  createBrokerProxy,
  createCommentBook,
  createKubePodDirectory,
  createRunCa,
  grantSecretName,
  hashProxyKey,
  newCollectKey,
  newPlaceholder,
  newProxyKey,
  skipPodDirectory,
  type BrokerLimits,
  type BrokerLogLine,
  type BrokerProxyOptions,
  type CommentBook,
  type PodDirectory,
  type CompiledRoute,
  type CompiledSwapRoute,
  type Grant,
  type PemPair,
} from '../../src/broker';
import { issueLeaf } from '../../src/broker/ca';
import type { CoreV1Api, V1Pod, Watch } from '@kubernetes/client-node';
import { githubProvider } from '@agentdesk/plugin-github-scm';
import { gitlabProvider } from '@agentdesk/plugin-gitlab-scm';
import {
  PodAccessSchema,
  type ConnectionContext,
  type PodAccess,
  type PodAccessRun,
  type ProviderPackage,
} from '@agentdesk/plugin-sdk';
import { trelloProvider } from '@agentdesk/plugin-trello-tracker';
import {
  ORG_A,
  ORG_B,
  PROJECT,
  RUNS_NAMESPACE,
  RUN_A,
  RUN_B,
  SOURCE_POD_CASES,
  runPodLabels,
  type PodEvent,
  type PodSpec,
} from './source-pod-cases';
import {
  createUpstreamCa,
  startApiEcho,
  startChunkWriter,
  startDouble,
  startGitHttp,
  startTrelloApi,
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

/** A reader whose grants fail when the broker reads their values: the one way to break a request mid-flight. */
class ValueBreakingReader extends GrantReader {
  override async read(name: string): ReturnType<GrantReader['read']> {
    const grant = await super.read(name);
    if (grant === null) return null;
    return {
      ...grant,
      get values(): Grant['values'] {
        throw new Error('values unreadable');
      },
    };
  }
}

async function startProxy(
  o: {
    allowCidrs?: string[];
    skipPodCheck?: boolean;
    pods?: PodDirectory;
    breakValues?: boolean;
    resolve?: () => Promise<string[]>;
    dial?: BrokerProxyOptions['dial'];
    limits?: Partial<BrokerLimits>;
    commentBook?: CommentBook;
    changeRequestBook?: CommentBook;
  } = {},
): Promise<Harness> {
  const backend = new MemoryGrantBackend();
  const logs: BrokerLogLine[] = [];
  const proxy = createBrokerProxy({
    grants: new (o.breakValues === true ? ValueBreakingReader : GrantReader)(backend, { ttlMs: 0, clock }),
    pods: o.pods ?? skipPodDirectory(),
    runsNamespace: RUNS_NAMESPACE,
    skipPodCheck: o.skipPodCheck ?? true,
    allowCidrs: o.allowCidrs ?? LOOPBACK,
    upstreamCa: [upstream.ca.certPem],
    resolve: o.resolve ?? (() => Promise.resolve(['127.0.0.1'])),
    log: (line) => logs.push(line),
    clock,
    ...(o.dial ? { dial: o.dial } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.commentBook ? { commentBook: o.commentBook } : {}),
    ...(o.changeRequestBook ? { changeRequestBook: o.changeRequestBook } : {}),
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

function headerRoute(host: string, extra: Partial<CompiledSwapRoute> = {}): CompiledSwapRoute {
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
  from?: string,
): Promise<{ status: number; head: string; socket: Socket }> {
  const socket = netConnect({ port: h.port, host: '127.0.0.1', ...(from ? { localAddress: from } : {}) });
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
    from?: string;
    keepOpen?: (done: Promise<Reply>) => Promise<void>;
  },
): Promise<Reply> {
  const t = await tunnel(h, o.target, basic(run.name, run.key), o.from);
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

const toPod = (p: PodSpec): V1Pod => ({
  metadata: { uid: p.uid, name: p.name, namespace: p.namespace ?? RUNS_NAMESPACE, labels: p.labels },
  status: { podIP: p.ip, phase: p.phase ?? 'Running' },
});

/** A real pod directory fed by a fake list and watch: the events are replayed like the cluster sent them. */
async function directory(initial: PodSpec[], events: PodEvent[] = []): Promise<PodDirectory> {
  let cb: (phase: string, obj: V1Pod) => void = () => undefined;
  const api = {
    listNamespacedPod: () => Promise.resolve({ metadata: { resourceVersion: '1' }, items: initial.map(toPod) }),
  } as unknown as CoreV1Api;
  const watch = {
    watch: (_p: string, _q: unknown, onEvent: typeof cb) => {
      cb = onEvent;
      return Promise.resolve({ abort: () => undefined } as unknown as AbortController);
    },
  } as unknown as Watch;
  const dir = await createKubePodDirectory({ api, watch, runsNamespace: RUNS_NAMESPACE });
  for (const e of events) cb(e.phase, toPod(e.pod));
  cleanups.push(() => dir.close());
  return dir;
}

const podOf = (orgId: string, runId: string, ip: string): PodSpec => ({
  uid: `uid-${runId}`,
  name: `run-${runId}`,
  ip,
  labels: runPodLabels(orgId, runId),
});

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

  it('swaps a "token <placeholder>" header when a second route on the same slot declares the token prefix', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [
        headerRoute(api.host),
        headerRoute(api.host, { index: 1, attach: { kind: 'header', name: 'authorization', prefix: 'token ' } }),
      ],
    });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'GET',
      path: '/v1/thing',
      headers: { authorization: `token ${run.placeholder}` },
    });
    expect(api.requests[0]?.headers.authorization).toBe(`token ${REAL}`);
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'GET',
      path: '/v1/thing',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(api.requests[1]?.headers.authorization).toBe(`Bearer ${REAL}`);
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

  it('forwards an unmatched path with no credential', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: '/admin',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(200);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.headers.authorization).toBeUndefined();
    expect(JSON.stringify(api.requests[0])).not.toContain(run.placeholder);
    noValue(JSON.stringify(api.requests[0]));
  });

  it('forwards an unmatched method with no credential', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'DELETE',
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(200);
    expect(api.requests[0]?.headers.authorization).toBeUndefined();
    expect(h.logs.some((l) => l.unmatched === 'method' && l.reason === undefined)).toBe(true);
  });

  it('removes a placeholder from a Basic header and a query pair of an unmatched request and keeps the rest', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: `/other?key=${run.placeholder}&keep=1`,
      headers: {
        authorization: `Basic ${Buffer.from(`u:${run.placeholder}`).toString('base64')}`,
        'x-own': 'mine',
        'x-ph': run.placeholder,
      },
    });
    const got = api.requests[0];
    expect(got?.headers.authorization).toBeUndefined();
    expect(got?.headers['x-ph']).toBeUndefined();
    expect(got?.headers['x-own']).toBe('mine');
    expect(got?.url).toBe('/other?keep=1');
  });

  it('forwards the pod own credential and a placeholder in the body of an unmatched request unchanged', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'POST',
      path: '/other',
      headers: { authorization: 'Bearer pod-own-token' },
      body: `see ${run.placeholder}`,
    });
    expect(api.requests[0]?.headers.authorization).toBe('Bearer pod-own-token');
    expect(api.requests[0]?.body).toBe(`see ${run.placeholder}`);
  });

  it('forwards a dot-segment or double-slash path as sent, without a credential', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const headers = { authorization: `Bearer ${run.placeholder}` };
    for (const path of ['/other/%2e%2e/v1/a', '/other/../v1/a', '//v1/a']) {
      const reply = await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, path, headers });
      expect(reply.status).toBe(200);
    }
    expect(api.requests.map((r) => r.url)).toEqual(['/other/%2e%2e/v1/a', '/other/../v1/a', '//v1/a']);
    for (const r of api.requests) expect(r.headers.authorization).toBeUndefined();
  });

  it('still answers 502 for a blocked address and 400 for Upgrade on an unmatched request', async () => {
    const api = await apiEcho();
    const h = await startProxy({ resolve: () => Promise.resolve(['10.1.2.3']), allowCidrs: [] });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const blocked = await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, path: '/other' });
    expect(blocked.status).toBe(502);
    const h2 = await startProxy();
    const run2 = await addRun(h2, { routes: [headerRoute(api.host)] });
    const up = await viaProxy(h2, run2, {
      target: api.host,
      trust: run2.ca.certPem,
      path: '/other',
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    });
    expect(up.status).toBe(400);
    expect(api.requests).toHaveLength(0);
  });

  it('passes an unmatched response through without scrubbing and keeps its length and redirect', async () => {
    const d = await startDouble(upstream, (_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'https://elsewhere.example/x');
      res.setHeader('content-encoding', 'x-custom');
      res.end('abc');
    });
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host)] });
    const reply = await viaProxy(h, run, { target: d.host, trust: run.ca.certPem, path: '/other' });
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe('https://elsewhere.example/x');
    expect(reply.headers['content-encoding']).toBe('x-custom');
    expect(reply.headers['content-length']).toBe('3');
    expect(reply.body).toBe('abc');
  });

  it('delivers a chunked DELETE body of an unmatched request complete', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      method: 'DELETE',
      path: '/other',
      headers: { 'transfer-encoding': 'chunked' },
      body: 'payload-body',
    });
    expect(reply.status).toBe(200);
    expect(api.requests[0]?.body).toBe('payload-body');
  });

  it('treats an unmatched request on a setup-test grant like one on a run grant', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const testId = '7a1c2d3e-0000-4000-8000-00000000a001';
    await h.writer.write({ ...run.grant, subject: 'setup-test', subjectId: testId });
    const reply = await viaProxy(
      h,
      { name: grantSecretName(ORG_A, 'setup-test', testId), key: run.key },
      {
        target: api.host,
        trust: run.ca.certPem,
        path: '/other',
        headers: { authorization: `Bearer ${run.placeholder}` },
      },
    );
    expect(reply.status).toBe(200);
    expect(api.requests[0]?.headers.authorization).toBeUndefined();
    expect(JSON.stringify(api.requests[0])).not.toContain(run.placeholder);
    noValue(JSON.stringify(api.requests[0]));
  });

  it('forwards an absolute-form request path as sent, without a credential', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const path = `https://${api.host}/v1/things`;
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path,
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(200);
    expect(api.requests[0]?.url).toBe(path);
    expect(api.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('answers 502 when the upstream certificate of an unmatched request is not signed by a trusted root', async () => {
    const stranger = await createUpstreamCa();
    const d = await startDouble(upstream, (_req, res) => res.end('x'), { leafFrom: stranger.ca });
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host)] });
    const reply = await viaProxy(h, run, { target: d.host, trust: run.ca.certPem, path: '/other' });
    expect(reply.status).toBe(502);
    expect(d.requests).toHaveLength(0);
    expect(h.logs.at(-1)).toMatchObject({ unmatched: 'path', reason: 'upstream' });
  });

  it('logs an unmatched request as unmatched with no path, query, placeholder or value', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: `/secret-path?secret-query=${run.placeholder}`,
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(h.logs.at(-1)).toMatchObject({ unmatched: 'path', status: 200 });
    const text = JSON.stringify(h.logs);
    for (const secret of [REAL, run.key, run.placeholder, 'secret-path', 'secret-query']) {
      expect(text).not.toContain(secret);
    }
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
    const pods = await directory([podOf(ORG_B, RUN_B, '127.0.0.1')]);
    const h = await startProxy({ skipPodCheck: false, pods });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const t = await tunnel(h, api.host, basic(run.name, run.key));
    expect(t.status).toBe(407);
    expect(h.logs.at(-1)?.reason).toBe('wrong_pod');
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

/** Opens a raw connection and reports what the proxy did with it: bytes back, how it ended, the status of a CONNECT. */
async function rawConnect(h: Harness, auth: string): Promise<{ bytes: number; status: number | null }> {
  const socket = netConnect({ port: h.port, host: '127.0.0.1' });
  cleanups.push(() => void socket.destroy());
  let bytes = 0;
  let head = '';
  socket.on('data', (c: Buffer) => {
    bytes += c.length;
    head += c.toString('latin1');
  });
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const firstData = new Promise<void>((resolve) => socket.once('data', () => resolve()));
  socket.write(`CONNECT localhost:1 HTTP/1.1\r\nHost: localhost:1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
  await Promise.race([closed, firstData]);
  return { bytes, status: head.startsWith('HTTP/') ? Number(head.slice(9, 12)) : null };
}

describe('createBrokerProxy: connection guard', () => {
  for (const c of SOURCE_POD_CASES) {
    it(`source pod guard: ${c.name}`, async () => {
      const at = (ip: string | undefined): string | undefined => (ip === c.ip ? '127.0.0.1' : ip);
      const events = c.events.map((e) => ({ ...e, pod: { ...e.pod, ip: at(e.pod.ip) } }));
      const pods = await directory([], events);
      const api = await apiEcho();
      const h = await startProxy({ skipPodCheck: c.skip ?? false, pods });
      const run = await addRun(h, { routes: [headerRoute(api.host)] });
      const got = await rawConnect(h, basic(run.name, 'not-the-key'));
      if (c.result === 'not_run_pod') {
        expect(got).toEqual({ bytes: 0, status: null });
        expect(h.logs).toEqual([{ reason: 'not_run_pod' }]);
      } else {
        expect(got.status).toBe(407);
      }
      expect(api.connections).toBe(0);
    });
  }

  it('answers a sandbox pod with a bad key 407 and a good key 200', async () => {
    const api = await apiEcho();
    const pods = await directory([podOf(ORG_A, RUN_A, '127.0.0.1')]);
    const h = await startProxy({ skipPodCheck: false, pods });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    expect((await tunnel(h, api.host, basic(run.name, newProxyKey()))).status).toBe(407);
    expect((await tunnel(h, api.host, basic(run.name, run.key))).status).toBe(200);
  });

  it('lets an unknown address reach the per-request check in fake mode', async () => {
    const api = await apiEcho();
    const h = await startProxy({ skipPodCheck: true });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    expect((await tunnel(h, api.host, basic(run.name, newProxyKey()))).status).toBe(407);
    expect(h.logs.at(-1)?.reason).toBe('bad_key');
    expect((await tunnel(h, api.host, basic(run.name, run.key))).status).toBe(200);
  });
});

const RUN_FACTS = (repoPath: string, ticketRef: string): PodAccessRun => ({ repoPath, ticketRef, boardPath: null });

/** A plugin defined in the test: it declares its own loopback host and one route per scm path and board card. */
function scmAndBoard(host: string, value: string): PodAccess {
  return PodAccessSchema.parse({
    credentials: [{ id: 'token', value }],
    routes: [
      {
        credentialId: 'token',
        hosts: [host],
        methods: ['GET'],
        paths: ['/repos/{repoPath}/**'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
      },
      {
        credentialId: 'token',
        hosts: [host],
        methods: ['GET'],
        paths: ['/cards/{ticketRef}'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
      },
    ],
    env: [{ name: 'TOKEN', credentialId: 'token' }],
  });
}

async function addCompiled(
  h: Harness,
  o: { orgId: string; runId: string; access: PodAccess; facts: PodAccessRun; partKey?: 'code' | 'board' },
): Promise<Run> {
  const key = newProxyKey();
  const ca = await createRunCa({ clock, validForMs: 3_600_000 });
  const compiled = compileGrant({ parts: [{ partKey: o.partKey ?? 'code', access: o.access }], run: o.facts });
  const grant: Grant = {
    version: 1,
    orgId: o.orgId,
    projectId: PROJECT,
    subject: 'run',
    subjectId: o.runId,
    routes: compiled.routes,
    values: compiled.values,
    placeholders: compiled.placeholders,
    proxyKeySha256: hashProxyKey(key),
    ca,
    createdAt: new Date().toISOString(),
  };
  await h.writer.write(grant);
  const placeholder = compiled.env[0]?.value ?? '';
  return { name: grantSecretName(o.orgId, 'run', o.runId), key, ca, placeholder, grant };
}

describe('createBrokerProxy: two orgs', () => {
  const POD_A = '127.0.0.1';
  const POD_B = '127.0.0.2';

  async function twoOrgs() {
    const api = await apiEcho();
    const pods = await directory([podOf(ORG_A, RUN_A, POD_A), podOf(ORG_B, RUN_B, POD_B)]);
    const h = await startProxy({ skipPodCheck: false, pods });
    const a = await addCompiled(h, {
      orgId: ORG_A,
      runId: RUN_A,
      access: scmAndBoard(api.host, REAL),
      facts: RUN_FACTS('org-a/app', 'A-1'),
    });
    const b = await addCompiled(h, {
      orgId: ORG_B,
      runId: RUN_B,
      access: scmAndBoard(api.host, OTHER_REAL),
      facts: RUN_FACTS('org-b/app', 'B-1'),
    });
    return { api, h, a, b };
  }

  const ask = (h: Harness, run: Run, api: UpstreamDouble, from: string, path: string): Promise<Reply> =>
    viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path,
      from,
      headers: { authorization: `Bearer ${run.placeholder}` },
    });

  it('answers 407 to the key of run A from the pod of run B', async () => {
    const { api, h, a } = await twoOrgs();
    const t = await tunnel(h, api.host, basic(a.name, a.key), POD_B);
    expect(t.status).toBe(407);
    expect(h.logs.at(-1)?.reason).toBe('wrong_pod');
    expect((await tunnel(h, api.host, basic(a.name, a.key), POD_A)).status).toBe(200);
  });

  it('answers 407 to the key of run A after its grant is removed', async () => {
    const { api, h, a } = await twoOrgs();
    await h.writer.remove(ORG_A, 'run', RUN_A);
    expect((await tunnel(h, api.host, basic(a.name, a.key), POD_A)).status).toBe(407);
  });

  it('sends no credential of either org when run B asks for the repo or the card of run A, and the reverse', async () => {
    const { api, h, a, b } = await twoOrgs();
    const replies = [
      await ask(h, b, api, POD_B, '/repos/org-a/app/info'),
      await ask(h, b, api, POD_B, '/cards/A-1'),
      await ask(h, a, api, POD_A, '/repos/org-b/app/info'),
      await ask(h, a, api, POD_A, '/cards/B-1'),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(api.requests).toHaveLength(4);
    for (const r of api.requests) {
      const wire = JSON.stringify(r);
      for (const secret of [REAL, OTHER_REAL, a.placeholder, b.placeholder]) {
        expect(wire).not.toContain(secret);
        expect(wire).not.toContain(encodeURIComponent(secret));
      }
      expect(r.headers.authorization).toBeUndefined();
    }
  });

  it('swaps each org its own value on its own repo and card', async () => {
    const { api, h, a, b } = await twoOrgs();
    expect((await ask(h, a, api, POD_A, '/repos/org-a/app/info')).status).toBe(200);
    expect((await ask(h, b, api, POD_B, '/cards/B-1')).status).toBe(200);
    expect(api.requests.map((r) => r.headers.authorization)).toEqual([`Bearer ${REAL}`, `Bearer ${OTHER_REAL}`]);
  });
});

describe('createBrokerProxy: a plugin the broker has never seen', () => {
  // Defined here only: the broker and the grant compile name no provider.
  const newPlugin = (host: string): { podAccess(): PodAccess } => ({
    podAccess: () =>
      PodAccessSchema.parse({
        credentials: [{ id: 'token', value: REAL }],
        routes: [
          {
            credentialId: 'token',
            hosts: [host],
            methods: ['GET', 'POST'],
            paths: ['/hdr/**'],
            attach: { kind: 'header', name: 'x-api-key' },
          },
          {
            credentialId: 'token',
            hosts: [host],
            methods: ['GET'],
            paths: ['/basic/**'],
            attach: { kind: 'basic', username: 'svc' },
          },
          {
            credentialId: 'token',
            hosts: [host],
            methods: ['GET'],
            paths: ['/query/{ticketRef}'],
            attach: { kind: 'query', name: 'key' },
          },
        ],
        env: [{ name: 'NEW_TOKEN', credentialId: 'token' }],
      }),
  });

  async function setup() {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addCompiled(h, {
      orgId: ORG_A,
      runId: RUN_A,
      access: newPlugin(api.host).podAccess(),
      facts: RUN_FACTS('x/y', 'T-9'),
    });
    const go = (o: {
      method?: string;
      path: string;
      headers?: Record<string, string>;
      body?: string;
    }): Promise<Reply> => viaProxy(h, run, { target: api.host, trust: run.ca.certPem, ...o });
    return { api, run, go };
  }

  it('swaps into the header slot the plugin named', async () => {
    const { api, run, go } = await setup();
    const r = await go({ path: '/hdr/a', headers: { 'x-api-key': run.placeholder } });
    expect(r.status).toBe(200);
    expect(api.requests[0]?.headers['x-api-key']).toBe(REAL);
  });

  it('swaps into the Basic password the plugin named', async () => {
    const { api, run, go } = await setup();
    const wire = (v: string): string => `Basic ${Buffer.from(`svc:${v}`).toString('base64')}`;
    const r = await go({ path: '/basic/a', headers: { authorization: wire(run.placeholder) } });
    expect(r.status).toBe(200);
    expect(api.requests[0]?.headers.authorization).toBe(wire(REAL));
  });

  it('swaps into the query parameter the plugin named', async () => {
    const { api, run, go } = await setup();
    const r = await go({ path: `/query/T-9?key=${run.placeholder}` });
    expect(r.status).toBe(200);
    expect(api.requests[0]?.url).toBe(`/query/T-9?key=${encodeURIComponent(REAL)}`);
  });

  it('sends another path or method with no real value and no placeholder', async () => {
    const { api, run, go } = await setup();
    expect((await go({ path: '/other', headers: { 'x-api-key': run.placeholder } })).status).toBe(200);
    const basicAuth = `Basic ${Buffer.from(`svc:${run.placeholder}`).toString('base64')}`;
    expect((await go({ method: 'POST', path: '/basic/a', headers: { authorization: basicAuth } })).status).toBe(200);
    expect((await go({ path: '/query/T-8?key=' + run.placeholder })).status).toBe(200);
    expect(api.requests).toHaveLength(3);
    for (const r of api.requests) {
      const wire = JSON.stringify(r);
      expect(wire).not.toContain(REAL);
      expect(wire).not.toContain(run.placeholder);
    }
    expect(api.requests[2]?.url).toBe('/query/T-8');
  });

  it('sends a path whose dot segments lead back into a route as sent, with no credential', async () => {
    const { api, run, go } = await setup();
    const headers = { 'x-api-key': run.placeholder };
    expect((await go({ path: '/other/%2e%2e/hdr/a', headers })).status).toBe(200);
    expect((await go({ path: '/other/../hdr/a', headers })).status).toBe(200);
    expect(api.requests.map((r) => r.url)).toEqual(['/other/%2e%2e/hdr/a', '/other/../hdr/a']);
    for (const r of api.requests) expect(r.headers['x-api-key']).toBeUndefined();
  });

  it('answers 502 and writes its log line when the request cannot be built', async () => {
    const api = await apiEcho();
    const h = await startProxy({ breakValues: true });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const r = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(r.status).toBe(502);
    expect(api.requests).toHaveLength(0);
    expect(h.logs.at(-1)).toMatchObject({ status: 502, reason: 'upstream', host: api.host });
  });

  it('leaves the placeholder untouched in a body and in another header', async () => {
    const { api, run, go } = await setup();
    const r = await go({
      method: 'POST',
      path: '/hdr/a',
      headers: { 'x-api-key': run.placeholder, 'x-other': run.placeholder },
      body: `p=${run.placeholder}`,
    });
    expect(r.status).toBe(200);
    expect(api.requests[0]?.headers['x-other']).toBe(run.placeholder);
    expect(api.requests[0]?.body).toBe(`p=${run.placeholder}`);
  });
});

/** A TCP server that accepts and never says a word: a peer that hangs. */
async function startSilent(): Promise<{ port: number }> {
  const held = new Set<Socket>();
  const server = createTcpServer((s) => {
    held.add(s);
    s.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    for (const s of held) s.destroy();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port };
}

const closedWithin = (socket: Socket, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
    socket.resume();
  });

describe('createBrokerProxy: limits on a pod', () => {
  it('closes a connection that sends nothing', async () => {
    const h = await startProxy({ limits: { idleMs: 100 } });
    const socket = netConnect({ port: h.port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    cleanups.push(() => void socket.destroy());
    expect(await closedWithin(socket, 3000)).toBe(true);
  });

  it('closes a tunnel whose client never starts the TLS handshake', async () => {
    const api = await apiEcho();
    const h = await startProxy({ limits: { handshakeMs: 100 } });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const t = await tunnel(h, api.host, basic(run.name, run.key));
    expect(t.status).toBe(200);
    expect(await closedWithin(t.socket, 3000)).toBe(true);
  });

  it('closes a plain tunnel that carries no traffic', async () => {
    const silent = await startSilent();
    const h = await startProxy({ limits: { idleMs: 150 } });
    const run = await addRun(h, { routes: [headerRoute('declared.test')] });
    const t = await tunnel(h, `localhost:${silent.port}`, basic(run.name, run.key));
    expect(t.status).toBe(200);
    expect(await closedWithin(t.socket, 3000)).toBe(true);
  });

  it('closes a request on a declared host whose headers never finish, even while bytes keep coming', async () => {
    const api = await apiEcho();
    const h = await startProxy({ limits: { headersMs: 200, requestMs: 400 } });
    const run = await addRun(h, { routes: [headerRoute(api.host)] });
    const t = await tunnel(h, api.host, basic(run.name, run.key));
    expect(t.status).toBe(200);
    t.socket.resume();
    const tls = tlsConnect({ socket: t.socket, servername: api.host.split(':')[0] ?? '', ca: run.ca.certPem });
    tls.on('error', () => undefined);
    cleanups.push(() => void tls.destroy());
    tls.write(`GET /v1/things HTTP/1.1\r\nhost: ${api.host}\r\n`);
    const drip = setInterval(() => {
      if (!tls.destroyed) tls.write('x-a: b\r\n');
    }, 50);
    cleanups.push(() => clearInterval(drip));
    expect(await closedWithin(tls, 3000)).toBe(true);
    clearInterval(drip);
    expect(api.requests).toHaveLength(0);
  });

  it('close() also closes the inner server so its check timer stops', async () => {
    const closed = new Set<unknown>();
    const real = HttpServer.prototype.close;
    const spy = vi.spyOn(HttpServer.prototype, 'close').mockImplementation(function (this: HttpServer, cb) {
      closed.add(this);
      return real.call(this, cb);
    });
    try {
      await startProxy();
      await cleanups.pop()?.();
      expect(closed.size).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps a plain tunnel that carries traffic open past idleMs', async () => {
    const echo = createTcpServer((s) => {
      s.on('error', () => undefined);
      s.pipe(s);
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => void echo.close());
    const h = await startProxy({ limits: { idleMs: 900 } });
    const run = await addRun(h, { routes: [headerRoute('declared.test')] });
    const t = await tunnel(h, `localhost:${(echo.address() as AddressInfo).port}`, basic(run.name, run.key));
    expect(t.status).toBe(200);
    t.socket.resume();
    for (let i = 0; i < 12; i++) {
      t.socket.write('ping');
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(t.socket.destroyed).toBe(false);
  });

  it('keeps a slow but steady response on a declared host open past idleMs', async () => {
    const chunk = 'tick '.repeat(40);
    const writer = await startChunkWriter(upstream);
    cleanups.push(() => writer.double.close());
    const h = await startProxy({ limits: { idleMs: 900 } });
    const run = await addRun(h, { routes: [headerRoute(writer.double.host)] });
    const reply = await viaProxy(h, run, {
      target: writer.double.host,
      trust: run.ca.certPem,
      path: '/v1/stream',
      headers: { authorization: `Bearer ${run.placeholder}` },
      keepOpen: async () => {
        await writer.ready;
        // Each chunk exceeds the scrubber's hold-back (longest form length - 1), so output leaves at once.
        for (let i = 0; i < 12; i++) {
          await writer.write(chunk);
          await new Promise((r) => setTimeout(r, 100));
        }
        writer.end();
      },
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(chunk.repeat(12));
  });

  it('ends a request whose upstream goes silent after the handshake, and logs it as an upstream failure', async () => {
    const stall = await startDouble(upstream, () => undefined);
    cleanups.push(() => void stall.close());
    const h = await startProxy({ limits: { idleMs: 200 } });
    const run = await addRun(h, { routes: [headerRoute(stall.host)] });
    const outcome = await Promise.race([
      viaProxy(h, run, {
        target: stall.host,
        trust: run.ca.certPem,
        path: '/v1/things',
        headers: { authorization: `Bearer ${run.placeholder}` },
      }).then(
        (r) => `status ${r.status}`,
        () => 'closed',
      ),
      new Promise<string>((r) => setTimeout(() => r('hung'), 3000)),
    ]);
    expect(outcome).not.toBe('hung');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.logs.some((l) => l.reason === 'upstream')).toBe(true);
  });

  it('logs a connection refused by the total cap', async () => {
    const h = await startProxy({ limits: { maxConnections: 1 } });
    const first = netConnect({ port: h.port, host: '127.0.0.1' });
    first.on('error', () => undefined);
    cleanups.push(() => void first.destroy());
    await new Promise<void>((resolve) => first.once('connect', () => resolve()));
    const second = netConnect({ port: h.port, host: '127.0.0.1' });
    second.on('error', () => undefined);
    cleanups.push(() => void second.destroy());
    expect(await closedWithin(second, 3000)).toBe(true);
    expect(h.logs).toContainEqual({ reason: 'limit' });
  });

  it('answers 502 when the upstream never completes the TLS handshake', async () => {
    const silent = await startSilent();
    const h = await startProxy({ limits: { connectMs: 150 } });
    const target = `localhost:${silent.port}`;
    const run = await addRun(h, { routes: [headerRoute(target)] });
    const reply = await viaProxy(h, run, {
      target,
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(502);
    expect(h.logs.at(-1)?.reason).toBe('upstream');
  });

  it('refuses a source address past its connection cap and logs it', async () => {
    const h = await startProxy({ limits: { maxConnectionsPerIp: 1 } });
    const first = netConnect({ port: h.port, host: '127.0.0.1' });
    first.on('error', () => undefined);
    cleanups.push(() => void first.destroy());
    await new Promise<void>((resolve) => first.once('connect', () => resolve()));
    const second = netConnect({ port: h.port, host: '127.0.0.1' });
    second.on('error', () => undefined);
    cleanups.push(() => void second.destroy());
    expect(await closedWithin(second, 3000)).toBe(true);
    expect(h.logs).toContainEqual({ reason: 'limit' });
    // The first one is still open, and a slot frees when it closes.
    expect(first.destroyed).toBe(false);
    first.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const third = netConnect({ port: h.port, host: '127.0.0.1' });
    third.on('error', () => undefined);
    cleanups.push(() => void third.destroy());
    expect(await closedWithin(third, 300)).toBe(false);
  });

  it('refuses a connection past the total cap', async () => {
    const h = await startProxy({ limits: { maxConnections: 1 } });
    const first = netConnect({ port: h.port, host: '127.0.0.1' });
    first.on('error', () => undefined);
    cleanups.push(() => void first.destroy());
    await new Promise<void>((resolve) => first.once('connect', () => resolve()));
    const second = netConnect({ port: h.port, host: '127.0.0.1' });
    second.on('error', () => undefined);
    cleanups.push(() => void second.destroy());
    expect(await closedWithin(second, 3000)).toBe(true);
    expect(first.destroyed).toBe(false);
  });
});

describe('createBrokerProxy: a grant name the pod made up', () => {
  it('makes no backend read for a name that is not the name of the source pod', async () => {
    const api = await apiEcho();
    const pods = await directory([podOf(ORG_A, RUN_A, '127.0.0.1')]);
    const h = await startProxy({ skipPodCheck: false, pods });
    const a = await addRun(h, { orgId: ORG_A, runId: RUN_A, routes: [headerRoute(api.host)] });
    const b = await addRun(h, { orgId: ORG_B, runId: RUN_B, routes: [headerRoute(api.host)] });
    let reads = 0;
    const get = h.backend.get.bind(h.backend);
    h.backend.get = (name: string) => {
      reads += 1;
      return get(name);
    };
    for (const name of [b.name, 'org-made-up-grant-1', 'org-made-up-grant-2']) {
      const t = await tunnel(h, api.host, basic(name, b.key));
      expect(t.status).toBe(407);
      expect(h.logs.at(-1)?.reason).toBe('wrong_pod');
    }
    expect(reads).toBe(0);
    expect((await tunnel(h, api.host, basic(a.name, a.key))).status).toBe(200);
    expect(reads).toBe(1);
  });
});

describe('createBrokerProxy: refusals and caches', () => {
  it('cuts a swapped response whose Content-Encoding it cannot decode', async () => {
    const d = await startDouble(upstream, (_req, res) => {
      res.setHeader('content-encoding', 'zstd');
      res.end(`token ${REAL}`);
    });
    cleanups.push(() => d.close());
    const h = await startProxy();
    const run = await addRun(h, { routes: [headerRoute(d.host)] });
    await expect(
      viaProxy(h, run, {
        target: d.host,
        trust: run.ca.certPem,
        path: '/v1/zip',
        headers: { authorization: `Bearer ${run.placeholder}` },
      }),
    ).rejects.toThrow();
    expect(h.logs.at(-1)).toMatchObject({ reason: 'upstream', status: 502 });
  });

  it('refuses a declared host when one of its DNS answers is in a blocked range', async () => {
    const h = await startProxy({ resolve: () => Promise.resolve(['127.0.0.1', '10.0.0.1']) });
    const run = await addRun(h, { routes: [headerRoute('mixed.test:443')] });
    const reply = await viaProxy(h, run, {
      target: 'mixed.test:443',
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(502);
    expect(h.logs.at(-1)?.reason).toBe('blocked');
  });

  it('dials the override address and verifies its name, keeping the declared host', async () => {
    const d = await apiEcho();
    const h = await startProxy({
      resolve: () => Promise.reject(new Error('the declared name must not be looked up')),
      dial: (host, port) =>
        host === 'gw.test' && port === 443
          ? { address: '127.0.0.1', port: d.port, servername: 'localhost' }
          : undefined,
    });
    const run = await addRun(h, { routes: [headerRoute('gw.test:443')] });
    const reply = await viaProxy(h, run, {
      target: 'gw.test:443',
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(200);
    expect(d.requests[0]?.headers).toMatchObject({ host: 'gw.test', authorization: `Bearer ${REAL}` });
  });

  it('refuses an override address in a blocked range', async () => {
    const h = await startProxy({
      allowCidrs: [],
      dial: () => ({ address: '127.0.0.1', port: 1, servername: 'localhost' }),
    });
    const run = await addRun(h, { routes: [headerRoute('gw.test:443')] });
    const reply = await viaProxy(h, run, {
      target: 'gw.test:443',
      trust: run.ca.certPem,
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
    });
    expect(reply.status).toBe(502);
    expect(h.logs.at(-1)?.reason).toBe('blocked');
  });

  it('logs an unmatched method and an unmatched path by the routes of the matched host', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const run = await addRun(h, {
      routes: [
        headerRoute(api.host, { methods: ['GET'] }),
        headerRoute('other.test:443', { index: 1, methods: ['DELETE'] }),
      ],
    });
    const headers = { authorization: `Bearer ${run.placeholder}` };
    await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, method: 'DELETE', path: '/v1/x', headers });
    expect(h.logs.at(-1)?.unmatched).toBe('method');
    await viaProxy(h, run, { target: api.host, trust: run.ca.certPem, path: '/admin', headers });
    expect(h.logs.at(-1)).toMatchObject({ unmatched: 'path', status: 200 });
    expect(h.logs.at(-1)?.reason).toBeUndefined();
  });

  it('keeps the newest leaf certificates and drops the oldest at the cap', async () => {
    const h = await startProxy({ limits: { leafCacheMax: 2 } });
    const hosts = ['a.test', 'b.test', 'c.test'];
    const run = await addRun(h, { routes: [headerRoute('a.test:443', { hosts: hosts.map((x) => `${x}:443`) })] });
    const fingerprint = async (host: string): Promise<string> => {
      const t = await tunnel(h, `${host}:443`, basic(run.name, run.key));
      t.socket.resume();
      const tls = tlsConnect({ socket: t.socket, servername: host, ca: run.ca.certPem });
      cleanups.push(() => void tls.destroy());
      return new Promise((resolve, reject) => {
        tls.once('secureConnect', () => {
          resolve(tls.getPeerCertificate().fingerprint256);
          tls.destroy();
        });
        tls.once('error', reject);
      });
    };
    const a1 = await fingerprint('a.test');
    const b1 = await fingerprint('b.test');
    await fingerprint('c.test');
    expect(await fingerprint('b.test')).toBe(b1);
    expect(await fingerprint('a.test')).not.toBe(a1);
  });
});

/** What a plugin declared, with each host moved to the port of a loopback double (the plugin's routes stay as they are). */
function onPort(access: PodAccess, port: number): PodAccess {
  return { ...access, routes: access.routes.map((r) => ({ ...r, hosts: r.hosts.map((h) => `${h}:${port}`) })) };
}

const PLUGIN_DEPS = {
  config: {},
  fetch: () => Promise.reject(new Error('no network in tests')),
  now: () => new Date('2026-11-12T10:00:00Z'),
  publicOrigin: 'https://desk.test',
  log: { warn: () => undefined },
};
const PLUGIN_CTX: ConnectionContext = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };

async function codeAccess(provider: ProviderPackage, run: PodAccessRun): Promise<PodAccess> {
  const access = await provider.create(PLUGIN_DEPS).code?.podAccess?.(PLUGIN_CTX, { run, workspaceToken: REAL });
  if (!access) throw new Error('the plugin declared no pod access');
  return PodAccessSchema.parse(access);
}

describe('createBrokerProxy: real git per provider (podAccess of the plugin)', () => {
  const CASES = [
    {
      name: 'GitHub',
      provider: githubProvider,
      host: 'github.com',
      repoPath: 'acme/widgets',
      username: 'x-access-token',
    },
    { name: 'GitLab', provider: gitlabProvider, host: 'gitlab.com', repoPath: 'acme/tools/cli', username: 'oauth2' },
  ];

  it.each(CASES)('$name: clones and pushes the run repo with the real token only in the Basic slot', async (c) => {
    const git = await startGitHttp(upstream, {
      password: REAL,
      username: c.username,
      repoPath: c.repoPath,
      hostname: c.host,
    });
    cleanups.push(() => git.close());
    const facts: PodAccessRun = { repoPath: c.repoPath, ticketRef: null, boardPath: null };
    const access = onPort(await codeAccess(c.provider, facts), git.port);
    const h = await startProxy();
    const run = await addCompiled(h, { orgId: ORG_A, runId: RUN_A, access, facts });
    const ca = await caFile(run.ca, `ca-git-${c.host}.pem`);
    const work = join(tmp, `work-${c.host}-${Date.now()}`);
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      HTTPS_PROXY: `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
    };
    const git_ = (args: string[], cwd?: string): Promise<{ code: number; out: string }> =>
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
          (err, stdout, stderr) => resolve({ code: err === null ? 0 : 1, out: `${stdout}\n${stderr}` }),
        );
      });
    const base = `https://x:${run.placeholder}@${c.host}:${git.port}`;

    const clone = await git_(['clone', `${base}/${c.repoPath}.git`, work]);
    expect(clone.code).toBe(0);
    await git_(['commit', '--allow-empty', '-m', 'second'], work);
    const push = await git_(['push', 'origin', 'HEAD:refs/heads/feature'], work);
    expect(push.code).toBe(0);
    noValue(clone.out);
    noValue(push.out);
    expect(await readFile(join(work, '.git', 'config'), 'utf8')).not.toContain(REAL);

    const want = `Basic ${Buffer.from(`${c.username}:${REAL}`).toString('base64')}`;
    // git sends its first request without credentials and retries after the 401, so only the sent ones count.
    const seen = git.requests.map((r) => r.headers.authorization).filter((v) => v !== undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a === want)).toBe(true);
    for (const r of git.requests) {
      expect(r.url).not.toContain(REAL);
      expect(r.body).not.toContain(REAL);
    }

    const before = git.requests.length;
    const other = await git_(['clone', `${base}/acme/other.git`, join(tmp, `other-${c.host}-${Date.now()}`)]);
    expect(other.code).toBe(1);
    noValue(other.out);
    // The request for the other repository reaches the host, which answers it; it carries no credential.
    const sent = git.requests.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) {
      expect(r.headers.authorization).toBeUndefined();
      expect(JSON.stringify(r)).not.toContain(REAL);
    }
  });
});

describe('createBrokerProxy: real Trello read with curl (podAccess of the plugin)', () => {
  const KEY = 'trellokey0123456789abcdef01234567';
  const TOKEN = 'ATTAtrellotoken0123456789abcdef0123456789';
  const BOARD = '5f1a2b3c4d5e6f7a8b9c0d1e';
  const fixture = (name: string): Promise<string> =>
    readFile(new URL(`../../../../plugins/trello-tracker/test/fixtures/${name}`, import.meta.url), 'utf8');

  async function setup() {
    const trello = await startTrelloApi(upstream, {
      hostname: 'api.trello.com',
      idShort: '12',
      card: await fixture('card.json'),
      actions: await fixture('board.actions.json'),
    });
    cleanups.push(() => trello.close());
    const facts: PodAccessRun = { repoPath: null, ticketRef: '12', boardPath: BOARD };
    const ctx: ConnectionContext = { ...PLUGIN_CTX, credential: { apiKey: KEY, token: TOKEN } };
    const declared = await trelloProvider.create(PLUGIN_DEPS).board?.podAccess?.(ctx, { run: facts });
    if (!declared) throw new Error('the plugin declared no pod access');
    const h = await startProxy();
    const run = await addCompiled(h, {
      orgId: ORG_A,
      runId: RUN_A,
      access: onPort(PodAccessSchema.parse(declared), trello.port),
      facts,
      partKey: 'board',
    });
    const ca = await caFile(run.ca, 'ca-trello.pem');
    const keyPh = run.grant.placeholders['board:key'] ?? '';
    const tokenPh = run.grant.placeholders['board:token'] ?? '';
    const read = async (path: string, method = 'GET'): Promise<{ status: string; body: string }> => {
      const out = await curl([
        '--proxy',
        `http://${run.name}:${run.key}@127.0.0.1:${h.port}`,
        '--cacert',
        ca,
        '-X',
        method,
        '-w',
        '\n%{http_code}',
        `https://api.trello.com:${trello.port}${path}${path.includes('?') ? '&' : '?'}key=${keyPh}&token=${tokenPh}`,
      ]);
      const at = out.stdout.lastIndexOf('\n');
      return { status: out.stdout.slice(at + 1), body: out.stdout.slice(0, at) };
    };
    return { trello, read, keyPh, tokenPh };
  }

  it('gives the double the real key and token only in the key and token parameters', async () => {
    const { trello, read, keyPh, tokenPh } = await setup();
    const card = await read('/1/cards/12');
    const actions = await read('/1/cards/12/actions');
    expect([card.status, actions.status]).toEqual(['200', '200']);
    expect(trello.requests).toHaveLength(2);
    for (const r of trello.requests) {
      const url = new URL(r.url, 'https://api.trello.com');
      expect(url.searchParams.get('key')).toBe(KEY);
      expect(url.searchParams.get('token')).toBe(TOKEN);
      expect(url.pathname.includes(KEY) || url.pathname.includes(TOKEN)).toBe(false);
      expect([...url.searchParams.keys()].sort()).toEqual(['key', 'token']);
      expect(JSON.stringify(r.headers)).not.toContain(KEY);
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
      expect(r.body).toBe('');
    }
    expect(keyPh).not.toBe(KEY);
    expect(tokenPh).not.toBe(TOKEN);
  });

  it('prints the card and its comments and no real value', async () => {
    const { read } = await setup();
    const card = await read('/1/cards/12');
    const actions = await read('/1/cards/12/actions');
    expect(card.body).toContain('Fix login');
    expect(actions.body).toContain('second comment');
    for (const text of [card.body, actions.body]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(TOKEN);
    }
  });

  it('sends another card, another board and a method the route does not list with no key, token or placeholder', async () => {
    const { trello, read, keyPh, tokenPh } = await setup();
    expect((await read('/1/cards/13')).status).toBe('404');
    expect((await read('/1/boards/5f1a2b3c4d5e6f7a8b9c0000')).status).toBe('404');
    // The double answers by path only, so a card it knows is 200 whatever the method.
    expect((await read('/1/cards/12', 'DELETE')).status).toBe('200');
    expect((await read('/1/cards/12', 'POST')).status).toBe('200');
    expect(trello.requests.map((r) => r.method)).toEqual(['GET', 'GET', 'DELETE', 'POST']);
    for (const r of trello.requests) {
      const wire = JSON.stringify(r);
      for (const secret of [KEY, TOKEN, keyPh, tokenPh]) expect(wire).not.toContain(secret);
      expect(new URL(r.url, 'https://api.trello.com').search).toBe('');
    }
  });
});

describe('createBrokerProxy: one request, several matching routes', () => {
  const KEY_VALUE = 'real-key-0123456789';
  const TOKEN_VALUE = 'real-token-0123456789';

  async function twoCredentials(routes: (host: string) => CompiledRoute[]) {
    const api = await apiEcho();
    const h = await startProxy();
    const base = await addRun(h, { routes: routes(api.host) });
    const keyPh = newPlaceholder();
    const tokenPh = newPlaceholder();
    const grant: Grant = {
      ...base.grant,
      values: { 'k:key': KEY_VALUE, 'k:token': TOKEN_VALUE },
      placeholders: { 'k:key': keyPh, 'k:token': tokenPh },
    };
    await h.writer.write(grant);
    return { api, h, run: { ...base, grant }, keyPh, tokenPh };
  }

  const queryRoute = (host: string, index: number, credentialKey: string, name: string): CompiledRoute =>
    headerRoute(host, {
      index,
      credentialKey,
      methods: ['GET'],
      paths: ['/1/cards/12'],
      attach: { kind: 'query', name },
    });

  it('swaps the credential of every matching route', async () => {
    const { api, h, run, keyPh, tokenPh } = await twoCredentials((host) => [
      queryRoute(host, 0, 'k:key', 'key'),
      queryRoute(host, 1, 'k:token', 'token'),
    ]);
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: `/1/cards/12?key=${keyPh}&token=${tokenPh}`,
    });
    expect(reply.status).toBe(200);
    const url = new URL(api.requests[0]?.url ?? '', 'https://x.test');
    expect(url.searchParams.get('key')).toBe(KEY_VALUE);
    expect(url.searchParams.get('token')).toBe(TOKEN_VALUE);
    expect(reply.body).not.toContain(KEY_VALUE);
    expect(reply.body).not.toContain(TOKEN_VALUE);
  });

  it('leaves a route untouched when its slot holds no placeholder', async () => {
    const { api, h, run, keyPh } = await twoCredentials((host) => [
      queryRoute(host, 0, 'k:key', 'key'),
      queryRoute(host, 1, 'k:token', 'token'),
    ]);
    const reply = await viaProxy(h, run, {
      target: api.host,
      trust: run.ca.certPem,
      path: `/1/cards/12?key=${keyPh}&token=plain`,
    });
    expect(reply.status).toBe(200);
    const url = new URL(api.requests[0]?.url ?? '', 'https://x.test');
    expect(url.searchParams.get('key')).toBe(KEY_VALUE);
    expect(url.searchParams.get('token')).toBe('plain');
  });
});

describe('createBrokerProxy: answer routes', () => {
  const BODY = '{"access_token":"holder"}';
  const route = (target: string): CompiledRoute => ({
    index: 0,
    hosts: [target],
    methods: ['POST'],
    paths: ['/oauth/token'],
    answer: { status: 201, contentType: 'application/json', body: BODY },
  });

  it('answers itself, opens no upstream connection and logs no body', async () => {
    const api = await apiEcho();
    const h = await startProxy();
    const target = `api.example.test:${api.port}`;
    const run = await addRun(h, { routes: [route(target)] });
    const out = await curl([
      '--cacert',
      await caFile(run.ca, 'answer.pem'),
      '--proxy',
      `http://127.0.0.1:${h.port}`,
      '--proxy-user',
      `${run.name}:${run.key}`,
      '-w',
      '|%{http_code}|%{content_type}',
      '--data',
      'grant_type=refresh_token&refresh_token=typed-by-the-pod',
      `https://${target}/oauth/token`,
    ]);
    expect(out.stdout).toBe(`${BODY}|201|application/json`);
    expect(api.connections).toBe(0);
    await vi.waitFor(() => expect(h.logs.some((l) => l.route === 0 && l.status === 201)).toBe(true));
    const logs = JSON.stringify(h.logs);
    expect(logs).not.toContain('typed-by-the-pod');
    expect(logs).not.toContain('holder');
    noValue(logs);
  });

  it('refuses a body over 64 KiB', async () => {
    const h = await startProxy();
    const target = 'auth.example.test:443';
    const run = await addRun(h, { routes: [route(target)] });
    const reply = await viaProxy(h, run, {
      target,
      trust: run.ca.certPem,
      method: 'POST',
      path: '/oauth/token',
      headers: { 'content-length': String(64 * 1024 + 1) },
      body: 'x'.repeat(64 * 1024 + 1),
    });
    expect(reply.status).toBe(413);
    expect(reply.body).not.toContain('holder');
  });
});

describe('createBrokerProxy: comment replies', () => {
  const PATH = '/repos/acme/web/issues/7/comments';
  const CREATED = JSON.stringify({ id: 4242, body: 'comment-text-marker' });

  /** A code host that answers every call with `body`, and a proxy that remembers what it created. */
  async function setup(
    o: { body?: string | Buffer; status?: number; encoding?: string; limits?: Partial<BrokerLimits> } = {},
  ) {
    const host = await startDouble(upstream, (_req, res) => {
      res.writeHead(o.status ?? 201, {
        'content-type': 'application/json',
        ...(o.encoding === undefined ? {} : { 'content-encoding': o.encoding }),
      });
      res.end(o.body ?? CREATED);
    });
    cleanups.push(() => host.close());
    const book = createCommentBook({ now: () => Date.now() });
    const h = await startProxy({ commentBook: book, ...(o.limits ? { limits: o.limits } : {}) });
    return { host, book, h };
  }

  async function collecting(
    h: Harness,
    host: string,
    o: { orgId?: string; runId?: string; subject?: Grant['subject'] } = {},
  ): Promise<Run & { collectKey: string }> {
    const run = await addRun(h, { ...o, routes: [headerRoute(host, { paths: ['/repos/acme/web/**'] })] });
    const collectKey = newCollectKey();
    const grant: Grant = {
      ...run.grant,
      subject: o.subject ?? 'run',
      collectKey,
      commentReplies: [{ host, path: '/repos/acme/web/issues/*/comments', at: ['id'], id: '^(\\d+)$' }],
    };
    await h.writer.write(grant);
    return { ...run, name: grantSecretName(grant.orgId, grant.subject, grant.subjectId), grant, collectKey };
  }

  const post = (
    h: Harness,
    run: Run,
    target: string,
    o: { method?: string; path?: string; token?: string } = {},
  ): Promise<Reply> =>
    viaProxy(h, run, {
      target,
      trust: run.ca.certPem,
      method: o.method ?? 'POST',
      path: o.path ?? PATH,
      headers: { authorization: `Bearer ${o.token ?? run.placeholder}` },
    });

  /** The request's log line is written when the reply has fully left the broker. */
  const settled = (h: Harness): Promise<void> =>
    vi.waitFor(() => expect(h.logs.some((l) => l.method !== undefined && l.status !== undefined)).toBe(true));

  it('comment reply: records the id of a created comment and forwards the reply unchanged', async () => {
    const { host, book, h } = await setup();
    const run = await collecting(h, host.host);
    const reply = await post(h, run, host.host);
    expect(reply.status).toBe(201);
    expect(reply.body).toBe(CREATED);
    expect(book.list(run.collectKey)).toEqual({ orgId: ORG_A, projectId: PROJECT, runId: RUN_A, ids: ['4242'] });
  });

  it.each([
    [
      'the mutation that adds the comment',
      'mutation C($i:AddCommentInput!){addComment(input:$i){commentEdge{node{url}}}}',
      ['4242'],
    ],
    ['an aliased read', 'query { addComment: node(id: "x") { commentEdge: id } }', undefined],
  ])('comment reply: GraphQL, %s', async (_name, query, ids) => {
    const { host, book, h } = await setup({
      body: JSON.stringify({ data: { addComment: { commentEdge: { node: { url: 'x#issuecomment-4242' } } } } }),
    });
    const base = await collecting(h, host.host);
    const grant: Grant = {
      ...base.grant,
      commentReplies: [
        {
          host: host.host,
          path: '/repos/acme/web/graphql',
          at: ['data', 'addComment', 'commentEdge', 'node', 'url'],
          id: '#issuecomment-(\\d+)$',
          mutation: 'addComment',
        },
      ],
    };
    await h.writer.write(grant);
    const reply = await viaProxy(h, base, {
      target: host.host,
      trust: base.ca.certPem,
      method: 'POST',
      path: '/repos/acme/web/graphql',
      headers: { authorization: `Bearer ${base.placeholder}` },
      body: JSON.stringify({ query }),
    });
    expect(reply.status).toBe(201);
    await settled(h);
    expect(book.list(base.collectKey)?.ids).toEqual(ids);
  });

  it('comment reply: the id is in the book before the client sees the end of the reply', async () => {
    const { host, book, h } = await setup();
    const run = await collecting(h, host.host);
    const events: string[] = [];
    const add = book.add.bind(book);
    vi.spyOn(book, 'add').mockImplementation((...args) => {
      events.push('add');
      add(...args);
    });

    const end = ServerResponse.prototype.end;
    const spy = vi.spyOn(ServerResponse.prototype, 'end').mockImplementation(function (
      this: ServerResponse,
      ...args: unknown[]
    ) {
      events.push('end');
      return Reflect.apply(end, this, args) as ServerResponse;
    });
    cleanups.push(() => spy.mockRestore());
    await post(h, run, host.host);
    // The code host ends its reply, the broker records the id, and only then ends the pod's.
    expect(events).toEqual(['end', 'add', 'end']);
  });

  it.each([
    ['GET', {}, { method: 'GET' }],
    ['a 403 reply', { status: 403 }, {}],
    ['a path no route matched', {}, { path: '/other/issues/7/comments' }],
    ['a request with the pod own token', {}, { token: 'the-pods-own-token' }],
    ['a setup-test grant', {}, {}],
  ])('comment reply: %s records nothing', async (name, answer, request) => {
    const { host, book, h } = await setup(answer);
    const run = await collecting(h, host.host, name === 'a setup-test grant' ? { subject: 'setup-test' } : {});
    const add = vi.spyOn(book, 'add');
    const reply = await post(h, run, host.host, request);
    await settled(h);
    expect(reply.body).toBe(CREATED);
    expect(add).not.toHaveBeenCalled();
  });

  it('comment reply: a reply over the limit, cut off or compressed reaches the client whole and never breaks the call', async () => {
    const zipped = await setup({ body: gzipSync(CREATED), encoding: 'gzip' });
    const a = await collecting(zipped.h, zipped.host.host);
    expect((await post(zipped.h, a, zipped.host.host)).body).toBe(CREATED);
    expect(zipped.book.list(a.collectKey)?.ids).toEqual(['4242']);

    const big = JSON.stringify({ id: 4242, body: 'x'.repeat(600 * 1024) });
    const over = await setup({ body: big });
    const b = await collecting(over.h, over.host.host);
    expect((await post(over.h, b, over.host.host)).body).toBe(big);
    await settled(over.h);
    expect(over.book.list(b.collectKey)).toBeNull();
    expect(over.h.logs.filter((l) => l.reason === 'comment_limit')).toHaveLength(1);

    const writer = await startChunkWriter(upstream, { status: 201 });
    cleanups.push(() => writer.double.close());
    const book = createCommentBook({ now: () => Date.now() });
    const h = await startProxy({ commentBook: book });
    const c = await collecting(h, writer.double.host);
    const cut = viaProxy(h, c, {
      target: writer.double.host,
      trust: c.ca.certPem,
      method: 'POST',
      path: PATH,
      headers: { authorization: `Bearer ${c.placeholder}` },
      keepOpen: async () => {
        await writer.ready;
        await writer.write(CREATED);
        writer.destroy();
      },
    });
    await expect(cut).rejects.toThrow();
    await settled(h);
    expect(book.list(c.collectKey)).toBeNull();
  });

  it('comment reply: one run over its share of the open replies leaves the other runs their claims', async () => {
    const limit = CREATED.length + 10;
    const { host, book, h } = await setup({ limits: { commentCopyPerRunBytes: limit } });
    const writer = await startChunkWriter(upstream, { status: 201 });
    cleanups.push(() => writer.double.close());
    const held = await collecting(h, writer.double.host);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let written = false;
    const first = viaProxy(h, held, {
      target: writer.double.host,
      trust: held.ca.certPem,
      method: 'POST',
      path: PATH,
      headers: { authorization: `Bearer ${held.placeholder}` },
      keepOpen: async () => {
        await writer.ready;
        // Padding keeps the scrubber from holding the whole chunk back.
        await writer.write(' '.repeat(limit));
        written = true;
        await released;
        writer.end();
      },
    });
    await vi.waitFor(() => expect(written).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const other = await collecting(h, host.host, { runId: RUN_B });
    await post(h, other, host.host);
    expect(book.list(other.collectKey)?.ids).toEqual(['4242']);
    const same = await collecting(h, host.host);
    expect((await post(h, same, host.host)).body).toBe(CREATED);
    expect(book.list(same.collectKey)).toBeNull();
    release();
    await first;
    await post(h, same, host.host);
    expect(book.list(same.collectKey)?.ids).toEqual(['4242']);
  });

  it.each([
    ['a large read', 'query { repository { id } }', 0],
    ['a large comment mutation', 'mutation { addComment(input: $i) { commentEdge { node { url } } } }', 1],
  ])('comment reply: GraphQL, %s over the limit logs comment_limit %#', async (_name, query, lines) => {
    const { host, h } = await setup({ body: JSON.stringify({ data: 'x'.repeat(600 * 1024) }) });
    const base = await collecting(h, host.host);
    const path = '/repos/acme/web/graphql';
    await h.writer.write({
      ...base.grant,
      commentReplies: [{ host: host.host, path, at: ['data'], id: '(\\d+)', mutation: 'addComment' }],
    });
    await viaProxy(h, base, {
      target: host.host,
      trust: base.ca.certPem,
      method: 'POST',
      path,
      headers: { authorization: `Bearer ${base.placeholder}` },
      body: JSON.stringify({ query }),
    });
    await settled(h);
    expect(h.logs.filter((l) => l.reason === 'comment_limit')).toHaveLength(lines);
  });

  it('comment reply: over the limit of all open replies there is no claim, and the bytes are given back', async () => {
    const limit = CREATED.length + 10;
    const { host, book, h } = await setup({ limits: { commentCopyTotalBytes: limit } });
    const run = await collecting(h, host.host);
    const writer = await startChunkWriter(upstream, { status: 201 });
    cleanups.push(() => writer.double.close());
    const held = await collecting(h, writer.double.host, { runId: RUN_B });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let written = false;
    const first = viaProxy(h, held, {
      target: writer.double.host,
      trust: held.ca.certPem,
      method: 'POST',
      path: PATH,
      headers: { authorization: `Bearer ${held.placeholder}` },
      keepOpen: async () => {
        await writer.ready;
        // Padding keeps the scrubber from holding the whole chunk back.
        await writer.write(' '.repeat(limit));
        written = true;
        await released;
        writer.end();
      },
    });
    await vi.waitFor(() => expect(written).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await post(h, run, host.host)).body).toBe(CREATED);
    expect(book.list(run.collectKey)).toBeNull();
    release();
    await first;
    await post(h, run, host.host);
    expect(book.list(run.collectKey)?.ids).toEqual(['4242']);
  });

  it('comment reply: run A and run B of two orgs each see only their own ids', async () => {
    let next = 100;
    const host = await startDouble(upstream, (_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: next++ }));
    });
    cleanups.push(() => host.close());
    const book = createCommentBook({ now: () => Date.now() });
    const h = await startProxy({ commentBook: book });
    const a = await collecting(h, host.host, { orgId: ORG_A, runId: RUN_A });
    const b = await collecting(h, host.host, { orgId: ORG_B, runId: RUN_B });
    await post(h, a, host.host);
    await post(h, b, host.host);
    expect(book.list(a.collectKey)).toEqual({ orgId: ORG_A, projectId: PROJECT, runId: RUN_A, ids: ['100'] });
    expect(book.list(b.collectKey)).toEqual({ orgId: ORG_B, projectId: PROJECT, runId: RUN_B, ids: ['101'] });
  });

  it('comment reply: no log line holds the id, the text or the path', async () => {
    for (const body of [CREATED, JSON.stringify({ id: 4242, body: 'comment-text-marker'.repeat(40_000) })]) {
      const { host, h } = await setup({ body });
      const run = await collecting(h, host.host);
      await post(h, run, host.host);
      await settled(h);
      const text = JSON.stringify(h.logs);
      for (const held of ['4242', 'comment-text-marker', 'issues', run.collectKey]) expect(text).not.toContain(held);
    }
  });
});

describe('comment commands: a code plugin for a new host is data only', () => {
  /** What a plugin for a made-up host declares: nothing but data. */
  const stub = (host: string) => ({
    commentCommands: [{ words: ['hosty', 'pr', 'comment'], notWith: ['--web'] }],
    access: {
      credentials: [{ id: 'workspace', value: 'hosty-real-token' }],
      routes: [
        {
          credentialId: 'workspace',
          hosts: [host],
          methods: ['POST' as const],
          paths: ['/api/{repoPath}/notes'],
          attach: { kind: 'header' as const, name: 'authorization', prefix: 'Bearer ' },
        },
      ],
      env: [{ name: 'HOSTY_TOKEN', credentialId: 'workspace' }],
      commentReplies: [{ host, path: '/api/{repoPath}/notes', at: ['note', 'ref'], id: '^note-(\\d+)$' }],
    },
  });

  it('a test code plugin gets both parts by declaring data only', async () => {
    const host = await startDouble(upstream, (_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ note: { ref: 'note-77' } }));
    });
    cleanups.push(() => host.close());
    const plugin = stub(host.host);
    const book = createCommentBook({ now: () => Date.now() });
    const h = await startProxy({ commentBook: book });

    // Broker: the declared reply rule claims the id the host answers with.
    const facts = { repoPath: 'acme/web', ticketRef: null, boardPath: null };
    const compiled = compileGrant({ parts: [{ partKey: 'code', access: plugin.access }], run: facts });
    const added = await addRun(h, { routes: compiled.routes });
    const collectKey = newCollectKey();
    const grant: Grant = {
      ...added.grant,
      values: compiled.values,
      placeholders: compiled.placeholders,
      collectKey,
      commentReplies: compiled.commentReplies,
    };
    await h.writer.write(grant);
    const token = compiled.env[0];
    if (token === undefined) throw new Error('the stub got no placeholder');
    const reply = await viaProxy(h, added, {
      target: host.host,
      trust: added.ca.certPem,
      method: 'POST',
      path: '/api/acme/web/notes',
      headers: { authorization: `Bearer ${token.value}` },
    });
    expect(reply.status).toBe(201);
    expect(book.list(collectKey)?.ids).toEqual(['77']);

    // No broker: the module the runner loads refuses the declared command, told by the env the Job sets.
    const path = join(import.meta.dirname, '../../../../images/runner/agents/comment-guard.mjs');
    const guard = (await import(pathToFileURL(path).href)) as {
      hiddenCommentMessage(i: { toolInput: unknown; env: Record<string, string> }): string | null;
    };
    const env = { AGENTDESK_COMMENT_COMMANDS: JSON.stringify(plugin.commentCommands) };
    const refusal = (command: string) => guard.hiddenCommentMessage({ toolInput: { command }, env });
    expect(refusal('hosty pr comment 5 --body x >/dev/null')).toContain('hides its output');
    expect(refusal('hosty pr comment 5 --body x')).toBeNull();
  });
});

describe('createBrokerProxy: change request replies', () => {
  const LINK = 'https://code.example/acme/web/pull/7';
  const RULES = {
    rest: { path: '/repos/acme/web/pulls', at: ['html_url'] },
    create: {
      path: '/graphql',
      at: ['data', 'createPullRequest', 'pullRequest', 'url'],
      mutation: 'createPullRequest',
    },
    revert: {
      path: '/graphql',
      at: ['data', 'revertPullRequest', 'revertPullRequest', 'url'],
      mutation: 'revertPullRequest',
    },
    gitlabRest: { path: '/api/v4/projects/acme%2Fweb/merge_requests', at: ['web_url'] },
    gitlabGraphql: {
      path: '/api/graphql',
      at: ['data', 'mergeRequestCreate', 'mergeRequest', 'webUrl'],
      mutation: 'mergeRequestCreate',
    },
  } as const;

  async function send(o: {
    rule: keyof typeof RULES;
    reply: unknown;
    query?: string;
    method?: string;
    status?: number;
  }) {
    const host = await startDouble(upstream, (_req, res) => {
      res.writeHead(o.status ?? 201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o.reply));
    });
    cleanups.push(() => host.close());
    const commentBook = createCommentBook({ now: () => Date.now() });
    const changeRequestBook = createCommentBook({ now: () => Date.now() });
    const h = await startProxy({ commentBook, changeRequestBook });
    const run = await addRun(h, { routes: [headerRoute(host.host, { paths: ['/**'] })] });
    const collectKey = newCollectKey();
    const rule = RULES[o.rule];
    await h.writer.write({
      ...run.grant,
      collectKey,
      changeRequestReplies: [{ host: host.host, ...rule, at: [...rule.at] }],
    });
    await viaProxy(h, run, {
      target: host.host,
      trust: run.ca.certPem,
      method: o.method ?? 'POST',
      path: rule.path,
      headers: { authorization: `Bearer ${run.placeholder}` },
      ...(o.query === undefined ? {} : { body: JSON.stringify({ query: o.query }) }),
    });
    await vi.waitFor(() => expect(h.logs.some((l) => l.method !== undefined && l.status !== undefined)).toBe(true));
    return { links: changeRequestBook.list(collectKey)?.ids, comments: commentBook.list(collectKey), logs: h.logs };
  }

  it.each([
    ['GitHub REST', { rule: 'rest', reply: { html_url: LINK } }],
    [
      'GitHub GraphQL create',
      {
        rule: 'create',
        query: 'mutation C($i:X!){createPullRequest(input:$i){pullRequest{id url}}}',
        reply: { data: { createPullRequest: { pullRequest: { url: LINK } } } },
      },
    ],
    [
      'GitHub GraphQL revert',
      {
        rule: 'revert',
        query: 'mutation R($i:X!){revertPullRequest(input:$i){revertPullRequest{url}}}',
        reply: { data: { revertPullRequest: { revertPullRequest: { url: LINK } } } },
      },
    ],
    ['GitLab REST', { rule: 'gitlabRest', reply: { web_url: LINK } }],
    [
      'GitLab GraphQL',
      {
        rule: 'gitlabGraphql',
        query: 'mutation M($i:X!){mergeRequestCreate(input:$i){mergeRequest{webUrl}}}',
        reply: { data: { mergeRequestCreate: { mergeRequest: { webUrl: LINK } } } },
      },
    ],
  ] as const)('change request reply: %s records the whole link', async (_name, call) => {
    const r = await send(call);
    expect(r.links).toEqual([LINK]);
    expect(r.comments).toBeNull();
    expect(JSON.stringify(r.logs)).not.toContain(LINK);
  });

  it.each([
    [
      'a read with an alias',
      {
        rule: 'create',
        query: 'query { createPullRequest: node(id: "x") { pullRequest: id } }',
        reply: { data: { createPullRequest: { pullRequest: { url: LINK } } } },
      },
    ],
    [
      'a GraphQL error',
      {
        rule: 'create',
        query: 'mutation C($i:X!){createPullRequest(input:$i){pullRequest{url}}}',
        reply: { data: { createPullRequest: null }, errors: [{ message: 'already exists' }] },
      },
    ],
    ['a 4xx', { rule: 'rest', status: 422, reply: { html_url: LINK } }],
    ['a GET', { rule: 'rest', method: 'GET', status: 200, reply: { html_url: LINK } }],
    ['a link that is not https', { rule: 'rest', reply: { html_url: 'http://code.example/acme/web/pull/7' } }],
    ['a number in place of the link', { rule: 'rest', reply: { html_url: 7 } }],
  ] as const)('change request reply: %s records nothing', async (_name, call) => {
    expect((await send(call)).links).toBeUndefined();
  });
});

describe('createBrokerProxy: overlapping connection attempts (#788)', () => {
  /**
   * Hands a connection to `port` on `host`, or with `port` 0 on a new one. The first `silent` are accepted and never
   * answered; the rest reach `serve`. `open` counts those open now.
   */
  async function front(o: { host?: string; port?: number; silent?: number; serve?: (s: Socket) => void }) {
    const seen = { connections: 0, open: 0 };
    const held = new Set<Socket>();
    const server = createTcpServer({ pauseOnConnect: true }, (socket) => {
      held.add(socket);
      seen.connections += 1;
      seen.open += 1;
      socket.on('error', () => undefined);
      socket.once('close', () => (seen.open -= 1));
      if (seen.connections <= (o.silent ?? 0) || o.serve === undefined) return void socket.resume();
      o.serve(socket);
    });
    await new Promise<void>((done) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', done));
    cleanups.push(() => {
      for (const s of held) s.destroy();
      server.close();
    });
    return { port: (server.address() as AddressInfo).port, seen };
  }

  /** A TCP pipe to the echo API: TLS passes through it. */
  const toApi = (api: UpstreamDouble) => (socket: Socket) => {
    const up = netConnect(api.port, '127.0.0.1');
    up.on('error', () => socket.destroy());
    socket.on('close', () => up.destroy());
    socket.pipe(up).pipe(socket);
    socket.resume();
  };

  async function declared(port: number, o: Parameters<typeof startProxy>[0] = {}) {
    const h = await startProxy(o);
    const target = `localhost:${port}`;
    const run = await addRun(h, { routes: [headerRoute(target)] });
    const send = (method = 'GET', body?: string) =>
      viaProxy(h, run, {
        target,
        trust: run.ca.certPem,
        method,
        path: '/v1/things',
        headers: {
          authorization: `Bearer ${run.placeholder}`,
          ...(body === undefined ? {} : { 'content-length': String(body.length) }),
        },
        ...(body === undefined ? {} : { body }),
      });
    return { h, send, target, run };
  }

  it.each([
    ['GET', undefined],
    ['POST', 'hello'],
  ])('answers a %s in just over 1 s past a silent first address, sent once', async (method, body) => {
    const api = await apiEcho();
    const silent = await front({ silent: Infinity });
    await front({ host: '::1', port: silent.port, serve: toApi(api) });
    const { send } = await declared(silent.port, {
      resolve: () => Promise.resolve(['127.0.0.1', '::1']),
      allowCidrs: ['127.0.0.0/8', '::1/128'],
    });
    const sent = Date.now();
    expect((await send(method, body)).status).toBe(200);
    expect(Date.now() - sent).toBeGreaterThanOrEqual(950);
    expect(Date.now() - sent).toBeLessThan(8_000);
    expect(api.requests.map((r) => [r.method, r.body])).toEqual([[method, body ?? '']]);
    await vi.waitFor(() => expect(silent.seen.open).toBe(0));
  });

  it('uses a single address again when its first connection stays silent', async () => {
    const api = await apiEcho();
    const once = await front({ silent: 1, serve: toApi(api) });
    const { send } = await declared(once.port);
    expect((await send()).status).toBe(200);
    expect(once.seen.connections).toBe(2);
    expect(api.requests).toHaveLength(1);
  });

  it('gives up with one 502 at 10 s after three connections, none left open', async () => {
    const silent = await front({});
    const { h, send } = await declared(silent.port);
    const sent = Date.now();
    expect((await send()).status).toBe(502);
    expect(Date.now() - sent).toBeGreaterThanOrEqual(9_900);
    expect(silent.seen.connections).toBe(3);
    await vi.waitFor(() => expect(silent.seen.open).toBe(0));
    expect(h.logs.filter((l) => l.reason === 'upstream')).toHaveLength(1);
  }, 20_000);

  it('makes no second attempt for a certificate it does not trust', async () => {
    const other = await createUpstreamCa();
    const api = await startApiEcho(other);
    cleanups.push(() => api.close());
    const counted = await front({ serve: toApi(api) });
    const { send } = await declared(counted.port);
    expect((await send()).status).toBe(502);
    await new Promise((done) => setTimeout(done, 1_300));
    expect(counted.seen.connections).toBe(1);
  });

  it('makes no attempt at all when one of the addresses is private', async () => {
    const counted = await front({});
    const { h, send } = await declared(counted.port, {
      resolve: () => Promise.resolve(['127.0.0.1', '10.0.0.1']),
    });
    expect((await send()).status).toBe(502);
    expect(h.logs.at(-1)?.reason).toBe('blocked');
    expect(counted.seen.connections).toBe(0);
  });

  it('starts no new attempt once the client has left', async () => {
    const silent = await front({});
    const { h, target, run } = await declared(silent.port);
    const t = await tunnel(h, target, basic(run.name, run.key));
    t.socket.resume();
    const tls = tlsConnect({ socket: t.socket, servername: 'localhost', ca: run.ca.certPem });
    cleanups.push(() => void tls.destroy());
    await new Promise<void>((done) => tls.once('secureConnect', done));
    tls.write(`GET /v1/things HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    await vi.waitFor(() => expect(silent.seen.connections).toBe(1));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 1_500));
    expect(silent.seen).toEqual({ connections: 1, open: 0 });
  });

  it('starts no new attempt once a client that sent a large body has left', async () => {
    const silent = await front({});
    const { h, target, run } = await declared(silent.port);
    const t = await tunnel(h, target, basic(run.name, run.key));
    t.socket.resume();
    const tls = tlsConnect({ socket: t.socket, servername: 'localhost', ca: run.ca.certPem });
    cleanups.push(() => void tls.destroy());
    await new Promise<void>((done) => tls.once('secureConnect', done));
    const body = 'x'.repeat(200 * 1024);
    tls.write(`POST /v1/things HTTP/1.1\r\nHost: ${target}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await vi.waitFor(() => expect(silent.seen.connections).toBe(1));
    await new Promise((done) => setTimeout(done, 200));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 1_500));
    expect(silent.seen).toEqual({ connections: 1, open: 0 });
  });

  it('gives the body hold and the connection back when the request cannot be built', async () => {
    const MIB = 1024 * 1024;
    const api = await apiEcho();
    let served = 0;
    // The first connection reaches the API; the ones after it stay silent.
    const upstreamFront = await front({
      serve: (s) => (served++ === 0 ? toApi(api)(s) : void s.resume()),
    });
    const h = await startProxy({ limits: { heldBodyPerRunBytes: 2 * MIB } });
    const target = `localhost:${upstreamFront.port}`;
    // A header cannot carry a character above U+00FF, so building the request with this value throws.
    const run = await addRun(h, { routes: [headerRoute(target)], value: 'pasted\u200bvalue' });
    const failed = await viaProxy(h, run, {
      target,
      trust: run.ca.certPem,
      method: 'POST',
      path: '/v1/things',
      headers: { authorization: `Bearer ${run.placeholder}` },
      body: 'x'.repeat(1.5 * MIB),
    });
    expect(failed.status).toBe(502);
    await vi.waitFor(() => expect(upstreamFront.seen.open).toBe(0));

    // A body that fits only if nothing is still counted: the client that leaves must be seen.
    const t = await tunnel(h, target, basic(run.name, run.key));
    t.socket.resume();
    const tls = tlsConnect({ socket: t.socket, servername: 'localhost', ca: run.ca.certPem });
    cleanups.push(() => void tls.destroy());
    await new Promise<void>((done) => tls.once('secureConnect', done));
    const body = 'x'.repeat(1.5 * MIB);
    tls.write(`POST /v1/things HTTP/1.1\r\nHost: ${target}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await vi.waitFor(() => expect(upstreamFront.seen.connections).toBe(2));
    await new Promise((done) => setTimeout(done, 200));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 1_500));
    expect(upstreamFront.seen).toEqual({ connections: 2, open: 0 });
  });

  const numbers = Array.from({ length: 40_000 }, (_, i) => `${i},`).join('');
  const overTheHold = [
    ['its run', { heldBodyPerRunBytes: 1024 }],
    ['the broker', { heldBodyTotalBytes: 1024 }],
  ] as const;

  it('sends a large body held whole once and unchanged past a stalled attempt', async () => {
    const api = await apiEcho();
    const once = await front({ silent: 1, serve: toApi(api) });
    const { send } = await declared(once.port);
    expect((await send('POST', numbers)).status).toBe(200);
    expect(api.requests.map((r) => r.body === numbers)).toEqual([true]);
  });

  it.each(overTheHold)('sends a body too large for %s to hold once and unchanged', async (_name, limits) => {
    const api = await apiEcho();
    const counted = await front({ serve: toApi(api) });
    const { send } = await declared(counted.port, { limits });
    expect((await send('POST', numbers)).status).toBe(200);
    expect(api.requests.map((r) => r.body === numbers)).toEqual([true]);
  });

  it.each(overTheHold)('starts no further attempt for a body too large for %s to hold', async (_name, limits) => {
    const api = await apiEcho();
    const once = await front({ silent: 1, serve: toApi(api) });
    const { send } = await declared(once.port, { limits: { ...limits, connectMs: 2_000 } });
    expect((await send('POST', numbers)).status).toBe(502);
    expect(once.seen.connections).toBe(1);
    expect(api.requests).toEqual([]);
  });

  /** Writes a POST in a tunnel of its own, and returns the client's TLS socket. */
  async function posting(h: Harness, run: Awaited<ReturnType<typeof addRun>>, target: string, body: string) {
    const t = await tunnel(h, target, basic(run.name, run.key));
    t.socket.resume();
    const tls = tlsConnect({ socket: t.socket, servername: 'localhost', ca: run.ca.certPem });
    tls.on('error', () => undefined);
    cleanups.push(() => void tls.destroy());
    await new Promise<void>((done) => tls.once('secureConnect', done));
    const head = [
      'POST /v1/things HTTP/1.1',
      `Host: ${target}`,
      `Authorization: Bearer ${run.placeholder}`,
      `Content-Length: ${body.length}`,
    ];
    tls.write(`${head.join('\r\n')}\r\n\r\n${body}`);
    return tls;
  }

  // With such a body the rest of it fits the buffers on its way, so its end is read before the client's.
  it.each([1, 16 * 1024, 128 * 1024])(
    'never completes a request whose client left with a body %i bytes over the hold',
    async (over) => {
      const HOLD = 64 * 1024;
      const api = await apiEcho();
      let connect: (() => void) | undefined;
      const late = await front({ serve: (s) => (connect = () => toApi(api)(s)) });
      const { h, target, run } = await declared(late.port, { limits: { heldBodyPerRunBytes: HOLD } });
      const tls = await posting(h, run, target, 'x'.repeat(HOLD + over));
      await vi.waitFor(() => expect(connect).toBeDefined());
      await new Promise((done) => setTimeout(done, 200));
      await new Promise<void>((done) => tls.end(done));
      tls.destroy();
      connect?.();
      await new Promise((done) => setTimeout(done, 1_500));
      expect(api.requests).toEqual([]);
      expect(late.seen.open).toBe(0);
    },
  );

  it('counts the bytes of a held body until the upstream has taken them', async () => {
    const MIB = 1024 * 1024;
    const leaf = await issueLeaf(upstream.ca, 'localhost', { clock: { now: () => new Date() } });
    // Finishes TLS when told to, and never reads.
    const never = createTlsServer({ key: leaf.keyPem, cert: leaf.certPem }, (s) => {
      s.on('error', () => undefined);
      s.pause();
    });
    let handshake: (() => void) | undefined;
    let served = 0;
    // The first connection reaches that server; the ones after it stay silent.
    const counted = await front({
      serve: (s) => (served++ === 0 ? (handshake = () => never.emit('connection', s)) : void s.resume()),
    });
    const { h, target, run } = await declared(counted.port, { limits: { heldBodyPerRunBytes: 26 * MIB } });
    await posting(h, run, target, 'x'.repeat(24 * MIB));
    await vi.waitFor(() => expect(handshake).toBeDefined());
    await new Promise((done) => setTimeout(done, 700));
    handshake?.();
    await new Promise((done) => setTimeout(done, 500));
    const before = counted.seen.connections;
    // Fits the limit alone, not beside what the broker still has of the first: so no second attempt is made.
    await posting(h, run, target, 'x'.repeat(20 * MIB));
    await new Promise((done) => setTimeout(done, 2_000));
    expect(counted.seen.connections).toBe(before + 1);
  }, 20_000);

  describe('a pass-through tunnel', () => {
    /** A host no route declares, so the broker only passes bytes. */
    const open = async (o: Parameters<typeof startProxy>[0], port: number) => {
      const h = await startProxy(o);
      const run = await addRun(h, { routes: [headerRoute('declared.test:443')] });
      return tunnel(h, `other.test:${port}`, basic(run.name, run.key));
    };

    it('tries the next checked address at once when the first refuses', async () => {
      const api = await apiEcho();
      // Nothing listens on 127.0.0.2.
      const resolve = () => Promise.resolve(['127.0.0.2', '127.0.0.1']);
      expect((await open({ resolve }, api.port)).status).toBe(200);
    });

    it('makes no attempt for a client that left while the name was looked up', async () => {
      const counted = await front({});
      let answer: ((addresses: string[]) => void) | undefined;
      const resolve = () => new Promise<string[]>((done) => (answer = done));
      const h = await startProxy({ resolve });
      const run = await addRun(h, { routes: [headerRoute('declared.test:443')] });
      const target = `other.test:${counted.port}`;
      const socket = netConnect({ port: h.port, host: '127.0.0.1' });
      cleanups.push(() => void socket.destroy());
      const auth = `Proxy-Authorization: ${basic(run.name, run.key)}`;
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n\r\n`);
      await vi.waitFor(() => expect(answer).toBeDefined());
      socket.destroy();
      await new Promise((done) => setTimeout(done, 100));
      answer?.(['127.0.0.1']);
      await new Promise((done) => setTimeout(done, 200));
      expect(counted.seen.connections).toBe(0);
    });

    it('counts the DNS lookup in the connect limit', async () => {
      const resolve = () => new Promise<string[]>(() => undefined);
      expect((await open({ resolve, limits: { connectMs: 200 } }, 443)).status).toBe(502);
    });
  });
});
