import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ScheduleNotFoundError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  agents,
  connections,
  inboundEvents,
  platformOrgAllocations,
  pollCursors,
  projectEnvVars,
  projects,
  resourceAllocations,
  linkedAccounts,
  runs,
  webhookTargets,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import {
  PollInterval,
  SetupStep,
  pageWindow,
  toPage,
  TriggerMode,
  WebhookReason,
  can,
  visibleProjects,
  type Access,
  type AllocationLimits,
  type ConnectionHealth,
  type CreateProjectRequest,
  type Page,
  type PageQuery,
  type ProjectConnectionDto,
  type ProjectDto,
  type RunnerSize,
  type TicketSide,
  type TriggerSideDto,
  type UpdateProjectRequest,
} from '@agentdesk/contracts';
import type { OrgContext } from '../auth/org-context';
import { isUniqueViolation } from '../common/pg-errors';
import {
  SIGNAL,
  browserRepoUrl,
  credentialSecretName,
  derivedMaxConcurrentRuns,
  effectiveProjectNode,
  poolFromConfig,
  projectEnvSecretName,
  runPodConfigFrom,
  runPodReservation,
  runWorkflowId,
  validateRunnerSize,
  loadAccess,
  connectionHealth,
  ConnectionUnavailableError,
  registerWebhookPath,
  sideRegistrationOf,
  systemClock,
  triggerModesOf,
  webhookDeliveryOf,
  type BoundConnection,
  type InstalledProvider,
  type WebhookRegistrationOutcome,
  type PluginHost,
  type SecretStore,
} from '@agentdesk/core';
import { recordAuditChange } from '../audit/audit-changes';
import { writeAuditEntry } from '../audit/audit-entry';
import { ValidationProblemException, type ValidationIssue } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { ResourceConflictException } from '../resources/platform-resources.service';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import { SECRET_STORE } from '../secrets/secret-store.module';
import type { RequestAuthz } from '../access/current-access';
import { assertProjectVisible } from './project-access';
import { ProjectSchedules } from './project-schedules';

type ProjectRow = typeof projects.$inferSelect;

const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_REPO_PATH = 200;

function repoPathProblem(detail: string): ValidationProblemException {
  return new ValidationProblemException([{ pointer: '/repoPath', detail }]);
}

function connectionProblem(field: string, detail: string): ValidationProblemException {
  return new ValidationProblemException([{ pointer: `/${field}`, detail }]);
}

/** One side of a project: how its tickets arrive and how often a polling side is checked. */
interface SideSetting {
  mode: TriggerMode;
  interval: number;
}

/** The trigger fields of a create or update body. */
interface SideBody {
  triggerMode?: TriggerMode | undefined;
  pollIntervalSeconds?: number | undefined;
  codeTriggerMode?: TriggerMode | undefined;
  codePollIntervalSeconds?: number | undefined;
}

const DEFAULT_POLL_SECONDS = 600;

/** A stored registration status: the column is check-constrained to these three values. */
function toTargetStatus(status: string): 'registered' | 'failed' | 'skipped' {
  return status === 'registered' || status === 'skipped' ? status : 'failed';
}

/** The project's two sides as stored. */
function sidesOf(row: ProjectRow): { board: SideSetting; code: SideSetting } {
  return {
    board: { mode: TriggerMode.parse(row.triggerMode), interval: row.pollIntervalSeconds },
    code: { mode: TriggerMode.parse(row.codeTriggerMode), interval: row.codePollIntervalSeconds },
  };
}

/**
 * Each side's effective mode and interval: what the body says, else the project's current value (a create has none, so
 * Polling at the default interval). One connection for both sides means the board value sets both, and a different
 * code value is refused.
 */
function resolveSides(
  sameConnection: boolean,
  current: { board: SideSetting; code: SideSetting } | null,
  body: SideBody,
): { board: SideSetting; code: SideSetting } {
  const board: SideSetting = {
    mode: body.triggerMode ?? current?.board.mode ?? 'polling',
    interval: body.pollIntervalSeconds ?? current?.board.interval ?? DEFAULT_POLL_SECONDS,
  };
  if (sameConnection) {
    if (body.codeTriggerMode !== undefined && body.codeTriggerMode !== board.mode) {
      throw connectionProblem(
        'codeTriggerMode',
        'must equal triggerMode when the code and the board share a connection',
      );
    }
    if (body.codePollIntervalSeconds !== undefined && body.codePollIntervalSeconds !== board.interval) {
      throw connectionProblem(
        'codePollIntervalSeconds',
        'must equal pollIntervalSeconds when the code and the board share a connection',
      );
    }
    return { board, code: board };
  }
  return {
    board,
    code: {
      mode: body.codeTriggerMode ?? current?.code.mode ?? 'polling',
      interval: body.codePollIntervalSeconds ?? current?.code.interval ?? DEFAULT_POLL_SECONDS,
    },
  };
}

/** A side saved as Webhook: where its hook goes. */
interface WebhookTarget {
  side: TicketSide;
  bound: BoundConnection;
  path: string;
}

/** A save-time problem entry: the side's pointer and the reason code, never provider text. */
interface WebhookIssue extends ValidationIssue {
  reason?: WebhookReason;
  retryAfterSeconds?: number;
}

function webhookProblem(side: TicketSide, detail: string, reason: WebhookReason | null, retryAfter?: number) {
  const issue: WebhookIssue = {
    pointer: side === 'board' ? '/triggerMode' : '/codeTriggerMode',
    detail,
    ...(reason ? { reason } : {}),
    ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
  };
  return new ValidationProblemException([issue]);
}

/** Whether the connection offers the capability and the installed plugin serves it. */
function offers(bound: BoundConnection, part: 'code' | 'board'): boolean {
  return bound.row.capabilities[part] && (bound.provider?.capabilities[part] ?? false);
}

/** Strict `owner/name`: two segments of [A-Za-z0-9._-], none of them '.' or '..'. */
export function assertRepoPathShape(repoPath: string): void {
  const parts = repoPath.split('/');
  if (
    repoPath.length > MAX_REPO_PATH ||
    parts.length !== 2 ||
    parts.some((p) => !REPO_SEGMENT.test(p) || p === '.' || p === '..')
  ) {
    throw repoPathProblem('must be "owner/name" using letters, digits, ".", "_" or "-"');
  }
}

/** Non-final run statuses: a project with any of these cannot be deleted. */
const LIVE_STATUSES = ['queued', 'starting', 'running', 'idle', 'done', 'paused'];

/** 409: deleting a project while it has live runs would orphan their workflows, Jobs and tokens. */
export class ActiveRunsConflictException extends ConflictException {
  constructor() {
    super('Cancel active runs first: this project has queued or running runs');
  }
}

const STEP_ORDER: readonly SetupStep[] = ['agent', 'setup', 'skills', 'rules', 'ready'];

const utcClock = (d: Date): string => `${d.toISOString().slice(11, 16)} UTC`;

/** Why a poll cannot run now (shown to the user as the 409 detail), or undefined when it can. */
function pollRefusal(
  mode: string,
  cursor: Pick<typeof pollCursors.$inferSelect, 'pausedReason' | 'nextPollAt'> | undefined,
  now: Date,
): string | undefined {
  if (mode !== 'polling')
    return 'This project uses webhooks, so there is nothing to poll. Switch to polling to check on demand.';
  const until = cursor?.nextPollAt && cursor.nextPollAt > now ? cursor.nextPollAt : undefined;
  switch (cursor?.pausedReason) {
    case undefined:
    case null:
      return until && `Polling is backing off after a failed check. The next check is at ${utcClock(until)}.`;
    case 'token_revoked':
      return "Polling is paused: the connection's token was revoked. Reconnect it, then check again.";
    case 'rate_limited':
      return `Polling is paused: the provider rate limit was hit.${until ? ` It resumes by itself at ${utcClock(until)}.` : ''}`;
    default:
      return 'Polling is paused. Check the connection, then try again.';
  }
}

/** The board cursor of a project: a mixed project has a second one for its code side, which the status never shows. */
function sideCursor(projectId: string, side: TicketSide): SQL {
  return and(eq(pollCursors.projectId, projectId), eq(pollCursors.side, side)) ?? sql`false`;
}

/** What decides whether Webhook can be offered on a connection: its plugin, its method and its stored reason. */
function webhookFactsOf(row: ConnectionRow | undefined, provider: InstalledProvider | null | undefined) {
  const method = provider?.manifest.connect.find((m) => m.id === row?.config['method']);
  const delivery =
    row && provider
      ? webhookDeliveryOf(provider, method ? { kind: method.kind, actsAsPerson: method.actsAsPerson } : null)
      : 'none';
  return {
    delivery,
    deploymentReady: provider?.runtime().webhook?.deploymentReady?.() ?? false,
    connectionReason: reasonOf(row?.webhookReason ?? null),
  } as const;
}

function reasonOf(raw: string | null): WebhookReason | null {
  const parsed = WebhookReason.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Placeholder (Task 10 replaces it): the per-side fields of a project connection before registration and the code side are read. */
/** The project's runner size; null means the platform default (the RUN_POD_* limits). */
function runnerSizeOf(p: Pick<ProjectRow, 'runnerCpuMillicores' | 'runnerMemoryMib'>): RunnerSize | null {
  return p.runnerCpuMillicores === null || p.runnerMemoryMib === null
    ? null
    : { cpuMillicores: p.runnerCpuMillicores, memoryMiB: p.runnerMemoryMib };
}

/** Allocation rows to limits; a dimension with no row reads as 0/0. */
function limitsFrom(rows: readonly { dimension: string; guaranteed: number; maximum: number }[]): AllocationLimits {
  const of = (dimension: string) => {
    const r = rows.find((x) => x.dimension === dimension);
    return { guaranteed: r?.guaranteed ?? 0, maximum: r?.maximum ?? 0 };
  };
  return { cpu: of('cpu'), memory: of('memory') };
}

interface Counts {
  needsYou: number;
  running: number;
  queued: number;
  lastRunAt: Date | null;
}

/** Where a person can open the connected repository, from the code connection that grants access to it. */
interface RepoLink {
  repoUrl: string | null;
  skillFileBaseUrl: string | null;
}

type ConnectionRow = typeof connections.$inferSelect;

/** What the DTOs need from the database, read inside the transaction; the provider calls come after it commits. */
interface DtoContext {
  counts: Map<string, Counts>;
  conns: Map<string, ConnectionRow>;
  derived: Map<string, number | null>;
  /** The viewer's grants and the providers they have a linked account at, for the link flags. */
  viewer: { access: Access; linked: Set<string> };
}

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(ProjectSchedules) private readonly schedules: ProjectSchedules,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(TEMPORAL_CLIENT) private readonly temporal: Client,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** One grouped query for all requested projects. needsYou = idle and paused runs (the `needs_you` list); running = live jobs (starting, running, idle, done; a paused run has no pod). */
  private async countsFor(tx: Tx, projectIds: string[]): Promise<Map<string, Counts>> {
    const out = new Map<string, Counts>();
    if (projectIds.length === 0) return out;
    const rows = await tx
      .select({
        projectId: runs.projectId,
        needsYou: sql<number>`count(*) filter (where ${runs.status} in ('idle','paused'))::int`,
        running: sql<number>`count(*) filter (where ${runs.status} in ('starting','running','idle','done'))::int`,
        queued: sql<number>`count(*) filter (where ${runs.status} = 'queued')::int`,
        lastRunAt: sql<Date | null>`max(${runs.queuedAt})`,
      })
      .from(runs)
      .where(inArray(runs.projectId, projectIds))
      .groupBy(runs.projectId);
    for (const r of rows) {
      out.set(r.projectId, {
        needsYou: r.needsYou,
        running: r.running,
        queued: r.queued,
        lastRunAt: r.lastRunAt === null ? null : new Date(r.lastRunAt),
      });
    }
    return out;
  }

  /** Browser URL and provider of each project's repo, read from the code connection (RLS-scoped) and its adapter. */
  /** Both connections of every project, read in the caller's transaction (RLS-scoped). */
  private async connectionsOf(tx: Tx, rows: ProjectRow[]): Promise<Map<string, ConnectionRow>> {
    const ids = [...new Set(rows.flatMap((r) => [r.codeConnectionId, r.boardConnectionId]))];
    const found = ids.length === 0 ? [] : await tx.select().from(connections).where(inArray(connections.id, ids));
    return new Map(found.map((c) => [c.id, c]));
  }

  /** Browser URL and skill base of each project's repo, asked of its code plugin (after the transaction; null when it cannot say). */
  private async repoLinks(rows: ProjectRow[], conns: Map<string, ConnectionRow>): Promise<Map<string, RepoLink>> {
    const bound = new Map<string, Promise<BoundConnection | null>>();
    const boundOf = (conn: ConnectionRow): Promise<BoundConnection | null> => {
      let b = bound.get(conn.id);
      if (!b) {
        b = this.host.bind(conn, { credential: false }).catch((err: unknown) => {
          this.logger.warn(
            `bind failed for connection ${conn.id}: ${err instanceof Error ? err.name : 'unknown error'}`,
          );
          return null;
        });
        bound.set(conn.id, b);
      }
      return b;
    };
    const links = new Map<string, RepoLink>();
    for (const row of rows) {
      const none: RepoLink = { repoUrl: null, skillFileBaseUrl: null };
      const conn = conns.get(row.codeConnectionId);
      const code = conn ? await boundOf(conn) : null;
      if (!code) {
        links.set(row.id, none);
        continue;
      }
      try {
        const part = code.code();
        const cloneUrl = await part.repoUrl({ repoPath: row.repoPath });
        links.set(row.id, {
          repoUrl: browserRepoUrl(cloneUrl),
          // No recorded branch means no trustworthy destination; never guess `main`.
          skillFileBaseUrl:
            row.defaultBranch === null
              ? null
              : await part.fileUrlBase({ repoPath: row.repoPath, ref: row.defaultBranch }),
        });
      } catch (err) {
        this.logger.warn(
          `repo link failed for project ${row.id}: ${err instanceof Error ? err.name : 'unknown error'}`,
        );
        links.set(row.id, none);
      }
    }
    return links;
  }

  /** The org's and each project's limits, read once: the inputs of the derived runs-at-once number and the runner check. */
  private async limitsOf(
    tx: Tx,
    orgId: string,
    projectIds: string[],
  ): Promise<{ org: AllocationLimits; byProject: Map<string, AllocationLimits> }> {
    // Platform data without RLS: only this org's rows are read.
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

  /** BR-8: a runner size above the project's Maximum is refused, never clamped. */
  private async assertRunnerSizeFits(tx: Tx, project: ProjectRow, runner: RunnerSize): Promise<void> {
    const limits = await this.limitsOf(tx, project.orgId, [project.id]);
    const node = effectiveProjectNode({
      project: limits.byProject.get(project.id) ?? null,
      org: limits.org,
      reserved: { cpuMillicores: 0, memoryMiB: 0 },
    });
    const errors = validateRunnerSize({ runner, projectMax: node.maximum });
    if (errors.length > 0) {
      throw new ResourceConflictException(errors.map((e) => ({ pointer: `/runnerSize/${e.field}`, code: e.code })));
    }
  }

  /** BR-9: runs at once per project, from its runner size and the lowest of its, its org's and the pool's Maximum. */
  private async derivedConcurrency(tx: Tx, rows: ProjectRow[]): Promise<Map<string, number | null>> {
    const out = new Map<string, number | null>();
    const first = rows[0];
    if (!first) return out;
    const { org, byProject } = await this.limitsOf(
      tx,
      first.orgId,
      rows.map((r) => r.id),
    );
    const pod = runPodConfigFrom(this.config);
    const poolMax = poolFromConfig(this.config);
    for (const row of rows) {
      const node = effectiveProjectNode({
        project: byProject.get(row.id) ?? null,
        org,
        reserved: { cpuMillicores: 0, memoryMiB: 0 },
      });
      out.set(
        row.id,
        derivedMaxConcurrentRuns({
          runner: runPodReservation({ runnerSize: runnerSizeOf(row), pod }),
          projectMax: node.maximum,
          orgMax: { cpuMillicores: org.cpu.maximum, memoryMiB: org.memory.maximum },
          poolMax,
        }),
      );
    }
    return out;
  }

  private toDto(row: ProjectRow, ctx: DtoContext, repo: RepoLink): ProjectDto {
    const counts = ctx.counts.get(row.id);
    const code = ctx.conns.get(row.codeConnectionId);
    const board = ctx.conns.get(row.boardConnectionId);
    const health = (c: ConnectionRow | undefined): ConnectionHealth =>
      c ? connectionHealth(c, this.host.registry) : 'unavailable';
    return {
      id: row.id,
      name: row.name,
      repoPath: row.repoPath,
      repoUrl: repo.repoUrl,
      skillFileBaseUrl: repo.skillFileBaseUrl,
      defaultBranch: row.defaultBranch,
      codeProvider: code?.provider ?? null,
      codeConnectionId: row.codeConnectionId,
      boardConnectionId: row.boardConnectionId,
      boardProvider: board?.provider ?? null,
      boardPath: row.boardPath,
      codeHealth: health(code),
      boardHealth: health(board),
      boardAccountName: board?.accountName ?? null,
      codeAccountName: code?.accountName ?? null,
      triggerMode: TriggerMode.parse(row.triggerMode),
      pollIntervalSeconds: PollInterval.parse(row.pollIntervalSeconds),
      codeTriggerMode: TriggerMode.parse(row.codeTriggerMode),
      codePollIntervalSeconds: PollInterval.parse(row.codePollIntervalSeconds),
      runnerSize: runnerSizeOf(row),
      maxConcurrentRuns: ctx.derived.get(row.id) ?? null,
      maxRunsPerTicket: row.maxRunsPerTicket,
      timeoutSeconds: row.timeoutSeconds,
      pausedKeepSeconds: row.pausedKeepSeconds,
      doneKeepSeconds: row.doneKeepSeconds,
      idleEndSeconds: row.idleEndSeconds,
      autoResumeMax: row.autoResumeMax,
      setupStep: SetupStep.parse(row.setupStep),
      createdAt: row.createdAt.toISOString(),
      counts: { needsYou: counts?.needsYou ?? 0, running: counts?.running ?? 0, queued: counts?.queued ?? 0 },
      lastRunAt: counts?.lastRunAt?.toISOString() ?? null,
      boardLinkRequired: this.linkRequired(row.id, board?.provider, ctx),
      codeLinkRequired: this.linkRequired(row.id, code?.provider, ctx),
    };
  }

  /** True only when the viewer may start runs here and has no linked account at an installed identity provider. */
  private linkRequired(projectId: string, provider: string | undefined, ctx: DtoContext): boolean {
    if (provider === undefined || !this.host.registry.get(provider)?.capabilities.identity) return false;
    return can(ctx.viewer.access, 'run:create', { projectId }) && !ctx.viewer.linked.has(provider);
  }

  /** Reads what the DTOs of these rows need from the database; call inside the transaction, then `dtosOf` after it. */
  private async contextOf(tx: Tx, rows: ProjectRow[], userId: string): Promise<DtoContext> {
    // Platform table, keyed by the session user: the providers where the viewer already has an account.
    const mine = await tx
      .select({ provider: linkedAccounts.provider })
      .from(linkedAccounts)
      .where(eq(linkedAccounts.userId, userId));
    return {
      viewer: { access: await loadAccess(tx, userId), linked: new Set(mine.map((r) => r.provider)) },
      counts: await this.countsFor(
        tx,
        rows.map((r) => r.id),
      ),
      conns: await this.connectionsOf(tx, rows),
      derived: await this.derivedConcurrency(tx, rows),
    };
  }

  /** The DTOs of the rows, in order; asks the code plugins for repository links, so call it after the transaction. */
  private async dtosOf(rows: ProjectRow[], ctx: DtoContext): Promise<ProjectDto[]> {
    const links = await this.repoLinks(rows, ctx.conns);
    return rows.map((r) => this.toDto(r, ctx, links.get(r.id) ?? { repoUrl: null, skillFileBaseUrl: null }));
  }

  private async dtoOf(row: ProjectRow, ctx: DtoContext): Promise<ProjectDto> {
    const [dto] = await this.dtosOf([row], ctx);
    if (!dto) throw new Error('project dto missing');
    return dto;
  }

  private async load(tx: Tx, projectId: string, lock = false): Promise<ProjectRow> {
    const q = tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    const rows = await (lock ? q.for('update') : q);
    const row = rows[0];
    if (!row) throw new NotFoundException('Project not found');
    return row;
  }

  /**
   * External work after the DB commit (Temporal, secret store): a failure is logged and never fails the request. Only
   * the error's name is logged: store and provider messages can quote values.
   */
  private async bestEffort(what: string, fn: () => Promise<void>, projectId: string): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(`${what} failed for project ${projectId}: ${err instanceof Error ? err.name : 'unknown error'}`);
    }
  }

  /**
   * One page of the projects the caller may read. An org-scope `project:read` grant sees all; otherwise only the
   * projects named by a project-scope grant, and none when there is no such grant (an empty list filters to `false`: fail closed). The page and `total`
   * use the same filter.
   */
  async list(org: OrgContext, authz: Pick<RequestAuthz, 'access'>, q: PageQuery): Promise<Page<ProjectDto>> {
    const { limit, offset } = pageWindow(q);
    const visible = visibleProjects(authz.access, 'project:read');
    const scope = visible === 'all' ? undefined : inArray(projects.id, visible);
    const { rows, total, ctx } = await withOrg(this.db, org.orgId, async (tx) => {
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(projects)
        .where(scope);
      const rows = await tx
        .select()
        .from(projects)
        .where(scope)
        .orderBy(asc(projects.createdAt), asc(projects.id))
        .limit(limit)
        .offset(offset);
      return { rows, total: counted?.total ?? 0, ctx: await this.contextOf(tx, rows, org.userId) };
    });
    return toPage(await this.dtosOf(rows, ctx), total, q);
  }

  async get(org: OrgContext, projectId: string): Promise<ProjectDto> {
    const { row, ctx } = await withOrg(this.db, org.orgId, async (tx) => {
      const row = await this.load(tx, projectId);
      return { row, ctx: await this.contextOf(tx, [row], org.userId) };
    });
    return this.dtoOf(row, ctx);
  }

  /**
   * Checks that Webhook can be saved for this path, from the connection's delivery method, the deployment and what was
   * last recorded for the path. Answers 400 (pointer and reason) when it cannot, before any plugin call. True when the
   * plugin must register a hook for the path; false for an app-level connection, which needs none.
   */
  private async assertWebhookOffered(orgId: string, target: WebhookTarget): Promise<boolean> {
    const { bound, path, side } = target;
    const provider = bound.provider;
    if (!provider) throw webhookProblem(side, 'Webhook is not available on this connection', null);
    const methodId: unknown = bound.row.config['method'];
    const method = provider.manifest.connect.find((m) => m.id === methodId);
    const delivery = webhookDeliveryOf(
      provider,
      method ? { kind: method.kind, actsAsPerson: method.actsAsPerson } : null,
    );
    const known = await withOrg(this.db, orgId, async (tx) => {
      const [conn] = await tx
        .select({ reason: connections.webhookReason })
        .from(connections)
        .where(and(eq(connections.id, bound.row.id), eq(connections.orgId, orgId)))
        .limit(1);
      const rows = await tx
        .select()
        .from(webhookTargets)
        .where(and(eq(webhookTargets.connectionId, bound.row.id), inArray(webhookTargets.path, [path, ''])));
      return { connectionReason: conn?.reason ?? null, stored: rows.find((r) => r.path === path) ?? rows[0] ?? null };
    });
    const { modes, webhookReason } = triggerModesOf({
      intake: provider.manifest.intake,
      delivery,
      deploymentReady: provider.runtime().webhook?.deploymentReady?.() ?? false,
      connectionReason: reasonOf(known.connectionReason),
      target: known.stored
        ? { status: toTargetStatus(known.stored.status), reason: reasonOf(known.stored.reason) }
        : null,
    });
    if (!modes.includes('webhook')) throw webhookProblem(side, 'Webhook is not available here', webhookReason);
    return delivery === 'per_target';
  }

  /**
   * Makes every side saved as Webhook ready to receive: refuses (400) any that cannot offer it, then registers a hook
   * for each path on a per-target connection, outside any transaction and before anything is written. Account-scope
   * registration covers every path of its connection, so it is made once. The first failing reason answers.
   */
  private async registerWebhooks(orgId: string, targets: WebhookTarget[]): Promise<void> {
    const distinct = targets.filter(
      (t, i) => targets.findIndex((o) => o.bound.row.id === t.bound.row.id && o.path === t.path) === i,
    );
    const needsHook: WebhookTarget[] = [];
    for (const target of distinct) {
      if (await this.assertWebhookOffered(orgId, target)) needsHook.push(target);
    }
    const covered = new Set<string>();
    for (const target of needsHook) {
      const connectionId = target.bound.row.id;
      if (covered.has(connectionId)) continue;
      let outcome: WebhookRegistrationOutcome;
      try {
        outcome = await registerWebhookPath(
          {
            db: this.db,
            host: this.host,
            publicOrigin: this.config.PUBLIC_ORIGIN,
            clock: systemClock,
            log: { info: (fields, message) => this.logger.log(`${message} ${JSON.stringify(fields)}`) },
          },
          { orgId, connectionId, path: target.path },
        );
      } catch (err) {
        if (err instanceof ConnectionUnavailableError) throw new NotFoundException('Connection not found');
        throw err;
      }
      if (outcome.status !== 'registered') {
        throw webhookProblem(target.side, 'Webhook could not be registered', outcome.reason, outcome.retryAfterSeconds);
      }
      if (outcome.scope === 'account') covered.add(connectionId);
    }
  }

  /** The Webhook part of an update: the sides the body saves as Webhook, on the project's own connections and paths. */
  private async registerForUpdate(orgId: string, projectId: string, body: UpdateProjectRequest): Promise<void> {
    const row = await withOrg(this.db, orgId, (tx) => this.load(tx, projectId));
    const sameConnection = row.codeConnectionId === row.boardConnectionId;
    // Refuses a code value that differs from the board's on one connection, before any plugin call.
    resolveSides(sameConnection, sidesOf(row), body);
    const boardSaved = body.triggerMode === 'webhook';
    const codeSaved = sameConnection ? boardSaved : body.codeTriggerMode === 'webhook';
    if (!boardSaved && !codeSaved) return;
    const toRegister: WebhookTarget[] = [];
    if (boardSaved) {
      const bound = await this.host.load(orgId, row.boardConnectionId);
      if (!bound) throw new NotFoundException('Connection not found');
      toRegister.push({ side: 'board', bound, path: row.boardPath ?? row.repoPath });
    }
    if (codeSaved) {
      const bound = await this.host.load(orgId, row.codeConnectionId);
      if (!bound) throw new NotFoundException('Connection not found');
      toRegister.push({ side: 'code', bound, path: row.repoPath });
    }
    await this.registerWebhooks(orgId, toRegister);
  }

  async create(org: OrgContext, body: CreateProjectRequest): Promise<ProjectDto> {
    assertRepoPathShape(body.repoPath);
    // The schema guarantees exactly one of the two; `connectionId` is the deprecated alias.
    const codeConnectionId = body.codeConnectionId ?? body.connectionId;
    if (codeConnectionId === undefined) throw new NotFoundException('Connection not found');
    // Without a board connection the board is the code connection's own, at the repository's path (BR-28).
    const boardConnectionId = body.boardConnectionId ?? codeConnectionId;
    const boardPath = body.boardPath ?? body.repoPath;
    // Both connections must be in the session org before anything else is said about them (404, never 403).
    const code = await this.host.load(org.orgId, codeConnectionId);
    const board = boardConnectionId === codeConnectionId ? code : await this.host.load(org.orgId, boardConnectionId);
    if (!code || !board) throw new NotFoundException('Connection not found');
    if (!offers(code, 'code'))
      throw connectionProblem('codeConnectionId', 'this connection does not offer repositories');
    if (!offers(board, 'board')) throw connectionProblem('boardConnectionId', 'this connection does not offer a board');
    // An omitted mode is Polling; with one connection the board value sets both sides.
    const sameConnection = boardConnectionId === codeConnectionId;
    const sides = resolveSides(sameConnection, null, body);
    if (!board.provider?.manifest.intake.some((mode) => mode === sides.board.mode)) {
      throw connectionProblem('triggerMode', 'the board does not support this trigger mode');
    }
    if (!sameConnection && !code.provider?.manifest.intake.some((mode) => mode === sides.code.mode)) {
      throw connectionProblem('codeTriggerMode', 'the code connection does not support this trigger mode');
    }
    // Provider calls happen outside any transaction.
    const accessible = await this.fromProvider(() => code.code().listRepos());
    const repo = accessible.find((r) => r.repoPath === body.repoPath);
    if (!repo) throw repoPathProblem('repository is not accessible through this connection');
    if (body.boardConnectionId !== undefined) {
      const boards = await this.fromProvider(() => board.board().listBoards());
      if (!boards.some((b) => b.path === boardPath)) {
        throw connectionProblem('boardPath', 'board is not accessible through this connection');
      }
    }
    // Each side saved as Webhook gets its hook now, before anything is written.
    const toRegister: WebhookTarget[] = [];
    if (sides.board.mode === 'webhook') toRegister.push({ side: 'board', bound: board, path: boardPath });
    if (sides.code.mode === 'webhook') toRegister.push({ side: 'code', bound: code, path: body.repoPath });
    await this.registerWebhooks(org.orgId, toRegister);
    let created: { row: ProjectRow; ctx: DtoContext };
    try {
      created = await withOrg(this.db, org.orgId, async (tx) => {
        const [row] = await tx
          .insert(projects)
          .values({
            orgId: org.orgId,
            name: body.name ?? body.repoPath,
            repoPath: body.repoPath,
            defaultBranch: repo.defaultBranch,
            codeConnectionId,
            boardConnectionId,
            boardPath,
            triggerMode: sides.board.mode,
            pollIntervalSeconds: sides.board.interval,
            codeTriggerMode: sides.code.mode,
            codePollIntervalSeconds: sides.code.interval,
            setupStep: 'agent',
            createdBy: org.userId,
          })
          .returning();
        if (!row) throw new Error('project insert returned no row');
        // The placeholder default agent (no credential): the project's setup starts at the agent step.
        await tx.insert(agents).values({
          orgId: org.orgId,
          projectId: row.id,
          provider: 'claude',
          name: 'Claude',
          model: 'sonnet',
          maxTurns: 50,
          isDefault: true,
        });
        // A cursor for each side that polls; a project on one connection has only the board's.
        const polling: TicketSide[] = [];
        if (sides.board.mode === 'polling') polling.push('board');
        if (!sameConnection && sides.code.mode === 'polling') polling.push('code');
        for (const side of polling) {
          await tx.insert(pollCursors).values({ projectId: row.id, side, orgId: org.orgId, since: new Date() });
        }
        return { row, ctx: await this.contextOf(tx, [row], org.userId) };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException('This repository is already a project');
      throw err;
    }
    const dto = await this.dtoOf(created.row, created.ctx);
    await this.bestEffort('create schedule', () => this.schedules.sync(org.orgId, dto), dto.id);
    return dto;
  }

  /** A provider call whose plugin is gone answers 409; every other failure is the host's own mapped error. */
  private async fromProvider<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof ConnectionUnavailableError) throw new ConflictException('This provider is not available');
      throw err;
    }
  }

  async update(org: OrgContext, projectId: string, body: UpdateProjectRequest): Promise<ProjectDto> {
    const touchesTrigger =
      body.triggerMode !== undefined ||
      body.pollIntervalSeconds !== undefined ||
      body.codeTriggerMode !== undefined ||
      body.codePollIntervalSeconds !== undefined;
    // A side saved as Webhook gets its hook first, outside any transaction; a refusal writes nothing.
    if (touchesTrigger) await this.registerForUpdate(org.orgId, projectId, body);
    const { before, after, ctx } = await withOrg(this.db, org.orgId, async (tx) => {
      // FOR UPDATE: the forward-only setupStep check below must not race a concurrent PATCH.
      const before = await this.load(tx, projectId, true);
      const set: Partial<typeof projects.$inferInsert> = {};
      if (body.name !== undefined) set.name = body.name;
      if (touchesTrigger) {
        const sameConnection = before.codeConnectionId === before.boardConnectionId;
        const sides = resolveSides(sameConnection, sidesOf(before), body);
        if (body.triggerMode !== undefined) set.triggerMode = sides.board.mode;
        if (body.pollIntervalSeconds !== undefined) set.pollIntervalSeconds = sides.board.interval;
        // One connection: the board value sets both sides. Two: each side takes its own.
        if (sameConnection || body.codeTriggerMode !== undefined) set.codeTriggerMode = sides.code.mode;
        if (sameConnection || body.codePollIntervalSeconds !== undefined) {
          set.codePollIntervalSeconds = sides.code.interval;
        }
      }
      if (body.runnerSize !== undefined) {
        await this.assertRunnerSizeFits(tx, before, body.runnerSize);
        set.runnerCpuMillicores = body.runnerSize.cpuMillicores;
        set.runnerMemoryMib = body.runnerSize.memoryMiB;
      }
      if (body.maxRunsPerTicket !== undefined) set.maxRunsPerTicket = body.maxRunsPerTicket;
      if (body.timeoutSeconds !== undefined) set.timeoutSeconds = body.timeoutSeconds;
      if (body.pausedKeepSeconds !== undefined) set.pausedKeepSeconds = body.pausedKeepSeconds;
      if (body.doneKeepSeconds !== undefined) set.doneKeepSeconds = body.doneKeepSeconds;
      if (body.idleEndSeconds !== undefined) set.idleEndSeconds = body.idleEndSeconds;
      if (body.autoResumeMax !== undefined) set.autoResumeMax = body.autoResumeMax;
      if (
        body.setupStep !== undefined &&
        STEP_ORDER.indexOf(body.setupStep) > STEP_ORDER.indexOf(SetupStep.parse(before.setupStep))
      ) {
        set.setupStep = body.setupStep;
      }
      const after =
        Object.keys(set).length === 0
          ? before
          : ((await tx.update(projects).set(set).where(eq(projects.id, projectId)).returning())[0] ?? before);
      recordAuditChange(before, after);
      const was = runnerSizeOf(before);
      const now = runnerSizeOf(after);
      if (
        body.runnerSize !== undefined &&
        now &&
        (was?.cpuMillicores !== now.cpuMillicores || was.memoryMiB !== now.memoryMiB)
      ) {
        // Numbers only: ids and the before and after runner size.
        await writeAuditEntry(tx, {
          orgId: org.orgId,
          actorUserId: org.userId,
          actorKind: 'member',
          action: 'project.runner_size.updated',
          targetType: 'org',
          targetId: org.orgId,
          payload: { projectId, before: was, after: now },
          projectIds: [projectId],
        });
      }
      // A side that moves to Polling restarts only its own cursor at the switch time: an older `since`, failure count or
      // pause would otherwise carry over.
      const mixed = after.codeConnectionId !== after.boardConnectionId;
      const startedPolling: TicketSide[] = [];
      if (after.triggerMode === 'polling' && before.triggerMode !== 'polling') startedPolling.push('board');
      if (mixed && after.codeTriggerMode === 'polling' && before.codeTriggerMode !== 'polling') {
        startedPolling.push('code');
      }
      for (const side of startedPolling) {
        const restart = {
          since: new Date(),
          etag: null,
          lastError: null,
          failures: 0,
          nextPollAt: null,
          pausedReason: null,
        };
        await tx
          .insert(pollCursors)
          .values({ projectId, side, orgId: org.orgId, ...restart })
          .onConflictDoUpdate({ target: [pollCursors.projectId, pollCursors.side], set: restart });
      }
      return { before, after, ctx: await this.contextOf(tx, [after], org.userId) };
    });
    const dto = await this.dtoOf(after, ctx);

    // A side that left Polling is polled once more, so nothing that arrived since its last poll is lost. A failed start
    // is logged and the save stands. With one connection the board poll covers both sides.
    const left: TicketSide[] = [];
    if (before.triggerMode === 'polling' && after.triggerMode !== 'polling') left.push('board');
    if (
      after.codeConnectionId !== after.boardConnectionId &&
      before.codeTriggerMode === 'polling' &&
      after.codeTriggerMode !== 'polling'
    ) {
      left.push('code');
    }
    for (const side of left) {
      await this.bestEffort(
        'start final poll',
        () => this.schedules.startFinalPoll(org.orgId, projectId, side),
        projectId,
      );
    }

    // Any explicit trigger setting re-syncs (idempotent), which also re-creates a missing schedule.
    if (touchesTrigger) {
      const polledBefore = before.triggerMode === 'polling' || before.codeTriggerMode === 'polling';
      await this.bestEffort(
        'sync schedule',
        () => this.schedules.sync(org.orgId, dto, { exists: polledBefore }),
        projectId,
      );
    }
    return dto;
  }

  /**
   * Refuses while any run is live (its workflow and Job would outlive the row). Otherwise deletes the project (runs,
   * agents and rules cascade), then best-effort removes what lives outside Postgres: the gate workflow, the poll
   * schedule and the agents' credential Secrets.
   */
  async remove(org: OrgContext, projectId: string): Promise<void> {
    const { agentIds, keptRunIds, envSecretIds } = await withOrg(this.db, org.orgId, async (tx) => {
      // FOR UPDATE: a run insert (FK share lock on this row) waits, so no run can appear between the check and delete.
      await this.load(tx, projectId, true);
      const [live] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.projectId, projectId), inArray(runs.status, LIVE_STATUSES)))
        .limit(1);
      if (live) throw new ActiveRunsConflictException();
      // Collected here, signalled after the commit.
      const kept = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.projectId, projectId),
            eq(runs.status, 'succeeded'),
            isNotNull(runs.sessionExpiresAt),
            sql`${runs.sessionExpiresAt} > now()`,
          ),
        );
      const rows = await tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, projectId));
      // Secret entries own one Kubernetes Secret each; the rows cascade with the project, so read the ids first.
      const envRows = await tx
        .select({ id: projectEnvVars.id })
        .from(projectEnvVars)
        .where(and(eq(projectEnvVars.projectId, projectId), eq(projectEnvVars.kind, 'secret')));
      await tx.delete(projects).where(eq(projects.id, projectId));
      return {
        agentIds: rows.map((r) => r.id),
        keptRunIds: kept.map((r) => r.id),
        envSecretIds: envRows.map((r) => r.id),
      };
    });
    // After the commit (database.md §6: no Temporal call inside a transaction): a succeeded run that keeps its session
    // still has a workflow and a volume, so tell it to let go. A failed signal is logged; the daily reconcile sweep
    // removes the volume. A workflow that already closed is fine.
    for (const runId of keptRunIds) {
      await this.bestEffort(
        'drop kept session',
        async () => {
          try {
            await this.temporal.workflow.getHandle(runWorkflowId(runId)).signal(SIGNAL.dropSession);
          } catch (err) {
            if (!(err instanceof WorkflowNotFoundError)) throw err;
          }
        },
        projectId,
      );
    }
    await this.bestEffort('terminate gate', () => this.schedules.terminateGate(projectId), projectId);
    await this.bestEffort('delete schedule', () => this.schedules.remove(projectId), projectId);
    for (const agentId of agentIds) {
      // The Secret name is derived from (org, agent); a missing Secret is fine (delete is idempotent).
      await this.bestEffort(
        'delete credential secret',
        () => this.secrets.delete(credentialSecretName(org.orgId, agentId)),
        projectId,
      );
    }
    for (const entryId of envSecretIds) {
      await this.bestEffort(
        'delete env secret',
        () => this.secrets.delete(projectEnvSecretName(org.orgId, entryId)),
        projectId,
      );
    }
  }

  async connection(org: OrgContext, projectId: string): Promise<ProjectConnectionDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const row = await this.load(tx, projectId);
      const oneConnection = row.codeConnectionId === row.boardConnectionId;
      const board = await this.sideHealth(tx, row, 'board', oneConnection);
      // One connection has one mode and one set of counters for both sides, so there is no separate code block.
      return { ...board, code: oneConnection ? null : await this.sideHealth(tx, row, 'code', false) };
    });
  }

  /** One side's mode, availability, registration and health, from its own connection, target and cursor. */
  private async sideHealth(tx: Tx, row: ProjectRow, side: TicketSide, oneConnection: boolean): Promise<TriggerSideDto> {
    const setting = sidesOf(row)[side];
    const connectionId = side === 'board' ? row.boardConnectionId : row.codeConnectionId;
    const path = side === 'board' ? (row.boardPath ?? row.repoPath) : row.repoPath;
    const [conn] = await tx.select().from(connections).where(eq(connections.id, connectionId)).limit(1);
    const provider = conn ? this.host.registry.get(conn.provider) : undefined;
    const facts = webhookFactsOf(conn, provider);
    const targets = await tx
      .select()
      .from(webhookTargets)
      .where(and(eq(webhookTargets.connectionId, connectionId), inArray(webhookTargets.path, [path, ''])));
    const target = targets.find((r) => r.path === path) ?? targets[0] ?? null;
    const { modes } = triggerModesOf({
      intake: provider?.manifest.intake ?? [],
      ...facts,
      target: target ? { status: toTargetStatus(target.status), reason: reasonOf(target.reason) } : null,
    });
    const registration = sideRegistrationOf({ mode: setting.mode, ...facts, target });
    if (setting.mode === 'webhook') {
      // Events from before the side was recorded have no side: they count for the board.
      const sideFilter = oneConnection
        ? undefined
        : side === 'code'
          ? eq(inboundEvents.side, 'code')
          : or(isNull(inboundEvents.side), eq(inboundEvents.side, 'board'));
      const [last] = await tx
        .select({ at: inboundEvents.receivedAt, action: inboundEvents.action })
        .from(inboundEvents)
        .where(and(eq(inboundEvents.projectId, row.id), eq(inboundEvents.channel, 'webhook'), sideFilter))
        .orderBy(sql`${inboundEvents.receivedAt} desc`)
        .limit(1);
      return {
        mode: setting.mode,
        modes,
        registration,
        webhook: { lastEventAt: last?.at.toISOString() ?? null, lastEventAction: last?.action ?? null },
        polling: null,
      };
    }
    const [cur] = await tx.select().from(pollCursors).where(sideCursor(row.id, side)).limit(1);
    return {
      mode: setting.mode,
      modes,
      registration,
      webhook: null,
      polling: {
        intervalSeconds: PollInterval.parse(setting.interval),
        lastCheckedAt: cur?.lastPolledAt?.toISOString() ?? null,
        lastError: cur?.lastError ?? null,
        pausedReason: cur?.pausedReason ?? null,
        nextPollAt: cur?.nextPollAt?.toISOString() ?? null,
      },
    };
  }

  /**
   * Check now: runs the project's poll schedule right away. Refused (409, with the reason) when the project is not
   * polling, polling is paused (revoked token, rate limit) or a back-off window is open: a poll would only skip it.
   * The poll itself runs on the worker; its result shows up in `connection`. The guard has already checked `run:create` on the project.
   */
  async pollNow(org: OrgContext, projectId: string): Promise<void> {
    const refusal = await withOrg(this.db, org.orgId, async (tx) => {
      await assertProjectVisible(tx, projectId);
      const row = await this.load(tx, projectId);
      const settings = sidesOf(row);
      const sides: TicketSide[] = row.codeConnectionId === row.boardConnectionId ? ['board'] : ['board', 'code'];
      const polling = sides.filter((s) => settings[s].mode === 'polling');
      // No Polling side: nothing to check on demand.
      if (polling.length === 0) return pollRefusal('webhook', undefined, new Date());
      const refusals: string[] = [];
      for (const side of polling) {
        const [cursor] = await tx.select().from(pollCursors).where(sideCursor(projectId, side)).limit(1);
        const refused = pollRefusal('polling', cursor, new Date());
        // One side that a poll would not skip is enough: the poll runs both sides that are due.
        if (!refused) return undefined;
        refusals.push(refused);
      }
      return refusals[0];
    });
    if (refusal) throw new ConflictException(refusal);
    try {
      await this.schedules.trigger(projectId);
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
      throw new ConflictException('The poll schedule is missing. Save the trigger settings again to recreate it.');
    }
  }
}
