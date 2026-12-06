import { Body, Controller, HttpCode, Inject, Post } from '@nestjs/common';
import { routes, type PromptPreviewRequest, type PromptPreviewResponse } from '@agentdesk/contracts';
import { CurrentPlatformAdmin, type PlatformAdminContext } from '../access/current-access';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PromptTemplatesService } from './prompt-templates.service';

const PreviewBody = new ZodPipe(routes.platformPromptPreviews.create.body);

/** `/api/platform/prompt-previews`: platform admins only (`platform-setting:read`, checked by the access guard). */
@Controller()
export class PromptPreviewsController {
  constructor(@Inject(PromptTemplatesService) private readonly templates: PromptTemplatesService) {}

  // routes.platformPromptPreviews.create (200, not 201: nothing is created)
  @Post(routePath(routes.platformPromptPreviews.create))
  @HttpCode(200)
  preview(
    @CurrentPlatformAdmin() _admin: PlatformAdminContext,
    @Body(PreviewBody) body: PromptPreviewRequest,
  ): PromptPreviewResponse {
    return this.templates.preview(body);
  }
}
