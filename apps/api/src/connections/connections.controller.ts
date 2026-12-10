import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConnectionRequestBody,
  CredentialUpdateRequest,
  Provider,
  ProjectConnectFormRequest,
  routes,
  type BoardDto,
  type ConnectionDto,
  type ConnectStartResponse,
  type ProjectConnectionItemDto,
  type RepoDto,
} from '@agentdesk/contracts';
import { CurrentSessionUser, type SessionUser } from '../access/session-user';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { ConnectionsService } from './connections.service';

const ProviderParam = new ZodPipe(Provider);
const ProjectParams = new ZodPipe(routes.projectConnections.list.params);
const ConnectionParams = new ZodPipe(routes.projectConnections.remove.params);
const CallbackQuery = new ZodPipe(z.record(z.string(), z.string()));
const ConnectFormBody = new ZodPipe(ProjectConnectFormRequest);
const RequestBody = new ZodPipe(ConnectionRequestBody);
const CredentialBody = new ZodPipe(CredentialUpdateRequest);

/** Registered here (not in the route table): the provider redirects the browser to this path after install. */
const CALLBACK_PATH = 'api/connections/:provider/callback';

@Controller()
export class ConnectionsController {
  constructor(@Inject(ConnectionsService) private readonly service: ConnectionsService) {}

  // The org-level connection routes are retired: a connection belongs to a project. They stay mounted, each behind its
  // own guard entry, and answer 404 until Task 23 removes them from the route table.
  @Get(routePath(routes.connections.list))
  retiredList(): never {
    throw new NotFoundException();
  }

  @Post(routePath(routes.connections.install))
  retiredInstall(): never {
    throw new NotFoundException();
  }

  @Post(routePath(routes.connections.sync))
  retiredSync(): never {
    throw new NotFoundException();
  }

  @Post(routePath(routes.connections.connectForm))
  retiredConnectForm(): never {
    throw new NotFoundException();
  }

  @Post(routePath(routes.connections.reconnect))
  retiredReconnect(): never {
    throw new NotFoundException();
  }

  @Get(routePath(routes.connections.repos))
  retiredRepos(): never {
    throw new NotFoundException();
  }

  @Get(routePath(routes.connections.boards))
  retiredBoards(): never {
    throw new NotFoundException();
  }

  @Get(routePath(routes.projectConnections.list))
  projectList(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParams) params: { projectId: string },
  ): Promise<ProjectConnectionItemDto[]> {
    return this.service.listForProject(org.orgId, params.projectId);
  }

  @Post(routePath(routes.projectConnections.connect))
  projectConnect(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParams) params: { projectId: string },
    @Body(ConnectFormBody) body: ProjectConnectFormRequest,
  ): Promise<ConnectionDto> {
    return this.service.connectForm(org.orgId, org.userId, params.projectId, body);
  }

  @Post(routePath(routes.projectConnections.requestsCreate))
  projectRequestsCreate(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParams) params: { projectId: string },
    @Body(RequestBody) body: ConnectionRequestBody,
  ): Promise<ConnectStartResponse> {
    return this.service.startRequest(org.orgId, org.userId, params.projectId, body);
  }

  @Put(routePath(routes.projectConnections.credentialUpdate))
  projectCredentialUpdate(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
    @Body(CredentialBody) body: CredentialUpdateRequest,
  ): Promise<ConnectionDto> {
    return this.service.updateCredential(org.orgId, org.userId, params.projectId, params.connectionId, body);
  }

  @Delete(routePath(routes.projectConnections.remove))
  @HttpCode(204)
  projectRemove(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
  ): Promise<void> {
    return this.service.remove(org.orgId, org.userId, params.projectId, params.connectionId);
  }

  @Get(routePath(routes.projectConnections.repos))
  projectRepos(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
  ): Promise<RepoDto[]> {
    return this.service.repos(org.orgId, params.projectId, params.connectionId);
  }

  @Get(routePath(routes.projectConnections.boards))
  projectBoards(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
  ): Promise<BoardDto[]> {
    return this.service.boards(org.orgId, params.projectId, params.connectionId);
  }

  /** The provider sends the browser here after an install. The project is only in the signed state; the service checks it. */
  @Get(CALLBACK_PATH)
  async callback(
    @Param('provider', ProviderParam) provider: Provider,
    @CurrentSessionUser() sessionUser: SessionUser,
    @Query(CallbackQuery) params: Record<string, string>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const location = await this.service.complete(provider, params, sessionUser.userId);
    void reply.redirect(location, 302);
  }
}
