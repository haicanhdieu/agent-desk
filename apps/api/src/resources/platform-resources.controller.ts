import { Body, Controller, Get, Inject, Put, Query } from '@nestjs/common';
import {
  routes,
  type Page,
  type PageQuery,
  type PlatformOrgAllocationRow,
  type PlatformResourcePool,
  type PutPlatformResourceAllocationsRequest,
} from '@agentdesk/contracts';
import { CurrentPlatformAdmin, type PlatformAdminContext } from '../access/current-access';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PlatformResourcesService } from './platform-resources.service';

const ListQuery = new ZodPipe(routes.resources.platformResourceAllocationsList.query);
const SaveBody = new ZodPipe(routes.resources.platformResourceAllocationsUpdate.body);

/** `/api/platform/resource-*`: platform admins only (`platform-resource:read|update`, checked by the access guard). */
@Controller()
export class PlatformResourcesController {
  constructor(@Inject(PlatformResourcesService) private readonly resources: PlatformResourcesService) {}

  @Get(routePath(routes.resources.platformResourceAllocationsList))
  list(
    @CurrentPlatformAdmin() _admin: PlatformAdminContext,
    @Query(ListQuery) q: PageQuery,
  ): Promise<Page<PlatformOrgAllocationRow>> {
    return this.resources.list(q);
  }

  @Put(routePath(routes.resources.platformResourceAllocationsUpdate))
  save(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Body(SaveBody) body: PutPlatformResourceAllocationsRequest,
  ): Promise<Page<PlatformOrgAllocationRow>> {
    return this.resources.save(admin.userId, body);
  }

  @Get(routePath(routes.resources.platformResourcePool))
  pool(@CurrentPlatformAdmin() _admin: PlatformAdminContext): Promise<PlatformResourcePool> {
    return this.resources.pool();
  }
}
