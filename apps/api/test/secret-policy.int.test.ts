import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSecretPolicyDto, SecretPolicyDto } from '@agentdesk/contracts';
import { auditLog, orgSecretPolicies, withOrg } from '@agentdesk/db';
import { createTestApp, type TestApp } from './helpers/app';
import { acceptInvite, asPlatformAdmin, createOrg, inviteAndLogin, loginAs, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';
import { customRole, loginWithRole } from './helpers/project-env';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
});
afterAll(async () => {
  await t.close();
});

interface Cast {
  orgId: string;
  owner: string;
  ownerHandle: string;
  admin: string;
  p1admin: string;
  member: string;
  viewer: string;
  reader: string;
  orgUpdater: string;
  policyReader: string;
  editor: string;
  p1: string;
  p2: string;
}

async function buildCast(slug: string): Promise<Cast> {
  const org = await createOrg(t, `Org ${slug}`, slug);
  const ownerHandle = `${slug}-owner`;
  const owner = await inviteAndLogin(t, org.id, ownerHandle, 'owner', { type: 'org' });
  const connectionId = await installFake(t, owner);
  const p1 = (await makeProject(t, owner, connectionId)).projectId;
  const p2 = (await makeProject(t, owner, connectionId)).projectId;
  return {
    orgId: org.id,
    owner,
    ownerHandle,
    admin: await inviteAndLogin(t, org.id, `${slug}-admin`, 'admin', { type: 'org' }),
    p1admin: await inviteAndLogin(t, org.id, `${slug}-p1a`, 'admin', { type: 'project', projectIds: [p1] }),
    member: await inviteAndLogin(t, org.id, `${slug}-member`, 'member', { type: 'org' }),
    viewer: await inviteAndLogin(t, org.id, `${slug}-viewer`, 'viewer', { type: 'org' }),
    reader: await loginWithRole(t, org.id, `${slug}-rd`, await customRole(t, org.id, ['setup:read'])),
    orgUpdater: await loginWithRole(t, org.id, `${slug}-ou`, await customRole(t, org.id, ['org:update'])),
    policyReader: await loginWithRole(t, org.id, `${slug}-pr`, await customRole(t, org.id, ['secret-policy:read'])),
    editor: await loginWithRole(t, org.id, `${slug}-ed`, await customRole(t, org.id, ['setup:read', 'secret:update'])),
    p1,
    p2,
  };
}

/** Invites `handle` with the custom role granted on the given projects only (no org-level grant). */
async function loginWithRoleOnProjects(
  orgId: string,
  handle: string,
  roleId: string,
  projectIds: string[],
): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: `/api/platform/orgs/${orgId}/invitations`,
    headers: { cookie: await asPlatformAdmin(t) },
    payload: { email: `${handle}@dev.local`, roleId, scope: { type: 'project', projectIds } },
  });
  if (res.statusCode !== 201) throw new Error(`invite ${handle} answered ${res.statusCode}: ${res.body}`);
  const accepted = await acceptInvite(t, await loginAs(t, handle), res.json<{ id: string }>().id);
  if (accepted.statusCode !== 200) throw new Error(`accept ${handle} answered ${accepted.statusCode}`);
  return loginAs(t, handle);
}

const orgUrl = (orgId: string) => `/api/orgs/${orgId}/secret-policy`;
const projectUrl = (id: string) => `/api/projects/${id}/secret-policy`;
const get = (url: string, cookie: string) => t.app.inject({ method: 'GET', url, headers: { cookie } });
const put = (orgId: string, cookie: string, payload: object) =>
  t.app.inject({ method: 'PUT', url: orgUrl(orgId), headers: { cookie }, payload });

describe('org secret policy routes', () => {
  it('org GET answers allowed with null audit fields when no row exists, and PUT stores policy', async () => {
    const c = await buildCast('sp-org');
    const first = await get(orgUrl(c.orgId), c.owner);
    expect(expectContract('orgSecretPolicy.get', first)).toEqual({
      policy: 'allowed',
      updatedAt: null,
      updatedBy: null,
    } satisfies SecretPolicyDto);
    const res = await put(c.orgId, c.owner, { policy: 'owner_only' });
    expect(res.statusCode).toBe(200);
    const dto = expectContract('orgSecretPolicy.put', res) as SecretPolicyDto;
    expect(dto.policy).toBe('owner_only');
    expect(dto.updatedBy).toBe(await userIdOf(t, c.ownerHandle));
    expect(dto.updatedAt).not.toBeNull();
    expect(expectContract('orgSecretPolicy.get', await get(orgUrl(c.orgId), c.admin))).toEqual(dto);
    const rows = await withOrg(t.db, c.orgId, (tx) =>
      tx.select().from(orgSecretPolicies).where(eq(orgSecretPolicies.orgId, c.orgId)),
    );
    expect(rows.map((r) => r.exposedSecrets)).toEqual(['owner_only']);
  });

  it('an invalid policy is 400', async () => {
    const c = await buildCast('sp-bad');
    expect((await put(c.orgId, c.owner, { policy: 'nobody' })).statusCode).toBe(400);
    expect((await put(c.orgId, c.owner, { exposedSecrets: 'allowed' })).statusCode).toBe(400);
  });

  it('owner reads and writes, admin reads only, member and viewer get 403', async () => {
    const c = await buildCast('sp-roles');
    expect((await get(orgUrl(c.orgId), c.owner)).statusCode).toBe(200);
    expect((await get(orgUrl(c.orgId), c.admin)).statusCode).toBe(200);
    expect((await put(c.orgId, c.admin, { policy: 'forbidden' })).statusCode).toBe(403);
    for (const who of [c.member, c.viewer, c.p1admin]) {
      expect((await get(orgUrl(c.orgId), who)).statusCode).toBe(403);
      expect((await put(c.orgId, who, { policy: 'forbidden' })).statusCode).toBe(403);
    }
    expect((await get(orgUrl(c.orgId), c.owner)).json<SecretPolicyDto>().policy).toBe('allowed');
  });

  it('org:update alone gives no read; secret-policy:read alone reads but cannot write', async () => {
    const c = await buildCast('sp-custom');
    expect((await get(orgUrl(c.orgId), c.orgUpdater)).statusCode).toBe(403);
    expect((await get(orgUrl(c.orgId), c.policyReader)).statusCode).toBe(200);
    expect((await put(c.orgId, c.policyReader, { policy: 'forbidden' })).statusCode).toBe(403);
  });

  it('another org is 404 and its policy is untouched', async () => {
    const a = await buildCast('sp-xa');
    const b = await buildCast('sp-xb');
    await put(b.orgId, b.owner, { policy: 'forbidden' });
    expect((await get(orgUrl(b.orgId), a.owner)).statusCode).toBe(404);
    expect((await put(b.orgId, a.owner, { policy: 'allowed' })).statusCode).toBe(404);
    expect((await get(orgUrl(b.orgId), b.owner)).json<SecretPolicyDto>().policy).toBe('forbidden');
    expect((await get(orgUrl(a.orgId), a.owner)).json<SecretPolicyDto>().policy).toBe('allowed');
  });

  it('PUT writes one org.updated audit row for the org and a second PUT updates the same row', async () => {
    const c = await buildCast('sp-audit');
    await put(c.orgId, c.owner, { policy: 'forbidden' });
    await put(c.orgId, c.owner, { policy: 'allowed' });
    const rows = await withOrg(t.db, c.orgId, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.action, 'org.updated')),
    );
    const mine = rows.filter((r) => r.targetId === c.orgId);
    expect(mine).toHaveLength(2);
    expect(mine[0]?.payload).toMatchObject({
      from: { policy: 'allowed' },
      to: { policy: 'forbidden' },
      actorKind: 'member',
    });
    const stored = await withOrg(t.db, c.orgId, (tx) => tx.select().from(orgSecretPolicies));
    expect(stored).toHaveLength(1);
  });
});

describe('project secret policy route', () => {
  const canAdd = async (url: string, cookie: string): Promise<ProjectSecretPolicyDto> =>
    expectContract('projectSecretPolicy.get', await get(url, cookie)) as ProjectSecretPolicyDto;

  it('answers policy and canAddExposed for the caller under each policy, and a viewer is 403', async () => {
    const c = await buildCast('sp-proj');
    const url = projectUrl(c.p1);
    expect((await get(url, c.viewer)).statusCode).toBe(403);
    expect(await canAdd(url, c.owner)).toEqual({ policy: 'allowed', canAddExposed: true });
    expect(await canAdd(url, c.editor)).toEqual({ policy: 'allowed', canAddExposed: true });
    expect(await canAdd(url, c.reader)).toEqual({ policy: 'allowed', canAddExposed: false });
    await put(c.orgId, c.owner, { policy: 'owner_only' });
    expect(await canAdd(url, c.owner)).toEqual({ policy: 'owner_only', canAddExposed: true });
    expect(await canAdd(url, c.admin)).toEqual({ policy: 'owner_only', canAddExposed: false });
    expect(await canAdd(url, c.editor)).toEqual({ policy: 'owner_only', canAddExposed: false });
    expect(await canAdd(url, c.reader)).toEqual({ policy: 'owner_only', canAddExposed: false });
    await put(c.orgId, c.owner, { policy: 'forbidden' });
    expect(await canAdd(url, c.owner)).toEqual({ policy: 'forbidden', canAddExposed: false });
    expect(await canAdd(url, c.admin)).toEqual({ policy: 'forbidden', canAddExposed: false });
  });

  it('a project admin reads their project, and gets 404 on another or a missing one', async () => {
    const c = await buildCast('sp-scope');
    expect((await get(projectUrl(c.p1), c.p1admin)).statusCode).toBe(200);
    expect((await get(projectUrl(c.p2), c.p1admin)).statusCode).toBe(404);
    expect((await get(projectUrl('00000000-0000-4000-8000-000000000000'), c.owner)).statusCode).toBe(404);
  });

  it('a project editor without any org permission gets canAddExposed under each policy', async () => {
    const c = await buildCast('sp-pedit');
    const role = await customRole(t, c.orgId, ['setup:read', 'secret:update']);
    const projectEditor = await loginWithRoleOnProjects(c.orgId, `sp-pedit-pe-${Date.now()}`, role, [c.p1]);
    const url = projectUrl(c.p1);
    expect(await canAdd(url, projectEditor)).toEqual({ policy: 'allowed', canAddExposed: true });
    await put(c.orgId, c.owner, { policy: 'owner_only' });
    expect(await canAdd(url, projectEditor)).toEqual({ policy: 'owner_only', canAddExposed: false });
    await put(c.orgId, c.owner, { policy: 'forbidden' });
    expect(await canAdd(url, projectEditor)).toEqual({ policy: 'forbidden', canAddExposed: false });
    expect((await get(orgUrl(c.orgId), projectEditor)).statusCode).toBe(403);
    expect((await get(projectUrl(c.p2), projectEditor)).statusCode).toBe(404);
  });

  it('a member with no grant on the project gets 404', async () => {
    const c = await buildCast('sp-nogrant');
    const member = await inviteAndLogin(t, c.orgId, 'sp-nogrant-m', 'member', { type: 'project', projectIds: [c.p1] });
    // The member role has no setup:read, so the permission check (403) comes before project scope (404).
    expect((await get(projectUrl(c.p2), member)).statusCode).toBe(403);
    const role = await customRole(t, c.orgId, ['setup:read']);
    const reader = await loginWithRoleOnProjects(c.orgId, `sp-nogrant-rd-${Date.now()}`, role, [c.p1]);
    expect((await get(projectUrl(c.p2), reader)).statusCode).toBe(404);
    expect((await get(projectUrl(c.p1), reader)).statusCode).toBe(200);
  });

  it('a project of another org is 404', async () => {
    const a = await buildCast('sp-pxa');
    const b = await buildCast('sp-pxb');
    expect((await get(projectUrl(b.p1), a.owner)).statusCode).toBe(404);
  });
});
