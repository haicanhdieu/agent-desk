import { createHash } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  auditLog,
  platformOrgAllocations,
  projectEnvVars,
  projects,
  resourceAllocations,
  rules,
  runners,
  runs,
  setupScriptVersions,
  setupTests,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import {
  RUNNERS_MAX_PER_PROJECT,
  SetupTestStatus,
  pageWindow,
  toPage,
  type AllocationLimits,
  type NetworkProfile,
  can,
  type CreateRunnerRequest,
  type Page,
  type PageQuery,
  type PutRunnerSizeRequest,
  type RunnerDto,
  type RunnerNetworkAccess,
  type RunnerSize,
  type UpdateRunnerRequest,
} from '@agentdesk/contracts';
import {
  effectiveProjectNode,
  NEW_RUNNER_NETWORK,
  effectiveRunnerSize,
  firstSaveRows,
  hasNetworkProfileRows,
  projectEnvSecretName,
  readNetworkProfiles,
  runPodConfigFrom,
  validateRunnerSize,
  type SecretStore,
} from '@agentdesk/core';
import type { RequestAuthz } from '../access/current-access';
import { recordAuditRunner, runnerNetworkAuditEntry, runnerSizeAuditEntry } from '../audit/audit-changes';
import { buildAuditRow } from '../audit/audit-entry';
import type { OrgContext } from '../auth/org-context';
import { ConflictProblemException, UnprocessableProblemException } from '../common/zod-validation';
import { foreignKeyViolation, uniqueViolationConstraint } from '../common/pg-errors';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { blockingRunsCondition } from '../agents/blocking-runs';
import { duplicateRunner, writeNetworkProfiles } from './runner-duplicate';
import { assertProjectVisible } from '../projects/project-access';
import { ResourceConflictException } from '../resources/platform-resources.service';
import { SECRET_STORE } from '../secrets/secret-store.module';

type RunnerRow = typeof runners.$inferSelect;

/** The hash of a runner with no script, which counts as an empty one (as the project setup test does). */
const EMPTY_SCRIPT_SHA256 = createHash('sha256').update('', 'utf8').digest('hex');

/** The most spawner commands and names a refused delete lists. */
const RULE_LIST_MAX = 5;

const NAME_TAKEN = (): ConflictProblemException =>
  new ConflictProblemException('A runner with this name already exists in this project', [
    { pointer: '/name', detail: 'A runner with this name already exists in this project' },
  ]);

/** Allocation rows to limits; a dimension with no row reads as 0/0. */
export function limitsFrom(
  rows: readonly { dimension: string; guaranteed: number; maximum: number }[],
): AllocationLimits {
  const of = (dimension: string) => {
    const r = rows.find((x) => x.dimension === dimension);
    return { guaranteed: r?.guaranteed ?? 0, maximum: r?.maximum ?? 0 };
  };
  return { cpu: of('cpu'), memory: of('memory') };
}

/** The org's and each project's limits, read once (platform rows carry no RLS: only this org's are read). */
export async function loadLimits(
  tx: Tx,
  orgId: string,
  projectIds: string[],
): Promise<{ org: AllocationLimits; byProject: Map<string, AllocationLimits> }> {
  const orgRows = await tx
    .select({
      dimension: platformOrgAllocations.dimension,
      guaranteed: platformOrgAllocations.guaranteed,
      maximum: platformOrgAllocations.maximum,
    })
    .from(platformOrgAllocations)
    .where(eq(platformOrgAllocations.targetOrgId, orgId));
  const projectRows =
    projectIds.length === 0
      ? []
      : await tx
          .select({
            projectId: resourceAllocations.projectId,
            dimension: resourceAllocations.dimension,
            guaranteed: resourceAllocations.guaranteed,
            maximum: resourceAllocations.maximum,
          })
          .from(resourceAllocations)
          .where(and(eq(resourceAllocations.orgId, orgId), inArray(resourceAllocations.projectId, projectIds)));
  const byProject = new Map<string, AllocationLimits>();
  for (const id of new Set(projectRows.map((r) => r.projectId))) {
    byProject.set(id, limitsFrom(projectRows.filter((r) => r.projectId === id)));
  }
  return { org: limitsFrom(orgRows), byProject };
}

/** The runner's own size, or null when it follows the platform default. */
function sizeOf(row: Pick<RunnerRow, 'size'>): RunnerSize | null {
  return row.size === null ? null : { cpuMillicores: row.size.cpuMillicores, memoryMiB: row.size.memoryMiB };
}

const sameNetworkAccess = (a: RunnerNetworkAccess, b: RunnerNetworkAccess): boolean =>
  a.level === b.level &&
  a.allowPackageManagers === b.allowPackageManagers &&
  a.allowedRules.length === b.allowedRules.length &&
  a.allowedRules.every((rule, i) => rule === b.allowedRules[i]);

/** The project row, locked: serialises the writes that must keep the cap, the names and exactly one default. */
export async function lockProject(tx: Tx, projectId: string): Promise<void> {
  const rows = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for('update');
  if (!rows[0]) throw new NotFoundException('Project not found');
}

/**
 * `projects.runner_*` always mirrors the default runner's size during rollout (both null when it has none), so the
 * previous app version sizes pods as the default runner says. Call it in the transaction of the write that changes it.
 */
export async function writeSizeMirror(tx: Tx, projectId: string, size: RunnerSize | null): Promise<void> {
  await tx
    .update(projects)
    .set({ runnerCpuMillicores: size?.cpuMillicores ?? null, runnerMemoryMib: size?.memoryMiB ?? null })
    .where(eq(projects.id, projectId));
}

export const sameSize = (a: RunnerSize | null, b: RunnerSize | null): boolean =>
  a === null || b === null ? a === b : a.cpuMillicores === b.cpuMillicores && a.memoryMiB === b.memoryMiB;

/** The typed audit row of a runner size change: numbers and names only. It targets the runner. */
export async function writeRunnerSizeAudit(
  tx: Tx,
  org: OrgContext,
  input: {
    projectId: string;
    runner: { id: string; name: string };
    before: RunnerSize | null;
    after: RunnerSize | null;
  },
): Promise<void> {
  const row = buildAuditRow({
    ...runnerSizeAuditEntry(input),
    orgId: org.orgId,
    actorUserId: org.userId,
    actorKind: 'member',
    projectIds: [input.projectId],
  });
  await tx.insert(auditLog).values(row);
}

function blockingRunText(number: number, status: string): string {
  if (status === 'succeeded')
    return `Run ${number} has a kept session that can be reopened. Close it first, then delete.`;
  if (status === 'paused') return `Run ${number} is paused and can be resumed. Finish it first, then delete.`;
  return `Run ${number} is ${status}. Finish it first, then delete.`;
}

@Injectable()
export class RunnersService {
  private readonly logger = new Logger(RunnersService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
  ) {}

  /**
   * The DTOs of runners of one project. Counts, usage and setup state come from grouped or distinct-on queries over the
   * runners' ids; the script hash is made in SQL, so no script body is read.
   */
  private async dtosOf(tx: Tx, orgId: string, projectId: string, rows: RunnerRow[]): Promise<RunnerDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const limits = await loadLimits(tx, orgId, [projectId]);
    const profiles = await readNetworkProfiles(tx, projectId, rows);
    const projectMax = effectiveProjectNode({
      project: limits.byProject.get(projectId) ?? null,
      org: limits.org,
      reserved: { cpuMillicores: 0, memoryMiB: 0 },
    }).maximum;
    const pod = runPodConfigFrom(this.config);

    const entryCounts = await tx
      .select({
        id: projectEnvVars.runnerId,
        kind: projectEnvVars.kind,
        exposed: sql<number>`count(*) filter (where ${projectEnvVars.mode} = 'exposed')::int`,
        n: count(),
      })
      .from(projectEnvVars)
      .where(and(eq(projectEnvVars.projectId, projectId), inArray(projectEnvVars.runnerId, ids)))
      .groupBy(projectEnvVars.runnerId, projectEnvVars.kind);
    const ruleCounts = await tx
      .select({ id: rules.runnerId, n: count() })
      .from(rules)
      .where(and(eq(rules.projectId, projectId), inArray(rules.runnerId, ids)))
      .groupBy(rules.runnerId);
    const [followers] = await tx
      .select({ n: count() })
      .from(rules)
      .where(and(eq(rules.projectId, projectId), isNull(rules.runnerId)));
    // A run blocks a delete while it is not final, or while a succeeded run's kept session can be reopened.
    const runCounts = await tx
      .select({ id: runs.runnerId, n: count() })
      .from(runs)
      .where(and(eq(runs.projectId, projectId), inArray(runs.runnerId, ids), blockingRunsCondition()))
      .groupBy(runs.runnerId);
    // Pick each runner's newest version first (cheap, on the key), then hash only that row's body.
    const latestVersions = await tx
      .selectDistinctOn([setupScriptVersions.runnerId], {
        id: setupScriptVersions.runnerId,
        version: setupScriptVersions.version,
      })
      .from(setupScriptVersions)
      .where(inArray(setupScriptVersions.runnerId, ids))
      .orderBy(setupScriptVersions.runnerId, desc(setupScriptVersions.version));
    const latest = latestVersions.flatMap((l) => (l.id === null ? [] : [{ id: l.id, version: l.version }]));
    const scripts =
      latest.length === 0
        ? []
        : await tx
            .select({
              id: setupScriptVersions.runnerId,
              version: setupScriptVersions.version,
              empty: sql<boolean>`${setupScriptVersions.body} = ''`,
              sha: sql<string>`encode(sha256(convert_to(${setupScriptVersions.body}, 'UTF8')), 'hex')`,
            })
            .from(setupScriptVersions)
            .where(
              or(
                ...latest.map((l) =>
                  and(eq(setupScriptVersions.runnerId, l.id), eq(setupScriptVersions.version, l.version)),
                ),
              ),
            );
    const tests = await tx
      .selectDistinctOn([setupTests.runnerId], {
        id: setupTests.runnerId,
        status: setupTests.status,
        exitCode: setupTests.exitCode,
        finishedAt: setupTests.finishedAt,
        sha: setupTests.scriptSha256,
      })
      .from(setupTests)
      .where(inArray(setupTests.runnerId, ids))
      .orderBy(setupTests.runnerId, desc(setupTests.createdAt), desc(setupTests.id));

    const byRunner = <T extends { id: string | null }>(list: T[]): Map<string, T> =>
      new Map(list.flatMap((x) => (x.id === null ? [] : [[x.id, x] as const])));
    const scriptBy = byRunner(scripts);
    const testBy = byRunner(tests);
    const ruleBy = new Map(ruleCounts.flatMap((c) => (c.id === null ? [] : [[c.id, c.n] as const])));
    const runBy = new Map(runCounts.flatMap((c) => (c.id === null ? [] : [[c.id, c.n] as const])));
    const entriesOf = (id: string, kind: string): number =>
      entryCounts.find((c) => c.id === id && c.kind === kind)?.n ?? 0;

    const exposedOf = (id: string): number => entryCounts.find((c) => c.id === id && c.kind === 'secret')?.exposed ?? 0;

    return rows.map((row) => {
      const networkProfiles = profiles.get(row.id);
      if (!networkProfiles) throw new Error('runner has no network profiles');
      const size = sizeOf(row);
      const effectiveSize = effectiveRunnerSize(size, pod);
      const script = scriptBy.get(row.id);
      const test = testBy.get(row.id);
      const currentHash = script?.sha ?? EMPTY_SCRIPT_SHA256;
      return {
        id: row.id,
        projectId: row.projectId,
        name: row.name,
        description: row.description,
        isDefault: row.isDefault,
        size,
        effectiveSize,
        aboveMaximum: validateRunnerSize({ runner: effectiveSize, projectMax }).some(
          (e) => e.code === 'runner_over_maximum',
        ),
        variables: entriesOf(row.id, 'plain'),
        secrets: entriesOf(row.id, 'secret'),
        exposedSecrets: exposedOf(row.id),
        setupState: {
          version: script === undefined || script.empty ? null : script.version,
          lastTest: test
            ? {
                status: SetupTestStatus.parse(test.status),
                exitCode: test.exitCode,
                finishedAt: test.finishedAt?.toISOString() ?? null,
                matchesCurrentScript: test.sha === currentHash,
              }
            : null,
        },
        usage: {
          // Spawners on Project default follow the default runner.
          rules: (ruleBy.get(row.id) ?? 0) + (row.isDefault ? (followers?.n ?? 0) : 0),
          blockingRuns: runBy.get(row.id) ?? 0,
        },
        networkProfiles,
        networkAccess: networkProfiles.agent,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }

  private async dtoOf(tx: Tx, orgId: string, row: RunnerRow): Promise<RunnerDto> {
    const [dto] = await this.dtosOf(tx, orgId, row.projectId, [row]);
    if (!dto) throw new NotFoundException('Runner not found');
    return dto;
  }

  private async runnerById(tx: Tx, runnerId: string, lock = false): Promise<RunnerRow> {
    const query = tx.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
    const row = (await (lock ? query.for('update') : query))[0];
    if (!row) throw new NotFoundException('Runner not found');
    return row;
  }

  list(org: OrgContext, projectId: string, q: PageQuery): Promise<Page<RunnerDto>> {
    const { limit, offset } = pageWindow(q);
    return withOrg(this.db, org.orgId, async (tx) => {
      await assertProjectVisible(tx, projectId);
      const [counted] = await tx.select({ n: count() }).from(runners).where(eq(runners.projectId, projectId));
      const rows = await tx
        .select()
        .from(runners)
        .where(eq(runners.projectId, projectId))
        .orderBy(desc(runners.isDefault), asc(sql`lower(${runners.name})`), asc(runners.id))
        .limit(limit)
        .offset(offset);
      return toPage(await this.dtosOf(tx, org.orgId, projectId, rows), counted?.n ?? 0, q);
    });
  }

  get(org: OrgContext, runnerId: string): Promise<RunnerDto> {
    return withOrg(this.db, org.orgId, async (tx) => this.dtoOf(tx, org.orgId, await this.runnerById(tx, runnerId)));
  }

  /**
   * Adds a blank runner. The project row is locked, so the cap and the name are decided without a race. A project with
   * no runner row (none after the upgrade backfill) gets this one as its default, keeping the project's size.
   */
  async create(
    org: OrgContext,
    authz: Pick<RequestAuthz, 'access'>,
    projectId: string,
    body: CreateRunnerRequest,
  ): Promise<RunnerDto> {
    // The secret permission is checked before anything of the source is read (BR-13).
    const { sourceRunnerId } = body;
    if (sourceRunnerId !== undefined && !can(authz.access, 'secret:update', { projectId })) {
      throw new ForbiddenException();
    }
    let dto: RunnerDto;
    try {
      if (sourceRunnerId !== undefined) {
        const source = await withOrg(this.db, org.orgId, async (tx) => {
          await assertProjectVisible(tx, projectId);
          const [row] = await tx
            .select({ id: runners.id, name: runners.name, projectId: runners.projectId })
            .from(runners)
            .where(eq(runners.id, sourceRunnerId));
          return row;
        });
        if (!source || source.projectId !== projectId) {
          throw new UnprocessableProblemException('The runner to copy is not in this project', [
            { pointer: '/sourceRunnerId', detail: 'This runner is not in this project.' },
          ]);
        }
        const copy = await duplicateRunner(
          { db: this.db, secrets: this.secrets, log: this.logger },
          {
            orgId: org.orgId,
            projectId,
            source: { id: source.id, name: source.name },
            name: body.name,
            description: body.description ?? null,
            createdBy: org.userId,
          },
        );
        dto = await this.get(org, copy.id);
        recordAuditRunner({ id: dto.id, name: dto.name });
        return dto;
      }
      dto = await withOrg(this.db, org.orgId, async (tx) => {
        await assertProjectVisible(tx, projectId);
        await lockProject(tx, projectId);
        const [counted] = await tx.select({ n: count() }).from(runners).where(eq(runners.projectId, projectId));
        if ((counted?.n ?? 0) >= RUNNERS_MAX_PER_PROJECT) {
          throw new ConflictException(`A project can have at most ${RUNNERS_MAX_PER_PROJECT} runners`);
        }
        const [project] = await tx
          .select({ cpu: projects.runnerCpuMillicores, memory: projects.runnerMemoryMib })
          .from(projects)
          .where(eq(projects.id, projectId));
        const first = (counted?.n ?? 0) === 0;
        const [row] = await tx
          .insert(runners)
          .values({
            orgId: org.orgId,
            projectId,
            name: body.name,
            description: body.description ?? null,
            isDefault: first,
            // A new runner starts limited; the column default stays 'full' for rows an older API inserts.
            networkLevel: 'limited',
            size:
              first && project?.cpu != null && project.memory != null
                ? { cpuMillicores: project.cpu, memoryMiB: project.memory }
                : null,
            createdBy: org.userId,
          })
          .returning();
        if (!row) throw new Error('runner insert returned no row');
        await writeNetworkProfiles(tx, { orgId: org.orgId, projectId, runnerId: row.id }, () => NEW_RUNNER_NETWORK);
        return this.dtoOf(tx, org.orgId, row);
      });
    } catch (err) {
      if (uniqueViolationConstraint(err) === 'runners_project_name_lower_key') throw NAME_TAKEN();
      throw err;
    }
    recordAuditRunner({ id: dto.id, name: dto.name });
    return dto;
  }

  async update(org: OrgContext, runnerId: string, body: UpdateRunnerRequest): Promise<RunnerDto> {
    let dto: RunnerDto;
    try {
      dto = await withOrg(this.db, org.orgId, async (tx) => {
        const row = await this.runnerById(tx, runnerId, true);
        const set: Partial<typeof runners.$inferInsert> = {};
        if (body.name !== undefined) set.name = body.name;
        if (body.description !== undefined) set.description = body.description;
        if (Object.keys(set).length === 0) return this.dtoOf(tx, org.orgId, row);
        const [saved] = await tx
          .update(runners)
          .set({ ...set, updatedAt: sql`now()` })
          .where(eq(runners.id, runnerId))
          .returning();
        if (!saved) throw new NotFoundException('Runner not found');
        return this.dtoOf(tx, org.orgId, saved);
      });
    } catch (err) {
      if (uniqueViolationConstraint(err) === 'runners_project_name_lower_key') throw NAME_TAKEN();
      throw err;
    }
    recordAuditRunner({ id: dto.id, name: dto.name });
    return dto;
  }

  /**
   * Sets or clears the runner's own size (BR-11). The project row is locked before `is_default` is read, so a change
   * racing a make default cannot leave `projects.runner_*` holding a runner that is no longer the default.
   */
  async putSize(org: OrgContext, runnerId: string, body: PutRunnerSizeRequest): Promise<RunnerDto> {
    const dto = await withOrg(this.db, org.orgId, async (tx) => {
      const found = await this.runnerById(tx, runnerId);
      await lockProject(tx, found.projectId);
      const row = await this.runnerById(tx, runnerId, true);
      if (body.size !== null) await this.assertSizeFits(tx, org.orgId, row.projectId, body.size);
      const before = sizeOf(row);
      const [saved] = await tx
        .update(runners)
        .set({ size: body.size, updatedAt: sql`now()` })
        .where(eq(runners.id, runnerId))
        .returning();
      if (!saved) throw new NotFoundException('Runner not found');
      if (row.isDefault) await writeSizeMirror(tx, row.projectId, body.size);
      if (!sameSize(before, body.size)) {
        await writeRunnerSizeAudit(tx, org, {
          projectId: row.projectId,
          runner: { id: row.id, name: row.name },
          before,
          after: body.size,
        });
      }
      return this.dtoOf(tx, org.orgId, saved);
    });
    recordAuditRunner({ id: dto.id, name: dto.name });
    return dto;
  }

  /**
   * Saves one network profile of the runner; the body is already validated and normalised by the route. The project
   * row is locked first, so the audited old value of two saves at once is the one each really replaced. The first save
   * of a runner with only the old columns writes their values to the other profiles; the columns stay as they are.
   */
  async putNetworkProfile(
    org: OrgContext,
    runnerId: string,
    profile: NetworkProfile,
    body: RunnerNetworkAccess,
  ): Promise<RunnerDto> {
    const dto = await withOrg(this.db, org.orgId, async (tx) => {
      const found = await this.runnerById(tx, runnerId);
      await lockProject(tx, found.projectId);
      const row = await this.runnerById(tx, runnerId, true);
      const before = (await readNetworkProfiles(tx, row.projectId, [row])).get(row.id)?.[profile];
      if (!before) throw new Error('runner has no network profiles');
      const owner = { orgId: org.orgId, projectId: row.projectId, runnerId: row.id };
      if (!(await hasNetworkProfileRows(tx, row.projectId, row.id))) {
        const first = firstSaveRows(row);
        await writeNetworkProfiles(tx, owner, (name) => first[name]);
      }
      await writeNetworkProfiles(tx, owner, (name) => (name === profile ? body : undefined));
      const [saved] = await tx
        .update(runners)
        .set({ updatedAt: sql`now()` })
        .where(eq(runners.id, runnerId))
        .returning();
      if (!saved) throw new NotFoundException('Runner not found');
      if (!sameNetworkAccess(before, body)) {
        await tx.insert(auditLog).values(
          buildAuditRow({
            ...runnerNetworkAuditEntry({
              projectId: row.projectId,
              runner: { id: row.id, name: row.name },
              profile,
              before,
              after: body,
            }),
            orgId: org.orgId,
            actorUserId: org.userId,
            actorKind: 'member',
            projectIds: [row.projectId],
          }),
        );
      }
      return this.dtoOf(tx, org.orgId, saved);
    });
    recordAuditRunner({ id: dto.id, name: dto.name });
    return dto;
  }

  /** BR-11: a size above the project's Maximum is refused, never clamped. */
  private async assertSizeFits(tx: Tx, orgId: string, projectId: string, runner: RunnerSize): Promise<void> {
    const limits = await loadLimits(tx, orgId, [projectId]);
    const node = effectiveProjectNode({
      project: limits.byProject.get(projectId) ?? null,
      org: limits.org,
      reserved: { cpuMillicores: 0, memoryMiB: 0 },
    });
    const errors = validateRunnerSize({ runner, projectMax: node.maximum });
    if (errors.length > 0) {
      throw new ResourceConflictException(errors.map((e) => ({ pointer: `/size/${e.field}`, code: e.code })));
    }
  }

  /** Lock order is always the project row, then the runner rows. Writes the new default's size to the mirror. */
  async setDefault(org: OrgContext, runnerId: string): Promise<RunnerDto> {
    const dto = await withOrg(this.db, org.orgId, async (tx) => {
      const found = await this.runnerById(tx, runnerId);
      await lockProject(tx, found.projectId);
      const row = await this.runnerById(tx, runnerId, true);
      if (row.isDefault) return this.dtoOf(tx, org.orgId, row);
      // The old default is cleared first: the partial unique index is checked per statement.
      await tx
        .update(runners)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(and(eq(runners.projectId, row.projectId), eq(runners.isDefault, true)));
      const [saved] = await tx
        .update(runners)
        .set({ isDefault: true, updatedAt: sql`now()` })
        .where(eq(runners.id, runnerId))
        .returning();
      if (!saved) throw new NotFoundException('Runner not found');
      await writeSizeMirror(tx, row.projectId, sizeOf(saved));
      return this.dtoOf(tx, org.orgId, saved);
    });
    recordAuditRunner({ id: dto.id, name: dto.name });
    return dto;
  }

  /**
   * Hard delete, following the agent delete: the project row is locked first, then the runner row. The 409s are
   * checked in a fixed order: the default, a spawner that names it, a run that still needs it. Its env Secrets go after
   * the commit and a store failure never fails the request.
   */
  async remove(org: OrgContext, runnerId: string): Promise<void> {
    let secretEntryIds: string[] = [];
    let removed: { id: string; name: string } | undefined;
    try {
      await withOrg(this.db, org.orgId, async (tx) => {
        const found = await this.runnerById(tx, runnerId);
        await lockProject(tx, found.projectId);
        const row = await this.runnerById(tx, runnerId, true);
        if (row.isDefault) {
          throw new ConflictException('This is the default runner. Make another runner the default first.');
        }
        const named = await tx
          .select({
            triggerType: rules.triggerType,
            name: rules.name,
            command: sql<string | null>`${rules.triggerConfig}->>'command'`,
          })
          .from(rules)
          .where(and(eq(rules.projectId, row.projectId), eq(rules.runnerId, runnerId)))
          // Command spawners first, by command; then the rest, by name.
          .orderBy(asc(rules.triggerType), asc(sql`coalesce(${rules.triggerConfig}->>'command', ${rules.name})`))
          .limit(RULE_LIST_MAX + 1);
        if (named.length > 0) {
          const [total] = await tx
            .select({ n: count() })
            .from(rules)
            .where(and(eq(rules.projectId, row.projectId), eq(rules.runnerId, runnerId)));
          const n = total?.n ?? named.length;
          const shown = named
            .slice(0, RULE_LIST_MAX)
            .map((r) =>
              r.triggerType === 'command' && r.command !== null ? `/${r.command}` : (r.name ?? '(unnamed)'),
            );
          const more = n - shown.length;
          throw new ConflictException(
            `${n} ${n === 1 ? 'spawner names' : 'spawners name'} it: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Point ${n === 1 ? 'it' : 'them'} at another runner first, then delete.`,
          );
        }
        const [busy] = await tx
          .select({ number: runs.number, status: runs.status })
          .from(runs)
          .where(and(eq(runs.projectId, row.projectId), eq(runs.runnerId, runnerId), blockingRunsCondition()))
          .orderBy(asc(runs.number))
          .limit(1);
        if (busy) throw new ConflictException(blockingRunText(busy.number, busy.status));
        secretEntryIds = (
          await tx
            .select({ id: projectEnvVars.id })
            .from(projectEnvVars)
            .where(and(eq(projectEnvVars.runnerId, runnerId), eq(projectEnvVars.kind, 'secret')))
        ).map((e) => e.id);
        await tx.delete(runners).where(eq(runners.id, runnerId));
        removed = { id: row.id, name: row.name };
      });
    } catch (err) {
      // A spawner or run insert that slipped in (23503) is the same answer as one found by the checks.
      if (foreignKeyViolation(err)) {
        throw new ConflictException('A spawner or run still uses this runner. Try again once it is free.');
      }
      throw err;
    }
    if (removed) recordAuditRunner(removed);
    for (const entryId of secretEntryIds) {
      try {
        await this.secrets.delete(projectEnvSecretName(org.orgId, entryId));
      } catch (err) {
        // An orphaned Secret is harmless (nothing reads it); log the class only: a store error can echo material.
        this.logger.error(
          `env secret delete failed for runner ${runnerId}: ${err instanceof Error ? err.name : 'unknown'}`,
        );
      }
    }
  }
}
