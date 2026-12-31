import { createServer, connect, Socket, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from '../packages/core/src/broker/grant';
import { matchRequest } from '../packages/core/src/broker/route-match';
import { RUN_EGRESS_BLOCKED_IPV4, RUN_EGRESS_BLOCKED_IPV6 } from '../packages/core/src/kube/network-policy';
// @ts-expect-error plain ESM module without types
import { choosePath, isRefusedAddress, startPodProxy } from '../images/runner/pod-proxy.mjs';

const CANNOT_REACH = 'the run could not reach this host';
const PUBLIC = '93.184.216.34';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
}

/** A TCP server on port 0 that records its connections and hands each one to `serve`. */
async function tcpServer(serve: (socket: Socket) => void) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    serve(socket);
  });
  const port = await listen(server);
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return { port, sockets };
}

const echoServer = () => tcpServer((socket) => socket.pipe(socket));

/** Records the raw request head, writes `answer`, then echoes; `end` closes after the answer instead. */
async function brokerDouble(answer = 'HTTP/1.1 200 Connection Established\r\n\r\n', end = false) {
  const heads: string[] = [];
  const server = await tcpServer((socket) => {
    let buffer = '';
    const read = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      const at = buffer.indexOf('\r\n\r\n');
      if (at === -1) return;
      socket.off('data', read);
      heads.push(buffer.slice(0, at + 4));
      if (end) return void socket.end(answer);
      socket.write(answer);
      socket.write(buffer.slice(at + 4), 'latin1');
      socket.pipe(socket);
    };
    socket.on('data', read);
  });
  return { ...server, heads };
}

async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  return port;
}

const dialTo = (port: number) => vi.fn((_address: string, _port: number) => connect(port, '127.0.0.1'));

type Options = {
  brokerUrl?: string;
  hosts?: string;
  allowCidrs?: string;
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => Socket;
};

async function proxy(o: Options = {}): Promise<number> {
  const started = (await startPodProxy({
    brokerUrl: 'http://grant:key@127.0.0.1:1',
    hosts: '',
    allowCidrs: '',
    port: 0,
    resolve: async () => [PUBLIC],
    dial: () => {
      throw new Error('unexpected dial');
    },
    ...o,
  })) as { port: number; close: () => Promise<void> };
  cleanups.push(() => started.close());
  return started.port;
}

/** Resolves with everything read so far, once `done` is true for it or the other side ends. */
function readUntil(socket: Socket, done: (text: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const finish = () => {
      socket.off('data', read);
      socket.off('end', finish);
      resolve(text);
    };
    const read = (chunk: Buffer) => {
      text += chunk.toString('latin1');
      if (done(text)) finish();
    };
    socket.on('data', read);
    socket.on('end', finish);
    socket.on('error', reject);
  });
}

function sendConnect(port: number, target: string, head = ''): Socket {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  cleanups.push(() => socket.destroy());
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${head}`);
  return socket;
}

/** Sends a raw CONNECT. A 200 leaves the tunnel open (`rest` is what came after the head); else reads to the end. */
async function connectVia(port: number, target: string, head = '') {
  const socket = sendConnect(port, target, head);
  let raw = await readUntil(socket, (t) => t.includes('\r\n\r\n'));
  const status = Number(raw.split(' ')[1]);
  if (status !== 200 && !socket.readableEnded) raw += await readUntil(socket, () => false);
  const rest = raw.slice(raw.indexOf('\r\n\r\n') + 4);
  return { status, raw, body: rest, rest, socket };
}

async function roundTrip(socket: Socket, text: string): Promise<string> {
  const reply = readUntil(socket, (t) => t.length >= text.length);
  socket.write(text);
  return reply;
}

describe('host choice', () => {
  const HOSTS = ['api.example.test:443', 'git.example.test:8443', 'auth.example.test:443'];
  const ID = '11111111-1111-4111-8111-111111111111';
  const swap = (index: number, host: string) => ({
    index,
    credentialKey: 'code:token',
    hosts: [host],
    methods: [],
    paths: ['/**'],
    attach: { kind: 'header' as const, name: 'Authorization', prefix: 'Bearer ' },
  });
  const grant: Grant = {
    version: 1,
    orgId: ID,
    projectId: ID,
    subject: 'run',
    subjectId: ID,
    routes: [
      swap(0, 'api.example.test:443'),
      swap(1, 'git.example.test:8443'),
      {
        index: 2,
        hosts: ['auth.example.test:443'],
        methods: ['POST'],
        paths: ['/oauth/token'],
        answer: { status: 200, contentType: 'application/json', body: '{}' },
      },
    ],
    values: { 'code:token': 'invented-real-token-0123456789' },
    placeholders: { 'code:token': `agentdesk-placeholder-${'a'.repeat(32)}` },
    proxyKeySha256: 'a'.repeat(64),
    ca: { certPem: '', keyPem: '' },
    createdAt: new Date(0).toISOString(),
  };

  it.each([
    ['api.example.test:443', 'broker'],
    ['API.Example.Test:443', 'broker'],
    ['api.example.test', 'broker'],
    ['git.example.test:8443', 'broker'],
    ['auth.example.test:443', 'broker'],
    ['git.example.test:443', 'direct'],
    ['api.example.test:8443', 'direct'],
    ['api.example.test.:443', 'direct'],
    ['sub.api.example.test:443', 'direct'],
    ['registry.example.test:443', 'direct'],
  ])('%s goes %s, as the broker matches it', (target, path) => {
    expect(choosePath(target, HOSTS.join(','))).toBe(path);
    const kind = matchRequest(grant, { host: target, method: 'GET', path: '/' }).kind;
    expect(kind === 'undeclared' ? 'direct' : 'broker').toBe(path);
  });

  it('an empty list sends every host direct', () => {
    for (const host of HOSTS) expect(choosePath(host, '')).toBe('direct');
  });
});

describe('paths', () => {
  const CRED = 'api.example.test:443';

  it("a credential host reaches the broker with the run's proxy key (BR-1)", async () => {
    const broker = await brokerDouble();
    const dial = vi.fn();
    const port = await proxy({ brokerUrl: `http://grant%2Fname:k%3Ay@127.0.0.1:${broker.port}`, hosts: CRED, dial });
    const { status, socket } = await connectVia(port, CRED);
    expect(status).toBe(200);
    expect(broker.heads[0]?.startsWith(`CONNECT ${CRED} HTTP/1.1\r\n`)).toBe(true);
    expect(broker.heads[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from('grant/name:k:y').toString('base64')}`);
    expect(await roundTrip(socket, 'ping')).toBe('ping');
    expect(dial).not.toHaveBeenCalled();
  });

  it.each([
    [
      '407',
      'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 6\r\n\r\nno key',
    ],
    ['502', 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 7\r\n\r\nrefused'],
  ])('a %s refusal of the broker is passed back unchanged (BR-1)', async (_status, answer) => {
    const broker = await brokerDouble(answer, true);
    const port = await proxy({ brokerUrl: `http://grant:key@127.0.0.1:${broker.port}`, hosts: CRED });
    expect((await connectVia(port, CRED)).raw).toBe(answer);
  });

  it('sends the proxy key to no broker URL but a plain http one (BR-1)', async () => {
    const broker = await brokerDouble();
    const port = await proxy({ brokerUrl: `https://grant:key@127.0.0.1:${broker.port}`, hosts: CRED });
    const { status, body } = await connectVia(port, CRED);
    expect([status, body]).toEqual([502, CANNOT_REACH]);
    expect(broker.sockets).toHaveLength(0);
  });

  it.each([
    ['a target it cannot read', 'user@host.example.test:443'],
    ['a host it cannot reach', 'host.example.test:443'],
  ])('closes the connection after %s, though the tool never does (BR-6)', async (_name, target) => {
    const port = await proxy({ resolve: async () => [] });
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    socket.on('error', () => {});
    cleanups.push(() => socket.destroy());
    const answer = readUntil(socket, () => false);
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    expect(await answer).toMatch(/^HTTP\/1\.1 (400|502) /);
    // A half-closed socket would take these writes for ever; a closed one answers with a reset.
    await vi.waitFor(() => {
      if (!socket.destroyed) socket.write('x');
      expect(socket.destroyed).toBe(true);
    });
  });

  it('a direct host answers and the broker gets no connection (BR-2)', async () => {
    const echo = await echoServer();
    const broker = await brokerDouble();
    const dial = dialTo(echo.port);
    const port = await proxy({ brokerUrl: `http://grant:key@127.0.0.1:${broker.port}`, hosts: CRED, dial });
    const { status, socket } = await connectVia(port, 'registry.example.test:443');
    expect(status).toBe(200);
    expect(await roundTrip(socket, 'ping')).toBe('ping');
    expect(dial).toHaveBeenCalledWith(PUBLIC, 443);
    expect(broker.sockets).toHaveLength(0);
  });

  it('bytes sent together with the CONNECT reach a direct host (BR-2)', async () => {
    const echo = await echoServer();
    const port = await proxy({ dial: dialTo(echo.port) });
    const { rest, socket } = await connectVia(port, 'registry.example.test:443', 'hello');
    expect(rest.length >= 5 ? rest : rest + (await readUntil(socket, (t) => rest.length + t.length >= 5))).toBe(
      'hello',
    );
  });

  it('tries the next address when the first does not answer (BR-2)', async () => {
    const echo = await echoServer();
    const dead = await closedPort();
    const dial = vi.fn((address: string) => connect(address === PUBLIC ? dead : echo.port, '127.0.0.1'));
    const port = await proxy({ resolve: async () => [PUBLIC, '93.184.216.35'], dial });
    const { status, socket } = await connectVia(port, 'registry.example.test:443');
    expect(status).toBe(200);
    expect(await roundTrip(socket, 'ping')).toBe('ping');
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it('a tool that goes away while its host resolves does not stop other calls (BR-2)', async () => {
    const echo = await echoServer();
    let release: (addresses: string[]) => void = () => {};
    const held = new Promise<string[]>((done) => (release = done));
    let asked: () => void = () => {};
    const resolving = new Promise<void>((done) => (asked = done));
    const port = await proxy({
      resolve: (host) => {
        if (host !== 'slow.example.test') return Promise.resolve([PUBLIC]);
        asked();
        return held;
      },
      dial: dialTo(echo.port),
    });
    const gone = sendConnect(port, 'slow.example.test:443');
    await resolving;
    gone.resetAndDestroy();
    await new Promise((done) => gone.once('close', done));
    release([PUBLIC]);
    expect((await connectVia(port, 'registry.example.test:443')).status).toBe(200);
  });

  /** A dial whose socket stays unconnected, and a promise for the moment it is dialled. */
  const heldDial = () => {
    const pending = new Socket();
    let dialled: () => void = () => {};
    const dialling = new Promise<void>((done) => (dialled = done));
    const dial = () => {
      dialled();
      return pending;
    };
    return { pending, dialling, dial };
  };

  it('closes the upstream of a tool that reset while it connected (BR-2)', async () => {
    const { pending, dialling, dial } = heldDial();
    const port = await proxy({ dial });
    const gone = sendConnect(port, 'registry.example.test:443');
    await dialling;
    gone.resetAndDestroy();
    await vi.waitFor(() => expect(pending.destroyed).toBe(true));
  });

  /** Dials whose sockets stay unconnected, with the address and time of each. Needs fake timers. */
  const silentDials = () => {
    const made: { address: string; at: number; socket: Socket }[] = [];
    const dial = (address: string) => {
      const socket = new Socket();
      made.push({ address, at: Date.now(), socket });
      return socket;
    };
    return { made, dial };
  };

  it.each([
    ['the next address each time', [PUBLIC, '93.184.216.35'], [PUBLIC, '93.184.216.35', PUBLIC]],
    ['a single address again', [PUBLIC], [PUBLIC, PUBLIC, PUBLIC]],
  ])('#788: attempts overlap at 0, 1 and 3 s on %s, and one 502 comes at 10 s', async (_name, addresses, used) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { made, dial } = silentDials();
    const port = await proxy({ resolve: async () => addresses, dial });
    const answer = connectVia(port, 'registry.example.test:443');
    await vi.waitFor(() => expect(made).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(made.map((m) => m.address)).toEqual(used);
    expect(made.map((m) => m.at - (made[0]?.at ?? 0))).toEqual([0, 1_000, 3_000]);
    expect(made.map((m) => m.socket.destroyed)).toEqual([false, false, false]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await answer).status).toBe(502);
    expect(made.map((m) => m.socket.destroyed)).toEqual([true, true, true]);
  });

  it('#788: a silent first address is passed by after 1 s, and closed', async () => {
    const echo = await echoServer();
    const pending = new Socket();
    const dial = (address: string) => (address === PUBLIC ? pending : connect(echo.port, '127.0.0.1'));
    const port = await proxy({ resolve: async () => [PUBLIC, '93.184.216.35'], dial });
    const sent = Date.now();
    const { status, socket } = await connectVia(port, 'registry.example.test:443');
    expect(status).toBe(200);
    expect(Date.now() - sent).toBeGreaterThanOrEqual(950);
    expect(Date.now() - sent).toBeLessThan(2_500);
    expect(await roundTrip(socket, 'ping')).toBe('ping');
    expect(pending.destroyed).toBe(true);
  });

  it('#788: no new attempt starts once the tool has left', async () => {
    const { made, dial } = silentDials();
    const port = await proxy({ dial });
    const gone = sendConnect(port, 'registry.example.test:443');
    await vi.waitFor(() => expect(made).toHaveLength(1));
    gone.end();
    await new Promise((done) => setTimeout(done, 1_300));
    expect(made).toHaveLength(1);
    expect(made[0]?.socket.destroyed).toBe(true);
  });

  it.each([
    ['a blocked address', async (): Promise<Options> => ({ resolve: async () => ['10.0.0.5'] })],
    [
      'a name that does not resolve',
      async (): Promise<Options> => ({ resolve: () => Promise.reject(new Error('no')) }),
    ],
    ['an empty answer', async (): Promise<Options> => ({ resolve: async () => [] })],
    ['a refused direct connection', async (): Promise<Options> => ({ dial: dialTo(await closedPort()) })],
    [
      'an unreachable broker',
      async (): Promise<Options> => ({
        brokerUrl: `http://grant:key@127.0.0.1:${await closedPort()}`,
        hosts: 'host.example.test:443',
      }),
    ],
  ])('every failure gets the same answer: %s (BR-6)', async (_name, options) => {
    const port = await proxy(await options());
    const { status, body } = await connectVia(port, 'host.example.test:443');
    expect([status, body]).toEqual([502, CANNOT_REACH]);
  });

  it('a connection that takes more than 10 s gets the same answer (BR-6)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = new Socket();
    let dialled: () => void = () => {};
    const dialling = new Promise<void>((done) => (dialled = done));
    const port = await proxy({
      dial: () => {
        dialled();
        return pending;
      },
    });
    const answer = connectVia(port, 'registry.example.test:443');
    await dialling;
    await vi.advanceTimersByTimeAsync(10_000);
    const { status, body } = await answer;
    expect([status, body]).toEqual([502, CANNOT_REACH]);
    expect(pending.destroyed).toBe(true);
  });
});

describe('our infrastructure (BR-6)', () => {
  /** The first and last address of a CIDR. */
  function edges(cidr: string): [string, string] {
    const [base = '', bits = ''] = cidr.split('/');
    const v6 = base.includes(':');
    const width = v6 ? 128 : 32;
    const parts = v6 ? expand(base) : base.split('.').map(Number);
    const size = v6 ? 16n : 8n;
    const value = parts.reduce((sum, part) => (sum << size) + BigInt(part), 0n);
    const host = (1n << BigInt(width - Number(bits))) - 1n;
    const text = (n: bigint) =>
      Array.from({ length: parts.length }, (_, i) => (n >> (size * BigInt(parts.length - 1 - i))) & ((1n << size) - 1n))
        .map((part) => part.toString(v6 ? 16 : 10))
        .join(v6 ? ':' : '.');
    return [text(value & ~host), text(value | host)];
  }
  function expand(address: string): number[] {
    const [head = '', tail] = address.split('::');
    const groups = (text: string) => (text === '' ? [] : text.split(':').map((g) => parseInt(g, 16)));
    const left = groups(head);
    const right = groups(tail ?? '');
    return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  }

  it.each(RUN_EGRESS_BLOCKED_IPV4)('refuses %s, also inside IPv6', (cidr) => {
    for (const v4 of edges(cidr)) {
      for (const address of [v4, `::ffff:${v4}`, `64:ff9b::${v4}`]) {
        expect([address, isRefusedAddress(address, '')]).toEqual([address, true]);
      }
    }
  });

  // The two IPv4-inside-IPv6 ranges are covered by the IPv4 rows above.
  it.each(RUN_EGRESS_BLOCKED_IPV6.filter((c) => c !== '::ffff:0:0/96' && c !== '64:ff9b::/96'))(
    'refuses %s',
    (cidr) => {
      for (const address of edges(cidr)) {
        expect([address, isRefusedAddress(address, '')]).toEqual([address, true]);
      }
    },
  );

  it.each([
    ['10.0.0.5:443', []],
    ['[fd00::1]:443', []],
    ['169.254.169.254:80', []],
    ['internal.example.test:443', ['10.0.0.5']],
    ['mixed.example.test:443', [PUBLIC, '10.0.0.5']],
  ])('never dials a refused address: %s', async (target, addresses) => {
    const dial = vi.fn();
    const port = await proxy({ resolve: async () => addresses, dial });
    expect((await connectVia(port, target)).status).toBe(502);
    expect(dial).not.toHaveBeenCalled();
  });

  it.each(['127.1', '0x7f000001', '2130706433'])(
    'an address spelled another way is judged by what it resolves to: %s',
    async (host) => {
      const dial = vi.fn();
      const resolve = vi.fn(async () => ['127.0.0.1']);
      const port = await proxy({ resolve, dial });
      expect((await connectVia(port, `${host}:443`)).status).toBe(502);
      expect(resolve).toHaveBeenCalledWith(host);
      expect(dial).not.toHaveBeenCalled();
    },
  );

  it('a range the operator opened is reached, others are not', () => {
    const allow = '10.1.2.0/24,fd00::/8';
    for (const address of ['10.1.2.3', '::ffff:10.1.2.3', 'fd00::1']) {
      expect([address, isRefusedAddress(address, allow)]).toEqual([address, false]);
    }
    expect(isRefusedAddress('10.1.3.1', allow)).toBe(true);
    expect(isRefusedAddress('64:ff9b::10.1.2.3', allow)).toBe(true);
  });

  it('a malformed opened range opens nothing', () => {
    for (const allow of ['10.0.0.0', '10.0.0.0/', '10.0.0.0/33', 'nonsense/8', 'fd00::/129']) {
      expect([allow, isRefusedAddress('10.0.0.1', allow)]).toEqual([allow, true]);
      expect([allow, isRefusedAddress('fd00::1', allow)]).toEqual([allow, true]);
    }
  });

  it('public addresses are allowed', () => {
    expect(isRefusedAddress(PUBLIC, '')).toBe(false);
    expect(isRefusedAddress('2606:2800:220:1:248:1893:25c8:1946', '')).toBe(false);
  });
});
