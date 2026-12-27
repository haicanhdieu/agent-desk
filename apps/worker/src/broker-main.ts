import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreV1Api, KubeConfig, Watch } from '@kubernetes/client-node';
import {
  GrantReader,
  GrantSchema,
  assertBrokerConfig,
  createBrokerProxy,
  createCommentBook,
  createGrantBackend,
  createKubePodDirectory,
  parseConfig,
  skipPodDirectory,
  systemClock,
  type CommentBook,
  type Config,
  type GrantBackend,
  type PodDirectory,
} from '@agentdesk/core';

export interface BrokerDeps {
  createProxy: typeof createBrokerProxy;
  grantBackend: GrantBackend;
  podDirectory: PodDirectory;
}

export interface RunningBroker {
  close(): Promise<void>;
  proxyPort: number;
  healthPort: number;
}

async function kubePodDirectory(config: Config): Promise<PodDirectory> {
  const kc = new KubeConfig();
  if (config.KUBE_MODE === 'incluster') kc.loadFromCluster();
  else if (config.KUBECONFIG) kc.loadFromFile(config.KUBECONFIG);
  else kc.loadFromDefault();
  return createKubePodDirectory({
    api: kc.makeApiClient(CoreV1Api),
    watch: new Watch(kc),
    runsNamespace: config.RUNS_NAMESPACE,
  });
}

/** Fake mode only: the dev hosts' CA, written by the api. No file, nothing added. */
async function devUpstreamCa(config: Config): Promise<string[] | undefined> {
  try {
    return [await readFile(join(config.FAKE_STATE_DIR, 'dev-hosts', 'ca.crt'), 'utf8')];
  } catch {
    return undefined;
  }
}

/**
 * Fake mode only: these names have no DNS record. The api serves them on loopback: `gw.e2e.test` on the dev Gateway
 * host, `model.e2e.test` (the fake model API) on the dev fake hosts.
 */
function devHostsDial(config: Config): NonNullable<Parameters<typeof createBrokerProxy>[0]['dial']> {
  const ports = new Map([
    ['gw.e2e.test', config.FAKE_GATEWAY_HOST_PORT],
    ['model.e2e.test', config.FAKE_HOSTS_PORT],
  ]);
  return (host, port) => {
    const local = port === 443 ? ports.get(host) : undefined;
    return local === undefined ? undefined : { address: '127.0.0.1', port: local, servername: 'localhost' };
  };
}

function listen(server: Server, port: number, host?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const done = (): void => resolve((server.address() as AddressInfo).port);
    if (host === undefined) server.listen(port, done);
    else server.listen(port, host, done);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // A CONNECT tunnel or keep-alive socket must not hold the shutdown.
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

const CollectKey = GrantSchema.shape.collectKey.unwrap();

/**
 * The worker's read of one collect key's comment ids or change request links. The health port is open to every peer,
 * so the key is the proof. An unknown key answers like a known one with nothing, and nothing is logged.
 */
function answerCollect(book: CommentBook, field: 'ids' | 'links', req: IncomingMessage, res: ServerResponse): void {
  const key = CollectKey.safeParse(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]);
  if (!key.success) {
    res.statusCode = 401;
    res.end();
    return;
  }
  res.setHeader('content-type', 'application/json');
  const held = book.list(key.data);
  if (held === null) return void res.end(JSON.stringify({ [field]: [] }));
  const { ids, ...run } = held;
  res.end(JSON.stringify({ ...run, [field]: ids }));
}

/**
 * The broker process: the proxy listener and a health listener that answers only `GET /healthz`,
 * `GET /comment-ids` and `GET /change-request-links`.
 */
export async function startBroker(config: Config, deps: Partial<BrokerDeps> = {}): Promise<RunningBroker> {
  if (config.RUN_CREDENTIAL_BROKER !== 'on') throw new Error('the credential broker needs RUN_CREDENTIAL_BROKER=on');
  assertBrokerConfig(config);
  const fake = config.KUBE_MODE === 'fake';

  const grantBackend = deps.grantBackend ?? createGrantBackend(config);
  const podDirectory = deps.podDirectory ?? (fake ? skipPodDirectory() : await kubePodDirectory(config));
  const upstreamCa = fake ? await devUpstreamCa(config) : undefined;
  const createProxy = deps.createProxy ?? createBrokerProxy;

  // One book: the proxy writes the ids it sees, the health listener hands them to the worker.
  const commentBook = createCommentBook({ now: () => systemClock.now().getTime() });
  // Links have their own memory: they never push out comment ids.
  const changeRequestBook = createCommentBook({ now: () => systemClock.now().getTime(), perKey: 20, total: 2000 });

  const proxy = createProxy({
    grants: new GrantReader(grantBackend, { ttlMs: config.BROKER_GRANT_CACHE_SECONDS * 1000, clock: systemClock }),
    pods: podDirectory,
    runsNamespace: config.RUNS_NAMESPACE,
    skipPodCheck: fake,
    allowCidrs: config.RUN_EGRESS_ALLOW_CIDRS,
    ...(upstreamCa ? { upstreamCa } : {}),
    ...(fake ? { dial: devHostsDial(config) } : {}),
    log: (line) => console.log(JSON.stringify({ broker: line })),
    clock: systemClock,
    commentBook,
    changeRequestBook,
  });

  let ready = false;
  const health = createServer((req, res) => {
    // An absolute-URI request is a proxy request: never answer it.
    if (req.method === 'GET' && req.url === '/comment-ids') {
      answerCollect(commentBook, 'ids', req, res);
      return;
    }
    if (req.method === 'GET' && req.url === '/change-request-links') {
      answerCollect(changeRequestBook, 'links', req, res);
      return;
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      res.statusCode = ready ? 200 : 503;
    } else {
      res.statusCode = req.url?.startsWith('/') ? 404 : 400;
    }
    res.end();
  });
  // No 'connect' listener, so Node closes a CONNECT socket without a tunnel.
  health.on('connect', (_req, socket) => {
    socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
  });

  const close = async (): Promise<void> => {
    ready = false;
    podDirectory.close();
    await Promise.all([proxy.close(), closeServer(health)]);
  };

  try {
    await grantBackend.list({ limit: 1 });
    // Fake mode has no pod check, so the proxy stays on this machine.
    const proxyPort = await listen(proxy.server, config.BROKER_PROXY_PORT, fake ? '127.0.0.1' : undefined);
    const healthPort = await listen(health, config.BROKER_HEALTH_PORT);
    ready = true;
    return { close, proxyPort, healthPort };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const broker = await startBroker(config);
  console.log(`broker: proxy :${broker.proxyPort}, health :${broker.healthPort}`);
  const stop = (): void => {
    void broker.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error('broker: failed to start', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
