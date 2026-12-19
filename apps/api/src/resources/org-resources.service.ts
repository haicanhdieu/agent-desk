import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import {
  figures,
  poolFromConfig,
  validateProjectAllocations,
  type AllocationRowInput,
  type AllocationValidationError,
} from '@agentdesk/core';
import {
  platformOrgAllocations,
  projects,
  resourceAllocations,
  runners,
  runs,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import type {
  AllocationLimits,
  OrgResourceAllocationsResponse,
  OrgResources,
  ProjectAllocationRow,
  ProjectResources,
  PutOrgResourceAllocationsRequest,
  RunnerSize,
} from '@agentdesk/contracts';
import { writeAuditEntry } from '../audit/audit-entry';
import { ValidationProblemException } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { GateAllocationClient, type SetAllocationInput } from './gate-allocation.client';
import { GateTotalsClient } from './gate-totals.client';
import { ResourceConflictException } from './platform-resources.service';

const ZERO: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

const sameLimits = (a: AllocationLimits, b: AllocationLimits): boolean =>
  a.cpu.guaranteed === b.cpu.guaranteed &&
  a.cpu.maximum === b.cpu.maximum &&
  a.memory.guaranteed === b.memory.guaranteed &&
  a.memory.maximum === b.memory.maximum;

/** BR-27: a project with no row has a guarantee of 0 and inherits the org's maximum. */
const inherited = (org: AllocationLimits): AllocationLimits => ({
  cpu: { guaranteed: 0, maximum: org.cpu.maximum },
  memory: { guaranteed: 0, maximum: org.memory.maximum },
});

/** `cpu.guaranteed` on row 2 becomes the JSON pointer `/rows/2/limits/cpu/guaranteed`. */
const pointerOf = (index: number, field: string): string => `/rows/${index}/limits/${field.replace('.', '/')}`;

interface ProjectInfo {
  id: string;
  name: string;
  runner: RunnerSize | null;
  /** The saved limits; undefined when the project has no row (it then inherits the org's maximum). */
  saved: AllocationLimits | undefined;
  reserved: { cpu: number; memory: number };
}

/** The org's accounting and project allocations: reads under `withOrg`, always filtered by `org_id` (and `project_id`). */
@Injectable()
export class OrgResourcesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(GateTotalsClient) private readonly gate: GateTotalsClient,
    @Inject(GateAllocationClient) private readonly allocations: GateAllocationClient,
  ) {}

  /** The org's limits from the platform table (a missing row reads 0/0). Only ever the session org's rows. */
  private async orgLimits(tx: Tx, orgId: string): Promise<AllocationLimits> {
    const rows = await tx.select().from(platformOrgAllocations).where(eq(platformOrgAllocations.targetOrgId, orgId));
    const out = structuredClone(ZERO);
    for (const r of rows) {
      if (r.dimension === 'cpu') out.cpu = { guaranteed: r.guaranteed, maximum: r.maximum };
      if (r.dimension === 'memory') out.memory = { guaranteed: r.guaranteed, maximum: r.maximum };
    }
    return out;
  }

  /** The org's projects (or the one named), each with its saved limits and what its runs reserve now. */
  private async projectInfo(tx: Tx, orgId: string, only?: string): Promise<ProjectInfo[]> {
    const where =
      only === undefined ? eq(projects.orgId, orgId) : and(eq(projects.orgId, orgId), eq(projects.id, only));
    const found = await tx
      .select({
        id: projects.id,
        name: projects.name,
        cpu: projects.runnerCpuMillicores,
        memory: projects.runnerMemoryMib,
      })
      .from(projects)
      .where(where)
      .orderBy(asc(projects.name), asc(projects.id));
    // A project's runner size is its default runner's; the project mirror stands in for a project with no runner row.
    const defaults = new Map(
      (
        await tx
          .select({ projectId: runners.projectId, size: runners.size })
          .from(runners)
          .where(and(eq(runners.orgId, orgId), eq(runners.isDefault, true)))
      ).map((r) => [r.projectId, r.size] as const),
    );
    const saved = new Map<string, AllocationLimits>();
    const allocations = await tx
      .select()
      .from(resourceAllocations)
      .where(
        only === undefined
          ? eq(resourceAllocations.orgId, orgId)
          : and(eq(resourceAllocations.orgId, orgId), eq(resourceAllocations.projectId, only)),
      );
    for (const a of allocations) {
      const entry = saved.get(a.projectId) ?? structuredClone(ZERO);
      if (a.dimension === 'cpu') entry.cpu = { guaranteed: a.guaranteed, maximum: a.maximum };
      if (a.dimension === 'memory') entry.memory = { guaranteed: a.guaranteed, maximum: a.maximum };
      saved.set(a.projectId, entry);
    }
    const sums = await tx
      .select({
        projectId: runs.projectId,
        cpu: sql<number>`coalesce(sum(${runs.reservedCpuMillicores}), 0)::int`,
        memory: sql<number>`coalesce(sum(${runs.reservedMemoryMib}), 0)::int`,
      })
      .from(runs)
      .where(only === undefined ? eq(runs.orgId, orgId) : and(eq(runs.orgId, orgId), eq(runs.projectId, only)))
      .groupBy(runs.projectId);
    const reserved = new Map(sums.map((s) => [s.projectId, { cpu: s.cpu, memory: s.memory }]));
    return found.map((p) => ({
      id: p.id,
      name: p.name,
      runner: defaults.has(p.id)
        ? (defaults.get(p.id) ?? null)
        : p.cpu !== null && p.memory !== null
          ? { cpuMillicores: p.cpu, memoryMiB: p.memory }
          : null,
      saved: saved.get(p.id),
      reserved: reserved.get(p.id) ?? { cpu: 0, memory: 0 },
    }));
  }

  private rowOf(p: ProjectInfo, org: AllocationLimits): ProjectAllocationRow {
    const limits = p.saved ?? inherited(org);
    return {
      projectId: p.id,
      projectName: p.name,
      limits,
      figures: {
        reserved: p.reserved,
        borrowed: {
          cpu: Math.max(0, p.reserved.cpu - limits.cpu.guaranteed),
          memory: Math.max(0, p.reserved.memory - limits.memory.guaranteed),
        },
      },
    };
  }

  /** `GET /api/orgs/:orgId/resources`: the session org's limits and the gate's live reserved figure (null when unreadable). */
  async orgFigures(orgId: string): Promise<OrgResources> {
    const limits = await withOrg(this.db, orgId, (tx) => this.orgLimits(tx, orgId));
    const totals = await this.gate.read();
    const own = totals === null ? null : (totals.byOrg[orgId] ?? { cpuMillicores: 0, memoryMiB: 0 });
    return { ...figures({ limits, reserved: own }), platformUnset: this.platformUnset() };
  }

  /** True when the platform pool keys are not both set. Only this boolean reaches org users, never the pool numbers. */
  private platformUnset(): boolean {
    return poolFromConfig(this.config) === null;
  }

  /** `GET /api/orgs/:orgId/resource-allocations`: every project of the org with its limits and figures. */
  list(orgId: string): Promise<OrgResourceAllocationsResponse> {
    return withOrg(this.db, orgId, async (tx) => {
      const org = await this.orgLimits(tx, orgId);
      return (await this.projectInfo(tx, orgId)).map((p) => this.rowOf(p, org));
    });
  }

  /** `GET /api/projects/:projectId/resources`: one project's figures. A project outside the org is a 404. */
  project(orgId: string, projectId: string): Promise<ProjectResources> {
    return withOrg(this.db, orgId, async (tx) => {
      const [p] = await this.projectInfo(tx, orgId, projectId);
      if (!p) throw new NotFoundException('Project not found');
      const org = await this.orgLimits(tx, orgId);
      return {
        ...figures({
          limits: p.saved ?? inherited(org),
          reserved: { cpuMillicores: p.reserved.cpu, memoryMiB: p.reserved.memory },
        }),
        platformUnset: this.platformUnset(),
      };
    });
  }

  /** `PUT /api/orgs/:orgId/resource-allocations`: all rows are validated first; nothing is written when any is refused. */
  async save(
    orgId: string,
    actorUserId: string,
    body: PutOrgResourceAllocationsRequest,
  ): Promise<OrgResourceAllocationsResponse> {
    const seen = new Set<string>();
    const duplicates: { pointer: string; detail: string }[] = [];
    body.rows.forEach((row, i) => {
      if (seen.has(row.projectId))
        duplicates.push({ pointer: `/rows/${i}/projectId`, detail: 'this project is named twice' });
      seen.add(row.projectId);
    });
    if (duplicates.length > 0) throw new ValidationProblemException(duplicates);

    const sent: SetAllocationInput[] = [];
    const changed = await withOrg(this.db, orgId, async (tx) => {
      // One save per org at a time: the guarantee check sums every project, so two saves must not interleave.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`resource_allocations:${orgId}`}))`);
      const org = await this.orgLimits(tx, orgId);
      const infos = await this.projectInfo(tx, orgId);
      const byId = new Map(infos.map((p) => [p.id, p]));
      // A project of another org is not in this list (RLS and the org filter), so it reads as not found.
      if (body.rows.some((r) => !byId.has(r.projectId))) throw new NotFoundException('Project not found');

      const current: AllocationRowInput[] = infos.map((p) => ({
        rowId: p.id,
        parentId: orgId,
        limits: p.saved ?? inherited(org),
      }));
      const rows: AllocationRowInput[] = body.rows.map((r) => ({
        rowId: r.projectId,
        parentId: orgId,
        limits: r.limits,
      }));
      const errors: AllocationValidationError[] = validateProjectAllocations({
        orgId,
        org,
        rows,
        current,
      });
      if (errors.length > 0) {
        const indexOf = new Map(body.rows.map((r, i) => [r.projectId, i]));
        throw new ResourceConflictException(
          errors.map((e) => ({ pointer: pointerOf(indexOf.get(e.rowId) ?? 0, e.field), code: e.code })),
        );
      }

      const written: string[] = [];
      for (const r of body.rows) {
        const before = byId.get(r.projectId)?.saved ?? null;
        if (before !== null && sameLimits(before, r.limits)) continue;
        // One timestamp for both dimensions: it is the version the gate compares (epoch ms, as the worker reads it).
        // From the database clock, like the 0052 backfill rows, so replicas with skewed clocks cannot disagree.
        const clock = await tx.execute<{ ms: string }>(
          sql`select floor(extract(epoch from clock_timestamp()) * 1000) as ms`,
        );
        const updatedAt = new Date(Number(clock.rows[0]?.ms));
        for (const dimension of ['cpu', 'memory'] as const) {
          const { guaranteed, maximum } = r.limits[dimension];
          await tx
            .insert(resourceAllocations)
            .values({
              orgId,
              projectId: r.projectId,
              dimension,
              guaranteed,
              maximum,
              updatedAt,
              updatedBy: actorUserId,
            })
            .onConflictDoUpdate({
              target: [resourceAllocations.orgId, resourceAllocations.projectId, resourceAllocations.dimension],
              set: { guaranteed, maximum, updatedAt, updatedBy: actorUserId },
            });
        }
        // Ids, levels and numbers only.
        await writeAuditEntry(tx, {
          orgId,
          actorUserId,
          actorKind: 'member',
          action: 'resource_allocation.updated',
          targetType: 'org',
          targetId: orgId,
          payload: { change: 'resource_allocation', projectId: r.projectId, before, after: r.limits },
          projectIds: [r.projectId],
        });
        written.push(r.projectId);
        sent.push({ orgId, projectId: r.projectId, limits: r.limits, version: updatedAt.getTime() });
      }
      const after = await this.projectInfo(tx, orgId);
      return after.filter((p) => written.includes(p.id)).map((p) => this.rowOf(p, org));
    });

    // After the commit; a failed send is logged by the client and never fails the save.
    await Promise.all(sent.map((s) => this.allocations.send(s)));
    return changed;
  }
}
