import { createHash } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { BlockList, connect as netConnect, isIP, type Server, type Socket } from 'node:net';
import { pipeline, Transform, type TransformCallback, type Writable } from 'node:stream';
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket, type SecureContext } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { trace } from '@opentelemetry/api';
import { isBlockedIp } from '@agentdesk/contracts';
import type { Clock } from '../clock';
import { lastPieceHeldBack } from '../net/last-piece';
import { raceConnect } from '../net/race-connect';
import { issueLeaf } from './ca';
import type { CommentBook } from './comment-book';
import { isMutationOf, matchCommentReply, readChangeRequestLink, readCommentId } from './comment-replies';
import {
  grantSecretName,
  proxyKeyMatches,
  type CompiledChangeRequestReply,
  CompiledCommentReply,
  type CompiledSwapRoute,
  type Grant,
  type GrantSubject,
} from './grant';
import type { GrantReader } from './grant-store';
import { checkSourcePod, podGrantName, type PodDirectory } from './pod-directory';
import { matchRequest, routesOnHost } from './route-match';
import { createScrubber } from './scrub';
import { dropPlaceholders, swapIntoSlot } from './swap';

export type BrokerLogLine = {
  orgId?: string;
  subject?: GrantSubject;
  subjectId?: string;
  host?: string;
  method?: string;
  route?: number;
  reason?:
    | 'not_run_pod'
    | 'bad_key'
    | 'no_grant'
    | 'wrong_pod'
    | 'blocked'
    | 'upstream'
    | 'upgrade'
    | 'limit'
    /** A created comment's reply was too large to read, so there is no claim. */
    | 'comment_limit';
  /** Set when a declared host's request matched no route and went out without a credential. */
  unmatched?: 'path' | 'method' | 'route';
  status?: number;
  bytes?: number;
};

/** What one run pod (untrusted code) may cost the shared broker. Every field has a default. */
export interface BrokerLimits {
  /** Client connections open at once, all pods together. */
  maxConnections: number;
  /** Client connections open at once from one source address. */
  maxConnectionsPerIp: number;
  /** A client or tunnel socket with no traffic for this long is closed. */
  idleMs: number;
  /** Time a client has, after `200 Connection Established`, to start the TLS handshake and finish it. */
  handshakeMs: number;
  /** Time to open the upstream connection, TLS included. */
  connectMs: number;
  /** Time a client has to send a full request head; and the whole request. */
  headersMs: number;
  requestMs: number;
  /** Leaf certificates kept; the oldest goes first. */
  leafCacheMax: number;
  /** The most the broker copies to read a created comment's id: of one reply, of one run's open calls, and of all. */
  commentReplyMaxBytes: number;
  commentCopyPerRunBytes: number;
  commentCopyTotalBytes: number;
  /** The most of request bodies held while their upstream is connected: of one run's calls, and of all. */
  heldBodyPerRunBytes: number;
  heldBodyTotalBytes: number;
}

export const DEFAULT_BROKER_LIMITS: BrokerLimits = {
  maxConnections: 1024,
  maxConnectionsPerIp: 128,
  idleMs: 120_000,
  handshakeMs: 10_000,
  connectMs: 10_000,
  headersMs: 15_000,
  requestMs: 300_000,
  leafCacheMax: 1000,
  commentReplyMaxBytes: 512 * 1024,
  commentCopyPerRunBytes: 4 * 1024 * 1024,
  commentCopyTotalBytes: 32 * 1024 * 1024,
  heldBodyPerRunBytes: 8 * 1024 * 1024,
  heldBodyTotalBytes: 32 * 1024 * 1024,
};

export interface BrokerProxyOptions {
  grants: GrantReader;
  pods: PodDirectory;
  runsNamespace: string;
  skipPodCheck: boolean;
  allowCidrs: readonly string[];
  upstreamCa?: readonly string[];
  resolve?: (host: string) => Promise<string[]>;
  /** Dev fake hosts only: where to connect for a declared host and port, and the name to verify there. */
  dial?: (host: string, port: number) => { address: string; port: number; servername: string } | undefined;
  log: (line: BrokerLogLine) => void;
  clock: Clock;
  limits?: Partial<BrokerLimits>;
  /** Where the ids of created comments go; without it no reply is read for them. */
  commentBook?: CommentBook;
  /** The same for the links of created change requests, kept apart so they never push out comment ids. */
  changeRequestBook?: CommentBook;
}

const TEXT = {
  auth: 'proxy authentication required',
  upstream: 'the broker could not reach the upstream host',
  upgrade: 'upgrade is not allowed on this host',
  badRequest: 'the broker only proxies HTTPS: use CONNECT',
  tooLarge: 'the request body is too large',
} as const;

const LEAF_TTL_MS = 3_600_000;
/** The most of a request body the broker reads before it answers the request itself. */
const ANSWER_BODY_MAX = 64 * 1024;
/** Of what a client sends ahead into a pass-through tunnel that is still connecting. */
const EARLY_BYTES_MAX = 64 * 1024;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

type Reason = NonNullable<BrokerLogLine['reason']>;

interface CreatedRules {
  comments: CompiledCommentReply[];
  links: CompiledChangeRequestReply[];
}

interface Context {
  name: string;
  keySha256: string;
  target: string;
  hostname: string;
  port: number;
}

const noop = (): void => undefined;

/** An address of the host is in a blocked range. */
class BlockedAddress extends Error {}

/** Reads and drops the body; false as soon as it is over `max` bytes. */
function discardBody(req: IncomingMessage, max: number): Promise<boolean> {
  if (Number(req.headers['content-length'] ?? 0) > max) return Promise.resolve(false);
  return new Promise((resolve) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes > max) resolve(false);
    });
    req.on('end', () => resolve(true));
    req.on('error', () => resolve(false));
  });
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function plain(status: number, text: string, extra: Record<string, string> = {}): string {
  const reasons: Record<number, string> = {
    400: 'Bad Request',
    407: 'Proxy Authentication Required',
    502: 'Bad Gateway',
  };
  const head = { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(text)), Connection: 'close' };
  const lines = Object.entries({ ...head, ...extra }).map(([k, v]) => `${k}: ${v}`);
  return `HTTP/1.1 ${status} ${reasons[status] ?? 'Error'}\r\n${lines.join('\r\n')}\r\n\r\n${text}`;
}

function parseTarget(target: string): { hostname: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:/@\s[\]]+)):(\d{1,5})$/.exec(target);
  if (m === null) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { hostname: (m[1] ?? m[2] ?? '').toLowerCase(), port };
}

function clientAddress(socket: Socket): string {
  const a = socket.remoteAddress ?? '';
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

function cleanHeaders(headers: IncomingMessage['headers']): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) out[k] = v;
  return out;
}

async function scrubString(pairs: { value: string; placeholder: string }[], text: string): Promise<string> {
  const t = createScrubber(pairs);
  const chunks: Buffer[] = [];
  const done = new Promise<string>((resolve) => {
    t.on('data', (c: Buffer) => chunks.push(c));
    t.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  t.end(Buffer.from(text));
  return done;
}

function decoders(encoding: string | undefined): Transform[] | null {
  if (encoding === undefined) return [];
  const out: Transform[] = [];
  const names = encoding
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== 'identity');
  for (const n of names.reverse()) {
    if (n === 'gzip' || n === 'x-gzip') out.push(createGunzip());
    else if (n === 'deflate') out.push(createInflate());
    else if (n === 'br') out.push(createBrotliDecompress());
    else return null;
  }
  return out;
}

/**
 * The broker: a forward proxy for run pods. The pod names its grant and proves its proxy key in `Proxy-Authorization`
 * (Basic, grant name as the user name). A host the grant declares gets its TLS ended with a leaf from the run's own
 * CA, and each inner request is matched, swapped and its response scrubbed. Any other host is a plain tunnel after the
 * blocked-range check. Upstream is always verified TLS.
 */
export function createBrokerProxy(o: BrokerProxyOptions): { server: Server; close(): Promise<void> } {
  const tracer = trace.getTracer('agentdesk-broker');
  // Built once: reading the roots for every connection would cost far more than the connection itself.
  const trust = createSecureContext({ ca: [...rootCertificates, ...(o.upstreamCa ?? [])] });
  const resolve = o.resolve ?? (async (host: string) => (await dns.lookup(host, { all: true })).map((a) => a.address));
  const allow = new BlockList();
  for (const cidr of o.allowCidrs) {
    const [base = '', bits = ''] = cidr.split('/');
    const family = isIP(base);
    if (family !== 0) allow.addSubnet(base, Number(bits), family === 6 ? 'ipv6' : 'ipv4');
  }
  const limits: BrokerLimits = { ...DEFAULT_BROKER_LIMITS, ...o.limits };
  const sockets = new Set<Socket>();
  const perIp = new Map<string, number>();
  const leaves = new Map<string, { at: number; ctx: Promise<SecureContext> }>();
  const contexts = new WeakMap<object, Context>();
  /** Bytes copied from replies still open, all requests together. */
  let copying = 0;
  /** The part of `copying` each run holds, by subject id: one pod's held calls cannot take the others' room. */
  const copyingByRun = new Map<string, number>();
  /** Bytes of request bodies now held, all requests together, and the part each run holds, as above. */
  let holding = 0;
  const holdingByRun = new Map<string, number>();

  const begin = (base: BrokerLogLine, spanName: string): ((extra: BrokerLogLine) => void) => {
    const span = tracer.startSpan(spanName, {
      attributes: { 'broker.host': base.host ?? '', 'http.request.method': base.method ?? 'CONNECT' },
    });
    let ended = false;
    return (extra) => {
      if (ended) return;
      ended = true;
      const line = { ...base, ...extra };
      try {
        o.log(line);
      } catch {
        // A failing log sink must not break a request.
      }
      if (line.status !== undefined) span.setAttribute('http.response.status_code', line.status);
      if (line.route !== undefined) span.setAttribute('broker.route', line.route);
      if (line.reason !== undefined) span.setAttribute('broker.reason', line.reason);
      if (line.unmatched !== undefined) span.setAttribute('broker.unmatched', line.unmatched);
      span.end();
    };
  };

  const identity = (grant: Grant): BrokerLogLine => ({
    orgId: grant.orgId,
    subject: grant.subject,
    subjectId: grant.subjectId,
  });

  /** Reads the grant the header names and checks the key and the source pod. */
  const authenticate = async (
    header: string | undefined,
    socket: Socket,
  ): Promise<{ grant: Grant; name: string } | { reason: Reason; grant?: Grant }> => {
    if (header === undefined || !/^basic /i.test(header)) return { reason: 'no_grant' };
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon === -1) return { reason: 'no_grant' };
    const name = decoded.slice(0, colon);
    const key = decoded.slice(colon + 1);
    // The pod's own labels fix the one grant name it may ask for: any other name is refused before a read, so a pod
    // cannot make the broker read, or cache, names it made up.
    if (!o.skipPodCheck) {
      const pod = o.pods.lookup(clientAddress(socket));
      if (pod === null || podGrantName(pod) !== name) return { reason: 'wrong_pod' };
    }
    let grant: Grant | null;
    try {
      grant = await o.grants.read(name);
    } catch {
      return { reason: 'no_grant' };
    }
    if (grant === null || grantSecretName(grant.orgId, grant.subject, grant.subjectId) !== name) {
      return { reason: 'no_grant' };
    }
    if (!proxyKeyMatches(key, grant.proxyKeySha256)) return { reason: 'bad_key', grant };
    const pod = checkSourcePod(o.pods, clientAddress(socket), {
      runsNamespace: o.runsNamespace,
      expect: { orgId: grant.orgId, subject: grant.subject, subjectId: grant.subjectId },
      skip: o.skipPodCheck,
    });
    if (pod !== 'ok') return { reason: pod, grant };
    return { grant, name };
  };

  const isAllowed = (address: string): boolean => {
    const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
    return isIP(v4) === 4 ? allow.check(v4, 'ipv4') : allow.check(address, 'ipv6');
  };

  /** The addresses to connect to. Throws `BlockedAddress` when any DNS answer is in a blocked range. */
  const pin = async (hostname: string): Promise<string[]> => {
    const addresses = isIP(hostname) !== 0 ? [hostname] : await resolve(hostname);
    if (addresses.length === 0) throw new Error('no address');
    for (const a of addresses) {
      const zone = a.split('%')[0] ?? '';
      if (isIP(zone) === 0 || (isBlockedIp(zone) && !isAllowed(zone))) throw new BlockedAddress();
    }
    return addresses;
  };

  /** An upstream socket `close` ends too. */
  const track = <S extends Socket>(up: S): S => {
    sockets.add(up);
    up.on('error', () => up.destroy());
    up.once('close', () => sockets.delete(up));
    return up;
  };

  const leafContext = (grant: Grant, hostname: string): Promise<SecureContext> => {
    const now = o.clock.now().getTime();
    const key = `${sha256(grant.ca.certPem)}|${hostname}`;
    const hit = leaves.get(key);
    if (hit !== undefined && now - hit.at < LEAF_TTL_MS) return hit.ctx;
    leaves.delete(key);
    const ctx = issueLeaf(grant.ca, hostname, { clock: o.clock }).then((leaf) =>
      createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }),
    );
    while (leaves.size >= limits.leafCacheMax) {
      const oldest = leaves.keys().next();
      if (oldest.done === true) break;
      leaves.delete(oldest.value);
    }
    leaves.set(key, { at: now, ctx });
    ctx.catch(() => leaves.delete(key));
    return ctx;
  };

  const refuse = (res: ServerResponse, status: number, text: string): void => {
    res.writeHead(status, {
      'content-type': 'text/plain',
      'content-length': Buffer.byteLength(text),
      connection: 'close',
    });
    res.end(text);
  };

  /** A copy of a body as it passes, within the per-body and total limits; past one it is dropped for good. */
  const boundedCopy = (
    run: string,
    onLimit: () => void,
  ): { add(chunk: Buffer): void; text(): string | null; release(): void } => {
    let chunks: Buffer[] | null = [];
    let held = 0;
    const release = (): void => {
      copying -= held;
      const left = (copyingByRun.get(run) ?? 0) - held;
      if (left > 0) copyingByRun.set(run, left);
      else copyingByRun.delete(run);
      held = 0;
      chunks = null;
    };
    return {
      add(chunk) {
        if (chunks === null) return;
        if (
          held + chunk.length > limits.commentReplyMaxBytes ||
          (copyingByRun.get(run) ?? 0) + chunk.length > limits.commentCopyPerRunBytes ||
          copying + chunk.length > limits.commentCopyTotalBytes
        ) {
          release();
          onLimit();
          return;
        }
        chunks.push(Buffer.from(chunk));
        held += chunk.length;
        copying += chunk.length;
        copyingByRun.set(run, (copyingByRun.get(run) ?? 0) + chunk.length);
      },
      text: () => (chunks === null ? null : Buffer.concat(chunks).toString('utf8')),
      release,
    };
  };

  /**
   * Takes the body of `req` while its upstream is connected: a body left unread pauses the client's connection, and a
   * paused one does not show that the client has gone. Past a limit the rest is left unread until it can be sent on,
   * and the request has `overflowed`. A byte counts until the upstream has taken it or the request has ended.
   */
  const bodyHold = (run: string, req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    let held = 0;
    let overflowed = false;
    const keep = (chunk: Buffer): void => {
      chunks.push(chunk);
      held += chunk.length;
      holding += chunk.length;
      const ofRun = (holdingByRun.get(run) ?? 0) + chunk.length;
      holdingByRun.set(run, ofRun);
      if (holding <= limits.heldBodyTotalBytes && ofRun <= limits.heldBodyPerRunBytes) return;
      overflowed = true;
      req.pause();
    };
    req.on('data', keep);
    /** Gives up to `bytes` of this request's count back; never more than it still holds. */
    const giveBack = (bytes: number): void => {
      const given = Math.min(bytes, held);
      if (given === 0) return;
      held -= given;
      holding -= given;
      const left = (holdingByRun.get(run) ?? 0) - given;
      if (left > 0) holdingByRun.set(run, left);
      else holdingByRun.delete(run);
    };
    /** Stops holding: what is held is dropped, and its count given back. */
    const release = (): void => {
      req.off('data', keep);
      chunks.length = 0;
      giveBack(held);
    };
    return {
      release,
      overflowed: () => overflowed,
      /** Writes what was held, ahead of the rest of the body; each piece counts until it is written out. */
      sendTo(to: Writable, each: (chunk: Buffer) => void): void {
        req.off('data', keep);
        for (const chunk of chunks.splice(0)) {
          each(chunk);
          to.write(chunk, () => giveBack(chunk.length));
        }
      },
      /** For a request that is not sent on: the rest is read and thrown away, so the client gets its answer. */
      drop(): void {
        release();
        req.resume();
      },
    };
  };

  /** The reply rules for this request; none of a kind the run's grant does not collect. */
  const createdRules = (grant: Grant, ctx: Context, path: string): CreatedRules => {
    if (grant.collectKey === undefined || grant.subject !== 'run') return { comments: [], links: [] };
    const req = { host: ctx.hostname, port: ctx.port, path };
    return {
      comments: o.commentBook === undefined ? [] : matchCommentReply(grant.commentReplies ?? [], req),
      links: o.changeRequestBook === undefined ? [] : matchCommentReply(grant.changeRequestReplies ?? [], req),
    };
  };

  /**
   * For a reply that may hold a new comment's id or change request's link: a last stream stage that copies the bytes
   * as they pass and records it in its flush, so before the client sees the end. Null for every other reply. `release`
   * gives the copy back and must run however the reply ends.
   */
  const replyTap = (
    grant: Grant,
    rules: CreatedRules,
    asked: () => string | null,
    onLimit: () => void,
  ): { stage: Transform; release(): void } | null => {
    const { commentBook, changeRequestBook } = o;
    const { collectKey } = grant;
    const all = [...rules.comments, ...rules.links];
    if (collectKey === undefined || all.length === 0) return null;
    const run = { orgId: grant.orgId, projectId: grant.projectId, runId: grant.subjectId };
    const copy = boundedCopy(grant.subjectId, () => {
      // A large reply to a read is no lost claim: say nothing when what was asked can create nothing.
      const query = asked();
      const reads = query !== null && all.every((r) => r.mutation !== undefined && !isMutationOf(query, r.mutation));
      if (!reads) onLimit();
    });
    const asMutation = (mutation: string | undefined): boolean =>
      mutation === undefined || isMutationOf(asked() ?? '', mutation);
    const record = (): void => {
      const body = copy.text();
      if (body === null) return;
      for (const rule of rules.comments) {
        if (!asMutation(rule.mutation)) continue;
        const id = readCommentId(rule, body);
        if (id === null) continue;
        commentBook?.add(collectKey, run, id);
        break;
      }
      for (const rule of rules.links) {
        if (!asMutation(rule.mutation)) continue;
        const link = readChangeRequestLink(rule, body);
        if (link !== null) changeRequestBook?.add(collectKey, run, link);
      }
    };
    const stage = new Transform({
      transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
        copy.add(chunk);
        cb(null, chunk);
      },
      flush(cb: TransformCallback): void {
        try {
          record();
        } catch {
          // Reading a reply must never break it: there is just no claim.
        }
        copy.release();
        cb();
      },
    });
    return { stage, release: copy.release };
  };

  /** One request inside a TLS-ended tunnel to a declared host. */
  const handleInner = async (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: Context,
    done: (extra: BrokerLogLine) => void,
  ): Promise<void> => {
    const method = req.method ?? '';
    let grant: Grant | null;
    try {
      grant = await o.grants.read(ctx.name);
    } catch {
      grant = null;
    }
    if (grant === null || grant.proxyKeySha256 !== ctx.keySha256) {
      refuse(res, 407, TEXT.auth);
      done({ status: 407, reason: 'no_grant' });
      return;
    }
    const who = identity(grant);
    const path = req.url ?? '';
    const match = matchRequest(grant, { host: ctx.target, method, path });
    // A request no route covers goes out with no credential: the route match decides whether one is added, not whether
    // the request may leave.
    const matched = match.kind === 'route' ? match : null;
    const unmatched: BrokerLogLine['unmatched'] | undefined =
      matched !== null
        ? undefined
        : match.kind === 'undeclared'
          ? 'route'
          : routesOnHost(grant, ctx.target).some((r) => r.methods.length === 0 || r.methods.includes(method))
            ? 'path'
            : 'method';
    const mark: BrokerLogLine = {
      ...who,
      ...(matched !== null ? { route: matched.route.index } : {}),
      ...(unmatched !== undefined ? { unmatched } : {}),
    };
    if (req.headers.upgrade !== undefined) {
      refuse(res, 400, TEXT.upgrade);
      done({ ...mark, status: 400, reason: 'upgrade' });
      return;
    }
    if (match.kind === 'answer') {
      // The body is read so the client can finish writing, and dropped: nothing of it is logged or sent on.
      const dropped = await discardBody(req, ANSWER_BODY_MAX);
      if (!dropped) {
        refuse(res, 413, TEXT.tooLarge);
        done({ ...who, route: match.route.index, status: 413, reason: 'limit' });
        return;
      }
      const { status, contentType, body } = match.route.answer;
      res.writeHead(status, { 'content-type': contentType, 'content-length': Buffer.byteLength(body) });
      res.end(body);
      done({ ...who, route: match.route.index, status });
      return;
    }

    let source: Record<string, string | string[]>;
    let outPath = path;
    let swapped = false;
    let pairs: { value: string; placeholder: string }[] = [];
    if (matched !== null) {
      // Every route that covers the request swaps its own slot, each on what the one before returned.
      let current = { headers: cleanHeaders(req.headers), url: new URL(path, `https://${ctx.target}`) };
      const swappedKeys: string[] = [];
      const swappedRoutes: CompiledSwapRoute[] = [];
      for (const r of matched.routes) {
        if (swappedKeys.includes(r.credentialKey)) continue;
        const step = swapIntoSlot(r, current, grant.values, grant.placeholders);
        current = { headers: step.headers, url: step.url };
        if (step.swapped.length === 0) continue;
        swappedKeys.push(r.credentialKey);
        swappedRoutes.push(r);
      }
      source = current.headers;
      swapped = swappedRoutes.length > 0;
      if (swappedRoutes.some((r) => r.attach.kind === 'query')) {
        outPath = `${path.split(/[?#]/, 1)[0] ?? ''}${current.url.search}`;
      }
      pairs = swappedRoutes.flatMap((r) => scrubPairs(grant, r, req.headers.authorization));
    } else {
      // The path is forwarded raw, never parsed: it may be one `new URL` would throw on or resolve.
      const dropped = dropPlaceholders({ headers: cleanHeaders(req.headers), path }, Object.values(grant.placeholders));
      source = dropped.headers;
      outPath = dropped.path;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(source)) if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    headers.host = ctx.port === 443 ? ctx.hostname : ctx.target;
    // Only a swapped response is scrubbed, and the scrubber reads plain bytes.
    if (matched !== null) headers['accept-encoding'] = 'identity';
    // The framing header is hop-by-hop and dropped above; Node would send a body of unknown length unframed.
    if (matched === null && req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';

    const dialled = o.dial?.(ctx.hostname, ctx.port);
    const port = dialled?.port ?? ctx.port;
    // `servername` is the name the certificate is checked against.
    const servername = isIP(ctx.hostname) === 0 ? { servername: dialled?.servername ?? ctx.hostname } : {};
    const left = new AbortController();
    res.once('close', () => left.abort());
    if (res.destroyed) left.abort();
    // A client that leaves in the middle of its body is seen by `res` closing.
    req.on('error', noop);
    const held = bodyHold(grant.subjectId, req);
    // The counts are shared: they are given back however this request ends, a throw on the way included.
    res.once('close', held.release);
    let upstream: Socket;
    try {
      // The request is made only on the winning connection, so it is never sent twice.
      upstream = await raceConnect({
        addresses: () => pin(dialled?.address ?? ctx.hostname),
        open: (host) => track(tlsConnect({ host, port, ...servername, secureContext: trust })),
        ready: 'secureConnect',
        timeoutMs: limits.connectMs,
        leave: left.signal,
        // With the body no longer read, a client that left is not seen.
        mayStartAnother: () => !held.overflowed(),
      });
    } catch (error) {
      held.drop();
      refuse(res, 502, TEXT.upstream);
      done({ ...mark, status: 502, reason: error instanceof BlockedAddress ? 'blocked' : 'upstream' });
      return;
    }
    if (res.destroyed) {
      held.drop();
      upstream.destroy();
      done({ ...mark, status: 502, reason: 'upstream' });
      return;
    }
    // Whatever fails from here on, the connection goes with the client's.
    res.once('close', () => upstream.destroy());

    // Only a POST that carried the real credential can create a comment or a change request.
    const replyRules = swapped && method === 'POST' ? createdRules(grant, ctx, path) : { comments: [], links: [] };
    const onCopyLimit = (): void => {
      try {
        o.log({ ...who, reason: 'comment_limit' });
      } catch {
        // A failing log sink must not break a request.
      }
    };
    // A GraphQL rule also reads what was asked.
    const asked = [...replyRules.comments, ...replyRules.links].some((r) => r.mutation !== undefined)
      ? boundedCopy(grant.subjectId, onCopyLimit)
      : null;

    const up = httpRequest({
      createConnection: () => upstream,
      method,
      path: outPath,
      headers: { ...headers, connection: 'close' },
    });
    // Past the handshake the limit is idle time.
    upstream.setTimeout(limits.idleMs, () => up.destroy(new Error('upstream timeout')));
    up.on('close', () => upstream.destroy());
    let answered = false;
    res.on('close', () => up.destroy());
    req.on('error', () => up.destroy());
    up.on('error', () => {
      if (answered) {
        res.destroy();
        done({ ...mark, status: res.statusCode, reason: 'upstream' });
        return;
      }
      answered = true;
      refuse(res, 502, TEXT.upstream);
      done({ ...mark, status: 502, reason: 'upstream' });
    });
    up.on('response', (upRes) => {
      void (async () => {
        answered = true;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v === undefined || HOP_BY_HOP.has(k)) continue;
          out[k] = v;
        }
        let stages: Transform[] = [];
        if (swapped) {
          const chain = decoders(upRes.headers['content-encoding']);
          if (chain === null) {
            // An encoding the broker cannot decode cannot be scrubbed: fail closed.
            upRes.destroy();
            res.destroy();
            done({ ...mark, status: 502, reason: 'upstream' });
            return;
          }
          delete out['content-length'];
          if (chain.length > 0) delete out['content-encoding'];
          for (const [k, v] of Object.entries(out)) {
            out[k] = Array.isArray(v)
              ? await Promise.all(v.map((x) => scrubString(pairs, x)))
              : await scrubString(pairs, v);
          }
          stages = [...chain, createScrubber(pairs)];
        }
        let bytes = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
            bytes += chunk.length;
            cb(null, chunk);
          },
        });
        const status = upRes.statusCode ?? 502;
        // Only a successful reply can say something was created.
        const tap =
          status >= 200 && status < 300 ? replyTap(grant, replyRules, () => asked?.text() ?? null, onCopyLimit) : null;
        res.writeHead(status, out);
        pipeline([upRes, ...stages, counter, ...(tap ? [tap.stage] : []), res], (err) => {
          tap?.release();
          if (err) res.destroy();
          done({ ...mark, status: upRes.statusCode, bytes, ...(err ? { reason: 'upstream' } : {}) });
        });
      })();
    });
    if (asked !== null) {
      req.on('data', (c: Buffer) => asked.add(c));
      res.once('close', asked.release);
    }
    let into: Writable = up;
    if (held.overflowed()) {
      into = lastPieceHeldBack(up, () => res.destroyed || req.socket.destroyed || req.socket.readableEnded);
      into.pipe(up);
    }
    // What was held goes first, ahead of the rest of the body.
    held.sendTo(into, (chunk) => asked?.add(chunk));
    req.pipe(into);
  };

  const httpOptions = {
    headersTimeout: limits.headersMs,
    requestTimeout: limits.requestMs,
    // Node checks these timeouts on an interval; its default (30 s) would hide a short limit.
    connectionsCheckingInterval: Math.max(1, Math.min(limits.headersMs, limits.requestMs, 30_000)),
  };
  const inner = createServer(httpOptions, (req, res) => {
    const ctx = contexts.get(req.socket);
    if (ctx === undefined) {
      req.socket.destroy();
      return;
    }
    const done = begin({ host: ctx.target, method: req.method ?? '' }, 'broker.request');
    void handleInner(req, res, ctx, done).catch(() => {
      const answered = res.headersSent;
      if (!answered) refuse(res, 502, TEXT.upstream);
      else res.destroy();
      done({ status: answered ? res.statusCode : 502, reason: 'upstream' });
    });
  });

  const server = createServer(httpOptions, (req, res) => {
    void (async () => {
      const done = begin({ method: req.method ?? '' }, 'broker.request');
      const auth = await authenticate(req.headers['proxy-authorization'], req.socket);
      if ('reason' in auth) {
        res.writeHead(407, {
          'proxy-authenticate': 'Basic realm="agentdesk-broker"',
          'content-type': 'text/plain',
          connection: 'close',
        });
        res.end(TEXT.auth);
        done({ ...(auth.grant ? identity(auth.grant) : {}), status: 407, reason: auth.reason });
        return;
      }
      // Upstream is always TLS: a plain-HTTP proxy request has nowhere to go.
      refuse(res, 400, TEXT.badRequest);
      done({ ...identity(auth.grant), status: 400 });
    })().catch(() => res.destroy());
  });

  // The inner server never listens (sockets are handed in), and Node starts the header and request timeout
  // checks on 'listening'. Emit it so those limits run on the requests inside a tunnel.
  inner.emit('listening');
  server.maxConnections = limits.maxConnections;
  // Node drops a connection past maxConnections before 'connection'; leave a trace of it.
  server.on('drop', () => begin({}, 'broker.connection')({ reason: 'limit' }));
  server.on('connection', (s: Socket) => {
    s.on('error', noop);
    // Before a byte is read: only a live sandbox pod in the runs namespace may talk to the broker at all.
    const source = checkSourcePod(o.pods, clientAddress(s), {
      runsNamespace: o.runsNamespace,
      expect: null,
      skip: o.skipPodCheck,
    });
    if (source !== 'ok') {
      s.destroy();
      begin({}, 'broker.connection')({ reason: 'not_run_pod' });
      return;
    }
    const ip = clientAddress(s);
    const open = perIp.get(ip) ?? 0;
    if (open >= limits.maxConnectionsPerIp) {
      s.destroy();
      begin({}, 'broker.connection')({ reason: 'limit' });
      return;
    }
    perIp.set(ip, open + 1);
    sockets.add(s);
    s.setTimeout(limits.idleMs, () => s.destroy());
    s.on('close', () => {
      sockets.delete(s);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left <= 0) perIp.delete(ip);
      else perIp.set(ip, left);
    });
  });

  server.on('connect', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.pause();
    void (async () => {
      const target = req.url ?? '';
      const parsed = parseTarget(target);
      if (parsed === null) {
        socket.end(plain(400, TEXT.badRequest));
        return;
      }
      const done = begin({ host: target }, 'broker.connect');
      const auth = await authenticate(req.headers['proxy-authorization'], socket);
      if ('reason' in auth) {
        socket.end(plain(407, TEXT.auth, { 'Proxy-Authenticate': 'Basic realm="agentdesk-broker"' }));
        done({ ...(auth.grant ? identity(auth.grant) : {}), status: 407, reason: auth.reason });
        return;
      }
      const { grant, name } = auth;
      const who = identity(grant);
      const hostPort = `${parsed.hostname}:${parsed.port}`;
      const declared = matchRequest(grant, { host: hostPort, method: 'CONNECT', path: '/' }).kind !== 'undeclared';

      if (declared) {
        if (head.length > 0) {
          socket.destroy();
          return;
        }
        let secureContext: SecureContext;
        try {
          secureContext = await leafContext(grant, parsed.hostname);
        } catch {
          socket.end(plain(502, TEXT.upstream));
          done({ ...who, status: 502, reason: 'upstream' });
          return;
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const tls = new TLSSocket(socket, { isServer: true, secureContext });
        tls.on('error', noop);
        // A client that never finishes the handshake must not hold the socket.
        const late = setTimeout(() => tls.destroy(), limits.handshakeMs);
        tls.once('secure', () => clearTimeout(late));
        tls.once('close', () => clearTimeout(late));
        contexts.set(tls, {
          name,
          keySha256: grant.proxyKeySha256,
          target: hostPort,
          hostname: parsed.hostname,
          port: parsed.port,
        });
        inner.emit('connection', tls);
        socket.resume();
        return;
      }

      // Read while connecting, so that a client that leaves is seen; what it sent ahead goes first.
      const early = [head];
      let held = head.length;
      const hold = (chunk: Buffer): void => {
        early.push(chunk);
        held += chunk.length;
        if (held > EARLY_BYTES_MAX) socket.pause();
      };
      const left = new AbortController();
      const gone = (): void => left.abort();
      socket.once('end', gone);
      socket.once('close', gone);
      if (socket.destroyed) gone();
      socket.on('data', hold);
      socket.resume();

      let up: Socket;
      try {
        up = await raceConnect({
          addresses: () => pin(parsed.hostname),
          open: (host) => track(netConnect({ host, port: parsed.port })),
          ready: 'connect',
          timeoutMs: limits.connectMs,
          leave: left.signal,
        });
      } catch (error) {
        socket.end(plain(502, TEXT.upstream));
        done({ ...who, status: 502, reason: error instanceof BlockedAddress ? 'blocked' : 'upstream' });
        return;
      }
      socket.pause();
      socket.off('data', hold);
      socket.off('end', gone);
      if (socket.destroyed) {
        up.destroy();
        return;
      }
      up.setTimeout(limits.idleMs, () => up.destroy());
      up.on('close', () => socket.destroy());
      socket.on('close', () => up.destroy());
      up.on('error', () => socket.destroy());
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      for (const chunk of early) if (chunk.length > 0) up.write(chunk);
      socket.pipe(up);
      up.pipe(socket);
      socket.resume();
      done({ ...who, status: 200 });
    })().catch(() => socket.destroy());
  });

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      // The inner server never listens, but 'listening' was emitted on it, which started its check timer.
      inner.close();
      server.close(() => resolve());
      for (const s of sockets) s.destroy();
      if (!server.listening) resolve();
    });

  return { server, close };
}

/** The (value, placeholder) pairs the response of a swapped request is scrubbed for. */
function scrubPairs(
  grant: Grant,
  route: CompiledSwapRoute,
  authorization: string | undefined,
): { value: string; placeholder: string }[] {
  const value = grant.values[route.credentialKey];
  const placeholder = grant.placeholders[route.credentialKey];
  if (value === undefined || placeholder === undefined) return [];
  const pairs = [{ value, placeholder }];
  if (route.attach.kind === 'basic') {
    // The scrubber's own Basic form has an empty user name; the real wire form is base64("user:value").
    let user = route.attach.username;
    if (user === undefined && authorization?.startsWith('Basic ')) {
      const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      user = decoded.slice(0, Math.max(0, decoded.indexOf(':')));
    }
    const b64 = (v: string): string => Buffer.from(`${user ?? ''}:${v}`, 'utf8').toString('base64');
    pairs.push({ value: b64(value), placeholder: b64(placeholder) });
  }
  return pairs;
}
