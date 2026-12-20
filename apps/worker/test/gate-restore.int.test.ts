import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNAL } from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { readHeldLeases, readRestoreLimits, restoreGate } from '../src/activities/gate-restore.activity';

const ORG_A = '88888888-8888-4888-8888-888888888881';
const ORG_B = '88888888-8888-4888-8888-888888888882';
const ORG_C = '88888888-8888-4888-8888-888888888883';

let pgx: TestPg;
let db: Db;
const project: Record<string, string> = {};
const project2: Record<string, string> = {};
let liveTest = '';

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

async function seedProject(orgId: string): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, $2, '', null, null) returning id`,
      [orgId, `p-${Math.random()}`],
    );
    const projectId = r.rows[0]?.id ?? '';
    const k = await c.query<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
       values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
      [orgId, `fake-${orgId}`, projectId],
    );
    await c.query(
      `update projects set repo_path = $3, board_path = $3, code_connection_id = $2, board_connection_id = $2
       where id = $1`,
      [projectId, k.rows[0]?.id, `dev/demo-${Math.random()}`],
    );
    return projectId;
  });
}

async function seedRun(
  orgId: string,
  projectId: string,
  status: string,
  reserved: { cpu: number; mem: number } | null,
): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source,
                         status, reserved_cpu_millicores, reserved_memory_mib)
       values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual', $3, $4, $5) returning id`,
      [orgId, projectId, status, reserved?.cpu ?? null, reserved?.mem ?? null],
    );
    return r.rows[0]?.id ?? '';
  });
}

async function seedSetupTest(orgId: string, projectId: string, status: string, ended: boolean): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into setup_tests (org_id, project_id, status, script_sha256, started_by, ended_at)
       values ($1, $2, $3, 'sha', 'u', $4) returning id`,
      [orgId, projectId, status, ended ? new Date() : null],
    );
    return r.rows[0]?.id ?? '';
  });
}

async function putOrgLimits(orgId: string, cpu: [number, number], mem: [number, number], at: string): Promise<void> {
  await owner(null, async (c) => {
    await c.query(
      `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum, updated_at)
       values ($1, 'cpu', $2, $3, $6), ($1, 'memory', $4, $5, $6)`,
      [orgId, cpu[0], cpu[1], mem[0], mem[1], at],
    );
  });
}

async function putProjectLimits(
  orgId: string,
  projectId: string,
  cpu: [number, number],
  mem: [number, number],
  at: string,
): Promise<void> {
  await owner(orgId, async (c) => {
    await c.query(
      `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum, updated_at)
       values ($1, $2, 'cpu', $3, $4, $7), ($1, $2, 'memory', $5, $6, $7)`,
      [orgId, projectId, cpu[0], cpu[1], mem[0], mem[1], at],
    );
  });
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  for (const org of [ORG_A, ORG_B, ORG_C]) {
    await owner(org, async (c) => {
      await c.query(`insert into organization (id, name, slug, created_at) values ($1, $2, $2, now())`, [
        org,
        `o-${org.slice(-1)}`,
      ]);
    });
    project[org] = await seedProject(org);
    project2[org] = await seedProject(org);
  }
  // Org A: held runs in each holding status (plus runs that must not be read).
  for (const status of ['starting', 'running', 'idle', 'done']) {
    await seedRun(ORG_A, project[ORG_A] ?? '', status, { cpu: 500, mem: 256 });
  }
  await seedRun(ORG_A, project[ORG_A] ?? '', 'queued', { cpu: 500, mem: 256 });
  await seedRun(ORG_A, project[ORG_A] ?? '', 'paused', { cpu: 500, mem: 256 });
  await seedRun(ORG_A, project[ORG_A] ?? '', 'succeeded', { cpu: 500, mem: 256 });
  await seedRun(ORG_A, project[ORG_A] ?? '', 'running', null);
  // Org B: one held run in the second project.
  await seedRun(ORG_B, project2[ORG_B] ?? '', 'running', { cpu: 1000, mem: 512 });
  // Org C: a live setup test holds a pod; a queued, an ended and a finished one do not.
  liveTest = await seedSetupTest(ORG_C, project[ORG_C] ?? '', 'running', false);
  await seedSetupTest(ORG_C, project[ORG_C] ?? '', 'queued', false);
  await seedSetupTest(ORG_C, project[ORG_C] ?? '', 'running', true);
  // Org C: no held run, but saved limits (must not produce a payload).
  await putOrgLimits(ORG_C, [1, 2], [3, 4], '2026-12-01T00:00:00.000Z');
  // Org A limits: org rows and a project row; Org B: no limit rows at all.
  await putOrgLimits(ORG_A, [2000, 4000], [1024, 2048], '2026-12-02T10:00:00.000Z');
  await putProjectLimits(ORG_A, project[ORG_A] ?? '', [500, 1000], [256, 512], '2026-12-02T11:00:00.000Z');
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

describe('readHeldLeases', () => {
  it('returns held runs only, with their reserved vector', async () => {
    const leases = await readHeldLeases(db);
    const a = leases.filter((l) => l.orgId === ORG_A);
    expect(a).toHaveLength(4);
    for (const l of a) {
      expect(l.projectId).toBe(project[ORG_A]);
      expect(l.vector).toEqual({ cpuMillicores: 500, memoryMiB: 256 });
      expect(l.runId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('keeps each org rows under its own orgId', async () => {
    const leases = await readHeldLeases(db);
    const b = leases.filter((l) => l.orgId === ORG_B);
    expect(b).toEqual([
      {
        runId: expect.any(String),
        orgId: ORG_B,
        projectId: project2[ORG_B],
        vector: { cpuMillicores: 1000, memoryMiB: 512 },
      },
    ]);
    expect(leases.filter((l) => l.orgId === ORG_C)).toEqual([]);
  });
});

describe('readHeldLeases with setup tests', () => {
  it('also returns the running setup tests that are not ended, at the test size, signalled at their own workflow', async () => {
    const size = { cpuMillicores: 2000, memoryMiB: 2048 };
    const leases = await readHeldLeases(db, size);
    expect(leases.filter((l) => l.orgId === ORG_C)).toEqual([
      {
        runId: liveTest,
        workflowId: `setup-test-${liveTest}`,
        orgId: ORG_C,
        projectId: project[ORG_C],
        vector: size,
      },
    ]);
    // Runs are read as before.
    expect(leases.filter((l) => l.orgId === ORG_A)).toHaveLength(4);
  });

  it("restores a test's lease at the size recorded when it was admitted, else its runner's size, else the test size", async () => {
    const size = { cpuMillicores: 2000, memoryMiB: 2048 };
    const mk = (cpu: number | null, mem: number | null, runner: string | null) =>
      owner(ORG_C, async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into setup_tests (org_id, project_id, runner_id, status, script_sha256, started_by,
                                    reserved_cpu_millicores, reserved_memory_mib)
           values ($1, $2, $3, 'running', 'sha', 'u', $4, $5) returning id`,
          [ORG_C, project[ORG_C], runner, cpu, mem],
        );
        return r.rows[0]?.id ?? '';
      });
    const runner = await owner(ORG_C, async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runners (org_id, project_id, name, size)
         values ($1, $2, 'r-restore', '{"cpuMillicores":8000,"memoryMiB":16384}') returning id`,
        [ORG_C, project[ORG_C]],
      );
      return r.rows[0]?.id ?? '';
    });
    const recorded = await mk(1000, 1024, runner);
    const fromRunner = await mk(null, null, runner);
    const orphan = await mk(null, null, null);
    try {
      const byId = new Map((await readHeldLeases(db, size)).map((l) => [l.runId, l.vector]));
      expect(byId.get(recorded)).toEqual({ cpuMillicores: 1000, memoryMiB: 1024 });
      expect(byId.get(fromRunner)).toEqual({ cpuMillicores: 8000, memoryMiB: 16384 });
      expect(byId.get(orphan)).toEqual(size);
    } finally {
      await owner(ORG_C, async (c) => {
        await c.query('delete from setup_tests where id = any($1)', [[recorded, fromRunner, orphan]]);
        await c.query('delete from runners where id = $1', [runner]);
      });
    }
  });
});

describe('readRestoreLimits', () => {
  it('sends the org and project limits with the newest updated_at as version', async () => {
    const leases = (await readHeldLeases(db)).filter((l) => l.orgId === ORG_A);
    const payloads = await readRestoreLimits(db, leases);
    expect(payloads).toEqual(
      expect.arrayContaining([
        {
          orgId: ORG_A,
          projectId: null,
          limits: { cpu: { guaranteed: 2000, maximum: 4000 }, memory: { guaranteed: 1024, maximum: 2048 } },
          version: Date.parse('2026-12-02T10:00:00.000Z'),
        },
        {
          orgId: ORG_A,
          projectId: project[ORG_A],
          limits: { cpu: { guaranteed: 500, maximum: 1000 }, memory: { guaranteed: 256, maximum: 512 } },
          version: Date.parse('2026-12-02T11:00:00.000Z'),
        },
      ]),
    );
    expect(payloads).toHaveLength(2);
  });

  it("never reads another org's limits and skips orgs and projects without rows", async () => {
    const all = await readHeldLeases(db);
    const payloads = await readRestoreLimits(
      db,
      all.filter((l) => l.orgId === ORG_B),
    );
    expect(payloads).toEqual([]);
    const forA = await readRestoreLimits(
      db,
      all.filter((l) => l.orgId === ORG_A),
    );
    expect(forA.every((p) => p.orgId === ORG_A)).toBe(true);
    expect(forA.some((p) => p.orgId === ORG_C)).toBe(false);
  });
});

describe('restoreGate', () => {
  it('signals limits first, then one restoreLeases with every lease', async () => {
    const calls: { name: string; args: unknown[] }[] = [];
    await restoreGate({
      db,
      gate: {
        signal: async (name, ...args) => {
          calls.push({ name, args });
        },
      },
    });
    const names = calls.map((c) => c.name);
    expect(names.filter((n) => n === SIGNAL.restoreLeases)).toHaveLength(1);
    expect(names.at(-1)).toBe(SIGNAL.restoreLeases);
    expect(names.slice(0, -1).every((n) => n === SIGNAL.setAllocation)).toBe(true);
    expect(names.filter((n) => n === SIGNAL.setAllocation)).toHaveLength(2);
    const last = calls.at(-1)?.args[0] as { leases: { orgId: string }[] };
    expect(last.leases).toHaveLength(5);
  });

  it('sends nothing when no run holds capacity', async () => {
    for (const org of [ORG_A, ORG_B, ORG_C]) {
      await owner(org, async (c) => {
        await c.query(`update runs set status = 'succeeded' where status in ('starting','running','idle','done')`);
      });
    }
    const calls: string[] = [];
    await restoreGate({
      db,
      gate: {
        signal: async (name) => {
          calls.push(name);
        },
      },
    });
    expect(calls).toEqual([]);
  });
});
