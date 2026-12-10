import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import {
  routes,
  type CreateUserMappingRequest,
  type Page,
  type PageQuery,
  type ProviderUsersQuery,
  type ProviderUsersResponse,
  type UserMappingDto,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { UserMappingsService } from './user-mappings.service';

const ProjectListParams = new ZodPipe(routes.projectConnections.userMappingsList.params);
const ProjectListQuery = new ZodPipe(routes.projectConnections.userMappingsList.query);
const ProjectCreateParams = new ZodPipe(routes.projectConnections.userMappingsCreate.params);
const ProjectCreateBody = new ZodPipe(routes.projectConnections.userMappingsCreate.body);
const ProjectRemoveParams = new ZodPipe(routes.projectConnections.userMappingsRemove.params);
const ProjectUsersParams = new ZodPipe(routes.projectConnections.providerUsers.params);
const ProjectUsersQuery = new ZodPipe(routes.projectConnections.providerUsers.query);

/**
 * `/api/projects/:projectId/connections/:connectionId/user-mappings` and `.../provider-users`: project level
 * (`connection-user-mapping:read|create|delete`), checked by the guard from `routeAccess` before any lookup.
 */
@Controller()
export class UserMappingsController {
  constructor(@Inject(UserMappingsService) private readonly mappings: UserMappingsService) {}

  // The guard has checked the project permission and scope; the service pins the connection to it.
  @Get(routePath(routes.projectConnections.userMappingsList))
  projectList(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectListParams) p: { projectId: string; connectionId: string },
    @Query(ProjectListQuery) q: PageQuery,
  ): Promise<Page<UserMappingDto>> {
    return this.mappings.list(org.orgId, p.projectId, p.connectionId, q);
  }

  @Post(routePath(routes.projectConnections.userMappingsCreate))
  projectCreate(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectCreateParams) p: { projectId: string; connectionId: string },
    @Body(ProjectCreateBody) body: CreateUserMappingRequest,
  ): Promise<UserMappingDto> {
    return this.mappings.create(org.orgId, org.userId, p.projectId, p.connectionId, body);
  }

  @Delete(routePath(routes.projectConnections.userMappingsRemove))
  @HttpCode(204)
  async projectRemove(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectRemoveParams) p: { projectId: string; connectionId: string; mappingId: string },
  ): Promise<void> {
    await this.mappings.remove(org.orgId, org.userId, p.projectId, p.connectionId, p.mappingId);
  }

  @Get(routePath(routes.projectConnections.providerUsers))
  projectProviderUsers(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectUsersParams) p: { projectId: string; connectionId: string },
    @Query(ProjectUsersQuery) q: ProviderUsersQuery,
  ): Promise<ProviderUsersResponse> {
    return this.mappings.providerUsers(org.orgId, p.projectId, p.connectionId, q.search);
  }
}
