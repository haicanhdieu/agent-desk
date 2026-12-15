import { Global, Logger, Module } from '@nestjs/common';
import {
  BUILTIN_AGENT_PACKAGES,
  createAgentRegistry,
  createPluginAvailability,
  type AgentRegistry,
  type PluginAvailability,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { OrgPluginsController } from './org-plugins.controller';
import { PlatformPluginsController } from './platform-plugins.controller';
import { ProjectPluginsController } from './project-plugins.controller';
import { AGENT_REGISTRY, PLUGIN_AVAILABILITY, PluginsService } from './plugins.service';

export { AGENT_REGISTRY, PLUGIN_AVAILABILITY };

/**
 * Plugin management: the platform, org and project routes and the one service behind them. It also provides the agent
 * registry (the installed agent plugins) and `PluginAvailability` (the platform and org switches) to the rest of the api.
 */
@Global()
@Module({
  controllers: [PlatformPluginsController, OrgPluginsController, ProjectPluginsController],
  providers: [
    {
      provide: AGENT_REGISTRY,
      inject: [CONFIG],
      useFactory: (config: Config): AgentRegistry => {
        const logger = new Logger('AgentPlugins');
        return createAgentRegistry({
          enabled: config.PROVIDER_PLUGINS,
          packages: BUILTIN_AGENT_PACKAGES,
          log: { warn: (f, m) => logger.warn(`${m} ${JSON.stringify(f)}`) },
        });
      },
    },
    {
      provide: PLUGIN_AVAILABILITY,
      inject: [DB, CONFIG],
      useFactory: (db: Db, config: Config): PluginAvailability => createPluginAvailability(db, config),
    },
    PluginsService,
  ],
  exports: [AGENT_REGISTRY, PLUGIN_AVAILABILITY, PluginsService],
})
export class PluginsModule {}
