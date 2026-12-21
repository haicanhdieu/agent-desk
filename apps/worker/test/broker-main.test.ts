import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Server } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryGrantBackend, parseConfig, skipPodDirectory, type Config } from '@agentdesk/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
