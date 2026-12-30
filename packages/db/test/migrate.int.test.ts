import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapDatabase } from '../src/bootstrap';
import { runMigrations } from '../src/migrate';
import { runMigrationsUpTo } from './helpers/migrations';
import { startPg, startPgAt, TEST_PASSWORDS, type TestPg } from './helpers/pg';

const APP_TABLES = [
  'connections',
  'projects',
  'agents',
  'rules',
  'runs',
  'run_events',
  'run_transcript_entries',
  'inbound_events',
  'poll_cursors',
  'audit_log',
  'setup_script_versions',
  'setup_tests',
  'setup_test_events',
  'roles',
  'role_permissions',
  'role_assignments',
  'invitations',
  'project_env_vars',
  'run_usage_entries',
  'resource_allocations',
  'webhook_targets',
  'provider_user_mappings',
  'terminal_leases',
  'org_plugin_settings',
  'run_activity',
  'run_activity_state',
  'runners',
  'run_comment_claims',
  'run_change_requests',
  'run_blocked_sites',
  'runner_network_profiles',
  'pending_triggers',
  'org_secret_policies',
];

let env: TestPg;

async function query<T extends pg.QueryResultRow>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

describe('migration 0060: trigger mode per side and webhook targets', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const ids = { a: '', b: '', mixed: '', connA: '', connA2: '' };
  const owner = async <T extends pg.QueryResultRow>(org: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };
  const code = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const conn = async (org: string, externalId: string) =>
    (
      await owner<{ id: string }>(
        org,
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct') returning id`,
        [org, externalId],
      )
    )[0]?.id ?? '';
  /** A connection for the migrated schema: owned by a fresh side-less project (migration 0065 requires an owner). */
  const ownedConn = async (org: string, externalId: string) => {
    const owned = (
      await owner<{ id: string }>(
        org,
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, $2, '', null, null) returning id`,
        [org, `owner-${externalId}`],
      )
    )[0]?.id;
    return (
      (
        await owner<{ id: string }>(
          org,
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct', $3) returning id`,
          [org, externalId, owned],
        )
      )[0]?.id ?? ''
    );
  };
  const project = async (org: string, name: string, codeConn: string, boardConn: string, mode: string, poll: number) =>
    (
      await owner<{ id: string }>(
        org,
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, trigger_mode, poll_interval_seconds)
         values ($1, $2, $2, $3, $4, $5, $6) returning id`,
        [org, name, codeConn, boardConn, mode, poll],
      )
    )[0]?.id ?? '';

  beforeAll(async () => {
    old = await startPgAt('0059_poll_cursor_side');
    for (const id of [orgA, orgB]) {
      await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
        id,
      ]);
    }
    ids.connA = await conn(orgA, 'a1');
    ids.connA2 = await conn(orgA, 'a2');
    const connB = await conn(orgB, 'b1');
    ids.a = await project(orgA, 'a', ids.connA, ids.connA, 'webhook', 600);
    ids.mixed = await project(orgA, 'mixed', ids.connA, ids.connA2, 'webhook', 300);
    ids.b = await project(orgB, 'b', connB, connB, 'polling', 900);
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0060 copies trigger_mode and poll_interval_seconds to the code side per org', async () => {
    const a = await owner<{ code_trigger_mode: string; code_poll_interval_seconds: number }>(
      orgA,
      'select code_trigger_mode, code_poll_interval_seconds from projects where id = $1',
      [ids.a],
    );
    expect(a).toEqual([{ code_trigger_mode: 'webhook', code_poll_interval_seconds: 600 }]);
    const mixed = await owner<{ code_trigger_mode: string; code_poll_interval_seconds: number }>(
      orgA,
      'select code_trigger_mode, code_poll_interval_seconds from projects where id = $1',
      [ids.mixed],
    );
    expect(mixed).toEqual([{ code_trigger_mode: 'webhook', code_poll_interval_seconds: 300 }]);
    const b = await owner<{ code_trigger_mode: string; code_poll_interval_seconds: number }>(
      orgB,
      'select code_trigger_mode, code_poll_interval_seconds from projects where id = $1',
      [ids.b],
    );
    expect(b).toEqual([{ code_trigger_mode: 'polling', code_poll_interval_seconds: 900 }]);
  });

  it('new projects default to polling on both sides', async () => {
    const c = await ownedConn(orgA, 'a3');
    const rows = await owner<{ trigger_mode: string; code_trigger_mode: string }>(
      orgA,
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, 'dflt', 'dflt', $2, $2) returning trigger_mode, code_trigger_mode`,
      [orgA, c],
    );
    expect(rows).toEqual([{ trigger_mode: 'polling', code_trigger_mode: 'polling' }]);
  });

  it('a same-connection project accepts a different code mode (the check is dropped)', async () => {
    expect(
      await owner(
        orgA,
        `select conname from pg_constraint where conname = 'projects_one_trigger_per_connection_check'`,
      ),
    ).toHaveLength(0);
    const c = await ownedConn(orgA, 'a4');
    const rows = await owner<{ trigger_mode: string; code_trigger_mode: string }>(
      orgA,
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, trigger_mode, code_trigger_mode)
       values ($1, 'same', 'same', $2, $2, 'webhook', 'polling') returning trigger_mode, code_trigger_mode`,
      [orgA, c],
    );
    expect(rows).toEqual([{ trigger_mode: 'webhook', code_trigger_mode: 'polling' }]);
  });

  it('mixed project accepts different modes', async () => {
    const a = await ownedConn(orgA, 'a5');
    const b = await ownedConn(orgA, 'a6');
    const rows = await owner<{ trigger_mode: string; code_trigger_mode: string }>(
      orgA,
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, trigger_mode, code_trigger_mode)
       values ($1, 'mix2', 'mix2', $2, $3, 'webhook', 'polling') returning trigger_mode, code_trigger_mode`,
      [orgA, a, b],
    );
    expect(rows).toEqual([{ trigger_mode: 'webhook', code_trigger_mode: 'polling' }]);
  });

  it('code_poll_interval_seconds refuses 120', async () => {
    const failed = await code(
      owner(orgA, 'update projects set code_poll_interval_seconds = 120 where id = $1', [ids.a]),
    );
    expect(failed).toBe('23514');
  });

  it('inbound_events.side refuses "repo"', async () => {
    const ok = await owner<{ side: string | null }>(
      orgA,
      `insert into inbound_events (provider, channel, delivery_id, org_id, outcome, side)
       values ('fake', 'webhook', $1, $2, 'accepted', 'code') returning side`,
      [randomUUID(), orgA],
    );
    expect(ok).toEqual([{ side: 'code' }]);
    const failed = await code(
      owner(
        orgA,
        `insert into inbound_events (provider, channel, delivery_id, org_id, outcome, side)
         values ('fake', 'webhook', $1, $2, 'accepted', 'repo')`,
        [randomUUID(), orgA],
      ),
    );
    expect(failed).toBe('23514');
  });

  it('webhook_targets has FORCE RLS', async () => {
    const rows = await query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      old.ownerUrl,
      `select relrowsecurity, relforcerowsecurity from pg_class where relname = 'webhook_targets'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('migration creates no webhook_targets rows', async () => {
    for (const org of [orgA, orgB]) {
      const rows = await owner<{ n: string }>(org, 'select count(*)::text as n from webhook_targets');
      expect(rows).toEqual([{ n: '0' }]);
    }
  });
});

describe('migration 0059: poll_cursors keyed by (project_id, side)', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  let projectId = '';
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    old = await startPgAt('0057_linked_accounts');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const c = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', 'fake', 'acct') returning id`,
        [orgId],
      );
      const p = await client.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'p', 'fake/repo', $2, $2) returning id`,
        [orgId, c.rows[0]?.id],
      );
      projectId = p.rows[0]?.id ?? '';
      await client.query(`insert into poll_cursors (org_id, project_id, failures) values ($1, $2, 3)`, [
        orgId,
        projectId,
      ]);
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0059 keeps existing cursors as side board', async () => {
    const rows = await owner<{ side: string; failures: number }>(
      'select side, failures from poll_cursors where project_id = $1',
      [projectId],
    );
    expect(rows).toEqual([{ side: 'board', failures: 3 }]);
  });

  it('a project may hold a board and a code cursor', async () => {
    await owner(`insert into poll_cursors (org_id, project_id, side) values ($1, $2, 'code')`, [orgId, projectId]);
    const rows = await owner<{ side: string }>('select side from poll_cursors where project_id = $1 order by side', [
      projectId,
    ]);
    expect(rows.map((r) => r.side)).toEqual(['board', 'code']);
  });

  it('a second cursor for the same side is refused and an unknown side is refused', async () => {
    const dup = await owner(`insert into poll_cursors (org_id, project_id, side) values ($1, $2, 'board')`, [
      orgId,
      projectId,
    ]).then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
    expect(dup).toBe('23505');
    const bad = await owner(`insert into poll_cursors (org_id, project_id, side) values ($1, $2, 'other')`, [
      orgId,
      projectId,
    ]).then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
    expect(bad).toBe('23514');
  });
});

describe('migration 0064: linked_accounts dropped (BR-26)', () => {
  const orgId = randomUUID();
  let old: Awaited<ReturnType<typeof startPgAt>>;
  let runId = '';
  const run = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  const inOrg = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    old = await startPgAt('0063_delete_oauth_connections');
    await run(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await run(`insert into "user" (id, name, email, handle) values ('u-own', 'u-own', 'u-own@x.io', 'u-own')`);
    await run(
      `insert into linked_accounts (user_id, provider, external_id, login)
       values ('u-own', 'github', '1001', 'owner-login'), ('u-own', 'fake', 'dev-user', 'dev')`,
    );
    const conn = (
      await inOrg<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, config)
         values ($1, 'fake', '{"code":true,"board":true}', 'fake', 'acct', '{"method":"token"}') returning id`,
        [orgId],
      )
    )[0]?.id;
    const proj = (
      await inOrg<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'p', 'fake/repo', $2, $2) returning id`,
        [orgId, conn],
      )
    )[0]?.id;
    runId =
      (
        await inOrg<{ id: string }>(
          `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source, owner_user_id)
           values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual', 'u-own') returning id`,
          [orgId, proj],
        )
      )[0]?.id ?? '';
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0064 drops the linked_accounts table', async () => {
    const rows = await run(`select 1 from pg_tables where schemaname = 'public' and tablename = 'linked_accounts'`);
    expect(rows).toEqual([]);
  });

  it('0064 copies nothing into provider_user_mappings', async () => {
    const rows = await inOrg(`select 1 from provider_user_mappings`);
    expect(rows).toEqual([]);
  });

  it('0064 keeps earlier runs and their owners', async () => {
    const rows = await inOrg<{ id: string; owner_user_id: string }>(
      `select id, owner_user_id from runs where org_id = $1`,
      [orgId],
    );
    expect(rows).toEqual([{ id: runId, owner_user_id: 'u-own' }]);
  });
});

describe('migration 0055: project board path, run ticket side and change request, provider refs', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  /** Runs one statement as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    old = await startPgAt('0054_run_failure_code_exceeds_allocation');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      for (const provider of ['github', 'fake', 'gitlab']) {
        const c = await client.query<{ id: string }>(
          `insert into connections (org_id, provider, capabilities, external_id, account_name)
           values ($1, $2, '{"code":true,"board":true}', $2, 'acct') returning id`,
          [orgId, provider],
        );
        const p = await client.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, $2, $3, $4, $4) returning id`,
          [orgId, provider, `${provider}/repo`, c.rows[0]?.id],
        );
        ids[provider] = p.rows[0]?.id ?? '';
        const linked = provider === 'gitlab' ? "'{9,x1}'" : "'{3,4,#5,0,x1}'";
        const r = await client.query<{ id: string }>(
          `insert into runs (org_id, project_id, command, ticket_ref, ticket_kind, ticket_number, checkout_ref,
             trigger_source, linked_issue_refs)
           values ($1, $2, 'c', $3, 'issue', 12, 'main', 'webhook', ${linked}::text[]) returning id`,
          [orgId, p.rows[0]?.id, '12'],
        );
        ids[`run-${provider}`] = r.rows[0]?.id ?? '';
        await client.query(
          `insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, ticket_ref)
           values ($1, 'webhook', $2, $3, $4, 'ignored_x', $5)`,
          [provider, `d-${provider}`, orgId, p.rows[0]?.id, provider === 'gitlab' ? '8' : '7'],
        );
      }
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  const rejects = async (sql: string, params: unknown[]): Promise<unknown> =>
    owner(sql, params).then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );

  it('0055 backfills board_path = repo_path', async () => {
    const rows = await owner<{ repo_path: string; board_path: string }>(
      'select repo_path, board_path from projects order by repo_path',
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.board_path).toBe(r.repo_path);
  });

  it('0055 indexes projects by (board_connection_id, board_path)', async () => {
    const [r] = await owner<{ indexdef: string }>(
      `select indexdef from pg_indexes where indexname = 'projects_board_connection_path_idx'`,
    );
    expect(r?.indexdef).toMatch(/\(board_connection_id, board_path\)/);
  });

  it('0055 rewrites digit refs to #N for github and fake rows only', async () => {
    const runs = await owner<{ ticket_ref: string; linked_issue_refs: string[]; project_id: string }>(
      'select ticket_ref, linked_issue_refs, project_id from runs',
    );
    const by = (p: string) => runs.find((r) => r.project_id === ids[p]);
    for (const p of ['github', 'fake']) {
      expect(by(p)?.ticket_ref).toBe('#12');
      expect(by(p)?.linked_issue_refs).toEqual(['#3', '#4', '#5', '0', 'x1']);
    }
    expect(by('gitlab')?.ticket_ref).toBe('12');
    expect(by('gitlab')?.linked_issue_refs).toEqual(['9', 'x1']);
    const events = await owner<{ provider: string; ticket_ref: string }>(
      'select provider, ticket_ref from inbound_events order by provider',
    );
    expect(events).toEqual([
      { provider: 'fake', ticket_ref: '#7' },
      { provider: 'github', ticket_ref: '#7' },
      { provider: 'gitlab', ticket_ref: '8' },
    ]);
  });

  it('ticket_number is unchanged', async () => {
    const rows = await owner<{ ticket_number: number }>('select ticket_number from runs');
    expect(rows.map((r) => r.ticket_number)).toEqual([12, 12, 12]);
  });

  it('ticket_side defaults to board and only accepts board or code', async () => {
    const rows = await owner<{ ticket_side: string }>('select distinct ticket_side from runs');
    expect(rows).toEqual([{ ticket_side: 'board' }]);
    expect(await rejects(`update runs set ticket_side = 'other' where id = $1`, [ids['run-fake']])).toBe('23514');
    await owner(`update runs set ticket_side = 'code' where id = $1`, [ids['run-fake']]);
  });

  it('change_request_url is null by default and refuses http', async () => {
    const rows = await owner<{ change_request_url: string | null }>('select change_request_url from runs');
    expect(rows.every((r) => r.change_request_url === null)).toBe(true);
    expect(await rejects(`update runs set change_request_url = 'http://x/pr/1' where id = $1`, [ids['run-fake']])).toBe(
      '23514',
    );
    await owner(`update runs set change_request_url = 'https://x/pr/1' where id = $1`, [ids['run-fake']]);
  });

  it('a project inserted without board_path gets its repo_path', async () => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const c = await client.query<{ id: string }>(`select id from connections where provider = 'fake'`);
      const r = await client.query<{ board_path: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'late', 'late/repo', $2, $2) returning board_path`,
        [orgId, c.rows[0]?.id],
      );
      expect(r.rows[0]?.board_path).toBe('late/repo');
      await client.query('rollback');
    } finally {
      await client.end();
    }
  });
});

beforeAll(async () => {
  env = await startPg();
}, 180_000);

afterAll(async () => {
  await env?.stop();
});

describe('bootstrap and migrations', () => {
  it('bootstrap is idempotent', async () => {
    await bootstrapDatabase(env.adminUrl, TEST_PASSWORDS);
    await bootstrapDatabase(env.adminUrl, TEST_PASSWORDS);
    await runMigrations(env.ownerUrl);
    const rows = await query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      env.adminUrl,
      "select rolbypassrls, rolsuper from pg_roles where rolname = 'agentdesk_app'",
    );
    expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
    const dbs = await query<{ datname: string }>(
      env.adminUrl,
      "select datname from pg_database where datname in ('agentdesk','temporal','temporal_visibility') order by 1",
    );
    expect(dbs.map((d) => d.datname)).toEqual(['agentdesk', 'temporal', 'temporal_visibility']);
  });

  it('agents.timeout_seconds allows 60 s to 7 days and defaults to 24 h (ADR 0108)', async () => {
    const [check] = await query<{ def: string }>(
      env.ownerUrl,
      "select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'agents_timeout_check'",
    );
    expect(check?.def).toContain('604800');
    expect(check?.def).not.toContain('3300');
    const [col] = await query<{ column_default: string }>(
      env.ownerUrl,
      "select column_default from information_schema.columns where table_name = 'agents' and column_name = 'timeout_seconds'",
    );
    expect(col?.column_default).toBe('86400');
  });

  it('the run time limit migration changes no rows, so existing agents keep their saved value', async () => {
    const sqlText = await readFile(new URL('../migrations/0010_agent_timeout_7_days.sql', import.meta.url), 'utf8');
    expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
  });

  it('the pause and resume migration changes no runs rows', async () => {
    const sqlText = await readFile(new URL('../migrations/0011_run_pause_resume.sql', import.meta.url), 'utf8');
    expect(sqlText).not.toMatch(/\b(update|delete|insert)\s+(from\s+|into\s+)?"?runs"?/i);
  });

  it('agents keep settings default to 7 days paused and 24 h done, with range checks', async () => {
    const cols = await query<{ column_name: string; column_default: string; is_nullable: string }>(
      env.ownerUrl,
      `select column_name, column_default, is_nullable from information_schema.columns
       where table_name = 'agents' and column_name in ('paused_keep_seconds','done_keep_seconds') order by 1`,
    );
    expect(cols).toEqual([
      { column_name: 'done_keep_seconds', column_default: '86400', is_nullable: 'NO' },
      { column_name: 'paused_keep_seconds', column_default: '604800', is_nullable: 'NO' },
    ]);
    const checks = await query<{ conname: string; def: string }>(
      env.ownerUrl,
      `select conname, pg_get_constraintdef(oid) as def from pg_constraint
       where conname in ('agents_paused_keep_check','agents_done_keep_check') order by 1`,
    );
    expect(checks.map((c) => c.conname)).toEqual(['agents_done_keep_check', 'agents_paused_keep_check']);
    expect(checks[0]?.def).toMatch(/>= 0\).*<= 604800/);
    expect(checks[1]?.def).toMatch(/>= 3600\).*<= 2592000/);
  });

  it('runs have nullable paused_at and session_expires_at, and the session index exists', async () => {
    const cols = await query<{ column_name: string; is_nullable: string; data_type: string }>(
      env.ownerUrl,
      `select column_name, is_nullable, data_type from information_schema.columns
       where table_name = 'runs' and column_name in ('paused_at','session_expires_at') order by 1`,
    );
    expect(cols).toEqual([
      { column_name: 'paused_at', is_nullable: 'YES', data_type: 'timestamp with time zone' },
      { column_name: 'session_expires_at', is_nullable: 'YES', data_type: 'timestamp with time zone' },
    ]);
    const [idx] = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where indexname = 'runs_project_session_idx'",
    );
    expect(idx?.indexdef).toContain('(project_id, session_expires_at)');
  });

  it('runs.owner_user_id and runs.origin_run_id are nullable, and their indexes exist', async () => {
    const cols = await query<{ column_name: string; is_nullable: string; data_type: string }>(
      env.ownerUrl,
      `select column_name, is_nullable, data_type from information_schema.columns
       where table_name = 'runs' and column_name in ('owner_user_id','origin_run_id') order by 1`,
    );
    expect(cols).toEqual([
      { column_name: 'origin_run_id', is_nullable: 'YES', data_type: 'uuid' },
      { column_name: 'owner_user_id', is_nullable: 'YES', data_type: 'text' },
    ]);
    const idx = await query<{ indexname: string }>(
      env.ownerUrl,
      "select indexname from pg_indexes where indexname in ('runs_origin_run_id_idx','runs_owner_user_idx') order by 1",
    );
    expect(idx.map((i) => i.indexname)).toEqual(['runs_origin_run_id_idx', 'runs_owner_user_idx']);
  });

  it('role_assignments.user_id has an index that leads with it (FK index rule)', async () => {
    const [idx] = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where indexname = 'role_assignments_user_id_idx'",
    );
    expect(idx?.indexdef).toContain('(user_id)');
  });

  it('the RBAC indexes match their lookups and list orders', async () => {
    const rows = await query<{ indexname: string; indexdef: string }>(
      env.ownerUrl,
      `select indexname, indexdef from pg_indexes
       where indexname in ('account_provider_account_idx','runs_project_finished_idx','invitations_org_created_idx','role_assignments_org_granted_idx')
       order by 1`,
    );
    const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs.account_provider_account_idx).toContain('(provider_id, account_id)');
    expect(defs.runs_project_finished_idx).toContain('(project_id, finished_at)');
    expect(defs.invitations_org_created_idx).toContain('(org_id, created_at DESC, id DESC)');
    expect(defs.role_assignments_org_granted_idx).toContain('(org_id, granted_at DESC, id)');
    expect(rows).toHaveLength(4);
  });

  it('user has an expression index on lower(email) for platform-admin lookups', async () => {
    const [idx] = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where indexname = 'user_email_lower_idx'",
    );
    expect(idx?.indexdef).toContain('lower(email)');
  });

  it('audit_log.project_ids is uuid[] not null with a GIN index, forced RLS and a containment query', async () => {
    const [col] = await query<{ data_type: string; udt_name: string; is_nullable: string; column_default: string }>(
      env.ownerUrl,
      "select data_type, udt_name, is_nullable, column_default from information_schema.columns where table_name = 'audit_log' and column_name = 'project_ids'",
    );
    expect(col).toMatchObject({ data_type: 'ARRAY', udt_name: '_uuid', is_nullable: 'NO' });
    expect(col?.column_default).toContain("'{}'");
    const [idx] = await query<{ amname: string }>(
      env.ownerUrl,
      "select am.amname from pg_class c join pg_am am on am.oid = c.relam where c.relname = 'audit_log_project_ids_idx'",
    );
    expect(idx?.amname).toBe('gin');
    const [rls] = await query<{ relforcerowsecurity: boolean }>(
      env.ownerUrl,
      "select relforcerowsecurity from pg_class where relname = 'audit_log'",
    );
    expect(rls?.relforcerowsecurity).toBe(true);
    const org = randomUUID();
    const p1 = randomUUID();
    const p2 = randomUUID();
    const client = new pg.Client({ connectionString: env.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      await client.query(
        "insert into audit_log (org_id, action, project_ids) values ($1, 'tagged', array[$2]::uuid[]), ($1, 'other', array[$3]::uuid[]), ($1, 'untagged', default)",
        [org, p1, p2],
      );
      const hit = await client.query<{ action: string }>(
        'select action from audit_log where org_id = $1 and project_ids @> array[$2]::uuid[]',
        [org, p1],
      );
      await client.query('rollback');
      expect(hit.rows.map((r) => r.action)).toEqual(['tagged']);
    } finally {
      await client.end();
    }
  });

  it('inbound_events has a partial (project_id, ticket_ref) index for the ignored-event ref lookup', async () => {
    const [idx] = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where indexname = 'inbound_events_project_ticket_ref_ignored_idx'",
    );
    expect(idx?.indexdef).toContain('(project_id, ticket_ref)');
    expect(idx?.indexdef).toContain("WHERE starts_with(outcome, 'ignored_'::text)");
  });

  it('the two runs foreign keys from the RBAC migration are added NOT VALID (validated in a later release)', async () => {
    const rows = await query<{ conname: string; convalidated: boolean }>(
      env.ownerUrl,
      "select conname, convalidated from pg_constraint where conname in ('runs_owner_user_id_user_id_fk','runs_origin_run_id_runs_id_fk') order by 1",
    );
    expect(rows).toEqual([
      { conname: 'runs_origin_run_id_runs_id_fk', convalidated: false },
      { conname: 'runs_owner_user_id_user_id_fk', convalidated: false },
    ]);
  });

  it('a run inserted without owner or origin reads back a null owner and origin', async () => {
    const orgId = randomUUID();
    const client = new pg.Client({ connectionString: env.appUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const proj = await client.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'demo', '', null, null) returning id`,
        [orgId],
      );
      const conn = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', 'acct-owner-null', 'demo', $2) returning id`,
        [orgId, proj.rows[0]?.id],
      );
      await client.query(
        `update projects set repo_path = 'dev/owner-null', board_path = 'dev/owner-null',
           code_connection_id = $2, board_connection_id = $2 where id = $1`,
        [proj.rows[0]?.id, conn.rows[0]?.id],
      );
      await client.query(
        `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                           trigger_source, trigger_comment_id, command)
         values ($1, $2, 'fix', 'dev/owner-null#1', 'issue', 'main', 'queued', 'webhook', 'c-null', '/fix')`,
        [orgId, proj.rows[0]?.id],
      );
      const rows = (
        await client.query<{ owner_user_id: string | null; origin_run_id: string | null }>(
          'select owner_user_id, origin_run_id from runs',
        )
      ).rows;
      expect(rows).toEqual([{ owner_user_id: null, origin_run_id: null }]);
    } finally {
      await client.query('rollback').catch(() => undefined);
      await client.end();
    }
  });

  it('all app tables have org_id not null (except inbound_events)', async () => {
    const rows = await query<{ table_name: string; is_nullable: string; data_type: string }>(
      env.ownerUrl,
      "select table_name, is_nullable, data_type from information_schema.columns where table_schema = 'public' and column_name = 'org_id'",
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([...APP_TABLES].sort());
    for (const r of rows) {
      expect(r.data_type).toBe('uuid');
      expect(r.is_nullable, r.table_name).toBe(r.table_name === 'inbound_events' ? 'YES' : 'NO');
    }
  });

  it('rls is forced on every org table', async () => {
    const rows = await query<{ relname: string }>(
      env.ownerUrl,
      'select relname from pg_class where relrowsecurity and relforcerowsecurity',
    );
    expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining(APP_TABLES));
  });

  it('run list indexes exist (rule/queued_at and project/queued_at desc/id)', async () => {
    const rows = await query<{ indexname: string; indexdef: string }>(
      env.ownerUrl,
      "select indexname, indexdef from pg_indexes where tablename = 'runs' and indexname in ('runs_rule_queued_idx','runs_project_queued_idx') order by 1",
    );
    expect(rows.map((r) => r.indexname)).toEqual(['runs_project_queued_idx', 'runs_rule_queued_idx']);
    expect(rows[0]?.indexdef).toContain('(project_id, queued_at DESC, id)');
    expect(rows[1]?.indexdef).toContain('(rule_id, queued_at)');
  });

  it('ignored-events partial index matches the list order (received_at desc, id) and its predicate', async () => {
    const rows = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where tablename = 'inbound_events' and indexname = 'inbound_events_project_received_ignored_idx'",
    );
    expect(rows).toHaveLength(1);
    // Plain DESC (NULLS FIRST) is what `ORDER BY received_at DESC` needs; NULLS LAST would not serve it.
    expect(rows[0]?.indexdef).toContain('(project_id, received_at DESC, id)');
    expect(rows[0]?.indexdef).toContain("WHERE starts_with(outcome, 'ignored_'::text)");
  });

  it('linked issue refs have a partial GIN index over PR runs for the reverse lookup', async () => {
    const rows = await query<{ indexdef: string }>(
      env.ownerUrl,
      "select indexdef from pg_indexes where tablename = 'runs' and indexname = 'runs_linked_issue_refs_idx'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain('USING gin (linked_issue_refs)');
    expect(rows[0]?.indexdef).toContain("WHERE (ticket_kind = 'pr'::text)");
  });

  it('foreign-key columns used by deletes and joins are indexed', async () => {
    const rows = await query<{ indexname: string; indexdef: string }>(
      env.ownerUrl,
      `select indexname, indexdef from pg_indexes
       where indexname in ('runs_agent_idx','runs_inbound_event_idx','projects_board_connection_idx','rules_agent_idx')
       order by 1`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      'projects_board_connection_idx',
      'rules_agent_idx',
      'runs_agent_idx',
      'runs_inbound_event_idx',
    ]);
    expect(rows[0]?.indexdef).toContain('(board_connection_id)');
    expect(rows[1]?.indexdef).toContain('(agent_id)');
    expect(rows[2]?.indexdef).toContain('(agent_id)');
    expect(rows[3]?.indexdef).toContain('(inbound_event_id)');
  });

  it('setup test FK and list indexes exist', async () => {
    const rows = await query<{ indexname: string; indexdef: string }>(
      env.ownerUrl,
      `select indexname, indexdef from pg_indexes
       where indexname in ('setup_tests_project_created_idx','setup_tests_org_idx','setup_test_events_org_idx') order by 1`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      'setup_test_events_org_idx',
      'setup_tests_org_idx',
      'setup_tests_project_created_idx',
    ]);
    expect(rows[2]?.indexdef).toMatch(/\(project_id, created_at DESC/);
  });

  it('resolve_project stays security definer, pinned search_path, executable only by the app role', async () => {
    const fn = await query<{ prosecdef: boolean; proconfig: string[]; owner: string }>(
      env.ownerUrl,
      `select p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner
       from pg_proc p where p.proname = 'resolve_project'`,
    );
    expect(fn).toEqual([{ prosecdef: true, proconfig: ['search_path=public, pg_temp'], owner: 'agentdesk_owner' }]);
    const grants = await query<{ grantee: string }>(
      env.ownerUrl,
      `select grantee from information_schema.routine_privileges
       where routine_name = 'resolve_project' and privilege_type = 'EXECUTE' order by 1`,
    );
    expect(grants.map((g) => g.grantee)).toEqual(['agentdesk_app', 'agentdesk_owner']);
  });

  it('app role cannot own or bypass; auth tables exist with user.handle', async () => {
    const cols = await query<{ column_name: string }>(
      env.ownerUrl,
      "select column_name from information_schema.columns where table_name = 'user' and column_name = 'handle'",
    );
    expect(cols).toHaveLength(1);
    const owners = await query<{ tableowner: string }>(
      env.ownerUrl,
      "select distinct tableowner from pg_tables where schemaname = 'public'",
    );
    expect(owners).toEqual([{ tableowner: 'agentdesk_owner' }]);
  });

  describe('runs constraints and numbering', () => {
    const orgId = randomUUID();
    let projectId: string;

    async function seed(): Promise<void> {
      const client = new pg.Client({ connectionString: env.appUrl });
      await client.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.org_id', $1, true)", [orgId]);
        const proj = await client.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, 'demo', '', null, null) returning id`,
          [orgId],
        );
        const conn = await client.query<{ id: string }>(
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":true}', 'acct-1', 'demo', $2) returning id`,
          [orgId, proj.rows[0]?.id],
        );
        await client.query(
          `update projects set repo_path = 'dev/demo', board_path = 'dev/demo',
             code_connection_id = $2, board_connection_id = $2 where id = $1`,
          [proj.rows[0]?.id, conn.rows[0]?.id],
        );
        projectId = proj.rows[0]?.id ?? '';
        await client.query('commit');
      } finally {
        await client.end();
      }
    }

    async function insertRun(client: pg.Client, commentId: string): Promise<void> {
      await client.query(
        `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                           trigger_source, trigger_comment_id, command)
         values ($1, $2, 'fix', 'dev/demo#1', 'issue', 'main', 'queued', 'webhook', $3, '/fix')`,
        [orgId, projectId, commentId],
      );
    }

    async function inOrg(fn: (c: pg.Client) => Promise<void>): Promise<void> {
      const client = new pg.Client({ connectionString: env.appUrl });
      await client.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.org_id', $1, true)", [orgId]);
        await fn(client);
        await client.query('commit');
      } finally {
        await client.end();
      }
    }

    /** Reads rows of the org as the app role: the owner role sees tenant rows only inside a definer function. */
    async function readInOrg<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
      let rows: T[] = [];
      await inOrg(async (c) => {
        rows = (await c.query<T>(sql)).rows;
      });
      return rows;
    }

    // Self-contained: the group seeds its own project and the two runs the cases below read (c-1, c-2),
    // so any case runs alone (-t) and in file order.
    beforeAll(async () => {
      await seed();
      await inOrg((c) => insertRun(c, 'c-1'));
      await inOrg((c) => insertRun(c, 'c-2'));
    });

    it('duplicate (project_id, trigger_comment_id) fails with 23505', async () => {
      await expect(inOrg((c) => insertRun(c, 'c-1'))).rejects.toMatchObject({ code: '23505' });
    });

    it('duplicate (project_id, number) fails with 23505 and numbers auto-increment', async () => {
      const rows = await query<{ number: number }>(
        env.adminUrl.replace(/\/[^/]*$/, '/agentdesk'),
        'select number from runs order by number',
      );
      expect(rows.map((r) => r.number)).toEqual([1, 2]);
      await expect(
        inOrg((c) => c.query(`update runs set number = 1 where trigger_comment_id = 'c-2'`).then(() => undefined)),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('runs have nullable setup_script_version and failure_stage; the app role updates them; the check rejects others', async () => {
      await inOrg((c) =>
        c
          .query(`update runs set setup_script_version = 3, failure_stage = 'setup' where trigger_comment_id = 'c-2'`)
          .then(() => undefined),
      );
      const rows = await readInOrg<{ setup_script_version: number | null; failure_stage: string | null }>(
        `select setup_script_version, failure_stage from runs order by number`,
      );
      expect(rows).toEqual([
        { setup_script_version: null, failure_stage: null },
        { setup_script_version: 3, failure_stage: 'setup' },
      ]);
      await expect(
        inOrg((c) =>
          c.query(`update runs set failure_stage = 'bogus' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('runs have a nullable failure_code; the app role updates it; the check rejects others', async () => {
      const before = await readInOrg<{ failure_code: string | null }>(`select failure_code from runs order by number`);
      expect(before.map((r) => r.failure_code)).toEqual([null, null]);
      await inOrg((c) =>
        c
          .query(`update runs set failure_code = 'no_credential' where trigger_comment_id = 'c-2'`)
          .then(() => undefined),
      );
      const after = await readInOrg<{ failure_code: string | null }>(`select failure_code from runs order by number`);
      expect(after.map((r) => r.failure_code)).toEqual([null, 'no_credential']);
      await expect(
        inOrg((c) =>
          c.query(`update runs set failure_code = 'bogus' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rules and runs have a nullable effort; the app role writes it; the check rejects an empty value', async () => {
      let agentId = '';
      await inOrg(async (c) => {
        const a = await c.query<{ id: string }>(
          `insert into agents (org_id, project_id, name, model, provider) values ($1, $2, 'effort-agent', 'm', 'claude') returning id`,
          [orgId, projectId],
        );
        agentId = a.rows[0]?.id ?? '';
      });
      const insRule = (effort: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into rules (org_id, project_id, command, agent_id, skill_name, effort)
               values ($1, $2, '/e-${randomUUID()}', $3, 'fix', ${effort})`,
              [orgId, projectId, agentId],
            )
            .then(() => undefined),
        );
      await insRule('null');
      await insRule("'high'");
      await insRule("repeat('a', 32)");
      await expect(insRule("''")).rejects.toMatchObject({ code: '23514', constraint: 'rules_effort_check' });
      await expect(insRule("repeat('a', 33)")).rejects.toMatchObject({
        code: '23514',
        constraint: 'rules_effort_check',
      });

      const before = await readInOrg<{ effort: string | null }>(`select effort from runs order by number`);
      expect(before.map((r) => r.effort)).toEqual([null, null]);
      const setRunEffort = (effort: string) =>
        inOrg((c) =>
          c.query(`update runs set effort = ${effort} where trigger_comment_id = 'c-2'`).then(() => undefined),
        );
      await setRunEffort("'high'");
      const after = await readInOrg<{ effort: string | null }>(`select effort from runs order by number`);
      expect(after.map((r) => r.effort)).toEqual([null, 'high']);
      await expect(setRunEffort("''")).rejects.toMatchObject({ code: '23514', constraint: 'runs_effort_check' });
      await setRunEffort('null');
    });

    it('runs accept paused and expired, still reject unknown statuses', async () => {
      for (const status of ['paused', 'expired']) {
        await inOrg((c) =>
          c.query(`update runs set status = '${status}' where trigger_comment_id = 'c-2'`).then(() => undefined),
        );
      }
      await expect(
        inOrg((c) =>
          c.query(`update runs set status = 'bogus' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('agents reject paused_keep_seconds 3599 and done_keep_seconds out of range; existing rows get defaults', async () => {
      const ins = (extra: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into agents (org_id, project_id, name, model, provider${extra ? ', ' + extra.split('=')[0] : ''})
               values ($1, $2, 'a-${randomUUID()}', 'm', 'claude'${extra ? ', ' + extra.split('=')[1] : ''})`,
              [orgId, projectId],
            )
            .then(() => undefined),
        );
      await expect(ins('paused_keep_seconds=3599')).rejects.toMatchObject({ code: '23514' });
      await expect(ins('done_keep_seconds=604801')).rejects.toMatchObject({ code: '23514' });
      await ins('');
      const rows = await query<{ paused_keep_seconds: number; done_keep_seconds: number }>(
        env.adminUrl.replace(/\/[^/]*$/, '/agentdesk'),
        'select paused_keep_seconds, done_keep_seconds from agents',
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r).toEqual({ paused_keep_seconds: 604800, done_keep_seconds: 86400 });
    });

    it('projects accept the setup onboarding step, keep existing steps valid and reject unknown ones', async () => {
      await inOrg((c) => c.query(`update projects set setup_step = 'setup'`).then(() => undefined));
      for (const step of ['agent', 'skills', 'rules', 'ready']) {
        await inOrg((c) => c.query(`update projects set setup_step = '${step}'`).then(() => undefined));
      }
      await expect(
        inOrg((c) => c.query(`update projects set setup_step = 'bogus'`).then(() => undefined)),
      ).rejects.toMatchObject({ code: '23514' });
    });

    describe('rule custom prompt', () => {
      let agentId = '';

      beforeAll(async () => {
        await inOrg(async (c) => {
          const a = await c.query<{ id: string }>(
            `insert into agents (org_id, project_id, name, model, provider) values ($1, $2, 'a1', 'm', 'claude') returning id`,
            [orgId, projectId],
          );
          agentId = a.rows[0]?.id ?? '';
        });
      });

      async function insertRule(command: string, skillName: string | null, prompt: string | null): Promise<void> {
        await inOrg(async (c) => {
          await c.query(
            `insert into rules (org_id, project_id, command, agent_id, skill_name, prompt)
             values ($1, $2, $3, $4, $5, $6)`,
            [orgId, projectId, command, agentId, skillName, prompt],
          );
        });
      }

      it('a rule needs exactly one of skill_name and prompt', async () => {
        await expect(insertRule('/both', 'fix', 'p')).rejects.toMatchObject({
          code: '23514',
          constraint: 'rules_skill_or_prompt_check',
        });
        await expect(insertRule('/none', null, null)).rejects.toMatchObject({
          code: '23514',
          constraint: 'rules_skill_or_prompt_check',
        });
        await expect(insertRule('/prompt-only', null, 'p')).resolves.toBeUndefined();
        await expect(insertRule('/skill-only', 'fix', null)).resolves.toBeUndefined();
      });

      it('a rule prompt is at most 4000 characters', async () => {
        await expect(insertRule('/len-ok', null, 'x'.repeat(4000))).resolves.toBeUndefined();
        await expect(insertRule('/len-bad', null, 'x'.repeat(4001))).rejects.toMatchObject({
          code: '23514',
          constraint: 'rules_prompt_length_check',
        });
      });

      it('runs keep prompt and final_prompt and allow a null skill_name', async () => {
        await inOrg((c) =>
          c
            .query(
              `insert into runs (org_id, project_id, skill_name, prompt, ticket_ref, ticket_kind, checkout_ref, status,
                                 trigger_source, trigger_comment_id, command)
               values ($1, $2, null, 'p', 'dev/demo#2', 'issue', 'main', 'queued', 'webhook', 'c-prompt', '/p')`,
              [orgId, projectId],
            )
            .then(() => undefined),
        );
        const cols = await query<{ column_name: string; is_nullable: string }>(
          env.ownerUrl,
          `select column_name, is_nullable from information_schema.columns
           where table_name = 'runs' and column_name in ('skill_name','prompt','final_prompt') order by 1`,
        );
        expect(cols).toEqual([
          { column_name: 'final_prompt', is_nullable: 'YES' },
          { column_name: 'prompt', is_nullable: 'YES' },
          { column_name: 'skill_name', is_nullable: 'YES' },
        ]);
      });

      it('the custom prompt migration changes no rows', async () => {
        const sqlText = await readFile(new URL('../migrations/0012_rule_custom_prompt.sql', import.meta.url), 'utf8');
        expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
      });
    });

    it('runs have nullable session_ending_at and pause_reason; existing rows read back null; the check rejects others', async () => {
      const cols = await query<{ column_name: string; is_nullable: string; data_type: string }>(
        env.ownerUrl,
        `select column_name, is_nullable, data_type from information_schema.columns
         where table_name = 'runs' and column_name in ('session_ending_at','pause_reason') order by 1`,
      );
      expect(cols).toEqual([
        { column_name: 'pause_reason', is_nullable: 'YES', data_type: 'text' },
        { column_name: 'session_ending_at', is_nullable: 'YES', data_type: 'timestamp with time zone' },
      ]);
      const rows = await readInOrg<{ session_ending_at: Date | null; pause_reason: string | null }>(
        `select session_ending_at, pause_reason from runs where trigger_comment_id in ('c-1', 'c-2') order by number`,
      );
      expect(rows).toEqual([
        { session_ending_at: null, pause_reason: null },
        { session_ending_at: null, pause_reason: null },
      ]);
      for (const reason of ['idle_timeout', 'pod_lost']) {
        await inOrg((c) =>
          c.query(`update runs set pause_reason = '${reason}' where trigger_comment_id = 'c-2'`).then(() => undefined),
        );
      }
      await expect(
        inOrg((c) =>
          c.query(`update runs set pause_reason = 'x' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('the session ending migration changes no runs rows', async () => {
      const sqlText = await readFile(new URL('../migrations/0013_run_session_ending.sql', import.meta.url), 'utf8');
      expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
    });

    it('the run pause reason check also accepts agent_crashed and still rejects others', async () => {
      for (const reason of ['agent_crashed', 'idle_timeout', 'pod_lost']) {
        await inOrg((c) =>
          c.query(`update runs set pause_reason = '${reason}' where trigger_comment_id = 'c-2'`).then(() => undefined),
        );
      }
      await expect(
        inOrg((c) =>
          c.query(`update runs set pause_reason = 'x' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'runs_pause_reason_check' });
    });

    it('the agent_crashed migration only swaps the check: no row writes, no policy or grant changes', async () => {
      const sqlText = await readFile(
        new URL('../migrations/0014_run_pause_reason_agent_crashed.sql', import.meta.url),
        'utf8',
      );
      expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
      expect(sqlText).not.toMatch(/\b(create\s+policy|alter\s+policy|grant)\b/i);
    });

    it('agents.idle_end_seconds defaults to 30 minutes for new and existing agents and is limited to 5 minutes to 7 days', async () => {
      const ins = (extra: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into agents (org_id, project_id, name, model, provider${extra ? ', ' + extra.split('=')[0] : ''})
               values ($1, $2, 'a-${randomUUID()}', 'm', 'claude'${extra ? ', ' + extra.split('=')[1] : ''})`,
              [orgId, projectId],
            )
            .then(() => undefined),
        );
      await expect(ins('idle_end_seconds=299')).rejects.toMatchObject({
        code: '23514',
        constraint: 'agents_idle_end_check',
      });
      await expect(ins('idle_end_seconds=604801')).rejects.toMatchObject({ code: '23514' });
      await ins('idle_end_seconds=300');
      await ins('idle_end_seconds=604800');
      await ins('');
      const rows = await query<{ idle_end_seconds: number; name: string }>(
        env.adminUrl.replace(/\/[^/]*$/, '/agentdesk'),
        'select idle_end_seconds, name from agents',
      );
      expect(rows.length).toBeGreaterThan(0);
      // Rows inserted without the column (and every agent that existed before it) get 30 minutes.
      expect(rows.some((r) => r.idle_end_seconds === 1800)).toBe(true);
      for (const r of rows) expect([300, 604800, 1800]).toContain(r.idle_end_seconds);
    });

    it('the idle end migration only adds a column and a check: no row writes, no policy or grant changes', async () => {
      const sqlText = await readFile(new URL('../migrations/0015_agent_idle_end.sql', import.meta.url), 'utf8');
      expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
      expect(sqlText).not.toMatch(/\b(create\s+policy|alter\s+policy|grant)\b/i);
    });

    it('agents.auto_resume_max defaults to 5 for new agents and is limited to 0 to 10', async () => {
      const ins = (name: string, extra: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into agents (org_id, project_id, name, model, provider${extra ? ', ' + extra.split('=')[0] : ''})
               values ($1, $2, $3, 'm', 'claude'${extra ? ', ' + extra.split('=')[1] : ''})`,
              [orgId, projectId, name],
            )
            .then(() => undefined),
        );
      await expect(ins(`a-${randomUUID()}`, 'auto_resume_max=-1')).rejects.toMatchObject({
        code: '23514',
        constraint: 'agents_auto_resume_max_check',
      });
      await expect(ins(`a-${randomUUID()}`, 'auto_resume_max=11')).rejects.toMatchObject({
        code: '23514',
        constraint: 'agents_auto_resume_max_check',
      });
      const names = { zero: `a-${randomUUID()}`, ten: `a-${randomUUID()}`, none: `a-${randomUUID()}` };
      await ins(names.zero, 'auto_resume_max=0');
      await ins(names.ten, 'auto_resume_max=10');
      await ins(names.none, '');
      const rows = await query<{ name: string; auto_resume_max: number }>(
        env.adminUrl.replace(/\/[^/]*$/, '/agentdesk'),
        'select name, auto_resume_max from agents where name = any($1)',
        [Object.values(names)],
      );
      const byName = new Map(rows.map((r) => [r.name, r.auto_resume_max]));
      expect(byName.get(names.zero)).toBe(0);
      expect(byName.get(names.ten)).toBe(10);
      // The row inserted without the column gets 5.
      expect(byName.get(names.none)).toBe(5);
    });

    it('the auto resume migration only adds a column and a check', async () => {
      const sqlText = await readFile(new URL('../migrations/0021_agent_auto_resume_max.sql', import.meta.url), 'utf8');
      const statements = sqlText
        .split('--> statement-breakpoint')
        .map((x) => x.trim())
        .filter(Boolean);
      expect(statements).toHaveLength(2);
      expect(statements[0]).toMatch(/^ALTER TABLE "agents" ADD COLUMN "auto_resume_max" integer DEFAULT 5 NOT NULL;$/);
      expect(statements[1]).toMatch(
        /^ALTER TABLE "agents" ADD CONSTRAINT "agents_auto_resume_max_check" CHECK \(.*between 0 and 10\);$/,
      );
    });

    it('the agent model routing migration only adds columns and checks: no row writes, no policy or grant changes', async () => {
      const sqlText = await readFile(new URL('../migrations/0017_agent_model_routing.sql', import.meta.url), 'utf8');
      expect(sqlText).not.toMatch(/\b(update|insert|delete)\b/i);
      expect(sqlText).not.toMatch(/\b(policy|grant)\b/i);

      const insAgent = (baseUrl: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into agents (org_id, project_id, name, model, provider, base_url)
               values ($1, $2, 'a-${randomUUID()}', 'm', 'claude', ${baseUrl})`,
              [orgId, projectId],
            )
            .then(() => undefined),
        );
      await expect(insAgent("'http://x'")).rejects.toMatchObject({
        code: '23514',
        constraint: 'agents_base_url_check',
      });
      await expect(insAgent("'https://' || repeat('a', 2041)")).rejects.toMatchObject({
        code: '23514',
        constraint: 'agents_base_url_check',
      });
      await insAgent("'https://' || repeat('a', 2040)");
      await insAgent("'https://gw.example.com'");
      await insAgent('null');

      const agent = await query<{ id: string }>(
        env.adminUrl.replace(/\/[^/]*$/, '/agentdesk'),
        'select id from agents limit 1',
      );
      const agentId = agent[0]?.id ?? '';
      const insRule = (model: string) =>
        inOrg((c) =>
          c
            .query(
              `insert into rules (org_id, project_id, command, agent_id, skill_name, model)
               values ($1, $2, '/m-${randomUUID()}', $3, 'fix', ${model})`,
              [orgId, projectId, agentId],
            )
            .then(() => undefined),
        );
      await expect(insRule("repeat('a', 201)")).rejects.toMatchObject({
        code: '23514',
        constraint: 'rules_model_check',
      });
      await expect(insRule("''")).rejects.toMatchObject({ code: '23514', constraint: 'rules_model_check' });
      await insRule("repeat('a', 200)");
      await insRule('null');

      await inOrg((c) =>
        c.query(`update runs set model = null where trigger_comment_id = 'c-2'`).then(() => undefined),
      );
    });

    it('0018 adds stopped to the pause reason check and writes no rows', async () => {
      const sqlText = await readFile(
        new URL('../migrations/0018_run_pause_reason_stopped.sql', import.meta.url),
        'utf8',
      );
      expect(sqlText).not.toMatch(/\b(update|delete|insert)\b/i);
      await inOrg((c) =>
        c.query(`update runs set pause_reason = 'stopped' where trigger_comment_id = 'c-2'`).then(() => undefined),
      );
      await expect(
        inOrg((c) =>
          c.query(`update runs set pause_reason = 'nope' where trigger_comment_id = 'c-2'`).then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'runs_pause_reason_check' });
    });

    it('0019 creates run_transcript_entries with forced RLS and the run_events grants', async () => {
      const force = await query<{ relforcerowsecurity: boolean }>(
        env.ownerUrl,
        `select relforcerowsecurity from pg_class where relname = 'run_transcript_entries'`,
      );
      expect(force).toEqual([{ relforcerowsecurity: true }]);
      const grants = await query<{ privilege_type: string }>(
        env.ownerUrl,
        `select privilege_type from information_schema.role_table_grants
         where table_name = 'run_transcript_entries' and grantee = 'agentdesk_app' order by 1`,
      );
      expect(grants.map((g) => g.privilege_type)).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);

      const entry = (c: pg.Client, runId: string, seq: number, sourceId: string, kind: string) =>
        c
          .query(
            `insert into run_transcript_entries (org_id, run_id, seq, source_id, at, kind, text)
             values ($1, $2, $3, $4, now(), $5, 'hello')`,
            [orgId, runId, seq, sourceId, kind],
          )
          .then(() => undefined);
      const runIdOf = async (c: pg.Client, comment: string): Promise<string> => {
        const r = await c.query<{ id: string }>('select id from runs where trigger_comment_id = $1', [comment]);
        return r.rows[0]?.id ?? '';
      };
      await inOrg(async (c) => entry(c, await runIdOf(c, 'c-2'), 1, 'src-1', 'agent'));
      await expect(inOrg(async (c) => entry(c, await runIdOf(c, 'c-2'), 2, 'src-1', 'agent'))).rejects.toMatchObject({
        code: '23505',
        constraint: 'run_transcript_entries_source_key',
      });
      await expect(inOrg(async (c) => entry(c, await runIdOf(c, 'c-2'), 3, 'src-3', 'thinking'))).rejects.toMatchObject(
        { code: '23514', constraint: 'run_transcript_entries_kind_check' },
      );
      // 0099: tool results, and the columns an entry saved before it reads as.
      await inOrg(async (c) => entry(c, await runIdOf(c, 'c-2'), 4, 'src-4', 'result'));
      await inOrg(async (c) => {
        const old = await c.query('select * from run_transcript_entries where seq = 1');
        expect(old.rows[0]).toMatchObject({
          call_id: null,
          parent_call_id: null,
          failed: false,
          format: null,
          more_lines: null,
          note: null,
        });
      });
      await expect(
        inOrg((c) => c.query(`update run_transcript_entries set format = 'html' where seq = 4`).then(() => undefined)),
      ).rejects.toMatchObject({ code: '23514', constraint: 'run_transcript_entries_format_check' });
      await inOrg(async (c) => {
        await c.query(`delete from runs where trigger_comment_id = 'c-2'`);
        const left = await c.query('select 1 from run_transcript_entries');
        expect(left.rowCount).toBe(0);
      });
    });

    it("runs.linked_issue_refs is text[] not null default '{}', existing rows read '{}', and the app role writes it", async () => {
      const cols = await query<{ data_type: string; udt_name: string; is_nullable: string; column_default: string }>(
        env.ownerUrl,
        `select data_type, udt_name, is_nullable, column_default from information_schema.columns
         where table_name = 'runs' and column_name = 'linked_issue_refs'`,
      );
      expect(cols).toHaveLength(1);
      expect(cols[0]).toMatchObject({ data_type: 'ARRAY', udt_name: '_text', is_nullable: 'NO' });
      expect(cols[0]?.column_default).toContain("'{}'");

      await inOrg((c) => insertRun(c, 'c-linked'));
      await inOrg(async (c) => {
        const r = await c.query<{ linked_issue_refs: string[] }>(
          "select linked_issue_refs from runs where trigger_comment_id = 'c-linked'",
        );
        expect(r.rows[0]?.linked_issue_refs).toEqual([]);
        await c.query("update runs set linked_issue_refs = '{142}' where trigger_comment_id = 'c-linked'");
        const w = await c.query<{ linked_issue_refs: string[] }>(
          "select linked_issue_refs from runs where trigger_comment_id = 'c-linked'",
        );
        expect(w.rows[0]?.linked_issue_refs).toEqual(['142']);
        await c.query(
          `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                             trigger_source, trigger_comment_id, command, linked_issue_refs)
           values ($1, $2, 'fix', 'dev/demo#2', 'pr', 'main', 'queued', 'webhook', 'c-linked-2', '/fix', '{142}')`,
          [orgId, projectId],
        );
      });
      await inOrg(async (c) => {
        await c.query("delete from runs where trigger_comment_id in ('c-linked','c-linked-2')");
      });

      const sqlText = await readFile(
        new URL('../migrations/0022_runs_add_linked_issue_refs.sql', import.meta.url),
        'utf8',
      );
      expect(sqlText).not.toMatch(/\b(update|delete|insert)\s+(from\s+|into\s+)?"?runs"?/i);
      expect(sqlText.replace(/-->.*\n?/g, '').trim()).toBe(
        'ALTER TABLE "runs" ADD COLUMN "linked_issue_refs" text[] DEFAULT \'{}\'::text[] NOT NULL;',
      );
    });

    it('resolve_project (security definer) finds the project across tenants as the app role', async () => {
      const rows = await query<{ org_id: string; project_id: string }>(
        env.appUrl,
        "select * from resolve_project('fake', 'acct-1', 'dev/demo', 'board')",
      );
      expect(rows).toEqual([{ org_id: orgId, project_id: projectId }]);
    });
  });
});

describe('role templates and run owner backfill on an upgraded database', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = `user-a-${randomUUID()}`;
  const userB = `user-b-${randomUUID()}`;
  // Replayed in order: 0032 removes the Desk reads that 0026 seeds, so it must follow 0026.
  const FILES = [
    '0026_seed_role_templates.sql',
    '0027_backfill_run_owner.sql',
    '0032_revoke_desk_reads_member_viewer.sql',
    '0035_seed_audit_read.sql',
  ];
  const BULK_RUNS = 1001;
  let old: Awaited<ReturnType<typeof startPgAt>>;
  let adminDbUrl: string;
  let before: Record<'member' | 'projects' | 'connections', unknown[]>;

  async function snapshot(): Promise<Record<'member' | 'projects' | 'connections', unknown[]>> {
    return {
      member: await query(adminDbUrl, 'select * from member order by id'),
      // The columns that existed before 0047 (later migrations add project columns with defaults).
      projects: await query(
        adminDbUrl,
        `select id, org_id, name, repo_path, default_branch, code_connection_id, board_connection_id, trigger_mode,
                poll_interval_seconds, max_concurrent_runs, max_runs_per_ticket, setup_step, created_by, created_at
         from projects order by id`,
      ),
      // The columns that existed before 0060 (later migrations add connection columns with defaults).
      connections: await query(
        adminDbUrl,
        `select id, org_id, provider, capabilities, external_id, account_name, config, status, linked_by_user_id,
                created_at
         from connections order by id`,
      ),
    };
  }

  async function counts(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const t of ['role_templates', 'role_template_permissions', 'roles', 'role_permissions', 'role_assignments']) {
      const [row] = await query<{ n: string }>(adminDbUrl, `select count(*)::text as n from ${t}`);
      out[t] = Number(row?.n);
    }
    return out;
  }

  async function owners(): Promise<Record<string, string | null>> {
    const rows = await query<{ trigger_comment_id: string; owner_user_id: string | null }>(
      adminDbUrl,
      "select trigger_comment_id, owner_user_id from runs where trigger_comment_id not like 'b-bulk-%' and trigger_comment_id not like 'b-skip-%'",
    );
    return Object.fromEntries(rows.map((r) => [r.trigger_comment_id, r.owner_user_id]));
  }

  async function seedOldOrg(orgId: string, userId: string, externalAccount: string, slug: string): Promise<void> {
    await query(old.ownerUrl, `insert into "user" (id, name, email, handle) values ($1, $1, $2, $1)`, [
      userId,
      `${userId}@example.test`,
    ]);
    await query(
      old.ownerUrl,
      `insert into account (id, account_id, provider_id, user_id, updated_at) values ($1, $2, 'fake', $3, now())`,
      [`acc-${userId}`, externalAccount, userId],
    );
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $2, $2, now())`, [
      orgId,
      slug,
    ]);
    await query(
      old.ownerUrl,
      `insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'owner', now())`,
      [`mem-${userId}`, orgId, userId],
    );
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const conn = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'demo') returning id`,
        [orgId, `ext-${slug}`],
      );
      const proj = await client.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'demo', $2, $3, $3) returning id`,
        [orgId, `dev/${slug}`, conn.rows[0]?.id],
      );
      const runs: [string, string | null][] =
        slug === 'org-a'
          ? [
              ['a-linked', externalAccount],
              ['a-unlinked', 'nobody-linked'],
              ['a-other-provider', 'ext-other-provider'],
              ['a-ambiguous', 'ext-shared'],
            ]
          : [
              ['b-linked', externalAccount],
              ['b-no-external-id', null],
            ];
      for (const [comment, external] of runs) {
        await client.query(
          `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                             trigger_source, trigger_comment_id, command, triggered_by_external_id)
           values ($1, $2, 'fix', $3, 'issue', 'main', 'queued', 'webhook', $4, '/fix', $5)`,
          [orgId, proj.rows[0]?.id, `dev/${slug}#1`, comment, external],
        );
      }
      await client.query(`insert into audit_log (org_id, action) values ($1, 'old.entry')`, [orgId]);
      if (slug === 'org-b') {
        // More matching runs than one backfill batch (1000), so the loop must go round again.
        await client.query(
          `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                             trigger_source, trigger_comment_id, command, triggered_by_external_id)
           select $1, $2, 'fix', $3, 'issue', 'main', 'queued', 'webhook', 'b-bulk-' || n, '/fix', $4
           from generate_series(1, ${BULK_RUNS}) as n`,
          [orgId, proj.rows[0]?.id, `dev/${slug}#1`, externalAccount],
        );
        // Owner-less runs with no linked account, as many as one batch, mixed by random id with the matching ones.
        // They never enter the backfill's candidates, so they must stay owner-less. The keyset itself only avoids
        // re-reading rows and cannot be told apart from the old loop by a result check; the bulk test below is what
        // fails if `last_id` skips a matching run or the loop stops early.
        await client.query(
          `insert into runs (org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                             trigger_source, trigger_comment_id, command, triggered_by_external_id)
           select $1, $2, 'fix', $3, 'issue', 'main', 'queued', 'webhook', 'b-skip-' || n, '/fix', 'nobody-linked'
           from generate_series(1, ${BULK_RUNS}) as n`,
          [orgId, proj.rows[0]?.id, `dev/${slug}#1`],
        );
      }
      await client.query('commit');
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    old = await startPgAt('0021_agent_auto_resume_max');
    const u = new URL(old.adminUrl);
    u.pathname = '/agentdesk';
    adminDbUrl = u.toString();
    await seedOldOrg(orgA, userA, 'ext-user-a', 'org-a');
    await seedOldOrg(orgB, userB, 'ext-user-b', 'org-b');
    // A linked account of another provider must not own a run whose board is a different provider.
    await query(
      old.ownerUrl,
      `insert into account (id, account_id, provider_id, user_id, updated_at)
       values ('acc-other', 'ext-other-provider', 'other', $1, now())`,
      [userA],
    );
    // One external commenter linked to two users is ambiguous: nobody owns that run.
    for (const userId of [userA, userB]) {
      await query(
        old.ownerUrl,
        `insert into account (id, account_id, provider_id, user_id, updated_at)
         values ($1, 'ext-shared', 'fake', $2, now())`,
        [`acc-shared-${userId}`, userId],
      );
    }
    before = await snapshot();
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('startPgAt stops before the new migrations until migrateRest runs', async () => {
    const stopped = await startPgAt('0021_agent_auto_resume_max');
    try {
      const rows = await query<{ n: string }>(
        stopped.ownerUrl,
        "select count(*)::text as n from information_schema.tables where table_name in ('roles','role_templates')",
      );
      expect(rows).toEqual([{ n: '0' }]);
      await stopped.migrateRest();
      const after = await query<{ n: string }>(stopped.ownerUrl, 'select count(*)::text as n from role_templates');
      expect(after).toEqual([{ n: '4' }]);
    } finally {
      await stopped.stop();
    }
  }, 180_000);

  it('existing audit rows of every org read project_ids as an empty array after the column migration', async () => {
    const rows = await query<{ org_id: string; project_ids: string[] }>(
      adminDbUrl,
      "select org_id, project_ids from audit_log where action = 'old.entry' order by org_id",
    );
    expect(rows.map((r) => r.org_id).sort()).toEqual([orgA, orgB].sort());
    expect(rows.every((r) => r.project_ids.length === 0)).toBe(true);
  });

  it('every existing org gets exactly the four built-in roles once, copied from the templates', async () => {
    for (const orgId of [orgA, orgB]) {
      const rows = await query<{ key: string; built_in: boolean; has_template: boolean; n: string }>(
        adminDbUrl,
        `select r.key, r.built_in, r.template_id is not null as has_template,
                (select count(*) from role_permissions rp where rp.role_id = r.id)::text as n
         from roles r where r.org_id = $1 order by r.key`,
        [orgId],
      );
      expect(rows).toEqual([
        { key: 'admin', built_in: true, has_template: true, n: '42' },
        { key: 'member', built_in: true, has_template: true, n: '6' },
        { key: 'owner', built_in: true, has_template: true, n: '44' },
        { key: 'viewer', built_in: true, has_template: true, n: '2' },
      ]);
    }
    const [total] = await query<{ n: string }>(adminDbUrl, 'select count(*)::text as n from roles');
    expect(total).toEqual({ n: '8' });
  });

  it('copied roles keep the template scopes and permission conditions', async () => {
    const rows = await query<{ key: string; assignable_scopes: string[]; own: string[] }>(
      adminDbUrl,
      `select r.key, r.assignable_scopes,
              coalesce(array_agg(rp.permission order by rp.permission) filter (where rp.condition = 'own'), '{}') as own
       from roles r left join role_permissions rp on rp.role_id = r.id
       where r.org_id = $1 group by r.id order by r.key`,
      [orgA],
    );
    expect(rows).toEqual([
      { key: 'admin', assignable_scopes: ['org', 'project'], own: [] },
      { key: 'member', assignable_scopes: ['org', 'project'], own: ['run:cancel', 'run:update', 'terminal:attach'] },
      { key: 'owner', assignable_scopes: ['org'], own: [] },
      { key: 'viewer', assignable_scopes: ['org', 'project'], own: [] },
    ]);
  });

  it('no assignment is created and member, projects and connections rows are unchanged', async () => {
    expect((await counts()).role_assignments).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it('the backfill sets owner_user_id only where a linked account of the board provider matches', async () => {
    expect(await owners()).toEqual({
      'a-linked': userA,
      'a-unlinked': null,
      'a-other-provider': null,
      'a-ambiguous': null,
      'b-linked': userB,
      'b-no-external-id': null,
    });
  });

  it('the backfill keeps going past the first batch of 1000 runs', async () => {
    const rows = await query<{ owned: string; total: string }>(
      adminDbUrl,
      `select count(*) filter (where owner_user_id = $1)::text as owned, count(*)::text as total
       from runs where trigger_comment_id like 'b-bulk-%'`,
      [userB],
    );
    expect(rows).toEqual([{ owned: String(BULK_RUNS), total: String(BULK_RUNS) }]);
  });

  it('the backfill leaves runs with no linked account owner-less', async () => {
    const rows = await query<{ owned: string; total: string }>(
      adminDbUrl,
      `select count(owner_user_id)::text as owned, count(*)::text as total
       from runs where trigger_comment_id like 'b-skip-%'`,
    );
    expect(rows).toEqual([{ owned: '0', total: String(BULK_RUNS) }]);
  });

  it('running both data migrations again changes nothing', async () => {
    const countsBefore = await counts();
    const ownersBefore = await owners();
    for (const file of FILES) {
      const text = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      const client = new pg.Client({ connectionString: old.ownerUrl });
      await client.connect();
      try {
        await client.query('begin');
        for (const statement of text.split('--> statement-breakpoint')) await client.query(statement);
        await client.query('commit');
      } finally {
        await client.end();
      }
    }
    expect(await counts()).toEqual(countsBefore);
    expect(await owners()).toEqual(ownersBefore);
  });

  it('no tenant role or template line holds a platform permission', async () => {
    for (const t of ['role_permissions', 'role_template_permissions']) {
      const [row] = await query<{ n: string }>(
        adminDbUrl,
        `select count(*)::text as n from ${t} where permission like 'platform-%'`,
      );
      expect(row, t).toEqual({ n: '0' });
    }
  });
});

describe('declined invitations migration is additive (N-7)', () => {
  const orgId = randomUUID();
  let old: Awaited<ReturnType<typeof startPgAt>>;
  let roleId: string;
  let before: unknown[];

  async function ownerTx<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }

  const readAll = () => ownerTx('select * from invitations order by email');

  beforeAll(async () => {
    old = await startPgAt('0027_backfill_run_owner');
    const [role] = await ownerTx<{ id: string }>(
      `insert into roles (org_id, key, name, assignable_scopes) values ($1, 'member', 'Member', '{org}') returning id`,
      [orgId],
    );
    roleId = role?.id ?? '';
    const rows: [string, string, string][] = [
      ['pending-7d@x.io', 'pending', "now() + interval '7 days'"],
      ['pending-1d@x.io', 'pending', "now() + interval '1 day'"],
      ['accepted@x.io', 'accepted', "now() + interval '7 days'"],
      ['revoked@x.io', 'revoked', "now() + interval '7 days'"],
      ['expired@x.io', 'expired', "now() - interval '1 day'"],
    ];
    for (const [email, status, expires] of rows) {
      await ownerTx(
        `insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
         values ($1, $2, $3, 'org', $4, ${expires}, 'u1')`,
        [orgId, email, roleId, status],
      );
    }
    before = await readAll();
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('leaves every existing row and its expires_at unchanged', async () => {
    expect(before).toHaveLength(5);
    expect(await readAll()).toEqual(before);
  });

  it('accepts a declined row and still rejects an unknown status', async () => {
    await ownerTx(
      `insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
       values ($1, 'declined@x.io', $2, 'org', 'declined', now() + interval '2 days', 'u1')`,
      [orgId, roleId],
    );
    await expect(
      ownerTx(
        `insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
         values ($1, 'bogus@x.io', $2, 'org', 'bogus', now() + interval '2 days', 'u1')`,
        [orgId, roleId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('migration 0033: platform_admins and platform_audit_log (N-2)', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;

  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  const priv = async (table: string, p: string): Promise<boolean> =>
    (await owner<{ ok: boolean }>("select has_table_privilege('agentdesk_app', $1, $2) as ok", [table, p]))[0]?.ok ===
    true;
  const insertAdmin = (email: string) => owner('insert into platform_admins (email) values ($1)', [email]);

  beforeAll(async () => {
    old = await startPgAt('0032_revoke_desk_reads_member_viewer');
    await owner(
      `insert into "user" (id, name, email, email_verified, handle) values ('u-pre', 'Pre', 'pre@x.io', true, 'pre')`,
    );
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('applies on top of 0032 with an existing user and creates both tables empty', async () => {
    expect(await owner('select * from platform_admins')).toEqual([]);
    expect(await owner('select * from platform_audit_log')).toEqual([]);
    expect(await owner('select id from "user"')).toEqual([{ id: 'u-pre' }]);
  });

  it('rejects a second entry for the same email with a unique violation', async () => {
    await insertAdmin('dup@x.io');
    await expect(insertAdmin('dup@x.io')).rejects.toMatchObject({ code: '23505' });
  });

  it.each(['Ops@x.io', '', ' ops@x.io'])('rejects the email %j with a check violation', async (email) => {
    await expect(insertAdmin(email)).rejects.toMatchObject({ code: '23514' });
  });

  it('gives the app role SELECT, INSERT and DELETE on platform_admins, and no UPDATE', async () => {
    expect(await priv('platform_admins', 'SELECT')).toBe(true);
    expect(await priv('platform_admins', 'INSERT')).toBe(true);
    expect(await priv('platform_admins', 'DELETE')).toBe(true);
    expect(await priv('platform_admins', 'UPDATE')).toBe(false);
  });

  it('gives the app role only SELECT and INSERT on platform_audit_log', async () => {
    expect(await priv('platform_audit_log', 'SELECT')).toBe(true);
    expect(await priv('platform_audit_log', 'INSERT')).toBe(true);
    expect(await priv('platform_audit_log', 'UPDATE')).toBe(false);
    expect(await priv('platform_audit_log', 'DELETE')).toBe(false);
  });

  it('indexes platform_audit_log by (created_at, id)', async () => {
    const rows = await owner<{ col: string }>(
      `select a.attname as col from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where c.relname = 'platform_audit_log_created_at_idx'
       order by array_position(i.indkey::int2[], a.attnum)`,
    );
    expect(rows.map((r) => r.col)).toEqual(['created_at', 'id']);
  });

  it('has no org_id column and no RLS on either table', async () => {
    const cols = await owner(
      `select table_name from information_schema.columns
       where table_name in ('platform_admins','platform_audit_log') and column_name = 'org_id'`,
    );
    expect(cols).toEqual([]);
    const rls = await owner<{ relrowsecurity: boolean }>(
      `select relrowsecurity from pg_class where relname in ('platform_admins','platform_audit_log')`,
    );
    expect(rls.every((r) => !r.relrowsecurity)).toBe(true);
  });
});

describe('audit:read seed migration (0035) on an upgraded database (NO-4)', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const MIGRATION = new URL('../migrations/0035_seed_audit_read.sql', import.meta.url);
  let old: Awaited<ReturnType<typeof startPgAt>>;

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

  /** The way 0026 copied the templates into an org: roles, then role_permissions, in the org's own scope. */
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

  /** `audit:read` lines per built-in role key of one org. */
  async function auditLines(orgId: string): Promise<Record<string, string[]>> {
    const rows = await owner<{ key: string; line: string }>(
      `select r.key, p.permission || '=' || p.condition as line from roles r
       join role_permissions p on p.role_id = r.id
       where r.org_id = $1 and p.permission = 'audit:read' order by 1, 2`,
      [orgId],
      orgId,
    );
    const out: Record<string, string[]> = {};
    for (const r of rows) (out[r.key] ??= []).push(r.line);
    return out;
  }

  const templateAudit = async (): Promise<{ key: string; condition: string }[]> =>
    owner(
      `select t.key, p.condition from role_templates t
       join role_template_permissions p on p.template_id = t.id where p.permission = 'audit:read' order by 1`,
    );

  /** Template rows, plus role_permissions per org (forced RLS: a count only sees rows in the org's own scope). */
  const rowCounts = async (): Promise<string[]> => {
    const [templates] = await owner<{ n: string }>(`select count(*)::text as n from role_template_permissions`);
    const out = [`templates=${templates?.n}`];
    for (const orgId of [orgA, orgB]) {
      const [perOrg] = await owner<{ n: string }>(`select count(*)::text as n from role_permissions`, [], orgId);
      out.push(`${orgId}=${perOrg?.n}`);
    }
    return out;
  };

  beforeAll(async () => {
    old = await startPgAt('0032_revoke_desk_reads_member_viewer');
    await copyTemplates(orgA);
    await copyTemplates(orgB);
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('starts with no audit:read anywhere', async () => {
    expect(await templateAudit()).toEqual([]);
    expect(await auditLines(orgA)).toEqual({});
  });

  it('adds one audit:read line to the owner and admin templates and each org copy, none to member or viewer', async () => {
    await old.migrateRest();
    expect(await templateAudit()).toEqual([
      { key: 'admin', condition: 'any' },
      { key: 'owner', condition: 'any' },
    ]);
    for (const orgId of [orgA, orgB]) {
      expect(await auditLines(orgId), orgId).toEqual({ admin: ['audit:read=any'], owner: ['audit:read=any'] });
    }
  });

  it('is idempotent: applying its SQL again changes no row count', async () => {
    const before = await rowCounts();
    for (const line of before.slice(1)) expect(line.split('=')[1], line).not.toBe('0');
    const sql = await readFile(MIGRATION, 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) await owner(statement);
    expect(await rowCounts()).toEqual(before);
    expect(await auditLines(orgA)).toEqual({ admin: ['audit:read=any'], owner: ['audit:read=any'] });
  });
});

describe('project-audit:read seed migration (0036) on an upgraded database (N-PERM)', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const orgC = randomUUID();
  const MIGRATION = new URL('../migrations/0036_seed_project_audit_read.sql', import.meta.url);
  const PERM = 'project-audit:read';
  let old: Awaited<ReturnType<typeof startPgAt>>;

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

  /** The way 0026 copied the templates into an org: roles, then role_permissions, in the org's own scope. */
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

  /** `project-audit:read` lines per built-in role key of one org. */
  async function lines(orgId: string): Promise<Record<string, string[]>> {
    const rows = await owner<{ key: string; line: string }>(
      `select r.key, p.permission || '=' || p.condition as line from roles r
       join role_permissions p on p.role_id = r.id
       where r.org_id = $1 and p.permission = $2 order by 1, 2`,
      [orgId, PERM],
      orgId,
    );
    const out: Record<string, string[]> = {};
    for (const r of rows) (out[r.key] ??= []).push(r.line);
    return out;
  }

  const rowCounts = async (): Promise<string[]> => {
    const [templates] = await owner<{ n: string }>(`select count(*)::text as n from role_template_permissions`);
    const out = [`templates=${templates?.n}`];
    for (const orgId of [orgA, orgB]) {
      const [perOrg] = await owner<{ n: string }>(`select count(*)::text as n from role_permissions`, [], orgId);
      out.push(`${orgId}=${perOrg?.n}`);
    }
    return out;
  };

  const HELD = { admin: [`${PERM}=any`], owner: [`${PERM}=any`] };

  beforeAll(async () => {
    old = await startPgAt('0035_seed_audit_read');
    await copyTemplates(orgA);
    await copyTemplates(orgB);
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('starts with no project-audit:read anywhere', async () => {
    expect(await lines(orgA)).toEqual({});
  });

  it('gives owner and admin exactly one line in each org, none to member or viewer', async () => {
    await old.migrateRest();
    for (const orgId of [orgA, orgB]) expect(await lines(orgId), orgId).toEqual(HELD);
  });

  it('is idempotent: applying its SQL again changes no row count', async () => {
    const before = await rowCounts();
    const sql = await readFile(MIGRATION, 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) await owner(statement);
    expect(await rowCounts()).toEqual(before);
    expect(await lines(orgA)).toEqual(HELD);
  });

  it('an org created afterwards copies it from the templates', async () => {
    await copyTemplates(orgC);
    expect(await lines(orgC)).toEqual(HELD);
  });
});

describe('audit project backfill migration (0039) on an upgraded database (N-BACKFILL)', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const MIGRATION = new URL('../migrations/0039_backfill_audit_project_ids.sql', import.meta.url);
  const ids = {
    p1: randomUUID(),
    p2: randomUUID(),
    pb: randomUUID(),
    run1: randomUUID(),
    deletedRun: randomUUID(),
    rule2: randomUUID(),
    agent1: randomUUID(),
    setup2: randomUUID(),
    inv: randomUUID(),
    invOrg: randomUUID(),
    runB: randomUUID(),
  };
  let old: Awaited<ReturnType<typeof startPgAt>>;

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

  /** One org with two projects (or one), their run, rule, agent, setup test, and a role to invite with. */
  async function seedOrg(orgId: string, projectIds: string[]): Promise<string> {
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await owner(
      `insert into roles (org_id, key, name, built_in, template_id, assignable_scopes)
       select $1::uuid, t.key, t.name, true, t.id, t.assignable_scopes from role_templates t`,
      [orgId],
      orgId,
    );
    const [conn] = await owner<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name)
       values ($1, 'fake', '{"code":true,"board":true}', $2, 'demo') returning id`,
      [orgId, `acct-${orgId}`],
      orgId,
    );
    for (const [i, id] of projectIds.entries()) {
      await owner(
        `insert into projects (id, org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, $2, $3, $4, $5, $5)`,
        [id, orgId, `p${i}`, `dev/${id}`, conn?.id],
        orgId,
      );
    }
    const [role] = await owner<{ id: string }>(
      `select id from roles where org_id = $1 and key = 'viewer'`,
      [orgId],
      orgId,
    );
    return role?.id ?? '';
  }

  async function addRun(orgId: string, projectId: string, id: string): Promise<void> {
    await owner(
      `insert into runs (id, org_id, project_id, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                         trigger_source, trigger_comment_id, command)
       values ($1::uuid, $2, $3, 'fix', $4, 'issue', 'main', 'queued', 'webhook', $1::text, '/fix')`,
      [id, orgId, projectId, `dev/x#${id}`],
      orgId,
    );
  }

  async function audit(
    orgId: string,
    key: string,
    action: string,
    targetType: string | null,
    targetId: string | null,
    payload: Record<string, unknown> = {},
    projectIds: string[] = [],
  ): Promise<void> {
    await owner(
      `insert into audit_log (org_id, action, target_type, target_id, payload, project_ids)
       values ($1, $2, $3, $4, $5::jsonb, $6::uuid[])`,
      [orgId, action, targetType, targetId, JSON.stringify({ ...payload, key }), projectIds],
      orgId,
    );
  }

  async function tags(orgId: string): Promise<Record<string, string[]>> {
    const rows = await owner<{ key: string; project_ids: string[] }>(
      `select payload->>'key' as key, project_ids from audit_log where org_id = $1`,
      [orgId],
      orgId,
    );
    return Object.fromEntries(rows.map((r) => [r.key, [...r.project_ids].sort()]));
  }

  beforeAll(async () => {
    old = await startPgAt('0038_audit_log_project_ids_idx');
    const roleA = await seedOrg(orgA, [ids.p1, ids.p2]);
    await seedOrg(orgB, [ids.pb]);
    await addRun(orgA, ids.p1, ids.run1);
    await addRun(orgB, ids.pb, ids.runB);
    await owner(
      `insert into agents (id, org_id, project_id, name, model) values ($1, $2, $3, 'a1', 'm')`,
      [ids.agent1, orgA, ids.p1],
      orgA,
    );
    await owner(
      `insert into rules (id, org_id, project_id, command, agent_id, skill_name) values ($1, $2, $3, '/r', $4, 'fix')`,
      [ids.rule2, orgA, ids.p2, ids.agent1],
      orgA,
    );
    await owner(
      `insert into setup_tests (id, org_id, project_id, status, script_sha256, started_by)
       values ($1, $2, $3, 'passed', 'sha', 'u1')`,
      [ids.setup2, orgA, ids.p2],
      orgA,
    );
    const inviteSql = `insert into invitations (id, org_id, email, role_id, scope_type, project_ids, status, expires_at, invited_by)
       values ($1, $2, $3, $4, $5, $6::uuid[], 'pending', now() + interval '7 days', 'u1')`;
    await owner(inviteSql, [ids.inv, orgA, 'a@example.com', roleA, 'project', [ids.p1, ids.p2]], orgA);
    await owner(inviteSql, [ids.invOrg, orgA, 'b@example.com', roleA, 'org', []], orgA);

    await audit(orgA, 'project', 'projects.update', 'projects', ids.p1);
    await audit(orgA, 'project-bad-id', 'projects.update', 'projects', 'not-a-uuid');
    await audit(orgA, 'run', 'runs.cancel', 'runs', ids.run1);
    await audit(orgA, 'run-deleted', 'runs.cancel', 'runs', ids.deletedRun);
    await audit(orgA, 'rule', 'rules.update', 'rules', ids.rule2);
    await audit(orgA, 'agent', 'agents.update', 'agents', ids.agent1);
    await audit(orgA, 'setup', 'setup-tests.create', 'setup-tests', ids.setup2);
    await audit(orgA, 'grant-project', 'assignment.granted', 'user', 'u2', {
      to: { roleKey: 'viewer', scope: { type: 'project', projectId: ids.p1 } },
    });
    await audit(orgA, 'revoke-project', 'assignment.revoked', 'user', 'u2', {
      from: { roleKey: 'viewer', scope: { type: 'project', projectId: ids.p2 } },
    });
    await audit(orgA, 'grant-org', 'assignment.granted', 'user', 'u2', {
      to: { roleKey: 'viewer', scope: { type: 'org' } },
    });
    for (const verb of ['created', 'resent', 'revoked', 'accepted', 'declined', 'expired']) {
      await audit(orgA, `inv-${verb}`, `invitation.${verb}`, 'invitation', ids.inv);
    }
    await audit(orgA, 'inv-org', 'invitation.created', 'invitation', ids.invOrg);
    await audit(orgA, 'org-route', 'PATCH members.update', 'members', 'u2');
    await audit(orgA, 'already-tagged', 'projects.update', 'projects', ids.p1, {}, [ids.p2]);
    await audit(orgB, 'b-project', 'projects.update', 'projects', ids.pb);
    await audit(orgB, 'b-run', 'runs.cancel', 'runs', ids.runB);
    await audit(orgB, 'b-foreign-run', 'runs.cancel', 'runs', ids.run1);
    // More rows than one 1000-row batch: tied by two rules, plus rows no rule can tie.
    await owner(
      `insert into audit_log (org_id, action, target_type, target_id, payload)
       select $1::uuid, 'projects.update', 'projects', $2::text, '{"key":"bulk-project"}'::jsonb from generate_series(1, 2500)
       union all
       select $1::uuid, 'runs.cancel', 'runs', $3::text, '{"key":"bulk-run"}'::jsonb from generate_series(1, 1500)
       union all
       select $1::uuid, 'runs.cancel', 'runs', 'not-a-uuid', '{"key":"bulk-untied"}'::jsonb from generate_series(1, 1200)`,
      [orgA, ids.p1, ids.run1],
      orgA,
    );
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  const count = async (orgId: string): Promise<number> =>
    Number((await owner<{ n: string }>(`select count(*)::text as n from audit_log`, [], orgId))[0]?.n);

  it('starts with every row untagged except the pre-tagged one', async () => {
    const t = await tags(orgA);
    expect(t['project']).toEqual([]);
    expect(t['already-tagged']).toEqual([ids.p2]);
  });

  it('tags each row from its target and leaves untied rows org-only', async () => {
    const before = [await count(orgA), await count(orgB)];
    await old.migrateRest();
    const a = await tags(orgA);
    const both = [ids.p1, ids.p2].sort();
    expect(a).toMatchObject({
      project: [ids.p1],
      run: [ids.p1],
      rule: [ids.p2],
      agent: [ids.p1],
      setup: [ids.p2],
      'grant-project': [ids.p1],
      'revoke-project': [ids.p2],
      'inv-created': both,
      'inv-resent': both,
      'inv-revoked': both,
      'inv-accepted': both,
      'inv-declined': both,
      'inv-expired': both,
      'project-bad-id': [],
      'run-deleted': [],
      'grant-org': [],
      'inv-org': [],
      'org-route': [],
      'already-tagged': [ids.p2],
    });
    const b = await tags(orgB);
    expect(b).toEqual({ 'b-project': [ids.pb], 'b-run': [ids.pb], 'b-foreign-run': [] });
    expect([await count(orgA), await count(orgB)]).toEqual(before);
  });

  /** Row counts per tag state for the bulk rows of org A. */
  async function bulk(): Promise<Record<string, string>> {
    const rows = await owner<{ key: string; tags: string; n: string }>(
      `select payload->>'key' as key, coalesce(array_to_string(project_ids, ','), '') as tags, count(*)::text as n
       from audit_log where org_id = $1 and payload->>'key' like 'bulk-%' group by 1, 2`,
      [orgA],
      orgA,
    );
    return Object.fromEntries(rows.map((r) => [`${r.key}|${r.tags}`, r.n]));
  }

  it('tags every row of a rule across several batches and leaves untied rows alone', async () => {
    expect(await bulk()).toEqual({
      [`bulk-project|${ids.p1}`]: '2500',
      [`bulk-run|${ids.p1}`]: '1500',
      'bulk-untied|': '1200',
    });
  });

  it('is idempotent: applying its SQL again changes no tag', async () => {
    const before = [await tags(orgA), await tags(orgB)];
    const sql = await readFile(MIGRATION, 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) await owner(statement);
    expect([await tags(orgA), await tags(orgB)]).toEqual(before);
    expect(await bulk()).toEqual({
      [`bulk-project|${ids.p1}`]: '2500',
      [`bulk-run|${ids.p1}`]: '1500',
      'bulk-untied|': '1200',
    });
  });
});

describe('organization status and the runs index on an upgraded database (migrations 0040 and 0041)', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();

  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);

  beforeAll(async () => {
    old = await startPgAt('0039_backfill_audit_project_ids');
    for (const id of [orgA, orgB]) {
      await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [id]);
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('reads existing organizations as active with no suspended_at', async () => {
    const rows = await owner<{ id: string; status: string; suspended_at: Date | null }>(
      'select id, status, suspended_at from organization where id = any($1) order by id',
      [[orgA, orgB]],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.status).toBe('active');
      expect(r.suspended_at).toBeNull();
    }
  });

  it('rejects an unknown status on organization_status_check', async () => {
    await expect(owner(`update organization set status = 'paused' where id = $1`, [orgA])).rejects.toMatchObject({
      code: '23514',
      constraint: 'organization_status_check',
    });
  });

  it('rejects suspended without a time on organization_suspended_at_check', async () => {
    await expect(owner(`update organization set status = 'suspended' where id = $1`, [orgA])).rejects.toMatchObject({
      code: '23514',
      constraint: 'organization_suspended_at_check',
    });
  });

  it('rejects active with a time on organization_suspended_at_check', async () => {
    await expect(owner(`update organization set suspended_at = now() where id = $1`, [orgA])).rejects.toMatchObject({
      code: '23514',
      constraint: 'organization_suspended_at_check',
    });
  });

  it('accepts suspended with a time', async () => {
    await owner(`update organization set status = 'suspended', suspended_at = now() where id = $1`, [orgB]);
    const rows = await owner<{ status: string }>('select status from organization where id = $1', [orgB]);
    expect(rows[0]?.status).toBe('suspended');
  });

  it('indexes runs by (org_id, queued_at)', async () => {
    const rows = await owner<{ col: string }>(
      `select a.attname as col from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where c.relname = 'runs_org_queued_idx'
       order by array_position(i.indkey::int2[], a.attnum)`,
    );
    expect(rows.map((r) => r.col)).toEqual(['org_id', 'queued_at']);
  });
});

describe('platform_org_stats definer function (migration 0042)', () => {
  const owner = (sql: string, params: unknown[] = []) => query<Record<string, unknown>>(env.ownerUrl, sql, params);

  it('is security definer, owned by agentdesk_owner, with a pinned search_path', async () => {
    expect(
      await owner(
        `select prosecdef, proconfig, pg_get_userbyid(proowner) as owner from pg_proc where proname = 'platform_org_stats'`,
      ),
    ).toEqual([{ prosecdef: true, proconfig: ['search_path=public, pg_temp'], owner: 'agentdesk_owner' }]);
  });

  it('is executable by the app role and not by PUBLIC', async () => {
    expect(
      await owner(
        `select has_function_privilege('public', 'platform_org_stats(uuid[])', 'EXECUTE') as public_exec,
                has_function_privilege('agentdesk_app', 'platform_org_stats(uuid[])', 'EXECUTE') as app_exec`,
      ),
    ).toEqual([{ public_exec: false, app_exec: true }]);
    const grants = await owner(
      `select grantee from information_schema.routine_privileges
       where routine_name = 'platform_org_stats' and privilege_type = 'EXECUTE' order by 1`,
    );
    expect(grants.map((g) => g.grantee)).toEqual(['agentdesk_app', 'agentdesk_owner']);
  });

  it('adds two narrow read policies for agentdesk_owner', async () => {
    const rows = await owner(
      `select tablename, policyname, cmd, roles::text as roles, qual from pg_policies
       where policyname = 'platform_stats_read' order by tablename`,
    );
    expect(rows).toEqual([
      {
        tablename: 'role_assignments',
        policyname: 'platform_stats_read',
        cmd: 'SELECT',
        roles: '{agentdesk_owner}',
        qual: expect.stringMatching(/scope_type = 'org'::text\)? AND \(?role_id IN .*roles.*key = 'owner'::text/s),
      },
      {
        tablename: 'roles',
        policyname: 'platform_stats_read',
        cmd: 'SELECT',
        roles: '{agentdesk_owner}',
        qual: "(key = 'owner'::text)",
      },
    ]);
  });

  it('leaves the app role without org context seeing no role or assignment rows', async () => {
    for (const table of ['role_assignments', 'roles']) {
      expect(await query<{ n: number }>(env.appUrl, `select count(*)::int as n from ${table}`)).toEqual([{ n: 0 }]);
    }
  });
});

describe('platform_audit_log.target_org_id on an upgraded database (migration 0043)', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;

  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  const priv = async (p: string): Promise<boolean> =>
    (
      await owner<{ ok: boolean }>("select has_table_privilege('agentdesk_app', 'platform_audit_log', $1) as ok", [p])
    )[0]?.ok === true;

  beforeAll(async () => {
    old = await startPgAt('0042_platform_org_stats');
    for (const action of ['platform_admin.granted', 'platform_admin.revoked']) {
      await owner(
        `insert into platform_audit_log (actor_user_id, action, target_type, target_id) values ('u-1', $1, 'platform_admin', 'x@x.io')`,
        [action],
      );
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('keeps existing audit rows with a null target_org_id', async () => {
    const rows = await owner<{ target_org_id: string | null }>('select target_org_id from platform_audit_log');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.target_org_id === null)).toBe(true);
  });

  it('adds a nullable uuid target_org_id column', async () => {
    expect(
      await owner(
        `select data_type, is_nullable from information_schema.columns
         where table_name = 'platform_audit_log' and column_name = 'target_org_id'`,
      ),
    ).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);
  });

  it('indexes platform_audit_log by (target_org_id, created_at, id)', async () => {
    const rows = await owner<{ col: string }>(
      `select a.attname as col from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where c.relname = 'platform_audit_log_target_org_idx'
       order by array_position(i.indkey::int2[], a.attnum)`,
    );
    expect(rows.map((r) => r.col)).toEqual(['target_org_id', 'created_at', 'id']);
  });

  it('leaves the app role with SELECT and INSERT only, and no RLS', async () => {
    expect(await priv('SELECT')).toBe(true);
    expect(await priv('INSERT')).toBe(true);
    expect(await priv('UPDATE')).toBe(false);
    expect(await priv('DELETE')).toBe(false);
    const rls = await owner<{ relrowsecurity: boolean }>(
      `select relrowsecurity from pg_class where relname = 'platform_audit_log'`,
    );
    expect(rls).toEqual([{ relrowsecurity: false }]);
  });
});

describe('migration 0044: project_env_vars on a database that already has projects', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  const orgId = randomUUID();
  /** Reads inside the org's context: the owner role sees tenant rows only so, or inside a definer function. */
  async function ownerInOrg<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    old = await startPgAt('0043_platform_audit_target_org');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const c = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', 'x', 'acct') returning id`,
        [orgId],
      );
      await client.query(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'pre', 'pre/p', $2, $2)`,
        [orgId, c.rows[0]?.id],
      );
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('applies, keeps the existing project and leaves it with no env rows', async () => {
    expect(await ownerInOrg('select name from projects')).toEqual([{ name: 'pre' }]);
    expect(await ownerInOrg('select * from project_env_vars')).toEqual([]);
  });

  it('gives the app role SELECT, INSERT, UPDATE and DELETE', async () => {
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const [r] = await owner<{ ok: boolean }>(
        "select has_table_privilege('agentdesk_app', 'project_env_vars', $1) as ok",
        [p],
      );
      expect(r?.ok, p).toBe(true);
    }
  });
});

describe('migration 0046: run_usage_entries and global model price tables', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  let runId = '';
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const code = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const usageInsert = (c: pg.Client, over: Record<string, unknown> = {}, id = randomUUID()) => {
    const row: Record<string, unknown> = {
      org_id: orgId,
      run_id: runId,
      source_id: id,
      model: 'm',
      input_tokens: 1,
      output_tokens: 2,
      ...over,
    };
    const keys = Object.keys(row);
    return c.query(
      `insert into run_usage_entries (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
      keys.map((k) => row[k]),
    );
  };
  const priced = {
    price_input: '3',
    price_output: '15',
    price_cache_read: '0.3',
    price_cache_write: '3.75',
    price_cache_write_long: '6',
    price_as_of: new Date('2026-11-01T00:00:00Z'),
    price_source: 'litellm',
  };

  beforeAll(async () => {
    old = await startPgAt('0044_project_env_vars');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await asOrg(async (c) => {
      const conn = await c.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', 'x', 'acct') returning id`,
        [orgId],
      );
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'pre', 'pre/p', $2, $2) returning id`,
        [orgId, conn.rows[0]?.id],
      );
      const run = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, '/fix', 'fix', '#9', 'issue', 'main', 'manual') returning id`,
        [orgId, proj.rows[0]?.id],
      );
      runId = run.rows[0]?.id ?? '';
    });
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('applies over existing runs: no usage row appears and the run is unchanged', async () => {
    const runs = await asOrg((c) => c.query('select id, command from runs'));
    expect(runs.rows).toEqual([{ id: runId, command: '/fix' }]);
    const usage = await asOrg((c) => c.query('select 1 from run_usage_entries'));
    expect(usage.rowCount).toBe(0);
  });

  it('forces RLS on run_usage_entries', async () => {
    const rows = await owner<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `select relrowsecurity, relforcerowsecurity from pg_class where relname = 'run_usage_entries'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('grants the app role exactly the planned privileges per table', async () => {
    const rows = await owner<{ table_name: string; privilege_type: string }>(
      `select table_name, privilege_type from information_schema.role_table_grants
       where grantee = 'agentdesk_app' and table_name in ('run_usage_entries','model_price_versions','model_prices')
       order by 1, 2`,
    );
    const by = (t: string) => rows.filter((r) => r.table_name === t).map((r) => r.privilege_type);
    expect(by('run_usage_entries')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    expect(by('model_price_versions')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(by('model_prices')).toEqual(['INSERT', 'SELECT']);
  });

  it('refuses UPDATE and DELETE on model_prices for the app role with 42501', async () => {
    const app = new pg.Client({ connectionString: old.appUrl });
    await app.connect();
    try {
      expect(await code(app.query('update model_prices set price_input = 1'))).toBe('42501');
      expect(await code(app.query('delete from model_prices'))).toBe('42501');
    } finally {
      await app.end();
    }
  });

  it('gives neither global table an org_id column', async () => {
    const rows = await owner(
      `select 1 from information_schema.columns
       where column_name = 'org_id' and table_name in ('model_price_versions','model_prices')`,
    );
    expect(rows).toEqual([]);
  });

  async function newVersion(isCurrent = false): Promise<string> {
    const [r] = await owner<{ id: string }>(
      `insert into model_price_versions (source, fetched_at, checked_at, entry_count, is_current)
       values ('litellm', now(), now(), 1, $1) returning id`,
      [isCurrent],
    );
    return r?.id ?? '';
  }
  const priceRow = (versionId: string, over: Record<string, string> = {}) =>
    owner(
      `insert into model_prices (version_id, provider, model_key, price_input, price_output, price_cache_read, price_cache_write, price_cache_write_long)
       values ($1, 'anthropic', $2, $3, 1, 1, 1, 1)`,
      [versionId, over.model_key ?? `m-${randomUUID()}`, over.price_input ?? '1'],
    );

  it('allows at most one current price version (23505)', async () => {
    await owner('delete from model_price_versions');
    await newVersion(true);
    expect(await code(newVersion(true))).toBe('23505');
    await newVersion(false);
    await owner('delete from model_price_versions');
  });

  it('bounds rates to 0..1000 and keeps six decimals', async () => {
    const v = await newVersion();
    expect(await code(priceRow(v, { price_input: '1000.000001' }))).toBe('23514');
    expect(await code(priceRow(v, { price_input: '-0.000001' }))).toBe('23514');
    await priceRow(v, { model_key: 'dec', price_input: '3.123456' });
    const rows = await owner<{ price_input: string }>(`select price_input from model_prices where model_key = 'dec'`);
    expect(rows).toEqual([{ price_input: '3.123456' }]);
    await owner('delete from model_price_versions where id = $1', [v]);
  });

  it('restricts model_key to the normalised charset and length', async () => {
    const v = await newVersion();
    expect(await code(priceRow(v, { model_key: 'Upper' }))).toBe('23514');
    expect(await code(priceRow(v, { model_key: '' }))).toBe('23514');
    expect(await code(priceRow(v, { model_key: 'a'.repeat(129) }))).toBe('23514');
    await priceRow(v, { model_key: 'claude-3.5-sonnet@2024:x/y' });
    await owner('delete from model_price_versions where id = $1', [v]);
  });

  it('deleting a version cascades its prices and nulls the usage pointer', async () => {
    const v = await newVersion();
    await priceRow(v);
    const id = randomUUID();
    await asOrg((c) => usageInsert(c, { ...priced, price_version_id: v }, id));
    await owner('delete from model_price_versions where id = $1', [v]);
    expect(await owner('select 1 from model_prices where version_id = $1', [v])).toEqual([]);
    const rows = await asOrg((c) =>
      c.query('select price_version_id from run_usage_entries where source_id = $1', [id]),
    );
    expect(rows.rows).toEqual([{ price_version_id: null }]);
  });

  it('refuses a usage row with a negative counter, reasoning above output, a negative rate or half-set prices (23514)', async () => {
    const attempt = (over: Record<string, unknown>) => code(asOrg((c) => usageInsert(c, over)));
    expect(await attempt({ input_tokens: -1 })).toBe('23514');
    expect(await attempt({ output_tokens: 5, reasoning_tokens: 6 })).toBe('23514');
    expect(await attempt({ ...priced, price_input: '-1' })).toBe('23514');
    expect(await attempt({ ...priced, price_as_of: null })).toBe('23514');
    expect(await attempt({ output_tokens: 5, reasoning_tokens: 5 })).toBeUndefined();
  });

  it('keeps the primary key (run_id, source_id) and cascades from the run', async () => {
    await asOrg((c) => usageInsert(c, {}, 'dup'));
    expect(await code(asOrg((c) => usageInsert(c, {}, 'dup')))).toBe('23505');
    const [pk] = await owner<{ conname: string }>(
      `select conname from pg_constraint where conrelid = 'run_usage_entries'::regclass and contype = 'p'`,
    );
    expect(pk?.conname).toBe('run_usage_entries_pkey');
    await asOrg((c) => c.query('delete from runs where id = $1', [runId]));
    const rows = await asOrg((c) => c.query('select 1 from run_usage_entries'));
    expect(rows.rowCount).toBe(0);
  });
});

describe('migration 0080: spawner trigger_config backfill', () => {
  const MIGRATION = new URL('../migrations/0080_rule_trigger_config_backfill.sql', import.meta.url);
  const BULK = 2300; // more than two 1,000-row batches
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const caseOrgId = randomUUID();
  let projectId = '';
  let otherProjectId = '';
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>, org = orgId): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const rules = (org = orgId) =>
    asOrg(
      (c) =>
        c.query(
          `select id, name, command, target, label_filter, trigger_type, trigger_config, owner_user_id from rules
           where command is null or command not like '/bulk-%' order by command nulls last, name`,
        ),
      org,
    ).then((r) => r.rows);
  const runs = (org = orgId) =>
    asOrg(
      (c) =>
        c.query(
          `select id, rule_id, command, args, trigger_type, trigger_config from runs
           where command is null or command not like '/bulk-%' order by id`,
        ),
      org,
    ).then((r) => r.rows);
  const bulkCounts = (org = orgId) =>
    asOrg(
      (c) =>
        c.query<{ rules_left: string; rules_done: string; runs_left: string; runs_done: string }>(
          `select (select count(*) from rules where command like '/bulk-%' and trigger_config is null)::text as rules_left,
                  (select count(*) from rules where command like '/bulk-%' and trigger_config is not null)::text as rules_done,
                  (select count(*) from runs where command like '/bulk-%' and trigger_config is null)::text as runs_left,
                  (select count(*) from runs where command like '/bulk-%' and trigger_config is not null)::text as runs_done`,
        ),
      org,
    ).then((r) => r.rows[0]);

  beforeAll(async () => {
    old = await startPgAt('0079_rule_triggers');
    for (const o of [orgId, otherOrgId, caseOrgId]) {
      await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [o]);
    }
    // Two old rules whose commands differ only in case: the old unique key allowed both, the new name key does not.
    await asOrg(async (c) => {
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'case', '', null, null) returning id`,
        [caseOrgId],
      );
      await c.query(
        `insert into rules (org_id, project_id, command, target, label_filter, skill_name, created_at) values
           ($1, $2, 'Fix', 'any', '{}', 'fix', '2026-01-01T00:00:00Z'),
           ($1, $2, 'fix', 'any', '{}', 'fix', '2026-01-02T00:00:00Z')`,
        [caseOrgId, proj.rows[0]?.id],
      );
    }, caseOrgId);
    const seed = async (org: string): Promise<string> =>
      asOrg(async (c) => {
        const proj = await c.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, 'pre', '', null, null) returning id`,
          [org],
        );
        const pid = proj.rows[0]?.id ?? '';
        // Rows the previous version wrote: old columns only.
        const [fix, doc] = (
          await c.query<{ id: string }>(
            `insert into rules (org_id, project_id, command, target, label_filter, skill_name) values
               ($1, $2, 'fix', 'issue', '{bug,ui}', 'fix'), ($1, $2, 'doc', 'any', '{}', 'doc') returning id`,
            [org, pid],
          )
        ).rows;
        await c.query(
          `insert into runs (org_id, project_id, rule_id, command, args, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
           values ($1, $2, $3, 'fix', null, 'fix', '#1', 'issue', 'main', 'webhook'),
                  ($1, $2, $4, 'doc', '--full', 'doc', '#2', 'issue', 'main', 'polling')`,
          [org, pid, fix?.id, doc?.id],
        );
        // Rows that already have trigger_config (written by the new version): a named command spawner whose config
        // differs from its old columns, a schedule spawner, a ticketless run and a command run.
        await c.query(
          `insert into rules (org_id, project_id, name, command, target, label_filter, skill_name, trigger_type, trigger_config)
           values ($1, $2, 'Keep', '/old-keep', 'any', '{}', 'fix', 'command',
                   '{"command":"/new-keep","target":"pr","labelFilter":["x"]}'),
                  ($1, $2, 'Nightly', null, 'any', '{}', 'fix', 'schedule', '{"cron":"0 9 * * 1","timeZone":"UTC"}')`,
          [org, pid],
        );
        await c.query(
          `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source, trigger_type, trigger_config)
           values ($1, $2, '/old-keep', 'fix', '#3', 'issue', 'main', 'webhook', 'command', '{"command":"/new-keep","args":"-x"}'),
                  ($1, $2, null, 'fix', null, null, 'main', 'schedule', 'schedule',
                   '{"cron":"0 9 * * 1","timeZone":"UTC","scheduledFor":"2030-01-01T00:00:00Z"}')`,
          [org, pid],
        );
        // More rows than one batch, each with a distinct command.
        await c.query(
          `insert into rules (org_id, project_id, command, target, label_filter, skill_name)
           select $1::uuid, $2::uuid, '/bulk-' || n, 'any', '{}', 'fix' from generate_series(1, $3::int) n`,
          [org, pid, BULK],
        );
        await c.query(
          `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
           select $1::uuid, $2::uuid, '/bulk-' || n, 'fix', '#' || n, 'issue', 'main', 'webhook' from generate_series(1, $3::int) n`,
          [org, pid, BULK],
        );
        return pid;
      }, org);
    projectId = await seed(orgId);
    otherProjectId = await seed(otherOrgId);
    await runMigrationsUpTo(old.ownerUrl, '0079_rule_triggers');
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('starts with every old row unfilled', async () => {
    expect(await bulkCounts()).toEqual({
      rules_left: String(BULK),
      rules_done: '0',
      runs_left: String(BULK),
      runs_done: '0',
    });
    const legacy = (await rules()).filter((r) => r.trigger_config === null);
    expect(legacy.map((r) => r.command)).toEqual(['doc', 'fix']);
  });

  let before: { rules: unknown[]; runs: unknown[]; otherRules: unknown[] } | undefined;

  it('fills each old rule as a command spawner from its old columns and keeps its id and runs.rule_id', async () => {
    const legacyBefore = (await rules()).filter((r) => r.trigger_config === null);
    const ruleIds = legacyBefore.map((r) => r.id as string);
    const runLinksBefore = (await runs()).filter((r) => ruleIds.includes(r.rule_id as string));
    await old.migrateRest();
    const after = await rules();
    const fix = after.find((r) => r.command === 'fix');
    const doc = after.find((r) => r.command === 'doc');
    expect(fix).toMatchObject({
      name: 'fix',
      trigger_type: 'command',
      trigger_config: { command: 'fix', target: 'issue', labelFilter: ['bug', 'ui'] },
    });
    expect(doc).toMatchObject({
      name: 'doc',
      trigger_type: 'command',
      trigger_config: { command: 'doc', target: 'any', labelFilter: [] },
    });
    expect(ruleIds.sort()).toEqual([doc?.id as string, fix?.id as string].sort());
    const runLinksAfter = (await runs()).filter((r) => ruleIds.includes(r.rule_id as string));
    expect(runLinksAfter.map((r) => [r.id, r.rule_id])).toEqual(runLinksBefore.map((r) => [r.id, r.rule_id]));
    before = { rules: after, runs: await runs(), otherRules: await rules(otherOrgId) };
  });

  it('fills each command run with { command } or { command, args }', async () => {
    const all = await runs();
    expect(all.find((r) => r.command === 'fix')).toMatchObject({
      trigger_type: 'command',
      trigger_config: { command: 'fix' },
    });
    expect(all.find((r) => r.command === 'doc')).toMatchObject({
      trigger_type: 'command',
      trigger_config: { command: 'doc', args: '--full' },
    });
  });

  it('leaves a row that already has trigger_config exactly as it is', async () => {
    const all = await rules();
    expect(all.find((r) => r.name === 'Keep')).toMatchObject({
      name: 'Keep',
      command: '/old-keep',
      trigger_config: { command: '/new-keep', target: 'pr', labelFilter: ['x'] },
    });
    expect(all.find((r) => r.name === 'Nightly')).toMatchObject({
      name: 'Nightly',
      command: null,
      trigger_type: 'schedule',
      trigger_config: { cron: '0 9 * * 1', timeZone: 'UTC' },
    });
    const allRuns = await runs();
    expect(allRuns.find((r) => r.command === '/old-keep')?.trigger_config).toEqual({
      command: '/new-keep',
      args: '-x',
    });
    const ticketless = allRuns.find((r) => r.command === null);
    expect(ticketless).toMatchObject({
      trigger_type: 'schedule',
      trigger_config: { cron: '0 9 * * 1', timeZone: 'UTC', scheduledFor: '2030-01-01T00:00:00Z' },
    });
  });

  it('names rules whose commands differ only in case apart, in created_at order, and still succeeds', async () => {
    const rows = await asOrg(
      (c) => c.query(`select command, name, trigger_config from rules order by created_at, id`),
      caseOrgId,
    );
    expect(rows.rows).toEqual([
      { command: 'Fix', name: 'Fix', trigger_config: { command: 'Fix', target: 'any', labelFilter: [] } },
      { command: 'fix', name: 'fix (2)', trigger_config: { command: 'fix', target: 'any', labelFilter: [] } },
    ]);
  });

  it('fills more rows than one batch, in every org', async () => {
    const done = { rules_left: '0', rules_done: String(BULK), runs_left: '0', runs_done: String(BULK) };
    expect(await bulkCounts()).toEqual(done);
    expect(await bulkCounts(otherOrgId)).toEqual(done);
    expect(projectId).not.toBe(otherProjectId);
    const sample = await asOrg((c) =>
      c.query(`select name, trigger_config from rules where command = $1`, [`/bulk-${BULK}`]),
    );
    expect(sample.rows).toEqual([
      { name: `/bulk-${BULK}`, trigger_config: { command: `/bulk-${BULK}`, target: 'any', labelFilter: [] } },
    ]);
  });

  it('is idempotent: applying its SQL again changes no row', async () => {
    const sql = await readFile(MIGRATION, 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) await owner(statement);
    expect(await rules()).toEqual(before?.rules);
    expect(await runs()).toEqual(before?.runs);
    expect(await rules(otherOrgId)).toEqual(before?.otherRules);
    expect((await bulkCounts()).rules_done).toBe(String(BULK));
  });

  it('writes rows that pass both config checks, so VALIDATE CONSTRAINT succeeds', async () => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query('alter table rules validate constraint rules_trigger_config_check');
      await client.query('alter table runs validate constraint runs_trigger_config_check');
      const rows = await client.query<{ conname: string; convalidated: boolean }>(
        `select conname, convalidated from pg_constraint
         where conname in ('rules_trigger_config_check','runs_trigger_config_check') order by 1`,
      );
      expect(rows.rows.every((r) => r.convalidated)).toBe(true);
      await client.query('rollback');
    } finally {
      await client.end();
    }
  });
});

describe('migrations 0047, 0048, 0049 (multiple agent configurations)', () => {
  const T0046 = '0046_run_usage_and_model_prices';
  const T0047 = '0047_agent_configs';
  const T0048 = '0048_agent_configs_backfill';
  const T0049 = '0049_agent_name_lower_key';
  const ORG1 = randomUUID();
  const ORG2 = randomUUID();
  const ids = {
    p1: randomUUID(),
    p2: randomUUID(),
    p3: randomUUID(),
    a1: randomUUID(),
    a2: randomUUID(),
    b1: randomUUID(),
    b2: randomUUID(),
    rule1: randomUUID(),
    runQueued: randomUUID(),
    runPaused: randomUUID(),
  };
  let legacy: TestPg & { migrateRest: () => Promise<void> };

  /** Runs `fn` in one transaction with the org set (the owner role is bound by forced RLS); always rolls back. */
  async function inOrg<T>(orgId: string, fn: (c: pg.Client) => Promise<T>, commit = false): Promise<T> {
    const client = new pg.Client({ connectionString: legacy.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const out = await fn(client);
      await client.query(commit ? 'commit' : 'rollback');
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      await client.end();
    }
  }

  async function rejects(orgId: string, sqlText: string, params: unknown[], code: string): Promise<void> {
    await expect(inOrg(orgId, (c) => c.query(sqlText, params))).rejects.toMatchObject({ code });
  }

  async function agentRows(orgId: string): Promise<pg.QueryResultRow[]> {
    return inOrg(orgId, async (c) => (await c.query('select * from agents order by created_at, id')).rows);
  }

  async function seedLegacy(): Promise<void> {
    await inOrg(
      ORG1,
      async (c) => {
        const conn = (
          await c.query<{ id: string }>(
            `insert into connections (org_id, provider, capabilities, external_id, account_name)
             values ($1, 'fake', '{"code":true,"board":true}', 'mig-1', 'demo') returning id`,
            [ORG1],
          )
        ).rows[0]?.id;
        for (const [pid, name, repo] of [
          [ids.p1, 'p1', 'dev/p1'],
          [ids.p3, 'p3', 'dev/p3'],
        ] as const) {
          await c.query(
            `insert into projects (id, org_id, name, repo_path, code_connection_id, board_connection_id)
             values ($1, $2, $3, $4, $5, $5)`,
            [pid, ORG1, name, repo, conn],
          );
        }
        await c.query(
          `insert into agents (id, org_id, project_id, name, model, base_url, credential_secret_name, credential_type,
             credential_updated_at, credential_set_by, max_turns, timeout_seconds, paused_keep_seconds,
             done_keep_seconds, idle_end_seconds, auto_resume_max, created_at)
           values ($1, $2, $3, 'Claude', 'sonnet', 'https://llm.example.com', 'sec-a1', 'api_key', now(), 'u1', 7,
             3600, 7200, 100, 600, 3, '2026-01-01T00:00:00Z')`,
          [ids.a1, ORG1, ids.p1],
        );
        await c.query(
          `insert into agents (id, org_id, project_id, name, model, created_at)
           values ($1, $2, $3, 'Second', 'opus', '2026-02-01T00:00:00Z')`,
          [ids.a2, ORG1, ids.p1],
        );
        await c.query(
          `insert into rules (id, org_id, project_id, command, agent_id, skill_name) values ($1, $2, $3, '/fix', $4, 'fix')`,
          [ids.rule1, ORG1, ids.p1, ids.a2],
        );
        await c.query(
          `insert into runs (id, org_id, project_id, agent_id, rule_id, command, skill_name, ticket_ref, ticket_kind,
             checkout_ref, trigger_source, status, model)
           values ($1, $2, $3, $4, $5, '/fix', 'fix', '#1', 'issue', 'main', 'manual', 'queued', 'opus'),
                  ($6, $2, $3, $4, $5, '/fix', 'fix', '#2', 'issue', 'main', 'manual', 'paused', 'opus')`,
          [ids.runQueued, ORG1, ids.p1, ids.a2, ids.rule1, ids.runPaused],
        );
      },
      true,
    );
    await inOrg(
      ORG2,
      async (c) => {
        const conn = (
          await c.query<{ id: string }>(
            `insert into connections (org_id, provider, capabilities, external_id, account_name)
             values ($1, 'fake', '{"code":true,"board":true}', 'mig-2', 'demo') returning id`,
            [ORG2],
          )
        ).rows[0]?.id;
        await c.query(
          `insert into projects (id, org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, $2, 'p2', 'dev/p2', $3, $3)`,
          [ids.p2, ORG2, conn],
        );
        await c.query(
          `insert into agents (id, org_id, project_id, name, model, timeout_seconds, paused_keep_seconds,
             done_keep_seconds, idle_end_seconds, auto_resume_max, created_at)
           values ($1, $2, $3, 'claude', 'haiku', 120, 3700, 0, 900, 0, '2026-03-01T00:00:00Z'),
                  ($4, $2, $3, 'Claude', 'haiku', 999, 4000, 5, 1000, 9, '2026-04-01T00:00:00Z')`,
          [ids.b1, ORG2, ids.p2, ids.b2],
        );
      },
      true,
    );
  }

  beforeAll(async () => {
    legacy = await startPgAt(T0046);
    // The backfill walks the organization table, so the seeded orgs need a row there.
    for (const [id, slug] of [
      [ORG1, 'mig-org-1'],
      [ORG2, 'mig-org-2'],
    ] as const) {
      await query(legacy.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $2, $2, now())`, [
        id,
        slug,
      ]);
    }
    await seedLegacy();
  }, 180_000);

  afterAll(async () => {
    await legacy?.stop();
  });

  const LEGACY_COLUMNS = [
    'id',
    'name',
    'model',
    'base_url',
    'credential_secret_name',
    'credential_type',
    'max_turns',
    'timeout_seconds',
    'paused_keep_seconds',
    'done_keep_seconds',
    'idle_end_seconds',
    'auto_resume_max',
  ];
  let before: { org1: pg.QueryResultRow[]; org2: pg.QueryResultRow[] };
  let countsBefore: Record<string, number>;

  /** Row counts over every seeded org (the owner role is bound by forced RLS; runs and projects have a read-all definer policy, so they are counted once). */
  async function counts(): Promise<Record<string, number>> {
    const out: Record<string, number> = { agents: 0, rules: 0 };
    for (const org of [ORG1, ORG2]) {
      for (const table of Object.keys(out)) {
        const rows = await inOrg(
          org,
          async (c) => (await c.query<{ n: string }>(`select count(*) n from ${table}`)).rows,
        );
        out[table] = (out[table] ?? 0) + Number(rows[0]?.n);
      }
    }
    const runs = await query<{ n: string }>(legacy.ownerUrl, 'select count(*) n from runs');
    const projects = await query<{ n: string }>(legacy.ownerUrl, 'select count(*) n from projects');
    return { ...out, runs: Number(runs[0]?.n), projects: Number(projects[0]?.n) };
  }

  function pick(rows: pg.QueryResultRow[], cols: string[], skip: string[] = []): unknown[] {
    return rows.map((r) => Object.fromEntries(cols.filter((c) => !skip.includes(c)).map((c) => [c, r[c]])));
  }

  it('0047 adds the columns, defaults and checks and leaves every legacy row untouched', async () => {
    before = { org1: await agentRows(ORG1), org2: await agentRows(ORG2) };
    countsBefore = await counts();
    expect(countsBefore).toEqual({ agents: 4, rules: 1, runs: 2, projects: 3 });
    await runMigrationsUpTo(legacy.ownerUrl, T0047);

    const cols = await query<{ table_name: string; column_name: string; is_nullable: string; column_default: string }>(
      legacy.ownerUrl,
      `select table_name, column_name, is_nullable, column_default from information_schema.columns
       where (table_name = 'agents' and column_name in ('account_label','is_default','last_test_status','last_test_at'))
          or (table_name = 'projects' and column_name in ('timeout_seconds','paused_keep_seconds','done_keep_seconds','idle_end_seconds','auto_resume_max'))
          or (table_name = 'runs' and column_name = 'agent_name')
          or (table_name = 'rules' and column_name = 'agent_id')
       order by table_name, column_name`,
    );
    const by = Object.fromEntries(cols.map((c) => [`${c.table_name}.${c.column_name}`, c]));
    expect(by['agents.account_label']).toMatchObject({ is_nullable: 'YES' });
    expect(by['agents.is_default']).toMatchObject({ is_nullable: 'NO', column_default: 'false' });
    expect(by['agents.last_test_status']).toMatchObject({ is_nullable: 'YES' });
    expect(by['agents.last_test_at']).toMatchObject({ is_nullable: 'YES' });
    expect(by['runs.agent_name']).toMatchObject({ is_nullable: 'YES' });
    expect(by['rules.agent_id']).toMatchObject({ is_nullable: 'YES' });
    const defaults = {
      timeout_seconds: '86400',
      paused_keep_seconds: '604800',
      done_keep_seconds: '86400',
      idle_end_seconds: '1800',
      auto_resume_max: '5',
    };
    for (const [name, def] of Object.entries(defaults)) {
      expect(by[`projects.${name}`], name).toMatchObject({ is_nullable: 'NO', column_default: def });
    }

    expect(await counts()).toEqual(countsBefore);
    expect(pick(await agentRows(ORG1), LEGACY_COLUMNS)).toEqual(pick(before.org1, LEGACY_COLUMNS));
    expect(pick(await agentRows(ORG2), LEGACY_COLUMNS)).toEqual(pick(before.org2, LEGACY_COLUMNS));
    const legacyAgents = [...(await agentRows(ORG1)), ...(await agentRows(ORG2))];
    for (const a of legacyAgents) {
      expect(a).toMatchObject({ account_label: null, is_default: false, last_test_status: null, last_test_at: null });
    }
  });

  it('0047 has no data statement on runs or rules', async () => {
    const sqlText = await readFile(new URL('../migrations/0047_agent_configs.sql', import.meta.url), 'utf8');
    expect(sqlText).not.toMatch(/\b(update|delete\s+from|insert\s+into)\s+"?(runs|rules)"?/i);
  });

  it('0047 checks: widened credential type, last test status, account label, default index, project limits', async () => {
    const newAgent = (extra: string, value: unknown): [string, unknown[]] => [
      `insert into agents (org_id, project_id, name, model, ${extra}) values ($1, $2, $3, 'm', $4)`,
      [ORG1, ids.p3, `x-${randomUUID()}`, value],
    ];
    // accepted
    await inOrg(ORG1, async (c) => {
      for (const [col, v] of [
        ['credential_type', 'auth_json'],
        ['credential_type', 'oauth_token'],
        ['credential_type', 'api_key'],
        ['last_test_status', 'ok'],
        ['last_test_status', 'rejected'],
        ['last_test_status', 'unreachable'],
        ['last_test_status', 'invalid'],
        ['last_test_status', 'unsupported'],
        ['account_label', 'a'],
        ['account_label', 'x'.repeat(256)],
      ] as const) {
        const [s, p] = newAgent(col, v);
        await c.query(s, p);
      }
    });
    // refused
    for (const [col, v] of [
      ['credential_type', 'password'],
      ['last_test_status', 'maybe'],
      ['account_label', ''],
      ['account_label', 'x'.repeat(257)],
    ] as const) {
      const [s, p] = newAgent(col, v);
      await rejects(ORG1, s, p, '23514');
    }
    await rejects(
      ORG1,
      'insert into agents (org_id, project_id, name, model) values ($1, $2, $3, $4)',
      [ORG1, ids.p3, '', 'm'],
      '23514',
    );
    await rejects(
      ORG1,
      'insert into agents (org_id, project_id, name, model) values ($1, $2, $3, $4)',
      [ORG1, ids.p3, 'n'.repeat(257), 'm'],
      '23514',
    );
    // one default per project
    await rejects(
      ORG1,
      `insert into agents (org_id, project_id, name, model, is_default) values ($1, $2, 'd1', 'm', true), ($1, $2, 'd2', 'm', true)`,
      [ORG1, ids.p3],
      '23505',
    );
    // project limits
    const limitCases: [string, number, number][] = [
      ['timeout_seconds', 59, 604801],
      ['paused_keep_seconds', 3599, 2592001],
      ['done_keep_seconds', -1, 604801],
      ['idle_end_seconds', 299, 604801],
      ['auto_resume_max', -1, 11],
    ];
    for (const [col, low, high] of limitCases) {
      for (const bad of [low, high]) {
        await rejects(ORG1, `update projects set ${col} = $1 where id = $2`, [bad, ids.p3], '23514');
      }
    }
    // every project check is validated
    const unvalidated = await query<{ conname: string }>(
      legacy.ownerUrl,
      `select conname from pg_constraint where not convalidated and conrelid in ('projects'::regclass, 'agents'::regclass)`,
    );
    expect(unvalidated).toEqual([]);
  });

  it('0048 sets exactly one default per project (the oldest agent) and copies its limits to the project', async () => {
    await runMigrationsUpTo(legacy.ownerUrl, T0048);
    const org1 = await agentRows(ORG1);
    expect(org1.filter((a) => a.is_default).map((a) => a.id)).toEqual([ids.a1]);
    const org2 = await agentRows(ORG2);
    expect(org2.filter((a) => a.is_default).map((a) => a.id)).toEqual([ids.b1]);
    const projects = async (org: string): Promise<pg.QueryResultRow[]> =>
      inOrg(org, async (c) => (await c.query('select * from projects where org_id = $1 order by name', [org])).rows);
    const [p1, p3] = await projects(ORG1);
    expect(p1).toMatchObject({
      timeout_seconds: 3600,
      paused_keep_seconds: 7200,
      done_keep_seconds: 100,
      idle_end_seconds: 600,
      auto_resume_max: 3,
    });
    // no agent: nothing to copy, the column defaults stay and no default agent exists
    expect(p3).toMatchObject({
      timeout_seconds: 86400,
      paused_keep_seconds: 604800,
      done_keep_seconds: 86400,
      idle_end_seconds: 1800,
      auto_resume_max: 5,
    });
    const [p2] = await projects(ORG2);
    expect(p2).toMatchObject({
      timeout_seconds: 120,
      paused_keep_seconds: 3700,
      done_keep_seconds: 0,
      idle_end_seconds: 900,
      auto_resume_max: 0,
    });
  });

  it('0048 renames the case-only duplicate with a (2) suffix and changes nothing else on agents, rules or runs', async () => {
    const org2 = await agentRows(ORG2);
    expect(org2.map((a) => a.name)).toEqual(['claude', 'Claude (2)']);
    expect(pick(await agentRows(ORG1), LEGACY_COLUMNS)).toEqual(pick(before.org1, LEGACY_COLUMNS));
    expect(pick(org2, LEGACY_COLUMNS, ['name'])).toEqual(pick(before.org2, LEGACY_COLUMNS, ['name']));
    const [rule] = await inOrg(ORG1, async (c) => (await c.query('select * from rules')).rows);
    expect(rule).toMatchObject({ id: ids.rule1, agent_id: ids.a2 });
    const runs = await inOrg(ORG1, async (c) => (await c.query('select * from runs order by ticket_ref')).rows);
    expect(runs.map((r) => [r.id, r.agent_id, r.status, r.model, r.agent_name])).toEqual([
      [ids.runQueued, ids.a2, 'queued', 'opus', null],
      [ids.runPaused, ids.a2, 'paused', 'opus', null],
    ]);
    await inOrg(ORG1, async (c) => {
      await c.query('update rules set agent_id = null where id = $1', [ids.rule1]);
      const r = await c.query<{ agent_id: string | null }>('select agent_id from rules where id = $1', [ids.rule1]);
      expect(r.rows[0]?.agent_id).toBeNull();
    });
  });

  it('0048 applied twice gives the same result, has no delete from agents, and keeps the old project untouched', async () => {
    const sqlText = await readFile(new URL('../migrations/0048_agent_configs_backfill.sql', import.meta.url), 'utf8');
    expect(sqlText).not.toMatch(/delete\s+from\s+"?agents"?/i);
    const snapshot = async (): Promise<unknown> => ({
      org1: await agentRows(ORG1),
      org2: await agentRows(ORG2),
      projects: await inOrg(
        ORG1,
        async (c) => (await c.query('select * from projects where org_id = $1 order by name', [ORG1])).rows,
      ),
    });
    const first = await snapshot();
    const owner = new pg.Client({ connectionString: legacy.ownerUrl });
    await owner.connect();
    try {
      // The statements run as the table owner under forced RLS, so they must work without an org set.
      for (const stmt of sqlText.split('--> statement-breakpoint')) await owner.query(stmt);
      for (const stmt of sqlText.split('--> statement-breakpoint')) await owner.query(stmt);
    } finally {
      await owner.end();
    }
    expect(await snapshot()).toEqual(first);
  });

  it('0049 makes agent names unique ignoring case, keeps the old key, and keeps the old limit columns', async () => {
    await runMigrationsUpTo(legacy.ownerUrl, T0049);
    await rejects(
      ORG1,
      `insert into agents (org_id, project_id, name, model) values ($1, $2, 'CLAUDE', 'm')`,
      [ORG1, ids.p1],
      '23505',
    );
    // other projects may reuse the name
    await inOrg(ORG1, (c) =>
      c.query(`insert into agents (org_id, project_id, name, model) values ($1, $2, 'CLAUDE', 'm')`, [ORG1, ids.p3]),
    );
    const idx = await query<{ indexname: string; indexdef: string }>(
      legacy.ownerUrl,
      `select indexname, indexdef from pg_indexes where indexname in ('agents_project_name_lower_key','agents_project_default_key','agents_project_name_key')
       union all select conname, '' from pg_constraint where conname = 'agents_project_name_key' order by 1`,
    );
    const names = idx.map((i) => i.indexname);
    expect(names).toContain('agents_project_name_lower_key');
    expect(names).toContain('agents_project_name_key');
    expect(idx.find((i) => i.indexname === 'agents_project_name_lower_key')?.indexdef).toContain('lower(name)');
    expect(idx.find((i) => i.indexname === 'agents_project_default_key')?.indexdef).toContain('WHERE is_default');

    const cols = await query<{ column_name: string }>(
      legacy.ownerUrl,
      `select column_name from information_schema.columns where table_name = 'agents'`,
    );
    const names2 = cols.map((c) => c.column_name);
    for (const old of [
      'timeout_seconds',
      'paused_keep_seconds',
      'done_keep_seconds',
      'idle_end_seconds',
      'auto_resume_max',
    ]) {
      expect(names2).toContain(old);
    }
    expect(names2).not.toContain('options');
    const providers = await query<{ provider: string }>(
      legacy.ownerUrl,
      `select provider from agents where provider in ('antigravity','opencode')`,
    );
    expect(providers).toEqual([]);
  });
});

describe('migration 0058: runs.prompt_template', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();

  beforeAll(async () => {
    old = await startPgAt('0056_change_request_ref');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const c = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', 'fake', 'acct') returning id`,
        [orgId],
      );
      const p = await client.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'p', 'fake/repo', $2, $2) returning id`,
        [orgId, c.rows[0]?.id],
      );
      await client.query(
        `insert into runs (org_id, project_id, command, ticket_ref, ticket_kind, ticket_number, checkout_ref, trigger_source)
         values ($1, $2, 'c', '#1', 'issue', 1, 'main', 'webhook')`,
        [orgId, p.rows[0]?.id],
      );
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('adds runs.prompt_template as a nullable text column', async () => {
    const rows = await query<{ is_nullable: string; data_type: string }>(
      old.ownerUrl,
      `select is_nullable, data_type from information_schema.columns
       where table_name = 'runs' and column_name = 'prompt_template'`,
    );
    expect(rows).toEqual([{ is_nullable: 'YES', data_type: 'text' }]);
  });

  it('reads null for runs that existed before the migration', async () => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<{ prompt_template: string | null }>('select prompt_template from runs');
      await client.query('rollback');
      expect(r.rows).toEqual([{ prompt_template: null }]);
    } finally {
      await client.end();
    }
  });
});

describe('migrations 0062 and 0063: provider user mappings, and OAuth connections deleted', () => {
  const PERMS = ['connection-user-mapping:create', 'connection-user-mapping:delete', 'connection-user-mapping:read'];
  const orgA = randomUUID();
  const orgB = randomUUID();
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const ids: Record<string, string> = {};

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

  const one = async (sql: string, params: unknown[], orgId: string): Promise<string> => {
    const row = (await owner<{ id: string }>(sql, params, orgId))[0];
    if (!row) throw new Error('insert returned no row');
    return row.id;
  };

  /** The way 0026 copied the templates into an org: roles, then role_permissions, in the org's own scope. */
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

  /** `connection-user-mapping:*` lines per built-in role key of one org. */
  async function lines(orgId: string): Promise<Record<string, string[]>> {
    const rows = await owner<{ key: string; line: string }>(
      `select r.key, p.permission || '=' || p.condition as line from roles r
       join role_permissions p on p.role_id = r.id
       where r.org_id = $1 and p.permission like 'connection-user-mapping:%' order by 1, 2`,
      [orgId],
      orgId,
    );
    const out: Record<string, string[]> = {};
    for (const r of rows) (out[r.key] ??= []).push(r.line);
    return out;
  }

  const connection = (orgId: string, name: string, config: object): Promise<string> =>
    one(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, config)
       values ($1, 'fake', '{"code":true,"board":true}', $2, $2, $3) returning id`,
      [orgId, name, JSON.stringify(config)],
      orgId,
    );

  const project = (orgId: string, name: string, code: string, board: string): Promise<string> =>
    one(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, $2, $2, $3, $4) returning id`,
      [orgId, name, code, board],
      orgId,
    );

  const run = (orgId: string, projectId: string): Promise<string> =>
    one(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
      [orgId, projectId],
      orgId,
    );

  beforeAll(async () => {
    old = await startPgAt('0061_inbound_events_project_key');
    await copyTemplates(orgA);
    await copyTemplates(orgB);
    const person = await connection(orgA, 'person', { method: 'person' });
    const token = await connection(orgA, 'token', { method: 'token' });
    const app = await connection(orgA, 'app', { method: 'app' });
    const none = await connection(orgA, 'none', {});
    const personB = await connection(orgB, 'personB', { method: 'person' });
    const tokenB = await connection(orgB, 'tokenB', { method: 'token' });
    const boardPerson = await project(orgA, 'board-person', token, person);
    await project(orgA, 'code-person', person, token);
    await project(orgA, 'both-person', person, person);
    const tokenOnly = await project(orgA, 'token-only', token, app);
    await project(orgA, 'none-only', none, none);
    await project(orgB, 'person-b', personB, tokenB);
    await project(orgB, 'kept-b', tokenB, tokenB);
    await run(orgA, boardPerson);
    ids.keptRun = await run(orgA, tokenOnly);
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0062 gives owner and admin the three mapping permissions in every org, nobody else', async () => {
    const held = { admin: PERMS.map((p) => `${p}=any`), owner: PERMS.map((p) => `${p}=any`) };
    expect(await lines(orgA)).toEqual(held);
    expect(await lines(orgB)).toEqual(held);
    const templates = await owner<{ key: string; n: string }>(
      `select t.key, count(*)::text as n from role_template_permissions p join role_templates t on t.id = p.template_id
       where p.permission like 'connection-user-mapping:%' group by t.key order by 1`,
    );
    expect(templates).toEqual([
      { key: 'admin', n: '3' },
      { key: 'owner', n: '3' },
    ]);
  });

  it('0062 is idempotent: applying its seed again adds no permission line', async () => {
    const sql = await readFile(new URL('../migrations/0062_provider_user_mappings.sql', import.meta.url), 'utf8');
    const before = await lines(orgA);
    const seed = sql
      .split('--> statement-breakpoint')
      .filter((s) => /role_template_permissions|role_permissions/.test(s));
    expect(seed.length).toBeGreaterThan(0);
    for (const statement of seed) await owner(statement);
    expect(await lines(orgA)).toEqual(before);
  });

  it('0062 adds the author columns to inbound_events as nullable text', async () => {
    const cols = await owner<{ column_name: string; data_type: string; is_nullable: string }>(
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_name = 'inbound_events' and column_name in ('author_external_id', 'mapped_user_id') order by 1`,
    );
    expect(cols).toEqual([
      { column_name: 'author_external_id', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'mapped_user_id', data_type: 'text', is_nullable: 'YES' },
    ]);
  });

  it('0063 deletes projects (and their runs) on a person connection, on either side, and that connection', async () => {
    const projects = await owner<{ name: string }>(
      `select name from projects where org_id = $1 order by name`,
      [orgA],
      orgA,
    );
    expect(projects.map((p) => p.name)).toEqual(['none-only', 'token-only']);
    const runs = await owner<{ id: string }>(`select id from runs where org_id = $1`, [orgA], orgA);
    expect(runs.map((r) => r.id)).toEqual([ids.keptRun]);
    const conns = await owner<{ account_name: string }>(
      `select account_name from connections where org_id = $1 order by account_name`,
      [orgA],
      orgA,
    );
    expect(conns.map((c) => c.account_name)).toEqual(['app', 'none', 'token']);
  });

  it('0063 does the same in every org and keeps the token connections and their projects', async () => {
    const projects = await owner<{ name: string }>(
      `select name from projects where org_id = $1 order by name`,
      [orgB],
      orgB,
    );
    expect(projects.map((p) => p.name)).toEqual(['kept-b']);
    const conns = await owner<{ account_name: string }>(
      `select account_name from connections where org_id = $1`,
      [orgB],
      orgB,
    );
    expect(conns.map((c) => c.account_name)).toEqual(['tokenB']);
  });
});

describe('applied migrations are immutable', () => {
  it('every migration in the checksum list still has the checksum it had when it was applied', async () => {
    const list = await readFile(new URL('./applied-migrations.sha256', import.meta.url), 'utf8');
    const expected = list
      .trim()
      .split('\n')
      .map((line) => line.split(/\s+/) as [string, string]);
    expect(expected).toHaveLength(65);
    for (const [sha, file] of expected) {
      const body = await readFile(new URL(`../migrations/${file}`, import.meta.url));
      expect([file, createHash('sha256').update(body).digest('hex')]).toEqual([file, sha]);
    }
  });
});

describe('migrations 0065 and 0066 on old-schema data', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = { project: '', connection: '' };

  beforeAll(async () => {
    old = await startPgAt('0064_drop_linked_accounts');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const c = await client.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake', '{"code":true,"board":true}', 'old-acct', 'acct') returning id`,
        [orgId],
      );
      ids.connection = c.rows[0]?.id ?? '';
      const p = await client.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'p', 'old/repo', $2, $2) returning id`,
        [orgId, ids.connection],
      );
      ids.project = p.rows[0]?.id ?? '';
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('the journal applies 0065 and 0066, gives the connection its project as owner and still resolves it', async () => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const owner = await client.query<{ owner_project_id: string | null }>(
        'select owner_project_id from connections where id = $1',
        [ids.connection],
      );
      expect(owner.rows).toEqual([{ owner_project_id: ids.project }]);
      const resolved = await client.query<{ project_id: string }>(
        `select project_id from resolve_project('fake', 'old-acct', 'old/repo', 'code')`,
      );
      expect(resolved.rows).toEqual([{ project_id: ids.project }]);
      await client.query('commit');
    } finally {
      await client.end();
    }
  });
});

describe('migration 0069: connections.webhook_configured_at backfill', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = {
    none: '',
    registered: '',
    failed: '',
    mixed: '',
    received: '',
    polled: '',
    codeHeard: '',
    codeSideless: '',
    codeOtherProvider: '',
    boardSideless: '',
  };

  const insertConnection = async (client: pg.Client, externalId: string): Promise<string> => {
    const p = await client.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, $2, '', null, null) returning id`,
      [orgId, `owner-${externalId}`],
    );
    const c = await client.query<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
       values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct', $3) returning id`,
      [orgId, externalId, p.rows[0]?.id],
    );
    return c.rows[0]?.id ?? '';
  };
  const target = (client: pg.Client, connectionId: string, path: string, status: string) =>
    client.query(`insert into webhook_targets (org_id, connection_id, path, status) values ($1, $2, $3, $4)`, [
      orgId,
      connectionId,
      path,
      status,
    ]);

  const event = async (client: pg.Client, boardConnectionId: string, channel: string) => {
    const p = await client.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, board_path, board_connection_id)
       values ($1, $2, '', 'board/1', $3) returning id`,
      [orgId, `board-${randomUUID()}`, boardConnectionId],
    );
    await client.query(
      `insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, side)
       values ('fake', $1, $2, $3, $4, 'started', 'board')`,
      [channel, randomUUID(), orgId, p.rows[0]?.id],
    );
  };

  // A project with the given code and board connections that received one webhook delivery.
  const codeEvent = async (
    client: pg.Client,
    codeConnectionId: string,
    boardConnectionId: string | null,
    eventProvider: string,
    side: string | null,
  ) => {
    const p = await client.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
       values ($1, $2, 'dev/code', $3, $4, $5) returning id`,
      [orgId, `code-${randomUUID()}`, boardConnectionId ? 'board/1' : '', codeConnectionId, boardConnectionId],
    );
    await client.query(
      `insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, side)
       values ($1, 'webhook', $2, $3, $4, 'started', $5)`,
      [eventProvider, randomUUID(), orgId, p.rows[0]?.id, side],
    );
  };

  beforeAll(async () => {
    old = await startPgAt('0068_run_repository');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      ids.none = await insertConnection(client, 'wh-none');
      ids.registered = await insertConnection(client, 'wh-registered');
      ids.failed = await insertConnection(client, 'wh-failed');
      ids.mixed = await insertConnection(client, 'wh-mixed');
      await target(client, ids.registered, 'dev/demo', 'registered');
      await target(client, ids.failed, 'dev/demo', 'failed');
      await target(client, ids.mixed, 'dev/a', 'failed');
      await target(client, ids.mixed, 'dev/b', 'registered');
      ids.received = await insertConnection(client, 'wh-received');
      ids.polled = await insertConnection(client, 'wh-polled');
      await event(client, ids.received, 'webhook');
      await event(client, ids.polled, 'poll');
      ids.codeHeard = await insertConnection(client, 'wh-code-heard');
      ids.codeSideless = await insertConnection(client, 'wh-code-sideless');
      ids.codeOtherProvider = await insertConnection(client, 'wh-code-other');
      ids.boardSideless = await insertConnection(client, 'wh-board-sideless');
      await codeEvent(client, ids.codeHeard, null, 'fake', 'code');
      // An old event with no side counts for the board only; the code connection of that project stays not ready.
      await codeEvent(client, ids.codeSideless, ids.boardSideless, 'fake', null);
      // An event of another provider does not mark a code connection of this one.
      await codeEvent(client, ids.codeOtherProvider, null, 'other', 'code');
      await client.query('commit');
    } finally {
      await client.end();
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  const configuredAt = async (): Promise<Record<string, Date | null>> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<{ id: string; webhook_configured_at: Date | null }>(
        'select id, webhook_configured_at from connections',
      );
      await client.query('commit');
      return Object.fromEntries(r.rows.map((row) => [row.id, row.webhook_configured_at]));
    } finally {
      await client.end();
    }
  };

  it('a connection with no webhook_targets row starts not ready', async () => {
    expect((await configuredAt())[ids.none]).toBeNull();
  });

  it('a connection with a registered webhook_targets row backfills as ready', async () => {
    const at = (await configuredAt())[ids.registered];
    expect(at).toBeInstanceOf(Date);
  });

  it('a connection whose only row failed stays not ready', async () => {
    expect((await configuredAt())[ids.failed]).toBeNull();
  });

  it('a connection with one registered row among failed ones backfills as ready', async () => {
    expect((await configuredAt())[ids.mixed]).toBeInstanceOf(Date);
  });

  it('a connection whose project already received a webhook delivery backfills as ready', async () => {
    expect((await configuredAt())[ids.received]).toBeInstanceOf(Date);
  });

  it('a connection whose project only polled stays not ready', async () => {
    expect((await configuredAt())[ids.polled]).toBeNull();
  });

  it('a code connection with a code-side delivery of its provider backfills as ready', async () => {
    expect((await configuredAt())[ids.codeHeard]).toBeInstanceOf(Date);
  });

  it('a code connection stays not ready when only an old side-less or other-provider delivery arrived', async () => {
    const at = await configuredAt();
    expect(at[ids.codeSideless]).toBeNull();
    expect(at[ids.codeOtherProvider]).toBeNull();
  });

  it('the board connection of a project with a side-less delivery of its provider backfills as ready', async () => {
    expect((await configuredAt())[ids.boardSideless]).toBeInstanceOf(Date);
  });
});

describe('migration 0072: provider tokens cleared from account rows', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;

  beforeAll(async () => {
    old = await startPgAt('0071_terminal_leases');
    await query(
      old.ownerUrl,
      `insert into "user" (id, name, email, handle) values ('u-tok', 'T', 'tok@example.com', 'tok')`,
    );
    await query(
      old.ownerUrl,
      `insert into account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token, password, scope, updated_at)
       values ('a-tok', 'gh-1', 'github', 'u-tok', 'gho_old', 'ghr_old', 'idt_old', 'hash', 'read:user', now())`,
    );
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('clears the access, refresh and id token of a row that already holds them and keeps the rest', async () => {
    const rows = await query<{
      access_token: string | null;
      refresh_token: string | null;
      id_token: string | null;
      password: string | null;
      scope: string | null;
    }>(old.ownerUrl, `select access_token, refresh_token, id_token, password, scope from account where id = 'a-tok'`);
    expect(rows).toEqual([
      { access_token: null, refresh_token: null, id_token: null, password: 'hash', scope: 'read:user' },
    ]);
  });
});

describe('migrations 0077 and 0078: run_activity tables and agents.provider default', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  let projectId = '';
  let runId = '';
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const code = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const item = (c: pg.Client, over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      org_id: orgId,
      project_id: projectId,
      run_id: runId,
      kind: 'task',
      item_id: `i-${randomUUID()}`,
      text: 'do it',
      status: 'running',
      source: 'declared',
      src_seq: 1,
      rev: 1,
      ...over,
    };
    const keys = Object.keys(row);
    return c.query(
      `insert into run_activity (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
      keys.map((k) => row[k]),
    );
  };
  const state = (c: pg.Client) =>
    c.query(
      `insert into run_activity_state (run_id, org_id, project_id, capabilities)
       values ($1, $2, $3, '{"task":"reported"}')`,
      [runId, orgId, projectId],
    );
  const providerDefault = async (): Promise<string | null> => {
    const rows = await owner<{ column_default: string | null }>(
      `select column_default from information_schema.columns where table_name = 'agents' and column_name = 'provider'`,
    );
    return rows[0]?.column_default ?? null;
  };

  beforeAll(async () => {
    old = await startPgAt('0076_run_failure_code_plugin_disabled');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await asOrg(async (c) => {
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'pre', '', null, null) returning id`,
        [orgId],
      );
      projectId = proj.rows[0]?.id ?? '';
      const conn = await c.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', 'x', 'acct', $2) returning id`,
        [orgId, projectId],
      );
      await c.query(
        `update projects set repo_path = 'pre/p', board_path = 'pre/p', code_connection_id = $2, board_connection_id = $2 where id = $1`,
        [projectId, conn.rows[0]?.id],
      );
      const run = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, '/fix', 'fix', '#9', 'issue', 'main', 'manual') returning id`,
        [orgId, projectId],
      );
      runId = run.rows[0]?.id ?? '';
      await c.query(`insert into agents (org_id, project_id, name, model) values ($1, $2, 'defaulted', 'm')`, [
        orgId,
        projectId,
      ]);
      await c.query(
        `insert into agents (org_id, project_id, name, model, provider) values ($1, $2, 'explicit', 'm', 'codex')`,
        [orgId, projectId],
      );
    });
    await runMigrationsUpTo(old.ownerUrl, '0077_run_activity');
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0077 backfills nothing: the existing run has no activity row and no state row', async () => {
    const act = await asOrg((c) => c.query('select 1 from run_activity'));
    const st = await asOrg((c) => c.query('select 1 from run_activity_state'));
    expect([act.rowCount, st.rowCount]).toEqual([0, 0]);
  });

  it('0077 kind check accepts focus and the other four kinds and rejects bogus (23514)', async () => {
    for (const kind of ['task', 'subagent', 'background', 'focus', 'action']) {
      await asOrg((c) => item(c, { kind }));
    }
    expect(await code(asOrg((c) => item(c, { kind: 'bogus' })))).toBe('23514');
  });

  it('0077 status, source and item_id checks reject values outside the contract (23514)', async () => {
    for (const status of ['running', 'completed', 'failed', 'cancelled']) {
      await asOrg((c) => item(c, { status }));
    }
    expect(await code(asOrg((c) => item(c, { status: 'bogus' })))).toBe('23514');
    for (const source of ['declared', 'delegated', 'observed']) {
      await asOrg((c) => item(c, { source }));
    }
    expect(await code(asOrg((c) => item(c, { source: 'bogus' })))).toBe('23514');
    expect(await code(asOrg((c) => item(c, { item_id: 'has space' })))).toBe('23514');
    expect(await code(asOrg((c) => item(c, { item_id: '' })))).toBe('23514');
    expect(await code(asOrg((c) => item(c, { item_id: 'a'.repeat(129) })))).toBe('23514');
    await asOrg((c) => item(c, { item_id: 'a'.repeat(128) }));
  });

  it('0077 primary key is (run_id, kind, item_id): a repeat is 23505, another kind with the same id is fine', async () => {
    await asOrg((c) => item(c, { kind: 'subagent', item_id: 'same' }));
    expect(await code(asOrg((c) => item(c, { kind: 'subagent', item_id: 'same' })))).toBe('23505');
    await asOrg((c) => item(c, { kind: 'background', item_id: 'same' }));
    const [pk] = await owner<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'run_activity'::regclass and contype = 'p'`,
    );
    expect(pk?.def).toBe('PRIMARY KEY (run_id, kind, item_id)');
  });

  it('0077 has the (run_id, rev) index for patch reads', async () => {
    const rows = await owner<{ indexdef: string }>(
      `select indexdef from pg_indexes where tablename = 'run_activity' and indexdef like '%(run_id, rev)%'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('0077 forces RLS with an org_isolation policy and grants the app role the run_events privileges on both tables', async () => {
    const rls = await owner<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
       where relname in ('run_activity','run_activity_state') order by 1`,
    );
    expect(rls).toEqual([
      { relname: 'run_activity', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'run_activity_state', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const pol = await owner<{ tablename: string; policyname: string }>(
      `select tablename, policyname from pg_policies where tablename in ('run_activity','run_activity_state') order by 1`,
    );
    expect(pol).toEqual([
      { tablename: 'run_activity', policyname: 'org_isolation' },
      { tablename: 'run_activity_state', policyname: 'org_isolation' },
    ]);
    const grants = await owner<{ table_name: string; privilege_type: string }>(
      `select table_name, privilege_type from information_schema.role_table_grants
       where grantee = 'agentdesk_app' and table_name in ('run_activity','run_activity_state') order by 1, 2`,
    );
    for (const t of ['run_activity', 'run_activity_state']) {
      expect(grants.filter((g) => g.table_name === t).map((g) => g.privilege_type)).toEqual([
        'DELETE',
        'INSERT',
        'SELECT',
        'UPDATE',
      ]);
    }
  });

  it('0077 the app role of org B cannot read or write org A activity rows', async () => {
    const app = new pg.Client({ connectionString: old.appUrl });
    await app.connect();
    try {
      await app.query('begin');
      await app.query("select set_config('app.org_id', $1, true)", [otherOrgId]);
      expect((await app.query('select 1 from run_activity')).rowCount).toBe(0);
      expect(await code(item(app))).toBe('42501');
      await app.query('rollback');
    } finally {
      await app.end();
    }
  });

  it('0077 run_activity_state defaults rev 0, cap_reached false and dropped 0, and is one row per run', async () => {
    await asOrg((c) => state(c));
    const rows = await asOrg((c) => c.query('select rev, cap_reached, dropped, capabilities from run_activity_state'));
    expect(rows.rows).toEqual([{ rev: '0', cap_reached: false, dropped: 0, capabilities: { task: 'reported' } }]);
    expect(await code(asOrg((c) => state(c)))).toBe('23505');
  });

  it('0077 both tables cascade when the run is deleted', async () => {
    await asOrg((c) => c.query('delete from runs where id = $1', [runId]));
    const act = await asOrg((c) => c.query('select 1 from run_activity'));
    const st = await asOrg((c) => c.query('select 1 from run_activity_state'));
    expect([act.rowCount, st.rowCount]).toEqual([0, 0]);
  });

  it('0078 drops the agents.provider default and existing rows keep their value', async () => {
    expect(await providerDefault()).toContain('claude');
    await old.migrateRest();
    expect(await providerDefault()).toBeNull();
    const rows = await asOrg((c) => c.query('select name, provider from agents order by name'));
    expect(rows.rows).toEqual([
      { name: 'defaulted', provider: 'claude' },
      { name: 'explicit', provider: 'codex' },
    ]);
    expect(
      await code(
        asOrg((c) =>
          c.query(`insert into agents (org_id, project_id, name, model) values ($1, $2, 'no-provider', 'm')`, [
            orgId,
            projectId,
          ]),
        ),
      ),
    ).toBe('23502');
  });
});

describe('migration 0079: spawner trigger_type and trigger_config, ticketless runs', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  let projectId = '';
  let legacyRuleId = '';
  let ruleId = '';
  const owner = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>, org = orgId): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const code = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const insertRow = (c: pg.Client, table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return c.query<{ id: string }>(
      `insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) returning id`,
      keys.map((k) => row[k]),
    );
  };
  const commandRule =
    (over: Record<string, unknown> = {}) =>
    (c: pg.Client) =>
      insertRow(c, 'rules', {
        org_id: orgId,
        project_id: projectId,
        name: `r-${randomUUID()}`,
        skill_name: 'fix',
        trigger_type: 'command',
        trigger_config: { command: `/c-${randomUUID()}`, target: 'any', labelFilter: [] },
        ...over,
      });
  const scheduleRule =
    (over: Record<string, unknown> = {}) =>
    (c: pg.Client) =>
      insertRow(c, 'rules', {
        org_id: orgId,
        project_id: projectId,
        name: `s-${randomUUID()}`,
        skill_name: 'fix',
        trigger_type: 'schedule',
        trigger_config: { cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
        ...over,
      });
  const run =
    (over: Record<string, unknown> = {}) =>
    (c: pg.Client) =>
      insertRow(c, 'runs', {
        org_id: orgId,
        project_id: projectId,
        checkout_ref: 'main',
        trigger_source: 'manual',
        ...over,
      });
  const ticketed = { ticket_ref: '#1', ticket_kind: 'issue' };

  beforeAll(async () => {
    old = await startPgAt('0078_agents_provider_no_default');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [otherOrgId]);
    await asOrg(async (c) => {
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'pre', '', null, null) returning id`,
        [orgId],
      );
      projectId = proj.rows[0]?.id ?? '';
      const rule = await c.query<{ id: string }>(
        `insert into rules (org_id, project_id, command, skill_name) values ($1, $2, '/old', 'fix') returning id`,
        [orgId, projectId],
      );
      legacyRuleId = rule.rows[0]?.id ?? '';
      await c.query(
        `insert into runs (org_id, project_id, rule_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, $3, '/old', 'fix', '#9', 'issue', 'main', 'webhook')`,
        [orgId, projectId, legacyRuleId],
      );
    });
    // Stop at 0079: 0080 backfills the legacy rows this block asserts are still null.
    await runMigrationsUpTo(old.ownerUrl, '0079_rule_triggers');
    ruleId = (await asOrg(scheduleRule())).rows[0]?.id ?? '';
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('keeps the rows the previous version wrote: no trigger_config, no name, trigger_type command', async () => {
    const [rule] = (
      await asOrg((c) =>
        c.query('select name, trigger_type, trigger_config, owner_user_id from rules where id = $1', [legacyRuleId]),
      )
    ).rows;
    expect(rule).toEqual({ name: null, trigger_type: 'command', trigger_config: null, owner_user_id: null });
    const [r] = (
      await asOrg((c) =>
        c.query('select trigger_type, trigger_config, rule_name from runs where rule_id = $1', [legacyRuleId]),
      )
    ).rows;
    expect(r).toEqual({ trigger_type: 'command', trigger_config: null, rule_name: null });
  });

  it('still accepts a rule written the old way, with command and no trigger_config or name', async () => {
    await asOrg((c) =>
      insertRow(c, 'rules', { org_id: orgId, project_id: projectId, command: '/legacy2', skill_name: 'fix' }),
    );
  });

  it('rules_trigger_type_check rejects an unknown type (23514) and accepts command and schedule', async () => {
    expect(await code(asOrg(commandRule({ trigger_type: 'cron' })))).toBe('23514');
    await asOrg(commandRule());
    await asOrg(scheduleRule());
  });

  it('rules_trigger_config_check rejects an extra key, a wrong JSON type and target all on new rows (23514)', async () => {
    const base = { command: '/x', target: 'any', labelFilter: [] };
    expect(await code(asOrg(commandRule({ trigger_config: { ...base, extra: 1 } })))).toBe('23514');
    expect(await code(asOrg(commandRule({ trigger_config: { ...base, command: 5 } })))).toBe('23514');
    expect(await code(asOrg(commandRule({ trigger_config: { ...base, labelFilter: 'docs' } })))).toBe('23514');
    expect(await code(asOrg(commandRule({ trigger_config: { ...base, target: 'all' } })))).toBe('23514');
    expect(await code(asOrg(commandRule({ trigger_config: { target: 'any', labelFilter: [] } })))).toBe('23514');
    expect(await code(asOrg(scheduleRule({ trigger_config: { cron: '0 9 * * 1' } })))).toBe('23514');
    expect(await code(asOrg(scheduleRule({ trigger_config: { cron: '0 9 * * 1', timeZone: 3 } })))).toBe('23514');
    expect(await code(asOrg(scheduleRule({ trigger_config: { cron: '0 9 * * 1', timeZone: 'UTC', x: 1 } })))).toBe(
      '23514',
    );
    // A command shape under the schedule type is also refused.
    expect(await code(asOrg(scheduleRule({ trigger_config: base })))).toBe('23514');
  });

  it('rules_project_trigger_command_key rejects a second command spawner with the same command and allows two schedule spawners', async () => {
    const cfg = { command: '/same', target: 'any', labelFilter: [] };
    await asOrg(commandRule({ trigger_config: cfg }));
    expect(await code(asOrg(commandRule({ trigger_config: cfg })))).toBe('23505');
    await asOrg(scheduleRule());
    await asOrg(scheduleRule());
  });

  it('rules_project_name_lower_key rejects a name that differs only by case (23505) and allows a null name twice', async () => {
    await asOrg(commandRule({ name: 'Nightly' }));
    expect(await code(asOrg(commandRule({ name: 'nightly' })))).toBe('23505');
    await asOrg((c) =>
      insertRow(c, 'rules', { org_id: orgId, project_id: projectId, command: '/n1', skill_name: 'fix' }),
    );
    await asOrg((c) =>
      insertRow(c, 'rules', { org_id: orgId, project_id: projectId, command: '/n2', skill_name: 'fix' }),
    );
  });

  it('rules.owner_user_id is a nullable FK to user with an index', async () => {
    expect(await code(asOrg(scheduleRule({ owner_user_id: 'no-such-user' })))).toBe('23503');
    const idx = await owner<{ indexname: string }>(
      `select indexname from pg_indexes where tablename = 'rules' and indexname = 'rules_owner_user_idx'`,
    );
    expect(idx).toHaveLength(1);
  });

  it('runs_trigger_config_check rejects a scheduledFor with milliseconds or an offset (23514)', async () => {
    const sched = { cron: '0 9 * * 1', timeZone: 'UTC' };
    const at = (scheduledFor: string) =>
      run({ trigger_source: 'schedule', trigger_type: 'schedule', trigger_config: { ...sched, scheduledFor } });
    expect(await code(asOrg(at('2026-12-21T02:00:00.000Z')))).toBe('23514');
    expect(await code(asOrg(at('2026-12-21T09:00:00+07:00')))).toBe('23514');
    await asOrg(at('2026-12-21T02:00:00Z'));
    expect(
      await code(asOrg(run({ trigger_type: 'command', trigger_config: { command: '/x', extra: 1 }, ...ticketed }))),
    ).toBe('23514');
    expect(
      await code(asOrg(run({ trigger_type: 'command', trigger_config: { command: '/x', args: 3 }, ...ticketed }))),
    ).toBe('23514');
    await asOrg(run({ trigger_type: 'command', trigger_config: { command: '/x', args: '--full' }, ...ticketed }));
  });

  it('runs_rule_scheduled_for_key rejects a second run for the same spawner and scheduledFor and allows two Run now runs', async () => {
    const fire = (scheduledFor?: string) =>
      run({
        rule_id: ruleId,
        trigger_source: scheduledFor ? 'schedule' : 'manual',
        trigger_type: 'schedule',
        trigger_config: { cron: '0 9 * * 1', timeZone: 'UTC', ...(scheduledFor ? { scheduledFor } : {}) },
      });
    await asOrg(fire('2030-01-01T00:00:00Z'));
    expect(await code(asOrg(fire('2030-01-01T00:00:00Z')))).toBe('23505');
    await asOrg(fire('2030-01-01T00:15:00Z'));
    await asOrg(fire());
    await asOrg(fire());
  });

  it('runs_ticket_check rejects a webhook or polling run with a null ticket and accepts schedule and manual', async () => {
    expect(await code(asOrg(run({ trigger_source: 'webhook' })))).toBe('23514');
    expect(await code(asOrg(run({ trigger_source: 'polling' })))).toBe('23514');
    expect(await code(asOrg(run({ trigger_source: 'manual', ticket_ref: '#1' })))).toBe('23514');
    await asOrg(run({ trigger_source: 'schedule' }));
    const [row] = (await asOrg(run({ trigger_source: 'manual', rule_name: 'Nightly' }))).rows;
    const read = await asOrg((c) =>
      c.query('select ticket_ref, ticket_kind, command, rule_name from runs where id = $1', [row?.id]),
    );
    expect(read.rows).toEqual([{ ticket_ref: null, ticket_kind: null, command: null, rule_name: 'Nightly' }]);
  });

  it('runs_trigger_source_check accepts schedule and still rejects an unknown source', async () => {
    await asOrg(run({ trigger_source: 'schedule' }));
    expect(await code(asOrg(run({ trigger_source: 'cron', ...ticketed })))).toBe('23514');
  });

  it('adds both config checks NOT VALID and changes no row', async () => {
    const rows = await owner<{ conname: string; convalidated: boolean }>(
      `select conname, convalidated from pg_constraint
       where conname in ('rules_trigger_config_check','runs_trigger_config_check') order by 1`,
    );
    expect(rows).toEqual([
      { conname: 'rules_trigger_config_check', convalidated: false },
      { conname: 'runs_trigger_config_check', convalidated: false },
    ]);
    const [rule] = (await asOrg((c) => c.query('select name, trigger_config from rules where id = $1', [legacyRuleId])))
      .rows;
    expect(rule).toEqual({ name: null, trigger_config: null });
  });

  it('org B cannot read org A spawners or ticketless runs', async () => {
    const rules = await asOrg((c) => c.query('select 1 from rules'), otherOrgId);
    const runs = await asOrg((c) => c.query('select 1 from runs'), otherOrgId);
    expect([rules.rowCount, runs.rowCount]).toEqual([0, 0]);
  });
});

describe('migration 0081 runners schema', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  let projA = '';
  let projNoDefault = '';
  const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    query<T>(env.ownerUrl, sql, params);
  /** Runs statements inside the org's RLS context, as the table owner or (url = appUrl) as the app role. */
  async function asOrg<T>(org: string, fn: (c: pg.Client) => Promise<T>, url = env.ownerUrl): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const code = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const insertRow = async (c: pg.Client, table: string, row: Record<string, unknown>): Promise<string> => {
    const keys = Object.keys(row);
    const r = await c.query<{ id: string }>(
      `insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) returning id`,
      keys.map((k) => row[k]),
    );
    return r.rows[0]?.id ?? '';
  };
  const runner = (c: pg.Client, over: Record<string, unknown> = {}, org = orgA, project = projA) =>
    insertRow(c, 'runners', { org_id: org, project_id: project, name: `r-${randomUUID()}`, ...over });
  const envVar = (c: pg.Client, over: Record<string, unknown>) =>
    insertRow(c, 'project_env_vars', {
      org_id: orgA,
      project_id: projA,
      name: 'FOO',
      kind: 'plain',
      value: 'v',
      size_bytes: 4,
      updated_by: 'u1',
      ...over,
    });
  const version = (c: pg.Client, over: Record<string, unknown>) =>
    insertRow(c, 'setup_script_versions', {
      org_id: orgA,
      project_id: projA,
      version: 1,
      body: 'echo',
      created_by: 'u1',
      ...over,
    });
  const setupTest = (c: pg.Client, over: Record<string, unknown> = {}) =>
    insertRow(c, 'setup_tests', {
      org_id: orgA,
      project_id: projA,
      status: 'queued',
      script_sha256: 'abc',
      started_by: 'u1',
      ...over,
    });
  const rule = (c: pg.Client, over: Record<string, unknown> = {}) =>
    insertRow(c, 'rules', {
      org_id: orgA,
      project_id: projA,
      name: `s-${randomUUID()}`,
      skill_name: 'fix',
      trigger_type: 'schedule',
      trigger_config: { cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
      ...over,
    });
  const run = (c: pg.Client, over: Record<string, unknown> = {}) =>
    insertRow(c, 'runs', {
      org_id: orgA,
      project_id: projA,
      checkout_ref: 'main',
      trigger_source: 'manual',
      ...over,
    });
  const project = (c: pg.Client, org: string) =>
    insertRow(c, 'projects', {
      org_id: org,
      name: `p-${randomUUID()}`,
      repo_path: '',
      code_connection_id: null,
      board_connection_id: null,
    });

  beforeAll(async () => {
    for (const o of [orgA, orgB])
      await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [o]);
    projA = await asOrg(orgA, (c) => project(c, orgA));
    projNoDefault = await asOrg(orgA, (c) => project(c, orgA));
  }, 60_000);

  it('rejects a second default runner in one project (23505) and allows one per project', async () => {
    await asOrg(orgA, (c) => runner(c, { is_default: true }));
    expect(await asOrg(orgA, (c) => code(runner(c, { is_default: true })))).toBe('23505');
    expect(await asOrg(orgA, (c) => code(runner(c, { is_default: false })))).toBeUndefined();
    expect(await asOrg(orgA, (c) => code(runner(c, { is_default: true }, orgA, projNoDefault)))).toBeUndefined();
  });

  it('rejects a 65 character name (23514) and a name that differs only in case (23505)', async () => {
    expect(await asOrg(orgA, (c) => code(runner(c, { name: 'x'.repeat(65) })))).toBe('23514');
    expect(await asOrg(orgA, (c) => code(runner(c, { name: 'x'.repeat(64) })))).toBeUndefined();
    expect(await asOrg(orgA, (c) => code(runner(c, { name: '' })))).toBe('23514');
    await asOrg(orgA, (c) => runner(c, { name: 'Big Box' }));
    expect(await asOrg(orgA, (c) => code(runner(c, { name: 'big box' })))).toBe('23505');
    expect(await asOrg(orgA, (c) => code(runner(c, { name: 'Big Box' }, orgA, projNoDefault)))).toBeUndefined();
  });

  it('rejects a description over 200 characters (23514)', async () => {
    expect(await asOrg(orgA, (c) => code(runner(c, { description: 'd'.repeat(201) })))).toBe('23514');
    expect(await asOrg(orgA, (c) => code(runner(c, { description: 'd'.repeat(200) })))).toBeUndefined();
  });

  it.each([
    ['a missing key', { cpuMillicores: 500 }],
    ['an extra key', { cpuMillicores: 500, memoryMiB: 512, gpu: 1 }],
    ['a zero cpu', { cpuMillicores: 0, memoryMiB: 512 }],
    ['a zero memory', { cpuMillicores: 500, memoryMiB: 0 }],
    ['a string value', { cpuMillicores: '500', memoryMiB: 512 }],
    ['a non-object', [500, 512]],
  ])('runners_size_check rejects %s (23514)', async (_name, size) => {
    expect(await asOrg(orgA, (c) => code(runner(c, { size: JSON.stringify(size) })))).toBe('23514');
  });

  it('runners_size_check accepts a null size and a size with both keys', async () => {
    expect(await asOrg(orgA, (c) => code(runner(c, { size: null })))).toBeUndefined();
    expect(
      await asOrg(orgA, (c) => code(runner(c, { size: JSON.stringify({ cpuMillicores: 1, memoryMiB: 1 }) }))),
    ).toBeUndefined();
  });

  it('allows the same env name on two runners and rejects it twice on one runner (23505)', async () => {
    const [r1, r2] = await asOrg(orgA, async (c) => [await runner(c), await runner(c)]);
    await asOrg(orgA, (c) => envVar(c, { runner_id: r1 }));
    expect(await asOrg(orgA, (c) => code(envVar(c, { runner_id: r2 })))).toBeUndefined();
    expect(await asOrg(orgA, (c) => code(envVar(c, { runner_id: r1 })))).toBe('23505');
  });

  it('allows the same version number on two runners and rejects it twice on one runner (23505)', async () => {
    const [r1, r2] = await asOrg(orgA, async (c) => [await runner(c), await runner(c)]);
    await asOrg(orgA, (c) => version(c, { runner_id: r1 }));
    expect(await asOrg(orgA, (c) => code(version(c, { runner_id: r2 })))).toBeUndefined();
    expect(await asOrg(orgA, (c) => code(version(c, { runner_id: r1 })))).toBe('23505');
  });

  it('the old project-level unique keys are gone and the new ones and indexes exist', async () => {
    const rows = await owner<{ name: string }>(
      `select conname as name from pg_constraint where conname in ('project_env_vars_project_name_key','setup_script_versions_project_version_key')
       union all select indexname from pg_indexes where indexname in ('project_env_vars_project_name_key','setup_script_versions_project_version_key')`,
    );
    expect(rows).toEqual([]);
    const present = await owner<{ indexname: string }>(
      `select indexname from pg_indexes where indexname in ('runners_org_idx','runners_project_name_lower_key','runners_project_default_key',
        'project_env_vars_runner_name_key','project_env_vars_runner_kind_name_idx','setup_script_versions_runner_version_key',
        'setup_tests_runner_created_idx','rules_runner_idx','runs_runner_idx') order by 1`,
    );
    expect(present.map((r) => r.indexname)).toEqual([
      'project_env_vars_runner_kind_name_idx',
      'project_env_vars_runner_name_key',
      'rules_runner_idx',
      'runners_org_idx',
      'runners_project_default_key',
      'runners_project_name_lower_key',
      'runs_runner_idx',
      'setup_script_versions_runner_version_key',
      'setup_tests_runner_created_idx',
    ]);
  });

  it('deleting a runner cascades its env rows and versions, nulls runs and setup tests and keeps runs.runner_name', async () => {
    const ids = await asOrg(orgA, async (c) => {
      const r = await runner(c, { name: 'Doomed' });
      return {
        r,
        env: await envVar(c, { runner_id: r, name: 'GONE' }),
        ver: await version(c, { runner_id: r, version: 9 }),
        test: await setupTest(c, { runner_id: r }),
        run: await run(c, { runner_id: r, runner_name: 'Doomed' }),
      };
    });
    await asOrg(orgA, (c) => c.query('delete from runners where id = $1', [ids.r]));
    const after = await asOrg(orgA, async (c) => ({
      env: (await c.query('select 1 from project_env_vars where id = $1', [ids.env])).rowCount,
      ver: (await c.query('select 1 from setup_script_versions where id = $1', [ids.ver])).rowCount,
      test: (await c.query('select runner_id from setup_tests where id = $1', [ids.test])).rows,
      run: (await c.query('select runner_id, runner_name from runs where id = $1', [ids.run])).rows,
    }));
    expect(after).toEqual({
      env: 0,
      ver: 0,
      test: [{ runner_id: null }],
      run: [{ runner_id: null, runner_name: 'Doomed' }],
    });
  });

  it('deleting a runner a spawner names is blocked (23503)', async () => {
    const r = await asOrg(orgA, (c) => runner(c));
    await asOrg(orgA, (c) => rule(c, { runner_id: r }));
    expect(await asOrg(orgA, (c) => code(c.query('delete from runners where id = $1', [r])))).toBe('23503');
  });

  it('deleting a project cascades its runners and spawners in one statement', async () => {
    const p = await asOrg(orgA, (c) => project(c, orgA));
    const r = await asOrg(orgA, (c) => runner(c, {}, orgA, p));
    await asOrg(orgA, (c) => rule(c, { project_id: p, runner_id: r }));
    await asOrg(orgA, (c) => c.query('delete from projects where id = $1', [p]));
    const left = await asOrg(orgA, async (c) => ({
      runners: (await c.query('select 1 from runners where project_id = $1', [p])).rowCount,
      rules: (await c.query('select 1 from rules where project_id = $1', [p])).rowCount,
    }));
    expect(left).toEqual({ runners: 0, rules: 0 });
  });

  it('adds runs.runner_id NOT VALID and leaves runs.runner_name null by default', async () => {
    const [fk] = await owner<{ convalidated: boolean }>(
      `select convalidated from pg_constraint where conrelid = 'runs'::regclass and contype = 'f' and conname like '%runner_id%'`,
    );
    expect(fk?.convalidated).toBe(false);
    const id = await asOrg(orgA, (c) => run(c));
    const [row] = await asOrg(
      orgA,
      async (c) => (await c.query('select runner_name from runs where id = $1', [id])).rows,
    );
    expect(row).toEqual({ runner_name: null });
  });

  describe('rollout trigger, run as the app role under RLS', () => {
    it('puts a null runner_id env row, version and setup test on the project default runner', async () => {
      const p = await asOrg(orgA, (c) => project(c, orgA));
      const def = await asOrg(orgA, (c) => runner(c, { is_default: true }, orgA, p));
      const got = await asOrg(
        orgA,
        async (c) => {
          const e = await envVar(c, { project_id: p, name: 'ROLL' });
          const v = await version(c, { project_id: p, version: 1 });
          const t = await setupTest(c, { project_id: p });
          return {
            env: (await c.query('select runner_id from project_env_vars where id = $1', [e])).rows[0],
            ver: (await c.query('select runner_id from setup_script_versions where id = $1', [v])).rows[0],
            test: (await c.query('select runner_id from setup_tests where id = $1', [t])).rows[0],
          };
        },
        env.appUrl,
      );
      expect(got).toEqual({ env: { runner_id: def }, ver: { runner_id: def }, test: { runner_id: def } });
    });

    it('keeps an explicit runner_id', async () => {
      const p = await asOrg(orgA, (c) => project(c, orgA));
      await asOrg(orgA, (c) => runner(c, { is_default: true }, orgA, p));
      const other = await asOrg(orgA, (c) => runner(c, {}, orgA, p));
      const got = await asOrg(
        orgA,
        async (c) => {
          const e = await envVar(c, { project_id: p, name: 'EXPL', runner_id: other });
          return (await c.query('select runner_id from project_env_vars where id = $1', [e])).rows[0];
        },
        env.appUrl,
      );
      expect(got).toEqual({ runner_id: other });
    });

    it('leaves runner_id null when the project has no default runner', async () => {
      const p = await asOrg(orgA, (c) => project(c, orgA));
      await asOrg(orgA, (c) => runner(c, { is_default: false }, orgA, p));
      const none = await asOrg(
        orgA,
        async (c) => {
          const e = await envVar(c, { project_id: p, name: 'NODEF' });
          return (await c.query('select runner_id from project_env_vars where id = $1', [e])).rows[0];
        },
        env.appUrl,
      );
      expect(none).toEqual({ runner_id: null });
    });

    it("never reads another org's runner", async () => {
      const p = await asOrg(orgA, (c) => project(c, orgA));
      await asOrg(orgA, (c) => runner(c, { is_default: true }, orgA, p));
      // org A's project has a default runner; an insert under org B naming that project cannot see it.
      const got = await asOrg(
        orgB,
        async (c) => {
          const e = await envVar(c, { org_id: orgB, project_id: p, name: 'CROSS' });
          return (await c.query('select runner_id from project_env_vars where id = $1', [e])).rows[0];
        },
        env.appUrl,
      );
      expect(got).toEqual({ runner_id: null });
    });

    it('is security invoker (not definer)', async () => {
      const [fn] = await owner<{ prosecdef: boolean }>(
        `select p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'set_default_runner_id'`,
      );
      expect(fn).toEqual({ prosecdef: false });
    });
  });
});

describe('migrations 0081 and 0082 on old-schema data', () => {
  const MIGRATION = new URL('../migrations/0082_runners_backfill.sql', import.meta.url);
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const ids = { none: '', cpuOnly: '', sized: '', has: '', other: '' };
  const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>, org = orgId): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(sql: string, org = orgId) =>
    asOrg((c) => c.query<T>(sql), org).then((r) => r.rows);
  const runners = (org = orgId) =>
    rows<{ project_id: string; name: string; is_default: boolean; size: unknown }>(
      `select project_id, name, is_default, size from runners order by project_id, name`,
      org,
    );

  beforeAll(async () => {
    old = await startPgAt('0080_rule_trigger_config_backfill');
    for (const o of [orgId, otherOrgId]) {
      await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [o]);
    }
    const project = async (
      c: pg.Client,
      org: string,
      name: string,
      cpu: number | null,
      mem: number | null,
    ): Promise<string> =>
      (
        await c.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, runner_cpu_millicores, runner_memory_mib)
           values ($1, $2, '', null, null, $3, $4) returning id`,
          [org, name, cpu, mem],
        )
      ).rows[0]?.id ?? '';
    await asOrg(async (c) => {
      ids.none = await project(c, orgId, 'none', null, null);
      ids.cpuOnly = await project(c, orgId, 'cpu-only', 500, null);
      ids.sized = await project(c, orgId, 'sized', 2000, 4096);
      ids.has = await project(c, orgId, 'has', 1000, 1024);
      for (const pid of [ids.none, ids.sized]) {
        await c.query(
          `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by) values
             ($1, $2, 'PLAIN_VAR', 'plain', 'v', 1, 'u'), ($1, $2, 'SECRET_VAR', 'secret', null, 1, 'u')`,
          [orgId, pid],
        );
      }
      await c.query(
        `insert into setup_script_versions (org_id, project_id, version, body, created_by) values
           ($1, $2, 1, 'a', 'u'), ($1, $2, 2, 'b', 'u'), ($1, $2, 3, 'c', 'u')`,
        [orgId, ids.sized],
      );
      await c.query(
        `insert into setup_tests (org_id, project_id, status, script_sha256, started_by) values ($1, $2, 'passed', 'x', 'u')`,
        [orgId, ids.sized],
      );
      const rule = await c.query<{ id: string }>(
        `insert into rules (org_id, project_id, name, command, target, label_filter, skill_name, trigger_type, trigger_config)
         values ($1, $2, 'r', 'fix', 'any', '{}', 'fix', 'command', '{"command":"fix","target":"any","labelFilter":[]}') returning id`,
        [orgId, ids.sized],
      );
      expect(rule.rows).toHaveLength(1);
      await c.query(
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, 'fix', 'fix', '#1', 'issue', 'main', 'webhook')`,
        [orgId, ids.sized],
      );
    });
    await asOrg(async (c) => {
      ids.other = await project(c, otherOrgId, 'other', 750, 512);
    }, otherOrgId);
    await old.migrateRest();
    // A project that already holds a runner (as the new app version creates it) must not get a second one: drop
    // the backfilled one for 'has', add its own, then apply 0082 again further down.
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('gives each project one Default runner whose size matches the project, or is null when either value is null', async () => {
    const all = await runners();
    expect(all.map((r) => [r.project_id, r.name, r.is_default, r.size]).sort()).toEqual(
      [
        [ids.none, 'Default', true, null],
        [ids.cpuOnly, 'Default', true, null],
        [ids.sized, 'Default', true, { cpuMillicores: 2000, memoryMiB: 4096 }],
        [ids.has, 'Default', true, { cpuMillicores: 1000, memoryMiB: 1024 }],
      ].sort(),
    );
    expect((await runners(otherOrgId)).map((r) => [r.project_id, r.name, r.size])).toEqual([
      [ids.other, 'Default', { cpuMillicores: 750, memoryMiB: 512 }],
    ]);
  });

  it('sets runner_id on every env row, script version and setup test', async () => {
    const def = (pid: string) => `(select id from runners where project_id = '${pid}' and is_default)`;
    for (const table of ['project_env_vars', 'setup_script_versions', 'setup_tests']) {
      const nulls = await rows<{ n: string }>(`select count(*)::text as n from ${table} where runner_id is null`);
      expect(nulls[0]?.n, table).toBe('0');
      const wrong = await rows<{ n: string }>(
        `select count(*)::text as n from ${table} t where t.runner_id is distinct from
           (select r.id from runners r where r.project_id = t.project_id and r.is_default)`,
      );
      expect(wrong[0]?.n, table).toBe('0');
    }
    const envKinds = await rows<{ kind: string }>(
      `select kind from project_env_vars where runner_id = ${def(ids.none)} order by kind`,
    );
    expect(envKinds.map((r) => r.kind)).toEqual(['plain', 'secret']);
    const versions = await rows<{ version: number }>(
      `select version from setup_script_versions where runner_id = ${def(ids.sized)} order by version`,
    );
    expect(versions.map((r) => r.version)).toEqual([1, 2, 3]);
  });

  it('leaves rules and runs without a runner', async () => {
    expect(await rows(`select runner_id from rules`)).toEqual([{ runner_id: null }]);
    expect(await rows(`select runner_id, runner_name from runs`)).toEqual([{ runner_id: null, runner_name: null }]);
  });

  it('is idempotent and adds no second runner to a project that already has one', async () => {
    const before = await runners();
    const beforeOther = await runners(otherOrgId);
    // A project created by the new version: it has a runner of its own, not named Default.
    await asOrg(async (c) => {
      await c.query(`update runners set name = 'Mine' where project_id = $1`, [ids.has]);
    });
    const sql = await readFile(MIGRATION, 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) await owner(statement);
    const after = await runners();
    expect(after.filter((r) => r.project_id === ids.has).map((r) => r.name)).toEqual(['Mine']);
    expect(after.filter((r) => r.project_id !== ids.has)).toEqual(before.filter((r) => r.project_id !== ids.has));
    expect(await runners(otherOrgId)).toEqual(beforeOther);
    expect((await rows<{ n: string }>(`select count(*)::text as n from runners`))[0]?.n).toBe('4');
  });
});

describe('migration 0085: run comment claims and pending triggers', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = { project: '', run: '', runStarted: '' };
  const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const insertRun = async (c: pg.Client): Promise<string> =>
    (
      await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
        [orgId, ids.project],
      )
    ).rows[0]?.id ?? '';
  const count = (table: string) =>
    asOrg((c) => c.query<{ n: string }>(`select count(*)::text as n from ${table}`)).then((r) => r.rows[0]?.n);

  beforeAll(async () => {
    old = await startPgAt('0084_setup_test_reserved_size');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await asOrg(async (c) => {
      ids.project =
        (
          await c.query<{ id: string }>(
            `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, 'p', '', null, null) returning id`,
            [orgId],
          )
        ).rows[0]?.id ?? '';
      ids.run = await insertRun(c);
      ids.runStarted = await insertRun(c);
    });
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0085 applies on existing runs and projects and leaves both tables empty', async () => {
    expect(await count('run_comment_claims')).toBe('0');
    expect(await count('pending_triggers')).toBe('0');
    expect(await count('runs')).toBe('2');
    expect(await count('projects')).toBe('1');
  });

  it('0085: deleting a run removes its claims', async () => {
    await asOrg(async (c) => {
      await c.query(
        `insert into run_comment_claims (org_id, project_id, run_id, comment_id) values ($1, $2, $3, 'c1')`,
        [orgId, ids.project, ids.run],
      );
      await c.query(`delete from runs where id = $1`, [ids.run]);
    });
    expect(await count('run_comment_claims')).toBe('0');
  });

  it('0085: deleting the run of a started trigger sets its run_id null', async () => {
    await asOrg(async (c) => {
      await c.query(
        `insert into pending_triggers (org_id, project_id, comment_id, side, ticket_ref, command, author, comment_created_at, channel, status, hold_until, run_id)
         values ($1, $2, 'c2', 'code', '#1', '/fix', 'bot', 'x', 'webhook', 'started', now(), $3)`,
        [orgId, ids.project, ids.runStarted],
      );
      await c.query(`delete from runs where id = $1`, [ids.runStarted]);
    });
    const rows = await asOrg((c) => c.query(`select status, run_id from pending_triggers`)).then((r) => r.rows);
    expect(rows).toEqual([{ status: 'started', run_id: null }]);
  });
});

describe('migrations 0088 to 0091: secret modes, org secret policies, delivered secrets', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = { project: '', runner: '', run: '' };
  const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    query<T>(old.ownerUrl, sql, params);
  /** Runs statements as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await fn(client);
      await client.query('commit');
      return r;
    } finally {
      await client.end();
    }
  }
  const code = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const insertVar = (c: pg.Client, name: string, kind: string, value: string | null, extra = '') =>
    c.query(
      `insert into project_env_vars (org_id, project_id, runner_id, name, kind, value, size_bytes, updated_by${extra ? ', mode, gateway' : ''})
       values ($1, $2, $3, $4, $5, $6, 10, 'u1'${extra ? ', ' + extra : ''})`,
      [orgId, ids.project, ids.runner, name, kind, value],
    );
  const modes = () =>
    asOrg((c) =>
      c.query<{ name: string; mode: string | null; gateway: unknown }>(
        `select name, mode, gateway from project_env_vars order by name`,
      ),
    ).then((r) => r.rows);

  beforeAll(async () => {
    old = await startPgAt('0087_run_comment_claims_command_digests');
    await owner(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [orgId]);
    await asOrg(async (c) => {
      ids.project =
        (
          await c.query<{ id: string }>(
            `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
             values ($1, 'p', '', null, null) returning id`,
            [orgId],
          )
        ).rows[0]?.id ?? '';
      ids.runner =
        (
          await c.query<{ id: string }>(
            `insert into runners (org_id, project_id, name, is_default) values ($1, $2, 'Default', true) returning id`,
            [orgId, ids.project],
          )
        ).rows[0]?.id ?? '';
      await insertVar(c, 'PLAIN_ONE', 'plain', 'v');
      await insertVar(c, 'SECRET_ONE', 'secret', null);
      await insertVar(c, 'SECRET_TWO', 'secret', null);
      ids.run =
        (
          await c.query<{ id: string }>(
            `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
             values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
            [orgId, ids.project],
          )
        ).rows[0]?.id ?? '';
      // A built-in owner, admin and member role copy, as an org created before this migration has them.
      for (const key of ['owner', 'admin', 'member']) {
        await c.query(
          `insert into roles (org_id, key, name, built_in, template_id, assignable_scopes)
           select $1, t.key, t.name, true, t.id, t.assignable_scopes from role_templates t where t.key = $2`,
          [orgId, key],
        );
      }
    });
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0088 backfills every secret to exposed and leaves plain variables null', async () => {
    expect(await modes()).toEqual([
      { name: 'PLAIN_ONE', mode: null, gateway: null },
      { name: 'SECRET_ONE', mode: 'exposed', gateway: null },
      { name: 'SECRET_TWO', mode: 'exposed', gateway: null },
    ]);
  });

  it('0091 stores a secret inserted without a mode as exposed, as the previous app version inserts it', async () => {
    await asOrg((c) => insertVar(c, 'S_OLD_APP', 'secret', null));
    await asOrg((c) => insertVar(c, 'P_OLD_APP', 'plain', 'v'));
    const byName = Object.fromEntries((await modes()).map((r) => [r.name, r.mode]));
    expect(byName).toMatchObject({ S_OLD_APP: 'exposed', P_OLD_APP: null });
    await asOrg((c) => c.query(`delete from project_env_vars where name in ('S_OLD_APP', 'P_OLD_APP')`));
  });

  it('0088 check rejects a plain variable with a mode, a secret without or with an unknown mode, and a bad gateway', async () => {
    const gw = `'{"hosts":["api.x.io"]}'::jsonb`;
    expect(await code(asOrg((c) => insertVar(c, 'P_MODE', 'plain', 'v', `'exposed', null`)))).toBe('23514');
    // An insert without a mode is filled (0091), so the missing mode is tried as an update.
    expect(await code(asOrg((c) => c.query(`update project_env_vars set mode = null where name = 'SECRET_ONE'`)))).toBe(
      '23514',
    );
    expect(await code(asOrg((c) => insertVar(c, 'S_BAD', 'secret', null, `'open', null`)))).toBe('23514');
    expect(await code(asOrg((c) => insertVar(c, 'S_GW_NONE', 'secret', null, `'gateway', null`)))).toBe('23514');
    expect(await code(asOrg((c) => insertVar(c, 'S_EXP_GW', 'secret', null, `'exposed', ${gw}`)))).toBe('23514');
    expect(await code(asOrg((c) => insertVar(c, 'P_GW', 'plain', 'v', `null, ${gw}`)))).toBe('23514');
  });

  it('0088 accepts the three modes, with a gateway only for gateway', async () => {
    await asOrg(async (c) => {
      await insertVar(c, 'S_GW', 'secret', null, `'gateway', '{"hosts":["api.x.io"]}'::jsonb`);
      await insertVar(c, 'S_SETUP', 'secret', null, `'setup_only', null`);
    });
    const byName = Object.fromEntries((await modes()).map((r) => [r.name, r.mode]));
    expect(byName).toMatchObject({ S_GW: 'gateway', S_SETUP: 'setup_only' });
  });

  it('0089 creates org_secret_policies with a check on the policy, forced RLS and app grants', async () => {
    expect(
      await code(
        asOrg((c) => c.query(`insert into org_secret_policies (org_id, exposed_secrets) values ($1, 'bad')`, [orgId])),
      ),
    ).toBe('23514');
    await asOrg((c) =>
      c.query(`insert into org_secret_policies (org_id, exposed_secrets) values ($1, 'owner_only')`, [orgId]),
    );
    const dup = await code(
      asOrg((c) =>
        c.query(`insert into org_secret_policies (org_id, exposed_secrets) values ($1, 'allowed')`, [orgId]),
      ),
    );
    expect(dup).toBe('23505');
    const meta = await owner<{ force: boolean; grants: string }>(
      `select c.relforcerowsecurity as force,
              (select string_agg(g.privilege_type, ',' order by g.privilege_type) from information_schema.role_table_grants g
                where g.table_name = c.relname and g.grantee = 'agentdesk_app') as grants
         from pg_class c where c.relname = 'org_secret_policies'`,
    );
    expect(meta).toEqual([{ force: true, grants: 'DELETE,INSERT,SELECT,UPDATE' }]);
  });

  it('0089 seeds secret-policy:read for owner and admin and secret-policy:update for owner only', async () => {
    const templates = await owner<{ key: string; permission: string }>(
      `select t.key, p.permission from role_template_permissions p join role_templates t on t.id = p.template_id
        where p.permission like 'secret-policy:%' order by 1, 2`,
    );
    expect(templates).toEqual([
      { key: 'admin', permission: 'secret-policy:read' },
      { key: 'owner', permission: 'secret-policy:read' },
      { key: 'owner', permission: 'secret-policy:update' },
    ]);
    const roles = await asOrg((c) =>
      c.query<{ key: string; permission: string }>(
        `select r.key, p.permission from role_permissions p join roles r on r.id = p.role_id
          where p.permission like 'secret-policy:%' order by 1, 2`,
      ),
    ).then((r) => r.rows);
    expect(roles).toEqual(templates);
  });

  it('0090 adds runs.delivered_secrets, null on existing runs', async () => {
    const rows = await asOrg((c) => c.query(`select delivered_secrets from runs where id = $1`, [ids.run])).then(
      (r) => r.rows,
    );
    expect(rows).toEqual([{ delivered_secrets: null }]);
    await asOrg((c) =>
      c.query(`update runs set delivered_secrets = '[{"name":"A","mode":"gateway"}]'::jsonb where id = $1`, [ids.run]),
    );
    const after = await asOrg((c) => c.query(`select delivered_secrets from runs where id = $1`, [ids.run])).then(
      (r) => r.rows,
    );
    expect(after).toEqual([{ delivered_secrets: [{ name: 'A', mode: 'gateway' }] }]);
  });
});

describe('migration 0093: each side has its own trigger mode', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const ids = { shared: '', stale: '', mixed: '', webhook: '', b: '' };
  const since = '2026-01-02T03:04:05.000Z';
  const owner = async <T extends pg.QueryResultRow>(org: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };
  /** A project whose repository and board are on one connection, or (not `shared`) on two. */
  const project = async (org: string, name: string, mode: string, shared = true) => {
    const id =
      (
        await owner<{ id: string }>(
          org,
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, $2, '', null, null) returning id`,
          [org, name],
        )
      )[0]?.id ?? '';
    const conn = async (externalId: string) =>
      (
        await owner<{ id: string }>(
          org,
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct', $3) returning id`,
          [org, externalId, id],
        )
      )[0]?.id ?? '';
    const board = await conn(name);
    const code = shared ? board : await conn(`${name}-code`);
    await owner(
      org,
      `update projects set repo_path = $2, board_path = $2, code_connection_id = $3, board_connection_id = $4,
         trigger_mode = $5, code_trigger_mode = $5 where id = $1`,
      [id, name, code, board, mode],
    );
    return id;
  };
  const cursor = (org: string, id: string, side: string, at: string, etag: string, paused: string | null) =>
    owner(
      org,
      `insert into poll_cursors (project_id, org_id, side, since, etag, last_polled_at, paused_reason)
       values ($1, $2, $3, $4, $5, $4, $6)`,
      [id, org, side, at, etag, paused],
    );
  const codeCursor = (org: string, id: string) =>
    owner<{ since: Date; etag: string | null; last_polled_at: Date | null; paused_reason: string | null }>(
      org,
      `select since, etag, last_polled_at, paused_reason from poll_cursors where project_id = $1 and side = 'code'`,
      [id],
    );
  const backfilled = { since: new Date(since), etag: null, last_polled_at: null, paused_reason: null };

  beforeAll(async () => {
    old = await startPgAt('0092_projects_board_name');
    for (const id of [orgA, orgB]) {
      await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
        id,
      ]);
    }
    ids.shared = await project(orgA, 'shared', 'polling');
    ids.stale = await project(orgA, 'stale', 'polling');
    ids.mixed = await project(orgA, 'mixed', 'polling', false);
    ids.webhook = await project(orgA, 'webhook', 'webhook');
    ids.b = await project(orgB, 'b', 'polling');
    for (const [org, id] of [
      [orgA, ids.shared],
      [orgA, ids.stale],
      [orgA, ids.mixed],
      [orgA, ids.webhook],
      [orgB, ids.b],
    ] as const) {
      await cursor(org, id, 'board', since, 'board-etag', null);
    }
    await cursor(orgA, ids.stale, 'code', '2025-01-01T00:00:00.000Z', 'old-etag', 'token_revoked');
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('BR-10: a shared project on Polling gets a code cursor at the board since, without its etag, in every org', async () => {
    expect(await codeCursor(orgA, ids.shared)).toEqual([backfilled]);
    expect(await codeCursor(orgB, ids.b)).toEqual([backfilled]);
  });

  it('BR-10: a stale code cursor of a shared project restarts at the board since', async () => {
    expect(await codeCursor(orgA, ids.stale)).toEqual([backfilled]);
  });

  it('BR-10: a project on two connections and a shared Webhook project get no code cursor', async () => {
    expect(await codeCursor(orgA, ids.mixed)).toEqual([]);
    expect(await codeCursor(orgA, ids.webhook)).toEqual([]);
  });

  it('BR-10: keeps every project on its modes, with no choice time', async () => {
    const rows = await owner<{ name: string; trigger_mode: string; code_trigger_mode: string; chosen: boolean }>(
      orgA,
      `select name, trigger_mode, code_trigger_mode, (board_chosen_at is not null or code_chosen_at is not null) as chosen
       from projects where id in ($1, $2) order by name`,
      [ids.shared, ids.webhook],
    );
    expect(rows).toEqual([
      { name: 'shared', trigger_mode: 'polling', code_trigger_mode: 'polling', chosen: false },
      { name: 'webhook', trigger_mode: 'webhook', code_trigger_mode: 'webhook', chosen: false },
    ]);
  });
});

describe('migrations 0094 to 0096: idle pod release', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const STORED = [1800, 604800, 900, 600, 300];
  const projects = new Map<string, string>();
  const owner = async <T extends pg.QueryResultRow>(org: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  };
  const addRun = async (org: string): Promise<string> =>
    (
      await owner<{ id: string }>(
        org,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref,
           trigger_source, status, model)
         values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual', 'paused', 'opus') returning id`,
        [org, projects.get(org)],
      )
    )[0]?.id ?? '';

  beforeAll(async () => {
    old = await startPgAt('0093_side_trigger_modes');
    for (const org of [orgA, orgB]) {
      await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
        org,
      ]);
      for (const seconds of STORED) {
        const rows = await owner<{ id: string }>(
          org,
          `insert into projects (org_id, name, repo_path, idle_end_seconds) values ($1, $2, '', $3) returning id`,
          [org, `idle-${seconds}`, seconds],
        );
        projects.set(org, rows[0]?.id ?? '');
      }
    }
    await old.migrateRest();
  }, 180_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('clamps stored idle times per org', async () => {
    for (const org of [orgA, orgB]) {
      const rows = await owner<{ name: string; idle_end_seconds: number }>(
        org,
        'select name, idle_end_seconds from projects where org_id = $1',
        [org],
      );
      const byName = new Map(rows.map((r) => [r.name, r.idle_end_seconds]));
      expect(STORED.map((s) => byName.get(`idle-${s}`))).toEqual([300, 600, 600, 600, 300]);
    }
  });

  it('adds the kept count, auto requeue and deadline columns with defaults and checks', async () => {
    const [added] = await owner(
      orgA,
      `insert into projects (org_id, name, repo_path) values ($1, 'new', '')
       returning idle_end_seconds, kept_done_sessions_max, auto_requeue`,
      [orgA],
    );
    expect(added).toEqual({ idle_end_seconds: 300, kept_done_sessions_max: 10, auto_requeue: false });
    const run = await addRun(orgA);
    const [deadline] = await owner(orgA, 'select idle_ends_at, session_extensions_used from runs where id = $1', [run]);
    expect(deadline).toEqual({ idle_ends_at: null, session_extensions_used: 0 });

    const refused: [string, string, number, string][] = [
      ['projects', 'idle_end_seconds', 29, 'projects_idle_end_check'],
      ['projects', 'idle_end_seconds', 601, 'projects_idle_end_check'],
      ['projects', 'kept_done_sessions_max', -1, 'projects_kept_done_check'],
      ['runs', 'session_extensions_used', 3, 'runs_session_extensions_check'],
      ['runs', 'session_extensions_used', -1, 'runs_session_extensions_check'],
    ];
    for (const [table, column, value, constraint] of refused) {
      await expect(owner(orgA, `update ${table} set ${column} = $1`, [value])).rejects.toMatchObject({
        code: '23514',
        constraint,
      });
    }
    await owner(orgA, 'update projects set idle_end_seconds = 30, kept_done_sessions_max = 0');
    await owner(orgA, `update runs set pause_reason = 'time_limit', session_extensions_used = 2 where id = $1`, [run]);
    await expect(owner(orgA, `update runs set pause_reason = 'other' where id = $1`, [run])).rejects.toMatchObject({
      code: '23514',
    });
    const unvalidated = await query(
      old.ownerUrl,
      `select conname from pg_constraint where not convalidated
       and conname in ('projects_idle_end_check','projects_kept_done_check','runs_session_extensions_check','runs_pause_reason_check')`,
    );
    expect(unvalidated).toEqual([]);
  });
});

describe('migration 0098: a comment claim records where it came from', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = { project: '', run: '' };
  /** Runs one statement as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }
  const insertClaim = (commentId: string, source: string, awaitsBroker: boolean) =>
    asOrg(
      `insert into run_comment_claims (org_id, project_id, run_id, comment_id, source, awaits_broker)
       values ($1, $2, $3, $4, $5, $6)`,
      [orgId, ids.project, ids.run, commentId, source, awaitsBroker],
    );

  beforeAll(async () => {
    old = await startPgAt('0097_runs_add_idle_end_seconds');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    ids.project =
      (
        await asOrg<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, 'p', '', null, null) returning id`,
          [orgId],
        )
      )[0]?.id ?? '';
    ids.run =
      (
        await asOrg<{ id: string }>(
          `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
           values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
          [orgId, ids.project],
        )
      )[0]?.id ?? '';
    await asOrg(`insert into run_comment_claims (org_id, project_id, run_id, comment_id) values ($1, $2, $3, 'old')`, [
      orgId,
      ids.project,
      ids.run,
    ]);
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0098: a claim stored before the migration becomes a hook claim that does not wait', async () => {
    const rows = await asOrg(`select source, awaits_broker from run_comment_claims where comment_id = 'old'`);
    expect(rows).toEqual([{ source: 'hook', awaits_broker: false }]);
  });

  it('0098: a source other than broker or hook, and a waiting broker claim, are refused', async () => {
    await expect(insertClaim('c-other', 'other', false)).rejects.toMatchObject({ code: '23514' });
    await expect(insertClaim('c-wait', 'broker', true)).rejects.toMatchObject({ code: '23514' });
    await insertClaim('c-broker', 'broker', false);
    await insertClaim('c-hook', 'hook', true);
  });
});

describe('migrations 0102 and 0103: the runner network setting and blocked sites', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const projects = new Map<string, string>();
  const runs = new Map<string, string>();
  const full = { network_level: 'full', allowed_rules: [], allow_package_managers: true };
  const SETTING = 'network_level, allowed_rules, allow_package_managers';
  /** Runs one statement as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T extends pg.QueryResultRow>(org: string, sql: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }
  const addRunner = (org: string, name: string) =>
    asOrg(org, 'insert into runners (org_id, project_id, name) values ($1, $2, $3)', [org, projects.get(org), name]);

  beforeAll(async () => {
    old = await startPgAt('0100_run_change_requests');
    for (const org of [orgA, orgB]) {
      await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
        org,
      ]);
      const [project] = await asOrg<{ id: string }>(
        org,
        `insert into projects (org_id, name, repo_path) values ($1, 'p', '') returning id`,
        [org],
      );
      projects.set(org, project?.id ?? '');
      await addRunner(org, 'existing');
      const [run] = await asOrg<{ id: string }>(
        org,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
        [org, projects.get(org)],
      );
      runs.set(org, run?.id ?? '');
    }
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('0102 makes every existing runner Full', async () => {
    for (const org of [orgA, orgB]) {
      expect(await asOrg(org, `select ${SETTING} from runners where name = 'existing'`)).toEqual([full]);
    }
    await addRunner(orgA, 'from an old API');
    expect(await asOrg(orgA, `select ${SETTING} from runners where name = 'from an old API'`)).toEqual([full]);
    await expect(asOrg(orgA, `update runners set network_level = 'open'`)).rejects.toMatchObject({
      code: '23514',
      constraint: 'runners_network_level_check',
    });
  });

  it('0103 starts every run at no blocked sites', async () => {
    for (const org of [orgA, orgB]) {
      expect(await asOrg(org, 'select blocked_site_count from runs')).toEqual([{ blocked_site_count: 0 }]);
      expect(await asOrg(org, 'select * from run_blocked_sites')).toEqual([]);
    }
    const add = (host: string, kind: string) =>
      asOrg(
        orgA,
        'insert into run_blocked_sites (org_id, project_id, run_id, host, kind) values ($1, $2, $3, $4, $5)',
        [orgA, projects.get(orgA), runs.get(orgA), host, kind],
      );
    await add('a.example.com', 'site');
    await add('h'.repeat(253), 'path');
    const refused = [
      ['', 'site', '23514', 'run_blocked_sites_host_check'],
      ['h'.repeat(254), 'site', '23514', 'run_blocked_sites_host_check'],
      ['b.example.com', 'other', '23514', 'run_blocked_sites_kind_check'],
      ['a.example.com', 'path', '23505', 'run_blocked_sites_pkey'],
    ] as const;
    for (const [host, kind, code, constraint] of refused) {
      await expect(add(host, kind)).rejects.toMatchObject({ code, constraint });
    }
    expect(await asOrg(orgA, 'select count(*)::int as n from run_blocked_sites')).toEqual([{ n: 2 }]);
    await asOrg(orgA, 'delete from runs where id = $1', [runs.get(orgA)]);
    expect(await asOrg(orgA, 'select * from run_blocked_sites')).toEqual([]);
  });
});

describe('migrations 0104 and 0105: network profiles per runner and per blocked site', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const projects = new Map<string, string>();
  const runners = new Map<string, string>();
  const runs = new Map<string, string>();
  /** Runs one statement as the table owner inside the org's RLS context (FORCE RLS binds the owner too). */
  async function asOrg<T extends pg.QueryResultRow>(org: string, sql: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.ownerUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [org]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }
  const addRunner = async (org: string, name: string) => {
    const [runner] = await asOrg<{ id: string }>(
      org,
      'insert into runners (org_id, project_id, name) values ($1, $2, $3) returning id',
      [org, projects.get(org), name],
    );
    return runner?.id ?? '';
  };
  const addProfile = (org: string, rowOrg: string, runnerId: string, code: string, level = 'limited') =>
    asOrg(
      org,
      `insert into runner_network_profiles (org_id, project_id, runner_id, profile_code, level)
       values ($1, $2, $3, $4, $5)`,
      [rowOrg, projects.get(rowOrg), runnerId, code, level],
    );
  /** The blocked-site upsert of a worker built at 0103: it names no profile_kinds. */
  const oldUpsert = (host: string, kind: string) =>
    asOrg(
      orgA,
      `insert into run_blocked_sites (org_id, project_id, run_id, host, kind) values ($1, $2, $3, $4, $5)
       on conflict (run_id, host) do update set kind = excluded.kind`,
      [orgA, projects.get(orgA), runs.get(orgA), host, kind],
    );

  beforeAll(async () => {
    old = await startPgAt('0103_run_blocked_sites');
    for (const org of [orgA, orgB]) {
      await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
        org,
      ]);
      const [project] = await asOrg<{ id: string }>(
        org,
        `insert into projects (org_id, name, repo_path) values ($1, 'p', '') returning id`,
        [org],
      );
      projects.set(org, project?.id ?? '');
      runners.set(org, await addRunner(org, 'existing'));
      const [run] = await asOrg<{ id: string }>(
        org,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
         values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
        [org, projects.get(org)],
      );
      runs.set(org, run?.id ?? '');
    }
    await oldUpsert('before.example.com', 'site');
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('starts empty: existing runners get no row', async () => {
    for (const org of [orgA, orgB]) {
      expect(await asOrg(org, 'select * from runner_network_profiles')).toEqual([]);
    }
  });

  it('takes only the listed codes', async () => {
    const runnerId = await addRunner(orgA, 'codes');
    await addProfile(orgA, orgA, runnerId, 'setup');
    await addProfile(orgA, orgA, runnerId, 'agent');
    for (const code of ['post-run', 'Setup', '']) {
      await expect(addProfile(orgA, orgA, runnerId, code)).rejects.toMatchObject({
        code: '23514',
        constraint: 'runner_network_profiles_profile_code_check',
      });
    }
  });

  it('checks the level and wants one', async () => {
    const runnerId = await addRunner(orgA, 'levels');
    await expect(addProfile(orgA, orgA, runnerId, 'setup', 'open')).rejects.toMatchObject({
      code: '23514',
      constraint: 'runner_network_profiles_level_check',
    });
    await expect(
      asOrg(
        orgA,
        `insert into runner_network_profiles (org_id, project_id, runner_id, profile_code)
         values ($1, $2, $3, 'setup')`,
        [orgA, projects.get(orgA), runnerId],
      ),
    ).rejects.toMatchObject({ code: '23502', column: 'level' });
    await addProfile(orgA, orgA, runnerId, 'setup', 'none');
    await addProfile(orgA, orgA, runnerId, 'agent', 'full');
    expect(
      await asOrg(
        orgA,
        `select allowed_rules, allow_package_managers, updated_at is not null as stamped
         from runner_network_profiles where runner_id = $1 and profile_code = 'setup'`,
        [runnerId],
      ),
    ).toEqual([{ allowed_rules: [], allow_package_managers: true, stamped: true }]);
  });

  it('keeps one row per runner and profile', async () => {
    const runnerId = await addRunner(orgA, 'twice');
    await addProfile(orgA, orgA, runnerId, 'setup');
    await expect(addProfile(orgA, orgA, runnerId, 'setup', 'full')).rejects.toMatchObject({
      code: '23505',
      constraint: 'runner_network_profiles_pkey',
    });
  });

  it('goes with its runner', async () => {
    const runnerId = await addRunner(orgA, 'deleted');
    await addProfile(orgA, orgA, runnerId, 'setup');
    await asOrg(orgA, 'delete from runners where id = $1', [runnerId]);
    expect(await asOrg(orgA, 'select 1 from runner_network_profiles where runner_id = $1', [runnerId])).toEqual([]);
  });

  it('is held by RLS and granted to the app', async () => {
    const runnerId = runners.get(orgA) ?? '';
    await addProfile(orgA, orgA, runnerId, 'setup');
    expect(await asOrg(orgB, 'select * from runner_network_profiles where runner_id = $1', [runnerId])).toEqual([]);
    await expect(addProfile(orgB, orgA, runnerId, 'agent')).rejects.toMatchObject({ code: '42501' });
    expect(
      await query(
        old.ownerUrl,
        `select relrowsecurity, relforcerowsecurity from pg_class where relname = 'runner_network_profiles'`,
      ),
    ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    expect(
      await query(
        old.ownerUrl,
        `select string_agg(privilege_type, ',' order by privilege_type) as grants
         from information_schema.role_table_grants
         where grantee = 'agentdesk_app' and table_name = 'runner_network_profiles'`,
      ),
    ).toEqual([{ grants: 'DELETE,INSERT,SELECT,UPDATE' }]);
  });

  it("gives old blocked sites an empty profile_kinds, and an old worker's upsert still works", async () => {
    const read = () => asOrg(orgA, 'select host, kind, profile_kinds from run_blocked_sites order by host');
    expect(await read()).toEqual([{ host: 'before.example.com', kind: 'site', profile_kinds: {} }]);
    await oldUpsert('before.example.com', 'path');
    await oldUpsert('new.example.com', 'site');
    expect(await read()).toEqual([
      { host: 'before.example.com', kind: 'path', profile_kinds: {} },
      { host: 'new.example.com', kind: 'site', profile_kinds: {} },
    ]);
  });
});

describe('migration 0108: the agent a setup test ran with', () => {
  let old: Awaited<ReturnType<typeof startPgAt>>;
  const orgId = randomUUID();
  const ids = { project: '', before: '' };
  /** Runs one statement as the app role inside the org's RLS context. */
  async function asApp<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: old.appUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await client.query<T>(sql, params);
      await client.query('commit');
      return r.rows;
    } finally {
      await client.end();
    }
  }
  const insertTest = async (
    agentId: string | null = null,
    agentName: string | null = null,
    agentKind: string | null = null,
  ): Promise<string> => {
    const [row] = await asApp<{ id: string }>(
      `insert into setup_tests (org_id, project_id, status, script_sha256, started_by, agent_id, agent_name, agent_kind)
       values ($1, $2, 'queued', 'x', 'u', $3, $4, $5) returning id`,
      [orgId, ids.project, agentId, agentName, agentKind],
    );
    return row?.id ?? '';
  };
  const agentOf = async (id: string) =>
    (await asApp('select agent_id, agent_name, agent_kind from setup_tests where id = $1', [id]))[0];
  const notRecorded = { agent_id: null, agent_name: null, agent_kind: null };

  beforeAll(async () => {
    old = await startPgAt('0107_trigger_mode_none');
    await query(old.ownerUrl, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [
      orgId,
    ]);
    const [project] = await asApp<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, 'p', '', null, null) returning id`,
      [orgId],
    );
    ids.project = project?.id ?? '';
    const [before] = await asApp<{ id: string }>(
      `insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
       values ($1, $2, 'passed', 'x', 'u') returning id`,
      [orgId, ids.project],
    );
    ids.before = before?.id ?? '';
    await old.migrateRest();
  }, 240_000);

  afterAll(async () => {
    await old?.stop();
  });

  it('leaves the agent of an older test, and of an insert by the previous version, not recorded', async () => {
    expect(await agentOf(ids.before)).toEqual(notRecorded);
    const [row] = await asApp<{ id: string }>(
      `insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
       values ($1, $2, 'queued', 'x', 'u') returning id`,
      [orgId, ids.project],
    );
    expect(await agentOf(row?.id ?? '')).toEqual(notRecorded);
  });

  it('keeps the agent id, name and kind after that agent is deleted', async () => {
    const [agent] = await asApp<{ id: string }>(
      `insert into agents (org_id, project_id, name, provider, model)
       values ($1, $2, 'Reviewer', 'fake', 'm') returning id`,
      [orgId, ids.project],
    );
    const agentId = agent?.id ?? '';
    const id = await insertTest(agentId, 'Reviewer', 'fake');
    await asApp('delete from agents where id = $1', [agentId]);
    expect(await agentOf(id)).toEqual({ agent_id: agentId, agent_name: 'Reviewer', agent_kind: 'fake' });
  });

  it.each([
    ['only the id', randomUUID(), null, null],
    ['only the name', null, 'Reviewer', null],
    ['only the kind', null, null, 'fake'],
    ['no id', null, 'Reviewer', 'fake'],
  ])('rejects a partly recorded agent: %s (23514)', async (_case, agentId, agentName, agentKind) => {
    await expect(insertTest(agentId, agentName, agentKind)).rejects.toMatchObject({ code: '23514' });
  });
});
