import { X509Certificate, createPrivateKey } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createRunCa, issueLeaf, type Clock, type PemPair } from '@agentdesk/core';
import { fakeGatewayHostHandler, fakeHostHandler, type FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import type { Config } from '../config/config.module';
import { devRoutesEnabled } from './dev-routes.guard';
import { isLoopbackAddress } from './loopback-only.guard';

const DAY_MS = 24 * 3_600_000;
const CA_VALID_MS = 30 * DAY_MS;
/** A CA this close to its end is replaced at start. */
const CA_RENEW_WITHIN_MS = DAY_MS;
/** A leaf this close to its end is re-minted before the next connection is served. */
const LEAF_RENEW_WITHIN_MS = 3_600_000;
const LEAF_HOST = 'localhost';

type HostsConfig = Pick<
  Config,
  'NODE_ENV' | 'PROVIDER_PLUGINS' | 'FAKE_STATE_DIR' | 'FAKE_HOSTS_PORT' | 'FAKE_GATEWAY_HOST_PORT'
>;

export interface DevFakeHosts {
  ports: { hosts: number; gateway: number };
  close(): Promise<void>;
}

/** Hands a socket on only when its peer is this machine; any other peer, or none, is dropped. */
export function acceptLoopback(
  socket: { remoteAddress?: string | undefined; destroy(): unknown },
  accept: () => void,
): boolean {
  if (!isLoopbackAddress(socket.remoteAddress)) {
    socket.destroy();
    return false;
  }
  accept();
  return true;
}

const endOf = (certPem: string): number => Date.parse(new X509Certificate(certPem).validTo);

/** The dev CA from disk when it is readable and has more than a day left; otherwise a new one, written 0600. */
async function loadOrCreateCa(dir: string, clock: Clock): Promise<PemPair> {
  const certFile = join(dir, 'ca.crt');
  const keyFile = join(dir, 'ca.key');
  try {
    const certPem = await readFile(certFile, 'utf8');
    const keyPem = await readFile(keyFile, 'utf8');
    createPrivateKey(keyPem);
    if (endOf(certPem) - clock.now().getTime() > CA_RENEW_WITHIN_MS) return { certPem, keyPem };
  } catch {
    // missing, unreadable or corrupt: make a new one
  }
  const ca = await createRunCa({ clock, validForMs: CA_VALID_MS });
  await mkdir(dir, { recursive: true });
  for (const [file, data] of [
    [certFile, ca.certPem],
    [keyFile, ca.keyPem],
  ] as const) {
    await writeFile(file, data, { mode: 0o600 });
    await chmod(file, 0o600);
  }
  return ca;
}

/** How many of the next connections to one host are accepted and never answered, as a stuck network leaves them. */
interface Stall {
  next: number;
}

/** The Gateway host, plus `POST /stall-next-connection` for the e2e of a stuck outbound connection. */
function stallable(stall: Stall): (req: IncomingMessage, res: ServerResponse) => void {
  const handler = fakeGatewayHostHandler();
  return (req, res) => {
    if (req.method !== 'POST' || req.url !== '/stall-next-connection') return void handler(req, res);
    stall.next += 1;
    // Closed, so that the call after it needs a new connection.
    res.writeHead(204, { connection: 'close' }).end();
  };
}

/** Listens on 127.0.0.1 and ::1 (when the machine has it) on one port, handing each loopback socket to `target`. */
async function listenLoopback(
  port: number,
  target: HttpsServer,
  prepare: () => Promise<void>,
  open: Set<Socket>,
  stall: Stall = { next: 0 },
): Promise<{ port: number; servers: NetServer[] }> {
  const servers: NetServer[] = [];
  const make = (): NetServer => {
    const server = createNetServer({ pauseOnConnect: true }, (socket) => {
      acceptLoopback(socket, () => {
        open.add(socket);
        socket.once('close', () => open.delete(socket));
        if (stall.next > 0) {
          stall.next -= 1;
          // Read and dropped, so that the close of the other side is seen.
          socket.on('error', () => socket.destroy());
          return void socket.resume();
        }
        prepare().then(
          () => void target.emit('connection', socket),
          () => socket.destroy(),
        );
      });
    });
    servers.push(server);
    return server;
  };
  const listen = (server: NetServer, host: string, p: number): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  const first = make();
  await listen(first, '127.0.0.1', port);
  const addr = first.address();
  const bound = typeof addr === 'object' && addr ? addr.port : port;
  try {
    await listen(make(), '::1', bound);
  } catch (e) {
    const code = e instanceof Error && 'code' in e ? e.code : undefined;
    // No IPv6 loopback on this machine: IPv4 alone serves.
    if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT' && code !== 'EADDRINUSE') throw e;
    servers.pop();
  }
  return { port: bound, servers };
}

/**
 * The dev fake provider hosts over HTTPS (`localhost:FAKE_HOSTS_PORT` and `localhost:FAKE_GATEWAY_HOST_PORT`), trusted
 * through a dev CA the run pods mount. Null outside the dev routes (production, or no fake plugin).
 */
export async function startDevFakeHosts(o: {
  config: HostsConfig;
  store: FakeStore;
  clock: Clock;
  ports?: { hosts: number; gateway: number };
}): Promise<DevFakeHosts | null> {
  if (!devRoutesEnabled(o.config)) return null;
  const dir = join(o.config.FAKE_STATE_DIR, 'dev-hosts');
  const ca = await loadOrCreateCa(dir, o.clock);
  const leaf = await issueLeaf(ca, LEAF_HOST, { clock: o.clock });
  let leafEnd = endOf(leaf.certPem);

  const stall: Stall = { next: 0 };
  const servers = [
    createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, fakeHostHandler(o.store)),
    createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, stallable(stall)),
  ];
  let minting: Promise<void> | null = null;
  /** Re-mints the leaf, in the open servers too, once it is within an hour of its end. */
  const prepare = (): Promise<void> => {
    if (leafEnd - o.clock.now().getTime() > LEAF_RENEW_WITHIN_MS) return Promise.resolve();
    minting ??= issueLeaf(ca, LEAF_HOST, { clock: o.clock })
      .then((next) => {
        leafEnd = endOf(next.certPem);
        for (const s of servers) s.setSecureContext({ key: next.keyPem, cert: next.certPem });
      })
      .finally(() => {
        minting = null;
      });
    return minting;
  };

  const open = new Set<Socket>();
  const listening: NetServer[] = [];
  try {
    const hosts = await listenLoopback(
      o.ports?.hosts ?? o.config.FAKE_HOSTS_PORT,
      servers[0] as HttpsServer,
      prepare,
      open,
    );
    listening.push(...hosts.servers);
    const gateway = await listenLoopback(
      o.ports?.gateway ?? o.config.FAKE_GATEWAY_HOST_PORT,
      servers[1] as HttpsServer,
      prepare,
      open,
      stall,
    );
    listening.push(...gateway.servers);
    let closed: Promise<void> | null = null;
    return {
      ports: { hosts: hosts.port, gateway: gateway.port },
      close: () => {
        closed ??= (async () => {
          for (const s of open) s.destroy();
          await Promise.all(listening.map((s) => new Promise<void>((resolve) => void s.close(() => resolve()))));
        })();
        return closed;
      },
    };
  } catch (e) {
    for (const s of listening) s.close();
    throw e;
  }
}
