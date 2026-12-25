import { Controller, Get, Inject, Param } from '@nestjs/common';
import { routes, type ProjectSecretPolicyDto } from '@agentdesk/contracts';
import { CurrentAccess, type RequestAuthz } from '../access/current-access';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { SecretPolicyService } from '../orgs/secret-policy.service';

const ProjectParam = new ZodPipe(routes.projectSecretPolicy.get.params);

/** `GET /api/projects/:projectId/secret-policy`: project-level `setup:read`; the answer is for the caller. */
@Controller()
export class ProjectSecretPolicyController {
  constructor(@Inject(SecretPolicyService) private readonly policy: SecretPolicyService) {}

  @Get(routePath(routes.projectSecretPolicy.get))
  async get(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(ProjectParam) p: { projectId: string },
  ): Promise<ProjectSecretPolicyDto> {
    return {
      policy: await this.policy.policyOf(org),
      canAddExposed: await this.policy.canAddExposed(org, authz.access, p.projectId),
    };
  }
}
