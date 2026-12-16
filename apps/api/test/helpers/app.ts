import 'reflect-metadata';
import type { Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Logger } from 'pino';
import {
  MemorySecretStore,
  createConfiguredProviderRegistry,
  createPluginHost,
  systemClock,
  type PluginAvailability,
  type ProviderRegistry,
  type Clock,
  type KubeGateway,
} from '@agentdesk/core';
import { createDb, seedPlatformAdmin, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { AGENT_HTTP } from '../../src/agents/agent-http.provider';
import type { AgentHttpGet } from '../../src/agents/agents.service';
import { AppModule } from '../../src/app.module';
import { configureApp, createAdapter } from '../../src/bootstrap';
import { CLOCK } from '../../src/common/clock';
import { LOGGER, createLogger } from '../../src/common/logger';
import { CONFIG } from '../../src/config/config.module';
import { parseConfig, type Config } from '../../src/config/config.schema';
import { DB } from '../../src/db/db.module';
import { KUBE_GATEWAY } from '../../src/kube/kube-gateway.module';
import { PR_STATE_LOOKUP, PR_STATE_LOOKUP_DEFAULTS, type PrStateLookupOptions } from '../../src/tickets/pr-state-cache';
import { SECRET_STORE } from '../../src/secrets/secret-store.module';
import { TEMPORAL_CLIENT } from '../../src/temporal/temporal-client.module';
import { PLUGIN_AVAILABILITY } from '../../src/plugins/plugin-availability.token';
import { PLUGIN_HOST, PROVIDER_REGISTRY } from '../../src/providers/plugin-host.module';
import { FakeTemporalClient } from './fake-temporal';
import { freshStateDir, wideFakeHost } from './fixtures';

export { FakeTemporalClient } from './fake-temporal';

/** A minimal valid environment for parseConfig (no database urls pointing anywhere real). */
export function validEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'postgres://app@localhost:1/agentdesk',
    DATABASE_OWNER_URL: 'postgres://owner@localhost:1/agentdesk',
    DATABASE_ADMIN_URL: 'postgres://admin@localhost:1/postgres',
    TEMPORAL_ADDRESS: 'localhost:7233',
    TEMPORAL_NAMESPACE: 'agentdesk',
    BETTER_AUTH_SECRET: 'test-only-better-auth-secret-0123456789abcdef',
    KUBE_MODE: 'fake',
    RUNNER_IMAGE: 'agentdesk-runner:test',
    PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent',
    AUTH_DEV_LOGIN: 'true',
    ...overrides,
  };
}

export interface TestAppOptions {
  /** Extra env keys (strings) merged over validEnv. */
  env?: Record<string, string>;
  /** Test-only controllers registered next to the real ones. */
  controllers?: Type[];
  /** Widens the fake provider's repo list so projects can be created for arbitrary repoPaths. */
  wideFakeRepos?: boolean;
  /** Replaces the Kubernetes gateway (default: built from config, i.e. the file-backed fake). */
  kube?: KubeGateway;
  /** Replaces the HTTP GET the agent model list uses (default: the guarded transport). */
  agentHttp?: AgentHttpGet;
  /** Replaces the `fetch` provider plugins get (default: the guarded one, which a stub on the global fetch cannot reach). */
  pluginFetch?: typeof fetch;
  /** Uses this database instead of the shared one (e.g. one migrated up from an older schema); the caller stops it. */
  pg?: TestPg;
  /** Overrides the PR state lookup options (clock, ttlMs, timeoutMs, maxEntries). */
  prStateLookup?: Partial<PrStateLookupOptions>;
  /** Logger for request/problem logging (default: silent); tests capture output through it. */
  logger?: Logger;
  /** Replaces the clock services read the current time from (default: the system clock). */
  clock?: Clock;
  /** Secrets put in the store before the app boots (boot-time readers, such as the OIDC providers, see them). */
  secretsAtBoot?: Record<string, Record<string, string>>;
  /** Seeds admin@dev.local as platform admin once the database is created (default true). */
  seedDevAdmin?: boolean;
}

export interface TestApp {
  app: NestFastifyApplication;
  db: Db;
  config: Config;
  temporal: FakeTemporalClient;
  secrets: MemorySecretStore;
  pg: TestPg;
  close: () => Promise<void>;
}

// One Postgres container per test file: each vitest file has its own module registry, so this cache is
// file-scoped. It is reference-counted so close() of the last app in the file stops the container.
let shared: { pg: Promise<TestPg>; refs: number } | undefined;

async function acquirePg(): Promise<TestPg> {
  shared ??= { pg: startPg(), refs: 0 };
  shared.refs += 1;
  return shared.pg;
}

async function releasePg(): Promise<void> {
  if (!shared) return;
  shared.refs -= 1;
  if (shared.refs > 0) return;
  const { pg } = shared;
  shared = undefined;
  await (await pg).stop();
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const own = options.pg === undefined;
  const pg = options.pg ?? (await acquirePg());
  // The fake plugin reads FAKE_STATE_DIR from process.env, so each test app gets its own folder for the
  // lifetime of the app and the previous value is put back on close.
  const stateDir = options.env?.FAKE_STATE_DIR ?? freshStateDir();
  const hadStateDir = Object.prototype.hasOwnProperty.call(process.env, 'FAKE_STATE_DIR');
  const previousStateDir = process.env.FAKE_STATE_DIR;
  const restoreStateDir = (): void => {
    if (hadStateDir) process.env.FAKE_STATE_DIR = previousStateDir;
    else delete process.env.FAKE_STATE_DIR;
  };
  process.env.FAKE_STATE_DIR = stateDir;
  try {
    const config = parseConfig(
      validEnv({
        DATABASE_APP_URL: pg.appUrl,
        DATABASE_OWNER_URL: pg.ownerUrl,
        DATABASE_ADMIN_URL: pg.adminUrl,
        PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent',
        FAKE_STATE_DIR: stateDir,
        ...options.env,
      }),
    );
    const db = createDb(config.DATABASE_APP_URL);
    if (options.seedDevAdmin !== false) await seedPlatformAdmin(db, 'admin@dev.local');
    const temporal = new FakeTemporalClient();
    const secrets = new MemorySecretStore();
    for (const [name, value] of Object.entries(options.secretsAtBoot ?? {})) await secrets.put(name, value);
    const builder = Test.createTestingModule({ imports: [AppModule], controllers: options.controllers ?? [] });
    if (options.kube) builder.overrideProvider(KUBE_GATEWAY).useValue(options.kube);
    if (options.clock) builder.overrideProvider(CLOCK).useValue(options.clock);
    if (options.agentHttp) builder.overrideProvider(AGENT_HTTP).useValue(options.agentHttp);
    if (options.prStateLookup)
      builder
        .overrideProvider(PR_STATE_LOOKUP)
        .useValue({ clock: systemClock, ...PR_STATE_LOOKUP_DEFAULTS, ...options.prStateLookup });
    const pluginFetch = options.pluginFetch;
    if (pluginFetch)
      builder.overrideProvider(PROVIDER_REGISTRY).useFactory({
        factory: () =>
          createConfiguredProviderRegistry(config, process.env, systemClock, { warn: () => undefined }, pluginFetch),
      });
    if (options.wideFakeRepos)
      builder.overrideProvider(PLUGIN_HOST).useFactory({
        inject: [DB, SECRET_STORE, PROVIDER_REGISTRY, PLUGIN_AVAILABILITY],
        factory: (d: Db, s: MemorySecretStore, registry: ProviderRegistry, availability: PluginAvailability) =>
          wideFakeHost(
            createPluginHost({
              db: d,
              secrets: s,
              registry,
              clock: systemClock,
              log: createLogger('silent'),
              availability,
            }),
          ),
      });
    const moduleRef = await builder
      .overrideProvider(CONFIG)
      .useValue(config)
      .overrideProvider(DB)
      .useValue(db)
      .overrideProvider(LOGGER)
      .useValue(options.logger ?? createLogger('silent'))
      .overrideProvider(SECRET_STORE)
      .useValue(secrets)
      .overrideProvider(TEMPORAL_CLIENT)
      .useValue(temporal.client)
      .compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    configureApp(app, options.logger ?? createLogger('silent'));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    let closed = false;
    return {
      app,
      db,
      config,
      temporal,
      secrets,
      pg,
      close: async () => {
        if (closed) return;
        closed = true;
        await app.close();
        restoreStateDir();
        if (own) await releasePg();
      },
    };
  } catch (err) {
    restoreStateDir();
    if (own) await releasePg();
    throw err;
  }
}
