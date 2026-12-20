import { Body, Controller, Get, Inject, Param, Put, Query } from '@nestjs/common';
import {
  routes,
  type Page,
  type PageQuery,
  type PutSetupScriptRequest,
  type SetupScriptDto,
  type SetupScriptVersionDto,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { ItemParamPipe } from './project-env.controller';
import { SetupScriptService } from './setup-script.service';

const ProjectParam = new ZodPipe(routes.setupScript.get.params);
const VersionParams = new ZodPipe(routes.setupScript.version.params);
const VersionsQuery = new ZodPipe(routes.setupScript.versions.query);
const RunnerParam = new ZodPipe(routes.runnerSetupScript.get.params);
const RunnerVersionParams = new ItemParamPipe(routes.runnerSetupScript.version.params);
const PutBody = new ZodPipe(routes.setupScript.put.body);

@Controller()
export class SetupScriptController {
  constructor(@Inject(SetupScriptService) private readonly service: SetupScriptService) {}

  /** The project routes are compat aliases: they act on the project's default runner. */
  private async onDefault<T>(org: OrgContext, projectId: string, run: (runnerId: string) => Promise<T>): Promise<T> {
    return run(await this.service.defaultRunnerId(org, projectId));
  }

  @Get(routePath(routes.setupScript.get))
  get(@CurrentOrg() org: OrgContext, @Param(ProjectParam) p: { projectId: string }): Promise<SetupScriptDto | null> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.get(org, runnerId));
  }

  @Put(routePath(routes.setupScript.put))
  put(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Body(PutBody) body: PutSetupScriptRequest,
  ): Promise<SetupScriptDto> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.put(org, runnerId, body));
  }

  @Get(routePath(routes.setupScript.versions))
  versions(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Query(VersionsQuery) q: PageQuery,
  ): Promise<Page<SetupScriptVersionDto>> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.versions(org, runnerId, q));
  }

  @Get(routePath(routes.setupScript.version))
  version(
    @CurrentOrg() org: OrgContext,
    @Param(VersionParams) p: { projectId: string; version: number },
  ): Promise<SetupScriptDto> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.version(org, runnerId, p.version));
  }

  @Get(routePath(routes.runnerSetupScript.get))
  runnerGet(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
  ): Promise<SetupScriptDto | null> {
    return this.service.get(org, p.runnerId);
  }

  @Put(routePath(routes.runnerSetupScript.put))
  runnerPut(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Body(PutBody) body: PutSetupScriptRequest,
  ): Promise<SetupScriptDto> {
    return this.service.put(org, p.runnerId, body);
  }

  @Get(routePath(routes.runnerSetupScript.versions))
  runnerVersions(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Query(VersionsQuery) q: PageQuery,
  ): Promise<Page<SetupScriptVersionDto>> {
    return this.service.versions(org, p.runnerId, q);
  }

  @Get(routePath(routes.runnerSetupScript.version))
  runnerVersion(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerVersionParams) p: { runnerId: string; version: number },
  ): Promise<SetupScriptDto> {
    return this.service.version(org, p.runnerId, p.version);
  }
}
