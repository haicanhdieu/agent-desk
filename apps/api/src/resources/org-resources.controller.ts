import { Body, Controller, Get, Inject, Param, Put } from '@nestjs/common';
import {
  routes,
  type OrgResourceAllocationsResponse,
  type OrgResources,
  type ProjectResources,
  type PutOrgResourceAllocationsRequest,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { OrgResourcesService } from './org-resources.service';

const OrgParams = new ZodPipe(routes.resources.orgResources.params);
const SaveParams = new ZodPipe(routes.resources.orgResourceAllocationsUpdate.params);
const SaveBody = new ZodPipe(routes.resources.orgResourceAllocationsUpdate.body);
const ProjectParams = new ZodPipe(routes.resources.projectResources.params);

/**
 * `/api/orgs/:orgId/resource*`: org-level `resource-allocation:read|update` (owner, admin) and
 * `/api/projects/:projectId/resources`: project-level `project:read`. The guard decides access and scope before these
 * run; the tenant is always the session's org, never the path.
 */
@Controller()
export class OrgResourcesController {
  constructor(@Inject(OrgResourcesService) private readonly resources: OrgResourcesService) {}

  @Get(routePath(routes.resources.orgResources))
  figures(@CurrentOrg() org: OrgContext, @Param(OrgParams) _p: { orgId: string }): Promise<OrgResources> {
    return this.resources.orgFigures(org.orgId);
  }

  @Get(routePath(routes.resources.orgResourceAllocationsList))
  list(
    @CurrentOrg() org: OrgContext,
    @Param(OrgParams) _p: { orgId: string },
  ): Promise<OrgResourceAllocationsResponse> {
    return this.resources.list(org.orgId);
  }

  @Put(routePath(routes.resources.orgResourceAllocationsUpdate))
  save(
    @CurrentOrg() org: OrgContext,
    @Param(SaveParams) _p: { orgId: string },
    @Body(SaveBody) body: PutOrgResourceAllocationsRequest,
  ): Promise<OrgResourceAllocationsResponse> {
    return this.resources.save(org.orgId, org.userId, body);
  }

  @Get(routePath(routes.resources.projectResources))
  project(@CurrentOrg() org: OrgContext, @Param(ProjectParams) p: { projectId: string }): Promise<ProjectResources> {
    return this.resources.project(org.orgId, p.projectId);
  }
}
