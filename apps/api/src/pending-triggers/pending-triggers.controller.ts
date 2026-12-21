import { Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { routes, type RunNowResponse } from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { PendingTriggersService } from './pending-triggers.service';

const AdoptParam = new ZodPipe(routes.pendingTriggers.runsCreate.params);

@Controller()
export class PendingTriggersController {
  constructor(@Inject(PendingTriggersService) private readonly service: PendingTriggersService) {}

  /** Start as me: adopts a refused bot command as the caller (201), 409 when it cannot be adopted now. */
  @Post(routePath(routes.pendingTriggers.runsCreate))
  @HttpCode(201)
  runsCreate(
    @CurrentOrg() org: OrgContext,
    @Param(AdoptParam) p: { projectId: string; pendingTriggerId: string },
  ): Promise<RunNowResponse> {
    return this.service.adopt(org, p.projectId, p.pendingTriggerId);
  }
}
