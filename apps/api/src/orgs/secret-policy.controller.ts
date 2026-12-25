import { Body, Controller, Get, Inject, Param, Put } from '@nestjs/common';
import { routes, type PutSecretPolicyRequest, type SecretPolicyDto } from '@agentdesk/contracts';
import { CurrentAccess, type RequestAuthz } from '../access/current-access';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { SecretPolicyService } from './secret-policy.service';

const OrgParams = new ZodPipe(routes.orgSecretPolicy.get.params);
const PutBody = new ZodPipe(routes.orgSecretPolicy.put.body);

/** `/api/orgs/:orgId/secret-policy`: org-level `secret-policy:read` / `secret-policy:update`, decided by the guard. */
@Controller()
export class SecretPolicyController {
  constructor(@Inject(SecretPolicyService) private readonly policy: SecretPolicyService) {}

  @Get(routePath(routes.orgSecretPolicy.get))
  get(@CurrentOrg() org: OrgContext, @Param(OrgParams) _p: { orgId: string }): Promise<SecretPolicyDto> {
    return this.policy.get(org);
  }

  @Put(routePath(routes.orgSecretPolicy.put))
  put(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(OrgParams) _p: { orgId: string },
    @Body(PutBody) body: PutSecretPolicyRequest,
  ): Promise<SecretPolicyDto> {
    return this.policy.put(org, authz.access, body);
  }
}
