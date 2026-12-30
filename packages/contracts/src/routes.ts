import { z } from 'zod';
import { AuditEntryDto } from './schemas/audit';
import { Id } from './schemas/common';
import { SignInMethodsDto } from './schemas/auth-methods';
import {
  CreateLoginMethodRequest,
  LoginMethodDto,
  LoginPluginDto,
  UpdateLoginMethodRequest,
} from './schemas/login-methods';
import {
  AccessDto,
  AssignmentDto,
  AssignmentListQuery,
  CreateAssignmentRequest,
  AcceptInvitationResponse,
  CreateInvitationRequest,
  InvitationDto,
  InvitationListQuery,
  MyInvitationDto,
  OrgChecklistDto,
  MemberDto,
  MemberUserId,
  MembersListQuery,
  ProjectMemberDto,
  AddProjectMemberRequest,
  SetProjectRoleRequest,
  RoleDto,
  UpdateMemberRoleRequest,
} from './schemas/access';
import {
  CreateOrgRequest,
  CreateOrgResponse,
  GrantPlatformAdminRequest,
  PlatformAdminDto,
  PlatformAuditEntryDto,
  PlatformAuditListQuery,
  OrgDto,
  UpdateOrgRequest,
  PlatformAssignmentDto,
  PlatformInvitationDto,
  PlatformMemberDto,
  OrgStatusChangeRequest,
  PlatformOrgDetailDto,
  PlatformOrgDto,
  PlatformOrgListQuery,
  PlatformProjectDto,
  PlatformRoleDto,
  PlatformSessionDto,
} from './schemas/platform';
import {
  AgentConnectionDto,
  AgentDto,
  AgentModelsDto,
  CreateAgentRequest,
  UpdateAgentRequest,
  PutAgentRequest,
  PutCredentialRequest,
  PutCredentialResponse,
} from './schemas/agents';
import {
  BoardDto,
  ConnectionDto,
  ConnectionRequestBody,
  ConnectStartResponse,
  ConnectionCompletionBody,
  ConnectionRequestDto,
  CredentialUpdateRequest,
  CreateWebhookRequestSchema,
  UpdateWebhookConfigurationRequest,
  WebhookConfigurationDto,
  ProjectConnectFormRequest,
  ProjectConnectionItemDto,
  RepoDto,
} from './schemas/connections';
import { ProviderDto } from './schemas/providers';
import {
  AvailablePluginsDto,
  OrgPluginSettingDto,
  PluginSettingDto,
  UpdatePluginSettingRequest,
} from './schemas/plugins';
import { ProviderId, TicketSide } from './enums';
import {
  CreateProjectRequest,
  IgnoredEventDto,
  ProjectConnectionDto,
  ProjectDto,
  UpdateProjectRequest,
} from './schemas/projects';
import {
  CreateRuleRequest,
  ListRulesQuery,
  PromptPreviewDto,
  PromptPreviewQuery,
  RuleDto,
  RunNowResponse,
  UpdateRuleRequest,
} from './schemas/rules';
import {
  OrgResourceAllocationsResponse,
  OrgResourcesSchema,
  PlatformResourceAllocationsResponse,
  PlatformResourcePoolSchema,
  ProjectResourcesSchema,
  PutOrgResourceAllocationsRequest,
  PutPlatformResourceAllocationsRequest,
} from './schemas/resources';
import { PrStatesQuery, PrStatesResponse } from './schemas/tickets';
import { PageQuery, pageOf } from './schemas/page';
import {
  CreateUserMappingRequest,
  ProviderUsersQuery,
  ProviderUsersResponse,
  UserMappingDto,
  UserMappingsPage,
} from './schemas/user-mappings';
import {
  CreatePromptTemplateRequest,
  PromptPreviewRequest,
  PromptPreviewResponse,
  PromptPurpose,
  PromptTemplateBody,
  PromptTemplateDto,
} from './schemas/prompt-templates';
import {
  CreateEnvSecretRequest,
  CreateEnvVarRequest,
  EnvEntryDto,
  EnvListQuery,
  EnvName,
  UpdateEnvSecretRequest,
  UpdateEnvVarRequest,
} from './schemas/env';
import { ProjectSecretPolicyDto, PutSecretPolicyRequest, SecretPolicyDto } from './schemas/secret-policy';
import { BlockedSitePage, NetworkProfile, PutRunnerNetworkAccessRequest } from './schemas/network-access';
import { CreateRunnerRequest, PutRunnerSizeRequest, RunnerDto, UpdateRunnerRequest } from './schemas/runners';
import { AgentActivity } from './schemas/activity';
import { RunStatusEvent, ProjectRunEvent } from './schemas/events';
import { RunTranscriptQuery, RunTranscriptResponse } from './schemas/transcript';
import { RunDto, RunListQuery, RunListResponse, RunLogResponse, RunStatsDto, RunStatsQuery } from './schemas/runs';
import {
  CreateSetupTestRequest,
  LatestSetupTestQuery,
  PluginsDto,
  PutSetupScriptRequest,
  SetupScriptDto,
  SetupScriptVersionDto,
  SetupTestDto,
} from './schemas/setup';
import {
  DeleteSkillQuery,
  DeleteSkillResponse,
  PutSkillRequest,
  PutSkillResponse,
  CreateSkillLinksRequest,
  CreateSkillLinksResponse,
  SkillLinksResponse,
  SkillDto,
  SkillName,
  SkillSummaryDto,
} from './schemas/skills';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteDef {
  method: HttpMethod;
  path: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
}

const projectParams = z.object({ projectId: z.uuid() });
const projectConnectionParams = z.object({ projectId: z.uuid(), connectionId: z.uuid() });
const connectionRequestParams = z.object({ projectId: z.uuid(), requestId: z.uuid() });
/** The provider's webhook id; shape-checked so it can never carry a path or query into a provider URL. */
const webhookParams = z.object({ projectId: z.uuid(), webhookId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const projectMemberParams = z.object({ projectId: z.uuid(), userId: MemberUserId });
const runParams = z.object({ runId: z.uuid() });
const ruleParams = z.object({ ruleId: z.uuid() });
const skillParams = z.object({ projectId: z.uuid(), name: SkillName });
const envEntryParams = z.object({ projectId: z.uuid(), name: EnvName });
const setupTestParams = z.object({ setupTestId: z.uuid() });
const setupVersionParams = z.object({ projectId: z.uuid(), version: z.coerce.number().int().min(1).max(2147483647) });
/** Runner-scoped twins of the project env and setup version params. */
const runnerParams = z.object({ runnerId: z.uuid() });
const runnerEnvEntryParams = z.object({ runnerId: z.uuid(), name: EnvName });
const runnerSetupVersionParams = z.object({ runnerId: z.uuid(), version: setupVersionParams.shape.version });
const orgParams = z.object({ orgId: z.uuid() });
const orgMemberParams = z.object({ orgId: z.uuid(), userId: MemberUserId });
const orgAssignmentParams = z.object({ orgId: z.uuid(), assignmentId: z.uuid() });
const orgInvitationParams = z.object({ orgId: z.uuid(), invitationId: z.uuid() });
const invitationParams = z.object({ invitationId: z.uuid() });
const orgQuery = { orgId: z.uuid().optional() };
const loginMethodParams = z.object({ loginMethodId: z.uuid() });
const platformPluginParams = z.object({ pluginId: ProviderId });
const orgPluginParams = z.object({ orgId: z.uuid(), pluginId: ProviderId });
const empty = z.null();

export const routes = {
  auth: {
    /** Public: the sign-in methods the sign-in page offers, read before anyone has a session. */
    methods: { method: 'GET', path: '/api/auth-methods', response: SignInMethodsDto },
  },
  providers: {
    list: { method: 'GET', path: '/api/providers', response: z.array(ProviderDto) },
  },
  /** A project's own connections; every route is guarded at project level (ADR-0104, ADR-0105). */
  projectConnections: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/connections',
      params: projectParams,
      response: z.array(ProjectConnectionItemDto),
    },
    /** 201: connects with a form method; the secret goes to the SecretStore. */
    connect: {
      method: 'POST',
      path: '/api/projects/:projectId/connections',
      params: projectParams,
      body: ProjectConnectFormRequest,
      response: ConnectionDto,
    },
    /** 201: starts a redirect connect, or a reconnect when `connectionId` is given. */
    requestsCreate: {
      method: 'POST',
      path: '/api/projects/:projectId/connection-requests',
      params: projectParams,
      body: ConnectionRequestBody,
      response: ConnectStartResponse,
    },
    /** Where a connect this person started is; asks the provider. 404 once another start replaced it, or after a day. */
    requestsGet: {
      method: 'GET',
      path: '/api/projects/:projectId/connection-requests/:requestId',
      params: connectionRequestParams,
      response: ConnectionRequestDto,
    },
    /** 201: completes it on one account. Answers `confirm` when the person first has to prove access at the provider. */
    requestCompletionsCreate: {
      method: 'POST',
      path: '/api/projects/:projectId/connection-requests/:requestId/completion',
      params: connectionRequestParams,
      body: ConnectionCompletionBody,
      response: ConnectionRequestDto,
    },
    credentialUpdate: {
      method: 'PUT',
      path: '/api/projects/:projectId/connections/:connectionId/credential',
      params: projectConnectionParams,
      body: CredentialUpdateRequest,
      response: ConnectionDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/projects/:projectId/connections/:connectionId',
      params: projectConnectionParams,
      response: empty,
    },
    /** What to enter in the provider's webhook form, and whether it is set up. Never returns the secret. */
    webhookConfigurationGet: {
      method: 'GET',
      path: '/api/projects/:projectId/connections/:connectionId/webhook-configuration',
      params: projectConnectionParams,
      response: WebhookConfigurationDto,
    },
    /** Stores the secret, then marks the webhook set up; the same secret again changes nothing. */
    webhookConfigurationReplace: {
      method: 'PUT',
      path: '/api/projects/:projectId/connections/:connectionId/webhook-configuration',
      params: projectConnectionParams,
      body: UpdateWebhookConfigurationRequest,
      response: WebhookConfigurationDto,
    },
    /** 201: creates the webhook on the project's board through the provider; one already there means no second one. */
    webhookCreate: {
      method: 'POST',
      path: '/api/projects/:projectId/webhooks',
      params: projectParams,
      body: CreateWebhookRequestSchema,
      response: WebhookConfigurationDto,
    },
    /** 204: removes one of this project's managed webhooks at the provider. */
    webhookRemove: {
      method: 'DELETE',
      path: '/api/projects/:projectId/webhooks/:webhookId',
      params: webhookParams,
      response: empty,
    },
    repos: {
      method: 'GET',
      path: '/api/projects/:projectId/connections/:connectionId/repos',
      params: projectConnectionParams,
      response: z.array(RepoDto),
    },
    boards: {
      method: 'GET',
      path: '/api/projects/:projectId/connections/:connectionId/boards',
      params: projectConnectionParams,
      response: z.array(BoardDto),
    },
    /** At most 50 provider users matching `search`; not paged. */
    providerUsers: {
      method: 'GET',
      path: '/api/projects/:projectId/connections/:connectionId/provider-users',
      params: projectConnectionParams,
      query: ProviderUsersQuery,
      response: ProviderUsersResponse,
    },
    userMappingsList: {
      method: 'GET',
      path: '/api/projects/:projectId/connections/:connectionId/user-mappings',
      params: projectConnectionParams,
      query: PageQuery,
      response: UserMappingsPage,
    },
    /** 201. Errors carry a machine code in `errors[].detail`: user_not_member, already_mapped, provider_user_unmappable, provider_user_not_found. */
    userMappingsCreate: {
      method: 'POST',
      path: '/api/projects/:projectId/connections/:connectionId/user-mappings',
      params: projectConnectionParams,
      body: CreateUserMappingRequest,
      response: UserMappingDto,
    },
    userMappingsRemove: {
      method: 'DELETE',
      path: '/api/projects/:projectId/connections/:connectionId/user-mappings/:mappingId',
      params: z.object({ projectId: z.uuid(), connectionId: z.uuid(), mappingId: z.uuid() }),
      response: empty,
    },
  },
  projects: {
    list: { method: 'GET', path: '/api/projects', query: PageQuery, response: pageOf(ProjectDto) },
    create: { method: 'POST', path: '/api/projects', body: CreateProjectRequest, response: ProjectDto },
    get: { method: 'GET', path: '/api/projects/:projectId', params: projectParams, response: ProjectDto },
    update: {
      method: 'PATCH',
      path: '/api/projects/:projectId',
      params: projectParams,
      body: UpdateProjectRequest,
      response: ProjectDto,
    },
    remove: { method: 'DELETE', path: '/api/projects/:projectId', params: projectParams, response: empty },
    audit: {
      method: 'GET',
      path: '/api/projects/:projectId/audit',
      params: projectParams,
      query: PageQuery,
      response: pageOf(AuditEntryDto),
    },
    connection: {
      method: 'GET',
      path: '/api/projects/:projectId/connection',
      params: projectParams,
      response: ProjectConnectionDto,
    },
    /**
     * 202: asks for a poll now instead of waiting for the next scheduled one; the result shows up in `connection`.
     * On a Webhook side whose hook is missing or failed it registers that side's hook again (the same registration as
     * saving the side as Webhook, on the side's own mode) and answers 202; nothing is polled for it.
     * 409 (problem `detail` says why) when the provider refuses the registration (its reason is in `detail`), when no
     * side is polling and no hook needs registering, polling is paused, or it is backing off.
     * With `side`, only that side is checked and refused; without it, every polling side.
     */
    pollNow: {
      method: 'POST',
      path: '/api/projects/:projectId/connection/poll',
      params: projectParams,
      query: z.object({ side: TicketSide.optional() }),
      response: empty,
    },
    ignored: {
      method: 'GET',
      path: '/api/projects/:projectId/ignored',
      params: projectParams,
      query: PageQuery,
      response: pageOf(IgnoredEventDto),
    },
    /** SSE (text/event-stream): `event: run` frames, each a ProjectRunEvent. */
    events: {
      method: 'GET',
      path: '/api/projects/:projectId/events',
      params: projectParams,
      query: z.object(orgQuery),
      response: ProjectRunEvent,
    },
  },
  pendingTriggers: {
    /** POST (no body): starts the run for a refused pending trigger on behalf of the caller (adopt). Response `{ runId }`. */
    runsCreate: {
      method: 'POST',
      path: '/api/projects/:projectId/pending-triggers/:pendingTriggerId/runs',
      params: z.object({ projectId: Id, pendingTriggerId: Id }),
      response: RunNowResponse,
    },
  },
  agents: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/agents',
      params: projectParams,
      query: PageQuery,
      response: pageOf(AgentDto),
    },
    create: {
      method: 'POST',
      path: '/api/projects/:projectId/agents',
      params: projectParams,
      body: CreateAgentRequest,
      response: AgentDto,
    },
    update: {
      method: 'PATCH',
      path: '/api/agents/:agentId',
      params: z.object({ agentId: z.uuid() }),
      body: UpdateAgentRequest,
      response: AgentDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/agents/:agentId',
      params: z.object({ agentId: z.uuid() }),
      response: empty,
    },
    setDefault: {
      method: 'POST',
      path: '/api/agents/:agentId/default',
      params: z.object({ agentId: z.uuid() }),
      response: AgentDto,
    },
    test: {
      method: 'POST',
      path: '/api/agents/:agentId/test',
      params: z.object({ agentId: z.uuid() }),
      response: AgentConnectionDto,
    },
    get: { method: 'GET', path: '/api/projects/:projectId/agent', params: projectParams, response: AgentDto },
    put: {
      method: 'PUT',
      path: '/api/projects/:projectId/agent',
      params: projectParams,
      body: PutAgentRequest,
      response: AgentDto,
    },
    putCredential: {
      method: 'PUT',
      path: '/api/agents/:agentId/credential',
      params: z.object({ agentId: z.uuid() }),
      body: PutCredentialRequest,
      response: PutCredentialResponse,
    },
    models: {
      method: 'GET',
      path: '/api/agents/:agentId/models',
      params: z.object({ agentId: z.uuid() }),
      response: AgentModelsDto,
    },
  },
  tickets: {
    prStates: {
      method: 'GET',
      path: '/api/projects/:projectId/tickets/pr-states',
      params: projectParams,
      query: PrStatesQuery,
      response: PrStatesResponse,
    },
  },
  skills: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/skills',
      params: projectParams,
      query: PageQuery,
      response: pageOf(SkillSummaryDto),
    },
    get: { method: 'GET', path: '/api/projects/:projectId/skills/:name', params: skillParams, response: SkillDto },
    put: {
      method: 'PUT',
      path: '/api/projects/:projectId/skills/:name',
      params: skillParams,
      body: PutSkillRequest,
      response: PutSkillResponse,
    },
    remove: {
      method: 'DELETE',
      path: '/api/projects/:projectId/skills/:name',
      params: skillParams,
      query: DeleteSkillQuery,
      response: DeleteSkillResponse,
    },
    // Not under `/skills/`: that prefix takes a skill name, and `links` is a valid one.
    links: {
      method: 'GET',
      path: '/api/projects/:projectId/skill-links',
      params: projectParams,
      response: SkillLinksResponse,
    },
    createLinks: {
      method: 'POST',
      path: '/api/projects/:projectId/skill-links',
      params: projectParams,
      body: CreateSkillLinksRequest,
      response: CreateSkillLinksResponse,
    },
  },
  rules: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/rules',
      params: projectParams,
      query: ListRulesQuery,
      response: pageOf(RuleDto),
    },
    create: {
      method: 'POST',
      path: '/api/projects/:projectId/rules',
      params: projectParams,
      body: CreateRuleRequest,
      response: RuleDto,
    },
    update: {
      method: 'PATCH',
      path: '/api/rules/:ruleId',
      params: ruleParams,
      body: UpdateRuleRequest,
      response: RuleDto,
    },
    promptPreview: {
      method: 'GET',
      path: '/api/projects/:projectId/rules/prompt-preview',
      params: projectParams,
      query: PromptPreviewQuery,
      response: PromptPreviewDto,
    },
    remove: { method: 'DELETE', path: '/api/rules/:ruleId', params: ruleParams, response: empty },
    runNow: {
      method: 'POST',
      path: '/api/rules/:ruleId/runs',
      params: ruleParams,
      response: RunNowResponse,
    },
  },
  setupScript: {
    get: {
      method: 'GET',
      path: '/api/projects/:projectId/setup-script',
      params: projectParams,
      response: SetupScriptDto.nullable(),
    },
    put: {
      method: 'PUT',
      path: '/api/projects/:projectId/setup-script',
      params: projectParams,
      body: PutSetupScriptRequest,
      response: SetupScriptDto,
    },
    versions: {
      method: 'GET',
      path: '/api/projects/:projectId/setup-script/versions',
      params: projectParams,
      query: PageQuery,
      response: pageOf(SetupScriptVersionDto),
    },
    version: {
      method: 'GET',
      path: '/api/projects/:projectId/setup-script/versions/:version',
      params: setupVersionParams,
      response: SetupScriptDto,
    },
  },
  projectEnv: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/env',
      params: projectParams,
      query: EnvListQuery,
      response: pageOf(EnvEntryDto),
    },
    createVar: {
      method: 'POST',
      path: '/api/projects/:projectId/env-vars',
      params: projectParams,
      body: CreateEnvVarRequest,
      response: EnvEntryDto,
    },
    updateVar: {
      method: 'PUT',
      path: '/api/projects/:projectId/env-vars/:name',
      params: envEntryParams,
      body: UpdateEnvVarRequest,
      response: EnvEntryDto,
    },
    removeVar: {
      method: 'DELETE',
      path: '/api/projects/:projectId/env-vars/:name',
      params: envEntryParams,
      response: empty,
    },
    createSecret: {
      method: 'POST',
      path: '/api/projects/:projectId/env-secrets',
      params: projectParams,
      body: CreateEnvSecretRequest,
      response: EnvEntryDto,
    },
    updateSecret: {
      method: 'PUT',
      path: '/api/projects/:projectId/env-secrets/:name',
      params: envEntryParams,
      body: UpdateEnvSecretRequest,
      response: EnvEntryDto,
    },
    removeSecret: {
      method: 'DELETE',
      path: '/api/projects/:projectId/env-secrets/:name',
      params: envEntryParams,
      response: empty,
    },
  },
  setup: {
    /** The plugins panel: what the runner will install from the repo's settings, read at the default branch. */
    plugins: {
      method: 'GET',
      path: '/api/projects/:projectId/plugins',
      params: projectParams,
      response: PluginsDto,
    },
  },
  setupTests: {
    create: {
      method: 'POST',
      path: '/api/projects/:projectId/setup-tests',
      params: projectParams,
      body: CreateSetupTestRequest,
      response: SetupTestDto,
    },
    latest: {
      method: 'GET',
      path: '/api/projects/:projectId/setup-tests/latest',
      params: projectParams,
      query: LatestSetupTestQuery,
      response: SetupTestDto.nullable(),
    },
    end: { method: 'POST', path: '/api/setup-tests/:setupTestId/end', params: setupTestParams, response: empty },
    /** SSE (text/event-stream): `event: status` (SetupTestDto) then `event: event` (RunEventDto) frames. */
    events: {
      method: 'GET',
      path: '/api/setup-tests/:setupTestId/events',
      params: setupTestParams,
      query: z.object({ after: z.coerce.number().int().min(0).max(2147483647).optional(), ...orgQuery }),
      response: SetupTestDto,
    },
    /** WebSocket upgrade, framed like runs.terminal; the gateway lands separately from the HTTP controllers. */
    terminal: {
      method: 'GET',
      path: '/api/setup-tests/:setupTestId/terminal',
      params: setupTestParams,
      query: z.object(orgQuery),
      response: empty,
    },
  },
  runners: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/runners',
      params: projectParams,
      query: PageQuery,
      response: pageOf(RunnerDto),
    },
    create: {
      method: 'POST',
      path: '/api/projects/:projectId/runners',
      params: projectParams,
      body: CreateRunnerRequest,
      response: RunnerDto,
    },
    get: { method: 'GET', path: '/api/runners/:runnerId', params: runnerParams, response: RunnerDto },
    update: {
      method: 'PATCH',
      path: '/api/runners/:runnerId',
      params: runnerParams,
      body: UpdateRunnerRequest,
      response: RunnerDto,
    },
    size: {
      method: 'PUT',
      path: '/api/runners/:runnerId/size',
      params: runnerParams,
      body: PutRunnerSizeRequest,
      response: RunnerDto,
    },
    networkProfile: {
      method: 'PUT',
      path: '/api/runners/:runnerId/network-profiles/:profile',
      params: runnerParams.extend({ profile: NetworkProfile }),
      body: PutRunnerNetworkAccessRequest,
      response: RunnerDto,
    },
    setDefault: { method: 'POST', path: '/api/runners/:runnerId/default', params: runnerParams, response: RunnerDto },
    remove: { method: 'DELETE', path: '/api/runners/:runnerId', params: runnerParams, response: empty },
  },
  runnerEnv: {
    list: {
      method: 'GET',
      path: '/api/runners/:runnerId/env',
      params: runnerParams,
      query: EnvListQuery,
      response: pageOf(EnvEntryDto),
    },
    createVar: {
      method: 'POST',
      path: '/api/runners/:runnerId/env-vars',
      params: runnerParams,
      body: CreateEnvVarRequest,
      response: EnvEntryDto,
    },
    updateVar: {
      method: 'PUT',
      path: '/api/runners/:runnerId/env-vars/:name',
      params: runnerEnvEntryParams,
      body: UpdateEnvVarRequest,
      response: EnvEntryDto,
    },
    removeVar: {
      method: 'DELETE',
      path: '/api/runners/:runnerId/env-vars/:name',
      params: runnerEnvEntryParams,
      response: empty,
    },
    createSecret: {
      method: 'POST',
      path: '/api/runners/:runnerId/env-secrets',
      params: runnerParams,
      body: CreateEnvSecretRequest,
      response: EnvEntryDto,
    },
    updateSecret: {
      method: 'PUT',
      path: '/api/runners/:runnerId/env-secrets/:name',
      params: runnerEnvEntryParams,
      body: UpdateEnvSecretRequest,
      response: EnvEntryDto,
    },
    removeSecret: {
      method: 'DELETE',
      path: '/api/runners/:runnerId/env-secrets/:name',
      params: runnerEnvEntryParams,
      response: empty,
    },
  },
  runnerSetupScript: {
    get: {
      method: 'GET',
      path: '/api/runners/:runnerId/setup-script',
      params: runnerParams,
      response: SetupScriptDto.nullable(),
    },
    put: {
      method: 'PUT',
      path: '/api/runners/:runnerId/setup-script',
      params: runnerParams,
      body: PutSetupScriptRequest,
      response: SetupScriptDto,
    },
    versions: {
      method: 'GET',
      path: '/api/runners/:runnerId/setup-script/versions',
      params: runnerParams,
      query: PageQuery,
      response: pageOf(SetupScriptVersionDto),
    },
    version: {
      method: 'GET',
      path: '/api/runners/:runnerId/setup-script/versions/:version',
      params: runnerSetupVersionParams,
      response: SetupScriptDto,
    },
  },
  runnerSetupTests: {
    create: {
      method: 'POST',
      path: '/api/runners/:runnerId/setup-tests',
      params: runnerParams,
      body: CreateSetupTestRequest,
      response: SetupTestDto,
    },
    latest: {
      method: 'GET',
      path: '/api/runners/:runnerId/setup-tests/latest',
      params: runnerParams,
      query: LatestSetupTestQuery,
      response: SetupTestDto.nullable(),
    },
  },
  runs: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/runs',
      params: projectParams,
      query: RunListQuery,
      response: RunListResponse,
    },
    stats: {
      method: 'GET',
      path: '/api/projects/:projectId/runs/stats',
      params: projectParams,
      query: RunStatsQuery,
      response: RunStatsDto,
    },
    byNumber: {
      method: 'GET',
      path: '/api/projects/:projectId/runs/:number',
      params: z.object({ projectId: z.uuid(), number: z.coerce.number().int().min(1) }),
      response: RunDto,
    },
    get: { method: 'GET', path: '/api/runs/:runId', params: runParams, response: RunDto },
    log: { method: 'GET', path: '/api/runs/:runId/log', params: runParams, response: RunLogResponse },
    blockedSites: {
      method: 'GET',
      path: '/api/runs/:runId/blocked-sites',
      params: runParams,
      query: PageQuery,
      response: BlockedSitePage,
    },
    cancel: { method: 'POST', path: '/api/runs/:runId/cancel', params: runParams, response: empty },
    finish: { method: 'POST', path: '/api/runs/:runId/finish', params: runParams, response: empty },
    resume: { method: 'POST', path: '/api/runs/:runId/resume', params: runParams, response: empty },
    stop: { method: 'POST', path: '/api/runs/:runId/stop', params: runParams, response: empty },
    /** "Keep session": gives a waiting or done run one more idle period. */
    extendSession: { method: 'POST', path: '/api/runs/:runId/session-extensions', params: runParams, response: empty },
    /** Ends a reopened session: the run returns to succeeded with its disk kept for a fresh keep time. */
    closeSession: { method: 'POST', path: '/api/runs/:runId/close-session', params: runParams, response: empty },
    transcript: {
      method: 'GET',
      path: '/api/runs/:runId/transcript',
      params: runParams,
      query: RunTranscriptQuery,
      response: RunTranscriptResponse,
    },
    activity: { method: 'GET', path: '/api/runs/:runId/activity', params: runParams, response: AgentActivity },
    /** SSE (text/event-stream): `event: status` (RunStatusEvent), `event: event` (RunEventMessage) and `event: activity` (RunActivityEvent) frames. */
    events: {
      method: 'GET',
      path: '/api/runs/:runId/events',
      params: runParams,
      query: z.object({ after: z.coerce.number().int().min(0).max(2147483647).optional(), ...orgQuery }),
      response: RunStatusEvent,
    },
    /** WebSocket upgrade: binary terminal bytes both ways; text `{"type":"resize","cols","rows"}`; close 4401/4403/4409/4410/4412. */
    terminal: {
      method: 'GET',
      path: '/api/runs/:runId/terminal',
      params: runParams,
      query: z.object(orgQuery),
      response: empty,
    },
  },
  me: {
    access: { method: 'GET', path: '/api/me/access', response: AccessDto },
    platform: { method: 'GET', path: '/api/me/platform', response: PlatformSessionDto },
    listInvitations: {
      method: 'GET',
      path: '/api/me/invitations',
      query: PageQuery,
      response: pageOf(MyInvitationDto),
    },
    getInvitation: {
      method: 'GET',
      path: '/api/me/invitations/:invitationId',
      params: invitationParams,
      response: MyInvitationDto,
    },
    acceptInvitation: {
      method: 'POST',
      path: '/api/me/invitations/:invitationId/accept',
      params: invitationParams,
      response: AcceptInvitationResponse,
    },
    declineInvitation: {
      method: 'POST',
      path: '/api/me/invitations/:invitationId/decline',
      params: invitationParams,
      response: empty,
    },
  },
  orgs: {
    update: { method: 'PATCH', path: '/api/orgs/:orgId', params: orgParams, body: UpdateOrgRequest, response: OrgDto },
    checklist: { method: 'GET', path: '/api/orgs/:orgId/checklist', params: orgParams, response: OrgChecklistDto },
  },
  roles: {
    list: { method: 'GET', path: '/api/orgs/:orgId/roles', params: orgParams, response: z.array(RoleDto) },
  },
  members: {
    list: {
      method: 'GET',
      path: '/api/orgs/:orgId/members',
      params: orgParams,
      query: MembersListQuery,
      response: pageOf(MemberDto),
    },
    updateRole: {
      method: 'PUT',
      path: '/api/orgs/:orgId/members/:userId/role',
      params: orgMemberParams,
      body: UpdateMemberRoleRequest,
      response: MemberDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/orgs/:orgId/members/:userId',
      params: orgMemberParams,
      response: empty,
    },
  },
  projectMembers: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/members',
      params: projectParams,
      query: PageQuery,
      response: pageOf(ProjectMemberDto),
    },
    add: {
      method: 'POST',
      path: '/api/projects/:projectId/members',
      params: projectParams,
      body: AddProjectMemberRequest,
      response: ProjectMemberDto,
    },
    setRole: {
      method: 'PUT',
      path: '/api/projects/:projectId/members/:userId/role',
      params: projectMemberParams,
      body: SetProjectRoleRequest,
      response: ProjectMemberDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/projects/:projectId/members/:userId',
      params: projectMemberParams,
      response: empty,
    },
  },
  audit: {
    list: {
      method: 'GET',
      path: '/api/orgs/:orgId/audit',
      params: orgParams,
      query: PageQuery,
      response: pageOf(AuditEntryDto),
    },
  },
  assignments: {
    list: {
      method: 'GET',
      path: '/api/orgs/:orgId/assignments',
      params: orgParams,
      query: AssignmentListQuery,
      response: pageOf(AssignmentDto),
    },
    create: {
      method: 'POST',
      path: '/api/orgs/:orgId/assignments',
      params: orgParams,
      body: CreateAssignmentRequest,
      response: AssignmentDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/orgs/:orgId/assignments/:assignmentId',
      params: orgAssignmentParams,
      response: empty,
    },
  },
  invitations: {
    list: {
      method: 'GET',
      path: '/api/orgs/:orgId/invitations',
      params: orgParams,
      query: InvitationListQuery,
      response: pageOf(InvitationDto),
    },
    create: {
      method: 'POST',
      path: '/api/orgs/:orgId/invitations',
      params: orgParams,
      body: CreateInvitationRequest,
      response: InvitationDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/orgs/:orgId/invitations/:invitationId',
      params: orgInvitationParams,
      response: empty,
    },
    resend: {
      method: 'POST',
      path: '/api/orgs/:orgId/invitations/:invitationId/resend',
      params: orgInvitationParams,
      response: InvitationDto,
    },
  },
  platform: {
    createOrg: { method: 'POST', path: '/api/platform/orgs', body: CreateOrgRequest, response: CreateOrgResponse },
    listOrgs: {
      method: 'GET',
      path: '/api/platform/orgs',
      query: PlatformOrgListQuery,
      response: pageOf(PlatformOrgDto),
    },
    getOrg: { method: 'GET', path: '/api/platform/orgs/:orgId', params: orgParams, response: PlatformOrgDetailDto },
    updateOrg: {
      method: 'PATCH',
      path: '/api/platform/orgs/:orgId',
      params: orgParams,
      body: UpdateOrgRequest,
      response: PlatformOrgDetailDto,
    },
    suspendOrg: {
      method: 'POST',
      path: '/api/platform/orgs/:orgId/suspend',
      params: orgParams,
      body: OrgStatusChangeRequest,
      response: PlatformOrgDetailDto,
    },
    reactivateOrg: {
      method: 'POST',
      path: '/api/platform/orgs/:orgId/reactivate',
      params: orgParams,
      body: OrgStatusChangeRequest,
      response: PlatformOrgDetailDto,
    },
    listProjects: {
      method: 'GET',
      path: '/api/platform/orgs/:orgId/projects',
      params: orgParams,
      query: PageQuery,
      response: pageOf(PlatformProjectDto),
    },
    listRoles: {
      method: 'GET',
      path: '/api/platform/orgs/:orgId/roles',
      params: orgParams,
      response: z.array(PlatformRoleDto),
    },
    listMembers: {
      method: 'GET',
      path: '/api/platform/orgs/:orgId/members',
      params: orgParams,
      query: PageQuery,
      response: pageOf(PlatformMemberDto),
    },
    listAssignments: {
      method: 'GET',
      path: '/api/platform/orgs/:orgId/assignments',
      params: orgParams,
      query: AssignmentListQuery,
      response: pageOf(PlatformAssignmentDto),
    },
    createAssignment: {
      method: 'POST',
      path: '/api/platform/orgs/:orgId/assignments',
      params: orgParams,
      body: CreateAssignmentRequest,
      response: PlatformAssignmentDto,
    },
    removeAssignment: {
      method: 'DELETE',
      path: '/api/platform/orgs/:orgId/assignments/:assignmentId',
      params: orgAssignmentParams,
      response: empty,
    },
    listInvitations: {
      method: 'GET',
      path: '/api/platform/orgs/:orgId/invitations',
      params: orgParams,
      query: InvitationListQuery,
      response: pageOf(PlatformInvitationDto),
    },
    createInvitation: {
      method: 'POST',
      path: '/api/platform/orgs/:orgId/invitations',
      params: orgParams,
      body: CreateInvitationRequest,
      response: PlatformInvitationDto,
    },
    removeInvitation: {
      method: 'DELETE',
      path: '/api/platform/orgs/:orgId/invitations/:invitationId',
      params: orgInvitationParams,
      response: empty,
    },
    resendInvitation: {
      method: 'POST',
      path: '/api/platform/orgs/:orgId/invitations/:invitationId/resend',
      params: orgInvitationParams,
      response: PlatformInvitationDto,
    },
    listAdmins: { method: 'GET', path: '/api/platform/admins', query: PageQuery, response: pageOf(PlatformAdminDto) },
    listAudit: {
      method: 'GET',
      path: '/api/platform/audit',
      query: PlatformAuditListQuery,
      response: pageOf(PlatformAuditEntryDto),
    },
    grantAdmin: {
      method: 'POST',
      path: '/api/platform/admins',
      body: GrantPlatformAdminRequest,
      response: PlatformAdminDto,
    },
    revokeAdmin: {
      method: 'DELETE',
      path: '/api/platform/admins/:adminId',
      params: z.object({ adminId: z.uuid() }),
      response: empty,
    },
  },
  /**
   * CPU and RAM allocation. The 409 problem codes are RESOURCE_CONFLICT_CODES; a bulk save is all-or-nothing.
   * Platform routes need a platform admin; org routes are org-level (owner, admin); project resources need project read.
   */
  resources: {
    platformResourceAllocationsList: {
      method: 'GET',
      path: '/api/platform/resource-allocations',
      query: PageQuery,
      response: PlatformResourceAllocationsResponse,
    },
    platformResourceAllocationsUpdate: {
      method: 'PUT',
      path: '/api/platform/resource-allocations',
      body: PutPlatformResourceAllocationsRequest,
      response: PlatformResourceAllocationsResponse,
    },
    platformResourcePool: {
      method: 'GET',
      path: '/api/platform/resource-pool',
      response: PlatformResourcePoolSchema,
    },
    orgResources: {
      method: 'GET',
      path: '/api/orgs/:orgId/resources',
      params: orgParams,
      response: OrgResourcesSchema,
    },
    orgResourceAllocationsList: {
      method: 'GET',
      path: '/api/orgs/:orgId/resource-allocations',
      params: orgParams,
      response: OrgResourceAllocationsResponse,
    },
    orgResourceAllocationsUpdate: {
      method: 'PUT',
      path: '/api/orgs/:orgId/resource-allocations',
      params: orgParams,
      body: PutOrgResourceAllocationsRequest,
      response: OrgResourceAllocationsResponse,
    },
    projectResources: {
      method: 'GET',
      path: '/api/projects/:projectId/resources',
      params: projectParams,
      response: ProjectResourcesSchema,
    },
  },
  /** Platform-wide prompt templates; platform admins only (`platform-setting:*`). */
  platformPromptTemplates: {
    list: {
      method: 'GET',
      path: '/api/platform/prompt-templates',
      query: PageQuery.extend({ purpose: PromptPurpose.optional() }),
      response: pageOf(PromptTemplateDto),
    },
    create: {
      method: 'POST',
      path: '/api/platform/prompt-templates',
      body: CreatePromptTemplateRequest,
      response: PromptTemplateDto,
    },
    update: {
      method: 'PUT',
      path: '/api/platform/prompt-templates/:templateId',
      params: z.object({ templateId: z.uuid() }),
      body: PromptTemplateBody,
      response: PromptTemplateDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/platform/prompt-templates/:templateId',
      params: z.object({ templateId: z.uuid() }),
      response: empty,
    },
  },
  platformPromptPreviews: {
    create: {
      method: 'POST',
      path: '/api/platform/prompt-previews',
      body: PromptPreviewRequest,
      response: PromptPreviewResponse,
    },
  },
  /** Platform plugin switches: every installed agent and connector plugin (`platform-setting:read|update`). */
  platformPlugins: {
    list: { method: 'GET', path: '/api/platform/plugins', response: z.array(PluginSettingDto) },
    update: {
      method: 'PATCH',
      path: '/api/platform/plugins/:pluginId',
      params: platformPluginParams,
      body: UpdatePluginSettingRequest,
      response: PluginSettingDto,
    },
  },
  /** Organization plugin switches (`plugin-setting:read|update`) and the plugins the project wizard offers (`project:create`). */
  orgPlugins: {
    list: {
      method: 'GET',
      path: '/api/orgs/:orgId/plugins',
      params: orgParams,
      response: z.array(OrgPluginSettingDto),
    },
    update: {
      method: 'PATCH',
      path: '/api/orgs/:orgId/plugins/:pluginId',
      params: orgPluginParams,
      body: UpdatePluginSettingRequest,
      response: OrgPluginSettingDto,
    },
    available: {
      method: 'GET',
      path: '/api/orgs/:orgId/available-plugins',
      params: orgParams,
      response: AvailablePluginsDto,
    },
  },
  /** The org's rule for Exposed secrets: read `secret-policy:read` (owner, admin), write `secret-policy:update` (owner). */
  orgSecretPolicy: {
    get: {
      method: 'GET',
      path: '/api/orgs/:orgId/secret-policy',
      params: orgParams,
      response: SecretPolicyDto,
    },
    put: {
      method: 'PUT',
      path: '/api/orgs/:orgId/secret-policy',
      params: orgParams,
      body: PutSecretPolicyRequest,
      response: SecretPolicyDto,
    },
  },
  /** The org's rule as it applies to the caller on a project (`setup:read`). */
  projectSecretPolicy: {
    get: {
      method: 'GET',
      path: '/api/projects/:projectId/secret-policy',
      params: projectParams,
      response: ProjectSecretPolicyDto,
    },
  },
  /** The plugins a project can pick from, effective for its organization (`project:read`). */
  projectPlugins: {
    list: {
      method: 'GET',
      path: '/api/projects/:projectId/available-plugins',
      params: projectParams,
      response: AvailablePluginsDto,
    },
  },
  /** The login plugins a platform admin can configure a login method from (`platform-setting:read`). */
  platformLoginPlugins: {
    list: { method: 'GET', path: '/api/platform/login-plugins', response: z.array(LoginPluginDto) },
  },
  /** Platform login methods; platform admins only (`platform-setting:*`). Secret values are write-only. */
  platformLoginMethods: {
    list: { method: 'GET', path: '/api/platform/login-methods', query: PageQuery, response: pageOf(LoginMethodDto) },
    /** 201. The slug-versus-plugin rule is enforced by the API, not the schema. */
    create: {
      method: 'POST',
      path: '/api/platform/login-methods',
      body: CreateLoginMethodRequest,
      response: LoginMethodDto,
    },
    update: {
      method: 'PATCH',
      path: '/api/platform/login-methods/:loginMethodId',
      params: loginMethodParams,
      body: UpdateLoginMethodRequest,
      response: LoginMethodDto,
    },
    remove: {
      method: 'DELETE',
      path: '/api/platform/login-methods/:loginMethodId',
      params: loginMethodParams,
      response: empty,
    },
  },
  /**
   * First-run setup, public: only answers while no login method exists, and needs the `x-setup-code` header
   * (the one-time code kept in the SecretStore). The header is not part of the schema.
   */
  loginSetup: {
    plugins: { method: 'GET', path: '/api/login-setup/login-plugins', response: z.array(LoginPluginDto) },
    /** 201: creates the first login method. */
    create: {
      method: 'POST',
      path: '/api/login-setup/login-methods',
      body: CreateLoginMethodRequest,
      response: LoginMethodDto,
    },
  },
} as const satisfies Record<string, Record<string, RouteDef>>;

export type Routes = typeof routes;

/** Flattens the grouped table to `{ 'runs.list': RouteDef, ... }`. */
export function flattenRoutes(table: Record<string, Record<string, RouteDef>>): Record<string, RouteDef> {
  const out: Record<string, RouteDef> = {};
  for (const [group, entries] of Object.entries(table)) {
    for (const [name, def] of Object.entries(entries)) out[`${group}.${name}`] = def;
  }
  return out;
}
