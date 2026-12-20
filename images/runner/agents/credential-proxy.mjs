// The run pod's credential proxy (ADR 0107). It runs in its own container of the run pod, as another user, and is
// the only process that holds the agent's API credential: the agent container gets a placeholder and an address on
// the pod's loopback, and every request it sends there leaves for the one upstream address with the real credential
// in place of whatever the agent sent. Code in the agent container (the agent, repo scripts, a terminal) can use the
// API while the run lives, but cannot read the credential and so cannot take it away.
//
// Env: AGENTDESK_PROXY_UPSTREAM (https base address; its path is kept as a prefix), AGENTDESK_PROXY_AUTH (`x-api-key`
// or `bearer`), AGENTDESK_PROXY_CREDENTIAL (the secret; dropped from the environment once read), AGENTDESK_PROXY_PORT
// (default 8787). Nothing here prints the credential or the upstream address.
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:http';
import { lookup as dnsLookup } from 'node:dns';
import { isBlockedAddress } from './endpoint-guard.mjs';

/** Headers that belong to one hop, or that would carry the agent's own idea of a credential or a target. */
const DROPPED = new Set([
  'authorization',
  'x-api-key',
  'proxy-authorization',
  'proxy-connection',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'host',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

/**
 * The upstream URL for one request path: the upstream's own path is a prefix, the request's path and query follow.
 * Null for anything that is not an origin-form path (`/v1/messages?x=1`), so an absolute or `//host` form can never
 * choose another host: the host comes only from the upstream.
 * @param {URL} upstream
 * @param {string | undefined} path
 * @returns {URL | null}
 */
export function targetUrl(upstream, path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return null;
  const q = path.indexOf('?');
  const pathname = q === -1 ? path : path.slice(0, q);
  // An https URL reads `\` as `/`, and a dot segment (plain or percent-encoded) climbs: either could leave the
  // upstream's path prefix.
  if (pathname.includes('\\') || pathname.split('/').some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg))) return null;
  const search = q === -1 ? '' : path.slice(q);
  const target = new URL(upstream.href);
  target.pathname = `${upstream.pathname.replace(/\/+$/, '')}${pathname}`;
  target.search = search;
  target.hash = '';
  // Whatever the URL rules did with the path, the result must still sit under the upstream's prefix on its host.
  const prefix = upstream.pathname.replace(/\/+$/, '');
  if (target.host !== upstream.host || (target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`))) {
    return null;
  }
  return target;
}

/**
 * The headers sent upstream: the agent's, minus hop and credential headers, plus the real credential.
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {'x-api-key' | 'bearer'} auth
 * @param {string} credential
 * @returns {Record<string, string | string[]>}
 */
export function upstreamHeaders(headers, auth, credential) {
  /** @type {Record<string, string | string[]>} */
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || DROPPED.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  if (auth === 'x-api-key') out['x-api-key'] = credential;
  else out['authorization'] = `Bearer ${credential}`;
  return out;
}

/**
 * A DNS lookup that refuses any answer in a private, loopback or link-local range, on every connection (a name cannot
 * change its answer after a start-up check, as it could with the old one-time guard).
 * @type {import('node:net').LookupFunction}
 */
export const guardedLookup = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    const list = /** @type {import('node:dns').LookupAddress[]} */ (addresses);
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      return callback(Object.assign(new Error('upstream address refused'), { code: 'EADDRREFUSED' }), '', 0);
    }
    if (options.all) return callback(null, list);
    const first = list[0];
    return callback(null, first?.address ?? '', first?.family ?? 4);
  });
};

/**
 * @param {{ upstream: URL; auth: 'x-api-key' | 'bearer'; credential: string; lookup?: import('node:net').LookupFunction;
 *   request?: typeof httpsRequest }} o
 * @returns {import('node:http').Server}
 */
export function createProxy(o) {
  const send = o.request ?? httpsRequest;
  return createServer((req, res) => {
    const target = targetUrl(o.upstream, req.url);
    if (target === null || req.method === 'CONNECT') {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('agentdesk credential proxy: bad request target\n');
      return;
    }
    const up = send(
      target,
      {
        method: req.method,
        headers: upstreamHeaders(req.headers, o.auth, o.credential),
        lookup: o.lookup ?? guardedLookup,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
        // A truncated upstream answer ends the agent's response too, rather than leaving it open.
        upRes.on('close', () => {
          if (!upRes.complete) res.destroy();
        });
      },
    );
    // Only a fixed text leaves: an error can quote the request, and the request carries the credential.
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('agentdesk credential proxy: upstream unavailable\n');
    });
    // The agent going away (mid-request or mid-answer) stops the upstream call.
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const credential = process.env.AGENTDESK_PROXY_CREDENTIAL ?? '';
  delete process.env.AGENTDESK_PROXY_CREDENTIAL;
  const auth = process.env.AGENTDESK_PROXY_AUTH;
  const port = Number(process.env.AGENTDESK_PROXY_PORT ?? '8787');
  let upstream;
  try {
    upstream = new URL(process.env.AGENTDESK_PROXY_UPSTREAM ?? '');
  } catch {
    upstream = null;
  }
  if (credential === '' || (auth !== 'x-api-key' && auth !== 'bearer') || upstream?.protocol !== 'https:') {
    console.error('agentdesk credential proxy: missing or invalid settings');
    process.exit(1);
  }
  if (upstream.username !== '' || upstream.password !== '') {
    console.error('agentdesk credential proxy: the upstream address must not carry credentials');
    process.exit(1);
  }
  createProxy({ upstream, auth, credential }).listen(port, '127.0.0.1');
}
