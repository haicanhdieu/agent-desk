import { describe, expect, it } from 'vitest';
import {
  OWNABLE_PERMISSIONS,
  PERMISSION_LEVEL,
  Permission,
  can,
  flattenRoutes,
  holdsAnywhere,
  isPlatformPermission,
  routeAccess,
  routes,
  type Access,
  type GrantLine,
  type PermissionCondition,
  type RouteAccess,
  type RouteKey,
} from './index';

// One written matrix (issue 216, ADR-0104): what each built-in role
// gets from every route at org scope. `any` is allowed, `own` is allowed on the caller's own runs only, `no` is 403.
// The role contents below are pinned to the seeded templates by packages/core/test/access/role-templates.int.test.ts,
// so a seed change, a route permission change or a matrix change that widens access fails one of the two tests.

type Result = 'any' | 'own' | 'no';
type Row = readonly [owner: Result, admin: Result, member: Result, viewer: Result];

const TENANT = Permission.options.filter((p) => !p.startsWith('platform-'));
const line = (permission: Permission, condition: PermissionCondition = 'any'): GrantLine => ({ permission, condition });

const ROLES = {
  owner: TENANT.map((p) => line(p)),
  admin: TENANT.filter((p) => p !== 'org:delete' && p !== 'secret-policy:update').map((p) => line(p)),
  member: [
    ...(['project:read', 'run:read', 'run:create'] as const).map((p) => line(p)),
    ...OWNABLE_PERMISSIONS.map((p) => line(p, 'own')),
  ],
  viewer: [line('project:read'), line('run:read')],
};
const ROLE_KEYS = ['owner', 'admin', 'member', 'viewer'] as const;

const accessOf = (key: (typeof ROLE_KEYS)[number]): Access => ({
  userId: 'u1',
  grants: [{ roleId: key, roleKey: key, scope: { type: 'org' }, lines: ROLES[key] }],
});

/** What the guard decides for a caller whose only assignment is `access`, whatever the target (own lines apply to own runs only). */
function resultOf(entry: RouteAccess, access: Access): Result {
  switch (entry.scope) {
    case 'self':
    case 'user':
    case 'public':
      return 'any';
    case 'platform':
      return 'no';
    case 'org-admin':
      return entry.anyOf.some((p) => holdsAnywhere(access, p)) ? 'any' : 'no';
    case 'org':
      return can(access, entry.permission) ? 'any' : 'no';
    case 'project':
    case 'project-list': {
      if (can(access, entry.permission, { projectId: 'p1' })) return 'any';
      return holdsAnywhere(access, entry.permission) ? 'own' : 'no';
    }
  }
}

const ALL: Row = ['any', 'any', 'any', 'any'];
const ADMINS: Row = ['any', 'any', 'no', 'no'];
const OWNER_ONLY: Row = ['any', 'no', 'no', 'no'];
const NOBODY: Row = ['no', 'no', 'no', 'no'];
const MEMBER_PLUS: Row = ['any', 'any', 'any', 'no'];
const OWN_RUN: Row = ['any', 'any', 'own', 'no'];

const MATRIX: Record<RouteKey, Row> = {
  'providers.list': ALL,
  'projects.list': ALL,
  'projects.create': ADMINS,
  'projects.get': ALL,
  'projects.update': ADMINS,
  'projects.remove': ADMINS,
  'projects.connection': ALL,
  'projects.pollNow': MEMBER_PLUS,
  'projects.ignored': ALL,
  'projects.events': ALL,
  'pendingTriggers.runsCreate': MEMBER_PLUS,
  // Desk configuration: admin and owner only (issue 216, option 1)
  'agents.list': ADMINS,
  'agents.create': ADMINS,
  'agents.update': ADMINS,
  'agents.remove': ADMINS,
  'agents.setDefault': ADMINS,
  'agents.test': ADMINS,
  'agents.get': ADMINS,
  'agents.put': ADMINS,
  'agents.putCredential': ADMINS,
  'agents.models': ADMINS,
  'skills.list': ADMINS,
  'skills.get': ADMINS,
  'skills.put': ADMINS,
  'skills.remove': ADMINS,
  'skills.links': ADMINS,
  'skills.createLinks': ADMINS,
  'rules.list': ADMINS,
  'rules.create': ADMINS,
  'rules.update': ADMINS,
  'rules.promptPreview': ADMINS,
  'rules.remove': ADMINS,
  'rules.runNow': ADMINS,
  'setupScript.get': ADMINS,
  'setupScript.put': ADMINS,
  'setupScript.versions': ADMINS,
  'setupScript.version': ADMINS,
  'setup.plugins': ADMINS,
  'projectEnv.list': ADMINS,
  'projectEnv.createVar': ADMINS,
  'projectEnv.updateVar': ADMINS,
  'projectEnv.removeVar': ADMINS,
  'projectEnv.createSecret': ADMINS,
  'projectEnv.updateSecret': ADMINS,
  'projectEnv.removeSecret': ADMINS,
  'setupTests.create': ADMINS,
  'setupTests.latest': ADMINS,
  'setupTests.end': ADMINS,
  'setupTests.events': ADMINS,
  // terminal:attach is `own` for a member, but a member starts no setup test, so the socket stays closed to them
  'setupTests.terminal': ['any', 'any', 'own', 'no'],
  'runners.list': ADMINS,
  'runners.create': ADMINS,
  'runners.get': ADMINS,
  'runners.update': ADMINS,
  'runners.size': ADMINS,
  'runners.networkProfile': ADMINS,
  'runners.setDefault': ADMINS,
  'runners.remove': ADMINS,
  'runnerEnv.list': ADMINS,
  'runnerEnv.createVar': ADMINS,
  'runnerEnv.updateVar': ADMINS,
  'runnerEnv.removeVar': ADMINS,
  'runnerEnv.createSecret': ADMINS,
  'runnerEnv.updateSecret': ADMINS,
  'runnerEnv.removeSecret': ADMINS,
  'runnerSetupScript.get': ADMINS,
  'runnerSetupScript.put': ADMINS,
  'runnerSetupScript.versions': ADMINS,
  'runnerSetupScript.version': ADMINS,
  'runnerSetupTests.create': ADMINS,
  'runnerSetupTests.latest': ADMINS,
  'tickets.prStates': ALL,
  'runs.list': ALL,
  'runs.stats': ALL,
  'runs.byNumber': ALL,
  'runs.get': ALL,
  'runs.log': ALL,
  'runs.blockedSites': ALL,
  'runs.cancel': OWN_RUN,
  'runs.finish': OWN_RUN,
  'runs.resume': OWN_RUN,
  'runs.stop': OWN_RUN,
  'runs.extendSession': OWN_RUN,
  'runs.closeSession': OWN_RUN,
  'runs.transcript': ALL,
  'runs.events': ALL,
  'runs.activity': ALL,
  'runs.terminal': OWN_RUN,
  'auth.methods': ALL,
  'me.access': ALL,
  'me.platform': ALL,
  'me.listInvitations': ALL,
  'me.getInvitation': ALL,
  'me.acceptInvitation': ALL,
  'me.declineInvitation': ALL,
  'roles.list': ADMINS,
  'projectMembers.list': ADMINS,
  'projectMembers.add': ADMINS,
  'projectMembers.setRole': ADMINS,
  'projectMembers.remove': ADMINS,
  'projects.audit': ADMINS,
  'members.list': ADMINS,
  'assignments.list': ADMINS,
  'assignments.create': ADMINS,
  'assignments.remove': ADMINS,
  'invitations.list': ADMINS,
  'invitations.create': ADMINS,
  'invitations.remove': ADMINS,
  'invitations.resend': ADMINS,
  'members.updateRole': ADMINS,
  'members.remove': ADMINS,
  'orgs.update': ADMINS,
  'audit.list': ADMINS,
  'orgs.checklist': ADMINS,
  'platform.createOrg': NOBODY,
  'platform.listOrgs': NOBODY,
  'platform.getOrg': NOBODY,
  'platform.listProjects': NOBODY,
  'platform.listRoles': NOBODY,
  'platform.listMembers': NOBODY,
  'platform.listAssignments': NOBODY,
  'platform.createAssignment': NOBODY,
  'platform.removeAssignment': NOBODY,
  'platform.listInvitations': NOBODY,
  'platform.createInvitation': NOBODY,
  'platform.removeInvitation': NOBODY,
  'platform.resendInvitation': NOBODY,
  'platform.listAdmins': NOBODY,
  'platform.grantAdmin': NOBODY,
  'platform.revokeAdmin': NOBODY,
  'platform.updateOrg': NOBODY,
  'platform.listAudit': NOBODY,
  'platform.suspendOrg': NOBODY,
  'platform.reactivateOrg': NOBODY,
  'resources.platformResourceAllocationsList': NOBODY,
  'resources.platformResourceAllocationsUpdate': NOBODY,
  'resources.platformResourcePool': NOBODY,
  'platformLoginPlugins.list': NOBODY,
  'platformLoginMethods.list': NOBODY,
  'platformLoginMethods.create': NOBODY,
  'platformLoginMethods.update': NOBODY,
  'platformLoginMethods.remove': NOBODY,
  'loginSetup.plugins': ALL,
  'loginSetup.create': ALL,
  'platformPromptTemplates.list': NOBODY,
  'platformPromptTemplates.create': NOBODY,
  'platformPromptTemplates.update': NOBODY,
  'platformPromptTemplates.remove': NOBODY,
  'platformPromptPreviews.create': NOBODY,
  'resources.orgResources': ADMINS,
  'resources.orgResourceAllocationsList': ADMINS,
  'resources.orgResourceAllocationsUpdate': ADMINS,
  'resources.projectResources': ADMINS,
  'projectConnections.list': ADMINS,
  'projectConnections.connect': ADMINS,
  'projectConnections.requestsCreate': ADMINS,
  'projectConnections.requestsGet': ADMINS,
  'projectConnections.requestCompletionsCreate': ADMINS,
  'projectConnections.credentialUpdate': ADMINS,
  'projectConnections.remove': ADMINS,
  'projectConnections.webhookConfigurationGet': ADMINS,
  'projectConnections.webhookConfigurationReplace': ADMINS,
  'projectConnections.webhookCreate': ADMINS,
  'projectConnections.webhookRemove': ADMINS,
  'projectConnections.repos': ADMINS,
  'projectConnections.boards': ADMINS,
  'projectConnections.providerUsers': ADMINS,
  'projectConnections.userMappingsList': ADMINS,
  'projectConnections.userMappingsCreate': ADMINS,
  'projectConnections.userMappingsRemove': ADMINS,
  'platformPlugins.list': NOBODY,
  'platformPlugins.update': NOBODY,
  'orgPlugins.list': ADMINS,
  'orgPlugins.update': ADMINS,
  'orgPlugins.available': ADMINS,
  'projectPlugins.list': ALL,
  'orgSecretPolicy.get': ADMINS,
  'orgSecretPolicy.put': OWNER_ONLY,
  'projectSecretPolicy.get': ADMINS,
};

describe('role matrix over routeAccess', () => {
  it('has a row for every route key and no other', () => {
    expect(Object.keys(MATRIX).sort()).toEqual(Object.keys(flattenRoutes(routes)).sort());
  });

  it.each(ROLE_KEYS.map((key, i) => [key, i] as const))('gives %s exactly the access the matrix lists', (key, i) => {
    const access = accessOf(key);
    const got = Object.fromEntries(
      (Object.keys(routeAccess) as RouteKey[]).map((k) => [k, resultOf(routeAccess[k], access)]),
    );
    const want = Object.fromEntries((Object.keys(MATRIX) as RouteKey[]).map((k) => [k, MATRIX[k][i]]));
    expect(got).toEqual(want);
  });

  it('resource-allocation:read and :update belong to owner and admin only and a project grant never yields them', () => {
    const permissions = ['resource-allocation:read', 'resource-allocation:update'] as const;
    for (const permission of permissions) {
      expect(PERMISSION_LEVEL[permission]).toBe('org');
      for (const key of ['owner', 'admin'] as const) expect(can(accessOf(key), permission), key).toBe(true);
      for (const key of ['member', 'viewer'] as const) expect(can(accessOf(key), permission), key).toBe(false);
      const projectAdmin: Access = {
        userId: 'u1',
        grants: [
          { roleId: 'admin', roleKey: 'admin', scope: { type: 'project', projectId: 'p1' }, lines: ROLES.admin },
        ],
      };
      expect(can(projectAdmin, permission, { projectId: 'p1' })).toBe(false);
      expect(holdsAnywhere(projectAdmin, permission)).toBe(false);
    }
  });

  it('plugin-setting:read and :update belong to owner and admin only and a project grant never yields them', () => {
    const permissions = ['plugin-setting:read', 'plugin-setting:update'] as const;
    for (const permission of permissions) {
      expect(PERMISSION_LEVEL[permission]).toBe('org');
      for (const key of ['owner', 'admin'] as const) expect(can(accessOf(key), permission), key).toBe(true);
      for (const key of ['member', 'viewer'] as const) {
        expect(can(accessOf(key), permission), key).toBe(false);
        expect(holdsAnywhere(accessOf(key), permission), key).toBe(false);
      }
      const projectAdmin: Access = {
        userId: 'u1',
        grants: [
          { roleId: 'admin', roleKey: 'admin', scope: { type: 'project', projectId: 'p1' }, lines: ROLES.admin },
        ],
      };
      expect(can(projectAdmin, permission, { projectId: 'p1' })).toBe(false);
      expect(holdsAnywhere(projectAdmin, permission)).toBe(false);
    }
  });

  it('secret-policy:read is held by owner and admin, secret-policy:update by owner only, both org level and never from a project grant', () => {
    expect(PERMISSION_LEVEL['secret-policy:read']).toBe('org');
    expect(PERMISSION_LEVEL['secret-policy:update']).toBe('org');
    for (const key of ['owner', 'admin'] as const) expect(can(accessOf(key), 'secret-policy:read'), key).toBe(true);
    expect(can(accessOf('owner'), 'secret-policy:update')).toBe(true);
    for (const key of ['admin', 'member', 'viewer'] as const) {
      expect(can(accessOf(key), 'secret-policy:update'), key).toBe(false);
    }
    for (const key of ['member', 'viewer'] as const) {
      expect(can(accessOf(key), 'secret-policy:read'), key).toBe(false);
      expect(holdsAnywhere(accessOf(key), 'secret-policy:read'), key).toBe(false);
    }
    const projectOwner: Access = {
      userId: 'u1',
      grants: [{ roleId: 'owner', roleKey: 'owner', scope: { type: 'project', projectId: 'p1' }, lines: ROLES.owner }],
    };
    for (const permission of ['secret-policy:read', 'secret-policy:update'] as const) {
      expect(can(projectOwner, permission, { projectId: 'p1' })).toBe(false);
      expect(holdsAnywhere(projectOwner, permission)).toBe(false);
    }
  });

  it('connection:read, connection:create and connection-user-mapping:* are project level, held by owner and admin only, and a project admin grant yields them on its project only', () => {
    const permissions = [
      'connection:read',
      'connection:create',
      'connection-user-mapping:read',
      'connection-user-mapping:create',
      'connection-user-mapping:delete',
    ] as const;
    for (const permission of permissions) {
      expect(PERMISSION_LEVEL[permission]).toBe('project');
      for (const key of ['owner', 'admin'] as const)
        expect(can(accessOf(key), permission, { projectId: 'p1' }), key).toBe(true);
      for (const key of ['member', 'viewer'] as const) {
        expect(can(accessOf(key), permission, { projectId: 'p1' }), key).toBe(false);
        expect(holdsAnywhere(accessOf(key), permission), key).toBe(false);
      }
      const projectAdmin: Access = {
        userId: 'u1',
        grants: [
          { roleId: 'admin', roleKey: 'admin', scope: { type: 'project', projectId: 'p1' }, lines: ROLES.admin },
        ],
      };
      expect(can(projectAdmin, permission, { projectId: 'p1' })).toBe(true);
      expect(can(projectAdmin, permission, { projectId: 'p2' })).toBe(false);
    }
  });

  it('keeps the platform resource permissions out of every org role', () => {
    for (const key of ROLE_KEYS) {
      const held = ROLES[key].map((l) => l.permission as string);
      expect(held).not.toContain('platform-resource:read');
      expect(held).not.toContain('platform-resource:update');
    }
    expect(Permission.options).toContain('platform-resource:read');
    expect(Permission.options).toContain('platform-resource:update');
  });

  it('keeps the platform setting permissions out of every org role and tags them platform level', () => {
    for (const key of ROLE_KEYS) {
      const held = ROLES[key].map((l) => l.permission as string);
      expect(held).not.toContain('platform-setting:read');
      expect(held).not.toContain('platform-setting:update');
    }
    expect(Permission.options).toContain('platform-setting:read');
    expect(Permission.options).toContain('platform-setting:update');
    expect(isPlatformPermission('platform-setting:read')).toBe(true);
    expect(isPlatformPermission('platform-setting:update')).toBe(true);
  });

  it('every new route has a routeAccess entry', () => {
    const keys = Object.keys(flattenRoutes(routes)).filter((k) => k.startsWith('resources.'));
    expect(keys.length).toBe(7);
    for (const k of keys) expect(routeAccess[k as RouteKey], k).toBeDefined();
  });

  it('gives member and viewer no Desk configuration route at all', () => {
    const desk = (Object.keys(routeAccess) as RouteKey[]).filter((k) =>
      /^(agents|skills|rules|setupScript|setup|setupTests)\./.test(k),
    );
    expect(desk.length).toBeGreaterThan(20);
    for (const key of ['member', 'viewer'] as const) {
      for (const k of desk.filter((d) => d !== 'setupTests.terminal')) {
        expect(resultOf(routeAccess[k], accessOf(key)), `${key} ${k}`).toBe('no');
      }
    }
  });
});
