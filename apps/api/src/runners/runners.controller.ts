import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  routes,
  type CreateRunnerRequest,
  type NetworkProfile,
  type Page,
  type PageQuery,
  type PutRunnerNetworkAccessRequest,
  type PutRunnerSizeRequest,
  type RunnerDto,
  type UpdateRunnerRequest,
} from '@agentdesk/contracts';
import { CurrentAccess, type RequestAuthz } from '../access/current-access';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { RunnersService } from './runners.service';

const ProjectParam = new ZodPipe(routes.runners.list.params);
const RunnerParam = new ZodPipe(routes.runners.get.params);
const ListQuery = new ZodPipe(routes.runners.list.query);
const ProfileParam = new ZodPipe(routes.runners.networkProfile.params);
const CreateBody = new ZodPipe(routes.runners.create.body);
const UpdateBody = new ZodPipe(routes.runners.update.body);
const SizeBody = new ZodPipe(routes.runners.size.body);
const NetworkProfileBody = new ZodPipe(routes.runners.networkProfile.body);

/** The guard has already decided 403 (permission) and 404 (project or runner scope) for every route here. */
@Controller()
export class RunnersController {
  constructor(@Inject(RunnersService) private readonly service: RunnersService) {}

  @Get(routePath(routes.runners.list))
  list(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Query(ListQuery) q: PageQuery,
  ): Promise<Page<RunnerDto>> {
    return this.service.list(org, p.projectId, q);
  }

  @Post(routePath(routes.runners.create))
  @HttpCode(201)
  create(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(ProjectParam) p: { projectId: string },
    @Body(CreateBody) body: CreateRunnerRequest,
  ): Promise<RunnerDto> {
    return this.service.create(org, authz, p.projectId, body);
  }

  @Get(routePath(routes.runners.get))
  get(@CurrentOrg() org: OrgContext, @Param(RunnerParam) p: { runnerId: string }): Promise<RunnerDto> {
    return this.service.get(org, p.runnerId);
  }

  @Patch(routePath(routes.runners.update))
  update(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Body(UpdateBody) body: UpdateRunnerRequest,
  ): Promise<RunnerDto> {
    return this.service.update(org, p.runnerId, body);
  }

  @Put(routePath(routes.runners.size))
  size(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Body(SizeBody) body: PutRunnerSizeRequest,
  ): Promise<RunnerDto> {
    return this.service.putSize(org, p.runnerId, body);
  }

  @Put(routePath(routes.runners.networkProfile))
  networkProfile(
    @CurrentOrg() org: OrgContext,
    @Param(ProfileParam) p: { runnerId: string; profile: NetworkProfile },
    @Body(NetworkProfileBody) body: PutRunnerNetworkAccessRequest,
  ): Promise<RunnerDto> {
    return this.service.putNetworkProfile(org, p.runnerId, p.profile, body);
  }

  @Post(routePath(routes.runners.setDefault))
  @HttpCode(200)
  setDefault(@CurrentOrg() org: OrgContext, @Param(RunnerParam) p: { runnerId: string }): Promise<RunnerDto> {
    return this.service.setDefault(org, p.runnerId);
  }

  @Delete(routePath(routes.runners.remove))
  @HttpCode(204)
  remove(@CurrentOrg() org: OrgContext, @Param(RunnerParam) p: { runnerId: string }): Promise<void> {
    return this.service.remove(org, p.runnerId);
  }
}
