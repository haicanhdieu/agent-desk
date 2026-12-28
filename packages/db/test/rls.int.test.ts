import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withOrg, type Db, type Tx } from '../src';
import { makeProviderUserMapping, startPg, type TestPg } from './helpers/pg';
import { ORG_A, ORG_B, seedOrg, type SeededOrg } from './helpers/seed';

let pgx: TestPg;
let db: Db;
let a: SeededOrg;
let b: SeededOrg;

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  a = await seedOrg(pgx.ownerUrl, ORG_A, {
    externalId: 'acct-1',
    repoPath: 'dev/demo',
  });
  b = await seedOrg(pgx.ownerUrl, ORG_B, {
    externalId: 'acct-2',
    repoPath: 'dev/other',
  });
  // seedOrg has no mapping row; the RLS loop below needs one in org A.
  await makeProviderUserMapping(db, ORG_A, {
    connectionId: a.connectionId,
    providerUserId: 'seed-p',
    userId: a.userId,
  });
  // The RLS loop reads at least one row per table as org A: one activity item and its state row.
  await withOrg(db, ORG_A, async (tx) => {
    await tx.execute(sql`insert into run_activity (org_id, project_id, run_id, kind, item_id, text, status, source, src_seq, rev)
      values (${ORG_A}, ${a.projectId}, ${a.runId}, 'task', 'seed', 'x', 'running', 'declared', 1, 1)`);
    await tx.execute(sql`insert into run_activity_state (org_id, project_id, run_id, capabilities)
      values (${ORG_A}, ${a.projectId}, ${a.runId}, '{"task":"reported"}')`);
    // The RLS loop reads at least one runner as org A. It is the project's default, so the rollout trigger gives
    // env var and setup rows inserted without a runner a runner_id, and the (runner_id, name) unique key applies.
    await tx.execute(
      sql`insert into runners (org_id, project_id, name, is_default) values (${ORG_A}, ${a.projectId}, 'Seed runner', true)`,
    );
    // The RLS loop reads at least one pending trigger and one comment claim as org A.
    await tx.execute(sql`insert into pending_triggers (org_id, project_id, comment_id, side, ticket_ref, command, author, comment_created_at, channel, status, hold_until)
      values (${ORG_A}, ${a.projectId}, 'seed-c', 'code', '#1', '/fix', 'bot', '2026-12-21T00:00:00Z', 'webhook', 'waiting', now() + interval '10 minutes')`);
    await tx.execute(
      sql`insert into run_comment_claims (org_id, project_id, run_id, comment_id) values (${ORG_A}, ${a.projectId}, ${a.runId}, 'seed-c')`,
    );
    await tx.execute(
      sql`insert into run_change_requests (org_id, project_id, run_id, url, ref, source) values (${ORG_A}, ${a.projectId}, ${a.runId}, 'https://x.test/pr/seed', '1', 'broker')`,
    );
    // The RLS loop reads at least one runner network profile as org A.
    await tx.execute(sql`insert into runner_network_profiles (org_id, project_id, runner_id, profile_code, level)
      select org_id, project_id, id, 'setup', 'limited' from runners where name = 'Seed runner'`);
    // The RLS loop reads at least one org secret policy as org A.
    await tx.execute(sql`insert into org_secret_policies (org_id, exposed_secrets) values (${ORG_A}, 'owner_only')`);
  });
});

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

/** Inserts one row for `orgId` into a table, referencing the A-org rows for foreign keys. */
const inserts: Record<string, (tx: Tx, orgId: string) => Promise<unknown>> = {
  connections: (tx, o) =>
    tx.execute(sql`insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
      values (${o}, 'fake', '{"code":true,"board":true}', ${`x-${Math.random()}`}, 'acct', ${a.projectId})`),
  projects: (tx, o) =>
    tx.execute(sql`insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
      values (${o}, 'p', ${`r/${Math.random()}`}, ${a.connectionId}, ${a.connectionId})`),
  agents: (tx, o) =>
    tx.execute(sql`insert into agents (org_id, project_id, name, model, provider)
      values (${o}, ${a.projectId}, ${`n-${Math.random()}`}, 'm', 'claude')`),
  rules: (tx, o) =>
    tx.execute(sql`insert into rules (org_id, project_id, name, trigger_type, trigger_config, agent_id, skill_name)
      values (${o}, ${a.projectId}, ${`s${Math.random()}`}, 'schedule',
        '{"cron":"0 9 * * 1","timeZone":"Asia/Saigon"}'::jsonb, ${a.agentId}, 's')`),
  runs: (tx, o) =>
    tx.execute(sql`insert into runs (org_id, project_id, rule_name, trigger_type, trigger_config, skill_name, checkout_ref, trigger_source)
      values (${o}, ${a.projectId}, 'Nightly', 'schedule',
        '{"cron":"0 9 * * 1","timeZone":"Asia/Saigon","scheduledFor":"2026-12-21T02:00:00Z"}'::jsonb,
        'fix', 'main', 'schedule')`),
  pending_triggers: (tx, o) =>
    tx.execute(sql`insert into pending_triggers (org_id, project_id, comment_id, side, ticket_ref, command, author, comment_created_at, channel, status, hold_until)
      values (${o}, ${a.projectId}, ${`c-${Math.random()}`}, 'code', '#1', '/fix', 'bot', '2026-12-21T00:00:00Z', 'webhook', 'waiting', now() + interval '10 minutes')`),
  run_comment_claims: (tx, o) =>
    tx.execute(
      sql`insert into run_comment_claims (org_id, project_id, run_id, comment_id) values (${o}, ${a.projectId}, ${a.runId}, ${`c-${Math.random()}`})`,
    ),
  run_change_requests: (tx, o) =>
    tx.execute(
      sql`insert into run_change_requests (org_id, project_id, run_id, url, ref, source) values (${o}, ${a.projectId}, ${a.runId}, ${`https://x.test/pr/${Math.random()}`}, '1', 'hook')`,
    ),
  org_secret_policies: (tx, o) =>
    tx.execute(sql`insert into org_secret_policies (org_id, exposed_secrets) values (${o}, 'allowed')`),
  run_events: (tx, o) =>
    tx.execute(sql`insert into run_events (org_id, run_id, seq, type) values (${o}, ${a.runId}, 99, 'status')`),
  run_transcript_entries: (tx, o) =>
    tx.execute(sql`insert into run_transcript_entries (org_id, run_id, seq, source_id, at, kind, text)
      values (${o}, ${a.runId}, 99, ${`s-${Math.random()}`}, now(), 'agent', 'x')`),
  run_usage_entries: (tx, o) =>
    tx.execute(sql`insert into run_usage_entries (org_id, run_id, source_id, model, input_tokens, output_tokens,
      price_input, price_output, price_cache_read, price_cache_write, price_cache_write_long, price_as_of, price_source)
      values (${o}, ${a.runId}, ${`u-${Math.random()}`}, 'm', 1, 2, 3, 15, 0.3, 3.75, 6, now(), 'litellm')`),
  runners: (tx, o) =>
    tx.execute(sql`insert into runners (org_id, project_id, name)
      values (${o}, ${a.projectId}, ${`rn-${Math.random()}`})`),
  runner_network_profiles: (tx, o) =>
    tx.execute(sql`insert into runner_network_profiles (org_id, project_id, runner_id, profile_code, level)
      select ${o}, project_id, id, 'agent', 'limited' from runners where name = 'Seed runner'`),
  run_activity: (tx, o) =>
    tx.execute(sql`insert into run_activity (org_id, project_id, run_id, kind, item_id, text, status, source, src_seq, rev)
      values (${o}, ${a.projectId}, ${a.runId}, 'task', ${`i-${Math.random()}`}, 'x', 'running', 'declared', 1, 1)`),
  run_activity_state: (tx, o) =>
    tx.execute(sql`insert into run_activity_state (org_id, project_id, run_id, capabilities)
      values (${o}, ${a.projectId}, ${a.runId}, '{"task":"reported"}')`),
  inbound_events: (tx, o) =>
    tx.execute(sql`insert into inbound_events (org_id, provider, channel, delivery_id, outcome)
      values (${o}, 'fake', 'webhook', ${`d-${Math.random()}`}, 'accepted')`),
  setup_script_versions: (tx, o) =>
    tx.execute(sql`insert into setup_script_versions (org_id, project_id, version, body, created_by)
      values (${o}, ${a.projectId}, 2, 'x', 'u1')`),
  setup_tests: (tx, o) =>
    tx.execute(sql`insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
      values (${o}, ${a.projectId}, 'queued', 'abc', 'u1')`),
  setup_test_events: (tx, o) =>
    tx.execute(sql`insert into setup_test_events (org_id, setup_test_id, seq, type)
      values (${o}, ${a.setupTestId}, 99, 'status')`),
  poll_cursors: (tx, o) => tx.execute(sql`insert into poll_cursors (org_id, project_id) values (${o}, ${b.projectId})`),
  project_env_vars: (tx, o) =>
    tx.execute(sql`insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
      values (${o}, ${a.projectId}, ${`V_${Math.floor(Math.random() * 1e9)}`}, 'plain', 'v', 10, 'u1')`),
  provider_user_mappings: (tx, o) =>
    tx.execute(sql`insert into provider_user_mappings (org_id, connection_id, provider_user_id, user_id, created_by)
      values (${o}, ${a.connectionId}, ${`p-${Math.random()}`}, ${a.userId}, 'u1')`),
  audit_log: (tx, o) =>
    tx.execute(
      sql`insert into audit_log (org_id, action, project_ids) values (${o}, 'x', array[${a.projectId}]::uuid[])`,
    ),
  roles: (tx, o) =>
    tx.execute(sql`insert into roles (org_id, key, name, assignable_scopes)
      values (${o}, ${`k-${Math.random()}`}, 'R', '{org}')`),
  role_permissions: (tx, o) =>
    tx.execute(sql`insert into role_permissions (org_id, role_id, permission)
      values (${o}, ${a.memberRoleId}, ${`run:read-${Math.random()}`})`),
  role_assignments: (tx, o) =>
    tx.execute(sql`insert into role_assignments (org_id, user_id, role_id, scope_type, project_id, granted_by)
      values (${o}, ${a.userId}, ${a.ownerRoleId}, 'project', ${a.secondProjectId}, ${a.userId})`),
  invitations: (tx, o) =>
    tx.execute(sql`insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
      values (${o}, ${`e-${Math.random()}@x.io`}, ${a.memberRoleId}, 'org', 'pending', now() + interval '7 days', ${a.userId})`),
};

function pgCode(e: unknown): unknown {
  let cur: unknown = e;
  while (typeof cur === 'object' && cur !== null) {
    if ('code' in cur && typeof cur.code === 'string') return cur.code;
    cur = 'cause' in cur ? cur.cause : null;
  }
  return undefined;
}

describe('RLS on webhook_targets', () => {
  const put = (orgId: string, connectionId: string, path: string) =>
    withOrg(db, orgId, (tx) =>
      tx.execute(sql`insert into webhook_targets (org_id, connection_id, path, status)
        values (${orgId}, ${connectionId}, ${path}, 'registered')`),
    );

  it('webhook_targets: org A cannot read or insert org B rows', async () => {
    await put(ORG_A, a.connectionId, 'dev/demo');
    await put(ORG_B, b.connectionId, 'dev/other');
    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ org_id: string; path: string }>(sql`select org_id, path from webhook_targets`),
    );
    expect(asA.rows).toEqual([{ org_id: ORG_A, path: 'dev/demo' }]);
    const crossed = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into webhook_targets (org_id, connection_id, path, status)
        values (${ORG_B}, ${b.connectionId}, 'y', 'registered')`),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(crossed)).toBe('42501');
    const raw = await db.pool.query('select 1 from webhook_targets');
    expect(raw.rowCount).toBe(0);
  });

  it('a path with a quote round-trips', async () => {
    const path = `o'brien/"repo"`;
    await put(ORG_A, a.connectionId, path);
    const rows = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ path: string }>(sql`select path from webhook_targets where path = ${path}`),
    );
    expect(rows.rows.map((r) => r.path)).toEqual([path]);
  });
});

describe('RLS on run_blocked_sites', () => {
  const block = (asOrg: string, rowOrg: string, seeded: SeededOrg, host: string) =>
    withOrg(db, asOrg, (tx) =>
      tx.execute(sql`insert into run_blocked_sites (org_id, project_id, run_id, host, kind)
        values (${rowOrg}, ${seeded.projectId}, ${seeded.runId}, ${host}, 'site')`),
    );

  it('run_blocked_sites does not leak between orgs', async () => {
    await block(ORG_A, ORG_A, a, 'a.example.com');

    const asB = await withOrg(db, ORG_B, async (tx) => ({
      read: await tx.execute(sql`select host from run_blocked_sites`),
      updated: await tx.execute(sql`update run_blocked_sites set kind = 'path'`),
      deleted: await tx.execute(sql`delete from run_blocked_sites`),
    }));
    expect(asB.read.rows).toEqual([]);
    expect(asB.updated.rowCount).toBe(0);
    expect(asB.deleted.rowCount).toBe(0);
    const crossed = await block(ORG_B, ORG_A, a, 'b.example.com').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(crossed)).toBe('42501');
    const raw = await db.pool.query('select 1 from run_blocked_sites');
    expect(raw.rowCount).toBe(0);

    const asA = await withOrg(db, ORG_A, (tx) => tx.execute(sql`select host, kind from run_blocked_sites`));
    expect(asA.rows).toEqual([{ host: 'a.example.com', kind: 'site' }]);
  });
});

describe('RLS on runner_network_profiles', () => {
  it('runner_network_profiles does not leak between orgs', async () => {
    const asB = await withOrg(db, ORG_B, async (tx) => ({
      read: await tx.execute(sql`select profile_code from runner_network_profiles`),
      updated: await tx.execute(sql`update runner_network_profiles set level = 'full'`),
      deleted: await tx.execute(sql`delete from runner_network_profiles`),
    }));
    expect(asB.read.rows).toEqual([]);
    expect(asB.updated.rowCount).toBe(0);
    expect(asB.deleted.rowCount).toBe(0);

    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`select profile_code, level from runner_network_profiles`),
    );
    expect(asA.rows).toEqual([{ profile_code: 'setup', level: 'limited' }]);
  });
});

describe('RLS on connections.webhook_configured_at', () => {
  it('org B cannot read or change the value org A set', async () => {
    await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`update connections set webhook_configured_at = now() where id = ${a.connectionId}`),
    );
    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ id: string; webhook_configured_at: Date | null }>(
        sql`select id, webhook_configured_at from connections where id = ${a.connectionId}`,
      ),
    );
    expect(asA.rows[0]?.webhook_configured_at).not.toBeNull();
    const asB = await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`select webhook_configured_at from connections where id = ${a.connectionId}`),
    );
    expect(asB.rows).toEqual([]);
    const changed = await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`update connections set webhook_configured_at = null where id = ${a.connectionId}`),
    );
    expect(changed.rowCount).toBe(0);
    const still = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ webhook_configured_at: Date | null }>(
        sql`select webhook_configured_at from connections where id = ${a.connectionId}`,
      ),
    );
    expect(still.rows[0]?.webhook_configured_at).not.toBeNull();
  });
});

describe.each(Object.keys(inserts))('RLS on %s', (table) => {
  it('withOrg(A) selects only org A rows', async () => {
    const rows = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ org_id: string }>(sql`select org_id from ${sql.identifier(table)}`),
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(new Set(rows.rows.map((r) => r.org_id))).toEqual(new Set([ORG_A]));
  });

  it('withOrg(A) cannot insert a row for org B (42501)', async () => {
    const insert = inserts[table];
    if (!insert) throw new Error('no insert');
    const err = await withOrg(db, ORG_A, (tx) => insert(tx, ORG_B)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe('42501');
  });

  it('a raw query without withOrg returns 0 rows', async () => {
    const r = await db.pool.query(`select 1 from ${table}`);
    expect(r.rowCount).toBe(0);
  });
});

describe('audit_log.project_ids', () => {
  it('an insert without project_ids reads back an empty array', async () => {
    const rows = await withOrg(db, ORG_A, async (tx) => {
      await tx.execute(sql`insert into audit_log (org_id, action) values (${ORG_A}, 'no-tags')`);
      return tx.execute<{ project_ids: string[] }>(sql`select project_ids from audit_log where action = 'no-tags'`);
    });
    expect(rows.rows[0]?.project_ids).toEqual([]);
  });
});

describe('invitations with a declined row', () => {
  it("org A's session reads none of org B's rows, declined included", async () => {
    await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
        values (${ORG_B}, 'declined-b@x.io', ${b.memberRoleId}, 'org', 'declined', now() + interval '2 days', ${b.userId})`),
    );
    const asB = await withOrg(db, ORG_B, (tx) =>
      tx.execute<{ status: string }>(sql`select status from invitations where email = 'declined-b@x.io'`),
    );
    expect(asB.rows.map((r) => r.status)).toEqual(['declined']);
    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ org_id: string; status: string }>(sql`select org_id, status from invitations`),
    );
    expect(asA.rows.length).toBeGreaterThan(0);
    expect(new Set(asA.rows.map((r) => r.org_id))).toEqual(new Set([ORG_A]));
    expect(asA.rows.some((r) => r.status === 'declined')).toBe(false);
  });
});

describe('setup_script_versions is append-only for the app role', () => {
  it.each(['update setup_script_versions set note = $1', 'delete from setup_script_versions'])(
    '%s is denied (42501)',
    async (stmt) => {
      const err = await withOrg(db, ORG_A, (tx) =>
        stmt.startsWith('update')
          ? tx.execute(sql`update setup_script_versions set note = 'n'`)
          : tx.execute(sql`delete from setup_script_versions`),
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(pgCode(err)).toBe('42501');
    },
  );

  it('rejects a body over 64 KiB in bytes and a note over 200 chars', async () => {
    const big = (body: string, note: string | null) =>
      withOrg(db, ORG_A, (tx) =>
        tx.execute(sql`insert into setup_script_versions (org_id, project_id, version, body, note, created_by)
          values (${ORG_A}, ${a.projectId}, ${Math.floor(Math.random() * 1e6) + 10}, ${body}, ${note}, 'u1')`),
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(await big('é'.repeat(32768), null)).toBeUndefined();
    expect(pgCode(await big('é'.repeat(32768) + 'a', null))).toBe('23514');
    expect(pgCode(await big('x', 'n'.repeat(201)))).toBe('23514');
  });

  it('enforces unique (runner_id, version) and allows the same version on another runner', async () => {
    const put = (runnerId: string) =>
      withOrg(db, ORG_A, (tx) =>
        tx.execute(sql`insert into setup_script_versions (org_id, project_id, runner_id, version, body, created_by)
          values (${ORG_A}, ${a.projectId}, ${runnerId}, 1, 'dup', 'u1')`),
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
    const mk = async (name: string) =>
      (
        await withOrg(db, ORG_A, (tx) =>
          tx.execute<{ id: string }>(
            sql`insert into runners (org_id, project_id, name) values (${ORG_A}, ${a.projectId}, ${name}) returning id`,
          ),
        )
      ).rows[0]?.id ?? '';
    const [r1, r2] = [await mk('Ver one'), await mk('Ver two')];
    expect(await put(r1)).toBeUndefined();
    expect(pgCode(await put(r1))).toBe('23505');
    expect(await put(r2)).toBeUndefined();
  });
});

describe('setup_tests constraints', () => {
  const attempt = (stmt: (tx: Tx) => Promise<unknown>) =>
    withOrg(db, ORG_A, stmt).then(
      () => undefined,
      (e: unknown) => e,
    );

  it('rejects an invalid status (23514) and accepts every valid one', async () => {
    const insert = (status: string) =>
      attempt((tx) =>
        tx.execute(sql`insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
          values (${ORG_A}, ${a.projectId}, ${status}, 'abc', 'u1')`),
      );
    expect(pgCode(await insert('bogus'))).toBe('23514');
    for (const s of ['queued', 'running', 'passed', 'failed', 'ended']) expect(await insert(s)).toBeUndefined();
  });

  it('rejects a script_body over 64 KiB in bytes', async () => {
    const insert = (body: string) =>
      attempt((tx) =>
        tx.execute(sql`insert into setup_tests (org_id, project_id, status, script_sha256, script_body, started_by)
          values (${ORG_A}, ${a.projectId}, 'queued', 'abc', ${body}, 'u1')`),
      );
    expect(await insert('é'.repeat(32768))).toBeUndefined();
    expect(pgCode(await insert('é'.repeat(32768) + 'a'))).toBe('23514');
  });

  it('defaults plugins, allows the app role to update and clear the body', async () => {
    const rows = await withOrg(db, ORG_A, async (tx) => {
      await tx.execute(sql`update setup_tests set script_body = null, status = 'ended', ended_at = now()
        where id = ${a.setupTestId}`);
      return tx.execute<{ plugins: unknown; script_body: string | null }>(
        sql`select plugins, script_body from setup_tests where id = ${a.setupTestId}`,
      );
    });
    expect(rows.rows[0]).toEqual({ plugins: { installed: [], skipped: [], failed: [] }, script_body: null });
  });

  it('rejects an invalid setup_test_events type (23514) and a duplicate seq (23505)', async () => {
    const insertEvent = (seq: number, type: string) =>
      attempt((tx) =>
        tx.execute(sql`insert into setup_test_events (org_id, setup_test_id, seq, type)
          values (${ORG_A}, ${a.setupTestId}, ${seq}, ${type})`),
      );
    expect(pgCode(await insertEvent(50, 'scrollback'))).toBe('23514');
    expect(pgCode(await insertEvent(1, 'status'))).toBe('23505');
  });

  it('deleting a project cascades to its setup tests and their events', async () => {
    const o = await seedOrg(pgx.ownerUrl, '33333333-3333-4333-8333-333333333333', {
      externalId: 'acct-3',
      repoPath: 'dev/third',
    });
    await withOrg(db, o.orgId, (tx) => tx.execute(sql`delete from projects where id = ${o.projectId}`));
    const counts = await withOrg(db, o.orgId, async (tx) => ({
      tests: (await tx.execute(sql`select 1 from setup_tests`)).rows.length,
      events: (await tx.execute(sql`select 1 from setup_test_events`)).rows.length,
    }));
    expect(counts).toEqual({ tests: 0, events: 0 });
  });
});

describe('inbound_events null-org intake', () => {
  it('allows an insert without an org (no RETURNING) that stays invisible to every tenant', async () => {
    await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into inbound_events (org_id, provider, channel, delivery_id, outcome)
        values (null, 'fake', 'webhook', 'orphan-1', 'unmatched')`),
    );
    for (const org of [ORG_A, ORG_B]) {
      const r = await withOrg(db, org, (tx) =>
        tx.execute(sql`select 1 from inbound_events where delivery_id = 'orphan-1'`),
      );
      expect(r.rows).toHaveLength(0);
    }
    const r = await db.pool.query(`select 1 from inbound_events`);
    expect(r.rowCount).toBe(0);
  });

  it('rejects RETURNING on a null-org insert', async () => {
    const err = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into inbound_events (org_id, provider, channel, delivery_id, outcome)
        values (null, 'fake', 'webhook', 'orphan-2', 'unmatched') returning id`),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe('42501');
  });
});

describe('RBAC tables', () => {
  const attempt = (stmt: (tx: Tx) => Promise<unknown>) =>
    withOrg(db, ORG_A, stmt).then(
      () => undefined,
      (e: unknown) => e,
    );

  it('roles are insert-only for the app role: update and delete fail with 42501', async () => {
    expect(pgCode(await attempt((tx) => tx.execute(sql`update roles set name = 'x'`)))).toBe('42501');
    expect(pgCode(await attempt((tx) => tx.execute(sql`delete from roles`)))).toBe('42501');
  });

  it('role_permissions are insert-only for the app role', async () => {
    expect(pgCode(await attempt((tx) => tx.execute(sql`update role_permissions set condition = 'any'`)))).toBe('42501');
    expect(pgCode(await attempt((tx) => tx.execute(sql`delete from role_permissions`)))).toBe('42501');
  });

  it('role_templates are readable but not writable by the app role', async () => {
    const r = await db.pool.query('select 1 from role_templates');
    expect(r.rowCount).not.toBeNull();
    const err = await db.pool
      .query(`insert into role_templates (key, name, assignable_scopes) values ('x', 'X', '{org}')`)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(pgCode(err)).toBe('42501');
    const err2 = await db.pool
      .query(
        `insert into role_template_permissions (template_id, permission, condition) values (gen_random_uuid(), 'x', 'any')`,
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(pgCode(err2)).toBe('42501');
  });

  it('global price tables are readable and insertable by the app role (no org column, no RLS)', async () => {
    const v = await db.pool.query<{ id: string }>(
      `insert into model_price_versions (source, fetched_at, checked_at, entry_count) values ('fake', now(), now(), 1) returning id`,
    );
    await db.pool.query(
      `insert into model_prices (version_id, provider, model_key, price_input, price_output, price_cache_read, price_cache_write, price_cache_write_long)
       values ($1, 'anthropic', 'm', 1, 1, 1, 1, 1)`,
      [v.rows[0]?.id],
    );
    const r = await db.pool.query('select 1 from model_prices');
    expect(r.rowCount).toBe(1);
  });

  it('a second identical org assignment fails with 23505', async () => {
    const err = await attempt((tx) =>
      tx.execute(sql`insert into role_assignments (org_id, user_id, role_id, scope_type, granted_by)
        values (${ORG_A}, ${a.userId}, ${a.ownerRoleId}, 'org', ${a.userId})`),
    );
    expect(pgCode(err)).toBe('23505');
  });

  it('the assignment scope check rejects an org scope with a project id (23514)', async () => {
    const err = await attempt((tx) =>
      tx.execute(sql`insert into role_assignments (org_id, user_id, role_id, scope_type, project_id, granted_by)
        values (${ORG_A}, ${a.userId}, ${a.memberRoleId}, 'org', ${a.projectId}, ${a.userId})`),
    );
    expect(pgCode(err)).toBe('23514');
  });

  it('a second pending invitation for one org and email fails with 23505, a revoked one does not', async () => {
    const insert = (status: string) =>
      attempt((tx) =>
        tx.execute(sql`insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
          values (${ORG_A}, 'bob@x.io', ${a.memberRoleId}, 'org', ${status}, now() + interval '7 days', ${a.userId})`),
      );
    expect(pgCode(await insert('pending'))).toBe('23505');
    expect(await insert('revoked')).toBeUndefined();
  });

  it("the composite (org_id, role_id) foreign keys refuse another org's role (23503)", async () => {
    const roleAssignment = await attempt((tx) =>
      tx.execute(sql`insert into role_assignments (org_id, user_id, role_id, scope_type, granted_by)
        values (${ORG_A}, ${a.userId}, ${b.memberRoleId}, 'org', ${a.userId})`),
    );
    const invitation = await attempt((tx) =>
      tx.execute(sql`insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
        values (${ORG_A}, 'carol@x.io', ${b.memberRoleId}, 'org', 'pending', now() + interval '7 days', ${a.userId})`),
    );
    const rolePermission = await attempt((tx) =>
      tx.execute(sql`insert into role_permissions (org_id, role_id, permission)
        values (${ORG_A}, ${b.memberRoleId}, 'run:cross-org')`),
    );
    expect([pgCode(roleAssignment), pgCode(invitation), pgCode(rolePermission)]).toEqual(['23503', '23503', '23503']);
  });
});

describe('withOrg', () => {
  it('does not leak the org to the next transaction on a reused connection', async () => {
    const single = createDb(pgx.appUrl, { max: 1 });
    try {
      await withOrg(single, ORG_A, (tx) => tx.execute(sql`select 1`));
      const r = await single.pool.query(`select current_setting('app.org_id', true) as v`);
      expect(r.rows[0]?.v ?? '').toBe('');
    } finally {
      await single.close();
    }
  });

  it('rejects a non-uuid org id before querying', async () => {
    await expect(withOrg(db, `x'; drop table runs; --`, async () => 1)).rejects.toThrow(/org id/i);
  });
});

describe('resource_allocations', () => {
  const insertLimit = (orgId: string, projectId: string) =>
    withOrg(db, orgId, (tx) =>
      tx.execute(sql`insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
        values (${orgId}, ${projectId}, 'cpu', 1000, 2000)`),
    );

  it('resource_allocations rows of org A are invisible to org B as agentdesk_app', async () => {
    await insertLimit(ORG_A, a.projectId);
    const own = await withOrg(db, ORG_A, (tx) => tx.execute(sql`select 1 from resource_allocations`));
    expect(own.rows).toHaveLength(1);
    const other = await withOrg(db, ORG_B, (tx) => tx.execute(sql`select 1 from resource_allocations`));
    expect(other.rows).toHaveLength(0);
    const bare = await db.pool.query('select 1 from resource_allocations');
    expect(bare.rows).toHaveLength(0);
  });

  it('org B cannot insert, update or delete rows of org A', async () => {
    const insertError = await insertLimit(ORG_A, a.projectId).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(insertError)).toBe('23505');
    const asB = await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
        values (${ORG_A}, ${a.projectId}, 'memory', 1, 2)`),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(asB)).toBe('42501');
    const updated = await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`update resource_allocations set maximum = 9999 returning 1`),
    );
    expect(updated.rows).toHaveLength(0);
    const deleted = await withOrg(db, ORG_B, (tx) => tx.execute(sql`delete from resource_allocations returning 1`));
    expect(deleted.rows).toHaveLength(0);
  });
});

describe('linked_accounts is gone (BR-26)', () => {
  it('the app role cannot select it: the table no longer exists', async () => {
    const err = await db.pool.query('select 1 from linked_accounts').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe('42P01');
  });
});

describe('project_env_vars constraints', () => {
  type Row = { name?: string; kind?: string; value?: string | null; size?: number; project?: string };
  const insertRow = (r: Row = {}) =>
    withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
        values (${ORG_A}, ${r.project ?? a.projectId}, ${r.name ?? `N_${Math.floor(Math.random() * 1e9)}`},
          ${r.kind ?? 'plain'}, ${r.value === undefined ? 'v' : r.value}, ${r.size ?? 10}, 'u1')`),
    );
  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => pgCode(e),
    );

  it('an insert without id, created_at and updated_at gets a uuid and now() timestamps', async () => {
    await insertRow({ name: 'DEFAULTS' });
    const r = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ id: string; fresh: boolean }>(
        sql`select id, (created_at = updated_at and created_at <= now()) as fresh from project_env_vars where name = 'DEFAULTS'`,
      ),
    );
    expect(r.rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.rows[0]?.fresh).toBe(true);
  });

  it.each(['id', 'created_at', 'updated_at'])('an explicit NULL %s is refused (23502)', async (col) => {
    const code = await codeOf(
      withOrg(db, ORG_A, (tx) =>
        tx.execute(
          sql`insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by, ${sql.identifier(col)})
            values (${ORG_A}, ${a.projectId}, 'NULLCOL', 'plain', 'v', 10, 'u1', null)`,
        ),
      ),
    );
    expect(code).toBe('23502');
  });

  it('a duplicate (project_id, name) is refused (23505), even across kinds', async () => {
    await insertRow({ name: 'DUP' });
    expect(await codeOf(insertRow({ name: 'DUP' }))).toBe('23505');
    expect(await codeOf(insertRow({ name: 'DUP', kind: 'secret', value: null }))).toBe('23505');
  });

  it('the same name is allowed in another project', async () => {
    await insertRow({ name: 'SHARED' });
    await insertRow({ name: 'SHARED', project: a.secondProjectId });
  });

  it('kind other is refused (23514)', async () => {
    expect(await codeOf(insertRow({ kind: 'other' }))).toBe('23514');
  });

  it('a secret row with a value is refused, and one without is accepted', async () => {
    expect(await codeOf(insertRow({ kind: 'secret', value: 'leak' }))).toBe('23514');
    await insertRow({ kind: 'secret', value: null });
  });

  it('a plain row without a value is refused', async () => {
    expect(await codeOf(insertRow({ value: null }))).toBe('23514');
  });

  it('a plain value of 8192 bytes is accepted and 8193 bytes is refused', async () => {
    await insertRow({ value: 'x'.repeat(8192), size: 8200 });
    expect(await codeOf(insertRow({ value: 'x'.repeat(8193) }))).toBe('23514');
  });

  it.each([
    ['LF', 'a\nb'],
    ['CR', 'a\rb'],
  ])('a plain value with %s is refused', async (_n, value) => {
    expect(await codeOf(insertRow({ value }))).toBe('23514');
  });

  it('a plain value with NUL is refused (Postgres text cannot hold it)', async () => {
    expect(await codeOf(insertRow({ value: 'a\u0000b' }))).toBeDefined();
  });

  it.each([0, 8321])('size_bytes %i is refused', async (size) => {
    expect(await codeOf(insertRow({ size }))).toBe('23514');
  });

  it.each([1, 8320])('size_bytes %i is accepted', async (size) => {
    await insertRow({ size });
  });

  it('name 1BAD is refused and _GOOD_1 is accepted', async () => {
    expect(await codeOf(insertRow({ name: '1BAD' }))).toBe('23514');
    await insertRow({ name: '_GOOD_1' });
  });

  it('deleting a project cascades its rows', async () => {
    const pid = await withOrg(db, ORG_A, async (tx) => {
      const r = await tx.execute<{ id: string }>(
        sql`insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
          values (${ORG_A}, 'casc', ${`casc/${Math.random()}`}, ${a.connectionId}, ${a.connectionId}) returning id`,
      );
      return r.rows[0]?.id;
    });
    if (!pid) throw new Error('no project');
    await insertRow({ name: 'CASC', project: pid });
    await withOrg(db, ORG_A, (tx) => tx.execute(sql`delete from projects where id = ${pid}`));
    const left = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`select 1 from project_env_vars where project_id = ${pid}`),
    );
    expect(left.rows).toHaveLength(0);
  });

  it('the list index is on (project_id, kind, name COLLATE "C")', async () => {
    const r = await db.pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes where indexname = 'project_env_vars_project_kind_name_idx'`,
    );
    expect(r.rows[0]?.indexdef).toMatch(/\(project_id, kind, \(?\(?name\)?(::text)? COLLATE "C"\)?\)/);
  });
});

describe('agent configuration columns (two orgs)', () => {
  const rows = (tx: Tx, query: ReturnType<typeof sql>) => tx.execute(query).then((r) => r.rows);

  it('the default-agent select returns only the session org default, and only for that project', async () => {
    await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`update agents set is_default = true, account_label = 'acct A' where id = ${a.agentId}`),
    );
    await withOrg(db, ORG_B, (tx) =>
      tx.execute(sql`update agents set is_default = true, account_label = 'acct B' where id = ${b.agentId}`),
    );
    const seenByA = await withOrg(db, ORG_A, (tx) =>
      rows(tx, sql`select id, account_label from agents where is_default and project_id = ${a.projectId}`),
    );
    expect(seenByA).toEqual([{ id: a.agentId, account_label: 'acct A' }]);
    // org A cannot reach org B's default agent by project or by id
    expect(
      await withOrg(db, ORG_A, (tx) => rows(tx, sql`select id from agents where project_id = ${b.projectId}`)),
    ).toEqual([]);
    expect(await withOrg(db, ORG_A, (tx) => rows(tx, sql`select id from agents where id = ${b.agentId}`))).toEqual([]);
  });

  it('the one-default index is per project: org B may have its own default, a second in one project is refused (23505)', async () => {
    await withOrg(db, ORG_A, (tx) => tx.execute(sql`update agents set is_default = true where id = ${a.agentId}`));
    const err = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into agents (org_id, project_id, name, model, provider, is_default)
        values (${ORG_A}, ${a.projectId}, 'second default', 'm', 'claude', true)`),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe('23505');
  });

  it('the case-insensitive name key is per project and org A cannot write org B limits', async () => {
    const dup = await withOrg(db, ORG_A, async (tx) => {
      await tx.execute(
        sql`insert into agents (org_id, project_id, name, model, provider) values (${ORG_A}, ${a.projectId}, 'Zed', 'm', 'claude')`,
      );
      await tx.execute(
        sql`insert into agents (org_id, project_id, name, model, provider) values (${ORG_A}, ${a.projectId}, 'zED', 'm', 'claude')`,
      );
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(dup)).toBe('23505');
    await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`update projects set timeout_seconds = 120, auto_resume_max = 0 where id = ${b.projectId}`),
    );
    const bLimits = await withOrg(db, ORG_B, (tx) =>
      rows(tx, sql`select timeout_seconds, auto_resume_max from projects where id = ${b.projectId}`),
    );
    expect(bLimits).toEqual([{ timeout_seconds: 86400, auto_resume_max: 5 }]);
  });

  it('a rule with a null agent and a run with an agent name are visible only inside their org', async () => {
    await withOrg(db, ORG_A, (tx) => tx.execute(sql`update rules set agent_id = null where id = ${a.ruleId}`));
    await withOrg(db, ORG_A, (tx) => tx.execute(sql`update runs set agent_name = 'Claude' where id = ${a.runId}`));
    expect(
      await withOrg(db, ORG_B, (tx) =>
        rows(tx, sql`select id from rules where id = ${a.ruleId} union all select id from runs where id = ${a.runId}`),
      ),
    ).toEqual([]);
    expect(
      await withOrg(db, ORG_A, (tx) => rows(tx, sql`select agent_id, id from rules where id = ${a.ruleId}`)),
    ).toEqual([{ agent_id: null, id: a.ruleId }]);
  });
});

describe('connection owner and project side checks', () => {
  it('org A cannot read org B connections by owner_project_id', async () => {
    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute<{ id: string }>(sql`select id from connections where owner_project_id = ${b.projectId}`),
    );
    expect(asA.rows).toEqual([]);
    const asB = await withOrg(db, ORG_B, (tx) =>
      tx.execute<{ id: string }>(sql`select id from connections where owner_project_id = ${b.projectId}`),
    );
    expect(asB.rows.map((r) => r.id)).toContain(b.connectionId);
  });

  it('the per-side checks hold for the app role', async () => {
    const insertSides = (repo: string, board: string, codeId: string | null, boardId: string | null) =>
      pgCode0(
        withOrg(db, ORG_A, (tx) =>
          tx.execute(sql`insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id)
            values (${ORG_A}, 'side', ${repo}, ${board}, ${codeId}, ${boardId})`),
        ),
      );
    expect(await insertSides('', '', a.connectionId, null)).toBe('23514');
    expect(await insertSides('r/x', '', null, null)).toBe('23514');
    expect(await insertSides('', 'b/x', null, null)).toBe('23514');
    expect(await insertSides('', '', null, null)).toBeUndefined();
    expect(await insertSides('r/only', '', a.connectionId, null)).toBeUndefined();
  });
});

const pgCode0 = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => pgCode(e),
  );

describe('RLS on run_comment_claims.source', () => {
  it('org B can neither read nor upgrade a claim of org A', async () => {
    await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`insert into run_comment_claims (org_id, project_id, run_id, comment_id, source, awaits_broker)
        values (${ORG_A}, ${a.projectId}, ${a.runId}, 'rls-source', 'hook', true)`),
    );

    const asB = await withOrg(db, ORG_B, async (tx) => ({
      read: await tx.execute(sql`select source from run_comment_claims where comment_id = 'rls-source'`),
      upgraded: await tx.execute(sql`update run_comment_claims set source = 'broker', awaits_broker = false
        where comment_id = 'rls-source'`),
    }));
    expect(asB.read.rows).toEqual([]);
    expect(asB.upgraded.rowCount).toBe(0);

    const asA = await withOrg(db, ORG_A, (tx) =>
      tx.execute(sql`select source, awaits_broker from run_comment_claims where comment_id = 'rls-source'`),
    );
    expect(asA.rows).toEqual([{ source: 'hook', awaits_broker: true }]);
  });
});
