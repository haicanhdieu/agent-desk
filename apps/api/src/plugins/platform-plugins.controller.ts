import { Body, Controller, Get, Inject, Param, Patch } from '@nestjs/common';
import { routes, type PluginSettingDto, type UpdatePluginSettingRequest } from '@agentdesk/contracts';
import { CurrentPlatformAdmin, type PlatformAdminContext } from '../access/current-access';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PluginsService } from './plugins.service';

const UpdateParams = new ZodPipe(routes.platformPlugins.update.params);
const UpdateBody = new ZodPipe(routes.platformPlugins.update.body);

/** `/api/platform/plugins`: platform admins only (`platform-setting:read|update`, from the route's `routeAccess` entry). */
@Controller()
export class PlatformPluginsController {
  constructor(@Inject(PluginsService) private readonly plugins: PluginsService) {}

  @Get(routePath(routes.platformPlugins.list))
  list(@CurrentPlatformAdmin() _admin: PlatformAdminContext): Promise<PluginSettingDto[]> {
    return this.plugins.platformList();
  }

  @Patch(routePath(routes.platformPlugins.update))
  update(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Param(UpdateParams) params: { pluginId: string },
    @Body(UpdateBody) body: UpdatePluginSettingRequest,
  ): Promise<PluginSettingDto> {
    return this.plugins.platformSet(params.pluginId, body.enabled, admin.userId);
  }
}
