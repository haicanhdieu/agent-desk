import { Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import {
  createAdapterRegistry,
  createConfiguredProviderRegistry,
  createKubeGateway,
  createPluginHost,
  createPriceSourceRegistry,
  createSecretStore,
  parseConfig,
  systemClock,
  type AdapterRegistry,
  type Config,
  type KubeGateway,
  type PluginHost,
  type PriceSourceRegistry,
  type ProviderRegistry,
  type SecretStore,
} from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';

export const CONFIG = Symbol('CONFIG');
export const DB = Symbol('DB');
export const ADAPTERS = Symbol('ADAPTERS');
export const SECRET_STORE = Symbol('SECRET_STORE');
export const KUBE = Symbol('KUBE');
export const PRICE_SOURCES = Symbol('PRICE_SOURCES');
export const PROVIDER_REGISTRY = Symbol('PROVIDER_REGISTRY');
export const PLUGIN_HOST = Symbol('PLUGIN_HOST');

function pluginLog(): { warn(fields: object, msg: string): void } {
  const logger = new Logger('ProviderPlugins');
  return { warn: (f, m) => logger.warn(`${m} ${JSON.stringify(f)}`) };
}

function boardLog(): { warn(fields: { err: string }, msg: string): void } {
  const logger = new Logger('BoardAdapter');
  return { warn: (f, m) => logger.warn(`${m} ${JSON.stringify(f)}`) };
}

/** Providers the activities need. Explicit tokens and factories: tsx emits no decorator metadata. */
@Module({
  providers: [
    { provide: CONFIG, useFactory: (): Config => parseConfig(process.env) },
    { provide: DB, inject: [CONFIG], useFactory: (c: Config): Db => createDb(c.DATABASE_APP_URL) },
    {
      provide: ADAPTERS,
      inject: [CONFIG],
      useFactory: (c: Config): AdapterRegistry => createAdapterRegistry(c, systemClock, { log: boardLog() }),
    },
    { provide: SECRET_STORE, inject: [CONFIG], useFactory: (c: Config): SecretStore => createSecretStore(c) },
    {
      provide: PROVIDER_REGISTRY,
      inject: [CONFIG],
      useFactory: (c: Config): ProviderRegistry =>
        createConfiguredProviderRegistry(c, process.env, systemClock, pluginLog()),
    },
    {
      provide: PLUGIN_HOST,
      inject: [DB, SECRET_STORE, PROVIDER_REGISTRY],
      useFactory: (db: Db, secrets: SecretStore, registry: ProviderRegistry): PluginHost =>
        createPluginHost({ db, secrets, registry, clock: systemClock, log: pluginLog() }),
    },
    { provide: KUBE, inject: [CONFIG], useFactory: (c: Config): KubeGateway => createKubeGateway(c) },
    {
      provide: PRICE_SOURCES,
      inject: [CONFIG],
      useFactory: (c: Config): PriceSourceRegistry => createPriceSourceRegistry(c),
    },
  ],
  exports: [CONFIG, DB, ADAPTERS, SECRET_STORE, PROVIDER_REGISTRY, PLUGIN_HOST, KUBE, PRICE_SOURCES],
})
export class WorkerModule implements OnApplicationShutdown {
  constructor(@Inject(DB) private readonly db: Db) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.close();
  }
}
