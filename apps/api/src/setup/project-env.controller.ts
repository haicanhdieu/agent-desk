import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  type PipeTransform,
} from '@nestjs/common';
import type { z } from 'zod';
import {
  routes,
  type CreateEnvSecretRequest,
  type CreateEnvVarRequest,
  type EnvEntryDto,
  type EnvListQuery,
  type Page,
  type UpdateEnvSecretRequest,
  type UpdateEnvVarRequest,
} from '@agentdesk/contracts';
import { CurrentAccess, type RequestAuthz } from '../access/current-access';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { toIssues, UnprocessableProblemException, ZodPipe } from '../common/zod-validation';
import { ProjectEnvService } from './project-env.service';

const ProjectParam = new ZodPipe(routes.projectEnv.list.params);
const EntryParams = new ZodPipe(routes.projectEnv.updateVar.params);
const ListQuery = new ZodPipe(routes.projectEnv.list.query);
const CreateVarBody = new ZodPipe(routes.projectEnv.createVar.body);
const UpdateVarBody = new ZodPipe(routes.projectEnv.updateVar.body);
const CreateSecretBody = new ZodPipe(routes.projectEnv.createSecret.body);
const UpdateSecretBody = new ZodPipe(routes.projectEnv.updateSecret.body);

/** Validates the item params of a runner route; a bad `name` or `version` is a 422 with the field pointer. */
export class ItemParamPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}
  transform(value: unknown): z.output<S> {
    const result = this.schema.safeParse(value);
    if (!result.success) throw new UnprocessableProblemException('Request validation failed', toIssues(result.error));
    return result.data;
  }
}

const RunnerParam = new ZodPipe(routes.runnerEnv.list.params);
const RunnerEntryParams = new ItemParamPipe(routes.runnerEnv.updateVar.params);

interface RunnerEntryParamsValue {
  runnerId: string;
  name: string;
}

interface EntryParamsValue {
  projectId: string;
  name: string;
}

@Controller()
export class ProjectEnvController {
  constructor(@Inject(ProjectEnvService) private readonly service: ProjectEnvService) {}

  /** The project routes are compat aliases: they act on the project's default runner. */
  private async onDefault<T>(org: OrgContext, projectId: string, run: (runnerId: string) => Promise<T>): Promise<T> {
    return run(await this.service.defaultRunnerId(org, projectId));
  }

  @Get(routePath(routes.projectEnv.list))
  list(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Query(ListQuery) q: EnvListQuery,
  ): Promise<Page<EnvEntryDto>> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.list(org, runnerId, q));
  }

  @Post(routePath(routes.projectEnv.createVar))
  createVar(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParam) p: { projectId: string },
    @Body(CreateVarBody) body: CreateEnvVarRequest,
  ): Promise<EnvEntryDto> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.createVar(org, runnerId, org.userId, body));
  }

  @Put(routePath(routes.projectEnv.updateVar))
  updateVar(
    @CurrentOrg() org: OrgContext,
    @Param(EntryParams) p: EntryParamsValue,
    @Body(UpdateVarBody) body: UpdateEnvVarRequest,
  ): Promise<EnvEntryDto> {
    return this.onDefault(org, p.projectId, (runnerId) =>
      this.service.updateVar(org, runnerId, org.userId, p.name, body),
    );
  }

  @Delete(routePath(routes.projectEnv.removeVar))
  @HttpCode(204)
  removeVar(@CurrentOrg() org: OrgContext, @Param(EntryParams) p: EntryParamsValue): Promise<void> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.removeVar(org, runnerId, p.name));
  }

  @Post(routePath(routes.projectEnv.createSecret))
  createSecret(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(ProjectParam) p: { projectId: string },
    @Body(CreateSecretBody) body: CreateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    return this.onDefault(org, p.projectId, (runnerId) =>
      this.service.createSecret(org, authz.access, runnerId, org.userId, body),
    );
  }

  @Put(routePath(routes.projectEnv.updateSecret))
  updateSecret(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(EntryParams) p: EntryParamsValue,
    @Body(UpdateSecretBody) body: UpdateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    return this.onDefault(org, p.projectId, (runnerId) =>
      this.service.updateSecret(org, authz.access, runnerId, org.userId, p.name, body),
    );
  }

  @Delete(routePath(routes.projectEnv.removeSecret))
  @HttpCode(204)
  removeSecret(@CurrentOrg() org: OrgContext, @Param(EntryParams) p: EntryParamsValue): Promise<void> {
    return this.onDefault(org, p.projectId, (runnerId) => this.service.removeSecret(org, runnerId, p.name));
  }

  @Get(routePath(routes.runnerEnv.list))
  runnerList(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Query(ListQuery) q: EnvListQuery,
  ): Promise<Page<EnvEntryDto>> {
    return this.service.list(org, p.runnerId, q);
  }

  @Post(routePath(routes.runnerEnv.createVar))
  runnerCreateVar(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerParam) p: { runnerId: string },
    @Body(CreateVarBody) body: CreateEnvVarRequest,
  ): Promise<EnvEntryDto> {
    return this.service.createVar(org, p.runnerId, org.userId, body);
  }

  @Put(routePath(routes.runnerEnv.updateVar))
  runnerUpdateVar(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerEntryParams) p: RunnerEntryParamsValue,
    @Body(UpdateVarBody) body: UpdateEnvVarRequest,
  ): Promise<EnvEntryDto> {
    return this.service.updateVar(org, p.runnerId, org.userId, p.name, body);
  }

  @Delete(routePath(routes.runnerEnv.removeVar))
  @HttpCode(204)
  runnerRemoveVar(@CurrentOrg() org: OrgContext, @Param(RunnerEntryParams) p: RunnerEntryParamsValue): Promise<void> {
    return this.service.removeVar(org, p.runnerId, p.name);
  }

  @Post(routePath(routes.runnerEnv.createSecret))
  runnerCreateSecret(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(RunnerParam) p: { runnerId: string },
    @Body(CreateSecretBody) body: CreateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    return this.service.createSecret(org, authz.access, p.runnerId, org.userId, body);
  }

  @Put(routePath(routes.runnerEnv.updateSecret))
  runnerUpdateSecret(
    @CurrentOrg() org: OrgContext,
    @CurrentAccess() authz: RequestAuthz,
    @Param(RunnerEntryParams) p: RunnerEntryParamsValue,
    @Body(UpdateSecretBody) body: UpdateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    return this.service.updateSecret(org, authz.access, p.runnerId, org.userId, p.name, body);
  }

  @Delete(routePath(routes.runnerEnv.removeSecret))
  @HttpCode(204)
  runnerRemoveSecret(
    @CurrentOrg() org: OrgContext,
    @Param(RunnerEntryParams) p: RunnerEntryParamsValue,
  ): Promise<void> {
    return this.service.removeSecret(org, p.runnerId, p.name);
  }
}
