import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConnectionCompletionBody,
  ConnectionRequestBody,
  CreateWebhookRequestSchema,
  CredentialUpdateRequest,
  Provider,
  ProjectConnectFormRequest,
  UpdateWebhookConfigurationRequest,
  routes,
  type BoardDto,
  type ConnectionDto,
  type ConnectionRequestDto,
  type ConnectStartResponse,
  type CreateWebhookRequest,
  type ProjectConnectionItemDto,
  type RepoDto,
  type WebhookConfigurationDto,
} from '@agentdesk/contracts';
import { CurrentSessionUser, type SessionUser } from '../access/session-user';
import { CurrentOrg, type OrgContext } from '../auth/org-context';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { ConnectionsService } from './connections.service';
import { ManagedWebhooksService } from './managed-webhooks.service';

const ProviderParam = new ZodPipe(Provider);
const ProjectParams = new ZodPipe(routes.projectConnections.list.params);
const ConnectionParams = new ZodPipe(routes.projectConnections.remove.params);
const CallbackQuery = new ZodPipe(z.record(z.string(), z.string()));
const ConnectFormBody = new ZodPipe(ProjectConnectFormRequest);
const RequestBody = new ZodPipe(ConnectionRequestBody);
const RequestParams = new ZodPipe(routes.projectConnections.requestsGet.params);
const CompletionBody = new ZodPipe(ConnectionCompletionBody);
const CredentialBody = new ZodPipe(CredentialUpdateRequest);
const WebhookConfigurationBody = new ZodPipe(UpdateWebhookConfigurationRequest);
const CreateWebhookBody = new ZodPipe(CreateWebhookRequestSchema);
const WebhookParams = new ZodPipe(routes.projectConnections.webhookRemove.params);

/** Registered here (not in the route table): the provider redirects the browser to this path after install. */
const CALLBACK_PATH = 'api/connections/:provider/callback';

@Controller()
export class ConnectionsController {
  constructor(
    @Inject(ConnectionsService) private readonly service: ConnectionsService,
    @Inject(ManagedWebhooksService) private readonly managed: ManagedWebhooksService,
  ) {}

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

  @Get(routePath(routes.projectConnections.requestsGet))
  projectRequestsGet(
    @CurrentOrg() org: OrgContext,
    @Param(RequestParams) params: { projectId: string; requestId: string },
  ): Promise<ConnectionRequestDto> {
    return this.service.requestOf(org.orgId, org.userId, params.projectId, params.requestId);
  }

  @Post(routePath(routes.projectConnections.requestCompletionsCreate))
  projectRequestCompletionsCreate(
    @CurrentOrg() org: OrgContext,
    @Param(RequestParams) params: { projectId: string; requestId: string },
    @Body(CompletionBody) body: ConnectionCompletionBody,
  ): Promise<ConnectionRequestDto> {
    return this.service.completeRequest(org.orgId, org.userId, params.projectId, params.requestId, body.accountId);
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

  @Get(routePath(routes.projectConnections.webhookConfigurationGet))
  async projectWebhookConfigurationGet(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
  ): Promise<WebhookConfigurationDto> {
    // A provider whose webhook the desk manages is asked live; the others keep the manual setup.
    if (await this.managed.isManaged(org.orgId, params.projectId, params.connectionId)) {
      return this.managed.status(org.orgId, params.projectId, params.connectionId);
    }
    return this.service.getWebhookConfiguration(org.orgId, params.projectId, params.connectionId);
  }

  @Put(routePath(routes.projectConnections.webhookConfigurationReplace))
  async projectWebhookConfigurationReplace(
    @CurrentOrg() org: OrgContext,
    @Param(ConnectionParams) params: { projectId: string; connectionId: string },
    @Body(WebhookConfigurationBody) body: UpdateWebhookConfigurationRequest,
  ): Promise<WebhookConfigurationDto> {
    // The desk creates the webhook of a managed provider itself: a saved secret would mark it ready with none.
    if (await this.managed.isManaged(org.orgId, params.projectId, params.connectionId)) {
      throw new ConflictException('The webhook of this provider is created and removed by Agent Desk');
    }
    return this.service.putWebhookConfiguration(org.orgId, params.projectId, params.connectionId, body);
  }

  @Post(routePath(routes.projectConnections.webhookCreate))
  projectWebhookCreate(
    @CurrentOrg() org: OrgContext,
    @Param(ProjectParams) params: { projectId: string },
    @Body(CreateWebhookBody) body: CreateWebhookRequest,
  ): Promise<WebhookConfigurationDto> {
    return this.managed.create(org.orgId, params.projectId, body.connectionId);
  }

  @Delete(routePath(routes.projectConnections.webhookRemove))
  @HttpCode(204)
  projectWebhookRemove(
    @CurrentOrg() org: OrgContext,
    @Param(WebhookParams) params: { projectId: string; webhookId: string },
  ): Promise<void> {
    return this.managed.remove(org, params.projectId, params.webhookId);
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
