import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  routes,
  type CreateLoginMethodRequest,
  type LoginMethodDto,
  type LoginPluginDto,
  type Page,
  type PageQuery,
  type UpdateLoginMethodRequest,
} from '@agentdesk/contracts';
import { CurrentPlatformAdmin, type PlatformAdminContext } from '../access/current-access';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { LoginMethodsService } from './login-methods.service';

const ListQuery = new ZodPipe(routes.platformLoginMethods.list.query);
const CreateBody = new ZodPipe(routes.platformLoginMethods.create.body);
const UpdateParams = new ZodPipe(routes.platformLoginMethods.update.params);
const UpdateBody = new ZodPipe(routes.platformLoginMethods.update.body);
const RemoveParams = new ZodPipe(routes.platformLoginMethods.remove.params);

/**
 * `/api/platform/login-plugins` and `/api/platform/login-methods`: platform admins only. Each route's permission
 * (`platform-setting:read|update`) comes from its `routeAccess` entry, checked by the session guard before any handler runs.
 */
@Controller()
export class LoginMethodsController {
  constructor(@Inject(LoginMethodsService) private readonly methods: LoginMethodsService) {}

  @Get(routePath(routes.platformLoginPlugins.list))
  plugins(@CurrentPlatformAdmin() _admin: PlatformAdminContext): LoginPluginDto[] {
    return this.methods.listPlugins();
  }

  @Get(routePath(routes.platformLoginMethods.list))
  list(
    @CurrentPlatformAdmin() _admin: PlatformAdminContext,
    @Query(ListQuery) q: PageQuery,
  ): Promise<Page<LoginMethodDto>> {
    return this.methods.list(q);
  }

  @Post(routePath(routes.platformLoginMethods.create))
  create(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Body(CreateBody) body: CreateLoginMethodRequest,
  ): Promise<LoginMethodDto> {
    return this.methods.create(admin.userId, body, 'admin');
  }

  @Patch(routePath(routes.platformLoginMethods.update))
  update(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Param(UpdateParams) params: { loginMethodId: string },
    @Body(UpdateBody) body: UpdateLoginMethodRequest,
  ): Promise<LoginMethodDto> {
    return this.methods.update(admin.userId, params.loginMethodId, body);
  }

  @Delete(routePath(routes.platformLoginMethods.remove))
  @HttpCode(204)
  async remove(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Param(RemoveParams) params: { loginMethodId: string },
  ): Promise<void> {
    await this.methods.remove(admin.userId, params.loginMethodId);
  }
}
