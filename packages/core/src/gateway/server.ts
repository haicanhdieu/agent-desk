import {
  Agent,
  createServer,
  request as httpRequest,
  METHODS,
  type ClientRequest,
  type ClientRequestArgs,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { createServer as createH2Server, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { pipeline, Transform, type Duplex, type Readable, type TransformCallback, type Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect as tlsConnect, createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { issueLeaf, type PemPair } from '../broker/ca';
import { DEFAULT_BROKER_LIMITS, type BrokerLimits } from '../broker/proxy-server';
import { systemClock, type Clock } from '../clock';
import { raceConnect } from '../net/race-connect';
import { answerDns, createNameBook, isHostName, resolveChecked } from './dns';
import type { BlockedReport } from './blocked-log';
import { compilePolicy, type ProfilePolicy } from './policy';

export interface DialTarget {
  address: string;
  port: number;
  servername?: string;
  ca?: string;
}

export interface GatewayOptions {
  policy: ProfilePolicy;
  listen: { socketPath: string } | { host: '127.0.0.1'; port: number };
  ca: PemPair;
  /** URL with the grant name and proxy key, and the broker's run CA. */
  broker: { url: string; ca: string };
  allowCidrs: string;
  onBlocked(site: Pick<BlockedReport, 'host' | 'kind'>): void;
  limits?: BrokerLimits;
  resolve?: (host: string) => Promise<string[]>;
  /** Only the fake cluster passes one: answers before the lookup and the private-address check. */
  dial?: (host: string, port: number) => DialTarget | undefined;
  clock?: Clock;
  /** For how long a broker that cannot be reached is tried again before the request is answered with 502. */
  brokerRetryMs?: number;
  /** The wait between two attempts; only tests pass one. Rejects once `signal` is aborted. */
  brokerWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** How much of request bodies, in all, is held for requests that wait for the broker. */
  heldBodyBytes?: number;
}

/** Where a request is going, as its connection says. */
interface Site {
  host: string;
  port: number;
  /** The client reached the gateway over TLS, so the upstream is TLS too. */
  secure: boolean;
  tlsName?: string;
}

type Request = IncomingMessage | Http2ServerRequest;
/** What HTTP/1.1 and HTTP/2 responses share. */
interface Response extends NodeJS.WritableStream {
  readonly headersSent: boolean;
  writeHead(status: number, headers: Record<string, string | string[] | number>): unknown;
  destroy(): unknown;
  flushHeaders?(): void;
}

const LEAF_TTL_MS = 3_600_000;
/** Kept upstream connections of one site; the gateway's idle limit closes them. */
const MAX_IDLE_UPSTREAMS = 8;
const DNS_PORT = 53;
const BROKER_RETRY_MS = 90_000;
/** The first wait before the broker is tried again; each next one is twice as long, up to the longest. */
const BROKER_FIRST_WAIT_MS = 500;
const BROKER_LONGEST_WAIT_MS = 8_000;
/** Of request bodies, held in all while their requests wait for the broker. It comes out of the pod's memory. */
const HELD_BODY_BYTES = 32 * 1024 * 1024;
/** How long the close of a client that sent its whole body is given to be read, after a body too large to hold. */
const CLIENT_CLOSE_MS = 500;
const MADE_UP = /^198\.1[89]\./;
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)(?::(\d{1,5}))?$/i;
/** Headers that concern one connection only, and those that would rewrite the request the policy judged. */
const DROPPED = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings',
  'expect',
  'host',
  'x-original-url',
  'x-rewrite-url',
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
]);

const noop = (): void => undefined;

/** The broker was reached and the tunnel failed: asking again would get the same answer. */
class TunnelRefused extends Error {}

/** Whether a TLS handshake failed because its connection was lost or stalled, and not over what was shown in it. */
const connectionLost = (error: unknown): boolean =>
  error instanceof Error &&
  (('code' in error && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) ||
    error.message === 'closed' ||
    error.message === 'connect timeout');

/** What a request does with the wait for its upstream. */
interface Waiter {
  /** Aborted when the request is no longer to be sent, as its client is gone. */
  leave: AbortSignal;
  /** Called before each wait for the broker, and once a direct connection is slow to be made. */
  onWait?: () => void;
}

/** A request that can be sent a second time: a kept connection may turn out to be closed by the site. */
const repeatable = (req: Request): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') &&
  Number(req.headers['content-length'] ?? 0) === 0 &&
  ('stream' in req ? req.stream.endAfterHeaders : req.headers['transfer-encoding'] === undefined);

/** Where a pooled request goes: the pool keeps and hands out connections by these. */
type PooledArgs = ClientRequestArgs & { site: Site; via: 'broker' | 'direct'; waiter: Waiter };

/** Upstream connections kept between requests, one set per site and route. */
class UpstreamPool extends Agent {
  constructor(
    private readonly open: (site: Site, via: 'broker' | 'direct', waiter: Waiter) => Promise<Socket>,
    idleMs: number,
  ) {
    // Without `timeout` the pool clears the idle limit of each connection it keeps.
    super({ keepAlive: true, maxFreeSockets: MAX_IDLE_UPSTREAMS, timeout: idleMs });
  }

  override getName(args?: ClientRequestArgs): string {
    const { site, via } = args as PooledArgs;
    return `${via} ${site.secure ? 'tls' : 'tcp'} ${site.host} ${site.port}`;
  }

  override createConnection(args: ClientRequestArgs, done: (error: Error | null, socket: Duplex) => void): undefined {
    const { site, via, waiter } = args as PooledArgs;
    this.open(site, via, waiter).then(
      (socket) => done(null, socket),
      // Node takes no socket with an error; its types still ask for one.
      (error: Error) => done(error, undefined as unknown as Duplex),
    );
  }
}

/** `host[:port]`, lower case and without brackets; null when it is no host name or address. */
function parseAuthority(value: string): { host: string; port: number | null } | null {
  const match = AUTHORITY.exec(value);
  if (!match) return null;
  const host = (match[1] ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  const port = match[2] === undefined ? null : Number(match[2]);
  if (!(isIP(host) || isHostName(host)) || (port !== null && (port < 1 || port > 65535))) return null;
  return { host, port };
}

const bracketed = (host: string) => (isIP(host) === 6 ? `[${host}]` : host);

/** The one Host (or `:authority`) of a request; null when it is missing, repeated with another value or malformed. */
function askedHost(req: Request): string | null {
  const values: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'host') values.push(req.rawHeaders[i + 1] ?? '');
  }
  const authority = req.headers[':authority'];
  if (typeof authority === 'string') {
    if (values.some((v) => v !== authority)) return null;
    values.splice(0, values.length, authority);
  }
  const [value] = values;
  return value !== undefined && values.length === 1 ? (parseAuthority(value)?.host ?? null) : null;
}

function upstreamHeaders(req: Request, site: Site): Record<string, string | string[]> {
  const named = new Set((req.headers.connection ?? '').split(',').map((h) => h.trim().toLowerCase()));
  // The body's framing is never the client's to drop: Node would send it unframed, as requests of its own.
  named.delete('content-length');
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(':') || name.startsWith('x-forwarded-')) continue;
    if (!DROPPED.has(name) && !named.has(name)) out[name] = value;
  }
  const usual = site.port === (site.secure ? 443 : 80);
  out.host = usual ? bracketed(site.host) : `${bracketed(site.host)}:${site.port}`;
  return out;
}

function responseHeaders(res: IncomingMessage): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined && name !== 'host' && !DROPPED.has(name)) out[name] = value;
  }
  return out;
}

/**
 * Keeps back the last piece of a body, and so the end of its request, until the close of its client had time to be
 * read: a body left unread did not show it. The request of a client that left is broken off and never arrives whole.
 */
function lastPieceHeldBack(up: ClientRequest, clientLeft: () => boolean): Transform {
  let last: Buffer | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
      if (last) this.push(last);
      last = chunk;
      done();
    },
    flush(done: TransformCallback): void {
      void sleep(CLIENT_CLOSE_MS).then(() => {
        if (clientLeft()) return void up.destroy();
        done(null, last);
      });
    },
  });
}

function answer(res: Response, status: number, text: string): void {
  const body = `${text}\n`;
  res.writeHead(status, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/** An answer on a socket that has no response object (a CONNECT or an upgrade), which it closes. */
function answerRaw(socket: Duplex, status: number, text: string): void {
  const body = `${text}\n`;
  socket.end(
    `HTTP/1.1 ${status} Refused\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const CANNOT_FORWARD = 'Agent Desk cannot forward this request';
const cannotReach = (host: string) => `Agent Desk could not reach ${host}`;

export async function startGateway(options: GatewayOptions): Promise<{ port: number | null; close(): Promise<void> }> {
  const limits = options.limits ?? DEFAULT_BROKER_LIMITS;
  const clock = options.clock ?? systemClock;
  const policy = compilePolicy(options.policy);
  const book = createNameBook();
  // Built once: reading the roots for every connection would cost far more than the connection itself.
  const publicRoots = createSecureContext();
  const brokerContext = createSecureContext({ ca: options.broker.ca });
  const brokerUrl = new URL(options.broker.url);
  if (brokerUrl.protocol !== 'http:') throw new Error('the broker URL is not http');
  const brokerAuth = `Basic ${Buffer.from(
    `${decodeURIComponent(brokerUrl.username)}:${decodeURIComponent(brokerUrl.password)}`,
  ).toString('base64')}`;
  const sockets = new Set<Duplex>();
  /** Aborted when the gateway closes, which ends every wait for the broker. */
  const closing = new AbortController();
  const brokerWait = options.brokerWait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  const leaves = new Map<string, { at: number; context: Promise<SecureContext> }>();
  /** The site of each tunnel, by its socket or HTTP/2 session. */
  const tunnels = new WeakMap<object, Site>();

  const track = <S extends Duplex>(socket: S): S => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    return socket;
  };

  const leafContext = (host: string): Promise<SecureContext> => {
    const now = clock.now().getTime();
    const hit = leaves.get(host);
    if (hit && now - hit.at < LEAF_TTL_MS) return hit.context;
    leaves.delete(host);
    const context = issueLeaf(options.ca, host, { clock, anySite: true }).then((leaf) =>
      createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }),
    );
    if (leaves.size >= limits.leafCacheMax) leaves.delete(leaves.keys().next().value ?? '');
    leaves.set(host, { at: now, context });
    context.catch(() => leaves.delete(host));
    return context;
  };

  /** A tunnel through the broker to a host of the grant. */
  const brokerTunnel = (host: string, port: number, timeoutMs = limits.connectMs): Promise<Socket> =>
    new Promise((done, fail) => {
      const target = `${bracketed(host)}:${port}`;
      const req = httpRequest({
        host: brokerUrl.hostname.replace(/^\[|\]$/g, ''),
        port: Number(brokerUrl.port || 80),
        method: 'CONNECT',
        path: target,
        headers: { host: target, 'proxy-authorization': brokerAuth },
        timeout: timeoutMs,
      });
      req.on('connect', (res, socket) => {
        track(socket);
        socket.setTimeout(0);
        if (res.statusCode === 200) return done(socket);
        socket.destroy();
        fail(new TunnelRefused('the broker refused the tunnel'));
      });
      req.on('timeout', () => req.destroy(new Error('connect timeout')));
      req.on('error', fail);
      req.end();
    });

  /**
   * `brokerTunnel` and its TLS handshake, tried again while the broker cannot be reached, as when it restarts. Nothing of
   * the request has been sent yet, so trying again repeats nothing.
   */
  const awaitedBrokerTunnel = async (host: string, port: number, waiter: Waiter): Promise<Socket> => {
    const until = clock.now().getTime() + (options.brokerRetryMs ?? BROKER_RETRY_MS);
    /** The time one step of an attempt gets: none runs past the limit of them all. */
    const stepMs = () => Math.max(1, Math.min(limits.connectMs, until - clock.now().getTime()));
    let signal: AbortSignal | undefined;
    for (let wait = BROKER_FIRST_WAIT_MS; ; wait = Math.min(wait * 2, BROKER_LONGEST_WAIT_MS)) {
      try {
        const tunnel = await brokerTunnel(host, port, stepMs());
        return await secureTunnel(tunnel, host, stepMs()).catch((error: unknown) => {
          tunnel.destroy();
          throw connectionLost(error) ? error : new TunnelRefused('the TLS handshake failed', { cause: error });
        });
      } catch (error) {
        if (error instanceof TunnelRefused || clock.now().getTime() + wait >= until) throw error;
        waiter.onWait?.();
        signal ??= AbortSignal.any([closing.signal, waiter.leave]);
        signal.throwIfAborted();
        await brokerWait(wait, signal);
      }
    }
  };

  /** Resolves once `socket` has emitted `ready`, within the connect time; its idle limit starts then. */
  const opened = (socket: Socket, ready: 'connect' | 'secureConnect', timeoutMs = limits.connectMs): Promise<Socket> =>
    new Promise((done, fail) => {
      const late = setTimeout(() => socket.destroy(new Error('connect timeout')), timeoutMs);
      socket.once(ready, () => {
        clearTimeout(late);
        socket.setTimeout(limits.idleMs, () => socket.destroy());
        done(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(late);
        fail(error);
      });
      socket.once('close', () => fail(new Error('closed')));
    });

  const secureTunnel = (socket: Socket, name: string, timeoutMs?: number): Promise<Socket> =>
    opened(
      track(
        tlsConnect({
          socket,
          secureContext: brokerContext,
          ...(isIP(name) ? { host: name } : { servername: name }),
          ALPNProtocols: ['http/1.1'],
        }),
      ),
      'secureConnect',
      timeoutMs,
    );

  /** A connected socket to the upstream of an allowed request. Throws `refused address` for a private one. */
  const openUpstream = async (site: Site, via: 'broker' | 'direct', waiter: Waiter): Promise<Socket> => {
    if (via === 'broker') return awaitedBrokerTunnel(site.host, site.port, waiter);
    const dialled = options.dial?.(site.host, site.port);
    const port = dialled?.port ?? site.port;
    const context = dialled?.ca ? createSecureContext({ ca: dialled.ca }) : publicRoots;
    // `servername` is the name the certificate is checked against; the connection goes to the checked address.
    const name = dialled?.servername ?? site.host;
    const socket = await raceConnect({
      addresses: dialled
        ? () => Promise.resolve([dialled.address])
        : () => resolveChecked(site.host, { allowCidrs: options.allowCidrs, resolve: options.resolve }),
      open: (host) =>
        track(
          site.secure
            ? tlsConnect({
                host,
                port,
                secureContext: context,
                ...(isIP(name) ? {} : { servername: name }),
                ALPNProtocols: ['http/1.1'],
              })
            : netConnect({ host, port }),
        ),
      ready: site.secure ? 'secureConnect' : 'connect',
      timeoutMs: limits.connectMs,
      leave: AbortSignal.any([closing.signal, waiter.leave]),
      onSlow: waiter.onWait,
    });
    socket.setTimeout(limits.idleMs, () => socket.destroy());
    return socket;
  };

  /**
   * The decision order of one request. Returns how to reach the upstream, or the refusal to answer with.
   */
  const judge = (req: Request, site: Site, target: string) => {
    const refuse = (status: number, text: string) => ({ ok: false as const, status, text });
    if (!target.startsWith('/')) return refuse(400, CANNOT_FORWARD);
    const host = askedHost(req);
    if (host === null) return refuse(400, `Network access blocked: ${site.host} needs one valid Host header`);
    const asked = site.tlsName !== undefined && site.tlsName !== site.host ? site.tlsName : host;
    const verdict = policy.decide({ host: asked, port: site.port, target });
    if (!verdict.allowed) options.onBlocked({ host: asked, kind: verdict.kind });
    if (asked !== site.host) {
      return refuse(421, `Network access blocked: ${asked} (this connection is for ${site.host})`);
    }
    if (!verdict.allowed) return refuse(403, `Network access blocked: ${site.host}`);
    const upgrade = req.headers.upgrade;
    if (upgrade !== undefined && upgrade.toLowerCase() !== 'websocket') return refuse(400, CANNOT_FORWARD);
    return { ok: true as const, via: verdict.via };
  };

  const unreachable = (error: unknown, site: Site): { status: number; text: string } => {
    if (error instanceof Error && error.message === 'refused address') {
      options.onBlocked({ host: site.host, kind: 'site' });
      return { status: 403, text: `Network access blocked: ${site.host}` };
    }
    return { status: 502, text: cannotReach(site.host) };
  };

  const requestOptions = (req: Request, site: Site, target: string, socket: Socket): RequestOptions => ({
    createConnection: () => socket,
    method: req.method,
    path: target,
    headers: upstreamHeaders(req, site),
  });

  const pool = new UpstreamPool(openUpstream, limits.idleMs);

  /** Bytes of request bodies now held, of all requests together. */
  let heldBytes = 0;

  /**
   * Takes the body of `req` while its upstream is waited for: a body left unread pauses the client's connection, and a
   * paused one does not show that the client has gone. Once no more can be held the rest is left unread, and the
   * request has `overflowed`.
   */
  const bodyHold = (req: Request) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let holding = false;
    let overflowed = false;
    const keep = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      heldBytes += chunk.length;
      if (heldBytes <= (options.heldBodyBytes ?? HELD_BODY_BYTES)) return;
      overflowed = true;
      req.pause();
    };
    const free = () => {
      req.off('data', keep);
      heldBytes -= size;
      size = 0;
      return chunks.splice(0);
    };
    return {
      start: (): void => {
        if (holding) return;
        holding = true;
        req.on('data', keep);
      },
      overflowed: () => overflowed,
      /** Writes what was held, ahead of the rest of the body. */
      sendTo: (up: Writable): void => {
        for (const chunk of free()) up.write(chunk);
      },
      drop: (): void => {
        free();
        // The rest is read and thrown away, so the client gets its answer.
        if (holding) req.resume();
      },
    };
  };

  const forward = async (req: Request, res: Response, site: Site, target: string): Promise<void> => {
    const verdict = judge(req, site, target);
    if (!verdict.ok) return answer(res, verdict.status, verdict.text);
    const headers = upstreamHeaders(req, site);
    // The framing header is dropped with the hop-by-hop ones; Node would send a body of unknown length unframed.
    const unframed =
      'stream' in req
        ? !req.stream.endAfterHeaders && req.headers['content-length'] === undefined
        : req.headers['transfer-encoding'] !== undefined;
    if (unframed) headers['transfer-encoding'] = 'chunked';
    // Aborted when nothing more is to be done for this request: see `Waiter`.
    const left = new AbortController();
    const held = bodyHold(req);
    const waiter: Waiter = { leave: left.signal, onWait: held.start };
    const failed = (error: unknown): void => {
      held.drop();
      if (res.headersSent) return void res.destroy();
      const { status, text } = unreachable(error, site);
      answer(res, status, text);
    };
    // An HTTP/2 response has no `destroyed`: only its `close` says that the client is gone.
    let gone = false;
    res.on('close', () => {
      gone = true;
      left.abort();
      held.drop();
    });
    const clientLeft = () =>
      gone ||
      ('stream' in req ? req.stream.destroyed || req.stream.aborted : req.socket.destroyed || req.socket.readableEnded);
    const relay = (up: ClientRequest): void => {
      let response: IncomingMessage | undefined;
      // A connection whose answer arrived whole is kept or closed by its owner, not here.
      const abandon = () => {
        if (!response?.complete) up.destroy();
      };
      res.on('close', abandon);
      up.on('error', (error) => {
        res.off('close', abandon);
        if (gone) return;
        // The site closed a kept connection as the request was sent: once more, on a new one.
        if (up.reusedSocket && !res.headersSent) return void send();
        failed(error);
      });
      up.on('response', (upRes) => {
        response = upRes;
        res.writeHead(upRes.statusCode ?? 502, responseHeaders(upRes));
        res.flushHeaders?.();
        pipeline(upRes, res, (error) => {
          if (error) res.destroy();
        });
      });
      const body: Readable = req;
      body.on('error', () => up.destroy());
      let into: Writable = up;
      if (held.overflowed()) {
        into = lastPieceHeldBack(up, clientLeft);
        into.pipe(up);
      }
      held.sendTo(into);
      body.pipe(into);
    };
    const fresh = async (): Promise<void> => {
      const socket = await openUpstream(site, verdict.via, waiter);
      if (gone) return void socket.destroy();
      const up = httpRequest({ ...requestOptions(req, site, target, socket), headers });
      up.on('close', () => socket.destroy());
      relay(up);
    };
    const send = () =>
      fresh().catch((error: unknown) => {
        if (!gone) failed(error);
      });
    if (!repeatable(req)) return send();
    const pooled: PooledArgs = {
      agent: pool,
      host: site.host,
      port: site.port,
      method: req.method,
      path: target,
      headers,
      site,
      via: verdict.via,
      waiter,
    };
    relay(httpRequest(pooled));
  };

  const forwardUpgrade = async (
    req: IncomingMessage,
    client: Duplex,
    head: Buffer,
    site: Site,
    target: string,
  ): Promise<void> => {
    client.on('error', () => client.destroy());
    const verdict = judge(req, site, target);
    if (!verdict.ok) return answerRaw(client, verdict.status, verdict.text);
    let socket: Socket;
    const left = new AbortController();
    // One that ended its side counts as gone, as below.
    client.once('end', () => left.abort());
    client.once('close', () => left.abort());
    try {
      socket = await openUpstream(site, verdict.via, { leave: left.signal });
    } catch (error) {
      if (client.destroyed) return;
      const { status, text } = unreachable(error, site);
      return answerRaw(client, status, text);
    }
    // The client left while the upstream was opened, and nothing is to be sent for it. One that only ended its side stays
    // half open: it is not `destroyed`.
    if (client.destroyed || client.readableEnded) {
      client.destroy();
      return void socket.destroy();
    }
    const headers = upstreamHeaders(req, site);
    // No body goes with it (what the client sent follows a 101), so none is declared.
    delete headers['content-length'];
    Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
    const up = httpRequest({ ...requestOptions(req, site, target, socket), headers });
    client.on('close', () => socket.destroy());
    up.on('error', () => client.destroy());
    const head101 = (res: IncomingMessage) => {
      const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      return `${lines.join('\r\n')}\r\n\r\n`;
    };
    up.on('upgrade', (res, upstream, first) => {
      client.write(head101(res));
      client.write(first);
      upstream.write(head);
      upstream.on('close', () => client.destroy());
      upstream.pipe(client);
      client.pipe(upstream);
    });
    // Not switched: the answer is passed on as it arrives, and the connection ends with it (and so delimits a body of
    // unknown length).
    up.on('response', (res) => {
      const headers = { ...responseHeaders(res), connection: 'close' };
      const lines = Object.entries(headers).flatMap(([name, v]) => [v].flat().map((one) => `${name}: ${one}`));
      client.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n${lines.join('\r\n')}\r\n\r\n`);
      pipeline(res, client, (error) => {
        if (error) client.destroy();
        socket.destroy();
      });
    });
    up.end();
  };

  const httpOptions = {
    headersTimeout: limits.headersMs,
    requestTimeout: limits.requestMs,
    // Node checks these timeouts on an interval; its default (30 s) would hide a short limit.
    connectionsCheckingInterval: Math.max(1, Math.min(limits.headersMs, limits.requestMs, 30_000)),
    // A request without Host gets a text too (`askedHost`).
    requireHostHeader: false,
  };

  // Inside a tunnel: the site is the tunnel's, and only the origin form is a request.
  const inner = createServer(httpOptions, (req, res) => {
    const site = tunnels.get(req.socket);
    if (!site) return void req.socket.destroy();
    void forward(req, res, site, req.url ?? '').catch(() => res.destroy());
  });
  inner.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const site = tunnels.get(socket);
    if (!site) return void socket.destroy();
    void forwardUpgrade(req, socket, head, site, req.url ?? '').catch(() => socket.destroy());
  });
  inner.on('connect', (_req, socket: Duplex) => answerRaw(socket, 400, CANNOT_FORWARD));
  // The inner server never listens (sockets are handed in), and Node starts the header and request timeout
  // checks on 'listening'. Emit it so those limits run on the requests inside a tunnel.
  inner.emit('listening');

  let opening: { site: Site; raw: Socket } | undefined;
  const h2 = createH2Server((req, res) => {
    const site = req.stream.session && tunnels.get(req.stream.session);
    if (!site) return void res.stream.destroy();
    void forward(req, res, site, req.url).catch(() => res.stream.destroy());
  });
  h2.on('session', (session) => {
    session.on('error', noop);
    if (!opening) return;
    const { site, raw } = opening;
    tunnels.set(session, site);
    // HTTP/2 reads the connection natively, which leaves the socket's idle timer running: the session keeps its own.
    raw.setTimeout(0);
    session.setTimeout(limits.idleMs, () => raw.destroy());
  });
  h2.on('connect', (_req, res: Http2ServerResponse) => answer(res, 400, CANNOT_FORWARD));

  const serveHttp = (socket: Duplex, site: Site): void => {
    tunnels.set(socket, site);
    inner.emit('connection', socket);
  };

  const serveTls = async (socket: Socket, host: string, port: number): Promise<void> => {
    // A blocked site gets TLS too, so the tool reads why; with another name in the hello, a leaf for that name.
    const tls = new TLSSocket(socket, {
      isServer: true,
      secureContext: await leafContext(host),
      ALPNProtocols: ['h2', 'http/1.1'],
      SNICallback: (name, done) => {
        leafContext(name.toLowerCase()).then(
          (context) => done(null, context),
          (error: Error) => done(error),
        );
      },
    });
    tls.on('error', () => tls.destroy());
    const late = setTimeout(() => tls.destroy(), limits.handshakeMs);
    tls.once('close', () => clearTimeout(late));
    tls.once('secure', () => {
      clearTimeout(late);
      // `servername` is what the client's hello asked for; false or absent without SNI.
      const { servername } = tls;
      const site: Site = { host, port, secure: true, ...(servername ? { tlsName: servername.toLowerCase() } : {}) };
      if (tls.alpnProtocol !== 'h2') return serveHttp(tls, site);
      // Node's own TLS server clears this; on a bare TLSSocket it stays set, and HTTP/2 would wait for it forever.
      Object.assign(tls, { secureConnecting: false });
      // HTTP/2 keeps a session whose client only closed its side open: its requests would be sent for a client gone.
      tls.once('end', () => tls.destroy());
      opening = { site, raw: socket };
      h2.emit('connection', tls);
      opening = undefined;
    });
    socket.resume();
  };

  /** Reads the first bytes of a tunnel: TLS, plain HTTP, or something the gateway closes. */
  const openTunnel = (socket: Socket, head: Buffer, host: string, port: number): void => {
    const late = setTimeout(() => socket.destroy(), limits.handshakeMs);
    socket.once('close', () => clearTimeout(late));
    const start = (first: Buffer): void => {
      clearTimeout(late);
      socket.pause();
      if (first[0] === 0x16) {
        socket.unshift(first);
        void serveTls(socket, host, port).catch(() => socket.destroy());
        return;
      }
      const text = first.toString('latin1', 0, 16);
      if (!METHODS.some((m) => `${m} `.startsWith(text) || text.startsWith(`${m} `))) return void socket.destroy();
      serveHttp(socket, { host, port, secure: false });
      socket.unshift(first);
      socket.resume();
    };
    if (head.length > 0) return start(head);
    socket.once('data', start);
    socket.resume();
  };

  /** The room's UDP: frames of a 2 byte length and a DNS message, both ways. */
  const serveDns = (socket: Socket, head: Buffer): void => {
    let buffer = Buffer.alloc(0);
    const answers = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2 && buffer.length >= 2 + buffer.readUInt16BE(0)) {
          const end = 2 + buffer.readUInt16BE(0);
          const reply = answerDns(buffer.subarray(2, end), book);
          buffer = buffer.subarray(end);
          const length = Buffer.alloc(2);
          length.writeUInt16BE(reply.length);
          this.push(Buffer.concat([length, reply]));
        }
        done();
      },
    });
    socket.write(ESTABLISHED);
    answers.write(head);
    // Piped, so a room that does not read its answers is not read from either.
    socket.pipe(answers).pipe(socket);
  };

  /** Checks that the broker answers: for a host of the policy, a tunnel with TLS against the broker's CA. */
  const brokerAnswers = async (): Promise<boolean> => {
    const entry = options.policy.always.find((e) => e.via === 'broker');
    try {
      const socket = entry
        ? await secureTunnel(await brokerTunnel(entry.host, entry.port), entry.host)
        : await opened(
            track(
              netConnect({
                host: brokerUrl.hostname.replace(/^\[|\]$/g, ''),
                port: Number(brokerUrl.port || 80),
              }),
            ),
            'connect',
          );
      socket.destroy();
      return true;
    } catch {
      return false;
    }
  };

  /** A request of a tool that uses the proxy variables: absolute form, `http://` only. */
  const proxied = (url: string): { site: Site; target: string } | null => {
    const match = /^http:\/\/([^/?#]+)(.*)$/i.exec(url);
    const authority = match && parseAuthority(match[1] ?? '');
    if (!match || !authority) return null;
    const rest = match[2] ?? '';
    return {
      site: { host: authority.host, port: authority.port ?? 80, secure: false },
      target: rest.startsWith('/') ? rest : `/${rest}`,
    };
  };

  const front = createServer(httpOptions, (req, res) => {
    void (async () => {
      if (req.url === '/healthz' && req.headers.host === 'gateway') {
        const healthy = await brokerAnswers();
        return answer(res, healthy ? 200 : 503, healthy ? 'ok' : 'the broker does not answer');
      }
      const to = proxied(req.url ?? '');
      if (!to) return answer(res, 400, CANNOT_FORWARD);
      await forward(req, res, to.site, to.target);
    })().catch(() => res.destroy());
  });
  front.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const to = proxied(req.url ?? '');
    if (!to) return answerRaw(socket, 400, CANNOT_FORWARD);
    void forwardUpgrade(req, socket, head, to.site, to.target).catch(() => socket.destroy());
  });
  front.on('connect', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const authority = parseAuthority(req.url ?? '');
    if (!authority || authority.port === null) return answerRaw(socket, 400, CANNOT_FORWARD);
    const { port } = authority;
    let { host } = authority;
    const room = req.headers['x-room'];
    if (room === 'udp') {
      return port === DNS_PORT ? serveDns(socket, head) : void socket.destroy();
    }
    if (room === 'tcp') {
      // A made-up address this process never gave out is closed at once: the next lookup gets a known one.
      const name = book.nameOf(host);
      if (name === null && MADE_UP.test(host)) return void socket.destroy();
      host = name ?? host;
    }
    socket.write(ESTABLISHED);
    openTunnel(socket, head, host, port);
  });
  front.maxConnections = limits.maxConnections;
  front.on('connection', (socket: Socket) => {
    track(socket);
    socket.setTimeout(limits.idleMs, () => socket.destroy());
  });

  await new Promise<void>((done, fail) => {
    front.once('error', fail);
    if ('socketPath' in options.listen) front.listen(options.listen.socketPath, done);
    else front.listen(options.listen.port, options.listen.host, done);
  });
  const address = front.address();

  return {
    port: typeof address === 'object' && address !== null ? address.port : null,
    close: () =>
      new Promise((done) => {
        closing.abort();
        inner.close();
        pool.destroy();
        front.close(() => done());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
