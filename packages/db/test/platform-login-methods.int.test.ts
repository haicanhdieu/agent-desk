import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPgAt } from './helpers/pg';

type Old = Awaited<ReturnType<typeof startPgAt>>;

let old: Old;
let app: pg.Client;
let owner: pg.Client;

const insert = (pluginId: string, slug: string, name: string) =>
  app.query(
    `insert into platform_login_methods (plugin_id, slug, name, config) values ($1, $2, $3, '{"clientId":"c"}'::jsonb)`,
    [pluginId, slug, name],
  );

beforeAll(async () => {
  old = await startPgAt('0072_account_tokens_cleared');
  const seed = new pg.Client({ connectionString: old.ownerUrl });
  await seed.connect();
  await seed.query(`insert into "user" (id, name, email, handle) values ('u-lm', 'L', 'lm@example.com', 'lm')`);
  await seed.query(
    `insert into account (id, account_id, provider_id, user_id, password, updated_at)
     values ('a-lm', 'gh-1', 'github', 'u-lm', 'hash', now())`,
  );
  await seed.query(
    `insert into platform_audit_log (actor_user_id, action, target_type, target_id) values ('u-lm', 'seed', 'x', 'y')`,
  );
  await seed.end();
  await old.migrateRest();
  app = new pg.Client({ connectionString: old.appUrl });
  owner = new pg.Client({ connectionString: old.ownerUrl });
  await app.connect();
  await owner.connect();
}, 180_000);

afterAll(async () => {
  await app?.end();
  await owner?.end();
  await old?.stop();
});

describe('platform_login_methods (migration 0073)', () => {
  it('applies over existing user, account and platform_audit_log rows', async () => {
    const users = await owner.query(`select 1 from "user" where id = 'u-lm'`);
    const audit = await owner.query(`select 1 from platform_audit_log where actor_user_id = 'u-lm'`);
    const table = await owner.query(`select 1 from platform_login_methods`);
    expect([users.rowCount, audit.rowCount, table.rowCount]).toEqual([1, 1, 0]);
  });

  it('rejects a slug that does not match the plugin id', async () => {
    await expect(insert('github', 'gitlab', 'Wrong')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('github', 'githubx', 'Wrong prefix')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('github', 'Github', 'Upper')).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts slug github for plugin github and github-staging', async () => {
    await insert('github', 'github', 'GitHub');
    await insert('github', 'github-staging', 'GitHub staging');
    const rows = await app.query<{ slug: string }>(`select slug from platform_login_methods order by slug`);
    expect(rows.rows.map((r) => r.slug)).toEqual(['github', 'github-staging']);
    await app.query(`delete from platform_login_methods`);
  });

  it('rejects duplicate slug and duplicate name ignoring case', async () => {
    await insert('github', 'github', 'GitHub');
    await expect(insert('github', 'github', 'Other')).rejects.toMatchObject({ code: '23505' });
    await expect(insert('github', 'github-two', 'GITHUB')).rejects.toMatchObject({ code: '23505' });
    await app.query(`delete from platform_login_methods`);
  });

  it('app role may select insert update delete', async () => {
    await insert('gitlab', 'gitlab', 'GitLab');
    await app.query(`update platform_login_methods set enabled = false, updated_by = 'admin-1' where slug = 'gitlab'`);
    const read = await app.query<{ enabled: boolean; updated_by: string }>(
      `select enabled, updated_by from platform_login_methods where slug = 'gitlab'`,
    );
    expect(read.rows).toEqual([{ enabled: false, updated_by: 'admin-1' }]);
    await app.query(`delete from platform_login_methods where slug = 'gitlab'`);
    const gone = await app.query(`select 1 from platform_login_methods`);
    expect(gone.rowCount).toBe(0);
  });

  it('existing account provider_id github rows are untouched', async () => {
    const rows = await owner.query<{ provider_id: string; password: string }>(
      `select provider_id, password from account where id = 'a-lm'`,
    );
    expect(rows.rows).toEqual([{ provider_id: 'github', password: 'hash' }]);
  });
});
