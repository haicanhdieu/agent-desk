// The pod proxy (ADR 0107): a loopback CONNECT proxy that entrypoint.sh starts and names in HTTPS_PROXY. A host of the
// pod's grant goes to the credential broker; every other host is dialled from here, after an address check that refuses
// what the run NetworkPolicy refuses. It holds no real credential and logs nothing.
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';
import { isBlockedAddress } from './agents/endpoint-guard.mjs';

const LISTEN_PORT = 3130;
const CONNECT_TIMEOUT_MS = 10_000;
/** When each attempt to a direct host starts, counted from the first. There are no more than these. */
const ATTEMPT_AT_MS = [0, 1_000, 3_000];
/** Of what a client sends ahead while its upstream is connecting. */
const EARLY_BYTES_MAX = 64 * 1024;
const CANNOT_REACH = 'the run could not reach this host';

// Ranges the NetworkPolicy blocks and endpoint-guard.mjs does not.
const POLICY_ONLY_RANGES = [
  '168.63.129.16/32',
  '192.0.0.0/24',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
  'fec0::/10',
].join(',');

/** @param {string} cidrs comma list; a malformed entry is ignored, so it opens nothing @returns {BlockList} */
function blockList(cidrs) {
  const list = new BlockList();
  for (const cidr of cidrs.split(',')) {
    const [base = '', bits = ''] = cidr.trim().split('/');
    const family = isIP(base);
    if (family === 0 || !/^\d{1,3}$/.test(bits) || Number(bits) > (family === 4 ? 32 : 128)) continue;
    list.addSubnet(base, Number(bits), family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

const policyOnly = blockList(POLICY_ONLY_RANGES);

/** `address` must be an IP. IPv4-mapped IPv6 also matches the IPv4 ranges. @param {BlockList} list @param {string} address */
const inList = (list, address) => list.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');

/** The IPv4 address inside a mapped, compatible or NAT64 IPv6 one; else `address`. @param {string} address */
function innerV4(address) {
  if (isIP(address) !== 6) return address;
  const normal = new URL(`http://[${address}]/`).hostname;
  const match = /^\[(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(normal);
  if (!match) return address;
  const value = parseInt(match[1] ?? '', 16) * 65536 + parseInt(match[2] ?? '', 16);
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

/** @param {string} address @param {string} allowCidrs comma list @returns {boolean} */
export function isRefusedAddress(address, allowCidrs) {
  const bare = address.split('%')[0] ?? '';
  if (isIP(bare) === 0) return true;
  if (inList(blockList(allowCidrs), bare)) return false;
  return isBlockedAddress(bare) || inList(policyOnly, innerV4(bare));
}

/** @param {string} target `host[:port]`; no port means 443 @returns {{ host: string, port: number } | null} */
function parseTarget(target) {
  const match = /^(\[[0-9a-fA-F:.%]+\]|[^\s:[\]/@]+)(?::(\d{1,5}))?$/.exec(target);
  if (!match) return null;
  const port = Number(match[2] ?? 443);
  if (port < 1 || port > 65535) return null;
  return { host: (match[1] ?? '').toLowerCase(), port };
}

/** @param {string} target CONNECT authority @param {string} hosts comma list @returns {'broker' | 'direct' | null} null: not host[:port] */
export function choosePath(target, hosts) {
  const wanted = parseTarget(target);
  if (!wanted) return null;
  const listed = hosts.split(',').some((entry) => {
    const one = parseTarget(entry);
    return one?.host === wanted.host && one.port === wanted.port;
  });
  return listed ? 'broker' : 'direct';
}

/** @param {import('node:stream').Duplex} socket */
function finish(socket) {
  if (!socket.destroyed) socket.end(() => socket.destroy());
}

/** Pipes both ways; either side closing closes the other. @param {import('node:stream').Duplex} a @param {import('node:net').Socket} b */
function join(a, b) {
  // `a` may have closed while `b` connected; its 'close' is over, so nothing else would close `b`.
  if (a.destroyed) return void b.destroy();
  a.on('close', () => finish(b));
  b.on('close', () => finish(a));
  a.pipe(b);
  b.pipe(a);
}

/**
 * One time limit over a lookup and every dial that follows it.
 * @returns {{ within: <T>(step: Promise<T>) => Promise<T>, open: (socket: import('node:net').Socket) => Promise<import('node:net').Socket>, done: () => void }}
 */
function deadline() {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
  });
  limit.catch(() => {});
  /** @template T @param {Promise<T>} step @returns {Promise<T>} */
  const within = (step) => Promise.race([step, limit]);
  return {
    within,
    async open(socket) {
      try {
        await within(
          new Promise((resolve, reject) => {
            socket.once('connect', resolve);
            socket.on('error', reject);
          }),
        );
        return socket;
      } catch (error) {
        socket.destroy();
        throw error;
      }
    },
    done: () => clearTimeout(timer),
  };
}

/**
 * Overlapping TCP attempts over the checked addresses, so one stuck connection does not fail the call (the gateway and
 * the broker do the same, TLS included; this proxy ends no TLS). An attempt that fails starts the next one at once. The
 * first that connects wins. `stop` closes every other socket and starts nothing more. Nothing is remembered.
 * @param {string[]} addresses @param {(address: string) => import('node:net').Socket} dial
 * @returns {{ connected: Promise<import('node:net').Socket>, stop: () => void }}
 */
function race(addresses, dial) {
  /** @type {Set<import('node:net').Socket>} */
  const open = new Set();
  /** @type {NodeJS.Timeout | undefined} */
  let next;
  let over = false;
  /** @param {import('node:net').Socket} [winner] */
  const stop = (winner) => {
    over = true;
    clearTimeout(next);
    for (const socket of open) if (socket !== winner) socket.destroy();
  };
  /** @type {Promise<import('node:net').Socket>} */
  const connected = new Promise((done, fail) => {
    const from = Date.now();
    let started = 0;
    const attempt = () => {
      clearTimeout(next);
      const address = addresses[started % addresses.length];
      if (over) return;
      if (address === undefined) return fail(new Error('no address'));
      started += 1;
      const socket = dial(address);
      open.add(socket);
      let lost = false;
      const failed = () => {
        if (lost || over) return;
        lost = true;
        open.delete(socket);
        socket.destroy();
        if (started < ATTEMPT_AT_MS.length) return attempt();
        if (open.size === 0) fail(new Error('no address answered'));
      };
      socket.once('connect', () => {
        if (over) return;
        stop(socket);
        done(socket);
      });
      socket.on('error', failed);
      socket.once('close', failed);
      const at = ATTEMPT_AT_MS[started];
      if (at !== undefined) next = setTimeout(attempt, from + at - Date.now());
    };
    attempt();
  });
  return { connected, stop: () => stop() };
}

/**
 * @param {{ brokerUrl: string, hosts: string, allowCidrs: string, port?: number,
 *   resolve?: (host: string) => Promise<string[]>, dial?: (address: string, port: number) => import('node:net').Socket }} o
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function startPodProxy(o) {
  const resolve =
    o.resolve ?? (async (/** @type {string} */ host) => (await lookup(host, { all: true })).map((a) => a.address));
  const dial = o.dial ?? ((/** @type {string} */ address, /** @type {number} */ port) => connect(port, address));
  /** @type {Set<import('node:stream').Duplex>} */
  const sockets = new Set();

  /** @param {import('node:stream').Duplex} socket */
  const track = (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  };

  /**
   * Sends the CONNECT on to the broker with the run's proxy key. Its answer is not parsed, so it passes back unchanged.
   * @param {string} target @param {import('node:stream').Duplex} client @param {Buffer} head
   */
  async function viaBroker(target, client, head) {
    const limit = deadline();
    try {
      const url = new URL(o.brokerUrl);
      // The proxy key travels on this connection in plain TCP, so an URL that asks for anything else gets nothing.
      if (url.protocol !== 'http:') throw new Error('broker URL is not http');
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const upstream = await limit.open(connect(Number(url.port || 80), host));
      track(upstream);
      const userinfo = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      upstream.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
          `Proxy-Authorization: Basic ${Buffer.from(userinfo).toString('base64')}\r\n\r\n`,
      );
      upstream.write(head);
      join(client, upstream);
    } finally {
      limit.done();
    }
  }

  /** @param {string} host @param {number} port @param {import('node:stream').Duplex} client @param {Buffer} head */
  async function direct(host, port, client, head) {
    const limit = deadline();
    // Read while connecting, so that a client that leaves is seen; what it sent ahead goes first.
    const early = [head];
    let held = head.length;
    /** @param {Buffer} chunk */
    const hold = (chunk) => {
      early.push(chunk);
      held += chunk.length;
      if (held > EARLY_BYTES_MAX) client.pause();
    };
    let gone = () => {};
    /** @type {Promise<never>} */
    const left = new Promise((_, reject) => {
      gone = () => reject(new Error('the client left'));
    });
    left.catch(() => {});
    client.once('end', gone);
    client.once('close', gone);
    client.on('data', hold);
    /** @type {ReturnType<typeof race> | undefined} */
    let attempts;
    try {
      const bare = host.replace(/^\[|\]$/g, '');
      const addresses = isIP(bare) ? [bare] : await limit.within(Promise.race([resolve(bare), left]));
      if (addresses.some((address) => isRefusedAddress(address, o.allowCidrs))) throw new Error('refused address');
      if (client.destroyed) return;
      // By address, so no second lookup can answer differently from the one checked.
      attempts = race(addresses, (address) => {
        const socket = dial(address, port);
        track(socket);
        return socket;
      });
      const upstream = await limit.within(Promise.race([attempts.connected, left]));
      client.pause();
      client.off('data', hold);
      client.off('end', gone);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      for (const chunk of early) if (chunk.length > 0) upstream.write(chunk);
      join(client, upstream);
    } catch (error) {
      attempts?.stop();
      // Left flowing, so that the close that follows the 502 is seen.
      client.off('data', hold);
      throw error;
    } finally {
      limit.done();
    }
  }

  const server = createServer((_request, response) => {
    response.writeHead(400).end();
  });
  server.on('connection', track);
  server.on('connect', (request, client, head) => {
    const target = request.url ?? '';
    const parsed = parseTarget(target);
    if (!parsed) {
      client.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      finish(client);
      return;
    }
    const path = choosePath(target, o.hosts);
    const opened = path === 'broker' ? viaBroker(target, client, head) : direct(parsed.host, parsed.port, client, head);
    opened.catch(() => {
      if (client.destroyed) return;
      client.write(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${CANNOT_REACH.length}\r\n` +
          `Connection: close\r\n\r\n${CANNOT_REACH}`,
      );
      client.resume();
      finish(client);
    });
  });

  return new Promise((ready, failed) => {
    server.once('error', failed);
    server.listen(o.port ?? LISTEN_PORT, '127.0.0.1', () => {
      const address = server.address();
      ready({
        port: typeof address === 'object' && address ? address.port : LISTEN_PORT,
        close: () =>
          new Promise((closed) => {
            server.close(() => closed());
            for (const socket of sockets) socket.destroy();
          }),
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await startPodProxy({
    brokerUrl: process.env.HTTPS_PROXY || process.env.https_proxy || '',
    hosts: process.env.AGENTDESK_BROKER_HOSTS ?? '',
    allowCidrs: process.env.AGENTDESK_EGRESS_ALLOW_CIDRS ?? '',
    port: Number(process.env.AGENTDESK_POD_PROXY_PORT) || LISTEN_PORT,
  });
}
