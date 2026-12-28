import type { AccessDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { toAccess } from '../access/queries';
import { deskRightsOf, projectPaths } from './frame';

const P1 = ids.project.invoicerApi;
const P2 = ids.project.invoicerWeb;
const rights = (dto: AccessDto | undefined, projectId: string) => deskRightsOf(dto && toAccess(dto), projectId);
const both = { members: true, audit: true };
const neither = { members: false, audit: false };
const pick = (r: ReturnType<typeof deskRightsOf>) => ({ members: r.members, audit: r.audit });
const danger = (dto: AccessDto | undefined, projectId: string) => rights(dto, projectId).danger;

describe('deskRightsOf (BR-1, BR-26)', () => {
  it.each(['owner', 'admin', 'projectAdmin'] as const)('gives the %s Members and Audit log on P1', (role) => {
    expect(pick(rights(tenantAccessFixtures[role], P1))).toEqual(both);
  });

  it.each(['member', 'viewer', 'noRole'] as const)('gives a %s neither', (role) => {
    expect(pick(rights(tenantAccessFixtures[role], P1))).toEqual(neither);
  });

  it('gives nothing while the grants are not loaded', () => {
    expect(pick(rights(undefined, P1))).toEqual(neither);
  });

  it('gives an admin of P1 nothing on P2', () => {
    expect(pick(rights(tenantAccessFixtures.projectAdmin, P2))).toEqual(neither);
  });

  it('adds up an org viewer with an admin of P1: Members and Audit log on P1 only', () => {
    const viewer = tenantAccessFixtures.viewer;
    const admin = tenantAccessFixtures.projectAdmin;
    const dto: AccessDto = { ...viewer, assignments: [...viewer.assignments, ...admin.assignments] };
    expect(pick(rights(dto, P1))).toEqual(both);
    expect(pick(rights(dto, P2))).toEqual(neither);
  });
});

describe('deskRightsOf: project deletion needs an org-level grant', () => {
  it.each(['owner', 'admin'] as const)('lets the %s see Danger zone on P1', (role) => {
    expect(danger(tenantAccessFixtures[role], P1)).toBe(true);
  });

  it('does not let a project-level admin see Danger zone, even with agent:read on P1', () => {
    expect(rights(tenantAccessFixtures.projectAdmin, P1).agent).toBe(true);
    expect(danger(tenantAccessFixtures.projectAdmin, P1)).toBe(false);
  });

  it.each(['member', 'viewer', 'noRole', undefined] as const)('does not let %s see Danger zone', (role) => {
    expect(danger(role === undefined ? undefined : tenantAccessFixtures[role], P1)).toBe(false);
  });
});

describe('deskRightsOf: connections (BR-55)', () => {
  const conn = (dto: AccessDto | undefined, projectId: string) => rights(dto, projectId).connections;

  it.each(['owner', 'admin', 'projectAdmin'] as const)('gives the %s Connections on P1', (role) => {
    expect(conn(tenantAccessFixtures[role], P1)).toBe(true);
  });

  it.each(['member', 'viewer', 'noRole', undefined] as const)('gives %s no Connections', (role) => {
    expect(conn(role === undefined ? undefined : tenantAccessFixtures[role], P1)).toBe(false);
  });

  it('gives an admin of P1 nothing on P2', () => {
    expect(conn(tenantAccessFixtures.projectAdmin, P2)).toBe(false);
  });

  it('keeps agent:read apart from connection:read', () => {
    const agentOnly: AccessDto = {
      userId: ids.user.alice,
      platformAdmin: false,
      assignments: [
        {
          roleKey: 'custom',
          scope: { type: 'project', projectId: P1 },
          permissions: [{ permission: 'agent:read', condition: 'any' }],
        },
      ],
    };
    expect(rights(agentOnly, P1).agent).toBe(true);
    expect(conn(agentOnly, P1)).toBe(false);
  });
});

describe('projectPaths', () => {
  it('has the Connections page under desk', () => {
    expect(projectPaths('acme', P1).connections).toBe(`/o/acme/p/${P1}/desk/connections`);
  });

  it('gives each Desk destination its own address', () => {
    const paths = projectPaths('acme', P1);
    expect(paths.sources).toBe(`/o/acme/p/${P1}/desk/sources`);
    expect(paths.limits).toBe(`/o/acme/p/${P1}/desk/limits`);
    expect(paths.advance).toBe(`/o/acme/p/${P1}/desk/advance`);
  });

  it('has the Members and Audit log pages under desk', () => {
    const paths = projectPaths('acme', P1);
    expect(paths.members).toBe(`/o/acme/p/${P1}/desk/members`);
    expect(paths.audit).toBe(`/o/acme/p/${P1}/desk/audit`);
  });
});
