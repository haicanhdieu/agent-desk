import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FAKE_GATEWAY_SECRET_VALUE,
  FAKE_WORKSPACE_TOKEN,
  FakeStore,
  fakeDevControls,
} from '@agentdesk/plugin-fake-scm/dev';
import { acceptLoopback, startDevFakeHosts } from '../src/dev/fake-hosts';

const DAY = 24 * 3_600_000;
const T0 = new Date();

type Started = NonNullable<Awaited<ReturnType<typeof startDevFakeHosts>>>;

interface Answer {
  status: number;
  body: unknown;
  serial: string;
  cert: X509Certificate;
}

let dir: string;
let now: Date;
let store: FakeStore;
let started: Started | null = null;
const clock = { now: () => now };

const config = (over: Record<string, unknown> = {}) =>
  ({
    NODE_ENV: 'development' as const,
    PROVIDER_PLUGINS: ['fake-code'],
    FAKE_STATE_DIR: dir,
    FAKE_HOSTS_PORT: 3443,
    FAKE_GATEWAY_HOST_PORT: 3444,
    ...over,
  }) as Parameters<typeof startDevFakeHosts>[0]['config'];

async function start(over: Record<string, unknown> = {}): Promise<Started> {
  const s = await startDevFakeHosts({ config: config(over), store, clock, ports: { hosts: 0, gateway: 0 } });
  if (!s) throw new Error('hosts did not start');
  started = s;
  return s;
}

/** One request to `localhost:<port>` over TLS, trusting only the dev CA (the clock is moved, so only the chain is checked). */
async function call(
  port: number,
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: unknown; skipChain?: boolean } = {},
): Promise<Answer> {
  const ca = await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8');
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        ca,
        rejectUnauthorized: !o.skipChain,
        servername: 'localhost',
        checkServerIdentity: () => undefined,
        headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...o.headers },
      },
      (res) => {
        const sock = res.socket as TLSSocket;
        const peer = sock.getPeerCertificate();
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const cert = new X509Certificate(peer.raw);
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, body, serial: peer.serialNumber, cert });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const bearer = (v: string) => ({ authorization: `Bearer ${v}` });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentdesk-dev-hosts-'));
  now = new Date(T0);
  store = new FakeStore(dir, () => now);
});

afterEach(async () => {
  await started?.close();
  started = null;
});

describe('dev fake hosts: when they start', () => {
  it('does not start in production', async () => {
    const s = await startDevFakeHosts({ config: config({ NODE_ENV: 'production' }), store, clock });
    expect(s).toBeNull();
    await expect(stat(join(dir, 'dev-hosts', 'ca.crt'))).rejects.toThrow();
  });

  it('does not start without a fake plugin', async () => {
    const s = await startDevFakeHosts({ config: config({ PROVIDER_PLUGINS: ['github-code'] }), store, clock });
    expect(s).toBeNull();
  });
});

describe('dev fake hosts: the dev CA', () => {
  it('writes the CA files with mode 0600', async () => {
    await start();
    for (const f of ['ca.crt', 'ca.key']) {
      expect((await stat(join(dir, 'dev-hosts', f))).mode & 0o777).toBe(0o600);
    }
  });

  it('reuses the CA on a second start', async () => {
    await start();
    const first = await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8');
    await started?.close();
    await start();
    expect(await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8')).toBe(first);
  });

  it('replaces the CA within a day of its expiry', async () => {
    await start();
    const first = await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8');
    await started?.close();
    now = new Date(T0.getTime() + 29.5 * DAY);
    await start();
    expect(await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8')).not.toBe(first);
  });

  it('serves a leaf the CA signed whose only name is localhost', async () => {
    const { ports } = await start();
    const a = await call(ports.gateway, 'GET', '/', { headers: { authorization: FAKE_GATEWAY_SECRET_VALUE } });
    const ca = new X509Certificate(await readFile(join(dir, 'dev-hosts', 'ca.crt'), 'utf8'));
    expect(a.cert.verify(ca.publicKey)).toBe(true);
    expect(a.cert.subjectAltName).toBe('DNS:localhost');
  });

  it('mints a new leaf before the old one expires', async () => {
    const { ports } = await start();
    const first = await call(ports.hosts, 'GET', '/scm/echo', { headers: bearer(FAKE_WORKSPACE_TOKEN) });
    now = new Date(T0.getTime() + 2 * 3_600_000);
    expect((await call(ports.hosts, 'GET', '/scm/echo', { headers: bearer(FAKE_WORKSPACE_TOKEN) })).serial).toBe(
      first.serial,
    );
    now = new Date(T0.getTime() + 23.5 * 3_600_000);
    const later = await call(ports.hosts, 'GET', '/scm/echo', {
      headers: bearer(FAKE_WORKSPACE_TOKEN),
      skipChain: true,
    });
    expect(later.serial).not.toBe(first.serial);
  });
});

describe('dev fake hosts: the connection guard', () => {
  it('drops a connection from a non-loopback address and keeps a loopback one', () => {
    let accepted = 0;
    let destroyed = 0;
    const sock = (remoteAddress: string | undefined) => ({
      remoteAddress,
      destroy: () => {
        destroyed += 1;
      },
    });
    expect(acceptLoopback(sock('10.0.0.5'), () => (accepted += 1))).toBe(false);
    expect(acceptLoopback(sock(undefined), () => (accepted += 1))).toBe(false);
    expect(acceptLoopback(sock('127.0.0.1'), () => (accepted += 1))).toBe(true);
    expect(acceptLoopback(sock('::1'), () => (accepted += 1))).toBe(true);
    expect([accepted, destroyed]).toEqual([2, 2]);
  });
});

describe('dev fake hosts: the fake SCM under /scm', () => {
  it('answers repo info with the workspace token and 401 otherwise', async () => {
    const { ports } = await start();
    const ok = await call(ports.hosts, 'GET', '/scm/dev/demo', { headers: bearer(FAKE_WORKSPACE_TOKEN) });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ repoPath: 'dev/demo', defaultBranch: 'main' });
    expect((await call(ports.hosts, 'GET', '/scm/dev/demo')).status).toBe(401);
    expect((await call(ports.hosts, 'GET', '/scm/dev/demo', { headers: bearer('wrong') })).status).toBe(401);
  });

  it('records a push, and the read-back control lists it', async () => {
    const { ports } = await start();
    const url = '/scm/dev/demo/push';
    expect((await call(ports.hosts, 'POST', url, { body: { branch: 'feat/x' } })).status).toBe(401);
    const ok = await call(ports.hosts, 'POST', url, {
      headers: bearer(FAKE_WORKSPACE_TOKEN),
      body: { branch: 'feat/x' },
    });
    expect(ok.status).toBe(201);
    expect(await fakeDevControls(store).pushedBranches('dev/demo')).toEqual(['feat/x']);
    expect(await fakeDevControls(store).pushedBranches('dev/demo-2')).toEqual([]);
  });

  it('creates a change request with the workspace token and 401 otherwise', async () => {
    const { ports } = await start();
    const body = { sourceBranch: 'feat/x', targetBranch: 'main', title: 'T', message: 'M' };
    expect((await call(ports.hosts, 'POST', '/scm/dev/demo/pulls', { body })).status).toBe(401);
    const ok = await call(ports.hosts, 'POST', '/scm/dev/demo/pulls', { headers: bearer(FAKE_WORKSPACE_TOKEN), body });
    expect(ok.status).toBe(201);
    expect(await store.findChangeRequest('dev/demo', 'feat/x')).toMatchObject({ title: 'T' });
  });

  it('echoes the credential it received, 401 for a wrong one', async () => {
    const { ports } = await start();
    const ok = await call(ports.hosts, 'GET', '/scm/echo', { headers: bearer(FAKE_WORKSPACE_TOKEN) });
    expect(ok.body).toEqual({ credential: FAKE_WORKSPACE_TOKEN });
    expect((await call(ports.hosts, 'GET', '/scm/echo', { headers: bearer('wrong-token') })).status).toBe(401);
  });
});

describe('dev fake hosts: the fake board under /board', () => {
  const REAL = { key: 'fake-secret-board1', token: 'fake-real-token' };
  const q = (c: Partial<typeof REAL>) => new URLSearchParams(c).toString();

  beforeEach(async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 12, kind: 'issue', title: 'A card', labels: [] });
  });

  it('reads the card with the real key and token and 401 otherwise', async () => {
    const { ports } = await start();
    const ok = await call(ports.hosts, 'GET', `/board/dev/demo/FB-12?${q(REAL)}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ title: 'A card' });
    expect((await call(ports.hosts, 'GET', '/board/dev/demo/FB-12')).status).toBe(401);
    const placeholder = q({ key: REAL.key, token: 'fake-agentdesk-placeholder-abc' });
    expect((await call(ports.hosts, 'GET', `/board/dev/demo/FB-12?${placeholder}`)).status).toBe(401);
  });

  it('reads and posts comments, and the posted comment can be read back', async () => {
    const { ports } = await start();
    const url = `/board/dev/demo/FB-12/comments?${q(REAL)}`;
    expect((await call(ports.hosts, 'POST', '/board/dev/demo/FB-12/comments', { body: { text: 'hi' } })).status).toBe(
      401,
    );
    const posted = await call(ports.hosts, 'POST', url, { body: { text: 'Run finished' } });
    expect(posted.status).toBe(201);
    const read = await call(ports.hosts, 'GET', url);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain('Run finished');
    const back = await fakeDevControls(store).postedComments({ repoPath: 'dev/demo', ticketRef: 'FB-12' });
    expect(back.map((c) => c.body)).toEqual(['Run finished']);
    expect(await fakeDevControls(store).postedComments({ repoPath: 'dev/demo', ticketRef: '#3' })).toEqual([]);
  });

  it('echoes the key and token it received, 401 for a wrong one', async () => {
    const { ports } = await start();
    const ok = await call(ports.hosts, 'GET', `/board/echo?${q(REAL)}`);
    expect(ok.body).toEqual(REAL);
    expect((await call(ports.hosts, 'GET', '/board/echo')).status).toBe(401);
  });
});

describe('dev fake hosts: the fake Gateway host', () => {
  it('answers 200 with the secret value and 401 otherwise', async () => {
    const { ports } = await start();
    expect(
      (await call(ports.gateway, 'POST', '/v1/x', { headers: { authorization: FAKE_GATEWAY_SECRET_VALUE } })).status,
    ).toBe(200);
    expect((await call(ports.gateway, 'POST', '/v1/x', { headers: bearer(FAKE_GATEWAY_SECRET_VALUE) })).status).toBe(
      200,
    );
    expect((await call(ports.gateway, 'POST', '/v1/x')).status).toBe(401);
    expect((await call(ports.gateway, 'POST', '/v1/x', { headers: { authorization: 'nope' } })).status).toBe(401);
  });
});

describe('dev fake hosts: a stale CA on disk', () => {
  it('replaces a CA file that cannot be read', async () => {
    await start();
    await started?.close();
    await writeFile(join(dir, 'dev-hosts', 'ca.crt'), 'not a certificate');
    const { ports } = await start();
    const a = await call(ports.gateway, 'GET', '/', { headers: { authorization: FAKE_GATEWAY_SECRET_VALUE } });
    expect(a.status).toBe(200);
  });
});

describe('a stalled connection (#788)', () => {
  it('leaves the next connection to the Gateway host unanswered once, and serves the one after it', async () => {
    const s = await start();
    expect((await call(s.ports.gateway, 'POST', '/stall-next-connection')).status).toBe(204);
    const stalled = netConnect(s.ports.gateway, '127.0.0.1');
    stalled.on('error', () => undefined);
    const handshake = tlsConnect({ socket: stalled, rejectUnauthorized: false });
    handshake.on('error', () => undefined);
    let secured = false;
    handshake.once('secureConnect', () => (secured = true));
    await new Promise((done) => setTimeout(done, 300));
    // Served while the first one is still held.
    expect((await call(s.ports.gateway, 'GET', '/')).status).toBe(401);
    expect(secured).toBe(false);
    handshake.destroy();
  });
});
