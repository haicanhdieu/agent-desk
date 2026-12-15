import { Global, Logger, Module } from '@nestjs/common';
import {
  createConfiguredProviderRegistry,
  createPluginHost,
  systemClock,
  type PluginAvailability,
  type PluginHost,
  type ProviderRegistry,
  type SecretStore,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_AVAILABILITY } from '../plugins/plugin-availability.token';
import { SECRET_STORE } from '../secrets/secret-store.module';

export const PROVIDER_REGISTRY = Symbol('PROVIDER_REGISTRY');
export const PLUGIN_HOST = Symbol('PLUGIN_HOST');

function pluginLog(): { warn(fields: object, msg: string): void } {
  const logger = new Logger('ProviderPlugins');
  return { warn: (f, m) => logger.warn(`${m} ${JSON.stringify(f)}`) };
}

/** The installed provider plugins and the host that binds a connection to one; every route and activity that talks to a provider goes through it. */
@Global()
@Module({
  providers: [
    {
      provide: PROVIDER_REGISTRY,
      inject: [CONFIG],
      useFactory: (config: Config): ProviderRegistry =>
        createConfiguredProviderRegistry(config, process.env, systemClock, pluginLog()),
    },
    {
      provide: PLUGIN_HOST,
      inject: [DB, SECRET_STORE, PROVIDER_REGISTRY, PLUGIN_AVAILABILITY],
      useFactory: (
        db: Db,
        secrets: SecretStore,
        registry: ProviderRegistry,
        availability: PluginAvailability,
      ): PluginHost => createPluginHost({ db, secrets, registry, clock: systemClock, log: pluginLog(), availability }),
    },
  ],
  exports: [PROVIDER_REGISTRY, PLUGIN_HOST],
})
export class PluginHostModule {}
