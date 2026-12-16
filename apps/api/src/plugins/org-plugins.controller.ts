import { Body, Controller, Get, Inject, Param, Patch } from '@nestjs/common';
import {
  routes,
  type AvailablePluginsDto,
  type OrgPluginSettingDto,
  type UpdatePluginSettingRequest,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PluginsService } from './plugins.service';

const ListParams = new ZodPipe(routes.orgPlugins.list.params);
const UpdateParams = new ZodPipe(routes.orgPlugins.update.params);
const UpdateBody = new ZodPipe(routes.orgPlugins.update.body);
const AvailableParams = new ZodPipe(routes.orgPlugins.available.params);

/**
 * `/api/orgs/:orgId/plugins` (`plugin-setting:read|update`) and `/api/orgs/:orgId/available-plugins` (`project:create`).
 * The guard answers 404 for another org's id before a handler runs; the tenant used here is the session's.
 */
@Controller()
export class OrgPluginsController {
  constructor(@Inject(PluginsService) private readonly plugins: PluginsService) {}

  @Get(routePath(routes.orgPlugins.list))
  list(@CurrentOrg() org: OrgContext, @Param(ListParams) _p: { orgId: string }): Promise<OrgPluginSettingDto[]> {
    return this.plugins.orgList(org.orgId);
  }

  @Patch(routePath(routes.orgPlugins.update))
  update(
    @CurrentOrg() org: OrgContext,
    @Param(UpdateParams) p: { orgId: string; pluginId: string },
    @Body(UpdateBody) body: UpdatePluginSettingRequest,
  ): Promise<OrgPluginSettingDto> {
    return this.plugins.orgSet(org.orgId, p.pluginId, body.enabled, org.userId);
  }

  @Get(routePath(routes.orgPlugins.available))
  available(
    @CurrentOrg() org: OrgContext,
    @Param(AvailableParams) _p: { orgId: string },
  ): Promise<AvailablePluginsDto> {
    return this.plugins.effectiveFor(org.orgId);
  }
}
