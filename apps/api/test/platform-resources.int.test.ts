import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AllocationLimits, PlatformResourceAllocationsResponse, PlatformResourcePool } from '@agentdesk/contracts';
import { connections, platformAuditLog, platformOrgAllocations, projects, withOrg } from '@agentdesk/db';
import { FORBIDDEN_DETAIL } from '../src/access/authorize';
import { GateAllocationClient } from '../src/resources/gate-allocation.client';
import { GateTotalsClient } from '../src/resources/gate-totals.client';
import { TEMPORAL_CLIENT } from '../src/temporal/temporal-client.module';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';

const POOL = { RESOURCE_POOL_CPU_MILLICORES: '10000', RESOURCE_POOL_MEMORY_MIB: '20000' };
let t: TestApp;
let unset: TestApp;
let admin: string;
const warnings: string[] = [];

beforeAll(async () => {
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      warnings.push(chunk.toString());
      cb();
    },
  });
  unset = await createTestApp({ logger: pino({ level: 'warn' }, sink) });
  t = await createTestApp({ env: POOL });
  admin = await asPlatformAdmin(t);
});
afterAll(async () => {
  await unset.close();
  await t.close();
});

// The platform table is shared by every org, so each test starts from an empty one (the owner role may delete).
beforeEach(async () => {
  const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
  await owner.connect();
  try {
    await owner.query('delete from platform_org_allocations');
    await owner.query('delete from platform_audit_log where action = $1', ['resource_allocation.updated']);
  } finally {
    await owner.end();
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const limits = (cpuG: number, cpuM: number, memG = 0, memM = 0): AllocationLimits => ({
  cpu: { guaranteed: cpuG, maximum: cpuM },
  memory: { guaranteed: memG, maximum: memM },
});

type Row = { orgId: string; version: number; limits: AllocationLimits };

function put(app: TestApp, cookie: string | undefined, rows: Row[]) {
  return app.app.inject({
    method: 'PUT',
    url: '/api/platform/resource-allocations',
    headers: cookie === undefined ? {} : { cookie },
    payload: { rows },
  });
}

function list(app: TestApp, cookie: string | undefined) {
  return app.app.inject({
    method: 'GET',
    url: '/api/platform/resource-allocations?pageSize=100',
    headers: cookie === undefined ? {} : { cookie },
  });
}

function pool(app: TestApp, cookie: string | undefined) {
  return app.app.inject({
    method: 'GET',
    url: '/api/platform/resource-pool',
    headers: cookie === undefined ? {} : { cookie },
  });
}

async function rowOf(orgId: string) {
  const res = await list(t, admin);
  const page = expectContract('resources.platformResourceAllocationsList', res) as PlatformResourceAllocationsResponse;
  const row = page.items.find((r) => r.orgId === orgId);
  if (!row) throw new Error(`no row for ${orgId}`);
  return row;
}

async function auditRows(orgId: string) {
  const rows = await t.db.orm.select().from(platformAuditLog).where(eq(platformAuditLog.targetOrgId, orgId));
  return rows.filter((r) => r.action === 'resource_allocation.updated');
}

const conflictCodes = (res: { json: () => unknown }): string[] =>
  (res.json() as { errors?: { detail: string }[] }).errors?.map((e) => e.detail) ?? [];

async function seedProject(orgId: string, name: string): Promise<string> {
  return withOrg(t.db, orgId, async (tx) => {
    const [project] = await tx.insert(projects).values({ orgId, name, repoPath: '' }).returning({ id: projects.id });
    const projectId = project?.id ?? '';
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: randomUUID(),
        accountName: 'dev',
        ownerProjectId: projectId,
      })
      .returning({ id: connections.id });
    await tx
      .update(projects)
      .set({
        repoPath: `dev/${name.toLowerCase()}`,
        boardPath: `dev/${name.toLowerCase()}`,
        codeConnectionId: conn?.id ?? null,
        boardConnectionId: conn?.id ?? null,
      })
      .where(eq(projects.id, projectId));
    return projectId;
  });
}

describe('access', () => {
  it('answers 403 to every non-platform caller on all three routes and writes nothing', async () => {
    const org = await createOrg(t, 'Res Guard', 'res-guard');
    const other = await createOrg(t, 'Res Guard Other', 'res-guard-other');
    const p1 = await seedProject(org.id, 'RG1');
    const cookies = {
      owner: await inviteAndLogin(t, org.id, 'rg-owner', 'owner', { type: 'org' }),
      admin: await inviteAndLogin(t, org.id, 'rg-admin', 'admin', { type: 'org' }),
      projectAdmin: await inviteAndLogin(t, org.id, 'rg-padmin', 'admin', { type: 'project', projectIds: [p1] }),
      member: await inviteAndLogin(t, org.id, 'rg-member', 'member', { type: 'org' }),
      otherOrgOwner: await inviteAndLogin(t, other.id, 'rg-other-o', 'owner', { type: 'org' }),
    };
    for (const [who, cookie] of Object.entries(cookies)) {
      const body = [{ orgId: org.id, version: 0, limits: limits(1000, 2000, 1000, 2000) }];
      const read = await list(t, cookie);
      const write = await put(t, cookie, body);
      const poolRes = await pool(t, cookie);
      for (const res of [read, write, poolRes]) {
        expect(res.statusCode, who).toBe(403);
        expect((res.json() as { detail: string }).detail, who).toBe(FORBIDDEN_DETAIL);
      }
    }
    expect((await rowOf(org.id)).limits).toEqual(limits(0, 0));
    expect(await auditRows(org.id)).toHaveLength(0);
  });

  it('answers 401 signed out', async () => {
    expect((await list(t, undefined)).statusCode).toBe(401);
    expect((await put(t, undefined, [])).statusCode).toBe(401);
    expect((await pool(t, undefined)).statusCode).toBe(401);
  });
});

describe('list', () => {
  it('reads a new org as 0/0 at version 0, with reserved null when the gate is unreadable (BR-30)', async () => {
    const org = await createOrg(t, 'Res New', 'res-new');
    const res = await list(t, admin);
    expect(res.statusCode).toBe(200);
    const row = await rowOf(org.id);
    expect(row).toMatchObject({ orgName: 'Res New', version: 0, limits: limits(0, 0), reserved: null, borrowed: null });
  });

  it('reports reserved per org and borrowed as the part above the guarantee', async () => {
    const org = await createOrg(t, 'Res Live', 'res-live');
    const saved = await put(t, admin, [{ orgId: org.id, version: 0, limits: limits(1000, 4000, 2000, 8000) }]);
    expect(saved.statusCode).toBe(200);
    vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
      poolReserved: { cpuMillicores: 2500, memoryMiB: 1000 },
      byOrg: { [org.id]: { cpuMillicores: 2500, memoryMiB: 1000 } },
    });
    const row = await rowOf(org.id);
    expect(row.reserved).toEqual({ cpu: 2500, memory: 1000 });
    expect(row.borrowed).toEqual({ cpu: 1500, memory: 0 });
  });
});

describe('save', () => {
  it('saves limits, bumps the version and writes one audit row per changed org (BR-1, BR-22)', async () => {
    const a = await createOrg(t, 'Res Save A', 'res-save-a');
    const b = await createOrg(t, 'Res Save B', 'res-save-b');
    const c = await createOrg(t, 'Res Save C', 'res-save-c');
    const res = await put(t, admin, [
      { orgId: a.id, version: 0, limits: limits(1000, 3000, 1000, 3000) },
      { orgId: b.id, version: 0, limits: limits(0, 2000, 0, 2000) },
      // unchanged: 0/0 again
      { orgId: c.id, version: 0, limits: limits(0, 0) },
    ]);
    const saved = expectContract(
      'resources.platformResourceAllocationsUpdate',
      res,
    ) as PlatformResourceAllocationsResponse;
    expect(saved.items.map((r) => r.orgId).sort()).toEqual([a.id, b.id].sort());
    expect((await rowOf(a.id)).version).toBe(1);
    expect((await rowOf(a.id)).limits).toEqual(limits(1000, 3000, 1000, 3000));
    expect((await rowOf(c.id)).version).toBe(0);
    expect(await auditRows(a.id)).toHaveLength(1);
    expect(await auditRows(b.id)).toHaveLength(1);
    expect(await auditRows(c.id)).toHaveLength(0);
  });

  it('saves nothing when one row of a mixed request is invalid (all or nothing)', async () => {
    const a = await createOrg(t, 'Res Mixed A', 'res-mixed-a');
    const b = await createOrg(t, 'Res Mixed B', 'res-mixed-b');
    const res = await put(t, admin, [
      { orgId: a.id, version: 0, limits: limits(1000, 3000, 1000, 3000) },
      { orgId: b.id, version: 0, limits: limits(5000, 1000, 0, 0) },
    ]);
    expect(res.statusCode).toBe(409);
    expect(conflictCodes(res)).toContain('maximum_below_guaranteed');
    expect((await rowOf(a.id)).limits).toEqual(limits(0, 0));
    expect((await rowOf(a.id)).version).toBe(0);
    expect(await auditRows(a.id)).toHaveLength(0);
    expect(await auditRows(b.id)).toHaveLength(0);
  });

  it('rejects a stale version on the second of two sequential saves (BR-7, BR-23)', async () => {
    const org = await createOrg(t, 'Res Stale', 'res-stale');
    const first = await put(t, admin, [{ orgId: org.id, version: 0, limits: limits(1000, 3000, 0, 0) }]);
    expect(first.statusCode).toBe(200);
    const second = await put(t, admin, [{ orgId: org.id, version: 0, limits: limits(2000, 3000, 0, 0) }]);
    expect(second.statusCode).toBe(409);
    expect(conflictCodes(second)).toEqual(['stale_version']);
    expect((await rowOf(org.id)).limits.cpu.guaranteed).toBe(1000);
    expect(await auditRows(org.id)).toHaveLength(1);
  });

  it('rejects a maximum over the pool and guarantees summing over the pool', async () => {
    const a = await createOrg(t, 'Res Over A', 'res-over-a');
    const b = await createOrg(t, 'Res Over B', 'res-over-b');
    const overMax = await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(0, 10001, 0, 0) }]);
    expect(overMax.statusCode).toBe(409);
    expect(conflictCodes(overMax)).toEqual(['over_parent_maximum']);
    expect((await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(6000, 6000, 0, 0) }])).statusCode).toBe(200);
    const sum = await put(t, admin, [{ orgId: b.id, version: 0, limits: limits(5000, 5000, 0, 0) }]);
    expect(sum.statusCode).toBe(409);
    expect(conflictCodes(sum)).toEqual(['over_parent_guarantee']);
    expect((await rowOf(b.id)).limits).toEqual(limits(0, 0));
  });

  it('only accepts a reducing save while over-allocated (BR-25)', async () => {
    const a = await createOrg(t, 'Res Reduce A', 'res-reduce-a');
    const b = await createOrg(t, 'Res Reduce B', 'res-reduce-b');
    // Over the pool of 10000 cpu: the env total was lowered after these were saved.
    await t.db.orm.insert(platformOrgAllocations).values([
      { targetOrgId: a.id, dimension: 'cpu', guaranteed: 8000, maximum: 8000, version: 1 },
      { targetOrgId: a.id, dimension: 'memory', guaranteed: 0, maximum: 0, version: 1 },
      { targetOrgId: b.id, dimension: 'cpu', guaranteed: 6000, maximum: 6000, version: 1 },
      { targetOrgId: b.id, dimension: 'memory', guaranteed: 0, maximum: 0, version: 1 },
    ]);
    const poolRes = expectContract('resources.platformResourcePool', await pool(t, admin)) as PlatformResourcePool;
    expect(poolRes.overAllocated).toBe(true);
    const raise = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(8500, 9000, 0, 0) }]);
    expect(raise.statusCode).toBe(409);
    expect(conflictCodes(raise)).toEqual(['not_reducing']);
    const reduce = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(7000, 8000, 0, 0) }]);
    expect(reduce.statusCode).toBe(200);
  });

  describe('a maximum above the lowered total (BR-25, BR-6)', () => {
    async function seedOver(prefix: string) {
      const a = await createOrg(t, `${prefix} A`, `${prefix.toLowerCase().replace(/ /g, '-')}-a`);
      const b = await createOrg(t, `${prefix} B`, `${prefix.toLowerCase().replace(/ /g, '-')}-b`);
      // Over the pool (10000 cpu, 20000 memory) in both dimensions; a's maximums are above the pool.
      await t.db.orm.insert(platformOrgAllocations).values([
        { targetOrgId: a.id, dimension: 'cpu', guaranteed: 8000, maximum: 12000, version: 1 },
        { targetOrgId: a.id, dimension: 'memory', guaranteed: 15000, maximum: 25000, version: 1 },
        { targetOrgId: b.id, dimension: 'cpu', guaranteed: 6000, maximum: 6000, version: 1 },
        { targetOrgId: b.id, dimension: 'memory', guaranteed: 10000, maximum: 10000, version: 1 },
      ]);
      return a;
    }

    it('accepts a lowering that leaves the maximum as it was while the sum stays over (200)', async () => {
      const a = await seedOver('Res Max Keep');
      const res = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(7000, 12000, 14000, 25000) }]);
      expect(res.statusCode).toBe(200);
      expect((await rowOf(a.id)).limits).toEqual(limits(7000, 12000, 14000, 25000));
    });

    it('refuses that maximum once the cpu sum fits (409 over_parent_maximum)', async () => {
      const a = await seedOver('Res Max Cpu');
      const res = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(4000, 12000, 15000, 25000) }]);
      expect(res.statusCode).toBe(409);
      expect(conflictCodes(res)).toEqual(['over_parent_maximum']);
      expect((await rowOf(a.id)).limits).toEqual(limits(8000, 12000, 15000, 25000));
    });

    it('refuses that maximum once the memory sum fits (409 over_parent_maximum)', async () => {
      const a = await seedOver('Res Max Mem');
      const res = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(8000, 12000, 10000, 25000) }]);
      expect(res.statusCode).toBe(409);
      expect(conflictCodes(res)).toEqual(['over_parent_maximum']);
      expect((await rowOf(a.id)).limits).toEqual(limits(8000, 12000, 15000, 25000));
    });

    it('refuses a raised guarantee with the maximum left as it was (409 not_reducing)', async () => {
      const a = await seedOver('Res Max Raise');
      const res = await put(t, admin, [{ orgId: a.id, version: 1, limits: limits(8500, 12000, 15000, 25000) }]);
      expect(res.statusCode).toBe(409);
      expect(conflictCodes(res)).toEqual(['not_reducing']);
    });
  });

  it('answers 404 for an unknown org and writes nothing for the others in the request', async () => {
    const a = await createOrg(t, 'Res Unknown', 'res-unknown');
    const res = await put(t, admin, [
      { orgId: a.id, version: 0, limits: limits(0, 1000, 0, 0) },
      { orgId: randomUUID(), version: 0, limits: limits(0, 1000, 0, 0) },
    ]);
    expect(res.statusCode).toBe(404);
    expect((await rowOf(a.id)).limits).toEqual(limits(0, 0));
  });

  it('answers 400 for a request naming the same org twice', async () => {
    const a = await createOrg(t, 'Res Twice', 'res-twice');
    const res = await put(t, admin, [
      { orgId: a.id, version: 0, limits: limits(0, 1000, 0, 0) },
      { orgId: a.id, version: 0, limits: limits(0, 2000, 0, 0) },
    ]);
    expect(res.statusCode).toBe(400);
    expect((await rowOf(a.id)).limits).toEqual(limits(0, 0));
  });
});

describe('pool unset (BR-26)', () => {
  it('refuses a guarantee above 0 with pool_unset and accepts 0/0, and logs one warning at start', async () => {
    const cookie = await asPlatformAdmin(unset);
    const org = await createOrg(unset, 'Res Unset', 'res-unset');
    const refused = await put(unset, cookie, [{ orgId: org.id, version: 0, limits: limits(1000, 2000, 0, 0) }]);
    expect(refused.statusCode).toBe(409);
    expect(conflictCodes(refused)).toContain('pool_unset');
    const zero = await put(unset, cookie, [{ orgId: org.id, version: 0, limits: limits(0, 0, 0, 0) }]);
    expect(zero.statusCode).toBe(200);
    const unsetWarnings = warnings.filter((w) => w.includes('RESOURCE_POOL'));
    expect(unsetWarnings).toHaveLength(1);
  });

  it('reports a null maximum per dimension with status 200', async () => {
    const cookie = await asPlatformAdmin(unset);
    const body = expectContract('resources.platformResourcePool', await pool(unset, cookie)) as PlatformResourcePool;
    expect(body.figures.cpu.maximum).toBeNull();
    expect(body.figures.memory.maximum).toBeNull();
  });
});

describe('pool', () => {
  it('sums guarantees and reports reserved null with status 200 when the gate is unreadable (BR-30)', async () => {
    const a = await createOrg(t, 'Res Pool A', 'res-pool-a');
    await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(2000, 5000, 3000, 6000) }]);
    const res = await pool(t, admin);
    expect(res.statusCode).toBe(200);
    const body = expectContract('resources.platformResourcePool', res) as PlatformResourcePool;
    expect(body.figures.cpu).toEqual({
      maximum: 10000,
      guaranteed: 2000,
      reserved: null,
      borrowed: null,
      available: null,
    });
    expect(body.figures.memory.guaranteed).toBe(3000);
    expect(body.overAllocated).toBe(false);
  });

  it('derives borrowed and available from the gate totals', async () => {
    const a = await createOrg(t, 'Res Pool Live', 'res-pool-live');
    await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(2000, 5000, 3000, 6000) }]);
    vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
      poolReserved: { cpuMillicores: 3500, memoryMiB: 1000 },
      byOrg: { [a.id]: { cpuMillicores: 3500, memoryMiB: 1000 } },
    });
    const body = expectContract('resources.platformResourcePool', await pool(t, admin)) as PlatformResourcePool;
    expect(body.figures.cpu).toEqual({
      maximum: 10000,
      guaranteed: 2000,
      reserved: 3500,
      borrowed: 1500,
      available: 6500,
    });
    expect(body.figures.memory.borrowed).toBe(0);
  });
});

describe('setAllocation signal to the resource gate', () => {
  it('sends one signal per changed org, with the stored org id and no project', async () => {
    const a = await createOrg(t, 'Res Sig A', 'res-sig-a');
    const b = await createOrg(t, 'Res Sig B', 'res-sig-b');
    const c = await createOrg(t, 'Res Sig C', 'res-sig-c');
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const res = await put(t, admin, [
      { orgId: a.id, version: 0, limits: limits(1000, 3000, 1000, 3000) },
      { orgId: b.id, version: 0, limits: limits(0, 2000, 0, 2000) },
      { orgId: c.id, version: 0, limits: limits(0, 0) },
    ]);
    expect(res.statusCode).toBe(200);
    expect(send.mock.calls.map(([p]) => p)).toEqual([
      { orgId: a.id, projectId: null, limits: limits(1000, 3000, 1000, 3000), version: expect.any(Number) },
      { orgId: b.id, projectId: null, limits: limits(0, 2000, 0, 2000), version: expect.any(Number) },
    ]);
    // The worker's loadRun takes the newest updated_at (epoch ms) of the org's rows: the sent version must equal it.
    for (const org of [a, b]) {
      const stored = await t.db.orm
        .select({ updatedAt: platformOrgAllocations.updatedAt })
        .from(platformOrgAllocations)
        .where(eq(platformOrgAllocations.targetOrgId, org.id));
      const readBack = Math.max(...stored.map((r) => r.updatedAt.getTime()));
      expect(send.mock.calls.find(([p]) => p.orgId === org.id)?.[0].version).toBe(readBack);
    }
  });

  it('sends nothing when the save is refused', async () => {
    const a = await createOrg(t, 'Res Sig Refused', 'res-sig-refused');
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const res = await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(5000, 1000, 0, 0) }]);
    expect(res.statusCode).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the save when the signal cannot be sent', async () => {
    const a = await createOrg(t, 'Res Sig Down', 'res-sig-down');
    const temporal = t.app.get<{ workflow: { signalWithStart: () => Promise<unknown> } }>(TEMPORAL_CLIENT);
    vi.spyOn(temporal.workflow, 'signalWithStart').mockRejectedValue(new Error('temporal down'));
    const res = await put(t, admin, [{ orgId: a.id, version: 0, limits: limits(0, 2000, 0, 2000) }]);
    expect(res.statusCode).toBe(200);
    expect((await rowOf(a.id)).limits).toEqual(limits(0, 2000, 0, 2000));
  });
});
