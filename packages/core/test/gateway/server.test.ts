import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as h2Connect, constants as h2 } from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import {
  connect as netConnect,
  createServer as createNetServer,
  isIP,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { createSecureContext, connect as tlsConnect, TLSSocket } from 'node:tls';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BlockedSite } from '@agentdesk/contracts';
import { createRunCa, issueLeaf, type PemPair } from '../../src/broker/ca';
import { DEFAULT_BROKER_LIMITS, type BrokerLimits } from '../../src/broker/proxy-server';
import { createBlockedLog } from '../../src/gateway/blocked-log';
import type { AlwaysReachable } from '../../src/gateway/policy';
import { startGateway, type GatewayOptions } from '../../src/gateway/server';

const clock = { now: () => new Date() };
const HOUR = 3_600_000;
let gatewayCa: PemPair;
let upstreamCa: PemPair;
let brokerCa: PemPair;
let upstreamLeaf: PemPair;

beforeAll(async () => {
  [gatewayCa, upstreamCa, brokerCa] = (await Promise.all(
    [1, 2, 3].map(() => createRunCa({ clock, validForMs: HOUR })),
  )) as [PemPair, PemPair, PemPair];
  upstreamLeaf = await issueLeaf(upstreamCa, 'localhost', { clock });
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Listens on a loopback port 0 and closes every socket at the end of the case. */
async function listen(server: Server, port = 0) {
  const sockets = new Set<Socket>();
  const counter = { connections: 0 };
  server.on('connection', (s: Socket) => {
    counter.connections += 1;
    sockets.add(s);
    s.on('error', () => {});
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  cleanups.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  return { port: (server.address() as AddressInfo).port, counter };
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const echo: Handler = (req, res) => {
  const body = JSON.stringify({ url: req.url, method: req.method, headers: req.headers });
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

interface Upstreams {
  tls: Awaited<ReturnType<typeof listen>>;
  plain: Awaited<ReturnType<typeof listen>>;
}

async function upstreams(handler: Handler = echo, onUpgrade?: (socket: Socket) => void): Promise<Upstreams> {
  const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem }, handler);
  const plain = createHttpServer(handler);
  for (const server of [secure, plain]) {
    server.on('upgrade', (_req, socket: Socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      cleanups.push(() => socket.destroy());
      onUpgrade?.(socket);
    });
  }
  return { tls: await listen(secure), plain: await listen(plain) };
}

/** A broker: records each CONNECT, then ends TLS with a leaf of its own CA and answers like `echo`. */
async function brokerDouble(
  o: { ca?: PemPair; answer?: string; drop?: number; dropHandshake?: number; stall?: number; port?: number } = {},
) {
  const connects: { target: string; auth: string | undefined }[] = [];
  /** The URL of each request that came through a tunnel. */
  const requests: string[] = [];
  /** The length of each body that came through whole. */
  const bodies: number[] = [];
  /** `broken`: requests that ended short of their body. `closed`: tunnels that ended. */
  const seen = { broken: 0, closed: 0 };
  const inner = createHttpServer((req, res) => {
    requests.push(req.url ?? '');
    let length = 0;
    req.on('data', (c: Buffer) => (length += c.length));
    req.on('error', () => {});
    req.on('close', () => {
      if (!req.complete) seen.broken += 1;
    });
    // Answered once the body is in, as a site does that reads it.
    req.on('end', () => {
      bodies.push(length);
      echo(req, res);
    });
  });
  const front = createHttpServer();
  front.on('connect', (req, socket: Socket) => {
    connects.push({ target: req.url ?? '', auth: req.headers['proxy-authorization'] });
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    socket.on('close', () => (seen.closed += 1));
    // A broker that is restarting: the connection ends with no answer.
    if (connects.length <= (o.drop ?? 0)) return void socket.destroy();
    if (o.answer) return void socket.end(o.answer);
    void issueLeaf(o.ca ?? brokerCa, (req.url ?? '').split(':')[0] ?? '', { clock }).then((leaf) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // The broker goes away between the tunnel and its TLS handshake.
      if (connects.length <= (o.dropHandshake ?? 0)) return void socket.once('data', () => socket.destroy());
      // A broker that hangs: the tunnel is open and its handshake is never answered.
      if (connects.length <= (o.stall ?? 0)) return void socket.resume();
      const secureContext = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
      const tls = new TLSSocket(socket, { isServer: true, secureContext });
      tls.on('error', () => {});
      inner.emit('connection', tls);
    });
  });
  const { port, counter } = await listen(front, o.port);
  return { url: `http://grant-name:proxy%40key@127.0.0.1:${port}`, connects, requests, bodies, seen, counter };
}

interface Start {
  rules?: string[];
  always?: AlwaysReachable[];
  up?: Upstreams;
  broker?: { url: string };
  dial?: GatewayOptions['dial'] | null;
  resolve?: GatewayOptions['resolve'];
  allowCidrs?: string;
  limits?: Partial<BrokerLimits>;
  onBlocked?: GatewayOptions['onBlocked'];
  brokerRetryMs?: number;
  brokerWait?: GatewayOptions['brokerWait'];
  heldBodyBytes?: number;
  clock?: GatewayOptions['clock'];
}

async function start(o: Start = {}) {
  const up = o.up ?? (await upstreams());
  const blocked: Pick<BlockedSite, 'host' | 'kind'>[] = [];
  const dial: GatewayOptions['dial'] = (_host, port) => ({
    address: '127.0.0.1',
    port: port === 80 ? up.plain.port : up.tls.port,
    servername: 'localhost',
    ca: upstreamCa.certPem,
  });
  const gateway = await startGateway({
    policy: { rules: o.rules ?? ['allowed.test', 'paths.test/status'], always: o.always ?? [] },
    listen: { host: '127.0.0.1', port: 0 },
    ca: gatewayCa,
    broker: { url: o.broker?.url ?? 'http://g:k@127.0.0.1:1', ca: brokerCa.certPem },
    allowCidrs: o.allowCidrs ?? '',
    onBlocked:
      o.onBlocked ??
      createBlockedLog((line) => {
        const { host, kind } = (JSON.parse(line) as { blocked: BlockedSite }).blocked;
        blocked.push({ host, kind });
      }, 'agent'),
    ...(o.dial === null ? {} : { dial: o.dial ?? dial }),
    ...(o.resolve ? { resolve: o.resolve } : {}),
    ...(o.brokerRetryMs === undefined ? {} : { brokerRetryMs: o.brokerRetryMs }),
    ...(o.brokerWait ? { brokerWait: o.brokerWait } : {}),
    ...(o.heldBodyBytes === undefined ? {} : { heldBodyBytes: o.heldBodyBytes }),
    limits: { ...DEFAULT_BROKER_LIMITS, ...o.limits },
    clock: o.clock ?? clock,
  });
  cleanups.push(() => gateway.close());
  return { port: gateway.port ?? 0, blocked, up, close: gateway.close };
}

/** Everything read until `done` says so or the other side ends. */
function readUntil(socket: Socket, done: (text: string) => boolean = () => false): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const finish = () => {
      socket.off('data', read);
      socket.off('end', finish);
      socket.off('close', finish);
      resolve(text);
    };
    const read = (chunk: Buffer) => {
      text += chunk.toString('latin1');
      if (done(text)) finish();
    };
    if (socket.destroyed) return void resolve('');
    socket.on('data', read);
    socket.on('end', finish);
    socket.on('close', finish);
    socket.resume();
  });
}

function client(port: number): Socket {
  const socket = netConnect(port, '127.0.0.1');
  socket.on('error', () => {});
  cleanups.push(() => socket.destroy());
  return socket;
}

const complete = (text: string) => {
  const at = text.indexOf('\r\n\r\n');
  if (at === -1) return false;
  const length = /\r\ncontent-length: (\d+)/i.exec(text.slice(0, at))?.[1];
  return length !== undefined && Buffer.byteLength(text.slice(at + 4), 'latin1') >= Number(length);
};

function parse(raw: string) {
  const at = raw.indexOf('\r\n\r\n');
  return { status: Number(raw.split(' ')[1]), head: raw.slice(0, at), body: raw.slice(at + 4) };
}

/** Sends one request and reads its answer. */
async function exchange(socket: Socket, request: string) {
  const answer = readUntil(socket, complete);
  socket.write(request);
  return parse(await answer);
}

interface Req {
  target: string;
  method?: string;
  /** Default: the site of the connection. Null: no Host header. */
  host?: string | null;
  tlsName?: string;
  headers?: string[];
  body?: string;
}

function requestText(site: string, r: Req): string {
  const host = r.host === undefined ? site : r.host;
  const lines = [`${r.method ?? 'GET'} ${r.target} HTTP/1.1`, ...(host === null ? [] : [`Host: ${host}`])];
  return `${[...lines, ...(r.headers ?? [])].join('\r\n')}\r\n\r\n${r.body ?? ''}`;
}

/** CONNECT through the gateway; `extra` are header lines of the CONNECT. */
async function tunnel(port: number, target: string, extra: string[] = []): Promise<Socket> {
  const socket = client(port);
  const head = readUntil(socket, (t) => t.includes('\r\n\r\n'));
  socket.write(`${[`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, ...extra].join('\r\n')}\r\n\r\n`);
  expect((await head).split(' ')[1]).toBe('200');
  return socket;
}

async function secured(socket: Socket, name: string, alpn = ['http/1.1']): Promise<TLSSocket> {
  const tls = tlsConnect({ socket, servername: name, ca: gatewayCa.certPem, ALPNProtocols: alpn });
  tls.on('error', () => {});
  await new Promise<void>((done, fail) => {
    tls.once('secureConnect', done);
    tls.once('error', fail);
  });
  return tls;
}

async function via(port: number, connect: string, r: Req) {
  const site = connect.slice(0, connect.lastIndexOf(':'));
  const tls = await secured(await tunnel(port, connect), r.tlsName ?? site);
  const { status, body } = await exchange(tls, requestText(site, r));
  return { status, body };
}

async function plain(port: number, url: string, r: Partial<Req> = {}) {
  const { status, body } = await exchange(client(port), requestText(new URL(url).host, { ...r, target: url }));
  return { status, body };
}

const refused = (status: number, text: string) => ({ status, body: `${text}\n` });
const blockedAnswer = (host: string) => refused(403, `Network access blocked: ${host}`);
const upstreamRequest = (body: string) =>
  JSON.parse(body) as { url: string; method: string; headers: Record<string, string> };

describe('gateway: blocked sites', () => {
  it('answers a blocked HTTPS and HTTP request with its name and no upstream connection', async () => {
    const { port, blocked, up } = await start();
    expect(await via(port, 'other.test:443', { target: '/x' })).toEqual(blockedAnswer('other.test'));
    expect(await plain(port, 'http://other.test/x')).toEqual(blockedAnswer('other.test'));
    expect(up.tls.counter.connections + up.plain.counter.connections).toBe(0);
    expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]);
  });

  it('checks the second request of a connection', async () => {
    const { port, blocked } = await start();
    const tls = await secured(await tunnel(port, 'paths.test:443'), 'paths.test');
    expect((await exchange(tls, requestText('paths.test', { target: '/status?a=1' }))).status).toBe(200);
    const second = await exchange(tls, requestText('paths.test', { target: '/secret' }));
    expect(second.status).toBe(403);
    expect(blocked).toEqual([{ host: 'paths.test', kind: 'path' }]);
  });

  it.each([
    ['93.184.216.34', '93.184.216.34'],
    ['2001:db8::1', '[2001:db8::1]'],
    ['my_host.example.com', 'my_host.example.com'],
  ])('tells a tool over HTTPS that %s is blocked', async (host, authority) => {
    const { port, blocked, up } = await start();
    const socket = await tunnel(port, `${authority}:443`);
    // A tool checks the certificate against the name or address it asked for.
    const tls = tlsConnect({ socket, ca: gatewayCa.certPem, ...(isIP(host) ? { host } : { servername: host }) });
    await new Promise<void>((done, fail) => {
      tls.once('secureConnect', done);
      tls.once('error', fail);
      socket.once('close', () => fail(new Error('the gateway closed the tunnel')));
    });
    const { status, body } = await exchange(tls, requestText(authority, { target: '/' }));
    expect({ status, body }).toEqual(blockedAnswer(host));
    expect(blocked).toEqual([{ host, kind: 'site' }]);
    expect(up.tls.counter.connections).toBe(0);
  });

  it('answers an allowed request over HTTPS and HTTP', async () => {
    const { port, blocked } = await start();
    expect((await via(port, 'allowed.test:443', { target: '/a' })).status).toBe(200);
    expect((await plain(port, 'http://ALLOWED.test/b?c=d')).status).toBe(200);
    expect((await plain(port, 'http://allowed.test?q=1')).status).toBe(200);
    expect(blocked).toEqual([]);
  });

  it('passes a redirect on and checks the call that follows it', async () => {
    const up = await upstreams((_req, res) =>
      res.writeHead(302, { location: 'https://other.test/', 'content-length': 0 }).end(),
    );
    const { port } = await start({ up });
    expect((await via(port, 'allowed.test:443', { target: '/' })).status).toBe(302);
    expect(await via(port, 'other.test:443', { target: '/' })).toEqual(blockedAnswer('other.test'));
  });
});

describe('gateway: the profile of a request', () => {
  it('a request cannot name its profile', async () => {
    const onBlocked = vi.fn<GatewayOptions['onBlocked']>();
    const { port } = await start({ onBlocked });
    await plain(port, 'http://other.test/', { host: 'agent', headers: ['X-Profile: agent', 'X-Room: agent'] });
    expect(onBlocked.mock.calls).toStrictEqual([[{ host: 'agent', kind: 'site' }]]);
  });
});

describe('gateway: one site per connection', () => {
  it('names the site asked for when Host differs from the connection', async () => {
    const { port, blocked, up } = await start();
    expect(await via(port, 'allowed.test:443', { target: '/', host: 'other.test' })).toEqual(
      refused(421, 'Network access blocked: other.test (this connection is for allowed.test)'),
    );
    expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]);
    expect(up.tls.counter.connections).toBe(0);
  });

  it('lists nothing when the other site is allowed on its own', async () => {
    const { port, blocked, up } = await start({ rules: ['allowed.test', 'second.test'] });
    expect(await via(port, 'allowed.test:443', { target: '/', host: 'second.test' })).toEqual(
      refused(421, 'Network access blocked: second.test (this connection is for allowed.test)'),
    );
    expect(await plain(port, 'http://allowed.test/', { host: 'second.test' })).toMatchObject({ status: 421 });
    expect(blocked).toEqual([]);
    expect(up.tls.counter.connections + up.plain.counter.connections).toBe(0);
  });

  it('refuses a TLS name that differs from the tunnel', async () => {
    const { port, blocked } = await start();
    expect(await via(port, 'allowed.test:443', { target: '/', tlsName: 'other.test' })).toEqual(
      refused(421, 'Network access blocked: other.test (this connection is for allowed.test)'),
    );
    expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]);
  });

  it('checks the HTTP/2 authority', async () => {
    const { port, up } = await start();
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test', ['h2']);
    expect(tls.alpnProtocol).toBe('h2');
    const live = h2Connect('https://allowed.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    const ask = (headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; body: string }>((done, fail) => {
        const stream = live.request(headers, { endStream: body === undefined });
        let status = 0;
        let text = '';
        stream.on('response', (h) => (status = Number(h[h2.HTTP2_HEADER_STATUS])));
        stream.on('data', (c: Buffer) => (text += c.toString()));
        stream.on('end', () => done({ status, body: text }));
        stream.on('error', fail);
        if (body !== undefined) stream.end(body);
      });
    const good = await ask({ ':path': '/x?y=1' });
    expect(good.status).toBe(200);
    expect(upstreamRequest(good.body)).toMatchObject({ url: '/x?y=1', headers: { host: 'allowed.test' } });
    const posted = await ask({ ':path': '/p', ':method': 'POST' }, 'hello');
    expect(upstreamRequest(posted.body).headers['transfer-encoding']).toBe('chunked');
    const before = up.tls.counter.connections;
    expect(await ask({ ':path': '/', ':authority': 'other.test' })).toEqual(
      refused(421, 'Network access blocked: other.test (this connection is for allowed.test)'),
    );
    expect(await ask({ ':path': '/', ':authority': 'allowed.test', host: 'other.test' })).toMatchObject({
      status: 400,
    });
    expect(await ask({ ':method': 'CONNECT', ':authority': 'other.test:443' })).toMatchObject({ status: 400 });
    expect(up.tls.counter.connections).toBe(before);
  });

  it.each([
    ['no Host', { host: null }],
    ['two Hosts', { headers: ['Host: allowed.test'] }],
    ['a space', { host: 'a b' }],
    ['a user name', { host: 'allowed.test@evil' }],
    ['a port of letters', { host: 'allowed.test:x' }],
  ])('needs one valid Host header: %s', async (_name, r) => {
    const { port, blocked, up } = await start();
    expect(await via(port, 'allowed.test:443', { target: '/', ...r })).toEqual(
      refused(400, 'Network access blocked: allowed.test needs one valid Host header'),
    );
    expect(blocked).toEqual([]);
    expect(up.tls.counter.connections).toBe(0);
  });
});

describe('gateway: hostile requests', () => {
  it.each([
    ['a length and chunked', ['Content-Length: 1', 'Transfer-Encoding: chunked']],
    ['two different lengths', ['Content-Length: 1', 'Content-Length: 2']],
  ])('refuses %s', async (_name, headers) => {
    const { port, up } = await start();
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    const answer = readUntil(tls, (t) => t.includes('\r\n\r\n'));
    tls.write(requestText('allowed.test', { target: '/', method: 'POST', headers, body: '0\r\n\r\n' }));
    expect(parse(await answer).status).toBe(400);
    expect(up.tls.counter.connections).toBe(0);
  });

  it.each([
    ['an absolute URL', { target: 'https://other.test/' }],
    ['a CONNECT', { target: 'other.test:443', method: 'CONNECT' }],
    ['the star form', { target: '*', method: 'OPTIONS' }],
  ])('refuses %s inside a tunnel', async (_name, r) => {
    const { port, up } = await start();
    expect((await via(port, 'allowed.test:443', r)).status).toBe(400);
    expect(up.tls.counter.connections).toBe(0);
  });

  it.each(['/x', 'https://allowed.test/', 'ftp://allowed.test/', 'http://a b/'])(
    'refuses the proxy request %s',
    async (target) => {
      const { port, up } = await start();
      expect((await exchange(client(port), requestText('allowed.test', { target }))).status).toBe(400);
      expect(up.plain.counter.connections).toBe(0);
    },
  );

  it.each(['allowed.test', 'allowed.test:0', 'allowed.test:99999', 'a@b:443'])(
    'refuses the CONNECT target %s',
    async (target) => {
      const { port } = await start();
      const socket = client(port);
      const answer = readUntil(socket);
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect((await answer).split(' ')[1]).toBe('400');
    },
  );

  it('keeps override headers from upstream and passes path and query unchanged', async () => {
    const { port } = await start();
    const target = '/a%20b/%2e?x=%2F&y=1';
    const { body } = await via(port, 'allowed.test:443', {
      target,
      headers: [
        'X-Original-URL: /admin',
        'X-Rewrite-URL: /admin',
        'X-Forwarded-Host: other.test',
        'X-Forwarded-For: 1.2.3.4',
        'X-HTTP-Method-Override: DELETE',
        'Proxy-Authorization: Basic eDp5',
        'Connection: keep-alive, X-Hop',
        'X-Hop: 1',
        'X-Kept: yes',
      ],
    });
    const got = upstreamRequest(body);
    expect(got.url).toBe(target);
    expect(got.headers).toMatchObject({ host: 'allowed.test', 'x-kept': 'yes' });
    expect(Object.keys(got.headers).filter((h) => /^x-(original|rewrite|forwarded|http|hop)|^proxy-/.test(h))).toEqual(
      [],
    );
  });

  it.each(['GET', 'DELETE', 'OPTIONS', 'POST'])(
    'keeps the body of a %s framed when Connection names Content-Length',
    async (method) => {
      const received: { url: string; body: string }[] = [];
      const up = await upstreams((req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString()));
        req.on('end', () => {
          received.push({ url: req.url ?? '', body });
          res.writeHead(200, { 'content-length': 0 }).end();
        });
      });
      const { port } = await start({ up });
      const hidden = 'GET /secret HTTP/1.1\r\nHost: paths.test\r\n\r\n';
      const headers = ['Connection: content-length', `Content-Length: ${hidden.length}`];
      const answer = await via(port, 'paths.test:443', { target: '/status', method, headers, body: hidden });
      expect(received).toEqual([{ url: '/status', body: hidden }]);
      expect(answer.status).toBe(200);
    },
  );

  it('closes what is neither TLS nor HTTP, and sends nothing upstream', async () => {
    const { port, up } = await start();
    const socket = await tunnel(port, 'allowed.test:22');
    const rest = readUntil(socket);
    socket.write('SSH-2.0-OpenSSH_9.6\r\n');
    expect(await rest).toBe('');
    expect(up.tls.counter.connections + up.plain.counter.connections).toBe(0);
  });

  it('closes a tunnel on which nothing is sent', async () => {
    const { port } = await start({ limits: { handshakeMs: 100 } });
    const socket = await tunnel(port, 'allowed.test:443');
    expect(await readUntil(socket)).toBe('');
  });

  it('answers plain HTTP inside a tunnel', async () => {
    const { port } = await start();
    const socket = await tunnel(port, 'allowed.test:80');
    expect((await exchange(socket, requestText('allowed.test', { target: '/' }))).status).toBe(200);
  });

  it('takes a request sent together with the CONNECT', async () => {
    const { port } = await start();
    const socket = client(port);
    const answer = readUntil(socket, (t) => complete(t.slice(t.indexOf('\r\n\r\n') + 4)));
    socket.write(
      `CONNECT other.test:80 HTTP/1.1\r\nHost: other.test:80\r\n\r\nGET / HTTP/1.1\r\nHost: other.test\r\n\r\n`,
    );
    expect(await answer).toContain('Network access blocked: other.test\n');
  });
});

describe('gateway: upgrades', () => {
  const upgrade = ['Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: a2V5'];

  it('passes a WebSocket on an allowed path both ways', async () => {
    const up = await upstreams(echo, (socket) => {
      socket.write('hello');
      socket.pipe(socket);
    });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'paths.test:443'), 'paths.test');
    const hello = readUntil(tls, (t) => t.endsWith('hello'));
    tls.write(requestText('paths.test', { target: '/status', headers: upgrade }));
    expect(await hello).toMatch(/^HTTP\/1\.1 101 /);
    const back = readUntil(tls, (t) => t === 'ping');
    tls.write('ping');
    expect(await back).toBe('ping');
  });

  it('refuses a WebSocket on another path, and any other upgrade', async () => {
    const { port, up } = await start();
    expect(await via(port, 'paths.test:443', { target: '/secret', headers: upgrade })).toMatchObject({ status: 403 });
    const other = ['Connection: Upgrade', 'Upgrade: h2c'];
    expect(await via(port, 'allowed.test:443', { target: '/', headers: other })).toMatchObject({ status: 400 });
    expect(await via(port, 'allowed.test:443', { target: '/', headers: ['Upgrade: h2c'] })).toMatchObject({
      status: 400,
    });
    expect(await plain(port, 'http://allowed.test/', { headers: other })).toMatchObject({ status: 400 });
    expect(up.tls.counter.connections + up.plain.counter.connections).toBe(0);
  });

  it('sends no Content-Length upstream with an upgrade, which carries no body', async () => {
    const up = await upstreams();
    const lengths: (string | undefined)[] = [];
    const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem });
    secure.on('upgrade', (req, socket: Socket) => {
      lengths.push(req.headers['content-length']);
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\nno');
    });
    const { port } = await start({ up: { plain: up.plain, tls: await listen(secure) } });
    const headers = [...upgrade, 'Content-Length: 5'];
    expect((await via(port, 'allowed.test:443', { target: '/', headers })).status).toBe(401);
    expect(lengths).toEqual([undefined]);
  });

  it('passes on an answer that does not switch as it arrives', async () => {
    const up = await upstreams();
    const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem });
    secure.on('upgrade', (_req, socket: Socket) => {
      cleanups.push(() => socket.destroy());
      // No length and no end: a gateway that collects the whole body sends nothing.
      socket.write('HTTP/1.1 200 OK\r\n\r\nfirst-piece');
    });
    const { port } = await start({ up: { plain: up.plain, tls: await listen(secure) } });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    const first = readUntil(tls, (t) => t.includes('first-piece'));
    tls.write(requestText('allowed.test', { target: '/', headers: upgrade }));
    expect(await first).toMatch(/^HTTP\/1\.1 200 [\s\S]*connection: close[\s\S]*first-piece$/i);
  });

  it('passes on an upstream answer that does not switch', async () => {
    const up = await upstreams();
    const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem });
    secure.on('upgrade', (_req, socket: Socket) =>
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\nno'),
    );
    const { port } = await start({ up: { plain: up.plain, tls: await listen(secure) } });
    expect(await via(port, 'allowed.test:443', { target: '/', headers: upgrade })).toEqual({ status: 401, body: 'no' });
  });
});

describe('gateway: broker hosts', () => {
  const always: AlwaysReachable[] = [{ host: 'code.test', port: 443, paths: ['/repos/a/b/**'], via: 'broker' }];

  it('reaches a broker host with the key of the URL and checks its TLS', async () => {
    const broker = await brokerDouble();
    const { port, up } = await start({ always, broker });
    const { status, body } = await via(port, 'code.test:443', { target: '/repos/a/b/x' });
    expect(status).toBe(200);
    expect(upstreamRequest(body)).toMatchObject({ url: '/repos/a/b/x', headers: { host: 'code.test' } });
    expect(broker.connects).toEqual([
      { target: 'code.test:443', auth: `Basic ${Buffer.from('grant-name:proxy@key').toString('base64')}` },
    ]);
    expect(up.tls.counter.connections).toBe(0);
  });

  it('refuses a broker that shows another CA, or refuses the tunnel', async () => {
    for (const broker of [
      await brokerDouble({ ca: upstreamCa }),
      await brokerDouble({ answer: 'HTTP/1.1 407 No\r\nContent-Length: 0\r\n\r\n' }),
    ]) {
      const { port, up } = await start({ always, broker });
      expect(await via(port, 'code.test:443', { target: '/repos/a/b/x' })).toEqual(
        refused(502, 'Agent Desk could not reach code.test'),
      );
      expect(up.tls.counter.connections).toBe(0);
    }
  });

  it('retries a broker that drops the first attempts, then sends the request once', async () => {
    const broker = await brokerDouble({ drop: 2 });
    const { port } = await start({ always, broker });
    const { status, body } = await via(port, 'code.test:443', { target: '/repos/a/b/x', method: 'POST' });
    expect(status).toBe(200);
    expect(upstreamRequest(body)).toMatchObject({ url: '/repos/a/b/x', method: 'POST' });
    expect(broker.connects).toHaveLength(3);
  });

  it('retries a broker that drops the TLS handshake of a tunnel', async () => {
    const broker = await brokerDouble({ dropHandshake: 1 });
    const { port } = await start({ always, broker });
    const { status } = await via(port, 'code.test:443', { target: '/repos/a/b/x', method: 'POST' });
    expect(status).toBe(200);
    expect(broker.connects).toHaveLength(2);
    expect(broker.requests).toEqual(['/repos/a/b/x']);
  });

  it('does not ask a broker with an untrusted certificate again', async () => {
    const broker = await brokerDouble({ ca: upstreamCa });
    const { port } = await start({ always, broker });
    expect(await via(port, 'code.test:443', { target: '/repos/a/b/x' })).toEqual(
      refused(502, 'Agent Desk could not reach code.test'),
    );
    expect(broker.connects).toHaveLength(1);
  });

  /** Waits between attempts that last until the case ends them, or until the gateway gives them up. */
  function heldWaits() {
    const waits: { ms: number; signal: AbortSignal; end(): void }[] = [];
    const brokerWait: NonNullable<GatewayOptions['brokerWait']> = (ms, signal) =>
      new Promise((end, fail) => {
        signal.addEventListener('abort', () => fail(new Error('given up')));
        waits.push({ ms, signal, end });
      });
    const entered = (count: number) => vi.waitFor(() => expect(waits).toHaveLength(count), { timeout: 3000 });
    return { waits, brokerWait, entered };
  }

  const websocket = ['Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: a2V5'];
  const LARGE = 1024 * 1024;
  const largePost = requestText('code.test', {
    target: '/repos/a/b/x',
    method: 'POST',
    headers: [`Content-Length: ${LARGE}`],
    body: 'x'.repeat(LARGE),
  });

  it.each([
    ['a GET', requestText('code.test', { target: '/repos/a/b/x' })],
    ['an upgrade', requestText('code.test', { target: '/repos/a/b/x', headers: websocket })],
    ['a large POST', largePost],
  ])('gives up the wait, and sends nothing, when the client of %s leaves', async (_name, request) => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait });
    const socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    socket.write(request);
    await entered(1);
    socket.end(() => socket.destroy());
    await vi.waitFor(() => expect(waits[0]?.signal.aborted).toBe(true));
    expect(broker.connects).toHaveLength(1);
    expect(broker.requests).toEqual([]);
  });

  it('sends a large body whole, once, after a wait', async () => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait });
    const socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    const answer = readUntil(socket, complete);
    socket.write(largePost);
    await entered(1);
    waits[0]?.end();
    expect(parse(await answer).status).toBe(200);
    await vi.waitFor(() => expect(broker.bodies).toEqual([LARGE]));
  });

  it('sends an HTTP/2 body whole after a wait', async () => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait });
    const tls = await secured(await tunnel(port, 'code.test:443'), 'code.test', ['h2']);
    const live = h2Connect('https://code.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    const stream = live.request({ ':path': '/repos/a/b/x', ':method': 'POST' });
    stream.on('error', () => {});
    stream.end(Buffer.alloc(LARGE, 1));
    await entered(1);
    waits[0]?.end();
    await vi.waitFor(() => expect(broker.bodies).toEqual([LARGE]));
  });

  /** Far less than `LARGE`: a waiting request with such a body fills it. */
  const HOLD = 64 * 1024;

  it('sends a body too large to hold whole, once, when the broker is back', async () => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait, heldBodyBytes: HOLD });
    const socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    const answer = readUntil(socket, complete);
    socket.write(largePost);
    await entered(1);
    waits[0]?.end();
    expect(parse(await answer).status).toBe(200);
    expect(broker.bodies).toEqual([LARGE]);
    expect(broker.requests).toEqual(['/repos/a/b/x']);
  });

  // With such a body the rest of it fits the buffers on its way, so its end is read before the client's.
  it.each([1, 16 * 1024, 128 * 1024])(
    'never completes a request whose client left with a body %i bytes over the hold',
    async (over) => {
      const broker = await brokerDouble({ drop: 1 });
      const { brokerWait, waits, entered } = heldWaits();
      const { port } = await start({ always, broker, brokerWait, heldBodyBytes: HOLD });
      const socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
      const size = HOLD + over;
      const headers = [`Content-Length: ${size}`];
      socket.write(
        requestText('code.test', { target: '/repos/a/b/x', method: 'POST', headers, body: 'x'.repeat(size) }),
      );
      await entered(1);
      await new Promise<void>((done) => socket.end(() => done()));
      socket.destroy();
      waits[0]?.end();
      // Either the gateway saw the close while it waited and sent nothing, or it breaks off what it had begun to send.
      await vi.waitFor(() => expect(waits[0]?.signal.aborted || broker.seen.broken === 1).toBe(true), {
        timeout: 3000,
      });
      expect(broker.bodies).toEqual([]);
    },
  );

  it('sends an HTTP/2 body too large to hold whole, once, when the broker is back', async () => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait, heldBodyBytes: HOLD });
    const tls = await secured(await tunnel(port, 'code.test:443'), 'code.test', ['h2']);
    const live = h2Connect('https://code.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    const stream = live.request({ ':path': '/repos/a/b/x', ':method': 'POST' });
    stream.on('error', () => {});
    stream.end(Buffer.alloc(LARGE, 1));
    await entered(1);
    waits[0]?.end();
    await vi.waitFor(() => expect(broker.bodies).toEqual([LARGE]), { timeout: 3000 });
    expect(broker.requests).toEqual(['/repos/a/b/x']);
  });

  it.each([
    ['cancelled its stream', 1024],
    ['closed its socket', 1024],
    ['cancelled its stream', HOLD + 1024],
    ['closed its socket', HOLD + 1024],
  ])('completes no HTTP/2 request whose client %s during the wait (body of %i bytes)', async (dropped, size) => {
    const broker = await brokerDouble({ drop: 1 });
    const { brokerWait, waits, entered } = heldWaits();
    const { port } = await start({ always, broker, brokerWait, heldBodyBytes: HOLD });
    const raw = await tunnel(port, 'code.test:443');
    const tls = await secured(raw, 'code.test', ['h2']);
    const live = h2Connect('https://code.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    const stream = live.request({ ':path': '/repos/a/b/x', ':method': 'POST' });
    stream.on('error', () => {});
    // Sent whole, so nothing but the client's leaving keeps it from being forwarded.
    stream.end(Buffer.alloc(size, 1));
    await entered(1);
    if (dropped === 'cancelled its stream') stream.close(h2.NGHTTP2_CANCEL);
    // No GOAWAY and no reset, as of a client process that is killed.
    else raw.destroy();
    await vi.waitFor(() => expect(waits[0]?.signal.aborted).toBe(true));
    expect(broker.requests).toEqual([]);
  });

  it('does not forward an upgrade whose client left while the broker was retried', async () => {
    const broker = await brokerDouble({ drop: 1 });
    const own: { socket?: TLSSocket } = {};
    const { port } = await start({
      always,
      broker,
      // The client leaves during the wait and the next attempt is made all the same, so its tunnel opens.
      brokerWait: (_ms, signal) =>
        new Promise((done) => {
          signal.addEventListener('abort', () => done());
          own.socket?.end(() => own.socket?.destroy());
        }),
    });
    own.socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    own.socket.write(requestText('code.test', { target: '/repos/a/b/x', headers: websocket }));
    // The second tunnel opens and is closed unused.
    await vi.waitFor(() => expect(broker.seen.closed).toBe(2), { timeout: 3000 });
    expect(broker.connects).toHaveLength(2);
    expect(broker.requests).toEqual([]);
  });

  it('retries a broker that is not listening yet', async () => {
    const spare = await listen(createHttpServer());
    await cleanups.pop()?.();
    let broker: Awaited<ReturnType<typeof brokerDouble>> | undefined;
    const { port } = await start({
      always,
      broker: { url: `http://g:k@127.0.0.1:${spare.port}` },
      // The broker comes back during the first wait.
      brokerWait: async () => void (broker ??= await brokerDouble({ port: spare.port })),
    });
    expect((await via(port, 'code.test:443', { target: '/repos/a/b/x' })).status).toBe(200);
    expect(broker?.requests).toEqual(['/repos/a/b/x']);
  });

  it('retries a broker whose TLS handshake stalls', async () => {
    const broker = await brokerDouble({ stall: 1 });
    const { port } = await start({ always, broker, limits: { connectMs: 300 }, brokerWait: async () => {} });
    const { status } = await via(port, 'code.test:443', { target: '/repos/a/b/x', method: 'POST' });
    expect(status).toBe(200);
    expect(broker.connects).toHaveLength(2);
  });

  it('gives an attempt no longer than the time left', async () => {
    const broker = await brokerDouble({ stall: Infinity });
    const { port } = await start({ always, broker, brokerRetryMs: 300, limits: { connectMs: 60_000 } });
    expect(await via(port, 'code.test:443', { target: '/repos/a/b/x' })).toEqual(
      refused(502, 'Agent Desk could not reach code.test'),
    );
  });

  it('answers 502 at once when the broker refuses the tunnel', async () => {
    const broker = await brokerDouble({ answer: 'HTTP/1.1 407 No\r\nContent-Length: 0\r\n\r\n' });
    const { port } = await start({ always, broker });
    expect(await via(port, 'code.test:443', { target: '/repos/a/b/x' })).toEqual(
      refused(502, 'Agent Desk could not reach code.test'),
    );
    expect(broker.connects).toHaveLength(1);
  });

  it('answers 502 after the retry limit when the broker stays down', async () => {
    const broker = await brokerDouble({ drop: Infinity });
    const waited: number[] = [];
    let passed = 0;
    const { port } = await start({
      always,
      broker,
      brokerRetryMs: 2500,
      clock: { now: () => new Date(Date.now() + passed) },
      brokerWait: async (ms) => {
        waited.push(ms);
        passed += ms;
      },
    });
    expect(await via(port, 'code.test:443', { target: '/repos/a/b/x' })).toEqual(
      refused(502, 'Agent Desk could not reach code.test'),
    );
    // The next wait would not fit the limit.
    expect(waited).toEqual([500, 1000]);
    expect(broker.connects).toHaveLength(3);
  });

  it('answers a large POST with 502 when the broker stays down, and frees what it held of it', async () => {
    const broker = await brokerDouble({ drop: Infinity });
    const { brokerWait, waits, entered } = heldWaits();
    let passed = 0;
    let down = true;
    const { port } = await start({
      always,
      broker,
      heldBodyBytes: LARGE,
      brokerRetryMs: 2500,
      clock: { now: () => new Date(Date.now() + passed) },
      brokerWait: async (ms, signal) => {
        if (!down) return brokerWait(ms, signal);
        passed += ms;
        // Real time, so the gateway takes in more of the body than the check below leaves room for.
        await new Promise((done) => setTimeout(done, 50));
      },
    });
    const post = (size: number) =>
      requestText('code.test', {
        target: '/repos/a/b/x',
        method: 'POST',
        headers: [`Content-Length: ${size}`],
        body: 'x'.repeat(size),
      });
    expect(await via(port, 'code.test:443', { target: '/repos/a/b/x', method: 'POST' })).toEqual(
      refused(502, 'Agent Desk could not reach code.test'),
    );
    const first = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    const answer = readUntil(first, complete);
    first.write(post(2 * LARGE));
    expect(parse(await answer).status).toBe(502);
    // A body that fits is read whole, so its client is seen to leave: were the first one still held, it would not be.
    down = false;
    const second = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    second.write(post(LARGE - 64 * 1024));
    await entered(1);
    second.end(() => second.destroy());
    await vi.waitFor(() => expect(waits[0]?.signal.aborted).toBe(true));
    expect(broker.requests).toEqual([]);
  });

  it('stops retrying when the gateway closes', async () => {
    const broker = await brokerDouble({ drop: Infinity });
    const { brokerWait, waits, entered } = heldWaits();
    const { port, close } = await start({ always, broker, brokerWait });
    const socket = await secured(await tunnel(port, 'code.test:443'), 'code.test');
    socket.write(requestText('code.test', { target: '/repos/a/b/x' }));
    await entered(1);
    await close();
    expect(waits[0]?.signal.aborted).toBe(true);
    expect(broker.connects).toHaveLength(1);
  });

  it('asks a broker that drops the connection only once for its health', async () => {
    const broker = await brokerDouble({ drop: Infinity });
    const { port } = await start({ always, broker });
    expect((await exchange(client(port), requestText('gateway', { target: '/healthz' }))).status).toBe(503);
    expect(broker.connects).toHaveLength(1);
  });

  it('is healthy once the broker answers for a host of the policy', async () => {
    const health = (port: number) => exchange(client(port), requestText('gateway', { target: '/healthz' }));
    const broker = await brokerDouble();
    expect((await health((await start({ always, broker })).port)).status).toBe(200);
    expect(broker.connects.map((c) => c.target)).toEqual(['code.test:443']);
    expect((await health((await start({ always })).port)).status).toBe(503);
    expect((await health((await start()).port)).status).toBe(503);
    expect((await health((await start({ broker: await brokerDouble() })).port)).status).toBe(200);
  });
});

describe('gateway: direct upstreams', () => {
  it('answers 502 for an upstream whose certificate is not trusted', async () => {
    const up = await upstreams();
    const { port } = await start({
      up,
      dial: () => ({ address: '127.0.0.1', port: up.tls.port, servername: 'localhost' }),
    });
    expect(await via(port, 'allowed.test:443', { target: '/' })).toEqual(
      refused(502, 'Agent Desk could not reach allowed.test'),
    );
  });

  it('refuses a private address, unless the operator opened the range, which widens no level', async () => {
    const up = await upstreams();
    const P = up.plain.port;
    const always: AlwaysReachable[] = [{ host: 'allowed.test', port: P, paths: ['/**'], via: 'direct' }];
    const resolve = vi.fn(async () => ['127.0.0.1']);
    const closed = await start({ up, always, dial: null, resolve });
    expect(await plain(closed.port, `http://allowed.test:${P}/`)).toEqual(blockedAnswer('allowed.test'));
    expect(closed.blocked).toEqual([{ host: 'allowed.test', kind: 'site' }]);
    expect(up.plain.counter.connections).toBe(0);
    const open = await start({ up, always, dial: null, resolve, allowCidrs: '127.0.0.0/8' });
    expect((await plain(open.port, `http://allowed.test:${P}/`)).status).toBe(200);
    expect(await plain(open.port, `http://other.test:${P}/`)).toEqual(blockedAnswer('other.test'));
  });

  it('answers 502 for a name that does not resolve', async () => {
    const { port } = await start({ dial: null, resolve: async () => [] });
    expect(await plain(port, 'http://allowed.test/')).toEqual(refused(502, 'Agent Desk could not reach allowed.test'));
  });
});

describe('gateway: long and large streams', () => {
  it('passes each piece at once and keeps a stream open through its pauses', async () => {
    let send: (text: string) => void = () => {};
    const up = await upstreams((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send = (text) => (text === '' ? res.end() : res.write(text));
      res.write('first-piece');
    });
    const { port } = await start({ up, limits: { idleMs: 1000 } });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    const first = readUntil(tls, (t) => t.includes('first-piece'));
    tls.write(requestText('allowed.test', { target: '/' }));
    expect(await first).not.toContain('second-piece');
    for (let i = 0; i < 3; i++) {
      await new Promise((done) => setTimeout(done, 400));
      const piece = readUntil(tls, (t) => t.includes('more'));
      send('more');
      await piece;
    }
    const last = readUntil(tls, (t) => t.endsWith('0\r\n\r\n'));
    send('second-piece');
    send('');
    expect(await last).toContain('second-piece');
  });

  /** An HTTP/2 client on a tunnel of its own. */
  async function h2Client(port: number) {
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test', ['h2']);
    const live = h2Connect('https://allowed.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    return live;
  }

  it('keeps an HTTP/2 answer that is still arriving past the idle limit', async () => {
    const up = await upstreams((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      let sent = 0;
      const timer = setInterval(() => {
        res.write('more.');
        if (++sent < 10) return;
        clearInterval(timer);
        res.end('done');
      }, 100);
      res.on('close', () => clearInterval(timer));
    });
    const { port } = await start({ up, limits: { idleMs: 400 } });
    const stream = (await h2Client(port)).request({ ':path': '/' });
    let body = '';
    stream.on('data', (c: Buffer) => (body += c.toString()));
    stream.on('error', () => {});
    await new Promise((done) => stream.on('close', done));
    expect(body).toBe(`${'more.'.repeat(10)}done`);
  });

  it('closes a silent HTTP/2 connection after the idle limit', async () => {
    const { port } = await start({ limits: { idleMs: 200 } });
    const live = await h2Client(port);
    const closed = new Promise<string>((done) => live.once('close', () => done('closed')));
    const late = new Promise<string>((done) => setTimeout(() => done('still open'), 2000));
    expect(await Promise.race([closed, late])).toBe('closed');
  });

  it('streams 300 MB with backpressure', { timeout: 120_000 }, async () => {
    const MB = 1024 * 1024;
    const total = 300 * MB;
    const up = await upstreams((req, res) => {
      let bytes = 0;
      let pauseAt = 8 * MB;
      req.on('data', (c: Buffer) => {
        bytes += c.length;
        if (bytes < pauseAt) return;
        pauseAt += 8 * MB;
        req.pause();
        setTimeout(() => req.resume(), 5);
      });
      req.on('end', () => {
        const body = String(bytes);
        res.writeHead(200, { 'content-length': body.length }).end(body);
      });
    });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    const chunk = Buffer.alloc(MB, 1);
    const before = process.memoryUsage().rss;
    let peak = before;
    const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
    cleanups.push(() => clearInterval(sample));
    const answer = readUntil(tls, complete);
    tls.write(requestText('allowed.test', { target: '/', method: 'POST', headers: [`Content-Length: ${total}`] }));
    for (let sent = 0; sent < total; sent += MB) {
      if (!tls.write(chunk)) await new Promise((done) => tls.once('drain', done));
    }
    expect(parse(await answer).body).toBe(String(total));
    expect(peak - before).toBeLessThan(100 * MB);
  });
});

describe('gateway: the room', () => {
  const dnsQuery = (name: string) => {
    const labels = name.split('.').flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]);
    const message = Buffer.concat([
      Buffer.from([0, 7, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
      ...labels,
      Buffer.from([0, 0, 1, 0, 1]),
    ]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(message.length);
    return Buffer.concat([length, message]);
  };

  async function lookup(port: number, name: string): Promise<string> {
    const socket = await tunnel(port, '10.96.0.10:53', ['X-Room: udp']);
    const answer = readUntil(socket, (t) => t.length >= 2 && t.length >= 2 + Buffer.from(t, 'latin1').readUInt16BE(0));
    const frame = dnsQuery(name);
    // Split over two writes: a frame may arrive in pieces.
    socket.write(frame.subarray(0, 3));
    setTimeout(() => socket.write(frame.subarray(3)), 10);
    return [...Buffer.from(await answer, 'latin1').subarray(-4)].join('.');
  }

  it('answers DNS itself, then knows the site of a caught connection', async () => {
    const resolve = vi.fn(async () => ['93.184.216.34']);
    const { port, blocked } = await start({ resolve });
    const address = await lookup(port, 'other.test');
    expect(address).toMatch(/^198\.1[89]\./);
    const tls = await secured(await tunnel(port, `${address}:443`, ['X-Room: tcp']), 'other.test');
    expect((await exchange(tls, requestText('other.test', { target: '/' }))).body).toBe(
      'Network access blocked: other.test\n',
    );
    expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('closes at once on a made-up address it never gave out, and the next lookup works', async () => {
    const { port, up } = await start();
    const socket = client(port);
    const all = readUntil(socket);
    socket.write('CONNECT 198.19.255.200:443 HTTP/1.1\r\nX-Room: tcp\r\n\r\n');
    expect(await all).toBe('');
    const address = await lookup(port, 'allowed.test');
    const tls = await secured(await tunnel(port, `${address}:443`, ['X-Room: tcp']), 'allowed.test');
    expect((await exchange(tls, requestText('allowed.test', { target: '/' }))).status).toBe(200);
    expect(up.tls.counter.connections).toBe(1);
  });

  it('closes every other UDP port', async () => {
    const { port } = await start();
    const socket = client(port);
    const all = readUntil(socket);
    socket.write('CONNECT 10.96.0.10:443 HTTP/1.1\r\nX-Room: udp\r\n\r\n');
    expect(await all).toBe('');
  });

  it('judges a caught connection to a real address by the address', async () => {
    const { port, blocked } = await start();
    const socket = await tunnel(port, '93.184.216.34:80', ['X-Room: tcp']);
    expect((await exchange(socket, requestText('93.184.216.34', { target: '/' }))).status).toBe(403);
    expect(blocked).toEqual([{ host: '93.184.216.34', kind: 'site' }]);
  });
});

describe('gateway: upstream connections', () => {
  const get = requestText('allowed.test', { target: '/' });

  it('reuses one upstream connection for the GETs and HEADs of a site, across tunnels', async () => {
    const { port, up } = await start();
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    expect((await exchange(tls, get)).status).toBe(200);
    expect((await exchange(tls, get)).status).toBe(200);
    expect((await via(port, 'allowed.test:443', { target: '/again' })).status).toBe(200);
    expect(up.tls.counter.connections).toBe(1);
  });

  it('sends a request with a body on a connection of its own', async () => {
    const { port, up } = await start();
    const post: Req = { target: '/', method: 'POST', headers: ['Content-Length: 1'], body: 'x' };
    expect((await via(port, 'allowed.test:443', { target: '/' })).status).toBe(200);
    expect((await via(port, 'allowed.test:443', post)).status).toBe(200);
    expect((await via(port, 'allowed.test:443', post)).status).toBe(200);
    expect(up.tls.counter.connections).toBe(3);
  });

  it('sends a GET again when the site closed the connection it was kept for', async () => {
    const seen = new WeakSet<Socket>();
    // Like a site whose idle limit passed: the second request on a connection finds it closed.
    const up = await upstreams((req, res) => {
      if (seen.has(req.socket)) return void req.socket.destroy();
      seen.add(req.socket);
      echo(req, res);
    });
    const { port } = await start({ up });
    expect((await via(port, 'allowed.test:443', { target: '/' })).status).toBe(200);
    expect((await via(port, 'allowed.test:443', { target: '/' })).status).toBe(200);
    expect(up.tls.counter.connections).toBe(2);
  });

  it('closes a kept connection after the idle limit', async () => {
    let closed: Promise<string> | undefined;
    const up = await upstreams((req, res) => {
      closed = new Promise((done) => req.socket.once('close', () => done('closed')));
      echo(req, res);
    });
    const { port } = await start({ up, limits: { idleMs: 200 } });
    expect((await plain(port, 'http://allowed.test/')).status).toBe(200);
    // Well under the site's own keep-alive limit (5 s), so only the gateway can have closed it.
    const late = new Promise<string>((done) => setTimeout(() => done('still open'), 2000));
    expect(await Promise.race([closed, late])).toBe('closed');
  });

  it('does not send a GET again when an HTTP/2 client cancelled it', async () => {
    const hung: string[] = [];
    const up = await upstreams((req, res) => {
      if (req.url === '/hang') return void hung.push(req.url);
      echo(req, res);
    });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test', ['h2']);
    const live = h2Connect('https://allowed.test', { createConnection: () => tls });
    live.on('error', () => {});
    cleanups.push(() => live.destroy());
    const first = live.request({ ':path': '/' });
    await new Promise((done) => first.on('end', done).resume());
    const cancelled = live.request({ ':path': '/hang' });
    cancelled.on('error', () => {});
    await vi.waitFor(() => expect(hung).toHaveLength(1));
    cancelled.close(h2.NGHTTP2_CANCEL);
    // A second send would reach the site well within this time.
    await new Promise((done) => setTimeout(done, 500));
    expect(hung).toHaveLength(1);
    expect(up.tls.counter.connections).toBe(1);
  });
});

describe('gateway: overlapping connection attempts (#788)', () => {
  /**
   * An HTTPS upstream behind a TCP front: the first `silent` connections are accepted and never answered, later ones are
   * served after `delayMs`. Records what was served, and counts the connections open now.
   */
  async function slowUpstream(o: { silent?: number; delayMs?: number } = {}) {
    const served: { method: string; body: string }[] = [];
    const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem }, (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        served.push({ method: req.method ?? '', body });
        echo(req, res);
      });
    });
    const state = { open: 0 };
    let n = 0;
    const front = createNetServer({ pauseOnConnect: true }, (socket) => {
      state.open += 1;
      socket.once('close', () => (state.open -= 1));
      n += 1;
      // Read and dropped, so that the close of the other side is seen.
      if (n <= (o.silent ?? 0)) return void socket.resume();
      const timer = setTimeout(() => secure.emit('connection', socket), o.delayMs ?? 0);
      socket.once('close', () => clearTimeout(timer));
    });
    const up: Upstreams = { tls: await listen(front), plain: (await upstreams()).plain };
    return { up, served, state };
  }

  const post: Req = { target: '/p', method: 'POST', headers: ['content-length: 5'], body: 'hello' };

  it.each([
    ['GET', { target: '/g' } as Req, ''],
    ['POST with a body', post, 'hello'],
  ])(
    'answers a %s in just over 1 s when the first connection stays silent, sent once',
    async (_name, request, body) => {
      const { up, served, state } = await slowUpstream({ silent: 1 });
      const { port } = await start({ up });
      const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
      const sent = Date.now();
      expect((await exchange(tls, requestText('allowed.test', request))).status).toBe(200);
      expect(Date.now() - sent).toBeGreaterThanOrEqual(950);
      expect(Date.now() - sent).toBeLessThan(8_000);
      expect(served).toEqual([{ method: request.method ?? 'GET', body }]);
      expect(up.tls.counter.connections).toBe(2);
      // The silent one is closed.
      await vi.waitFor(() => expect(state.open).toBeLessThanOrEqual(1));
    },
  );

  it('answers one 502 at 10 s when every connection stays silent, after three, none left open', async () => {
    const { up, served, state } = await slowUpstream({ silent: Infinity });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    const sent = Date.now();
    expect((await exchange(tls, requestText('allowed.test', { target: '/' }))).status).toBe(502);
    expect(Date.now() - sent).toBeGreaterThanOrEqual(9_900);
    expect(Date.now() - sent).toBeLessThan(18_000);
    expect(up.tls.counter.connections).toBe(3);
    await vi.waitFor(() => expect(state.open).toBe(0));
    expect(served).toEqual([]);
  }, 20_000);

  it('waits for a healthy handshake of 2 s, and sends the request once', async () => {
    const { up, served } = await slowUpstream({ delayMs: 2_000 });
    const { port } = await start({ up });
    expect((await via(port, 'allowed.test:443', post)).status).toBe(200);
    expect(served).toEqual([{ method: 'POST', body: 'hello' }]);
  });

  it('remembers nothing: two identical requests in a row behave the same', async () => {
    let n = 0;
    const secure = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem }, echo);
    // Every first connection of the two is silent.
    const front = createNetServer({ pauseOnConnect: true }, (socket) => {
      n += 1;
      if (n % 2 === 1) return void socket.resume();
      secure.emit('connection', socket);
    });
    const up: Upstreams = { tls: await listen(front), plain: (await upstreams()).plain };
    const { port } = await start({ up });
    for (const connections of [2, 4]) {
      const sent = Date.now();
      expect((await via(port, 'allowed.test:443', post)).status).toBe(200);
      expect(Date.now() - sent).toBeGreaterThanOrEqual(950);
      expect(up.tls.counter.connections).toBe(connections);
    }
  });

  it('makes no second attempt for a certificate it does not trust', async () => {
    const up = await upstreams();
    const { port } = await start({
      up,
      dial: () => ({ address: '127.0.0.1', port: up.tls.port, servername: 'localhost' }),
    });
    expect((await via(port, 'allowed.test:443', { target: '/' })).status).toBe(502);
    await new Promise((done) => setTimeout(done, 1_300));
    expect(up.tls.counter.connections).toBe(1);
  });

  it.each([
    ['a GET', { target: '/' } as Req],
    ['a large POST', { target: '/', method: 'POST', headers: ['content-length: 2000000'], body: 'x'.repeat(2e6) }],
  ])('starts no new attempt once the client of %s has left', async (_name, request) => {
    const { up, served, state } = await slowUpstream({ silent: Infinity });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    tls.write(requestText('allowed.test', request));
    await vi.waitFor(() => expect(up.tls.counter.connections).toBe(1));
    await new Promise((done) => setTimeout(done, 200));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 1_500));
    expect(up.tls.counter.connections).toBe(1);
    expect(state.open).toBe(0);
    expect(served).toEqual([]);
  });

  const bigPost: Req = { target: '/p', method: 'POST', headers: ['content-length: 2000000'], body: 'x'.repeat(2e6) };

  it('starts no further attempt for a body too large to hold', async () => {
    const { up, served } = await slowUpstream({ silent: 1 });
    const limits = { connectMs: 2_000 };
    const { port } = await start({ up, limits, heldBodyBytes: 1024 });
    expect((await via(port, 'allowed.test:443', bigPost)).status).toBe(502);
    expect(up.tls.counter.connections).toBe(1);
    expect(served).toEqual([]);
  });

  it('starts no new attempt once a client with a body too large to hold has left', async () => {
    const { up, served } = await slowUpstream({ silent: Infinity });
    const { port } = await start({ up, heldBodyBytes: 1024 });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    tls.write(requestText('allowed.test', bigPost));
    await vi.waitFor(() => expect(up.tls.counter.connections).toBe(1));
    await new Promise((done) => setTimeout(done, 200));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 3_000));
    expect(up.tls.counter.connections).toBe(1);
    expect(served).toEqual([]);
  }, 20_000);

  it('starts no new attempt once the client of an upgrade has left', async () => {
    const { up, state } = await slowUpstream({ silent: Infinity });
    const { port } = await start({ up });
    const tls = await secured(await tunnel(port, 'allowed.test:443'), 'allowed.test');
    tls.write(requestText('allowed.test', { target: '/', headers: ['Connection: Upgrade', 'Upgrade: websocket'] }));
    await vi.waitFor(() => expect(up.tls.counter.connections).toBe(1));
    tls.destroy();
    await new Promise((done) => setTimeout(done, 1_500));
    expect(up.tls.counter.connections).toBe(1);
    expect(state.open).toBe(0);
  });

  it('tries the next checked address at once when the first refuses', async () => {
    const up = await upstreams();
    const P = up.plain.port;
    const always: AlwaysReachable[] = [{ host: 'allowed.test', port: P, paths: ['/**'], via: 'direct' }];
    // Nothing listens on 127.0.0.2.
    const resolve = async () => ['127.0.0.2', '127.0.0.1'];
    const { port } = await start({ up, always, dial: null, resolve, allowCidrs: '127.0.0.0/8' });
    expect((await plain(port, `http://allowed.test:${P}/`)).status).toBe(200);
  });

  it('counts the DNS lookup in the connect limit', async () => {
    const up = await upstreams();
    const P = up.plain.port;
    const always: AlwaysReachable[] = [{ host: 'allowed.test', port: P, paths: ['/**'], via: 'direct' }];
    const resolve = () => new Promise<string[]>(() => {});
    const { port } = await start({ up, always, dial: null, resolve, limits: { connectMs: 300 } });
    expect((await plain(port, `http://allowed.test:${P}/`)).status).toBe(502);
  });
});
