import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreV1Api, KubeConfig, Watch } from '@kubernetes/client-node';
import {
  GrantReader,
  assertBrokerConfig,
  createBrokerProxy,
  createGrantBackend,
  createKubePodDirectory,
  parseConfig,
  skipPodDirectory,
  systemClock,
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

/** The broker process: the proxy listener and a health listener that answers only `GET /healthz`. */
export async function startBroker(config: Config, deps: Partial<BrokerDeps> = {}): Promise<RunningBroker> {
  if (config.RUN_CREDENTIAL_BROKER !== 'on') throw new Error('the credential broker needs RUN_CREDENTIAL_BROKER=on');
  assertBrokerConfig(config);
  const fake = config.KUBE_MODE === 'fake';

  const grantBackend = deps.grantBackend ?? createGrantBackend(config);
  const podDirectory = deps.podDirectory ?? (fake ? skipPodDirectory() : await kubePodDirectory(config));
  const upstreamCa = fake ? await devUpstreamCa(config) : undefined;
  const createProxy = deps.createProxy ?? createBrokerProxy;

  const proxy = createProxy({
    grants: new GrantReader(grantBackend, { ttlMs: config.BROKER_GRANT_CACHE_SECONDS * 1000, clock: systemClock }),
    pods: podDirectory,
    runsNamespace: config.RUNS_NAMESPACE,
    skipPodCheck: fake,
    allowCidrs: config.RUN_EGRESS_ALLOW_CIDRS,
    ...(upstreamCa ? { upstreamCa } : {}),
    log: (line) => console.log(JSON.stringify({ broker: line })),
    clock: systemClock,
  });

  let ready = false;
  const health = createServer((req, res) => {
    // An absolute-URI request is a proxy request: never answer it.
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
