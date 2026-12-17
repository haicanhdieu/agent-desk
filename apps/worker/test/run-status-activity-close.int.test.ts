import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withOrg, runActivity, runActivityState, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { and, eq } from 'drizzle-orm';
import { setRunStatus } from '../src/activities/run-status.activity';

const ORG = '44444444-4444-4444-8444-444444444444';
const T0 = '2026-11-12T10:00:00.000Z';
const T1 = '2026-11-12T10:10:00.000Z';
const T2 = '2026-11-12T10:20:00.000Z';
let pgx: TestPg;
let db: Db;
let projectId: string;

async function seedRun(): Promise<string> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
      [ORG, projectId],
    );
    const runId = r.rows[0]?.id;
    if (!runId) throw new Error('seed failed');
    await c.query(
      `insert into run_activity_state (run_id, org_id, project_id, rev, capabilities) values ($1, $2, $3, 5, '{}')`,
      [runId, ORG, projectId],
    );
    for (const [kind, itemId, status] of [
      ['task', 'a', 'running'],
      ['subagent', 'b', 'running'],
      ['task', 'done', 'completed'],
    ] as const) {
      await c.query(
        `insert into run_activity (org_id, project_id, run_id, kind, item_id, text, status, source, src_seq, rev)
         values ($1, $2, $3, $4, $5, 'x', $6, 'declared', 1, 5)`,
        [ORG, projectId, runId, kind, itemId, status],
      );
    }
    await c.query('commit');
    return runId;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  await c.query('begin');
  await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
  const proj = await c.query<{ id: string }>(
    `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
     values ($1, 'demo', '', null, null) returning id`,
    [ORG],
  );
  await c.query('commit');
  await c.end();
  projectId = proj.rows[0]?.id ?? '';
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

const items = (runId: string) =>
  withOrg(db, ORG, (tx) =>
    tx
      .select()
      .from(runActivity)
      .where(and(eq(runActivity.runId, runId)))
      .orderBy(runActivity.itemId),
  );

describe('setRunStatus closes running activity', () => {
  it.each(['paused', 'succeeded', 'failed', 'cancelled', 'expired'] as const)(
    'closes running items when the status becomes %s',
    async (status) => {
      const runId = await seedRun();
      await setRunStatus(db, { orgId: ORG, runId, status, at: T0 });
      const rows = await items(runId);
      const byId = Object.fromEntries(rows.map((r) => [r.itemId, r]));
      for (const id of ['a', 'b']) {
        expect(byId[id]?.status).toBe('cancelled');
        expect(byId[id]?.endedAt?.toISOString()).toBe(T0);
        expect(byId[id]?.rev).toBe(6);
      }
      expect(byId['done']?.status).toBe('completed');
      expect(byId['done']?.rev).toBe(5);
      const state = await withOrg(db, ORG, (tx) =>
        tx.select().from(runActivityState).where(eq(runActivityState.runId, runId)),
      );
      expect(state[0]?.rev).toBe(6);
    },
  );

  it('leaves running items alone for running and idle', async () => {
    const runId = await seedRun();
    await setRunStatus(db, { orgId: ORG, runId, status: 'running', at: T0 });
    await setRunStatus(db, { orgId: ORG, runId, status: 'idle', at: T1 });
    const rows = await items(runId);
    expect(rows.filter((r) => r.status === 'running').map((r) => r.itemId)).toEqual(['a', 'b']);
    expect(rows.every((r) => r.rev === 5)).toBe(true);
  });

  it('keeps the old items closed when the run resumes', async () => {
    const runId = await seedRun();
    await setRunStatus(db, { orgId: ORG, runId, status: 'paused', at: T0 });
    await setRunStatus(db, { orgId: ORG, runId, status: 'running', at: T1 });
    await setRunStatus(db, { orgId: ORG, runId, status: 'idle', at: T2 });
    const rows = await items(runId);
    expect(rows.filter((r) => r.itemId !== 'done').every((r) => r.status === 'cancelled')).toBe(true);
    expect(rows.find((r) => r.itemId === 'a')?.endedAt?.toISOString()).toBe(T0);
  });
});

describe('setRunStatus closes only its own run', () => {
  it('leaves the running items of another run alone when run A closes', async () => {
    const runA = await seedRun();
    const runB = await seedRun();
    await setRunStatus(db, { orgId: ORG, runId: runA, status: 'paused', at: T0 });
    const a = await items(runA);
    expect(a.filter((r) => r.itemId !== 'done').every((r) => r.status === 'cancelled')).toBe(true);
    const b = await items(runB);
    expect(b.filter((r) => r.status === 'running').map((r) => r.itemId)).toEqual(['a', 'b']);
    expect(b.every((r) => r.rev === 5)).toBe(true);
    const stateB = await withOrg(db, ORG, (tx) =>
      tx.select().from(runActivityState).where(eq(runActivityState.runId, runB)),
    );
    expect(stateB[0]?.rev).toBe(5);
  });
});
