import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProviderUsersResponse, UserMappingDto, UserMappingsPage } from '@agentdesk/contracts';
import { auditLog, connections, projects, providerUserMappings, withOrg } from '@agentdesk/db';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, removeMember, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

// Provider user mappings under the project: a project admin maps a stable provider user id to an org member, per
// connection. Access (ADR-0104): `connection-user-mapping:read|create|delete`, project level, admin and above.

let t: TestApp;
let store: FakeStore;

/** A connection and the project that owns it. */
interface Target {
  projectId: string;
  connectionId: string;
}

interface Cast {
  orgId: string;
  connectionId: string;
  projectId: string;
  /** The same shape as `connectionId`/`projectId`, for the request helpers. */
  target: Target;
  /** A second project of the same org with its own connection. */
  other: Target;
  owner: string;
  admin: string;
  member: string;
  viewer: string;
  /** Admin on the first project only. */
  projectAdmin: string;
  ids: { member: string; viewer: string; admin: string };
}

const base = (c: Target) => `/api/projects/${c.projectId}/connections/${c.connectionId}`;
const list = (who: string, c: Target, qs = '') =>
  t.app.inject({ method: 'GET', url: `${base(c)}/user-mappings${qs}`, headers: { cookie: who } });
const create = (who: string, c: Target, payload: object) =>
  t.app.inject({ method: 'POST', url: `${base(c)}/user-mappings`, headers: { cookie: who }, payload });
const remove = (who: string, c: Target, mappingId: string) =>
  t.app.inject({ method: 'DELETE', url: `${base(c)}/user-mappings/${mappingId}`, headers: { cookie: who } });
const providerUsers = (who: string, c: Target, qs = '') =>
  t.app.inject({ method: 'GET', url: `${base(c)}/provider-users${qs}`, headers: { cookie: who } });

const detailsOf = (body: string): { pointer: string; detail: string }[] =>
  (JSON.parse(body) as { errors?: { pointer: string; detail: string }[] }).errors ?? [];

async function buildCast(slug: string): Promise<Cast> {
  const org = await createOrg(t, slug, slug);
  const owner = await inviteAndLogin(t, org.id, `${slug}-o`, 'owner', { type: 'org' });
  const connectionId = await installFake(t, owner);
  const { projectId } = await makeProject(t, owner, connectionId);
  const otherConnectionId = await installFake(t, owner);
  const second = await makeProject(t, owner, otherConnectionId);
  const admin = await inviteAndLogin(t, org.id, `${slug}-a`, 'admin', { type: 'org' });
  const member = await inviteAndLogin(t, org.id, `${slug}-m`, 'member', { type: 'org' });
  const viewer = await inviteAndLogin(t, org.id, `${slug}-v`, 'viewer', { type: 'org' });
  const projectAdmin = await inviteAndLogin(t, org.id, `${slug}-p`, 'admin', {
    type: 'project',
    projectIds: [projectId],
  });
  return {
    orgId: org.id,
    connectionId,
    projectId,
    target: { projectId, connectionId },
    other: { projectId: second.projectId, connectionId: otherConnectionId },
    owner,
    admin,
    member,
    viewer,
    projectAdmin,
    ids: {
      member: await userIdOf(t, `${slug}-m`),
      viewer: await userIdOf(t, `${slug}-v`),
      admin: await userIdOf(t, `${slug}-a`),
    },
  };
}

async function mappingRows(orgId: string, connectionId: string) {
  return withOrg(t.db, orgId, (tx) =>
    tx.select().from(providerUserMappings).where(eq(providerUserMappings.connectionId, connectionId)),
  );
}

async function seedConnection(orgId: string): Promise<Target> {
  return withOrg(t.db, orgId, async (tx) => {
    const [owner] = await tx
      .insert(projects)
      .values({ orgId, name: `owner-${randomUUID()}`, repoPath: '' })
      .returning({ id: projects.id });
    const [row] = await tx
      .insert(connections)
      .values({
        orgId,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: randomUUID(),
        accountName: 'other',
        ownerProjectId: owner?.id ?? '',
      })
      .returning({ id: connections.id });
    return { projectId: owner?.id ?? '', connectionId: row?.id ?? '' };
  });
}

beforeAll(async () => {
  const stateDir = freshStateDir();
  store = new FakeStore(stateDir);
  process.env.FAKE_STATE_DIR = stateDir;
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir }, wideFakeRepos: true });
});
afterAll(async () => {
  await t.close();
});

describe('managing provider user mappings', () => {
  it('lists, creates with a server-set label, and deletes', async () => {
    const f = await buildCast('um-flow');
    const empty = expectContract(
      'projectConnections.userMappingsList',
      await list(f.owner, f.target),
    ) as UserMappingsPage;
    expect(empty.total).toBe(0);

    const res = await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member });
    expect(res.statusCode).toBe(201);
    const made = expectContract('projectConnections.userMappingsCreate', res) as UserMappingDto;
    expect(made).toMatchObject({
      connectionId: f.connectionId,
      providerUserId: 'fake-user-1',
      label: 'e2e-1',
      userId: f.ids.member,
      user: { handle: 'um-flow-m' },
    });

    const page = expectContract(
      'projectConnections.userMappingsList',
      await list(f.admin, f.target),
    ) as UserMappingsPage;
    expect(page.items.map((i) => i.id)).toEqual([made.id]);

    const gone = await remove(f.admin, f.target, made.id);
    expect(gone.statusCode).toBe(204);
    expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
  });

  it('refuses a label in the request body: the server reads it from the provider', async () => {
    const f = await buildCast('um-label');
    const res = await create(f.owner, f.target, {
      providerUserId: 'fake-user-1',
      userId: f.ids.member,
      label: 'spoofed',
    });
    expect(res.statusCode).toBe(400);
    expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
  });

  const routesUnderTest: Record<
    string,
    (who: string, c: Target, mappingId: string, f: Cast) => ReturnType<typeof list>
  > = {
    list: (who, c) => list(who, c),
    create: (who, c, _m, f) => create(who, c, { providerUserId: 'fake-user-2', userId: f.ids.viewer }),
    remove: (who, c, mappingId) => remove(who, c, mappingId),
    providerUsers: (who, c) => providerUsers(who, c),
  };

  it.each(Object.keys(routesUnderTest))(
    'BR-9: %s gives member and viewer 403 before any id lookup, a project admin 404 on another project, an org admin access',
    async (name) => {
      const call = routesUnderTest[name];
      if (!call) throw new Error(name);
      const f = await buildCast(`um-deny-${name.toLowerCase()}`);
      const made = (
        await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member })
      ).json<UserMappingDto>();
      // denied: 403 for a real and for an unknown connection id alike
      for (const who of [f.member, f.viewer]) {
        for (const target of [f.target, { projectId: f.projectId, connectionId: randomUUID() }]) {
          expect((await call(who, target, made.id, f)).statusCode, `${name} ${who.slice(0, 8)}`).toBe(403);
        }
      }
      // out of scope: the admin of P1 meets nothing in P2
      expect((await call(f.projectAdmin, f.other, made.id, f)).statusCode).toBe(404);
      // allowed: org admin and the project's own admin pass the guard
      for (const who of [f.admin, f.projectAdmin]) {
        const res = await call(who, f.target, made.id, f);
        expect([200, 201, 204], `${name} ${res.body}`).toContain(res.statusCode);
        if (name === 'remove') {
          // the first removal deleted the row; a second one is a plain 404, not a 403
          expect((await call(who, f.target, made.id, f)).statusCode).toBe(404);
          break;
        }
        if (name === 'create') await remove(f.owner, f.target, res.json<UserMappingDto>().id);
      }
      expect(await mappingRows(f.orgId, f.connectionId)).toHaveLength(name === 'remove' ? 0 : 1);
    },
  );

  it('BR-10: another org gets 404 on a project connection, and a mapping of another org or connection is 404', async () => {
    const a = await buildCast('um-iso-a');
    const b = await buildCast('um-iso-b');
    const made = (
      await create(a.owner, a.target, { providerUserId: 'fake-user-1', userId: a.ids.member })
    ).json<UserMappingDto>();
    // org B's owner on org A's project and connection
    expect((await list(b.owner, a.target)).statusCode).toBe(404);
    expect((await create(b.owner, a.target, { providerUserId: 'fake-user-2', userId: b.ids.member })).statusCode).toBe(
      404,
    );
    expect((await remove(b.owner, a.target, made.id)).statusCode).toBe(404);
    expect((await providerUsers(b.owner, a.target)).statusCode).toBe(404);
    // org A's mapping through org B's own connection
    expect((await remove(b.owner, b.target, made.id)).statusCode).toBe(404);
    // the mapping of one connection through another connection of the same org
    const other = await seedConnection(a.orgId);
    expect((await remove(a.owner, other, made.id)).statusCode).toBe(404);
    expect(await mappingRows(a.orgId, a.connectionId)).toHaveLength(1);
    // a connection that does not exist
    expect((await list(a.owner, { projectId: a.projectId, connectionId: randomUUID() })).statusCode).toBe(404);
  });

  it("BR-26: a mapping applies to its connection only; another project's connection is not reachable through this project", async () => {
    const f = await buildCast('um-scope');
    const made = (
      await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member })
    ).json<UserMappingDto>();
    // the other connection of the same org has no mapping, and this mapping is not removable through it
    const there = expectContract(
      'projectConnections.userMappingsList',
      await list(f.owner, f.other),
    ) as UserMappingsPage;
    expect(there.total).toBe(0);
    expect((await remove(f.owner, f.other, made.id)).statusCode).toBe(404);
    // a connection reached through the wrong project is a 404, not an empty list
    const crossed = { projectId: f.other.projectId, connectionId: f.connectionId };
    expect((await list(f.owner, crossed)).statusCode).toBe(404);
    expect((await create(f.owner, crossed, { providerUserId: 'fake-user-2', userId: f.ids.viewer })).statusCode).toBe(
      404,
    );
    expect((await providerUsers(f.owner, crossed)).statusCode).toBe(404);
    expect(await mappingRows(f.orgId, f.connectionId)).toHaveLength(1);
    expect(await mappingRows(f.orgId, f.other.connectionId)).toEqual([]);
  });

  it('a duplicate gives 409 already_mapped and keeps one row; two at once give one 201 and one 409', async () => {
    const f = await buildCast('um-dup');
    const first = await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member });
    expect(first.statusCode).toBe(201);
    const second = await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.viewer });
    expect(second.statusCode).toBe(409);
    expect(detailsOf(second.body)).toContainEqual({ pointer: '/providerUserId', detail: 'already_mapped' });
    expect(second.body).not.toContain(f.ids.member);
    expect(await mappingRows(f.orgId, f.connectionId)).toHaveLength(1);

    const race = await Promise.all([
      create(f.owner, f.target, { providerUserId: 'fake-user-2', userId: f.ids.member }),
      create(f.admin, f.target, { providerUserId: 'fake-user-2', userId: f.ids.viewer }),
    ]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await mappingRows(f.orgId, f.connectionId)).toHaveLength(2);
  });

  it('a non-member, an unknown user and a user who left the org all give the same 422 user_not_member', async () => {
    const f = await buildCast('um-nomember');
    const other = await buildCast('um-nomember-other');
    const payloads = [
      { providerUserId: 'fake-user-1', userId: other.ids.member },
      { providerUserId: 'fake-user-1', userId: randomUUID() },
    ];
    const bodies: string[] = [];
    for (const p of payloads) {
      const res = await create(f.owner, f.target, p);
      expect(res.statusCode).toBe(422);
      expect(detailsOf(res.body)).toContainEqual({ pointer: '/userId', detail: 'user_not_member' });
      bodies.push(JSON.stringify(detailsOf(res.body)));
    }
    expect(new Set(bodies).size).toBe(1);

    expect((await removeMember(t, f.owner, f.orgId, f.ids.viewer)).statusCode).toBe(204);
    const left = await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.viewer });
    expect(left.statusCode).toBe(422);
    expect(detailsOf(left.body)).toContainEqual({ pointer: '/userId', detail: 'user_not_member' });
    expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
  });

  it('a typed id the provider does not know as a person gives 422 provider_user_unmappable', async () => {
    const f = await buildCast('um-ghost');
    const res = await create(f.owner, f.target, { providerUserId: '987654321', userId: f.ids.member });
    expect(res.statusCode).toBe(422);
    expect(detailsOf(res.body)).toContainEqual({ pointer: '/providerUserId', detail: 'provider_user_unmappable' });
    expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
  });

  it('an unknown login gives 422 provider_user_not_found', async () => {
    const f = await buildCast('um-nologin');
    const res = await create(f.owner, f.target, { providerUserId: 'nobody-here', userId: f.ids.member });
    expect(res.statusCode).toBe(422);
    expect(detailsOf(res.body)).toContainEqual({ pointer: '/providerUserId', detail: 'provider_user_not_found' });
    expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
  });

  it('a refused credential gives 409 provider-reauthorization-required and an unavailable provider 503', async () => {
    const f = await buildCast('um-fail');
    try {
      await store.setDirectoryFailure('reauth');
      for (const res of [
        await providerUsers(f.owner, f.target),
        await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member }),
      ]) {
        expect(res.statusCode).toBe(409);
        expect(res.body).toContain('provider-reauthorization-required');
      }
      await store.setDirectoryFailure('unavailable');
      for (const res of [
        await providerUsers(f.owner, f.target),
        await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member }),
      ]) {
        expect(res.statusCode).toBe(503);
        expect(res.body).toContain('provider-unavailable');
      }
      expect(await mappingRows(f.orgId, f.connectionId)).toEqual([]);
    } finally {
      await store.setDirectoryFailure(null);
    }
  });

  it('provider-users lists people only, at most 50, and encodes a search with quotes and percent', async () => {
    const f = await buildCast('um-users');
    const original = await store.listMembers();
    try {
      const many = Array.from({ length: 60 }, (_, i) => ({
        providerUserId: `bulk-${i}`,
        login: `bulk-${i}`,
        displayName: `Bulk ${i}`,
        kind: 'user' as const,
      }));
      await store.setMembers([
        ...many,
        { providerUserId: 'odd-1', login: `o"neil%x`, displayName: 'Odd', kind: 'user' },
        { providerUserId: 'bot-1', login: 'a-bot', displayName: 'Bot', kind: 'bot' },
      ]);
      const all = expectContract(
        'projectConnections.providerUsers',
        await providerUsers(f.owner, f.target),
      ) as ProviderUsersResponse;
      expect(all.items).toHaveLength(50);
      expect(all.items.map((i) => i.login)).not.toContain('a-bot');
      const found = expectContract(
        'projectConnections.providerUsers',
        await providerUsers(f.admin, f.target, `?search=${encodeURIComponent('"neil%')}`),
      ) as ProviderUsersResponse;
      expect(found.items).toEqual([{ providerUserId: 'odd-1', login: `o"neil%x`, displayName: 'Odd' }]);
    } finally {
      await store.setMembers(original);
    }
  });

  it('BR-37: create and delete are in the project audit with actor, provider user id and mapped user, and no secret', async () => {
    const f = await buildCast('um-audit');
    const ownerId = await userIdOf(t, 'um-audit-o');
    const made = (
      await create(f.owner, f.target, { providerUserId: 'fake-user-1', userId: f.ids.member })
    ).json<UserMappingDto>();
    expect((await remove(f.owner, f.target, made.id)).statusCode).toBe(204);
    const rows = await withOrg(t.db, f.orgId, (tx) =>
      tx
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.orgId, f.orgId), eq(auditLog.actorUserId, ownerId))),
    );
    for (const action of ['connection.user_mapping_created', 'connection.user_mapping_deleted']) {
      const row = rows.find((r) => r.action === action);
      expect(row, action).toBeDefined();
      expect(row?.actorUserId).toBe(ownerId);
      expect(row?.projectIds).toEqual([f.projectId]);
      expect(row?.targetId).toBe(f.connectionId);
      expect(row?.payload).toMatchObject({ providerUserId: 'fake-user-1', userId: f.ids.member });
      expect(JSON.stringify(row)).not.toMatch(/secret|token|credential/i);
    }
  });
});

describe('account linking and OAuth connect are gone (BR-24)', () => {
  it('every linked-accounts route and the connect landing POST answer 404, even for an owner', async () => {
    const f = await buildCast('um-gone');
    const id = '00000000-0000-4000-8000-000000000000';
    const calls: [string, string][] = [
      ['GET', '/api/me/linked-accounts'],
      ['POST', '/api/me/linked-accounts/fake/start'],
      ['GET', '/api/me/linked-accounts/fake/callback?state=x&account=1'],
      ['POST', '/api/me/linked-accounts/fake/callback'],
      ['DELETE', `/api/me/linked-accounts/${id}`],
      ['POST', '/api/connections/fake/callback'],
    ];
    for (const [method, url] of calls) {
      const res = await t.app.inject({
        method: method as 'GET' | 'POST' | 'DELETE',
        url,
        headers: { cookie: f.owner },
        payload: method === 'POST' ? { state: 'x', params: {} } : undefined,
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
