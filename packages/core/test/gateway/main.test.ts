import { X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSecureContext, rootCertificates, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunCa, issueLeaf } from '../../src/broker/ca';
import { BlockedReport, createBlockedLog } from '../../src/gateway/blocked-log';
import { loadOrCreateCa } from '../../src/gateway/ca-store';
import { startGateway } from '../../src/gateway';
import { isEntry, probeGateway, runGateway } from '../../src/gateway/main';

const clock = { now: () => new Date() };
const HOUR = 3_600_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A broker that ends TLS for any tunnel with a leaf of its own CA. `up.value` false: it refuses every tunnel. */
async function broker() {
  const ca = await createRunCa({ clock, validForMs: HOUR });
  const up = { value: true };
  const sockets: Socket[] = [];
  const server = createHttpServer();
  server.on('connect', (req, socket: Socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    if (!up.value) return void socket.end('HTTP/1.1 502 No\r\nContent-Length: 0\r\n\r\n');
    void issueLeaf(ca, (req.url ?? '').split(':')[0] ?? '', { clock }).then((leaf) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const secureContext = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
      new TLSSocket(socket, { isServer: true, secureContext }).on('error', () => {});
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanups.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  return { ca, up, url: `http://grant:key@127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const ALWAYS = [{ host: 'code.test', port: 443, paths: ['/**'], via: 'broker' }];
const AGENT_ONLY = { agent: { rules: ['allowed.test/status'], always: ALWAYS } };
const BOTH = { setup: { rules: ['pkg.test'], always: ALWAYS }, agent: { rules: [], always: ALWAYS } };

async function environment(profiles: object = AGENT_ONLY) {
  const b = await broker();
  const [config, shared, state] = [await folder(), await folder(), await folder()];
  await writeFile(join(config, 'policy.json'), JSON.stringify({ version: 2, profiles }));
  await writeFile(join(config, 'broker-ca.crt'), b.ca.certPem);
  const env = {
    GATEWAY_POLICY_FILE: join(config, 'policy.json'),
    GATEWAY_SHARED_DIR: shared,
    GATEWAY_STATE_DIR: state,
    GATEWAY_BROKER_URL: b.url,
    GATEWAY_BROKER_CA_FILE: join(config, 'broker-ca.crt'),
    GATEWAY_ALLOW_CIDRS: '',
  };
  return { env, broker: b, shared, state };
}

/** A plain proxy request over the gateway's socket. */
function ask(socketPath: string, url: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(socketPath);
    let text = '';
    socket.on('data', (c: Buffer) => (text += c.toString()));
    socket.on('close', () => resolve(text));
    socket.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`);
  });
}

const socketOf = (shared: string, profile: 'setup' | 'agent') => join(shared, profile, 'proxy.sock');

async function running(env: NodeJS.ProcessEnv, start?: typeof startGateway) {
  const lines: string[] = [];
  const gateway = await runGateway(env, (line) => lines.push(line), start);
  cleanups.push(() => gateway.close());
  return { gateway, lines };
}

const fingerprint = async (shared: string, profile: 'setup' | 'agent' = 'agent') =>
  new X509Certificate(await readFile(join(shared, profile, 'ca.crt'))).fingerprint256;

/** A site every allowed request is dialled to, so that no test leaves the machine. */
async function upstream(): Promise<typeof startGateway> {
  const server = createHttpServer((_req, res) => res.end('from upstream'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return (options) => startGateway({ ...options, dial: () => ({ address: '127.0.0.1', port }) });
}

describe('runGateway', () => {
  it('starts from the env and its files, and writes only blocked lines', async () => {
    const { env, shared, state } = await environment();
    const stdout = vi.spyOn(process.stdout, 'write');
    const { lines } = await running(env);
    const socket = socketOf(shared, 'agent');
    expect((await stat(socket)).mode & 0o777).toBe(0o666);
    const ca = await readFile(join(shared, 'agent', 'ca.crt'), 'utf8');
    const bundle = await readFile(join(shared, 'agent', 'ca-bundle.crt'), 'utf8');
    expect(bundle).toContain(rootCertificates[0]);
    expect(bundle).toContain(ca.trim());
    expect(bundle + ca).not.toContain('PRIVATE KEY');
    expect((await stat(join(shared, 'agent', 'ca.crt'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(shared, 'agent', 'ca-bundle.crt'))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(state, 'ca.json'), 'utf8')).toContain('PRIVATE KEY');

    await ask(socket, 'http://allowed.test/secret-path?token=abc');
    await ask(socket, 'http://allowed.test/other');
    await ask(socket, 'http://other.test/');
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { blocked: { host: 'allowed.test', kind: 'path', profile: 'agent' } },
      { blocked: { host: 'other.test', kind: 'site', profile: 'agent' } },
    ]);
    expect(lines.join()).not.toMatch(/secret-path|token|key/);
    expect(stdout).not.toHaveBeenCalled();
  });

  it('passes no dial, and the allow list to the gateway', async () => {
    const { env } = await environment();
    const start = vi.fn<typeof startGateway>(async () => ({ port: null, close: async () => {} }));
    // The socket is not made by the stub, so only the options are judged.
    await runGateway({ ...env, GATEWAY_ALLOW_CIDRS: '10.0.0.0/8' }, () => {}, start).catch(() => {});
    const options = start.mock.calls[0]?.[0];
    expect(options?.allowCidrs).toBe('10.0.0.0/8');
    expect(options && 'dial' in options).toBe(false);
    expect(options && 'resolve' in options).toBe(false);
  });

  it('serves each profile on its own socket with its own rules', async () => {
    const { env, shared } = await environment(BOTH);
    const { lines } = await running(env, await upstream());

    expect(await ask(socketOf(shared, 'setup'), 'http://pkg.test/x')).toContain('from upstream');
    expect(await ask(socketOf(shared, 'agent'), 'http://pkg.test/x')).toMatch(/^HTTP\/1\.1 403/);
    expect(lines).toEqual(['{"blocked":{"host":"pkg.test","kind":"site","profile":"agent"}}']);
  });

  it('serves only the profiles in the policy', async () => {
    const { env, shared } = await environment();
    await running(env);
    expect(await readdir(shared)).toEqual(['agent']);
  });

  it('one socket failing ends the start', async () => {
    const { env } = await environment(BOTH);
    const close = vi.fn(async () => {});
    const start = vi
      .fn<typeof startGateway>()
      .mockImplementationOnce(async (options) => {
        const gateway = await startGateway(options);
        cleanups.push(() => gateway.close());
        return { port: gateway.port, close };
      })
      .mockRejectedValueOnce(new Error('cannot listen'));
    await expect(runGateway(env, () => {}, start)).rejects.toThrow('cannot listen');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('refuses a version 1 policy', async () => {
    const { env } = await environment();
    await writeFile(env.GATEWAY_POLICY_FILE, JSON.stringify({ version: 1, rules: [], always: [] }));
    await expect(runGateway(env, () => {})).rejects.toThrow(/^the network policy cannot be read$/);
  });

  it('keeps its certificate over a restart, over both stale sockets', async () => {
    const { env, shared, state } = await environment(BOTH);
    const first = await running(env);
    const before = await fingerprint(shared, 'setup');
    expect(await fingerprint(shared, 'agent')).toBe(before);
    await first.gateway.close();
    await writeFile(socketOf(shared, 'setup'), '');
    await writeFile(socketOf(shared, 'agent'), '');
    await running(env);
    for (const profile of ['setup', 'agent'] as const) {
      expect(await ask(socketOf(shared, profile), 'http://other.test/')).toMatch(/^HTTP\/1\.1 403/);
      expect(await readFile(join(shared, profile, 'ca.crt'), 'utf8')).toBe(
        await readFile(join(shared, 'setup', 'ca.crt'), 'utf8'),
      );
      expect(await fingerprint(shared, profile)).toBe(before);
    }
    expect((await stat(join(state, 'ca.json'))).mode & 0o777).toBe(0o600);
  });

  it('names no path when the broker CA file is missing', async () => {
    const { env } = await environment();
    await expect(
      runGateway({ ...env, GATEWAY_BROKER_CA_FILE: `${env.GATEWAY_BROKER_CA_FILE}.gone` }, () => {}),
    ).rejects.toThrow(/^the broker CA cannot be read$/);
  });

  it.each(['GATEWAY_POLICY_FILE', 'GATEWAY_BROKER_URL', 'GATEWAY_STATE_DIR'])(
    'refuses to start without %s',
    async (name) => {
      const { env } = await environment();
      await expect(runGateway({ ...env, [name]: undefined }, () => {})).rejects.toThrow(name);
    },
  );
});

describe('probeGateway', () => {
  it('fails before the gateway listens and while the broker does not answer, and passes after', async () => {
    const { env, broker: b } = await environment();
    expect(await probeGateway(env)).toBe(false);
    b.up.value = false;
    await running(env);
    expect(await probeGateway(env)).toBe(false);
    b.up.value = true;
    expect(await probeGateway(env)).toBe(true);
    expect(await probeGateway({})).toBe(false);
  });

  it('fails while one socket is silent', async () => {
    const { env } = await environment(BOTH);
    const closers = new Map<string, () => Promise<void>>();
    await running(env, async (options) => {
      const gateway = await startGateway(options);
      if ('socketPath' in options.listen) closers.set(basename(dirname(options.listen.socketPath)), gateway.close);
      return gateway;
    });
    expect(await probeGateway(env)).toBe(true);
    await closers.get('agent')?.();
    expect(await probeGateway(env)).toBe(false);
  });

  it('fails with a policy it cannot read', async () => {
    const { env } = await environment(BOTH);
    await running(env);
    await writeFile(env.GATEWAY_POLICY_FILE, '{}');
    expect(await probeGateway(env)).toBe(false);
  });
});

describe('isEntry', () => {
  it('is true only for the module node was started with', () => {
    const file = '/usr/local/lib/agentdesk/gateway.mjs';
    expect(isEntry(pathToFileURL(file).href, file)).toBe(true);
    expect(isEntry(pathToFileURL(file).href, '/other.mjs')).toBe(false);
    expect(isEntry(pathToFileURL(file).href, undefined)).toBe(false);
  });
});

describe('loadOrCreateCa', () => {
  it('makes a CA valid for 30 days', async () => {
    const at = new Date('2027-01-01T00:00:00Z');
    const pair = await loadOrCreateCa(await folder(), { now: () => at });
    const days = (new X509Certificate(pair.certPem).validToDate.getTime() - at.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
  });

  it('fails on a broken state file rather than change the CA', async () => {
    const dir = await folder();
    await writeFile(join(dir, 'ca.json'), '{}');
    await expect(loadOrCreateCa(dir, clock)).rejects.toThrow();
  });

  it('says nothing of a corrupt state file, which holds the CA key', async () => {
    const dir = await folder();
    await writeFile(join(dir, 'ca.json'), '{"keyPem": MIGsecretkey}');
    await expect(loadOrCreateCa(dir, clock)).rejects.toThrow(/^the gateway CA cannot be read or made$/);
  });
});

describe('createBlockedLog', () => {
  it('writes each host and kind once among the last 10,000', () => {
    const lines: string[] = [];
    const log = createBlockedLog((line) => lines.push(line), 'agent');
    log({ host: 'a.test', kind: 'site' });
    log({ host: 'a.test', kind: 'site' });
    log({ host: 'a.test', kind: 'path' });
    expect(lines).toEqual([
      '{"blocked":{"host":"a.test","kind":"site","profile":"agent"}}',
      '{"blocked":{"host":"a.test","kind":"path","profile":"agent"}}',
    ]);
    for (let i = 0; i < 9_999; i++) log({ host: `n${i}.test`, kind: 'site' });
    log({ host: 'a.test', kind: 'path' });
    expect(lines).toHaveLength(10_001);
    log({ host: 'a.test', kind: 'site' });
    expect(lines).toHaveLength(10_002);
  });

  it('names its profile', () => {
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    const setup = createBlockedLog(write, 'setup');
    const agent = createBlockedLog(write, 'agent');
    setup({ host: 'a.test', kind: 'site' });
    setup({ host: 'a.test', kind: 'site' });
    agent({ host: 'a.test', kind: 'site' });
    agent({ host: 'a.test', kind: 'site' });
    expect(lines).toEqual([
      '{"blocked":{"host":"a.test","kind":"site","profile":"setup"}}',
      '{"blocked":{"host":"a.test","kind":"site","profile":"agent"}}',
    ]);
  });
});

describe('BlockedReport', () => {
  it('reads a line with no or an unknown profile as none', () => {
    const site = { host: 'a.test', kind: 'site' };
    expect(BlockedReport.parse({ ...site, profile: 'setup' })).toEqual({ ...site, profile: 'setup' });
    for (const line of [site, { ...site, profile: 'post-run' }, { ...site, profile: 5 }]) {
      const report = BlockedReport.parse(line);
      expect(report).toMatchObject(site);
      expect(report.profile).toBeUndefined();
    }
    expect(BlockedReport.safeParse({ ...site, kind: 'other' }).success).toBe(false);
  });
});
