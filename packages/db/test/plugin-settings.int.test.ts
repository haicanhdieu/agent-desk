import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPgAt } from './helpers/pg';
import { seedOrg, type SeededOrg } from './helpers/seed';

const MIGRATION_0075 = new URL('../migrations/0075_plugin_setting_permissions.sql', import.meta.url);
const PERMISSIONS = ['plugin-setting:read', 'plugin-setting:update'];

describe('plugin settings migrations (0074 to 0076) on an upgraded database', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const orgC = randomUUID();
  let old: Awaited<ReturnType<typeof startPgAt>>;
  let seededA: SeededOrg;

  async function run<T extends pg.QueryResultRow>(
    url: string,
    sql: string,
    params: unknown[] = [],
    orgId?: string,
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('begin');
      if (orgId) await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }
  const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = [], orgId?: string) =>
    run<T>(old.ownerUrl, sql, params, orgId);
  const app = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = [], orgId?: string) =>
    run<T>(old.appUrl, sql, params, orgId);

  /** The way 0026 copied the templates into an org: the organization, its roles, then role_permissions. */
  async function copyTemplates(orgId: string): Promise<void> {
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await owner(
      `insert into roles (org_id, key, name, built_in, template_id, assignable_scopes)
       select $1::uuid, t.key, t.name, true, t.id, t.assignable_scopes from role_templates t`,
      [orgId],
      orgId,
    );
    await owner(
      `insert into role_permissions (org_id, role_id, permission, condition)
       select $1::uuid, r.id, tp.permission, tp.condition
       from roles r join role_template_permissions tp on tp.template_id = r.template_id where r.org_id = $1::uuid`,
      [orgId],
      orgId,
    );
  }

  /** Permission lines per built-in role key of one org. */
  async function lines(orgId: string): Promise<Record<string, string[]>> {
    const rows = await owner<{ key: string; line: string }>(
      `select r.key, p.permission || '=' || p.condition as line from roles r
       join role_permissions p on p.role_id = r.id
       where r.org_id = $1 and p.permission = any($2) order by 1, 2`,
      [orgId, PERMISSIONS],
      orgId,
    );
    const out: Record<string, string[]> = {};
    for (const r of rows) (out[r.key] ??= []).push(r.line);
    return out;
  }

  const HELD = PERMISSIONS.map((p) => `${p}=any`);

  beforeAll(async () => {
    old = await startPgAt('0073_platform_login_methods');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgA]);
    seededA = await seedOrg(old.ownerUrl, orgA, { externalId: 'acct-ps-a', repoPath: 'dev/ps-a' });
    await copyTemplates(orgB);
    await copyTemplates(orgC);
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0074 applies over a populated database and leaves existing runs untouched', async () => {
    const runs = await owner<{ id: string }>(`select id from runs where id = $1`, [seededA.runId], orgA);
    const platform = await owner(`select 1 from platform_plugin_settings`);
    const orgRows = await owner(`select 1 from org_plugin_settings`, [], orgA);
    expect([runs.length, platform.length, orgRows.length]).toEqual([1, 0, 0]);
  });

  it('org A cannot read or write org B plugin settings', async () => {
    await app(
      `insert into org_plugin_settings (org_id, plugin_id, enabled) values ($1, 'github-scm', false)`,
      [orgB],
      orgB,
    );
    await app(
      `insert into org_plugin_settings (org_id, plugin_id, enabled) values ($1, 'jira-tracker', true)`,
      [orgA],
      orgA,
    );

    const seenByA = await app<{ org_id: string }>(`select org_id from org_plugin_settings`, [], orgA);
    expect(seenByA).toEqual([{ org_id: orgA }]);

    await expect(
      app(
        `insert into org_plugin_settings (org_id, plugin_id, enabled) values ($1, 'trello-tracker', true)`,
        [orgB],
        orgA,
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const updated = await app(`update org_plugin_settings set enabled = true where org_id = $1`, [orgB], orgA);
    expect(updated).toEqual([]);
    const removed = await app(`delete from org_plugin_settings where org_id = $1 returning 1`, [orgB], orgA);
    expect(removed).toEqual([]);
    const intact = await owner<{ enabled: boolean }>(
      `select enabled from org_plugin_settings where org_id = $1`,
      [orgB],
      orgB,
    );
    expect(intact).toEqual([{ enabled: false }]);
  });

  it('a query without an org context sees no org plugin settings', async () => {
    expect(await app(`select 1 from org_plugin_settings`)).toEqual([]);
  });

  it('org_plugin_settings is unique per org and plugin and rejects a plugin id that is not a provider id', async () => {
    await expect(
      app(
        `insert into org_plugin_settings (org_id, plugin_id, enabled) values ($1, 'jira-tracker', false)`,
        [orgA],
        orgA,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      app(`insert into org_plugin_settings (org_id, plugin_id, enabled) values ($1, 'Bad_Id', false)`, [orgA], orgA),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('platform_plugin_settings is read and written by the app role without an org, and checks the plugin id', async () => {
    await app(
      `insert into platform_plugin_settings (plugin_id, enabled, updated_by) values ('github-scm', false, 'admin-1')`,
    );
    await app(`update platform_plugin_settings set enabled = true where plugin_id = 'github-scm'`);
    expect(await app(`select plugin_id, enabled from platform_plugin_settings`)).toEqual([
      { plugin_id: 'github-scm', enabled: true },
    ]);
    await expect(
      app(`insert into platform_plugin_settings (plugin_id, enabled) values ('X', true)`),
    ).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      app(`insert into platform_plugin_settings (plugin_id, enabled) values ('github-scm', true)`),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('0075 gives owner and admin plugin-setting:read and update in every org and member and viewer nothing', async () => {
    for (const id of [orgA, orgB, orgC]) {
      const held = await lines(id);
      const keys = Object.keys(held).sort();
      expect(keys).toContain('owner');
      expect(held.owner).toEqual(HELD);
      if (id !== orgA) expect(held.admin).toEqual(HELD);
      expect(keys.filter((k) => k !== 'owner' && k !== 'admin')).toEqual([]);
    }
    const templates = await owner<{ key: string; line: string }>(
      `select t.key, p.permission || '=' || p.condition as line from role_templates t
       join role_template_permissions p on p.template_id = t.id where p.permission = any($1) order by 1, 2`,
      [PERMISSIONS],
    );
    expect(templates).toEqual([
      ...HELD.map((line) => ({ key: 'admin', line })),
      ...HELD.map((line) => ({ key: 'owner', line })),
    ]);
  });

  it('rerunning 0075 changes nothing', async () => {
    const before = await Promise.all([orgA, orgB, orgC].map(lines));
    const text = await readFile(MIGRATION_0075, 'utf8');
    for (const statement of text.split('--> statement-breakpoint')) await owner(statement);
    await old.migrateRest();
    expect(await Promise.all([orgA, orgB, orgC].map(lines))).toEqual(before);
  });

  it('a run with failure code plugin_disabled inserts and an unknown code is still rejected', async () => {
    const insert = (code: string) =>
      app(
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source, failure_code)
         values ($1, $2, '/fix', 'fix', '#9', 'issue', 'main', 'manual', $3)`,
        [orgA, seededA.projectId, code],
        orgA,
      );
    await insert('plugin_disabled');
    await expect(insert('no_such_code')).rejects.toMatchObject({ code: '23514' });
    await insert('no_credential');
  });
});
