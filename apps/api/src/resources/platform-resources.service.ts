import { Inject, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { asc, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import {
  figures,
  validateOrgAllocations,
  type AllocationRowInput,
  type AllocationValidationError,
} from '@agentdesk/core';
import type { GateTotals } from '@agentdesk/core';
import { organization, platformOrgAllocations, type Db } from '@agentdesk/db';
import {
  pageWindow,
  toPage,
  type AllocationLimits,
  type Page,
  type PageQuery,
  type PlatformOrgAllocationRow,
  type PlatformResourcePool,
  type PutPlatformResourceAllocationsRequest,
} from '@agentdesk/contracts';
import { writePlatformAuditEntry } from '../audit/platform-audit-entry';
import { LOGGER } from '../common/logger';
import { requestContext } from '../common/request-context';
import { ConflictProblemException, ValidationProblemException } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { GateAllocationClient } from './gate-allocation.client';
import { GateTotalsClient } from './gate-totals.client';

const ZERO: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

interface OrgLimits {
  limits: AllocationLimits;
  version: number;
}

type AllocationDimensionRow = typeof platformOrgAllocations.$inferSelect;

/** 409 whose problem `type` is the first error code (what the web reads) and whose `errors[].detail` lists every code. */
export class ResourceConflictException extends ConflictProblemException {
  readonly problemType: string;
  constructor(errors: { pointer: string; code: string }[]) {
    super(
      'Resource allocation rejected',
      errors.map((e) => ({ pointer: e.pointer, detail: e.code })),
    );
    this.problemType = errors[0]?.code ?? 'about:blank';
  }
}

/** Folds the (up to two) dimension rows of every org into one limits value and version per org; a missing row reads 0/0. */
function foldRows(rows: AllocationDimensionRow[]): Map<string, OrgLimits> {
  const byOrg = new Map<string, OrgLimits>();
  for (const r of rows) {
    const entry = byOrg.get(r.targetOrgId) ?? { limits: structuredClone(ZERO), version: 0 };
    if (r.dimension === 'cpu') entry.limits.cpu = { guaranteed: r.guaranteed, maximum: r.maximum };
    if (r.dimension === 'memory') entry.limits.memory = { guaranteed: r.guaranteed, maximum: r.maximum };
    entry.version = Math.max(entry.version, r.version);
    byOrg.set(r.targetOrgId, entry);
  }
  return byOrg;
}

const sameLimits = (a: AllocationLimits, b: AllocationLimits): boolean =>
  a.cpu.guaranteed === b.cpu.guaranteed &&
  a.cpu.maximum === b.cpu.maximum &&
  a.memory.guaranteed === b.memory.guaranteed &&
  a.memory.maximum === b.memory.maximum;

/** `cpu.guaranteed` on row 2 becomes the JSON pointer `/rows/2/limits/cpu/guaranteed`. */
function pointerOf(index: number, field: string): string {
  return field === 'version' ? `/rows/${index}/version` : `/rows/${index}/limits/${field.replace('.', '/')}`;
}

@Injectable()
export class PlatformResourcesService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(GateTotalsClient) private readonly gate: GateTotalsClient,
    @Inject(GateAllocationClient) private readonly allocations: GateAllocationClient,
  ) {}

  onModuleInit(): void {
    const unset = [
      ...(this.config.RESOURCE_POOL_CPU_MILLICORES === undefined ? ['RESOURCE_POOL_CPU_MILLICORES'] : []),
      ...(this.config.RESOURCE_POOL_MEMORY_MIB === undefined ? ['RESOURCE_POOL_MEMORY_MIB'] : []),
    ];
    if (unset.length > 0) {
      this.logger.warn({ keys: unset }, 'RESOURCE_POOL is not fully set: the platform pool counts as 0 and runs wait');
    }
  }

  /** The platform total, or null when either key is unset (the pool then counts as 0 and only 0 guarantees save). */
  private poolVector(): { cpuMillicores: number; memoryMiB: number } | null {
    const cpu = this.config.RESOURCE_POOL_CPU_MILLICORES;
    const memory = this.config.RESOURCE_POOL_MEMORY_MIB;
    return cpu === undefined || memory === undefined ? null : { cpuMillicores: cpu, memoryMiB: memory };
  }

  async list(q: PageQuery): Promise<Page<PlatformOrgAllocationRow>> {
    const { limit, offset } = pageWindow(q);
    const [counted] = await this.db.orm.select({ total: sql<number>`count(*)::int` }).from(organization);
    const orgs = await this.db.orm
      .select({ id: organization.id, name: organization.name })
      .from(organization)
      .orderBy(asc(organization.name), asc(organization.id))
      .limit(limit)
      .offset(offset);
    return toPage(await this.rowsFor(orgs), counted?.total ?? 0, q);
  }

  /** Rows for the given orgs, in the order given, with the gate's live figures (null when it cannot be read). */
  private async rowsFor(orgs: { id: string; name: string }[]): Promise<PlatformOrgAllocationRow[]> {
    if (orgs.length === 0) return [];
    const stored = foldRows(
      await this.db.orm
        .select()
        .from(platformOrgAllocations)
        .where(
          inArray(
            platformOrgAllocations.targetOrgId,
            orgs.map((o) => o.id),
          ),
        ),
    );
    const totals = await this.gate.read();
    return orgs.map((org) => {
      const own = stored.get(org.id) ?? { limits: structuredClone(ZERO), version: 0 };
      const reserved = totals === null ? null : (totals.byOrg[org.id] ?? { cpuMillicores: 0, memoryMiB: 0 });
      const live = figures({ limits: own.limits, reserved });
      return {
        orgId: org.id,
        orgName: org.name,
        version: own.version,
        limits: own.limits,
        reserved: reserved === null ? null : { cpu: reserved.cpuMillicores, memory: reserved.memoryMiB },
        borrowed: live.cpu.borrowed === null ? null : { cpu: live.cpu.borrowed, memory: live.memory.borrowed ?? 0 },
      };
    });
  }

  async save(
    actorUserId: string,
    body: PutPlatformResourceAllocationsRequest,
  ): Promise<Page<PlatformOrgAllocationRow>> {
    const seen = new Set<string>();
    const duplicates: { pointer: string; detail: string }[] = [];
    body.rows.forEach((row, i) => {
      if (seen.has(row.orgId)) duplicates.push({ pointer: `/rows/${i}/orgId`, detail: 'this org is named twice' });
      seen.add(row.orgId);
    });
    if (duplicates.length > 0) throw new ValidationProblemException(duplicates);

    const changed = await this.db.orm.transaction(async (tx) => {
      // One save at a time: the budget check sums every org's guarantee, so two saves must not interleave.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('platform_org_allocations'))`);
      const orgs = await tx.select({ id: organization.id }).from(organization);
      const known = new Set(orgs.map((o) => o.id));
      if (body.rows.some((r) => !known.has(r.orgId))) throw new NotFoundException('Organization not found');

      const stored = foldRows(await tx.select().from(platformOrgAllocations));
      const currentOf = (orgId: string): OrgLimits =>
        stored.get(orgId) ?? { limits: structuredClone(ZERO), version: 0 };
      const current: AllocationRowInput[] = orgs.map((o) => ({
        rowId: o.id,
        parentId: null,
        limits: currentOf(o.id).limits,
      }));
      const rows: AllocationRowInput[] = body.rows.map((r) => ({
        rowId: r.orgId,
        parentId: null,
        limits: r.limits,
        version: r.version,
        currentVersion: currentOf(r.orgId).version,
      }));
      const errors: AllocationValidationError[] = validateOrgAllocations({ rows, current, pool: this.poolVector() });
      if (errors.length > 0) {
        const indexOf = new Map(body.rows.map((r, i) => [r.orgId, i]));
        throw new ResourceConflictException(
          errors.map((e) => ({ pointer: pointerOf(indexOf.get(e.rowId) ?? 0, e.field), code: e.code })),
        );
      }

      const written: {
        orgId: string;
        before: AllocationLimits;
        after: AllocationLimits;
        version: number;
        updatedAt: Date;
      }[] = [];
      for (const r of body.rows) {
        const before = currentOf(r.orgId);
        if (sameLimits(before.limits, r.limits)) continue;
        const version = before.version + 1;
        // One timestamp for both dimensions: it is the version the gate compares (epoch ms, as the worker reads it).
        // From the database clock, like the 0052 backfill rows, so replicas with skewed clocks cannot disagree.
        const clock = await tx.execute<{ ms: string }>(
          sql`select floor(extract(epoch from clock_timestamp()) * 1000) as ms`,
        );
        const updatedAt = new Date(Number(clock.rows[0]?.ms));
        for (const dimension of ['cpu', 'memory'] as const) {
          const { guaranteed, maximum } = r.limits[dimension];
          await tx
            .insert(platformOrgAllocations)
            .values({
              targetOrgId: r.orgId,
              dimension,
              guaranteed,
              maximum,
              version,
              updatedAt,
              updatedBy: actorUserId,
            })
            .onConflictDoUpdate({
              target: [platformOrgAllocations.targetOrgId, platformOrgAllocations.dimension],
              set: { guaranteed, maximum, version, updatedAt, updatedBy: actorUserId },
            });
        }
        // Ids, levels and numbers only. 'resource_allocation.updated' is the platform audit action for allocation changes.
        await writePlatformAuditEntry(tx, {
          actorUserId,
          action: 'resource_allocation.updated',
          targetType: 'org',
          targetId: r.orgId,
          targetOrgId: r.orgId,
          payload: { change: 'resource_allocation', before: before.limits, after: r.limits, version },
        });
        written.push({ orgId: r.orgId, before: before.limits, after: r.limits, version, updatedAt });
      }
      return written;
    });

    this.logger.info(
      { requestId: requestContext.get()?.requestId, actorUserId, orgIds: changed.map((c) => c.orgId) },
      'platform resource allocations saved',
    );
    // After the commit; a failed send is logged by the client and never fails the save.
    await Promise.all(
      changed.map((c) =>
        this.allocations.send({
          orgId: c.orgId,
          projectId: null,
          limits: c.after,
          version: c.updatedAt.getTime(),
        }),
      ),
    );
    const names = await this.db.orm
      .select({ id: organization.id, name: organization.name })
      .from(organization)
      .where(
        inArray(
          organization.id,
          changed.map((c) => c.orgId),
        ),
      );
    const order = new Map(changed.map((c, i) => [c.orgId, i]));
    names.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const items = await this.rowsFor(names);
    return { items, page: 1, pageSize: Math.max(items.length, 1), total: items.length };
  }

  async pool(): Promise<PlatformResourcePool> {
    const capacity = {
      cpu: this.config.RESOURCE_POOL_CPU_MILLICORES ?? null,
      memory: this.config.RESOURCE_POOL_MEMORY_MIB ?? null,
    };
    const stored = foldRows(await this.db.orm.select().from(platformOrgAllocations));
    const totals: GateTotals | null = await this.gate.read();
    const guaranteedSum = { cpu: 0, memory: 0 };
    for (const { limits } of stored.values()) {
      guaranteedSum.cpu += limits.cpu.guaranteed;
      guaranteedSum.memory += limits.memory.guaranteed;
    }
    // Borrowed is what each org reserves above its own guarantee, summed (an org with no row has a guarantee of 0).
    const borrowed = { cpu: 0, memory: 0 };
    if (totals !== null) {
      for (const [orgId, reserved] of Object.entries(totals.byOrg)) {
        const own = stored.get(orgId)?.limits ?? ZERO;
        borrowed.cpu += Math.max(0, reserved.cpuMillicores - own.cpu.guaranteed);
        borrowed.memory += Math.max(0, reserved.memoryMiB - own.memory.guaranteed);
      }
    }
    const dimension = (key: 'cpu' | 'memory') => {
      const max = capacity[key];
      const reserved =
        totals === null ? null : key === 'cpu' ? totals.poolReserved.cpuMillicores : totals.poolReserved.memoryMiB;
      return {
        maximum: max,
        guaranteed: guaranteedSum[key],
        reserved,
        borrowed: totals === null ? null : borrowed[key],
        available: reserved === null ? null : Math.max(0, (max ?? 0) - reserved),
      };
    };
    const over = (key: 'cpu' | 'memory') => {
      return guaranteedSum[key] > (capacity[key] ?? 0);
    };
    return {
      figures: { cpu: dimension('cpu'), memory: dimension('memory') },
      overAllocated: over('cpu') || over('memory'),
    };
  }
}
