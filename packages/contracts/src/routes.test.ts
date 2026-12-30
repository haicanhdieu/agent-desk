import { describe, expect, it } from 'vitest';
import {
  AuditAction,
  FailureCode,
  RunDto,
  WaitReasonSchema,
  AGENT_TIMEOUT_SECONDS_DEFAULT,
  AGENT_TIMEOUT_SECONDS_MAX,
  AGENT_TIMEOUT_SECONDS_MIN,
  ENV_MAX_TOTAL_BYTES,
  SETUP_SCRIPT_MAX_BYTES,
  SetupScriptBody,
  NetworkProfile,
  PutRunnerNetworkAccessRequest,
  RunnerDto,
  CreateRuleRequest,
  PutAgentRequest,
  RunListQuery,
  RunListResponse,
  UpdateProjectRequest,
  flattenRoutes,
  routeAccess,
  routes,
} from './index';

describe('resource allocation routes', () => {
  const flat = flattenRoutes(routes);
  const want = {
    'resources.platformResourceAllocationsList': ['GET', '/api/platform/resource-allocations'],
    'resources.platformResourceAllocationsUpdate': ['PUT', '/api/platform/resource-allocations'],
    'resources.platformResourcePool': ['GET', '/api/platform/resource-pool'],
    'resources.orgResources': ['GET', '/api/orgs/:orgId/resources'],
    'resources.orgResourceAllocationsList': ['GET', '/api/orgs/:orgId/resource-allocations'],
    'resources.orgResourceAllocationsUpdate': ['PUT', '/api/orgs/:orgId/resource-allocations'],
    'resources.projectResources': ['GET', '/api/projects/:projectId/resources'],
  } as const;

  it('exposes the seven routes with their methods and paths', () => {
    for (const [key, [method, path]] of Object.entries(want)) {
      expect([flat[key]?.method, flat[key]?.path], key).toEqual([method, path]);
    }
  });

  it('a run can fail with run_exceeds_allocation and carries its wait reason and queue position', () => {
    expect(FailureCode.safeParse('run_exceeds_allocation').success).toBe(true);
    expect(WaitReasonSchema.safeParse('project_full').success).toBe(true);
    expect(RunDto.shape.waitReason.safeParse(null).success).toBe(true);
    expect(RunDto.shape.waitReason.safeParse('pool_unset').success).toBe(true);
    expect(RunDto.shape.queuePosition.safeParse(2).success).toBe(true);
    expect(RunDto.shape.queuePosition.safeParse(undefined).success).toBe(false);
  });

  it('the audit log knows the allocation and runner size actions', () => {
    expect(AuditAction.safeParse('resource_allocation.updated').success).toBe(true);
    expect(AuditAction.safeParse('project.runner_size.updated').success).toBe(true);
  });
});

describe('platform prompt template routes', () => {
  const flat = flattenRoutes(routes);
  const want = {
    'platformPromptTemplates.list': ['GET', '/api/platform/prompt-templates'],
    'platformPromptTemplates.create': ['POST', '/api/platform/prompt-templates'],
    'platformPromptTemplates.update': ['PUT', '/api/platform/prompt-templates/:templateId'],
    'platformPromptTemplates.remove': ['DELETE', '/api/platform/prompt-templates/:templateId'],
    'platformPromptPreviews.create': ['POST', '/api/platform/prompt-previews'],
  } as const;

  it('exposes the five routes with their methods and paths', () => {
    for (const [key, [method, path]] of Object.entries(want)) {
      expect([flat[key]?.method, flat[key]?.path], key).toEqual([method, path]);
    }
  });

  it('list takes a page query plus a purpose', () => {
    const q = routes.platformPromptTemplates.list.query;
    expect(q.parse({ purpose: 'ticket-execution' }).purpose).toBe('ticket-execution');
    expect(q.safeParse({ purpose: 'x' }).success).toBe(false);
    expect(q.safeParse({ limit: '5' }).success).toBe(true);
  });

  it('list accepts the schedule purpose', () => {
    const q = routes.platformPromptTemplates.list.query;
    expect(q.parse({ purpose: 'schedule-execution' }).purpose).toBe('schedule-execution');
  });

  it('update and remove need a uuid templateId', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(routes.platformPromptTemplates.update.params.safeParse({ templateId: id }).success).toBe(true);
    expect(routes.platformPromptTemplates.remove.params.safeParse({ templateId: 'nope' }).success).toBe(false);
  });
});

describe('login method routes', () => {
  const flat = flattenRoutes(routes);
  const want = {
    'platformLoginPlugins.list': ['GET', '/api/platform/login-plugins'],
    'platformLoginMethods.list': ['GET', '/api/platform/login-methods'],
    'platformLoginMethods.create': ['POST', '/api/platform/login-methods'],
    'platformLoginMethods.update': ['PATCH', '/api/platform/login-methods/:loginMethodId'],
    'platformLoginMethods.remove': ['DELETE', '/api/platform/login-methods/:loginMethodId'],
    'loginSetup.plugins': ['GET', '/api/login-setup/login-plugins'],
    'loginSetup.create': ['POST', '/api/login-setup/login-methods'],
  } as const;

  it('exposes the login routes with their methods and paths', () => {
    for (const [key, [method, path]] of Object.entries(want)) {
      expect(flat[key], key).toMatchObject({ method, path });
    }
  });

  it('login method routes take a uuid :loginMethodId and the list is paged', () => {
    const id = '0b9f2c1e-6f5a-4b4e-8d7a-3c1f2a9e5b10';
    expect(routes.platformLoginMethods.update.params.safeParse({ loginMethodId: id }).success).toBe(true);
    expect(routes.platformLoginMethods.remove.params.safeParse({ loginMethodId: 'nope' }).success).toBe(false);
    expect(routes.platformLoginMethods.list.query.safeParse({ limit: '5' }).success).toBe(true);
  });

  it('auth.methods answers setupRequired and methods', () => {
    expect(routes.auth.methods.path).toBe('/api/auth-methods');
    expect(routes.auth.methods.response.safeParse({ setupRequired: true, methods: [] }).success).toBe(true);
  });
});

const validRule = {
  trigger: { type: 'command', command: 'review', labelFilter: [], target: 'pr' },
  kind: 'skill',
  skillName: 'review',
  enabled: true,
};

describe('contracts', () => {
  it('every route has method, /api path and a response schema', () => {
    for (const [, r] of Object.entries(flattenRoutes(routes))) {
      expect(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).toContain(r.method);
      expect(r.path.startsWith('/api/')).toBe(true);
      expect(r.response).toBeDefined();
    }
  });
  it('every platform route lives under /api/platform/', () => {
    const platform = Object.entries(flattenRoutes(routes)).filter(([k]) => k.startsWith('platform.'));
    expect(platform).toHaveLength(20);
    for (const [, r] of platform) expect(r.path.startsWith('/api/platform/')).toBe(true);
  });
  it('platform.getOrg reads one org by id', () => {
    expect(routes.platform.getOrg).toMatchObject({ method: 'GET', path: '/api/platform/orgs/:orgId' });
  });
  it('platform suspend and reactivate are POSTs under the org with a reason body', () => {
    expect(routes.platform.updateOrg).toMatchObject({ method: 'PATCH', path: '/api/platform/orgs/:orgId' });
    expect(routes.platform.updateOrg.body.safeParse({ name: 'Acme' }).success).toBe(true);
    expect(routes.platform.updateOrg.body.safeParse({}).success).toBe(false);
    expect(routes.platform.suspendOrg).toMatchObject({ method: 'POST', path: '/api/platform/orgs/:orgId/suspend' });
    expect(routes.platform.reactivateOrg).toMatchObject({
      method: 'POST',
      path: '/api/platform/orgs/:orgId/reactivate',
    });
    expect(routes.platform.suspendOrg.body.safeParse({ reason: 'x' }).success).toBe(true);
    expect(routes.platform.reactivateOrg.body.safeParse({}).success).toBe(false);
  });
  it('platform.listAudit is a GET of /api/platform/audit with an org and action filter (BR-45)', () => {
    expect(routes.platform.listAudit).toMatchObject({ method: 'GET', path: '/api/platform/audit' });
    expect(routes.platform.listAudit.query.parse({ action: 'org.updated' }).action).toBe('org.updated');
  });
  it('platform admin routes are listed, granted and revoked under /api/platform/admins', () => {
    expect(routes.platform.listAdmins).toMatchObject({ method: 'GET', path: '/api/platform/admins' });
    expect(routes.platform.grantAdmin).toMatchObject({ method: 'POST', path: '/api/platform/admins' });
    expect(routes.platform.revokeAdmin).toMatchObject({ method: 'DELETE', path: '/api/platform/admins/:adminId' });
    expect(routes.platform.revokeAdmin.params.safeParse({ adminId: 'not-a-uuid' }).success).toBe(false);
    expect(
      routes.platform.revokeAdmin.params.safeParse({ adminId: '00000000-0000-4000-8000-000000000001' }).success,
    ).toBe(true);
  });
  it('assignments.list query keeps projectId', () => {
    const P = '00000000-0000-4000-8000-000000000001';
    expect(routes.assignments.list.query.parse({ projectId: P })).toMatchObject({ projectId: P });
  });
  it('flattenRoutes uses dotted keys', () => {
    const flat = flattenRoutes(routes);
    expect(Object.keys(flat)).toContain('runs.list');
    expect(Object.keys(flat)).toContain('agents.putCredential');
    expect(flat['runs.resume']).toMatchObject({ method: 'POST', path: '/api/runs/:runId/resume' });
    expect(flat['runs.stop']).toMatchObject({ method: 'POST', path: '/api/runs/:runId/stop' });
    expect(flat['runs.closeSession']).toMatchObject({ method: 'POST', path: '/api/runs/:runId/close-session' });
    expect(flat['runs.transcript']).toMatchObject({ method: 'GET', path: '/api/runs/:runId/transcript' });
    expect(flat['projects.pollNow']).toMatchObject({
      method: 'POST',
      path: '/api/projects/:projectId/connection/poll',
    });
    expect(Object.keys(flat)).toHaveLength(179);
    expect(flat['orgSecretPolicy.get']).toMatchObject({ method: 'GET', path: '/api/orgs/:orgId/secret-policy' });
    expect(flat['orgSecretPolicy.put']).toMatchObject({ method: 'PUT', path: '/api/orgs/:orgId/secret-policy' });
    expect(flat['projectSecretPolicy.get']).toMatchObject({
      method: 'GET',
      path: '/api/projects/:projectId/secret-policy',
    });
    expect(flat['providers.list']).toMatchObject({ method: 'GET', path: '/api/providers' });
    expect(flat['projectConnections.connect']).toMatchObject({
      method: 'POST',
      path: '/api/projects/:projectId/connections',
    });
    expect(flat['assignments.remove']).toMatchObject({
      method: 'DELETE',
      path: '/api/orgs/:orgId/assignments/:assignmentId',
    });
    expect(flat['tickets.prStates']).toMatchObject({
      method: 'GET',
      path: '/api/projects/:projectId/tickets/pr-states',
    });
    expect(flat['runs.stats']).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/runs/stats' });
    expect(flat['agents.models']).toMatchObject({ method: 'GET', path: '/api/agents/:agentId/models' });
    expect(flat['agents.list']).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/agents' });
    expect(flat['agents.create']).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/agents' });
    expect(flat['agents.update']).toMatchObject({ method: 'PATCH', path: '/api/agents/:agentId' });
    expect(flat['agents.remove']).toMatchObject({ method: 'DELETE', path: '/api/agents/:agentId' });
    expect(flat['agents.setDefault']).toMatchObject({ method: 'POST', path: '/api/agents/:agentId/default' });
    expect(flat['agents.test']).toMatchObject({ method: 'POST', path: '/api/agents/:agentId/test' });
  });
  it('rejects timeoutSeconds above 7 days', () => {
    expect(PutAgentRequest.safeParse({ model: 'sonnet', timeoutSeconds: 604801 }).success).toBe(false);
  });
  it('accepts only allowed poll intervals', () => {
    expect(UpdateProjectRequest.safeParse({ pollIntervalSeconds: 120 }).success).toBe(false);
    expect(UpdateProjectRequest.safeParse({ pollIntervalSeconds: 600 }).success).toBe(true);
  });
  it('rule command must be lowercase slug without slash', () => {
    expect(
      CreateRuleRequest.safeParse({ ...validRule, trigger: { ...validRule.trigger, command: '/Review' } }).success,
    ).toBe(false);
    expect(CreateRuleRequest.safeParse(validRule).success).toBe(true);
  });
});

describe('project env contract', () => {
  it('pins the total size cap', () => {
    expect(ENV_MAX_TOTAL_BYTES).toBe(262144);
  });

  it('registers the seven projectEnv routes with their methods and paths', () => {
    const e = routes.projectEnv;
    expect(e.list).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/env' });
    expect(e.createVar).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/env-vars' });
    expect(e.updateVar).toMatchObject({ method: 'PUT', path: '/api/projects/:projectId/env-vars/:name' });
    expect(e.removeVar).toMatchObject({ method: 'DELETE', path: '/api/projects/:projectId/env-vars/:name' });
    expect(e.createSecret).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/env-secrets' });
    expect(e.updateSecret).toMatchObject({ method: 'PUT', path: '/api/projects/:projectId/env-secrets/:name' });
    expect(e.removeSecret).toMatchObject({ method: 'DELETE', path: '/api/projects/:projectId/env-secrets/:name' });
  });

  it('validates the name in the path', () => {
    const P = '00000000-0000-4000-8000-000000000001';
    expect(routes.projectEnv.updateVar.params.safeParse({ projectId: P, name: 'DB_HOST' }).success).toBe(true);
    expect(routes.projectEnv.updateVar.params.safeParse({ projectId: P, name: '../x' }).success).toBe(false);
    expect(routes.projectEnv.removeSecret.params.safeParse({ projectId: P, name: 'PATH' }).success).toBe(false);
  });
});

describe('project connection routes', () => {
  it('registers the routes with their methods and paths', () => {
    const c = routes.projectConnections;
    const base = '/api/projects/:projectId';
    expect(c.list).toMatchObject({ method: 'GET', path: `${base}/connections` });
    expect(c.connect).toMatchObject({ method: 'POST', path: `${base}/connections` });
    expect(c.requestsCreate).toMatchObject({ method: 'POST', path: `${base}/connection-requests` });
    expect(c.requestsGet).toMatchObject({ method: 'GET', path: `${base}/connection-requests/:requestId` });
    expect(c.requestCompletionsCreate).toMatchObject({
      method: 'POST',
      path: `${base}/connection-requests/:requestId/completion`,
    });
    expect(c.credentialUpdate).toMatchObject({
      method: 'PUT',
      path: `${base}/connections/:connectionId/credential`,
    });
    expect(c.remove).toMatchObject({ method: 'DELETE', path: `${base}/connections/:connectionId` });
    expect(c.repos).toMatchObject({ method: 'GET', path: `${base}/connections/:connectionId/repos` });
    expect(c.boards).toMatchObject({ method: 'GET', path: `${base}/connections/:connectionId/boards` });
    expect(c.providerUsers).toMatchObject({
      method: 'GET',
      path: `${base}/connections/:connectionId/provider-users`,
    });
    expect(c.userMappingsList).toMatchObject({
      method: 'GET',
      path: `${base}/connections/:connectionId/user-mappings`,
    });
    expect(c.userMappingsCreate).toMatchObject({
      method: 'POST',
      path: `${base}/connections/:connectionId/user-mappings`,
    });
    expect(c.userMappingsRemove).toMatchObject({
      method: 'DELETE',
      path: `${base}/connections/:connectionId/user-mappings/:mappingId`,
    });
  });

  it('registers the managed webhook create and remove routes', () => {
    const c = routes.projectConnections;
    const id = '00000000-0000-4000-8000-000000000001';
    expect(c.webhookCreate).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/webhooks' });
    expect(c.webhookRemove).toMatchObject({ method: 'DELETE', path: '/api/projects/:projectId/webhooks/:webhookId' });
    expect(c.webhookCreate.body.safeParse({ connectionId: id }).success).toBe(true);
    expect(c.webhookRemove.params.safeParse({ projectId: id, webhookId: '5f1b2c3d4e5f6a7b8c9d0e1f' }).success).toBe(
      true,
    );
    expect(c.webhookRemove.params.safeParse({ projectId: id, webhookId: '../x' }).success).toBe(false);
    expect(c.webhookRemove.params.safeParse({ projectId: 'x', webhookId: 'abc' }).success).toBe(false);
  });

  it('validates projectId, connectionId and mappingId in the params', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const c = routes.projectConnections;
    expect(c.list.params.safeParse({ projectId: id }).success).toBe(true);
    expect(c.list.params.safeParse({ projectId: 'x' }).success).toBe(false);
    expect(c.remove.params.safeParse({ projectId: id, connectionId: id }).success).toBe(true);
    expect(c.remove.params.safeParse({ projectId: id, connectionId: 'x' }).success).toBe(false);
    expect(c.userMappingsRemove.params.safeParse({ projectId: id, connectionId: id, mappingId: id }).success).toBe(
      true,
    );
    expect(c.userMappingsRemove.params.safeParse({ projectId: id, connectionId: id }).success).toBe(false);
  });
});

describe('retired org connection routes', () => {
  it('has no org connections group and no route under /api/connections other than the install callback', () => {
    expect(routes).not.toHaveProperty('connections');
    const paths = Object.values(flattenRoutes(routes)).map((r) => r.path);
    expect(paths.filter((p) => p.startsWith('/api/connections'))).toEqual([]);
  });
});

describe('removed account linking routes', () => {
  it('has no linked account routes and no connection complete route', () => {
    const me: Record<string, unknown> = routes.me;
    const connections: Record<string, unknown> = routes.projectConnections;
    for (const key of ['linkedAccounts', 'startLink', 'completeLink', 'unlink']) expect(me).not.toHaveProperty(key);
    expect(connections).not.toHaveProperty('complete');
    expect(JSON.stringify(Object.values(flattenRoutes(routes)).map((r) => r.path))).not.toContain('linked-accounts');
  });
});

describe('setup script contract', () => {
  it('measures the 64 KiB limit in UTF-8 bytes', () => {
    expect(SETUP_SCRIPT_MAX_BYTES).toBe(65536);
    expect(SetupScriptBody.safeParse('é'.repeat(32768)).success).toBe(true);
    expect(SetupScriptBody.safeParse('é'.repeat(32768) + 'a').success).toBe(false);
  });
  it('rejects a NUL character (Postgres text cannot store it)', () => {
    expect(SetupScriptBody.safeParse('a\u0000b').success).toBe(false);
    expect(SetupScriptBody.safeParse('a\u0001b\tc').success).toBe(true);
  });
  it('bounds the version param to a Postgres integer', () => {
    const params = routes.setupScript.version.params;
    const projectId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
    expect(params.safeParse({ projectId, version: '2147483647' }).success).toBe(true);
    expect(params.safeParse({ projectId, version: '2147483648' }).success).toBe(false);
    expect(params.safeParse({ projectId, version: '9999999999' }).success).toBe(false);
  });
  it('registers the four setupScript routes', () => {
    const flat = flattenRoutes(routes);
    expect(
      Object.keys(flat)
        .filter((k) => k.startsWith('setupScript.'))
        .sort(),
    ).toEqual(['setupScript.get', 'setupScript.put', 'setupScript.version', 'setupScript.versions']);
  });
});

describe('contract boundaries', () => {
  it('PutAgentRequest accepts timeoutSeconds 60 to 604800 (7 days) and rejects outside', () => {
    for (const ok of [60, 3301, 86400, 604800]) {
      expect(PutAgentRequest.safeParse({ model: 'sonnet', timeoutSeconds: ok }).success, String(ok)).toBe(true);
    }
    for (const bad of [59, 604801, 1.5]) {
      expect(PutAgentRequest.safeParse({ model: 'sonnet', timeoutSeconds: bad }).success, String(bad)).toBe(false);
    }
  });
  it('the over-limit message names the limit in days, at the field pointer', () => {
    const r = PutAgentRequest.safeParse({ model: 'sonnet', timeoutSeconds: 604801 });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['timeoutSeconds']);
    expect(r.error?.issues[0]?.message).toMatch(/7 days/);
  });
  it('exports the run time limit bounds: 60 s, 7 days, default 24 h', () => {
    expect([AGENT_TIMEOUT_SECONDS_MIN, AGENT_TIMEOUT_SECONDS_MAX, AGENT_TIMEOUT_SECONDS_DEFAULT]).toEqual([
      60, 604800, 86400,
    ]);
  });
  it('runs.list takes a page query and answers with a page envelope', () => {
    expect(RunListQuery.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(RunListQuery.parse({ filter: 'ended', q: 'login', page: '3', pageSize: '50' })).toEqual({
      filter: 'ended',
      q: 'login',
      page: 3,
      pageSize: 50,
    });
    expect(RunListQuery.parse({ q: '  fix the login  ' }).q).toBe('fix the login');
    expect(RunListQuery.safeParse({ q: 'x'.repeat(201) }).success).toBe(false);
    // The exact `ticket` ref stays beside `q`; both may be given (the server ANDs them).
    expect(RunListQuery.parse({ ticket: '7', q: 'login' })).toEqual({ ticket: '7', q: 'login', page: 1, pageSize: 20 });
    expect(RunListQuery.safeParse({ limit: '5' }).success).toBe(false);
    expect(RunListQuery.safeParse({ cursor: 'x' }).success).toBe(false);
    expect(RunListQuery.safeParse({ pageSize: '101' }).success).toBe(false);
    expect(RunListResponse.safeParse({ items: [], page: 1, pageSize: 20, total: 0 }).success).toBe(true);
    expect(RunListResponse.safeParse({ items: [], nextCursor: null }).success).toBe(false);
  });

  it('keeps the rules paths and adds runNow as POST /api/rules/:ruleId/runs (BR-33)', () => {
    const flat = flattenRoutes(routes);
    expect(flat['rules.list']).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/rules' });
    expect(flat['rules.create']).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/rules' });
    expect(flat['rules.update']).toMatchObject({ method: 'PATCH', path: '/api/rules/:ruleId' });
    expect(flat['rules.remove']).toMatchObject({ method: 'DELETE', path: '/api/rules/:ruleId' });
    expect(flat['rules.runNow']).toMatchObject({ method: 'POST', path: '/api/rules/:ruleId/runs' });
    expect(flat['rules.runNow']?.response.safeParse({ runId: '11111111-1111-4111-8111-111111111111' }).success).toBe(
      true,
    );
  });
  it('rules.list takes a page query plus an optional triggerType', () => {
    const q = routes.rules.list.query;
    expect(q.safeParse({ triggerType: 'schedule' }).success).toBe(true);
    expect(q.safeParse({}).success).toBe(true);
    expect(q.safeParse({ triggerType: 'webhook' }).success).toBe(false);
  });
  it('registers rules.promptPreview under the project rules path', () => {
    const r = flattenRoutes(routes)['rules.promptPreview'];
    expect(r?.method).toBe('GET');
    expect(r?.path).toBe('/api/projects/:projectId/rules/prompt-preview');
  });
  it('rules.promptPreview takes a triggerType that defaults to command', () => {
    const q = flattenRoutes(routes)['rules.promptPreview']?.query;
    expect(q?.parse({})).toEqual({ triggerType: 'command' });
    expect(q?.parse({ triggerType: 'schedule' })).toEqual({ triggerType: 'schedule' });
    expect(q?.safeParse({ triggerType: 'x' }).success).toBe(false);
  });
  it('projects.list takes a page query and answers with a page envelope', () => {
    const r = flattenRoutes(routes)['projects.list'];
    expect(r?.query?.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(r?.query?.safeParse({ pageSize: 101 }).success).toBe(false);
    const envelope = { items: [], page: 1, pageSize: 20, total: 0 };
    expect(r?.response.safeParse(envelope).success).toBe(true);
    expect(r?.response.safeParse([]).success).toBe(false);
  });
  it('registers the onboarding routes with their methods and paths', () => {
    const flat = flattenRoutes(routes);
    expect(flat['me.platform']).toMatchObject({ method: 'GET', path: '/api/me/platform' });
    expect(flat['me.listInvitations']).toMatchObject({ method: 'GET', path: '/api/me/invitations' });
    expect(flat['me.getInvitation']).toMatchObject({ method: 'GET', path: '/api/me/invitations/:invitationId' });
    expect(flat['me.acceptInvitation']).toMatchObject({
      method: 'POST',
      path: '/api/me/invitations/:invitationId/accept',
    });
    expect(flat['me.declineInvitation']).toMatchObject({
      method: 'POST',
      path: '/api/me/invitations/:invitationId/decline',
    });
    expect(flat['invitations.resend']).toMatchObject({
      method: 'POST',
      path: '/api/orgs/:orgId/invitations/:invitationId/resend',
    });
    expect(flat['platform.resendInvitation']).toMatchObject({
      method: 'POST',
      path: '/api/platform/orgs/:orgId/invitations/:invitationId/resend',
    });
    expect(flat['members.updateRole']).toMatchObject({ method: 'PUT', path: '/api/orgs/:orgId/members/:userId/role' });
    expect(flat['members.remove']).toMatchObject({ method: 'DELETE', path: '/api/orgs/:orgId/members/:userId' });
    expect(flat['orgs.update']).toMatchObject({ method: 'PATCH', path: '/api/orgs/:orgId' });
    expect(flat['projectMembers.list']).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/members' });
    expect(flat['projectMembers.add']).toMatchObject({ method: 'POST', path: '/api/projects/:projectId/members' });
    expect(flat['projectMembers.setRole']).toMatchObject({
      method: 'PUT',
      path: '/api/projects/:projectId/members/:userId/role',
    });
    expect(flat['projectMembers.remove']).toMatchObject({
      method: 'DELETE',
      path: '/api/projects/:projectId/members/:userId',
    });
    expect(flat['projects.audit']).toMatchObject({ method: 'GET', path: '/api/projects/:projectId/audit' });
    expect(flat['audit.list']).toMatchObject({ method: 'GET', path: '/api/orgs/:orgId/audit' });
    expect(flat['orgs.checklist']).toMatchObject({ method: 'GET', path: '/api/orgs/:orgId/checklist' });
  });
  it('invitation lists default to pending', () => {
    expect(routes.invitations.list.query.parse({}).status).toBe('pending');
    expect(routes.platform.listInvitations.query.parse({}).status).toBe('pending');
  });
  it('event and terminal routes keep an optional orgId query', () => {
    const P = '00000000-0000-4000-8000-000000000001';
    expect(routes.runs.events.query.parse({ orgId: P })).toMatchObject({ orgId: P });
    expect(routes.projects.events.query.parse({ orgId: P })).toMatchObject({ orgId: P });
    expect(routes.setupTests.events.query.parse({ orgId: P })).toMatchObject({ orgId: P });
    expect(routes.runs.terminal.query.parse({ orgId: P })).toMatchObject({ orgId: P });
    expect(routes.setupTests.terminal.query.parse({})).toEqual({});
  });
});

describe('latest setup test per agent kind', () => {
  it('filters both latest routes by an optional agent kind', () => {
    for (const route of [routes.setupTests.latest, routes.runnerSetupTests.latest]) {
      expect(route.query.parse({})).toEqual({});
      expect(route.query.parse({ agentKind: 'codex' })).toEqual({ agentKind: 'codex' });
      expect(route.query.safeParse({ agentKind: 'Not A Kind' }).success).toBe(false);
    }
  });
});

describe('project limits', () => {
  it('UpdateProjectRequest takes the five limits with the existing bounds', () => {
    expect(
      UpdateProjectRequest.safeParse({
        timeoutSeconds: 60,
        pausedKeepSeconds: 3600,
        doneKeepSeconds: 0,
        idleEndSeconds: 300,
        autoResumeMax: 10,
      }).success,
    ).toBe(true);
    for (const bad of [
      { timeoutSeconds: 59 },
      { pausedKeepSeconds: 3599 },
      { doneKeepSeconds: 604801 },
      { idleEndSeconds: 29 },
      { idleEndSeconds: 601 },
      { autoResumeMax: 11 },
    ]) {
      expect(UpdateProjectRequest.safeParse(bad).success).toBe(false);
    }
  });
});

describe('runner routes', () => {
  const P = '00000000-0000-4000-8000-000000000001';
  const flat = flattenRoutes(routes);
  const want = {
    'runners.list': ['GET', '/api/projects/:projectId/runners'],
    'runners.create': ['POST', '/api/projects/:projectId/runners'],
    'runners.get': ['GET', '/api/runners/:runnerId'],
    'runners.update': ['PATCH', '/api/runners/:runnerId'],
    'runners.size': ['PUT', '/api/runners/:runnerId/size'],
    'runners.networkProfile': ['PUT', '/api/runners/:runnerId/network-profiles/:profile'],
    'runners.setDefault': ['POST', '/api/runners/:runnerId/default'],
    'runners.remove': ['DELETE', '/api/runners/:runnerId'],
    'runnerEnv.list': ['GET', '/api/runners/:runnerId/env'],
    'runnerEnv.createVar': ['POST', '/api/runners/:runnerId/env-vars'],
    'runnerEnv.updateVar': ['PUT', '/api/runners/:runnerId/env-vars/:name'],
    'runnerEnv.removeVar': ['DELETE', '/api/runners/:runnerId/env-vars/:name'],
    'runnerEnv.createSecret': ['POST', '/api/runners/:runnerId/env-secrets'],
    'runnerEnv.updateSecret': ['PUT', '/api/runners/:runnerId/env-secrets/:name'],
    'runnerEnv.removeSecret': ['DELETE', '/api/runners/:runnerId/env-secrets/:name'],
    'runnerSetupScript.get': ['GET', '/api/runners/:runnerId/setup-script'],
    'runnerSetupScript.put': ['PUT', '/api/runners/:runnerId/setup-script'],
    'runnerSetupScript.versions': ['GET', '/api/runners/:runnerId/setup-script/versions'],
    'runnerSetupScript.version': ['GET', '/api/runners/:runnerId/setup-script/versions/:version'],
    'runnerSetupTests.create': ['POST', '/api/runners/:runnerId/setup-tests'],
    'runnerSetupTests.latest': ['GET', '/api/runners/:runnerId/setup-tests/latest'],
  } as const;

  it('registers the runner routes with their methods and paths', () => {
    for (const [key, [method, path]] of Object.entries(want)) {
      expect([flat[key]?.method, flat[key]?.path], key).toEqual([method, path]);
    }
  });

  it('a runner network profile is saved by name', () => {
    const route = flat['runners.networkProfile'];
    expect([route?.method, route?.path]).toEqual(['PUT', '/api/runners/:runnerId/network-profiles/:profile']);
    const params = routes.runners.networkProfile.params;
    for (const profile of NetworkProfile.options) {
      expect(params.safeParse({ runnerId: P, profile }).success).toBe(true);
    }
    for (const profile of ['post-run', '']) expect(params.safeParse({ runnerId: P, profile }).success).toBe(false);
    expect(routes.runners.networkProfile.body).toBe(PutRunnerNetworkAccessRequest);
    expect(routes.runners.networkProfile.response).toBe(RunnerDto);
    expect('networkAccess' in routes.runners).toBe(false);
  });

  it('validates the env name and the setup version in the path', () => {
    expect(routes.runnerEnv.updateVar.params.safeParse({ runnerId: P, name: 'DB_HOST' }).success).toBe(true);
    expect(routes.runnerEnv.updateVar.params.safeParse({ runnerId: P, name: '../x' }).success).toBe(false);
    expect(routes.runnerEnv.removeSecret.params.safeParse({ runnerId: P, name: 'PATH' }).success).toBe(false);
    expect(routes.runnerSetupScript.version.params.safeParse({ runnerId: P, version: '3' }).success).toBe(true);
    expect(routes.runnerSetupScript.version.params.safeParse({ runnerId: P, version: '0' }).success).toBe(false);
  });
});

describe('blocked sites route', () => {
  it('is a paged GET blocked-sites on the run, with project run:read', () => {
    const route = flattenRoutes(routes)['runs.blockedSites'];
    expect([route?.method, route?.path]).toEqual(['GET', '/api/runs/:runId/blocked-sites']);
    expect(routes.runs.blockedSites.query.safeParse({ page: '2' }).success).toBe(true);
    expect(routeAccess['runs.blockedSites']).toEqual({ scope: 'project', permission: 'run:read', param: 'runId' });
  });
});

describe('keep session route', () => {
  it('is POST session-extensions on the run, with project run:update', () => {
    const route = flattenRoutes(routes)['runs.extendSession'];
    expect([route?.method, route?.path]).toEqual(['POST', '/api/runs/:runId/session-extensions']);
    expect(routeAccess['runs.extendSession']).toEqual({ scope: 'project', permission: 'run:update', param: 'runId' });
  });
});
