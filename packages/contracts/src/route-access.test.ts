import { describe, expect, it } from 'vitest';
import { flattenRoutes, isPlatformPermission, routeAccess, routes } from './index';
import type { RouteAccess, RouteKey } from './index';

const org = (permission: Extract<RouteAccess, { scope: 'org' }>['permission']): RouteAccess => ({
  scope: 'org',
  permission,
});
const project = (
  permission: Extract<RouteAccess, { scope: 'project' }>['permission'],
  param: Extract<RouteAccess, { scope: 'project' }>['param'] = 'projectId',
): RouteAccess => ({ scope: 'project', permission, param });
const admin = (...anyOf: Extract<RouteAccess, { scope: 'org-admin' }>['anyOf'][number][]): RouteAccess => ({
  scope: 'org-admin',
  anyOf,
});
const platform = (permission: Extract<RouteAccess, { scope: 'platform' }>['permission']): RouteAccess => ({
  scope: 'platform',
  permission,
});

const expected: Record<RouteKey, RouteAccess> = {
  'providers.list': { scope: 'user' },
  'projects.list': { scope: 'project-list', permission: 'project:read' },
  'projects.create': org('project:create'),
  'projects.get': project('project:read'),
  'projects.update': project('project:update'),
  'projects.remove': project('project:delete'),
  'projects.connection': project('project:read'),
  'projects.pollNow': project('run:create'),
  'projects.ignored': project('project:read'),
  'projects.events': project('run:read'),
  'pendingTriggers.runsCreate': project('run:create'),
  'agents.get': project('agent:read'),
  'agents.put': project('agent:update'),
  'agents.putCredential': project('secret:update', 'agentId'),
  'agents.models': project('agent:read', 'agentId'),
  'agents.list': project('agent:read'),
  'agents.create': project('agent:update'),
  'agents.update': project('agent:update', 'agentId'),
  'agents.remove': project('agent:update', 'agentId'),
  'agents.setDefault': project('agent:update', 'agentId'),
  'agents.test': project('agent:update', 'agentId'),
  'skills.list': project('skill:read'),
  'skills.get': project('skill:read'),
  'skills.put': project('skill:update'),
  'skills.remove': project('skill:delete'),
  'skills.links': project('skill:read'),
  'skills.createLinks': project('skill:update'),
  'rules.list': project('rule:read'),
  'rules.create': project('rule:create'),
  'rules.update': project('rule:update', 'ruleId'),
  'rules.promptPreview': project('rule:read'),
  'rules.remove': project('rule:delete', 'ruleId'),
  'rules.runNow': project('rule:update', 'ruleId'),
  'setupScript.get': project('setup:read'),
  'setupScript.put': project('setup:update'),
  'setupScript.versions': project('setup:read'),
  'setupScript.version': project('setup:read'),
  'setup.plugins': project('setup:read'),
  'projectEnv.list': project('setup:read'),
  'projectEnv.createVar': project('setup:update'),
  'projectEnv.updateVar': project('setup:update'),
  'projectEnv.removeVar': project('setup:update'),
  'projectEnv.createSecret': project('secret:update'),
  'projectEnv.updateSecret': project('secret:update'),
  'projectEnv.removeSecret': project('secret:update'),
  'setupTests.create': project('setup:test'),
  'setupTests.latest': project('setup:read'),
  'setupTests.end': project('setup:test', 'setupTestId'),
  'setupTests.events': project('setup:read', 'setupTestId'),
  'setupTests.terminal': project('terminal:attach', 'setupTestId'),
  'runners.list': project('setup:read'),
  'runners.create': project('setup:update'),
  'runners.get': project('setup:read', 'runnerId'),
  'runners.update': project('setup:update', 'runnerId'),
  'runners.size': project('project:update', 'runnerId'),
  'runners.networkProfile': project('setup:update', 'runnerId'),
  'runners.setDefault': project('setup:update', 'runnerId'),
  'runners.remove': project('setup:update', 'runnerId'),
  'runnerEnv.list': project('setup:read', 'runnerId'),
  'runnerEnv.createVar': project('setup:update', 'runnerId'),
  'runnerEnv.updateVar': project('setup:update', 'runnerId'),
  'runnerEnv.removeVar': project('setup:update', 'runnerId'),
  'runnerEnv.createSecret': project('secret:update', 'runnerId'),
  'runnerEnv.updateSecret': project('secret:update', 'runnerId'),
  'runnerEnv.removeSecret': project('secret:update', 'runnerId'),
  'runnerSetupScript.get': project('setup:read', 'runnerId'),
  'runnerSetupScript.put': project('setup:update', 'runnerId'),
  'runnerSetupScript.versions': project('setup:read', 'runnerId'),
  'runnerSetupScript.version': project('setup:read', 'runnerId'),
  'runnerSetupTests.create': project('setup:test', 'runnerId'),
  'runnerSetupTests.latest': project('setup:read', 'runnerId'),
  'tickets.prStates': project('run:read'),
  'runs.list': project('run:read'),
  'runs.stats': project('run:read'),
  'runs.byNumber': project('run:read'),
  'runs.get': project('run:read', 'runId'),
  'runs.log': project('run:read', 'runId'),
  'runs.blockedSites': project('run:read', 'runId'),
  'runs.cancel': project('run:cancel', 'runId'),
  'runs.finish': project('run:update', 'runId'),
  'runs.resume': project('run:update', 'runId'),
  'runs.stop': project('run:update', 'runId'),
  'runs.extendSession': project('run:update', 'runId'),
  'runs.closeSession': project('run:update', 'runId'),
  'runs.transcript': project('run:read', 'runId'),
  'runs.events': project('run:read', 'runId'),
  'runs.activity': project('run:read', 'runId'),
  'runs.terminal': project('terminal:attach', 'runId'),
  'auth.methods': { scope: 'public' },
  'me.access': { scope: 'self' },
  'me.platform': { scope: 'user' },
  'me.listInvitations': { scope: 'user' },
  'me.getInvitation': { scope: 'user' },
  'me.acceptInvitation': { scope: 'user' },
  'me.declineInvitation': { scope: 'user' },
  'roles.list': admin('assignment:read'),
  'projectMembers.list': project('assignment:read'),
  'projectMembers.add': project('assignment:create'),
  'projectMembers.setRole': project('assignment:create'),
  'projectMembers.remove': project('assignment:delete'),
  'projects.audit': project('project-audit:read'),
  'members.list': admin('member:read', 'assignment:create'),
  'assignments.list': admin('assignment:read'),
  'assignments.create': admin('assignment:create'),
  'assignments.remove': admin('assignment:delete'),
  'invitations.list': admin('member:read', 'assignment:read'),
  'invitations.create': admin('member:create', 'assignment:create'),
  'invitations.remove': admin('member:create', 'assignment:create'),
  'invitations.resend': admin('member:create', 'assignment:create'),
  'members.updateRole': org('member:update'),
  'members.remove': org('member:delete'),
  'orgs.update': org('org:update'),
  'audit.list': org('audit:read'),
  'orgs.checklist': org('project:create'),
  'platform.createOrg': platform('platform-org:create'),
  'platform.listOrgs': platform('platform-org:read'),
  'platform.getOrg': platform('platform-org:read'),
  'platform.listProjects': platform('platform-project:read'),
  'platform.listRoles': platform('platform-role:read'),
  'platform.listMembers': platform('platform-member:read'),
  'platform.listAssignments': platform('platform-assignment:read'),
  'platform.createAssignment': platform('platform-assignment:create'),
  'platform.removeAssignment': platform('platform-assignment:delete'),
  'platform.listInvitations': platform('platform-invitation:read'),
  'platform.createInvitation': platform('platform-invitation:create'),
  'platform.removeInvitation': platform('platform-invitation:delete'),
  'platform.resendInvitation': platform('platform-invitation:update'),
  'platform.listAdmins': platform('platform-admin:read'),
  'platform.grantAdmin': platform('platform-admin:create'),
  'platform.revokeAdmin': platform('platform-admin:delete'),
  'platform.updateOrg': platform('platform-org:update'),
  'platform.listAudit': platform('platform-audit:read'),
  'platform.suspendOrg': platform('platform-org:update'),
  'platform.reactivateOrg': platform('platform-org:update'),
  'resources.platformResourceAllocationsList': platform('platform-resource:read'),
  'resources.platformResourceAllocationsUpdate': platform('platform-resource:update'),
  'resources.platformResourcePool': platform('platform-resource:read'),
  'platformPromptTemplates.list': platform('platform-setting:read'),
  'platformPromptTemplates.create': platform('platform-setting:update'),
  'platformPromptTemplates.update': platform('platform-setting:update'),
  'platformPromptTemplates.remove': platform('platform-setting:update'),
  'platformPromptPreviews.create': platform('platform-setting:read'),
  'resources.orgResources': org('resource-allocation:read'),
  'resources.orgResourceAllocationsList': org('resource-allocation:read'),
  'resources.orgResourceAllocationsUpdate': org('resource-allocation:update'),
  'resources.projectResources': project('project:update'),
  'projectConnections.list': project('connection:read'),
  'projectConnections.connect': project('connection:create'),
  'projectConnections.requestsCreate': project('connection:create'),
  'projectConnections.requestsGet': project('connection:create'),
  'projectConnections.requestCompletionsCreate': project('connection:create'),
  'projectConnections.credentialUpdate': project('connection:create'),
  'projectConnections.remove': project('connection:create'),
  'projectConnections.webhookConfigurationGet': project('connection:create'),
  'projectConnections.webhookConfigurationReplace': project('connection:create'),
  'projectConnections.webhookCreate': project('connection:create'),
  'projectConnections.webhookRemove': project('connection:create'),
  'projectConnections.repos': project('connection:read'),
  'projectConnections.boards': project('connection:read'),
  'projectConnections.providerUsers': project('connection-user-mapping:create'),
  'projectConnections.userMappingsList': project('connection-user-mapping:read'),
  'projectConnections.userMappingsCreate': project('connection-user-mapping:create'),
  'projectConnections.userMappingsRemove': project('connection-user-mapping:delete'),
  'platformLoginPlugins.list': platform('platform-setting:read'),
  'platformLoginMethods.list': platform('platform-setting:read'),
  'platformLoginMethods.create': platform('platform-setting:update'),
  'platformLoginMethods.update': platform('platform-setting:update'),
  'platformLoginMethods.remove': platform('platform-setting:update'),
  'loginSetup.plugins': { scope: 'public' },
  'loginSetup.create': { scope: 'public' },
  'platformPlugins.list': platform('platform-setting:read'),
  'platformPlugins.update': platform('platform-setting:update'),
  'orgPlugins.list': org('plugin-setting:read'),
  'orgPlugins.update': org('plugin-setting:update'),
  'orgPlugins.available': org('project:create'),
  'projectPlugins.list': project('project:read'),
  'orgSecretPolicy.get': org('secret-policy:read'),
  'orgSecretPolicy.put': org('secret-policy:update'),
  'projectSecretPolicy.get': project('setup:read', 'projectId'),
};

const flat = flattenRoutes(routes);

describe('routeAccess', () => {
  it('matches the approved permission map for all 179 keys', () => {
    expect(Object.keys(expected)).toHaveLength(179);
    expect(routeAccess).toEqual(expected);
  });

  it('runs.activity is project run:read on the run id', () => {
    expect(routeAccess['runs.activity']).toEqual(project('run:read', 'runId'));
  });

  it('covers exactly the route table keys', () => {
    expect(Object.keys(routeAccess).sort()).toEqual(Object.keys(flat).sort());
  });

  it('uses platform scope exactly for /api/platform/ paths, with a platform permission', () => {
    for (const [key, access] of Object.entries(routeAccess)) {
      const isPlatformPath = flat[key]?.path.startsWith('/api/platform/') ?? false;
      expect(access.scope === 'platform', key).toBe(isPlatformPath);
      if (access.scope === 'platform') expect(isPlatformPermission(access.permission), key).toBe(true);
    }
  });

  it('uses org-admin only on /api/orgs/ paths, self only on me.access and user only on the other me.* keys and providers.list', () => {
    for (const [key, access] of Object.entries(routeAccess)) {
      if (access.scope === 'org-admin') expect(flat[key]?.path.startsWith('/api/orgs/'), key).toBe(true);
      expect(access.scope === 'self', key).toBe(key === 'me.access');
      expect(access.scope === 'user', key).toBe(
        (key.startsWith('me.') && key !== 'me.access') || key === 'providers.list',
      );
    }
  });

  it('every login route has a routeAccess entry', () => {
    const loginKeys = Object.keys(flat).filter((k) => /^(platformLogin|loginSetup)/.test(k));
    expect(loginKeys.sort()).toEqual([
      'loginSetup.create',
      'loginSetup.plugins',
      'platformLoginMethods.create',
      'platformLoginMethods.list',
      'platformLoginMethods.remove',
      'platformLoginMethods.update',
      'platformLoginPlugins.list',
    ]);
    for (const key of loginKeys) expect(routeAccess, key).toHaveProperty([key]);
  });

  it('loginSetup routes are public', () => {
    expect(routeAccess['loginSetup.plugins']).toEqual({ scope: 'public' });
    expect(routeAccess['loginSetup.create']).toEqual({ scope: 'public' });
    expect(routeAccess['auth.methods']).toEqual({ scope: 'public' });
  });

  it('providers.list is user scope and projectConnections.connect is project connection:create', () => {
    expect(routeAccess['providers.list']).toEqual({ scope: 'user' });
    expect(routeAccess['projectConnections.connect']).toEqual({
      scope: 'project',
      permission: 'connection:create',
      param: 'projectId',
    });
  });

  it('has no org connection route left', () => {
    expect(Object.keys(routeAccess).filter((k) => k.startsWith('connections.'))).toEqual([]);
  });

  it('names a project param that the path carries', () => {
    for (const [key, access] of Object.entries(routeAccess)) {
      if (access.scope === 'project') expect(flat[key]?.path, key).toContain(`:${access.param}`);
    }
  });
});
