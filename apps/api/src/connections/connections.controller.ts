import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotImplementedException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConnectFormRequest,
  InstallRequest,
  Provider,
  ReconnectRequest,
  routes,
  type BoardDto,
  type ConnectionDto,
  type InstallResponse,
  type ReconnectResponse,
  type RepoDto,
} from '@agentdesk/contracts';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { ConnectionsService } from './connections.service';

const ProviderParam = new ZodPipe(Provider);
const ConnectionIdParam = new ZodPipe(routes.connections.repos.params);
const CallbackQuery = new ZodPipe(z.record(z.string(), z.string()));
/** Install and reconnect may be sent with no body at all: that is the same as an empty one. */
const InstallBody = new ZodPipe(InstallRequest.optional().transform((b) => b ?? {}));
const ConnectFormBody = new ZodPipe(ConnectFormRequest);
const ReconnectBody = new ZodPipe(ReconnectRequest.optional().transform((b) => b ?? {}));

/** Registered here (not in the route table): the provider redirects the browser to this path after install. */
const CALLBACK_PATH = 'api/connections/:provider/callback';

@Controller()
export class ConnectionsController {
  constructor(@Inject(ConnectionsService) private readonly service: ConnectionsService) {}

  @Get(routePath(routes.connections.list))
  list(@CurrentOrg() org: OrgContext): Promise<ConnectionDto[]> {
    return this.service.list(org.orgId);
  }

  @Post(routePath(routes.connections.install))
  install(
    @CurrentOrg() org: OrgContext,
    @Param('provider', ProviderParam) provider: Provider,
    @Body(InstallBody) body: InstallRequest,
  ): Promise<InstallResponse> {
    return this.service.install(org.orgId, org.userId, provider, body);
  }

  @Post(routePath(routes.connections.connectForm))
  connectForm(
    @CurrentOrg() org: OrgContext,
    @Param('provider', ProviderParam) provider: Provider,
    @Body(ConnectFormBody) body: ConnectFormRequest,
  ): Promise<ConnectionDto> {
    return this.service.connectForm(org.orgId, org.userId, provider, body);
  }

  @Post(routePath(routes.connections.reconnect))
  @HttpCode(200)
  reconnect(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionIdParam) params: { connectionId: string },
    @Body(ReconnectBody) body: ReconnectRequest,
  ): Promise<ReconnectResponse> {
    return this.service.reconnect(org.orgId, org.userId, params.connectionId, body);
  }

  @Post(routePath(routes.connections.sync))
  sync(@CurrentOrg() org: OrgContext, @Param('provider', ProviderParam) provider: Provider): Promise<ConnectionDto[]> {
    return this.service.sync(org.orgId, provider);
  }

  @Get(CALLBACK_PATH)
  async callback(
    @Param('provider', ProviderParam) provider: Provider,
    @CurrentOrg() org: OrgContext,
    @Query(CallbackQuery) params: Record<string, string>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const location = await this.service.complete(provider, params, org.userId);
    void reply.redirect(location, 302);
  }

  @Get(routePath(routes.connections.repos))
  repos(@CurrentOrg() org: OrgContext, @Param(ConnectionIdParam) params: { connectionId: string }): Promise<RepoDto[]> {
    return this.service.repos(org.orgId, params.connectionId);
  }

  @Get(routePath(routes.connections.boards))
  boards(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionIdParam) params: { connectionId: string },
  ): Promise<BoardDto[]> {
    return this.service.boards(org.orgId, params.connectionId);
  }

  // The seven project connection routes are mounted so each answers; Task 10 replaces these placeholders.
  @Get(routePath(routes.projectConnections.list))
  projectList(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Post(routePath(routes.projectConnections.connect))
  projectConnect(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Post(routePath(routes.projectConnections.requestsCreate))
  projectRequestsCreate(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Put(routePath(routes.projectConnections.credentialUpdate))
  projectCredentialUpdate(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Delete(routePath(routes.projectConnections.remove))
  @HttpCode(204)
  projectRemove(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Get(routePath(routes.projectConnections.repos))
  projectRepos(): never {
    throw new NotImplementedException('replaced by Task 10');
  }

  @Get(routePath(routes.projectConnections.boards))
  projectBoards(): never {
    throw new NotImplementedException('replaced by Task 10');
  }
}
