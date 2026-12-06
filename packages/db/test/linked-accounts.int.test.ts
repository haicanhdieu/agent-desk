import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { linkedAccounts, user } from '../src/schema';
import { startPg, type TestPg } from './helpers/pg';

describe('linked_accounts table', () => {
  let env: TestPg;
  let pool: pg.Pool;
  const db = () => drizzle(pool);

  const newUser = async (): Promise<string> => {
    const id = randomUUID();
    await db()
      .insert(user)
      .values({ id, name: id, email: `${id}@x.io`, handle: id.slice(0, 8) });
    return id;
  };

  beforeAll(async () => {
    env = await startPg();
    // The app role: DML only, the way the api and worker connect.
    pool = new pg.Pool({ connectionString: env.appUrl, max: 2 });
    // Stopping the container ends idle clients with 57P01; without a listener that is an unhandled error.
    pool.on('error', () => undefined);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await env?.stop();
  });

  it('two rows for one user at one provider insert', async () => {
    const userId = await newUser();
    await db()
      .insert(linkedAccounts)
      .values([
        { userId, provider: 'github', externalId: 'e-1', login: 'first' },
        { userId, provider: 'github', externalId: 'e-2', login: 'second' },
      ]);
    const rows = await db().select().from(linkedAccounts).where(eq(linkedAccounts.userId, userId));
    expect(rows.map((r) => r.login).sort()).toEqual(['first', 'second']);
    expect(rows.every((r) => r.linkedAt instanceof Date)).toBe(true);
  });

  it('a duplicate (provider, external_id) is refused', async () => {
    const a = await newUser();
    const b = await newUser();
    await db().insert(linkedAccounts).values({ userId: a, provider: 'gitlab', externalId: 'dup', login: 'a' });
    const err = await db()
      .insert(linkedAccounts)
      .values({ userId: b, provider: 'gitlab', externalId: 'dup', login: 'b' })
      .then(
        () => undefined,
        (e: { cause?: { code?: string; constraint?: string } }) => e.cause,
      );
    expect(err?.code).toBe('23505');
    expect(err?.constraint).toBe('linked_accounts_provider_external_id_key');
  });

  it('deleting the user cascades', async () => {
    const userId = await newUser();
    await db().insert(linkedAccounts).values({ userId, provider: 'fake', externalId: 'gone', login: 'gone' });
    await db().delete(user).where(eq(user.id, userId));
    const rows = await db().select().from(linkedAccounts).where(eq(linkedAccounts.userId, userId));
    expect(rows).toEqual([]);
  });

  it('the app role may select, insert and delete but not update (rows are never edited)', async () => {
    const grants = await pool.query<{ p: string }>(
      `select privilege_type as p from information_schema.role_table_grants
       where table_name = 'linked_accounts' and grantee = current_user order by 1`,
    );
    expect(grants.rows.map((r) => r.p)).toEqual(['DELETE', 'INSERT', 'SELECT']);
  });
});
