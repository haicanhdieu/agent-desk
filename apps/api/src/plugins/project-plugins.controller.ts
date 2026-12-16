import { Controller, Get, Inject, Param } from '@nestjs/common';
import { routes, type AvailablePluginsDto } from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PluginsService } from './plugins.service';

const ProjectParam = new ZodPipe(routes.projectPlugins.list.params);

/** `/api/projects/:projectId/available-plugins` (`project:read`, project scope: the guard answers 404 out of scope). */
@Controller()
export class ProjectPluginsController {
  constructor(@Inject(PluginsService) private readonly plugins: PluginsService) {}

  @Get(routePath(routes.projectPlugins.list))
  list(@CurrentOrg() org: OrgContext, @Param(ProjectParam) _p: { projectId: string }): Promise<AvailablePluginsDto> {
    return this.plugins.effectiveFor(org.orgId);
  }
}
