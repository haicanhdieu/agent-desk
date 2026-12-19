import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { runners, setupScriptVersions, user, withOrg, type Db, type Tx } from '@agentdesk/db';
import { defaultRunner } from '@agentdesk/core';
import {
  pageWindow,
  toPage,
  type Page,
  type PageQuery,
  type PutSetupScriptRequest,
  type SetupScriptDto,
  type SetupScriptVersionDto,
} from '@agentdesk/contracts';
import type { OrgContext } from '../auth/org-context';
import { DB } from '../db/db.module';
import { recordAuditRunner } from '../audit/audit-changes';
import { assertProjectVisible } from '../projects/project-access';

const versionColumns = {
  version: setupScriptVersions.version,
  note: setupScriptVersions.note,
  createdBy: sql<string>`coalesce(${user.handle}, ${setupScriptVersions.createdBy})`,
  createdAt: setupScriptVersions.createdAt,
};

interface VersionRow {
  version: number;
  note: string | null;
  createdBy: string;
  createdAt: Date;
}

function toVersionDto(row: VersionRow): SetupScriptVersionDto {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

/** A runner as the setup services need it: its name for the audit row, its project for the rows they write. */
export interface RunnerScope {
  id: string;
  name: string;
  projectId: string;
}

/**
 * 404 unless the runner is visible in the caller's org (RLS). `lock` takes the runner row lock, which serialises the
 * writers of one runner (caps, names and script versions are per runner).
 */
export async function lockRunner(tx: Tx, runnerId: string, lock = true): Promise<RunnerScope> {
  const query = tx
    .select({ id: runners.id, name: runners.name, projectId: runners.projectId })
    .from(runners)
    .where(eq(runners.id, runnerId));
  const rows = await (lock ? query.for('update') : query);
  const row = rows[0];
  if (!row) throw new NotFoundException('Runner not found');
  return row;
}

/** The project's default runner id for the compat project routes; 404 when the project has none. */
export async function defaultRunnerIdOf(tx: Tx, projectId: string): Promise<string> {
  const row = await defaultRunner(tx, projectId);
  if (!row) throw new NotFoundException('Runner not found');
  return row.id;
}

@Injectable()
export class SetupScriptService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** The project's default runner id, for the compat project routes (404 for a project the caller cannot see). */
  async defaultRunnerId(org: OrgContext, projectId: string): Promise<string> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await assertProjectVisible(tx, projectId);
      return defaultRunnerIdOf(tx, projectId);
    });
  }

  /** The newest version of the project's default runner script (null: none saved). Caller has already checked access. */
  async current(tx: Tx, projectId: string): Promise<{ version: number; body: string } | null> {
    const runner = await defaultRunner(tx, projectId);
    return runner ? this.currentOfRunner(tx, runner.id) : null;
  }

  /** The newest version of the runner's script, or null when none was ever saved. Caller has already checked access. */
  async currentOfRunner(tx: Tx, runnerId: string): Promise<{ version: number; body: string } | null> {
    const rows = await tx
      .select({ version: setupScriptVersions.version, body: setupScriptVersions.body })
      .from(setupScriptVersions)
      .where(eq(setupScriptVersions.runnerId, runnerId))
      .orderBy(desc(setupScriptVersions.version))
      .limit(1);
    return rows[0] ?? null;
  }

  async get(org: OrgContext, runnerId: string): Promise<SetupScriptDto | null> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await lockRunner(tx, runnerId, false);
      const rows = await tx
        .select({ ...versionColumns, body: setupScriptVersions.body })
        .from(setupScriptVersions)
        .leftJoin(user, eq(user.id, setupScriptVersions.createdBy))
        .where(eq(setupScriptVersions.runnerId, runnerId))
        .orderBy(desc(setupScriptVersions.version))
        .limit(1);
      const row = rows[0];
      return row ? { ...toVersionDto(row), body: row.body } : null;
    });
  }

  async versions(org: OrgContext, runnerId: string, q: PageQuery): Promise<Page<SetupScriptVersionDto>> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await lockRunner(tx, runnerId, false);
      const { limit, offset } = pageWindow(q);
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(setupScriptVersions)
        .where(eq(setupScriptVersions.runnerId, runnerId));
      const rows = await tx
        .select(versionColumns)
        .from(setupScriptVersions)
        .leftJoin(user, eq(user.id, setupScriptVersions.createdBy))
        .where(eq(setupScriptVersions.runnerId, runnerId))
        .orderBy(desc(setupScriptVersions.version))
        .limit(limit)
        .offset(offset);
      return toPage(rows.map(toVersionDto), counted?.total ?? 0, q);
    });
  }

  async version(org: OrgContext, runnerId: string, version: number): Promise<SetupScriptDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await lockRunner(tx, runnerId, false);
      const rows = await tx
        .select({ ...versionColumns, body: setupScriptVersions.body })
        .from(setupScriptVersions)
        .leftJoin(user, eq(user.id, setupScriptVersions.createdBy))
        .where(and(eq(setupScriptVersions.runnerId, runnerId), eq(setupScriptVersions.version, version)))
        .limit(1);
      const row = rows[0];
      if (!row) throw new NotFoundException('Setup script version not found');
      return { ...toVersionDto(row), body: row.body };
    });
  }

  /**
   * Appends version max+1 when `baseVersion` is the current max (null = none yet), else 409.
   * The runner row lock serialises concurrent writers so the compare-and-insert is atomic.
   */
  async put(org: OrgContext, runnerId: string, req: PutSetupScriptRequest): Promise<SetupScriptDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId);
      const maxRows = await tx
        .select({ max: sql<number | null>`max(${setupScriptVersions.version})` })
        .from(setupScriptVersions)
        .where(eq(setupScriptVersions.runnerId, runnerId));
      const max = maxRows[0]?.max ?? null;
      if (max !== req.baseVersion) throw new ConflictException('Setup script changed since it was loaded');
      const inserted = await tx
        .insert(setupScriptVersions)
        .values({
          orgId: org.orgId,
          projectId: runner.projectId,
          runnerId,
          version: (max ?? 0) + 1,
          body: req.body,
          note: req.note ?? null,
          createdBy: org.userId,
        })
        .returning({
          version: setupScriptVersions.version,
          body: setupScriptVersions.body,
          note: setupScriptVersions.note,
          createdAt: setupScriptVersions.createdAt,
        });
      const row = inserted[0];
      if (!row) throw new Error('setup script insert returned no row');
      recordAuditRunner(runner);
      const handle = await tx.select({ handle: user.handle }).from(user).where(eq(user.id, org.userId)).limit(1);
      return {
        version: row.version,
        body: row.body,
        note: row.note,
        createdBy: handle[0]?.handle ?? org.userId,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }
}
