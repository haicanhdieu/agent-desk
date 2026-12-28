import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findTenantIsolationGaps } from './helpers/tenant-catalog';
import { startPg, type TestPg } from './helpers/pg';

let pgx: TestPg;
let owner: pg.Pool;

beforeAll(async () => {
  pgx = await startPg();
  owner = new pg.Pool({ connectionString: pgx.ownerUrl, max: 2 });
});

afterAll(async () => {
  await owner?.end();
  await pgx?.stop();
});

describe('tenant isolation catalog', () => {
  it('every table with an org_id column has FORCE RLS and an org_isolation policy covering all commands', async () => {
    expect(await findTenantIsolationGaps(owner)).toEqual([]);
  });

  it('reports a table with org_id and no RLS, RLS that is not forced, or no org_isolation policy', async () => {
    await owner.query(`
      create table gap_plain (org_id uuid not null);
      create table gap_not_forced (org_id uuid not null);
      alter table gap_not_forced enable row level security;
      create policy org_isolation on gap_not_forced for all using (true);
      create table gap_no_policy (org_id uuid not null);
      alter table gap_no_policy enable row level security;
      alter table gap_no_policy force row level security;
      create table gap_select_only (org_id uuid not null);
      alter table gap_select_only enable row level security;
      alter table gap_select_only force row level security;
      create policy org_isolation on gap_select_only for select using (true);
      create table gap_ok (org_id uuid not null);
      alter table gap_ok enable row level security;
      alter table gap_ok force row level security;
      create policy org_isolation on gap_ok for all using (true);
      create table gap_no_org (id uuid);`);
    try {
      const gaps = await findTenantIsolationGaps(owner);
      expect(gaps).toEqual([
        { table: 'gap_no_policy', problem: 'no org_isolation policy for all commands' },
        { table: 'gap_not_forced', problem: 'FORCE ROW LEVEL SECURITY is off' },
        { table: 'gap_plain', problem: 'row level security is off' },
        { table: 'gap_select_only', problem: 'no org_isolation policy for all commands' },
      ]);
    } finally {
      await owner.query('drop table gap_plain, gap_not_forced, gap_no_policy, gap_select_only, gap_ok, gap_no_org');
    }
  });

  it('only the better-auth tables keep an organization_id column (a new one needs an RLS decision)', async () => {
    const r = await owner.query<{ table_name: string }>(
      `select c.table_name from information_schema.columns c
         join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.column_name = 'organization_id'
        order by 1`,
    );
    expect(r.rows.map((x) => x.table_name)).toEqual(['invitation', 'member']);
  });

  it('run_activity and run_activity_state are tenant tables with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('run_activity', 'run_activity_state')
        order by 1`,
    );
    expect(r.rows).toEqual([
      { relname: 'run_activity', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
      { relname: 'run_activity_state', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('pending_triggers and run_comment_claims are tenant tables with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('pending_triggers', 'run_comment_claims')
        order by 1`,
    );
    expect(r.rows).toEqual([
      { relname: 'pending_triggers', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
      { relname: 'run_comment_claims', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('run_change_requests is a tenant table with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'run_change_requests'`,
    );
    expect(r.rows).toEqual([
      { relname: 'run_change_requests', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('run_blocked_sites is a tenant table with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'run_blocked_sites'`,
    );
    expect(r.rows).toEqual([
      { relname: 'run_blocked_sites', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('runner_network_profiles is a tenant table with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'runner_network_profiles'`,
    );
    expect(r.rows).toEqual([
      {
        relname: 'runner_network_profiles',
        force: true,
        policy: 'org_isolation',
        grants: 'DELETE,INSERT,SELECT,UPDATE',
      },
    ]);
  });

  it('org_secret_policies is a tenant table with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'org_secret_policies'`,
    );
    expect(r.rows).toEqual([
      { relname: 'org_secret_policies', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('runners is a tenant table with forced RLS, an org_isolation policy and app grants', async () => {
    const r = await owner.query<{ relname: string; force: boolean; policy: string | null; grants: string }>(
      `select c.relname, c.relforcerowsecurity as force,
              (select p.polname from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation') as policy,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'runners'`,
    );
    expect(r.rows).toEqual([
      { relname: 'runners', force: true, policy: 'org_isolation', grants: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it('org_plugin_settings is a tenant table with forced RLS and platform_plugin_settings has no org_id', async () => {
    const r = await owner.query<{ relname: string; force: boolean; has_org: boolean }>(
      `select c.relname, c.relforcerowsecurity as force,
              exists (select 1 from information_schema.columns k
                       where k.table_schema = 'public' and k.table_name = c.relname and k.column_name = 'org_id') as has_org
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('org_plugin_settings', 'platform_plugin_settings')
        order by 1`,
    );
    expect(r.rows).toEqual([
      { relname: 'org_plugin_settings', force: true, has_org: true },
      { relname: 'platform_plugin_settings', force: false, has_org: false },
    ]);
  });
});
