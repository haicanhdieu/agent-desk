import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import {
  routes,
  type CreatePromptTemplateRequest,
  type Page,
  type PageQuery,
  type PromptPurpose,
  type PromptTemplateBody,
  type PromptTemplateDto,
} from '@agentdesk/contracts';
import { CurrentPlatformAdmin, type PlatformAdminContext } from '../access/current-access';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PromptTemplatesService } from './prompt-templates.service';

const ListQuery = new ZodPipe(routes.platformPromptTemplates.list.query);
const CreateBody = new ZodPipe(routes.platformPromptTemplates.create.body);
const UpdateParams = new ZodPipe(routes.platformPromptTemplates.update.params);
const UpdateBody = new ZodPipe(routes.platformPromptTemplates.update.body);
const RemoveParams = new ZodPipe(routes.platformPromptTemplates.remove.params);

/** `/api/platform/prompt-templates`: platform admins only (`platform-setting:read|update`, checked by the access guard). */
@Controller()
export class PromptTemplatesController {
  constructor(@Inject(PromptTemplatesService) private readonly templates: PromptTemplatesService) {}

  // routes.platformPromptTemplates.list
  @Get(routePath(routes.platformPromptTemplates.list))
  list(
    @CurrentPlatformAdmin() _admin: PlatformAdminContext,
    @Query(ListQuery) q: PageQuery & { purpose?: PromptPurpose },
  ): Promise<Page<PromptTemplateDto>> {
    const { purpose, ...page } = q;
    return this.templates.list(purpose, page);
  }

  // routes.platformPromptTemplates.create
  @Post(routePath(routes.platformPromptTemplates.create))
  create(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Body(CreateBody) body: CreatePromptTemplateRequest,
  ): Promise<PromptTemplateDto> {
    return this.templates.create(admin, body);
  }

  // routes.platformPromptTemplates.update
  @Put(routePath(routes.platformPromptTemplates.update))
  update(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Param(UpdateParams) params: { templateId: string },
    @Body(UpdateBody) body: PromptTemplateBody,
  ): Promise<PromptTemplateDto> {
    return this.templates.update(admin, params.templateId, body);
  }

  // routes.platformPromptTemplates.remove
  @Delete(routePath(routes.platformPromptTemplates.remove))
  @HttpCode(204)
  async remove(
    @CurrentPlatformAdmin() admin: PlatformAdminContext,
    @Param(RemoveParams) params: { templateId: string },
  ): Promise<void> {
    await this.templates.remove(admin, params.templateId);
  }
}
