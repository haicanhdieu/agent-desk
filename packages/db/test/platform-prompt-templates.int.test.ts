import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPg, startPgAt, type TestPg } from './helpers/pg';

let env: TestPg;
let app: pg.Client;
let owner: pg.Client;

beforeAll(async () => {
  env = await startPg();
  app = new pg.Client({ connectionString: env.appUrl });
  owner = new pg.Client({ connectionString: env.ownerUrl });
  await app.connect();
  await owner.connect();
}, 120_000);

afterAll(async () => {
  await app?.end();
  await owner?.end();
  await env?.stop();
});

describe('platform_prompt_templates (migration 0058)', () => {
  it('has no org_id column and row level security is off', async () => {
    const cols = await owner.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'platform_prompt_templates'`,
    );
    const names = cols.rows.map((c) => c.column_name);
    expect(names).toEqual(expect.arrayContaining(['id', 'purpose', 'template', 'updated_at', 'updated_by']));
    expect(names).not.toContain('org_id');
    const rls = await owner.query<{ relrowsecurity: boolean }>(
      `select relrowsecurity from pg_class where relname = 'platform_prompt_templates'`,
    );
    expect(rls.rows[0]?.relrowsecurity).toBe(false);
  });

  it('lets the app role select, insert, update and delete', async () => {
    await app.query(
      `insert into platform_prompt_templates (purpose, template, updated_by) values ('ticket-execution', 'a', 'admin-1')`,
    );
    const read = await app.query<{ template: string }>(`select template from platform_prompt_templates`);
    expect(read.rows.map((r) => r.template)).toEqual(['a']);
    await app.query(`update platform_prompt_templates set template = 'b' where purpose = 'ticket-execution'`);
    const after = await app.query<{ template: string }>(`select template from platform_prompt_templates`);
    expect(after.rows[0]?.template).toBe('b');
    await app.query(`delete from platform_prompt_templates where purpose = 'ticket-execution'`);
    const gone = await app.query(`select 1 from platform_prompt_templates`);
    expect(gone.rowCount).toBe(0);
  });

  it('accepts one row per purpose and refuses a second of either', async () => {
    const insert = (purpose: string) =>
      app.query(`insert into platform_prompt_templates (purpose, template, updated_by) values ($1, 'a', 'admin-1')`, [
        purpose,
      ]);
    await insert('ticket-execution');
    await insert('schedule-execution');
    await expect(insert('ticket-execution')).rejects.toMatchObject({ code: '23505' });
    await expect(insert('schedule-execution')).rejects.toMatchObject({ code: '23505' });
    await app.query(`delete from platform_prompt_templates`);
  });

  it('rejects an unknown purpose', async () => {
    await expect(
      app.query(`insert into platform_prompt_templates (purpose, template, updated_by) values ('x', 'a', 'admin-1')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('adds a nullable runs.prompt_template column', async () => {
    const col = await owner.query<{ is_nullable: string; data_type: string }>(
      `select is_nullable, data_type from information_schema.columns
       where table_name = 'runs' and column_name = 'prompt_template'`,
    );
    expect(col.rows[0]).toEqual({ is_nullable: 'YES', data_type: 'text' });
  });
});

describe('platform_prompt_templates schedule purpose (migration 0106) on an upgraded database', () => {
  it('keeps a saved ticket prompt through the migration', async () => {
    const old = await startPgAt('0105_run_blocked_sites_profiles');
    const client = new pg.Client({ connectionString: old.ownerUrl });
    const insert = (purpose: string, template: string) =>
      client.query(`insert into platform_prompt_templates (purpose, template, updated_by) values ($1, $2, 'admin-1')`, [
        purpose,
        template,
      ]);
    const ticketRows = async () => {
      const r = await client.query<{ id: string; template: string }>(
        `select id, template from platform_prompt_templates where purpose = 'ticket-execution'`,
      );
      return r.rows;
    };
    try {
      await client.connect();
      await insert('ticket-execution', 'kept');
      const before = await ticketRows();
      expect(before.map((r) => r.template)).toEqual(['kept']);
      await expect(insert('schedule-execution', 's')).rejects.toMatchObject({ code: '23514' });

      await old.migrateRest();

      expect(await ticketRows()).toEqual(before);
      await expect(insert('schedule-execution', 's')).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await client.end();
      await old.stop();
    }
  }, 180_000);
});
