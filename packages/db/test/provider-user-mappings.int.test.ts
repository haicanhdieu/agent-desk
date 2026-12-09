import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, createDb, projects, providerUserMappings, user, withOrg, type Db } from '../src';
import { makeProviderUserMapping, startPg, type TestPg } from './helpers/pg';
import { ORG_A, ORG_B, seedOrg, type SeededOrg } from './helpers/seed';

let pgx: TestPg;
let db: Db;
let a: SeededOrg;
let b: SeededOrg;

const failure = (promise: Promise<unknown>): Promise<{ code?: string; constraint?: string } | undefined> =>
  promise.then(
    () => undefined,
    (e: { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } }) => e.cause ?? e,
  );

const newUser = async (): Promise<string> => {
  const id = randomUUID();
  await db.orm.insert(user).values({ id, name: id, email: `${id}@x.io`, handle: id.slice(0, 8) });
  return id;
};

const newConnection = async (orgId: string): Promise<string> =>
  withOrg(db, orgId, async (tx) => {
    const [owner] = await tx
      .insert(projects)
      .values({ orgId, name: `owner-${randomUUID()}`, repoPath: '' })
      .returning({ id: projects.id });
    if (!owner) throw new Error('no owner project');
    const [row] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owner.id,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: `x-${randomUUID()}`,
        accountName: 'acct',
      })
      .returning({ id: connections.id });
    if (!row) throw new Error('no connection');
    return row.id;
  });

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  a = await seedOrg(pgx.ownerUrl, ORG_A, { externalId: 'acct-1', repoPath: 'dev/demo' });
  b = await seedOrg(pgx.ownerUrl, ORG_B, { externalId: 'acct-2', repoPath: 'dev/other' });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

describe('provider_user_mappings', () => {
  it('the factory writes a row through withOrg with defaults', async () => {
    const row = await makeProviderUserMapping(db, ORG_A, {
      connectionId: a.connectionId,
      providerUserId: 'p-defaults',
      userId: a.userId,
    });
    expect(row).toMatchObject({
      orgId: ORG_A,
      connectionId: a.connectionId,
      providerUserId: 'p-defaults',
      userId: a.userId,
      label: '',
    });
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("org B cannot read or delete org A's row (RLS)", async () => {
    const row = await makeProviderUserMapping(db, ORG_A, {
      connectionId: a.connectionId,
      providerUserId: 'p-leak',
      userId: a.userId,
    });
    const seenByB = await withOrg(db, ORG_B, (tx) =>
      tx.select().from(providerUserMappings).where(eq(providerUserMappings.id, row.id)),
    );
    expect(seenByB).toEqual([]);
    const deletedByB = await withOrg(db, ORG_B, (tx) =>
      tx.delete(providerUserMappings).where(eq(providerUserMappings.id, row.id)).returning(),
    );
    expect(deletedByB).toEqual([]);
    const bare = await db.pool.query('select 1 from provider_user_mappings');
    expect(bare.rows).toHaveLength(0);
    const seenByA = await withOrg(db, ORG_A, (tx) =>
      tx.select().from(providerUserMappings).where(eq(providerUserMappings.id, row.id)),
    );
    expect(seenByA).toHaveLength(1);
  });

  it('org B cannot insert a row for org A (42501)', async () => {
    const err = await failure(
      withOrg(db, ORG_B, (tx) =>
        tx.execute(
          sql`insert into provider_user_mappings (org_id, connection_id, provider_user_id, user_id, created_by)
              values (${ORG_A}, ${a.connectionId}, 'p-cross', ${a.userId}, 'u')`,
        ),
      ),
    );
    expect(err?.code).toBe('42501');
  });

  it('a duplicate (connection_id, provider_user_id) is refused, the same id on another connection is not', async () => {
    await makeProviderUserMapping(db, ORG_A, {
      connectionId: a.connectionId,
      providerUserId: 'p-dup',
      userId: a.userId,
    });
    const err = await failure(
      makeProviderUserMapping(db, ORG_A, { connectionId: a.connectionId, providerUserId: 'p-dup', userId: a.userId }),
    );
    expect(err?.code).toBe('23505');
    const other = await newConnection(ORG_A);
    await expect(
      makeProviderUserMapping(db, ORG_A, { connectionId: other, providerUserId: 'p-dup', userId: a.userId }),
    ).resolves.toMatchObject({ providerUserId: 'p-dup' });
  });

  it('refuses an empty and a 256-char provider user id, accepts 255 chars', async () => {
    const empty = await failure(
      makeProviderUserMapping(db, ORG_A, { connectionId: a.connectionId, providerUserId: '', userId: a.userId }),
    );
    expect(empty?.code).toBe('23514');
    const long = await failure(
      makeProviderUserMapping(db, ORG_A, {
        connectionId: a.connectionId,
        providerUserId: 'x'.repeat(256),
        userId: a.userId,
      }),
    );
    expect(long?.code).toBe('23514');
    await expect(
      makeProviderUserMapping(db, ORG_A, {
        connectionId: a.connectionId,
        providerUserId: 'y'.repeat(255),
        userId: a.userId,
      }),
    ).resolves.toBeDefined();
  });

  it('UPDATE is denied to the app role (rows are never edited)', async () => {
    const row = await makeProviderUserMapping(db, ORG_A, {
      connectionId: a.connectionId,
      providerUserId: 'p-update',
      userId: a.userId,
    });
    const err = await failure(
      withOrg(db, ORG_A, (tx) =>
        tx.update(providerUserMappings).set({ label: 'changed' }).where(eq(providerUserMappings.id, row.id)),
      ),
    );
    expect(err?.code).toBe('42501');
  });

  it('the app role holds SELECT, INSERT and DELETE only, and RLS is forced', async () => {
    const grants = await db.pool.query<{ p: string }>(
      `select privilege_type as p from information_schema.role_table_grants
       where table_name = 'provider_user_mappings' and grantee = current_user order by 1`,
    );
    expect(grants.rows.map((r) => r.p)).toEqual(['DELETE', 'INSERT', 'SELECT']);
    const flags = await db.pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `select relrowsecurity, relforcerowsecurity from pg_class where relname = 'provider_user_mappings'`,
    );
    expect(flags.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('deleting the connection cascades its mappings', async () => {
    const connectionId = await newConnection(ORG_A);
    const row = await makeProviderUserMapping(db, ORG_A, { connectionId, providerUserId: 'p-conn', userId: a.userId });
    await withOrg(db, ORG_A, (tx) => tx.delete(connections).where(eq(connections.id, connectionId)));
    const rows = await withOrg(db, ORG_A, (tx) =>
      tx.select().from(providerUserMappings).where(eq(providerUserMappings.id, row.id)),
    );
    expect(rows).toEqual([]);
  });

  it('deleting the user cascades their mappings', async () => {
    const userId = await newUser();
    const row = await makeProviderUserMapping(db, ORG_A, {
      connectionId: a.connectionId,
      providerUserId: 'p-user',
      userId,
    });
    await db.orm.delete(user).where(eq(user.id, userId));
    const rows = await withOrg(db, ORG_A, (tx) =>
      tx.select().from(providerUserMappings).where(eq(providerUserMappings.id, row.id)),
    );
    expect(rows).toEqual([]);
  });

  it('inbound_events keeps the event author id and the mapped user, both null by default', async () => {
    const rows = await withOrg(db, ORG_A, async (tx) => {
      await tx.execute(
        sql`insert into inbound_events (org_id, provider, channel, delivery_id, outcome, author_external_id, mapped_user_id)
            values (${ORG_A}, 'fake', 'webhook', 'd-author', 'accepted', 'ext-1', ${a.userId})`,
      );
      await tx.execute(
        sql`insert into inbound_events (org_id, provider, channel, delivery_id, outcome)
            values (${ORG_A}, 'fake', 'webhook', 'd-noauthor', 'ignored_owner_unlinked')`,
      );
      return (
        await tx.execute<{ delivery_id: string; author_external_id: string | null; mapped_user_id: string | null }>(
          sql`select delivery_id, author_external_id, mapped_user_id from inbound_events
              where delivery_id in ('d-author', 'd-noauthor') order by delivery_id`,
        )
      ).rows;
    });
    expect(rows).toEqual([
      { delivery_id: 'd-author', author_external_id: 'ext-1', mapped_user_id: a.userId },
      { delivery_id: 'd-noauthor', author_external_id: null, mapped_user_id: null },
    ]);
  });

  it('org B has no access to the mappings of org A through its own seeded rows', async () => {
    await makeProviderUserMapping(db, ORG_B, {
      connectionId: b.connectionId,
      providerUserId: 'p-b',
      userId: b.userId,
    });
    const asB = await withOrg(db, ORG_B, (tx) => tx.select().from(providerUserMappings));
    expect(asB.every((r) => r.orgId === ORG_B)).toBe(true);
    expect(asB.map((r) => r.providerUserId)).toContain('p-b');
  });
});

describe('provider_user_mappings under a project', () => {
  it("mappings of another project's connection are not visible under withOrg plus the project filter", async () => {
    const owned = async (): Promise<{ projectId: string; connectionId: string }> =>
      withOrg(db, ORG_A, async (tx) => {
        const [project] = await tx
          .insert(projects)
          .values({ orgId: ORG_A, name: `p-${randomUUID()}`, repoPath: '' })
          .returning({ id: projects.id });
        if (!project) throw new Error('no project');
        const [row] = await tx
          .insert(connections)
          .values({
            orgId: ORG_A,
            ownerProjectId: project.id,
            provider: 'fake',
            capabilities: { code: true, board: true },
            externalId: `x-${randomUUID()}`,
            accountName: 'acct',
          })
          .returning({ id: connections.id });
        if (!row) throw new Error('no connection');
        return { projectId: project.id, connectionId: row.id };
      });
    const p1 = await owned();
    const p2 = await owned();
    const mine = await makeProviderUserMapping(db, ORG_A, {
      connectionId: p1.connectionId,
      providerUserId: 'p-scope',
      userId: a.userId,
    });
    const theirs = await makeProviderUserMapping(db, ORG_A, {
      connectionId: p2.connectionId,
      providerUserId: 'p-scope',
      userId: a.userId,
    });

    const visibleTo = (projectId: string) =>
      withOrg(db, ORG_A, (tx) =>
        tx
          .select({ id: providerUserMappings.id })
          .from(providerUserMappings)
          .innerJoin(connections, eq(connections.id, providerUserMappings.connectionId))
          .where(eq(connections.ownerProjectId, projectId)),
      );
    expect((await visibleTo(p1.projectId)).map((r) => r.id)).toEqual([mine.id]);
    expect((await visibleTo(p2.projectId)).map((r) => r.id)).toEqual([theirs.id]);
  });
});
