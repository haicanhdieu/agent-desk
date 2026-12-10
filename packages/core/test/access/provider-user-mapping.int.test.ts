import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, createDb, projects, providerUserMappings, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { findProviderUserMapping, loadRunAuthorSources, ownerCodeMapping } from '../../src';

let pgServer: TestPg;
let db: Db;
let admin: pg.Pool;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
  const u = new URL(pgServer.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
}, 180_000);
afterAll(async () => {
  await admin.end();
  await db.close();
  await pgServer.stop();
});

async function makeUser(name: string): Promise<{ id: string; name: string; email: string }> {
  const id = randomUUID();
  const email = `${name}-${id}@example.test`;
  await admin.query(`insert into "user" (id, name, email, handle) values ($1, $2, $3, $2)`, [id, name, email]);
  return { id, name, email };
}

async function makeConnection(orgId: string): Promise<string> {
  return withOrg(db, orgId, async (tx) => {
    const [owner] = await tx
      .insert(projects)
      .values({ orgId, name: `owner-${randomUUID()}`, repoPath: '' })
      .returning({ id: projects.id });
    const [c] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owner!.id,
        provider: 'fake',
        externalId: `fake-${randomUUID()}`,
        accountName: 'acme',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    return c!.id;
  });
}

async function addMapping(
  orgId: string,
  o: { connectionId: string; providerUserId: string; userId: string; label?: string; createdAt?: string },
): Promise<string> {
  return withOrg(db, orgId, async (tx) => {
    const [m] = await tx
      .insert(providerUserMappings)
      .values({
        orgId,
        connectionId: o.connectionId,
        providerUserId: o.providerUserId,
        label: o.label ?? o.providerUserId,
        userId: o.userId,
        createdBy: o.userId,
        ...(o.createdAt ? { createdAt: new Date(o.createdAt) } : {}),
      })
      .returning({ id: providerUserMappings.id });
    return m!.id;
  });
}

describe('findProviderUserMapping', () => {
  it('finds the mapping on its own connection', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const u = await makeUser('ann');
    const mappingId = await addMapping(orgId, { connectionId: conn, providerUserId: 'p-1', userId: u.id });
    expect(await withOrg(db, orgId, (tx) => findProviderUserMapping(tx, conn, 'p-1'))).toEqual({
      userId: u.id,
      mappingId,
    });
  });

  it('returns null for the same provider user id on another connection (BR-11)', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const other = await makeConnection(orgId);
    const u = await makeUser('bob');
    await addMapping(orgId, { connectionId: conn, providerUserId: 'p-1', userId: u.id });
    expect(await withOrg(db, orgId, (tx) => findProviderUserMapping(tx, other, 'p-1'))).toBeNull();
  });

  it('returns null when the connection belongs to another org (BR-17)', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const connA = await makeConnection(orgA);
    const u = await makeUser('cat');
    await addMapping(orgA, { connectionId: connA, providerUserId: 'p-1', userId: u.id });
    expect(await withOrg(db, orgB, (tx) => findProviderUserMapping(tx, connA, 'p-1'))).toBeNull();
  });

  it('returns null for an unknown provider user id', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    expect(await withOrg(db, orgId, (tx) => findProviderUserMapping(tx, conn, 'nobody'))).toBeNull();
  });
});

describe('ownerCodeMapping', () => {
  it('returns the oldest of three mappings, the same on repeat calls', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const u = await makeUser('dee');
    await addMapping(orgId, {
      connectionId: conn,
      providerUserId: 'new',
      label: 'newest',
      userId: u.id,
      createdAt: '2026-03-01T00:00:00Z',
    });
    await addMapping(orgId, {
      connectionId: conn,
      providerUserId: 'old',
      label: 'oldest',
      userId: u.id,
      createdAt: '2026-01-01T00:00:00Z',
    });
    await addMapping(orgId, {
      connectionId: conn,
      providerUserId: 'mid',
      label: 'middle',
      userId: u.id,
      createdAt: '2026-02-01T00:00:00Z',
    });
    for (let i = 0; i < 3; i++) {
      expect(await withOrg(db, orgId, (tx) => ownerCodeMapping(tx, u.id, conn))).toEqual({
        providerUserId: 'old',
        label: 'oldest',
      });
    }
  });

  it('breaks a created_at tie by id', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const u = await makeUser('eve');
    const at = '2026-01-01T00:00:00Z';
    const ids = new Map<string, string>();
    for (const p of ['a', 'b', 'c']) {
      ids.set(await addMapping(orgId, { connectionId: conn, providerUserId: p, userId: u.id, createdAt: at }), p);
    }
    const expected = ids.get([...ids.keys()].sort()[0]!);
    expect((await withOrg(db, orgId, (tx) => ownerCodeMapping(tx, u.id, conn)))?.providerUserId).toBe(expected);
  });

  it('ignores mappings on another connection and returns null with none', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const other = await makeConnection(orgId);
    const u = await makeUser('fay');
    await addMapping(orgId, { connectionId: other, providerUserId: 'x', userId: u.id });
    expect(await withOrg(db, orgId, (tx) => ownerCodeMapping(tx, u.id, conn))).toBeNull();
  });

  it('ignores another user mapped on the same connection', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const u = await makeUser('gus');
    const v = await makeUser('hal');
    await addMapping(orgId, { connectionId: conn, providerUserId: 'x', userId: v.id });
    expect(await withOrg(db, orgId, (tx) => ownerCodeMapping(tx, u.id, conn))).toBeNull();
  });
});

describe('loadRunAuthorSources', () => {
  it('returns the owner name and email and the mapping on the code connection', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const u = await makeUser('ivy');
    await addMapping(orgId, { connectionId: conn, providerUserId: 'p-9', label: 'ivy-login', userId: u.id });
    expect(
      await withOrg(db, orgId, (tx) => loadRunAuthorSources(tx, { ownerUserId: u.id, codeConnectionId: conn })),
    ).toEqual({
      mapping: { providerUserId: 'p-9', label: 'ivy-login' },
      user: { name: u.name, email: u.email },
    });
  });

  it('ignores a mapping on a different connection', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    const other = await makeConnection(orgId);
    const u = await makeUser('jon');
    await addMapping(orgId, { connectionId: other, providerUserId: 'p-9', userId: u.id });
    expect(
      await withOrg(db, orgId, (tx) => loadRunAuthorSources(tx, { ownerUserId: u.id, codeConnectionId: conn })),
    ).toEqual({ mapping: null, user: { name: u.name, email: u.email } });
  });

  it('returns user null when ownerUserId is null', async () => {
    const orgId = randomUUID();
    const conn = await makeConnection(orgId);
    expect(
      await withOrg(db, orgId, (tx) => loadRunAuthorSources(tx, { ownerUserId: null, codeConnectionId: conn })),
    ).toEqual({ mapping: null, user: null });
  });

  it('returns no mapping when there is no code connection', async () => {
    const orgId = randomUUID();
    const u = await makeUser('kim');
    expect(
      await withOrg(db, orgId, (tx) => loadRunAuthorSources(tx, { ownerUserId: u.id, codeConnectionId: null })),
    ).toEqual({ mapping: null, user: { name: u.name, email: u.email } });
  });
});
