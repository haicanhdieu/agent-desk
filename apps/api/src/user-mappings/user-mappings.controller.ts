import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotImplementedException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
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

const ListParams = new ZodPipe(routes.connections.userMappingsList.params);
const ListQuery = new ZodPipe(routes.connections.userMappingsList.query);
const CreateParams = new ZodPipe(routes.connections.userMappingsCreate.params);
const CreateBody = new ZodPipe(routes.connections.userMappingsCreate.body);
const RemoveParams = new ZodPipe(routes.connections.userMappingsRemove.params);
const UsersParams = new ZodPipe(routes.connections.providerUsers.params);
const UsersQuery = new ZodPipe(routes.connections.providerUsers.query);

/**
 * `/api/connections/:connectionId/user-mappings` and `.../provider-users`: org owner and admin only
 * (`connection-user-mapping:read|create|delete`), checked by the guard from `routeAccess` before any lookup.
 */
@Controller()
export class UserMappingsController {
  constructor(@Inject(UserMappingsService) private readonly mappings: UserMappingsService) {}

  @Get(routePath(routes.connections.userMappingsList))
  list(
    @CurrentOrg() org: OrgContext,
    @Param(ListParams) p: { connectionId: string },
    @Query(ListQuery) q: PageQuery,
  ): Promise<Page<UserMappingDto>> {
    return this.mappings.list(org.orgId, p.connectionId, q);
  }

  @Post(routePath(routes.connections.userMappingsCreate))
  create(
    @CurrentOrg() org: OrgContext,
    @Param(CreateParams) p: { connectionId: string },
    @Body(CreateBody) body: CreateUserMappingRequest,
  ): Promise<UserMappingDto> {
    return this.mappings.create(org.orgId, org.userId, p.connectionId, body);
  }

  @Delete(routePath(routes.connections.userMappingsRemove))
  @HttpCode(204)
  async remove(
    @CurrentOrg() org: OrgContext,
    @Param(RemoveParams) p: { connectionId: string; mappingId: string },
  ): Promise<void> {
    await this.mappings.remove(org.orgId, org.userId, p.connectionId, p.mappingId);
  }

  @Get(routePath(routes.connections.providerUsers))
  providerUsers(
    @CurrentOrg() org: OrgContext,
    @Param(UsersParams) p: { connectionId: string },
    @Query(UsersQuery) q: ProviderUsersQuery,
  ): Promise<ProviderUsersResponse> {
    return this.mappings.providerUsers(org.orgId, p.connectionId, q.search);
  }

  // The four project mapping routes are mounted so each answers; Task 11 replaces these placeholders.
  @Get(routePath(routes.projectConnections.userMappingsList))
  projectList(): never {
    throw new NotImplementedException('replaced by Task 11');
  }

  @Post(routePath(routes.projectConnections.userMappingsCreate))
  projectCreate(): never {
    throw new NotImplementedException('replaced by Task 11');
  }

  @Delete(routePath(routes.projectConnections.userMappingsRemove))
  @HttpCode(204)
  projectRemove(): never {
    throw new NotImplementedException('replaced by Task 11');
  }

  @Get(routePath(routes.projectConnections.providerUsers))
  projectProviderUsers(): never {
    throw new NotImplementedException('replaced by Task 11');
  }
}
