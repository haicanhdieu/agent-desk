import { Controller, Get, Inject } from '@nestjs/common';
import { routes, type ProviderDto } from '@agentdesk/contracts';
import { toProviderDto, type PluginHost } from '@agentdesk/core';
import { routePath } from '../common/route-path';
import { PLUGIN_HOST } from '../providers/plugin-host.module';

@Controller()
export class ProvidersController {
  constructor(@Inject(PLUGIN_HOST) private readonly host: PluginHost) {}

  /** The providers installed on this deployment, by display name. Any signed-in user may read them: no tenant data. */
  @Get(routePath(routes.providers.list))
  list(): ProviderDto[] {
    return this.host.registry
      .list()
      .map(toProviderDto)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
}
