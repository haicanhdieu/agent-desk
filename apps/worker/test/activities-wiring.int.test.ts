import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNAL, resourceGateWorkflowId } from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { build, newRecorded } from './helpers/activity-deps';

const ORG = '99999999-9999-4999-8999-999999999991';

let pgx: TestPg;
let db: Db;
let projectId = '';
let runId = '';

async function inOrg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  await inOrg(async (c) => {
    await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'wire', 'wire', now())`, [ORG]);
    const project = await c.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, 'wire-p', '', null, null) returning id`,
      [ORG],
    );
    projectId = project.rows[0]?.id ?? '';
    const conn = await c.query<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
       values ($1, 'fake', '{"code":true,"board":true}', 'fake-wire', 'dev', $2) returning id`,
      [ORG, projectId],
    );
    const connectionId = conn.rows[0]?.id ?? '';
    await c.query(
      `update projects set repo_path = 'dev/wire', board_path = 'dev/wire', code_connection_id = $2,
         board_connection_id = $2 where id = $1`,
      [projectId, connectionId],
    );
    const run = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source,
                         status, reserved_cpu_millicores, reserved_memory_mib)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual', 'running', 750, 384) returning id`,
      [ORG, projectId],
    );
    runId = run.rows[0]?.id ?? '';
  });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

describe('createActivities restoreGateState', () => {
  it('signals the held lease to the platform resource gate workflow', async () => {
    const rec = newRecorded();
    await build(undefined, rec, db).restoreGateState();
    expect(rec.handleSignals).toEqual([
      [
        resourceGateWorkflowId,
        SIGNAL.restoreLeases,
        { leases: [{ runId, orgId: ORG, projectId, vector: { cpuMillicores: 750, memoryMiB: 384 } }] },
      ],
    ]);
  });
});
