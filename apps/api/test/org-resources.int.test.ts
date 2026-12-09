import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AllocationLimits,
  AuditEntryDto,
  OrgResourceAllocationsResponse,
  OrgResources,
  Page,
  ProjectResources,
  RunDto,
} from '@agentdesk/contracts';
import {
  auditLog,
  connections,
  platformOrgAllocations,
  projects,
  resourceAllocations,
  runs,
  withOrg,
} from '@agentdesk/db';
import { FORBIDDEN_DETAIL } from '../src/access/authorize';
import { GateAllocationClient } from '../src/resources/gate-allocation.client';
import { GateTotalsClient } from '../src/resources/gate-totals.client';
import { TEMPORAL_CLIENT } from '../src/temporal/temporal-client.module';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';

let t: TestApp;
let platformAdmin: string;

beforeAll(async () => {
  t = await createTestApp({ env: { RESOURCE_POOL_CPU_MILLICORES: '100000', RESOURCE_POOL_MEMORY_MIB: '200000' } });
  platformAdmin = await asPlatformAdmin(t);
});
afterAll(async () => {
  await t.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const limits = (cpuG: number, cpuM: number, memG = 0, memM = 0): AllocationLimits => ({
  cpu: { guaranteed: cpuG, maximum: cpuM },
  memory: { guaranteed: memG, maximum: memM },
});

const get = (cookie: string | undefined, url: string) =>
  t.app.inject({ method: 'GET', url, headers: cookie === undefined ? {} : { cookie } });
const put = (cookie: string | undefined, url: string, payload: object) =>
  t.app.inject({ method: 'PUT', url, headers: cookie === undefined ? {} : { cookie }, payload });

/** The org's platform-set limits, written straight to the platform table (the platform route has its own tests). */
async function setOrgLimits(orgId: string, l: AllocationLimits): Promise<void> {
  for (const dimension of ['cpu', 'memory'] as const) {
    await t.db.orm
      .insert(platformOrgAllocations)
      .values({ targetOrgId: orgId, dimension, ...l[dimension], version: 1 })
      .onConflictDoUpdate({
        target: [platformOrgAllocations.targetOrgId, platformOrgAllocations.dimension],
        set: l[dimension],
      });
  }
}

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

let refSeq = 0;
async function seedRun(
  orgId: string,
  projectId: string,
  over: { status: string; cpu?: number; memory?: number; queuedAt?: Date; waitReason?: string },
): Promise<string> {
  refSeq += 1;
  return withOrg(t.db, orgId, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId,
        command: 'fix',
        skillName: 'fix',
        ticketRef: `or-${refSeq}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status: over.status,
        reservedCpuMillicores: over.cpu ?? null,
        reservedMemoryMib: over.memory ?? null,
        waitReason: over.waitReason ?? null,
        ...(over.queuedAt === undefined ? {} : { queuedAt: over.queuedAt }),
      })
      .returning({ id: runs.id });
    if (!row) throw new Error('no run');
    return row.id;
  });
}

interface World {
  orgId: string;
  p1: string;
  p2: string;
  owner: string;
  admin: string;
  member: string;
  viewer: string;
  adminOnP1: string;
}

let worldSeq = 0;
async function world(label: string): Promise<World> {
  worldSeq += 1;
  const tag = `${label}${worldSeq}`;
  const org = await createOrg(t, `Org ${tag}`, `or-${tag}`);
  const p1 = await seedProject(org.id, `${tag}A`);
  const p2 = await seedProject(org.id, `${tag}B`);
  return {
    orgId: org.id,
    p1,
    p2,
    owner: await inviteAndLogin(t, org.id, `${tag}-owner`, 'owner', { type: 'org' }),
    admin: await inviteAndLogin(t, org.id, `${tag}-admin`, 'admin', { type: 'org' }),
    member: await inviteAndLogin(t, org.id, `${tag}-member`, 'member', { type: 'org' }),
    viewer: await inviteAndLogin(t, org.id, `${tag}-viewer`, 'viewer', { type: 'org' }),
    adminOnP1: await inviteAndLogin(t, org.id, `${tag}-padmin`, 'admin', { type: 'project', projectIds: [p1] }),
  };
}

const orgUrl = (w: { orgId: string }, tail: string) => `/api/orgs/${w.orgId}/${tail}`;
const conflictCodes = (res: { json: () => unknown }): string[] =>
  (res.json() as { errors?: { detail: string }[] }).errors?.map((e) => e.detail) ?? [];
const savedRows = (orgId: string, projectId: string) =>
  withOrg(t.db, orgId, (tx) =>
    tx.select().from(resourceAllocations).where(eq(resourceAllocations.projectId, projectId)),
  );

/** A saved limit row, written inside the org's scope (the table is row-level secured). */
const seedAllocation = (orgId: string, projectId: string, l: AllocationLimits) =>
  withOrg(t.db, orgId, (tx) =>
    tx
      .insert(resourceAllocations)
      .values((['cpu', 'memory'] as const).map((dimension) => ({ orgId, projectId, dimension, ...l[dimension] }))),
  );
const allocationAudit = (orgId: string) =>
  withOrg(t.db, orgId, (tx) =>
    tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, 'resource_allocation.updated'))),
  );

describe('access (BR-2, BR-5, BR-19, BR-20)', () => {
  it('lets owner and admin read the org figures and project allocations and save them', async () => {
    const w = await world('acc');
    await setOrgLimits(w.orgId, limits(1000, 8000, 1000, 8000));
    for (const cookie of [w.owner, w.admin]) {
      expectContract('resources.orgResources', await get(cookie, orgUrl(w, 'resources')));
      expectContract('resources.orgResourceAllocationsList', await get(cookie, orgUrl(w, 'resource-allocations')));
      const saved = await put(cookie, orgUrl(w, 'resource-allocations'), {
        rows: [{ projectId: w.p1, limits: limits(0, 2000, 0, 2000) }],
      });
      expectContract('resources.orgResourceAllocationsUpdate', saved);
    }
  });

  it('answers 403 to a member, a viewer and a project-scoped admin on every org route, and writes nothing', async () => {
    const w = await world('deny');
    await setOrgLimits(w.orgId, limits(1000, 8000, 1000, 8000));
    const body = { rows: [{ projectId: w.p1, limits: limits(0, 1000, 0, 1000) }] };
    for (const [who, cookie] of Object.entries({ member: w.member, viewer: w.viewer, projectAdmin: w.adminOnP1 })) {
      const reads = [
        await get(cookie, orgUrl(w, 'resources')),
        await get(cookie, orgUrl(w, 'resource-allocations')),
        await put(cookie, orgUrl(w, 'resource-allocations'), body),
      ];
      for (const res of reads) {
        expect(res.statusCode, who).toBe(403);
        expect((res.json() as { detail: string }).detail, who).toBe(FORBIDDEN_DETAIL);
      }
    }
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
    expect(await allocationAudit(w.orgId)).toHaveLength(0);
  });

  it('answers 403 before any id lookup: a viewer asking for an unknown project id still gets 403', async () => {
    const w = await world('before');
    const res = await put(w.viewer, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: randomUUID(), limits: limits(0, 1, 0, 1) }],
    });
    expect(res.statusCode).toBe(403);
  });

  it('answers 404 to the owner of another org on every org route, with no figures in the body (BR-19)', async () => {
    const a = await world('xa');
    const b = await world('xb');
    await setOrgLimits(b.orgId, limits(1000, 8000, 1000, 8000));
    const body = { rows: [{ projectId: b.p1, limits: limits(0, 1000, 0, 1000) }] };
    const responses = [
      await get(a.owner, orgUrl(b, 'resources')),
      await get(a.owner, orgUrl(b, 'resource-allocations')),
      await put(a.owner, orgUrl(b, 'resource-allocations'), body),
    ];
    for (const res of responses) {
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('8000');
      expect(res.body).not.toContain(b.p1);
    }
    expect(await savedRows(b.orgId, b.p1)).toHaveLength(0);
  });

  it('answers 403 to a platform admin (no membership) on the org routes', async () => {
    const w = await world('pa');
    const body = { rows: [{ projectId: w.p1, limits: limits(0, 1000, 0, 1000) }] };
    expect((await get(platformAdmin, orgUrl(w, 'resources'))).statusCode).toBe(403);
    expect((await get(platformAdmin, orgUrl(w, 'resource-allocations'))).statusCode).toBe(403);
    expect((await put(platformAdmin, orgUrl(w, 'resource-allocations'), body)).statusCode).toBe(403);
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
  });

  it('answers 401 signed out', async () => {
    const w = await world('anon');
    expect((await get(undefined, orgUrl(w, 'resources'))).statusCode).toBe(401);
    expect((await get(undefined, orgUrl(w, 'resource-allocations'))).statusCode).toBe(401);
    expect((await put(undefined, orgUrl(w, 'resource-allocations'), { rows: [] })).statusCode).toBe(401);
    expect((await get(undefined, `/api/projects/${w.p1}/resources`)).statusCode).toBe(401);
  });

  it('lets owner and admin read the project figures, refuses a member and a viewer, and gives a project admin of P1 a 404 for P2 (BR-20, #444)', async () => {
    const w = await world('proj');
    for (const cookie of [w.owner, w.admin, w.adminOnP1]) {
      expectContract('resources.projectResources', await get(cookie, `/api/projects/${w.p1}/resources`));
    }
    for (const cookie of [w.member, w.viewer]) {
      const denied = await get(cookie, `/api/projects/${w.p1}/resources`);
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain('guaranteed');
    }
    const other = await get(w.adminOnP1, `/api/projects/${w.p2}/resources`);
    expect(other.statusCode).toBe(404);
    expect(other.body).not.toContain('guaranteed');
  });

  it('answers 404 for a project of another org', async () => {
    const a = await world('pxa');
    const b = await world('pxb');
    const res = await get(a.owner, `/api/projects/${b.p1}/resources`);
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /api/orgs/:orgId/resources (BR-24, BR-29)', () => {
  it('says the platform pool is set, and shows only that boolean, never the pool numbers', async () => {
    const w = await world('pset');
    const res = expectContract('resources.orgResources', await get(w.owner, orgUrl(w, 'resources'))) as OrgResources;
    expect(res.platformUnset).toBe(false);
    expect(Object.keys(res).sort()).toEqual(['cpu', 'memory', 'platformUnset']);
  });

  it('says the platform pool is unset when the pool keys are not configured', async () => {
    const w = await world('punset');
    const unset = await createTestApp({ pg: t.pg });
    try {
      const res = await unset.app.inject({ method: 'GET', url: orgUrl(w, 'resources'), headers: { cookie: w.owner } });
      const body = expectContract('resources.orgResources', res) as OrgResources;
      expect(body.platformUnset).toBe(true);
      const project = await unset.app.inject({
        method: 'GET',
        url: `/api/projects/${w.p1}/resources`,
        headers: { cookie: w.owner },
      });
      expect((expectContract('resources.projectResources', project) as ProjectResources).platformUnset).toBe(true);
    } finally {
      await unset.close();
    }
  });

  it('reads a new org as 0/0 with the live figures null when the gate cannot be read', async () => {
    const w = await world('new');
    const res = expectContract('resources.orgResources', await get(w.owner, orgUrl(w, 'resources'))) as OrgResources;
    expect(res.cpu).toEqual({ guaranteed: 0, maximum: 0, reserved: null, borrowed: null, available: null });
    expect(res.memory).toEqual({ guaranteed: 0, maximum: 0, reserved: null, borrowed: null, available: null });
  });

  it('reports reserved from the gate for this org only, borrowed above the guarantee and what is available', async () => {
    const w = await world('live');
    const other = await world('liveother');
    await setOrgLimits(w.orgId, limits(1000, 4000, 2000, 8000));
    vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
      poolReserved: { cpuMillicores: 9500, memoryMiB: 7000 },
      byOrg: {
        [w.orgId]: { cpuMillicores: 2500, memoryMiB: 1000 },
        [other.orgId]: { cpuMillicores: 7000, memoryMiB: 6000 },
      },
    });
    const res = expectContract('resources.orgResources', await get(w.owner, orgUrl(w, 'resources'))) as OrgResources;
    expect(res.cpu).toEqual({ guaranteed: 1000, maximum: 4000, reserved: 2500, borrowed: 1500, available: 1500 });
    expect(res.memory).toEqual({ guaranteed: 2000, maximum: 8000, reserved: 1000, borrowed: 0, available: 7000 });
  });

  it('reads reserved as 0 when the gate answers but holds nothing for the org', async () => {
    const w = await world('zero');
    vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
      poolReserved: { cpuMillicores: 0, memoryMiB: 0 },
      byOrg: {},
    });
    const res = expectContract('resources.orgResources', await get(w.owner, orgUrl(w, 'resources'))) as OrgResources;
    expect(res.cpu.reserved).toBe(0);
    expect(res.cpu.available).toBe(0);
  });
});

describe('GET /api/orgs/:orgId/resource-allocations (BR-27)', () => {
  it('lists the org projects with reserved from their runs and borrowed above the guarantee', async () => {
    const w = await world('list');
    await setOrgLimits(w.orgId, limits(2000, 8000, 2000, 8000));
    await seedAllocation(w.orgId, w.p1, limits(500, 4000, 500, 4000));
    await seedRun(w.orgId, w.p1, { status: 'running', cpu: 1000, memory: 1500 });
    await seedRun(w.orgId, w.p1, { status: 'idle', cpu: 500, memory: 500 });
    await seedRun(w.orgId, w.p1, { status: 'succeeded' });
    await seedRun(w.orgId, w.p2, { status: 'running', cpu: 200, memory: 300 });
    const res = expectContract(
      'resources.orgResourceAllocationsList',
      await get(w.admin, orgUrl(w, 'resource-allocations')),
    ) as OrgResourceAllocationsResponse;
    const row1 = res.find((r) => r.projectId === w.p1);
    expect(row1?.limits).toEqual(limits(500, 4000, 500, 4000));
    expect(row1?.figures).toEqual({ reserved: { cpu: 1500, memory: 2000 }, borrowed: { cpu: 1000, memory: 1500 } });
    // BR-27: no row means guaranteed 0 and the org's maximum
    const row2 = res.find((r) => r.projectId === w.p2);
    expect(row2?.limits).toEqual(limits(0, 8000, 0, 8000));
    expect(row2?.figures).toEqual({ reserved: { cpu: 200, memory: 300 }, borrowed: { cpu: 200, memory: 300 } });
  });

  it('never lists another org projects', async () => {
    const a = await world('lista');
    const b = await world('listb');
    const res = expectContract(
      'resources.orgResourceAllocationsList',
      await get(a.owner, orgUrl(a, 'resource-allocations')),
    ) as OrgResourceAllocationsResponse;
    expect(res.map((r) => r.projectId).sort()).toEqual([a.p1, a.p2].sort());
    expect(res.map((r) => r.projectId)).not.toContain(b.p1);
  });
});

describe('PUT /api/orgs/:orgId/resource-allocations (BR-2, BR-6, BR-7, BR-22)', () => {
  it('saves the project limits, returns the saved rows and writes one audit row per changed project', async () => {
    const w = await world('save');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [
        { projectId: w.p1, limits: limits(1000, 4000, 1000, 4000) },
        { projectId: w.p2, limits: limits(1000, 6000, 1000, 6000) },
      ],
    });
    const saved = expectContract('resources.orgResourceAllocationsUpdate', res) as OrgResourceAllocationsResponse;
    expect(saved.map((r) => r.projectId).sort()).toEqual([w.p1, w.p2].sort());
    expect(saved.find((r) => r.projectId === w.p1)?.limits).toEqual(limits(1000, 4000, 1000, 4000));
    const stored = await savedRows(w.orgId, w.p1);
    expect(stored.map((r) => [r.dimension, r.guaranteed, r.maximum]).sort()).toEqual([
      ['cpu', 1000, 4000],
      ['memory', 1000, 4000],
    ]);
    const audit = await allocationAudit(w.orgId);
    expect(audit).toHaveLength(2);
    expect(audit.map((a) => a.projectIds).sort()).toEqual([[w.p1], [w.p2]].sort());
    expect(audit.every((a) => a.targetType === 'org' && a.targetId === w.orgId)).toBe(true);
    expect(audit[0]?.payload).toMatchObject({ before: null, after: expect.any(Object) as unknown });
  });

  it('writes no audit row for a project whose limits did not change', async () => {
    const w = await world('same');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const body = { rows: [{ projectId: w.p1, limits: limits(1000, 4000, 1000, 4000) }] };
    expect((await put(w.owner, orgUrl(w, 'resource-allocations'), body)).statusCode).toBe(200);
    const again = expectContract(
      'resources.orgResourceAllocationsUpdate',
      await put(w.owner, orgUrl(w, 'resource-allocations'), body),
    ) as OrgResourceAllocationsResponse;
    expect(again).toEqual([]);
    expect(await allocationAudit(w.orgId)).toHaveLength(1);
  });

  it('refuses a project maximum above the org maximum with 409 and writes nothing (BR-6)', async () => {
    const w = await world('over-max');
    await setOrgLimits(w.orgId, limits(1000, 4000, 1000, 4000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [
        { projectId: w.p1, limits: limits(0, 2000, 0, 2000) },
        { projectId: w.p2, limits: limits(0, 4001, 0, 2000) },
      ],
    });
    expect(res.statusCode).toBe(409);
    expect(conflictCodes(res)).toContain('over_parent_maximum');
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
    expect(await savedRows(w.orgId, w.p2)).toHaveLength(0);
    expect(await allocationAudit(w.orgId)).toHaveLength(0);
  });

  it('refuses project guarantees that sum above the org guarantee, counting unedited projects (BR-7)', async () => {
    const w = await world('over-g');
    await setOrgLimits(w.orgId, limits(1000, 4000, 1000, 4000));
    await seedAllocation(w.orgId, w.p2, limits(800, 1000, 0, 1000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(300, 1000, 0, 1000) }],
    });
    expect(res.statusCode).toBe(409);
    expect(conflictCodes(res)).toContain('over_parent_guarantee');
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
  });

  describe('a project maximum above the lowered org maximum (BR-25, BR-6)', () => {
    async function overWorld(name: string) {
      const w = await world(name);
      // The org was lowered after these were saved: p1's maximum sits above the org maximum (4000) and the guarantees
      // add up to 1600 cpu and 1500 memory against an org guarantee of 1000 each.
      await setOrgLimits(w.orgId, limits(1000, 4000, 1000, 4000));
      await seedAllocation(w.orgId, w.p1, limits(800, 5000, 1500, 5000));
      await seedAllocation(w.orgId, w.p2, limits(800, 1000, 0, 1000));
      return w;
    }

    it('accepts a lowering that leaves the maximum as it was while the sum stays over (200)', async () => {
      const w = await overWorld('keep-max');
      const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
        rows: [{ projectId: w.p1, limits: limits(700, 5000, 1400, 5000) }],
      });
      expect(res.statusCode).toBe(200);
    });

    it('refuses that maximum once the cpu sum fits (409 over_parent_maximum)', async () => {
      const w = await overWorld('fit-cpu');
      const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
        rows: [{ projectId: w.p1, limits: limits(100, 5000, 1500, 5000) }],
      });
      expect(res.statusCode).toBe(409);
      expect(conflictCodes(res)).toEqual(['over_parent_maximum']);
    });

    it('refuses that maximum once the memory sum fits (409 over_parent_maximum)', async () => {
      const w = await overWorld('fit-mem');
      const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
        rows: [{ projectId: w.p1, limits: limits(800, 5000, 100, 5000) }],
      });
      expect(res.statusCode).toBe(409);
      expect(conflictCodes(res)).toEqual(['over_parent_maximum']);
    });
  });

  it('refuses a guarantee above the maximum with 409 and writes nothing (BR-7)', async () => {
    const w = await world('g-gt-m');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(3000, 2000, 0, 1000) }],
    });
    expect(res.statusCode).toBe(409);
    expect(conflictCodes(res)).toContain('maximum_below_guaranteed');
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
  });

  it('answers 404 for a project that is not in the org and saves nothing, not even the valid rows', async () => {
    const w = await world('foreign');
    const other = await world('foreignother');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [
        { projectId: w.p1, limits: limits(0, 1000, 0, 1000) },
        { projectId: other.p1, limits: limits(0, 1000, 0, 1000) },
      ],
    });
    expect(res.statusCode).toBe(404);
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
    expect(await savedRows(other.orgId, other.p1)).toHaveLength(0);
  });

  it('answers 400 when a project is named twice', async () => {
    const w = await world('dup');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [
        { projectId: w.p1, limits: limits(0, 1000, 0, 1000) },
        { projectId: w.p1, limits: limits(0, 2000, 0, 2000) },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(0);
  });

  it('lets a lowered project maximum below a set runner size save (BR-31)', async () => {
    const w = await world('runner');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    await withOrg(t.db, w.orgId, (tx) =>
      tx.update(projects).set({ runnerCpuMillicores: 3000, runnerMemoryMib: 3000 }).where(eq(projects.id, w.p1)),
    );
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(0, 1000, 0, 1000) }],
    });
    expect(res.statusCode).toBe(200);
  });

  it('shows the saved change in the org audit page, with who changed it and the project as the level (TC-22.1)', async () => {
    const w = await world('audit');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    expect(
      (
        await put(w.admin, orgUrl(w, 'resource-allocations'), {
          rows: [{ projectId: w.p1, limits: limits(0, 1000, 0, 1000) }],
        })
      ).statusCode,
    ).toBe(200);
    const page = expectContract('audit.list', await get(w.owner, orgUrl(w, 'audit'))) as Page<AuditEntryDto>;
    const entry = page.items.find((e) => e.action === 'resource_allocation.updated');
    expect(entry?.actor).not.toBeNull();
    expect(entry?.projects.map((p) => p.id)).toEqual([w.p1]);
  });
});

describe('GET /api/projects/:projectId/resources (BR-27, BR-20)', () => {
  it('says the platform pool is set, and shows only that boolean', async () => {
    const w = await world('prset');
    const res = expectContract(
      'resources.projectResources',
      await get(w.admin, `/api/projects/${w.p1}/resources`),
    ) as ProjectResources;
    expect(res.platformUnset).toBe(false);
    expect(Object.keys(res).sort()).toEqual(['cpu', 'memory', 'platformUnset']);
  });

  it('reads the project limits and what its own runs reserve, and nothing of its sibling', async () => {
    const w = await world('pr');
    await setOrgLimits(w.orgId, limits(2000, 8000, 2000, 8000));
    await seedAllocation(w.orgId, w.p1, limits(500, 4000, 1000, 5000));
    await seedRun(w.orgId, w.p1, { status: 'running', cpu: 1000, memory: 1500 });
    await seedRun(w.orgId, w.p2, { status: 'running', cpu: 3000, memory: 3000 });
    const res = expectContract(
      'resources.projectResources',
      await get(w.adminOnP1, `/api/projects/${w.p1}/resources`),
    ) as ProjectResources;
    expect(res.cpu).toEqual({ guaranteed: 500, maximum: 4000, reserved: 1000, borrowed: 500, available: 3000 });
    expect(res.memory).toEqual({ guaranteed: 1000, maximum: 5000, reserved: 1500, borrowed: 500, available: 3500 });
  });

  it('inherits the org maximum with a guarantee of 0 when the project has no row (BR-27)', async () => {
    const w = await world('pr-inh');
    await setOrgLimits(w.orgId, limits(2000, 8000, 2000, 6000));
    const res = expectContract(
      'resources.projectResources',
      await get(w.admin, `/api/projects/${w.p2}/resources`),
    ) as ProjectResources;
    expect(res.cpu).toMatchObject({ guaranteed: 0, maximum: 8000, reserved: 0, borrowed: 0, available: 8000 });
    expect(res.memory).toMatchObject({ guaranteed: 0, maximum: 6000, reserved: 0, borrowed: 0, available: 6000 });
  });
});

describe('run wait reason and queue position', () => {
  const runOf = async (cookie: string, runId: string) =>
    expectContract('runs.get', await get(cookie, `/api/runs/${runId}`)) as RunDto;

  it('gives a queued run its stored wait reason and 1 plus the older queued runs of the same project', async () => {
    const w = await world('q');
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
    await seedRun(w.orgId, w.p2, { status: 'queued', queuedAt: at(0), waitReason: 'platform_full' });
    const first = await seedRun(w.orgId, w.p1, { status: 'queued', queuedAt: at(1), waitReason: 'org_full' });
    const second = await seedRun(w.orgId, w.p1, { status: 'queued', queuedAt: at(2), waitReason: 'project_full' });
    const third = await seedRun(w.orgId, w.p1, { status: 'queued', queuedAt: at(3) });
    await seedRun(w.orgId, w.p1, { status: 'running', queuedAt: at(0), cpu: 1, memory: 1 });
    expect(await runOf(w.viewer, first)).toMatchObject({ queuePosition: 1, waitReason: 'org_full' });
    expect(await runOf(w.viewer, second)).toMatchObject({ queuePosition: 2, waitReason: 'project_full' });
    expect(await runOf(w.viewer, third)).toMatchObject({ queuePosition: 3, waitReason: null });
  });

  it('gives a run that is not queued no position, and ignores an unknown stored reason', async () => {
    const w = await world('q2');
    const running = await seedRun(w.orgId, w.p1, { status: 'running', cpu: 1, memory: 1, waitReason: 'bogus' });
    const queued = await seedRun(w.orgId, w.p1, { status: 'queued', waitReason: 'bogus' });
    expect(await runOf(w.viewer, running)).toMatchObject({ queuePosition: null, waitReason: null });
    expect(await runOf(w.viewer, queued)).toMatchObject({ queuePosition: 1, waitReason: null });
  });

  it('counts only the same project when it lists runs', async () => {
    const w = await world('q3');
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
    await seedRun(w.orgId, w.p2, { status: 'queued', queuedAt: at(0) });
    const mine = await seedRun(w.orgId, w.p1, { status: 'queued', queuedAt: at(1), waitReason: 'org_full' });
    const res = expectContract('runs.list', await get(w.viewer, `/api/projects/${w.p1}/runs`)) as {
      items: { id: string; queuePosition: number | null; waitReason: string | null }[];
    };
    expect(res.items.find((r) => r.id === mine)).toMatchObject({ queuePosition: 1, waitReason: 'org_full' });
  });
});

describe('setAllocation signal to the resource gate', () => {
  it('sends one signal per changed project with the session org id, even when the body names another org', async () => {
    const w = await world('sig');
    const other = await world('sigother');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      orgId: other.orgId,
      rows: [
        { projectId: w.p1, limits: limits(1000, 4000, 1000, 4000) },
        { projectId: w.p2, limits: limits(0, 8000, 0, 8000) },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(send.mock.calls.map(([p]) => p)).toEqual([
      { orgId: w.orgId, projectId: w.p1, limits: limits(1000, 4000, 1000, 4000), version: expect.any(Number) },
      { orgId: w.orgId, projectId: w.p2, limits: limits(0, 8000, 0, 8000), version: expect.any(Number) },
    ]);
  });

  it('sends a version equal to the updated_at the worker reads back for the saved rows (R2-1)', async () => {
    const w = await world('sig-ver');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(1000, 4000, 1000, 4000) }],
    });
    expect(res.statusCode).toBe(200);
    const rows = await savedRows(w.orgId, w.p1);
    // The worker's loadRun takes the newest updated_at (epoch ms) of the project's rows.
    const readBack = Math.max(...rows.map((r) => r.updatedAt.getTime()));
    expect(send.mock.calls.map(([p]) => p.version)).toEqual([readBack]);
  });

  it('sends a project that had no row (it inherited) with the limits now stored, and nothing for an unchanged one', async () => {
    const w = await world('sig-inh');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const inherited = limits(0, 8000, 0, 8000);
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const body = { rows: [{ projectId: w.p1, limits: inherited }] };
    expect((await put(w.owner, orgUrl(w, 'resource-allocations'), body)).statusCode).toBe(200);
    expect(send.mock.calls.map(([p]) => p)).toEqual([
      { orgId: w.orgId, projectId: w.p1, limits: inherited, version: expect.any(Number) },
    ]);
    send.mockClear();
    expect((await put(w.owner, orgUrl(w, 'resource-allocations'), body)).statusCode).toBe(200);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing when the save is refused', async () => {
    const w = await world('sig-refused');
    await setOrgLimits(w.orgId, limits(1000, 4000, 1000, 4000));
    const send = vi.spyOn(t.app.get(GateAllocationClient), 'send').mockResolvedValue();
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(0, 4001, 0, 1000) }],
    });
    expect(res.statusCode).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the save when the signal cannot be sent', async () => {
    const w = await world('sig-down');
    await setOrgLimits(w.orgId, limits(4000, 8000, 4000, 8000));
    const temporal = t.app.get<{ workflow: { signalWithStart: () => Promise<unknown> } }>(TEMPORAL_CLIENT);
    vi.spyOn(temporal.workflow, 'signalWithStart').mockRejectedValue(new Error('temporal down'));
    const res = await put(w.owner, orgUrl(w, 'resource-allocations'), {
      rows: [{ projectId: w.p1, limits: limits(0, 1000, 0, 1000) }],
    });
    expect(res.statusCode).toBe(200);
    expect(await savedRows(w.orgId, w.p1)).toHaveLength(2);
  });
});
