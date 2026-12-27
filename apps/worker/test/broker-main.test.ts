import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Server } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GrantWriter,
  MemoryGrantBackend,
  createRunCa,
  grantSecretName,
  hashProxyKey,
  issueLeaf,
  newPlaceholder,
  newProxyKey,
  parseConfig,
  skipPodDirectory,
  type BrokerProxyOptions,
  type CommentBook,
  type Config,
} from '@agentdesk/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBroker } from '../src/broker-main';

let dir: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'broker-main-'));
});

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await rm(dir, { recursive: true, force: true });
});

function cfg(extra: Record<string, string> = {}): Config {
  const c = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'default',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'agentdesk/runner-claude:test',
    PROVIDER_PLUGINS: 'fake-code,fake-board',
    FAKE_STATE_DIR: join(dir, 'fake'),
    RUN_CREDENTIAL_BROKER: 'on',
    KUBE_MODE: 'fake',
    ...extra,
  });
  // Port 0: the OS picks free ports.
  return { ...c, BROKER_PROXY_PORT: 0, BROKER_HEALTH_PORT: 0 };
}

interface Seen {
  upstreamCa?: readonly string[];
  server?: Server;
}

function fakeDeps(seen: Seen) {
  return {
    createProxy: (o: { upstreamCa?: readonly string[] }) => {
      seen.upstreamCa = o.upstreamCa;
      const server: Server = createServer();
      seen.server = server;
      return { server, close: () => new Promise<void>((r) => server.close(() => r())) };
    },
    grantBackend: new MemoryGrantBackend(),
    podDirectory: skipPodDirectory(),
  };
}

async function start(config: Config, seen: Seen = {}) {
  const b = await startBroker(config, fakeDeps(seen));
  closers.push(() => b.close());
  return b;
}

function raw(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write(payload));
    let out = '';
    s.on('data', (d) => (out += d.toString('utf8')));
    s.on('close', () => resolve(out));
    s.on('error', reject);
    setTimeout(() => s.destroy(), 500);
  });
}

describe('broker entrypoint', () => {
  it('answers GET /healthz with 200 once started', async () => {
    const b = await start(cfg());
    const res = await fetch(`http://127.0.0.1:${b.healthPort}/healthz`);
    expect(res.status).toBe(200);
    const other = await fetch(`http://127.0.0.1:${b.healthPort}/other`);
    expect(other.status).toBe(404);
  });

  it('gives a CONNECT on the health port no tunnel', async () => {
    const b = await start(cfg());
    const out = await raw(b.healthPort, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    expect(out).not.toMatch(/^HTTP\/1\.1 200/);
  });

  it('makes no upstream call for an absolute-URI GET on the health port', async () => {
    let hits = 0;
    const upstream = createHttpServer((_q, r) => {
      hits += 1;
      r.end('x');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const addr = upstream.address();
    const up = typeof addr === 'object' && addr ? addr.port : 0;
    const b = await start(cfg());
    const out = await raw(b.healthPort, `GET http://127.0.0.1:${up}/healthz HTTP/1.1\r\nHost: 127.0.0.1:${up}\r\n\r\n`);
    expect(out).not.toMatch(/^HTTP\/1\.1 200/);
    expect(hits).toBe(0);
  });

  it('refuses to start with the broker off', async () => {
    await expect(startBroker(cfg({ RUN_CREDENTIAL_BROKER: 'off' }), fakeDeps({}))).rejects.toThrow(
      /RUN_CREDENTIAL_BROKER/,
    );
  });

  it('refuses to start outside fake mode with a missing key', async () => {
    await expect(startBroker(cfg({ KUBE_MODE: 'incluster' }), fakeDeps({}))).rejects.toThrow(/BROKER_PROXY_URL/);
  });

  it('binds the proxy to loopback in fake mode, where there is no pod check', async () => {
    const seen: Seen = {};
    await start(cfg(), seen);
    expect(seen.server?.address()).toMatchObject({ address: '127.0.0.1' });
  });

  it('listens on every interface outside fake mode', async () => {
    const seen: Seen = {};
    await start(
      cfg({
        KUBE_MODE: 'incluster',
        BROKER_PROXY_URL: 'http://broker:3128',
        BROKER_HEALTH_URL: 'http://broker:3129/healthz',
        BROKER_POD_SELECTOR: 'namespace=agentdesk-broker,app=agentdesk-broker',
      }),
      seen,
    );
    expect(['::', '0.0.0.0']).toContain((seen.server?.address() as { address: string }).address);
  });

  it('adds the dev CA file as upstreamCa in fake mode', async () => {
    const config = cfg();
    await mkdir(join(config.FAKE_STATE_DIR, 'dev-hosts'), { recursive: true });
    await writeFile(join(config.FAKE_STATE_DIR, 'dev-hosts', 'ca.crt'), 'PEM-OF-DEV-CA');
    const seen: Seen = {};
    await start(config, seen);
    expect(seen.upstreamCa).toEqual(['PEM-OF-DEV-CA']);
  });

  it('adds no upstreamCa in fake mode when the dev CA file is absent', async () => {
    const seen: Seen = {};
    await start(cfg(), seen);
    expect(seen.upstreamCa).toBeUndefined();
  });

  it('never sets upstreamCa outside fake mode, even when the file exists', async () => {
    const config = cfg({
      KUBE_MODE: 'incluster',
      BROKER_PROXY_URL: 'http://broker:3128',
      BROKER_HEALTH_URL: 'http://broker:3129/healthz',
      BROKER_POD_SELECTOR: 'namespace=agentdesk-broker,app=agentdesk-broker',
    });
    await mkdir(join(config.FAKE_STATE_DIR, 'dev-hosts'), { recursive: true });
    await writeFile(join(config.FAKE_STATE_DIR, 'dev-hosts', 'ca.crt'), 'PEM-OF-DEV-CA');
    const seen: Seen = {};
    await start(config, seen);
    expect(seen.upstreamCa).toBeUndefined();
  });
});

describe('broker entrypoint: the dev Gateway host gw.e2e.test', () => {
  const clock = { now: () => new Date() };

  async function dialOf(config: Config): Promise<BrokerProxyOptions['dial']> {
    const deps = fakeDeps({});
    let dial: BrokerProxyOptions['dial'];
    const b = await startBroker(config, {
      ...deps,
      createProxy: (o: BrokerProxyOptions) => {
        dial = o.dial;
        return deps.createProxy(o);
      },
    });
    closers.push(() => b.close());
    return dial;
  }

  it('maps only gw.e2e.test:443 to the dev gateway port in fake mode', async () => {
    const dial = await dialOf(cfg({ FAKE_GATEWAY_HOST_PORT: '4555' }));
    expect(dial?.('gw.e2e.test', 443)).toEqual({ address: '127.0.0.1', port: 4555, servername: 'localhost' });
    expect(dial?.('gw.e2e.test', 8443)).toBeUndefined();
    expect(dial?.('other.e2e.test', 443)).toBeUndefined();
  });

  it('maps model.e2e.test:443 to the dev fake hosts port in fake mode', async () => {
    const dial = await dialOf(cfg({ FAKE_HOSTS_PORT: '4444' }));
    expect(dial?.('model.e2e.test', 443)).toEqual({ address: '127.0.0.1', port: 4444, servername: 'localhost' });
    expect(dial?.('model.e2e.test', 8443)).toBeUndefined();
  });

  it('gives a non-fake broker no override', async () => {
    const dial = await dialOf(
      cfg({
        KUBE_MODE: 'incluster',
        BROKER_PROXY_URL: 'http://broker:3128',
        BROKER_HEALTH_URL: 'http://broker:3129/healthz',
        BROKER_POD_SELECTOR: 'namespace=agentdesk-broker,app=agentdesk-broker',
      }),
    );
    expect(dial).toBeUndefined();
  });

  it('a fake broker reaches the dev gateway as gw.e2e.test and adds the secret', async () => {
    const devCa = await createRunCa({ clock, validForMs: 3_600_000 });
    const leaf = await issueLeaf(devCa, 'localhost', { clock });
    const seenAuth: (string | undefined)[] = [];
    const gateway = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
      seenAuth.push(req.headers.authorization);
      res.end('ok');
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    closers.push(async () => {
      gateway.closeAllConnections();
      await new Promise<void>((r) => void gateway.close(() => r()));
    });
    const config = cfg({
      FAKE_GATEWAY_HOST_PORT: String((gateway.address() as AddressInfo).port),
      RUN_EGRESS_ALLOW_CIDRS: '127.0.0.0/8',
    });
    await mkdir(join(config.FAKE_STATE_DIR, 'dev-hosts'), { recursive: true });
    await writeFile(join(config.FAKE_STATE_DIR, 'dev-hosts', 'ca.crt'), devCa.certPem);

    const backend = new MemoryGrantBackend();
    const runCa = await createRunCa({ clock, validForMs: 3_600_000 });
    const key = newProxyKey();
    const placeholder = newPlaceholder();
    await new GrantWriter(backend).write({
      version: 1,
      orgId: '6f9a1c1e-0000-4000-8000-000000000001',
      projectId: '6f9a1c1e-0000-4000-8000-000000000003',
      subject: 'run',
      subjectId: '6f9a1c1e-0000-4000-8000-000000000002',
      routes: [
        {
          index: 0,
          credentialKey: 'secret.GW',
          hosts: ['gw.e2e.test:443'],
          methods: ['GET'],
          paths: ['/', '/**'],
          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
        },
      ],
      values: { 'secret.GW': 'gateway-test-value' },
      placeholders: { 'secret.GW': placeholder },
      proxyKeySha256: hashProxyKey(key),
      ca: runCa,
      createdAt: clock.now().toISOString(),
    });
    const b = await startBroker(config, { grantBackend: backend, podDirectory: skipPodDirectory() });
    closers.push(() => b.close());

    const name = grantSecretName('6f9a1c1e-0000-4000-8000-000000000001', 'run', '6f9a1c1e-0000-4000-8000-000000000002');
    const socket = connect(b.proxyPort, '127.0.0.1');
    closers.push(async () => void socket.destroy());
    const auth = Buffer.from(`${name}:${key}`).toString('base64');
    socket.write(`CONNECT gw.e2e.test:443 HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    await new Promise<void>((r) => socket.once('data', () => r()));
    const tls = tlsConnect({ socket, servername: 'gw.e2e.test', ca: runCa.certPem });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({
        createConnection: () => tls,
        path: '/',
        headers: { host: 'gw.e2e.test', authorization: `Bearer ${placeholder}` },
      });
      req.on('error', reject);
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.end();
    });
    tls.destroy();
    expect(status).toBe(200);
    expect(seenAuth).toEqual(['Bearer gateway-test-value']);
  });
});

describe('broker entrypoint: GET /comment-ids', () => {
  const keyA = 'a'.repeat(43);
  const keyB = 'b'.repeat(43);
  const runA = { orgId: 'org-a', projectId: 'project-a', runId: 'run-a' };
  const runB = { orgId: 'org-b', projectId: 'project-b', runId: 'run-b' };

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Starts a broker and hands back the book it gave to the proxy. */
  async function startWithBook() {
    const deps = fakeDeps({});
    let book: CommentBook | undefined;
    const b = await startBroker(cfg(), {
      ...deps,
      createProxy: (o: BrokerProxyOptions) => {
        book = o.commentBook;
        return deps.createProxy(o);
      },
    });
    closers.push(() => b.close());
    if (book === undefined) throw new Error('the proxy got no comment book');
    return { b, book };
  }

  function get(port: number, authorization?: string, method = 'GET') {
    return fetch(`http://127.0.0.1:${port}/comment-ids`, {
      method,
      ...(authorization === undefined ? {} : { headers: { authorization } }),
    });
  }

  it('change-request-links: a known key gets its run and links, apart from the comment ids', async () => {
    const deps = fakeDeps({});
    let links: CommentBook | undefined;
    const b = await startBroker(cfg(), {
      ...deps,
      createProxy: (o: BrokerProxyOptions) => {
        links = o.changeRequestBook;
        return deps.createProxy(o);
      },
    });
    closers.push(() => b.close());
    if (!links) throw new Error('no book');
    links.add(keyA, runA, 'https://code.example/pull/1');
    const read = async (path: string, key: string): Promise<unknown> =>
      (await fetch(`http://127.0.0.1:${b.healthPort}/${path}`, { headers: { authorization: `Bearer ${key}` } })).json();
    expect(await read('change-request-links', keyA)).toEqual({ ...runA, links: ['https://code.example/pull/1'] });
    expect(await read('change-request-links', keyB)).toEqual({ links: [] });
    expect(await read('comment-ids', keyA)).toEqual({ ids: [] });
  });

  it('comment-ids: a known key gets its run and ids', async () => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    const res = await get(b.healthPort, `Bearer ${keyA}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ ...runA, ids: ['99'] });
  });

  it('comment-ids: an unknown key gets an empty list and nothing about any run', async () => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    const res = await get(b.healthPort, `Bearer ${keyB}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ids: [] });
  });

  it('comment-ids: an expired key gets an empty list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    vi.setSystemTime(Date.now() + 3_600_000);
    const res = await get(b.healthPort, `Bearer ${keyA}`);
    expect(await res.json()).toEqual({ ids: [] });
  });

  it.each([
    ['no header', undefined],
    ['another scheme', `Basic ${keyA}`],
    ['an empty key', 'Bearer '],
    ['a short key', `Bearer ${'a'.repeat(42)}`],
    ['a long key', `Bearer ${'a'.repeat(44)}`],
    ['a key with other characters', `Bearer ${'a'.repeat(42)}+`],
  ])('comment-ids: %s gets 401 with an empty body', async (_name, authorization) => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    const res = await get(b.healthPort, authorization);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('');
  });

  it('comment-ids: another method or path is answered as before', async () => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    expect((await get(b.healthPort, `Bearer ${keyA}`, 'POST')).status).toBe(404);
    const headers = { authorization: `Bearer ${keyA}` };
    expect((await fetch(`http://127.0.0.1:${b.healthPort}/comment-ids/x`, { headers })).status).toBe(404);
    const absolute = await raw(
      b.healthPort,
      `GET http://x/comment-ids HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${keyA}\r\nConnection: close\r\n\r\n`,
    );
    expect(absolute).toMatch(/^HTTP\/1\.1 400/);
  });

  it("comment-ids: run A's key never returns run B's ids", async () => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '1');
    book.add(keyB, runB, '2');
    expect(await (await get(b.healthPort, `Bearer ${keyA}`)).json()).toEqual({ ...runA, ids: ['1'] });
    expect(await (await get(b.healthPort, `Bearer ${keyB}`)).json()).toEqual({ ...runB, ids: ['2'] });
  });

  it('comment-ids: a request logs nothing', async () => {
    const { b, book } = await startWithBook();
    book.add(keyA, runA, '99');
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m));
    await get(b.healthPort, `Bearer ${keyA}`);
    await get(b.healthPort, 'Bearer nope');
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('comment-ids: the proxy port does not answer /comment-ids', async () => {
    const b = await startBroker(cfg(), { grantBackend: new MemoryGrantBackend(), podDirectory: skipPodDirectory() });
    closers.push(() => b.close());
    const out = await raw(
      b.proxyPort,
      `GET /comment-ids HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${keyA}\r\nConnection: close\r\n\r\n`,
    );
    expect(out).toMatch(/^HTTP\/1\.1 407/);
    expect(out).not.toContain('"ids"');
  });
});
