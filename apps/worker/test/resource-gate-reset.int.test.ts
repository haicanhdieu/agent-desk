import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { SIGNAL, TASK_QUEUE, WORKFLOW, resourceGateWorkflowId, runWorkflowId } from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import type { ResourceVector } from '@agentdesk/contracts';
import { createTimeSkippingTestEnv } from './helpers/temporal-env';
import { restoreGate } from '../src/activities/gate-restore.activity';
import { ensureResourceGate } from '../src/resource-gate-boot';
import {
  gateTotals,
  releaseSlot,
  requestResourceSlot,
  resourceGateState,
  type ResourceGateState,
} from '../src/workflows/signals';
import type { GateTotals } from '../src/workflows/resource-gate-algo';
import { grantsQuery } from './stub-workflows';

const ORG_A = '99999999-9999-4999-8999-999999999991';
const ORG_B = '99999999-9999-4999-8999-999999999992';
const POOL: ResourceVector = { cpuMillicores: 8000, memoryMiB: 16384 };

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
let pgx: TestPg;
let db: Db;
let restoreFailures = 0;
let restoreCalls = 0;
// A run id to release in the window between the database read and the restoreLeases signal.
let releaseBeforeRestore: string | null = null;
let heldA = '';
const conn: Record<string, string> = {};
const project: Record<string, string> = {};

async function owner<T>(orgId: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    if (orgId) await c.query(`select set_config('app.org_id', $1, true)`, [orgId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

async function seedRun(orgId: string, projectId: string, status: string, cpu: number, mem: number): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source,
                         status, reserved_cpu_millicores, reserved_memory_mib)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual', $3, $4, $5) returning id`,
      [orgId, projectId, status, cpu, mem],
    );
    return r.rows[0]?.id ?? '';
  });
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  for (const org of [ORG_A, ORG_B]) {
    await owner(org, async (c) => {
      await c.query(`insert into organization (id, name, slug, created_at) values ($1, $2, $2, now())`, [
        org,
        `o-${org.slice(-1)}`,
      ]);
      const p = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, $2, '', null, null) returning id`,
        [org, `p-${org.slice(-1)}`],
      );
      project[org] = p.rows[0]?.id ?? '';
      const r = await c.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
        [org, `fake-${org}`, project[org]],
      );
      conn[org] = r.rows[0]?.id ?? '';
      await c.query(
        `update projects set repo_path = $3, board_path = $3, code_connection_id = $2, board_connection_id = $2
         where id = $1`,
        [project[org], conn[org], `dev/demo-${org.slice(-1)}`],
      );
    });
  }
  // Org A: saved org and project limits, and one running run holding 1000 millicores / 512 MiB.
  await owner(null, async (c) => {
    await c.query(
      `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum, updated_at)
       values ($1, 'cpu', 2000, 4000, now()), ($1, 'memory', 1024, 4096, now())`,
      [ORG_A],
    );
  });
  await owner(ORG_A, async (c) => {
    await c.query(
      `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum, updated_at)
       values ($1, $2, 'cpu', 500, 1500, now()), ($1, $2, 'memory', 256, 1024, now())`,
      [ORG_A, project[ORG_A]],
    );
  });
  heldA = await seedRun(ORG_A, project[ORG_A] ?? '', 'running', 1000, 512);
  // Org B: a running run of its own, with no saved limits.
  await seedRun(ORG_B, project[ORG_B] ?? '', 'running', 2000, 1024);

  env = await createTimeSkippingTestEnv();
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath: fileURLToPath(new URL('./stub-workflows.ts', import.meta.url)),
    activities: {
      readPlatformPool: async (): Promise<ResourceVector | null> => POOL,
      // The real restore, signalling the gate under test; it can be told to fail first.
      restoreGateState: async (): Promise<void> => {
        restoreCalls += 1;
        if (restoreFailures > 0) {
          restoreFailures -= 1;
          throw new Error('database unavailable');
        }
        await restoreGate({
          db,
          gate: {
            signal: async (name, ...args) => {
              const h = env.client.workflow.getHandle(resourceGateWorkflowId);
              if (name === SIGNAL.restoreLeases && releaseBeforeRestore !== null) {
                // The run ended after the read and told the gate before the restore arrived.
                await h.signal(releaseSlot, releaseBeforeRestore);
              }
              await h.signal(name, ...args);
            },
          },
        });
      },
    },
  });
  running = worker.run();
}, 240_000);

afterAll(async () => {
  worker.shutdown();
  await running;
  await env.teardown();
  await db?.close();
  await pgx?.stop();
});

beforeEach(async () => {
  restoreFailures = 0;
  restoreCalls = 0;
  releaseBeforeRestore = null;
  try {
    await env.client.workflow.getHandle(resourceGateWorkflowId).terminate('test reset');
  } catch {
    // No gate yet (or already gone).
  }
});

const gate = () => env.client.workflow.getHandle(resourceGateWorkflowId);

async function settled(): Promise<ResourceGateState> {
  for (let i = 0; i < 400; i += 1) {
    const st = await gate().query<ResourceGateState>(resourceGateState);
    if (st.settled) return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('gate did not settle');
}

const request = (runId: string, orgId: string, cpu: number, mem: number) => ({
  runId,
  orgId,
  projectId: project[orgId] ?? '',
  vector: { cpuMillicores: cpu, memoryMiB: mem },
  kind: 'new' as const,
});

describe('a resource gate that starts fresh rebuilds itself', () => {
  it('gate reset rebuilds leases (the boot path)', async () => {
    await ensureResourceGate(env.client, POOL);
    await gate().terminate('reset');
    await ensureResourceGate(env.client, POOL);
    await settled();
    const totals = await gate().query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual({ cpuMillicores: 3000, memoryMiB: 1536 });
    expect(totals.byOrg[ORG_A]).toEqual({ cpuMillicores: 1000, memoryMiB: 512 });
  });

  it('a gate started by a run seed rebuilds too', async () => {
    // A run workflow that can be granted (a lease whose run is gone is dropped by the gate).
    const stub = await env.client.workflow.start('RunStub', {
      taskQueue: TASK_QUEUE,
      workflowId: runWorkflowId('seed-run'),
    });
    await env.client.workflow.signalWithStart(WORKFLOW.resourceGate, {
      workflowId: resourceGateWorkflowId,
      taskQueue: TASK_QUEUE,
      args: [{ pool: POOL }],
      signal: requestResourceSlot,
      signalArgs: [request('seed-run', ORG_A, 500, 256), { pool: POOL, org: null, project: null }],
    });
    const st = await settled();
    expect(await stub.query<number>(grantsQuery)).toBe(1);
    const totals = await gate().query<GateTotals>(gateTotals);
    // The two held runs plus the new request, which fits the restored limits of org A's project.
    expect(totals.poolReserved).toEqual({ cpuMillicores: 3500, memoryMiB: 1792 });
    expect(totals.byOrg[ORG_A]).toEqual({ cpuMillicores: 1500, memoryMiB: 768 });
    expect(totals.byOrg[ORG_B]).toEqual({ cpuMillicores: 2000, memoryMiB: 1024 });
    expect(st.queue).toEqual([]);
  });

  it('limits are re-sent: a run over the saved project maximum waits without any seed', async () => {
    await ensureResourceGate(env.client, POOL);
    await settled();
    await gate().signal(requestResourceSlot, request('run-over', ORG_A, 1000, 512));
    const st = await settled();
    expect(st.queue).toEqual([{ runId: 'run-over', reason: 'project_full' }]);
    expect(st.leases).not.toContain('run-over');
  });

  it('retries when the database fails once, and admits nothing before it succeeds', async () => {
    restoreFailures = 1;
    await ensureResourceGate(env.client, POOL);
    // Asked while the restore has not succeeded: it must not be admitted against an empty lease list.
    await gate().signal(requestResourceSlot, request('run-early', ORG_A, 1000, 512));
    const st = await settled();
    expect(restoreCalls).toBe(2);
    expect(st.queue).toEqual([{ runId: 'run-early', reason: 'project_full' }]);
    const totals = await gate().query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual({ cpuMillicores: 3000, memoryMiB: 1536 });
  });

  it('keeps retrying past the usual attempt cap until the database is back', async () => {
    // Five failures use up the usual attempt cap; the backoff is real time (1+2+4+8+16 s) and the test waits for it.
    restoreFailures = 5;
    await ensureResourceGate(env.client, POOL);
    for (let i = 0; i < 800 && restoreCalls < 6; i += 1) await new Promise((r) => setTimeout(r, 100));
    const st = await settled();
    expect(restoreCalls).toBe(6);
    expect(st.leases).toContain(heldA);
  }, 90_000);

  it('does not restore a lease for a run that released while the rebuild was pending', async () => {
    releaseBeforeRestore = heldA;
    await ensureResourceGate(env.client, POOL);
    const st = await settled();
    expect(st.leases).not.toContain(heldA);
    const totals = await gate().query<GateTotals>(gateTotals);
    expect(totals.poolReserved).toEqual({ cpuMillicores: 2000, memoryMiB: 1024 });
    expect(totals.byOrg[ORG_A]).toBeUndefined();
  });

  it("counts another org's held run under that org only", async () => {
    await ensureResourceGate(env.client, POOL);
    await settled();
    const totals = await gate().query<GateTotals>(gateTotals);
    expect(totals.byOrg[ORG_B]).toEqual({ cpuMillicores: 2000, memoryMiB: 1024 });
    expect(totals.byOrg[ORG_A]).toEqual({ cpuMillicores: 1000, memoryMiB: 512 });
  });
});
