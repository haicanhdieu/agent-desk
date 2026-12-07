import { Body, Controller, Delete, Get, Inject, Param, Post, Put, Query } from '@nestjs/common';
import {
  routes,
  type CreateSkillLinksRequest,
  type CreateSkillLinksResponse,
  type SkillLinksResponse,
  type DeleteSkillQuery,
  type DeleteSkillResponse,
  type Page,
  type PageQuery,
  type PutSkillRequest,
  type PutSkillResponse,
  type SkillDto,
  type SkillSummaryDto,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { SkillsService } from './skills.service';

const ProjectParam = new ZodPipe(routes.skills.list.params);
const ListQuery = new ZodPipe(routes.skills.list.query);
const SkillParams = new ZodPipe(routes.skills.get.params);
const PutBody = new ZodPipe(routes.skills.put.body);
const DeleteQuery = new ZodPipe(routes.skills.remove.query);
const CreateLinksBody = new ZodPipe(routes.skills.createLinks.body);

interface SkillParams {
  projectId: string;
  name: string;
}

@Controller()
export class SkillsController {
  constructor(@Inject(SkillsService) private readonly service: SkillsService) {}

  @Get(routePath(routes.skills.list))
  list(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Query(ListQuery) q: PageQuery,
  ): Promise<Page<SkillSummaryDto>> {
    return this.service.list(org, p.projectId, q);
  }

  @Get(routePath(routes.skills.get))
  get(@CurrentOrg() org: OrgContext, @Param(SkillParams) p: SkillParams): Promise<SkillDto> {
    return this.service.get(org, p.projectId, p.name);
  }

  @Put(routePath(routes.skills.put))
  put(
    @CurrentOrg() org: OrgContext,
    @Param(SkillParams) p: SkillParams,
    @Body(PutBody) body: PutSkillRequest,
  ): Promise<PutSkillResponse> {
    return this.service.put(org, p.projectId, p.name, body);
  }

  @Get(routePath(routes.skills.links))
  links(@CurrentOrg() org: OrgContext, @Param(ProjectParam) p: { projectId: string }): Promise<SkillLinksResponse> {
    return this.service.links(org, p.projectId);
  }

  @Post(routePath(routes.skills.createLinks))
  createLinks(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Body(CreateLinksBody) body: CreateSkillLinksRequest,
  ): Promise<CreateSkillLinksResponse> {
    return this.service.createLinks(org, p.projectId, body.agentId);
  }

  @Delete(routePath(routes.skills.remove))
  remove(
    @CurrentOrg() org: OrgContext,
    @Param(SkillParams) p: SkillParams,
    @Query(DeleteQuery) q: DeleteSkillQuery,
  ): Promise<DeleteSkillResponse> {
    return this.service.remove(org, p.projectId, p.name, q.message);
  }
}
