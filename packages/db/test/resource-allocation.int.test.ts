import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPgAt } from './helpers/pg';
import { seedOrg, type SeededOrg } from './helpers/seed';

const MIGRATION = new URL('../migrations/0052_resource_allocation.sql', import.meta.url);
const PERMISSIONS = ['resource-allocation:read', 'resource-allocation:update'];

describe('resource allocation migrations (0052, 0053) on an upgraded database', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const orgC = randomUUID();
  const orgD = randomUUID();
  let old: Awaited<ReturnType<typeof startPgAt>>;
  let seededA: SeededOrg;

  async function owner<T extends pg.QueryResultRow>(sql: string, params: unknown[] = [], orgId?: string): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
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

  async function allocations(): Promise<string[]> {
    const rows = await owner<{ line: string }>(
      `select target_org_id || ':' || dimension || ':' || guaranteed || ':' || maximum || ':' || version as line
       from platform_org_allocations order by 1`,
    );
    return rows.map((r) => r.line);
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

  const HELD = {
    admin: PERMISSIONS.map((p) => `${p}=any`),
    owner: PERMISSIONS.map((p) => `${p}=any`),
  };

  beforeAll(async () => {
    old = await startPgAt('0051_rule_run_effort');
    // Org A has data (seedOrg writes its own roles); orgs B and D have the template copies only.
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgA]);
    seededA = await seedOrg(old.ownerUrl, orgA, { externalId: 'acct-ra-a', repoPath: 'dev/ra-a' });
    await copyTemplates(orgB);
    await copyTemplates(orgD);
    await owner(`update runs set status = 'running', started_at = now() where id = $1`, [seededA.runId], orgA);
    await owner(`update projects set max_concurrent_runs = 7 where id = $1`, [seededA.projectId], orgA);
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('backfills a 0/0 row per dimension for every pre-existing org and re-apply changes nothing', async () => {
    const expected = [orgA, orgB, orgD].flatMap((id) => ['cpu', 'memory'].map((dim) => `${id}:${dim}:0:0:0`)).sort();
    expect(await allocations()).toEqual(expected);

    const sqlText = await readFile(MIGRATION, 'utf8');
    const backfill = sqlText
      .split('--> statement-breakpoint')
      .filter((s) => /insert\s+into\s+"?platform_org_allocations/i.test(s));
    expect(backfill.length).toBeGreaterThan(0);
    for (const statement of backfill) await owner(statement);
    await old.migrateRest();
    expect(await allocations()).toEqual(expected);
  });

  it('existing runs and projects are untouched', async () => {
    const runs = await owner<{
      status: string;
      reserved_cpu_millicores: number | null;
      reserved_memory_mib: number | null;
      wait_reason: string | null;
    }>(
      `select status, reserved_cpu_millicores, reserved_memory_mib, wait_reason from runs where id = $1`,
      [seededA.runId],
      orgA,
    );
    expect(runs).toEqual([
      { status: 'running', reserved_cpu_millicores: null, reserved_memory_mib: null, wait_reason: null },
    ]);
    const projects = await owner<{
      max_concurrent_runs: number;
      runner_cpu_millicores: number | null;
      runner_memory_mib: number | null;
    }>(
      `select max_concurrent_runs, runner_cpu_millicores, runner_memory_mib from projects where id = $1`,
      [seededA.projectId],
      orgA,
    );
    expect(projects).toEqual([{ max_concurrent_runs: 7, runner_cpu_millicores: null, runner_memory_mib: null }]);
    const limits = await owner<{ n: string }>(`select count(*)::text as n from resource_allocations`, [], orgA);
    expect(limits).toEqual([{ n: '0' }]);
  });

  it('owner and admin roles hold the new permissions and member and viewer do not', async () => {
    for (const orgId of [orgB, orgD]) {
      const held = await lines(orgId);
      expect(Object.keys(held).sort(), orgId).toEqual(['admin', 'owner']);
      expect(held, orgId).toEqual(HELD);
    }
    const templates = await owner<{ key: string; permission: string; condition: string }>(
      `select t.key, tp.permission, tp.condition from role_template_permissions tp
       join role_templates t on t.id = tp.template_id where tp.permission = any($1) order by 1, 2`,
      [PERMISSIONS],
    );
    expect(templates.map((t) => `${t.key}:${t.permission}=${t.condition}`)).toEqual([
      ...PERMISSIONS.map((p) => `admin:${p}=any`),
      ...PERMISSIONS.map((p) => `owner:${p}=any`),
    ]);
  });

  it('an org created afterwards copies the permissions from the templates', async () => {
    await copyTemplates(orgC);
    expect(await lines(orgC)).toEqual(HELD);
  });

  it('the allocation checks reject a maximum below the guarantee, a bad dimension and a runner size of 0', async () => {
    const insert = (dimension: string, guaranteed: number, maximum: number) =>
      owner(
        `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
         values ($1, $2, $3, $4, $5)`,
        [orgA, seededA.projectId, dimension, guaranteed, maximum],
        orgA,
      );
    await expect(insert('cpu', 5, 4)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('gpu', 1, 2)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('cpu', -1, 2)).rejects.toMatchObject({ code: '23514' });
    await insert('cpu', 1, 2);
    await expect(insert('cpu', 1, 2)).rejects.toMatchObject({ code: '23505' });
    await expect(
      owner(`update projects set runner_cpu_millicores = 0 where id = $1`, [seededA.projectId], orgA),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner(`update projects set runner_memory_mib = 0 where id = $1`, [seededA.projectId], orgA),
    ).rejects.toMatchObject({ code: '23514' });
    await owner(
      `update projects set runner_cpu_millicores = 500, runner_memory_mib = 512 where id = $1`,
      [seededA.projectId],
      orgA,
    );
  });

  it('the app role may select, insert and update platform_org_allocations but not delete', async () => {
    const rows = await owner<{ privilege_type: string }>(
      `select privilege_type from information_schema.role_table_grants
       where table_name = 'platform_org_allocations' and grantee = 'agentdesk_app' order by 1`,
    );
    expect(rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    const rls = await owner<{ relrowsecurity: boolean }>(
      `select relrowsecurity from pg_class where relname = 'platform_org_allocations'`,
    );
    expect(rls).toEqual([{ relrowsecurity: false }]);
  });
});
