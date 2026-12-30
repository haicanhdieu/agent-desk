import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ScheduleNotFoundError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  agents,
  connections,
  inboundEvents,
  pollCursors,
  projectEnvVars,
  projects,
  rules,
  runners,
  runs,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import {
  PollInterval,
  RUNS_IN_PROGRESS_PROBLEM_TYPE,
  SetupStep,
  can,
  pageWindow,
  toPage,
  TriggerMode,
  WEBHOOK_NOT_CONFIGURED,
  visibleProjects,
  type AllocationLimits,
  type ConnectionHealth,
  type CreateProjectRequest,
  type Page,
  type PageQuery,
  type ProjectConnectionDto,
  type ProjectDto,
  type RunnerSize,
  type RunStatus,
  type SideTarget,
  type TicketSide,
  type TriggerSideDto,
  type UpdateProjectRequest,
  type WebhookReadyDto,
} from '@agentdesk/contracts';
import type { OrgContext } from '../auth/org-context';
import {
  NEW_RUNNER_NETWORK,
  BUILTIN_AGENT_PACKAGES,
  boardIsRepository,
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
  connectionHealth,
  ConnectionUnavailableError,
  loadAccess,
  triggerModesOf,
  webhookAvailableOf,
  webhookReadyOf,
  type BoundConnection,
  type Clock,
  type InstalledProvider,
  type AgentRegistry,
  type PluginHost,
  type SecretStore,
} from '@agentdesk/core';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { writeNetworkProfiles } from '../runners/runner-duplicate';
import { loadLimits, sameSize, writeRunnerSizeAudit } from '../runners/runners.service';
import { CLOCK } from '../common/clock';
import { recordAuditChange } from '../audit/audit-changes';
import { writeAuditEntry } from '../audit/audit-entry';
import { PluginUnavailableException } from '../common/plugin-unavailable';
import { ValidationProblemException, type ValidationIssue } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { ResourceConflictException } from '../resources/platform-resources.service';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import { SECRET_STORE } from '../secrets/secret-store.module';
import type { RequestAuthz } from '../access/current-access';
import { assertProjectVisible } from './project-access';
import { SpawnerSchedules } from '../rules/spawner-schedules';
import { ProjectSchedules } from './project-schedules';

type ProjectRow = typeof projects.$inferSelect;

const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_REPO_PATH = 200;

function repoPathProblem(detail: string, pointer = '/repoPath'): ValidationProblemException {
  return new ValidationProblemException([{ pointer, detail }]);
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
/** How long a project read waits for the provider's board list. */
const BOARD_NAME_TIMEOUT_MS = 5000;
/** How long before a board name lookup that gave no name is tried again. */
const BOARD_NAME_COOLDOWN_MS = 10 * 60_000;
/** True when `work`, which never rejects, settles within `ms`; it keeps running when it does not. */
async function settlesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}
/** The name of a project created without one (Agent call: it has no repository path to borrow a name from). */
const DEFAULT_PROJECT_NAME = 'New project';

/** The project's two sides as stored. */
function sidesOf(row: ProjectRow): { board: SideSetting; code: SideSetting } {
  return {
    board: { mode: TriggerMode.parse(row.triggerMode), interval: row.pollIntervalSeconds },
    code: { mode: TriggerMode.parse(row.codeTriggerMode), interval: row.codePollIntervalSeconds },
  };
}

/** Each side's effective mode and interval: what the body says, else the current value (a create has none, so Polling). */
function resolveSides(
  current: { board: SideSetting; code: SideSetting } | null,
  body: SideBody,
): { board: SideSetting; code: SideSetting } {
  return {
    board: {
      mode: body.triggerMode ?? current?.board.mode ?? 'polling',
      interval: body.pollIntervalSeconds ?? current?.board.interval ?? DEFAULT_POLL_SECONDS,
    },
    code: {
      mode: body.codeTriggerMode ?? current?.code.mode ?? 'polling',
      interval: body.codePollIntervalSeconds ?? current?.code.interval ?? DEFAULT_POLL_SECONDS,
    },
  };
}

/** A save-time problem entry: the side's pointer and the machine code, never provider text. */
interface WebhookIssue extends ValidationIssue {
  reason: typeof WEBHOOK_NOT_CONFIGURED;
}

/** The 400 for switching a side to Webhook on a connection that cannot take it yet (ADR-0106). */
function webhookNotConfigured(side: TicketSide, ready: WebhookReadyDto): ValidationProblemException {
  const issue: WebhookIssue = {
    pointer: side === 'board' ? '/triggerMode' : '/codeTriggerMode',
    detail:
      ready.reason === 'deployment_not_ready'
        ? 'Webhooks are not set up on this deployment. Use Polling.'
        : 'Webhook is not configured for this connection yet. Configure it first, or use Polling.',
    reason: WEBHOOK_NOT_CONFIGURED,
  };
  return new ValidationProblemException([issue]);
}

/**
 * Whether a connection can take Webhook now: its plugin takes webhooks, the deployment is ready for them (the
 * plugin's own say, when it has one) and the webhook was configured by hand.
 */
function webhookReadyFor(
  conn: { webhookConfiguredAt: Date | null } | undefined,
  provider: InstalledProvider | null | undefined,
): WebhookReadyDto {
  return webhookReadyOf({
    available: webhookAvailableOf(provider),
    configuredAt: conn?.webhookConfiguredAt ?? null,
  });
}

/** Strict `owner/name`: two segments of [A-Za-z0-9._-], none of them '.' or '..'. */
export function assertRepoPathShape(repoPath: string, pointer = '/repoPath'): void {
  const parts = repoPath.split('/');
  if (
    repoPath.length > MAX_REPO_PATH ||
    parts.length !== 2 ||
    parts.some((p) => !REPO_SEGMENT.test(p) || p === '.' || p === '..')
  ) {
    throw repoPathProblem('must be "owner/name" using letters, digits, ".", "_" or "-"', pointer);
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

/** Run statuses that block a switch or a clear of a side that is set (BR-20): waiting to start, starting, running, idle, paused. */
export const IN_PROGRESS_STATUSES = [
  'queued',
  'starting',
  'running',
  'idle',
  'paused',
] as const satisfies readonly RunStatus[];

/** How many of the project's runs are in progress. The caller holds the project row lock, so no run can slip in. */
export async function countRunsInProgress(tx: Tx, projectId: string): Promise<number> {
  const [found] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(runs)
    .where(and(eq(runs.projectId, projectId), inArray(runs.status, [...IN_PROGRESS_STATUSES])));
  return found?.n ?? 0;
}

/** 409 with the `runs-in-progress` problem type and the count (BR-20). */
export class RunsInProgressException extends ConflictException {
  readonly problemType = RUNS_IN_PROGRESS_PROBLEM_TYPE;
  constructor(readonly runsInProgress: number) {
    const detail = `${runsInProgress} runs are still in progress. Wait for them to finish or stop them, then try again.`;
    super({ type: RUNS_IN_PROGRESS_PROBLEM_TYPE, title: 'Runs in progress', message: detail, detail, runsInProgress });
  }
}

/** A side's target after the provider checks: the connection, its path and, for a repository, its default branch. */
interface ResolvedTarget {
  connectionId: string;
  path: string;
  defaultBranch: string | null;
  /** The board's display name; null for the code side. */
  name: string | null;
  bound: BoundConnection;
}

/** The sides a PATCH names: a target sets or switches the side, null clears it, absent leaves it. */
interface SideTargets {
  code?: ResolvedTarget | null;
  board?: ResolvedTarget | null;
}

type SideFields = Pick<
  ProjectRow,
  'codeConnectionId' | 'boardConnectionId' | 'repoPath' | 'boardPath' | 'triggerMode' | 'codeTriggerMode'
>;

/** The column values of one side: the target's, or (cleared) not set with the trigger settings back to their defaults. */
function sideColumns(
  side: TicketSide,
  target: Pick<ResolvedTarget, 'connectionId' | 'path' | 'defaultBranch' | 'name'> | null,
) {
  if (side === 'code') {
    return target
      ? { codeConnectionId: target.connectionId, repoPath: target.path, defaultBranch: target.defaultBranch }
      : {
          codeConnectionId: null,
          repoPath: '',
          defaultBranch: null,
          codeTriggerMode: 'polling',
          codePollIntervalSeconds: 600,
        };
  }
  return target
    ? { boardConnectionId: target.connectionId, boardPath: target.path, boardName: target.name }
    : { boardConnectionId: null, boardPath: '', boardName: null, triggerMode: 'polling', pollIntervalSeconds: 300 };
}

/** The row with the named sides applied (in memory only). */
function withSides(row: ProjectRow, targets: SideTargets): ProjectRow {
  return {
    ...row,
    ...(targets.code === undefined ? {} : sideColumns('code', targets.code)),
    ...(targets.board === undefined ? {} : sideColumns('board', targets.board)),
  };
}

/** The sides whose connection or path the PATCH changes. */
function changedSidesOf(row: ProjectRow, targets: SideTargets): TicketSide[] {
  const changed: TicketSide[] = [];
  if (targets.code !== undefined) {
    const was = row.codeConnectionId === null ? null : `${row.codeConnectionId}|${row.repoPath}`;
    const now = targets.code === null ? null : `${targets.code.connectionId}|${targets.code.path}`;
    if (was !== now) changed.push('code');
  }
  if (targets.board !== undefined) {
    const was = row.boardConnectionId === null ? null : `${row.boardConnectionId}|${row.boardPath}`;
    const now = targets.board === null ? null : `${targets.board.connectionId}|${targets.board.path}`;
    if (was !== now) changed.push('board');
  }
  return changed;
}

function sideIsSet(row: Pick<ProjectRow, 'codeConnectionId' | 'boardConnectionId'>, side: TicketSide): boolean {
  return (side === 'code' ? row.codeConnectionId : row.boardConnectionId) !== null;
}

/**
 * The sides that have a poll cursor: a side that is set and on Polling, also on one shared connection. The board is
 * polled only while a repository is set (BR-43: without one no run can start).
 */
export function polledSides(row: SideFields): TicketSide[] {
  const sides: TicketSide[] = [];
  if (row.boardConnectionId !== null && row.codeConnectionId !== null && row.triggerMode === 'polling') {
    sides.push('board');
  }
  if (row.codeConnectionId !== null && row.codeTriggerMode === 'polling') {
    sides.push('code');
  }
  return sides;
}

const STEP_ORDER: readonly SetupStep[] = ['agent', 'setup', 'skills', 'rules', 'ready'];

const utcClock = (d: Date): string => `${d.toISOString().slice(11, 16)} UTC`;

/** Why a poll cannot run now (shown to the user as the 409 detail), or undefined when it can. */
function pollRefusal(
  mode: string,
  cursor: Pick<typeof pollCursors.$inferSelect, 'pausedReason' | 'nextPollAt'> | undefined,
  now: Date,
): string | undefined {
  if (mode === 'none')
    return 'This project has no automatic trigger, so there is nothing to poll. Switch to polling to check on demand.';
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

/** The poll cursor of one side of a project. */
function sideCursor(projectId: string, side: TicketSide): SQL {
  return and(eq(pollCursors.projectId, projectId), eq(pollCursors.side, side)) ?? sql`false`;
}

/** The project's runner size; null means the platform default (the RUN_POD_* limits). */
function runnerSizeOf(p: Pick<ProjectRow, 'runnerCpuMillicores' | 'runnerMemoryMib'>): RunnerSize | null {
  return p.runnerCpuMillicores === null || p.runnerMemoryMib === null
    ? null
    : { cpuMillicores: p.runnerCpuMillicores, memoryMiB: p.runnerMemoryMib };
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
  /** Each project's runner size: its default runner's (the project mirror when it has no runner row). */
  sizes: Map<string, RunnerSize | null>;
  conns: Map<string, ConnectionRow>;
  derived: Map<string, number | null>;
}

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);
  /** Board name lookups that gave no name (or are running), by project and board, to the time of the next try. */
  private readonly boardNameRetryAt = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(ProjectSchedules) private readonly schedules: ProjectSchedules,
    @Inject(SpawnerSchedules) private readonly spawnerSchedules: SpawnerSchedules,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(TEMPORAL_CLIENT) private readonly temporal: Client,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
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
    const ids = [
      ...new Set(rows.flatMap((r) => [r.codeConnectionId, r.boardConnectionId]).filter((id) => id !== null)),
    ];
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
      const conn = row.codeConnectionId === null ? undefined : conns.get(row.codeConnectionId);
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
  private limitsOf(
    tx: Tx,
    orgId: string,
    projectIds: string[],
  ): Promise<{ org: AllocationLimits; byProject: Map<string, AllocationLimits> }> {
    return loadLimits(tx, orgId, projectIds);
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
  private async derivedConcurrency(
    tx: Tx,
    rows: ProjectRow[],
    sizes: Map<string, RunnerSize | null>,
  ): Promise<Map<string, number | null>> {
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
          runner: runPodReservation({ runnerSize: sizes.get(row.id) ?? null, pod }),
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
    const code = row.codeConnectionId === null ? undefined : ctx.conns.get(row.codeConnectionId);
    const board = row.boardConnectionId === null ? undefined : ctx.conns.get(row.boardConnectionId);
    const health = (c: ConnectionRow | undefined): ConnectionHealth =>
      c ? connectionHealth(c, this.host.registry) : 'unavailable';
    return {
      id: row.id,
      name: row.name,
      // The db keeps '' for a missing side; the DTO says null.
      repoPath: row.repoPath === '' ? null : row.repoPath,
      repoUrl: repo.repoUrl,
      skillFileBaseUrl: repo.skillFileBaseUrl,
      defaultBranch: row.defaultBranch,
      codeProvider: code?.provider ?? null,
      codeConnectionId: row.codeConnectionId,
      boardConnectionId: row.boardConnectionId,
      boardProvider: board?.provider ?? null,
      boardPath: row.boardPath === '' ? null : row.boardPath,
      boardName: row.boardName,
      codeHealth: health(code),
      boardHealth: health(board),
      boardAccountName: board?.accountName ?? null,
      codeAccountName: code?.accountName ?? null,
      triggerMode: TriggerMode.parse(row.triggerMode),
      pollIntervalSeconds: PollInterval.parse(row.pollIntervalSeconds),
      codeTriggerMode: TriggerMode.parse(row.codeTriggerMode),
      codePollIntervalSeconds: PollInterval.parse(row.codePollIntervalSeconds),
      runnerSize: ctx.sizes.get(row.id) ?? null,
      defaultRunnerSize: runPodReservation({ runnerSize: null, pod: runPodConfigFrom(this.config) }),
      maxConcurrentRuns: ctx.derived.get(row.id) ?? null,
      maxRunsPerTicket: row.maxRunsPerTicket,
      timeoutSeconds: row.timeoutSeconds,
      pausedKeepSeconds: row.pausedKeepSeconds,
      doneKeepSeconds: row.doneKeepSeconds,
      idleEndSeconds: row.idleEndSeconds,
      autoResumeMax: row.autoResumeMax,
      keptDoneSessionsMax: row.keptDoneSessionsMax,
      autoRequeue: row.autoRequeue,
      setupStep: SetupStep.parse(row.setupStep),
      createdAt: row.createdAt.toISOString(),
      counts: { needsYou: counts?.needsYou ?? 0, running: counts?.running ?? 0, queued: counts?.queued ?? 0 },
      lastRunAt: counts?.lastRunAt?.toISOString() ?? null,
      // A connection that migration 0063 deleted leaves no row to load; a null side is not missing.
      boardConnectionMissing: row.boardConnectionId !== null && board === undefined,
      codeConnectionMissing: row.codeConnectionId !== null && code === undefined,
    };
  }

  /** The default runner's size of each project; a project with no runner row reads its mirror columns. */
  private async defaultSizes(tx: Tx, rows: ProjectRow[]): Promise<Map<string, RunnerSize | null>> {
    const out = new Map(rows.map((r) => [r.id, runnerSizeOf(r)] as const));
    if (rows.length === 0) return out;
    const defaults = await tx
      .select({ projectId: runners.projectId, size: runners.size })
      .from(runners)
      .where(
        and(
          eq(runners.isDefault, true),
          inArray(
            runners.projectId,
            rows.map((r) => r.id),
          ),
        ),
      );
    for (const d of defaults) out.set(d.projectId, d.size);
    return out;
  }

  /** Reads what the DTOs of these rows need from the database; call inside the transaction, then `dtosOf` after it. */
  private async contextOf(tx: Tx, rows: ProjectRow[]): Promise<DtoContext> {
    const sizes = await this.defaultSizes(tx, rows);
    return {
      sizes,
      counts: await this.countsFor(
        tx,
        rows.map((r) => r.id),
      ),
      conns: await this.connectionsOf(tx, rows),
      derived: await this.derivedConcurrency(tx, rows, sizes),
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
      return { rows, total: counted?.total ?? 0, ctx: await this.contextOf(tx, rows) };
    });
    return toPage(await this.dtosOf(rows, ctx), total, q);
  }

  async get(org: OrgContext, projectId: string): Promise<ProjectDto> {
    const { row, ctx } = await withOrg(this.db, org.orgId, async (tx) => {
      const row = await this.load(tx, projectId);
      return { row, ctx: await this.contextOf(tx, [row]) };
    });
    return this.dtoOf(await this.withBoardName(org.orgId, row, ctx), ctx);
  }

  /**
   * A board saved before its name was stored: asks the provider once and keeps the answer, so callers without
   * `connection:read` see the name too. Only a path with no slash needs it (it may be an id). The response does not wait
   * long for a slow provider; its answer is still stored when it comes. A lookup that stores no name is not repeated for
   * a while (per process).
   */
  private async withBoardName(orgId: string, row: ProjectRow, ctx: DtoContext): Promise<ProjectRow> {
    const connectionId = row.boardConnectionId;
    const conn = connectionId === null ? undefined : ctx.conns.get(connectionId);
    if (connectionId === null || row.boardName !== null || row.boardPath.includes('/')) return row;
    if (!conn || connectionHealth(conn, this.host.registry) !== 'working') return row;
    const key = JSON.stringify([row.id, connectionId, row.boardPath]);
    const now = this.clock.now().getTime();
    if (now < (this.boardNameRetryAt.get(key) ?? 0)) return row;
    // Set before the call, so reads that arrive while it runs do not ask too.
    this.boardNameRetryAt.set(key, now + BOARD_NAME_COOLDOWN_MS);
    let name: string | undefined;
    const lookup = this.bestEffort(
      'board name read',
      async () => {
        const boards = (await (await this.host.load(orgId, connectionId))?.board().listBoards()) ?? [];
        name = boards.find((b) => b.path === row.boardPath)?.name;
        if (!name) return;
        // Guarded by the side, so a board switched meanwhile does not take the old one's name.
        await withOrg(this.db, orgId, (tx) =>
          tx
            .update(projects)
            .set({ boardName: name })
            .where(
              and(
                eq(projects.id, row.id),
                eq(projects.boardConnectionId, connectionId),
                eq(projects.boardPath, row.boardPath),
              ),
            ),
        );
        this.boardNameRetryAt.delete(key);
      },
      row.id,
    );
    if (!(await settlesWithin(lookup, BOARD_NAME_TIMEOUT_MS))) {
      this.logger.warn(`board name read still running for project ${row.id}: BoardNameTimeoutError`);
    }
    return name ? { ...row, boardName: name } : row;
  }

  /** Refuses 409 before any provider call when a set side would change (a switch or a clear) with a run in progress. */
  private async assertNoRunBlocksSides(orgId: string, projectId: string, targets: SideTargets): Promise<void> {
    const inProgress = await withOrg(this.db, orgId, async (tx) => {
      const current = await this.load(tx, projectId);
      if (!changedSidesOf(current, targets).some((side) => sideIsSet(current, side))) return 0;
      return countRunsInProgress(tx, projectId);
    });
    if (inProgress > 0) throw new RunsInProgressException(inProgress);
  }

  /** The Webhook part of an update: the sides the body saves as Webhook, on the project's own connections and paths. */
  private async assertWebhookReadyForUpdate(
    orgId: string,
    projectId: string,
    body: UpdateProjectRequest,
    targets: SideTargets,
  ): Promise<void> {
    const current = await withOrg(this.db, orgId, (tx) => this.load(tx, projectId));
    // The row as it will be once the named sides are applied: its connections decide what must be ready.
    const row = withSides(current, targets);
    const sides = resolveSides(sidesOf(row), body);
    // A side that is set or switched in this save must be able to run on the mode it ends up with.
    for (const side of ['board', 'code'] as const) {
      const target = targets[side];
      if (!target) continue;
      const mode = sides[side].mode;
      // No automatic trigger asks nothing of the provider.
      if (mode !== 'none' && !target.bound.provider?.manifest.intake.some((m) => m === mode)) {
        throw connectionProblem(
          side === 'board' ? 'triggerMode' : 'codeTriggerMode',
          'this connection does not support the trigger mode; set the trigger mode in the same save',
        );
      }
    }
    // Only a side that moves TO Webhook needs a ready connection: a side already saved as Webhook on the same
    // connection keeps delivering whether or not it is ready, and leaving Webhook is always allowed.
    const before = sidesOf(current);
    const connectionOf = (r: ProjectRow, side: TicketSide) =>
      side === 'board' ? r.boardConnectionId : r.codeConnectionId;
    const enters = (side: TicketSide) =>
      sides[side].mode === 'webhook' &&
      (before[side].mode !== 'webhook' || connectionOf(current, side) !== connectionOf(row, side));
    const toCheck = (['board', 'code'] as const).filter(enters);
    if (toCheck.length === 0) return;
    const wanted = toCheck.map((side) => {
      const connectionId = connectionOf(row, side);
      if (connectionId === null) throw new NotFoundException('Connection not found');
      return { side, connectionId };
    });
    const found = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({
          id: connections.id,
          provider: connections.provider,
          webhookConfiguredAt: connections.webhookConfiguredAt,
        })
        .from(connections)
        .where(
          and(
            eq(connections.orgId, orgId),
            inArray(
              connections.id,
              wanted.map((w) => w.connectionId),
            ),
          ),
        ),
    );
    for (const { side, connectionId } of wanted) {
      const conn = found.find((c) => c.id === connectionId);
      if (!conn) throw new NotFoundException('Connection not found');
      const ready = webhookReadyFor(conn, this.host.registry.get(conn.provider));
      if (!ready.ready) throw webhookNotConfigured(side, ready);
    }
  }

  /**
   * Checks the sides a PATCH names before anything is written, outside any transaction: the caller may read the
   * project's connections, each is owned by this project (404), offers the side (400), and lists the path (400). The
   * same connection and path as now is a no-op and asks the provider nothing.
   */
  private async resolveTargets(org: OrgContext, projectId: string, body: UpdateProjectRequest): Promise<SideTargets> {
    const { row, access } = await withOrg(this.db, org.orgId, async (tx) => ({
      row: await this.load(tx, projectId),
      access: await loadAccess(tx, org.userId),
    }));
    const requested = [
      { side: 'code', field: 'repository', value: body.repository },
      { side: 'board', field: 'board', value: body.board },
    ] as const;
    const targets: SideTargets = {};
    for (const { side, field, value } of requested) {
      if (value === undefined) continue;
      if (value === null) {
        targets[side] = null;
        continue;
      }
      // 403 for the permission first, before any id is looked up.
      if (!can(access, 'connection:read', { projectId }))
        throw new ForbiddenException('Not allowed for your role here');
      targets[side] = await this.resolveTarget(org.orgId, projectId, row, side, field, value);
    }
    return targets;
  }

  private async resolveTarget(
    orgId: string,
    projectId: string,
    row: ProjectRow,
    side: TicketSide,
    field: 'repository' | 'board',
    value: SideTarget,
  ): Promise<ResolvedTarget> {
    const bound = await this.host.load(orgId, value.connectionId);
    // Another project's connection is not found, never forbidden.
    if (!bound || bound.row.ownerProjectId !== projectId) throw new NotFoundException('Connection not found');
    if (!bound.row.capabilities[side]) {
      throw connectionProblem(
        field,
        side === 'code' ? 'this connection does not offer repositories' : 'this connection does not offer a board',
      );
    }
    if (side === 'code') assertRepoPathShape(value.path, `/${field}`);
    const unchanged =
      side === 'code'
        ? row.codeConnectionId === value.connectionId && row.repoPath === value.path
        : row.boardConnectionId === value.connectionId && row.boardPath === value.path;
    if (unchanged) {
      const name = side === 'board' ? row.boardName : null;
      return { connectionId: value.connectionId, path: value.path, defaultBranch: row.defaultBranch, name, bound };
    }
    // An installed plugin the platform or the org disabled binds as no provider: a changed side is refused (BR-20).
    if (this.host.registry.get(bound.row.provider) && !bound.provider?.capabilities[side]) {
      throw new PluginUnavailableException();
    }
    // Provider calls happen outside any transaction.
    if (side === 'code') {
      const repos = await this.fromProvider(() => bound.code().listRepos());
      const repo = repos.find((r) => r.repoPath === value.path);
      if (!repo) throw repoPathProblem('repository is not accessible through this connection', `/${field}`);
      return {
        connectionId: value.connectionId,
        path: value.path,
        defaultBranch: repo.defaultBranch,
        name: null,
        bound,
      };
    }
    const boards = await this.fromProvider(() => bound.board().listBoards());
    const board = boards.find((b) => b.path === value.path);
    if (!board) {
      throw connectionProblem(field, 'board is not accessible through this connection');
    }
    return { connectionId: value.connectionId, path: value.path, defaultBranch: null, name: board.name, bound };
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

  async create(org: OrgContext, body: CreateProjectRequest): Promise<ProjectDto> {
    // A project starts with no repository and no board (both sides null), so there is nothing to register or poll
    // yet; the schedule sync below removes any stale schedule. An omitted mode is Polling.
    const sides = resolveSides(null, body);
    const created = await withOrg(this.db, org.orgId, async (tx) => {
      const [row] = await tx
        .insert(projects)
        .values({
          orgId: org.orgId,
          name: body.name ?? DEFAULT_PROJECT_NAME,
          repoPath: '',
          codeConnectionId: null,
          boardConnectionId: null,
          boardPath: '',
          triggerMode: sides.board.mode,
          pollIntervalSeconds: sides.board.interval,
          codeTriggerMode: sides.code.mode,
          codePollIntervalSeconds: sides.code.interval,
          setupStep: 'agent',
          createdBy: org.userId,
        })
        .returning();
      if (!row) throw new Error('project insert returned no row');
      // The project's Default runner: size null (the platform default), so the mirror columns stay null.
      const [runner] = await tx
        .insert(runners)
        .values({
          orgId: org.orgId,
          projectId: row.id,
          name: 'Default',
          isDefault: true,
          size: null,
          // As any new runner: limited. The column default stays 'full' for rows an older API inserts.
          networkLevel: 'limited',
          createdBy: org.userId,
        })
        .returning({ id: runners.id });
      if (!runner) throw new Error('runner insert returned no row');
      await writeNetworkProfiles(
        tx,
        { orgId: org.orgId, projectId: row.id, runnerId: runner.id },
        () => NEW_RUNNER_NETWORK,
      );
      // The placeholder default agent (no credential): the project's setup starts at the agent step. It is the first
      // installed agent plugin (with none installed, the first built-in one), so setup always has an agent to configure.
      const placeholder = (this.registry.list()[0] ?? BUILTIN_AGENT_PACKAGES[0])?.manifest;
      if (placeholder) {
        await tx.insert(agents).values({
          orgId: org.orgId,
          projectId: row.id,
          provider: placeholder.id,
          name: 'Claude',
          model: 'sonnet',
          maxTurns: 50,
          isDefault: true,
        });
      }
      return { row, ctx: await this.contextOf(tx, [row]) };
    });
    const dto = await this.dtoOf(created.row, created.ctx);
    await this.bestEffort('create schedule', () => this.schedules.sync(org.orgId, dto), dto.id);
    return dto;
  }

  /**
   * A managed provider's webhook belongs to one board: when the board is changed or cleared, the connection's flag is
   * cleared. True when the connection is managed, so the caller returns the board to Polling in the same update.
   */
  private async resetManagedBoard(tx: Tx, orgId: string, connectionId: string): Promise<boolean> {
    const [conn] = await tx
      .select({ provider: connections.provider })
      .from(connections)
      .where(and(eq(connections.orgId, orgId), eq(connections.id, connectionId)));
    if (!conn || !this.host.isManagedWebhook(conn.provider)) return false;
    await tx
      .update(connections)
      .set({ webhookConfiguredAt: null })
      .where(and(eq(connections.orgId, orgId), eq(connections.id, connectionId)));
    return true;
  }

  /** A provider call whose plugin is gone answers 409; every other failure is the host's own mapped error. */
  async update(org: OrgContext, projectId: string, body: UpdateProjectRequest): Promise<ProjectDto> {
    // The sides the body names are checked first, outside any transaction (provider calls): access, ownership, capability.
    const targets: SideTargets =
      body.repository !== undefined || body.board !== undefined ? await this.resolveTargets(org, projectId, body) : {};
    const touchesSides = targets.code !== undefined || targets.board !== undefined;
    const touchesTrigger =
      body.triggerMode !== undefined ||
      body.pollIntervalSeconds !== undefined ||
      body.codeTriggerMode !== undefined ||
      body.codePollIntervalSeconds !== undefined;
    // A refused switch changes nothing (BR-20): the cheap run check comes before the hook is registered at the
    // provider. The locked re-check in the transaction below stays the authority.
    if (touchesSides) await this.assertNoRunBlocksSides(org.orgId, projectId, targets);
    // A side that moves to Webhook needs a ready connection (ADR-0106); a refusal writes nothing.
    if (touchesTrigger || touchesSides) await this.assertWebhookReadyForUpdate(org.orgId, projectId, body, targets);
    const { before, after, ctx, changedSides, issuesMoved } = await withOrg(this.db, org.orgId, async (tx) => {
      // FOR UPDATE: the forward-only setupStep check below must not race a concurrent PATCH, and a run create (which
      // takes the same lock) cannot slip between the in-progress count and the side change.
      const before = await this.load(tx, projectId, true);
      const set: Partial<typeof projects.$inferInsert> = {};
      if (body.name !== undefined) set.name = body.name;
      const changedSides = changedSidesOf(before, targets);
      // A side that is set and would change (switch or clear) waits until no run is in progress (BR-20). Setting an
      // empty side is always allowed (BR-47); the same target is no change.
      if (changedSides.some((side) => sideIsSet(before, side))) {
        const inProgress = await countRunsInProgress(tx, projectId);
        if (inProgress > 0) throw new RunsInProgressException(inProgress);
      }
      const cleared = changedSides.filter((side) => targets[side] === null);
      for (const side of changedSides) {
        const target = targets[side];
        if (!target) continue;
        Object.assign(set, sideColumns(side, target));
        // The side's last comment counts from this choice on.
        set[side === 'board' ? 'boardChosenAt' : 'codeChosenAt'] = new Date();
      }
      // Each field names its own side; the other keeps its value, also on one shared connection (BR-9).
      if (body.triggerMode !== undefined) set.triggerMode = body.triggerMode;
      if (body.pollIntervalSeconds !== undefined) set.pollIntervalSeconds = body.pollIntervalSeconds;
      if (body.codeTriggerMode !== undefined) set.codeTriggerMode = body.codeTriggerMode;
      if (body.codePollIntervalSeconds !== undefined) set.codePollIntervalSeconds = body.codePollIntervalSeconds;
      // A managed board's webhook belongs to that board: changing or clearing it clears the connection's flag in this
      // same update and returns the board to Polling, unless it has no automatic trigger (the schedule is synced below
      // through changedSides).
      if (changedSides.includes('board') && before.boardConnectionId !== null) {
        const reset = await this.resetManagedBoard(tx, org.orgId, before.boardConnectionId);
        if (reset && (set.triggerMode ?? before.triggerMode) !== 'none') set.triggerMode = 'polling';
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
      if (body.keptDoneSessionsMax !== undefined) set.keptDoneSessionsMax = body.keptDoneSessionsMax;
      if (body.autoRequeue !== undefined) set.autoRequeue = body.autoRequeue;
      if (
        body.setupStep !== undefined &&
        STEP_ORDER.indexOf(body.setupStep) > STEP_ORDER.indexOf(SetupStep.parse(before.setupStep))
      ) {
        set.setupStep = body.setupStep;
      }
      let after =
        Object.keys(set).length === 0
          ? before
          : ((await tx.update(projects).set(set).where(eq(projects.id, projectId)).returning())[0] ?? before);
      if (cleared.length > 0) {
        await this.clearSides(tx, org.orgId, projectId, cleared);
        after = await this.load(tx, projectId);
      }
      recordAuditChange(before, after);
      if (body.runnerSize !== undefined) {
        // The project's runner size is its default runner's: written here, with the mirror columns set above, in one
        // transaction (the project row is locked, as every default-flag writer does).
        const [def] = await tx
          .select({ id: runners.id, name: runners.name, size: runners.size })
          .from(runners)
          .where(and(eq(runners.projectId, projectId), eq(runners.isDefault, true)))
          .for('update');
        const was = def ? def.size : runnerSizeOf(before);
        const now = body.runnerSize;
        if (def) {
          await tx
            .update(runners)
            .set({ size: now, updatedAt: sql`now()` })
            .where(eq(runners.id, def.id));
        }
        if (!sameSize(was, now)) {
          if (def) {
            await writeRunnerSizeAudit(tx, org, {
              projectId,
              runner: { id: def.id, name: def.name },
              before: was,
              after: now,
            });
          } else {
            // A project with no runner row: the audit row stays on the org, as before runners.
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
        }
      }
      // A side that moves to Polling, or whose target changed while on Polling, restarts only its own cursor at the
      // switch time: an older `since`, failure count or pause would otherwise carry over. A side that is no longer
      // polled loses its cursor.
      const polledBefore = polledSides(before);
      const polledAfter = polledSides(after);
      if (changedSides.length > 0) {
        const stale = (['board', 'code'] as const).filter(
          (side) => changedSides.includes(side) || (polledBefore.includes(side) && !polledAfter.includes(side)),
        );
        if (stale.length > 0) {
          await tx
            .delete(pollCursors)
            .where(and(eq(pollCursors.projectId, projectId), inArray(pollCursors.side, stale)));
        }
      }
      const startedPolling = polledAfter.filter((side) => changedSides.includes(side) || !polledBefore.includes(side));
      for (const side of startedPolling) {
        // The switch is the side's first "last check" (display only: `since` equals it, so the poll's due check treats the side as never polled and polls it on the next tick).
        const switchedAt = new Date();
        const restart = {
          since: switchedAt,
          lastPolledAt: switchedAt,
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
      // A board that moves onto the repository takes over its issues: the repository poll stops asking for them, so what
      // was written since its last poll is read by one more repository poll (below).
      const issuesMoved =
        after.codeTriggerMode !== 'none' &&
        changedSides.includes('board') &&
        !changedSides.includes('code') &&
        polledBefore.includes('code') &&
        !(await this.isBoardRepository(tx, before)) &&
        (await this.isBoardRepository(tx, after));
      return { before, after, changedSides, issuesMoved, ctx: await this.contextOf(tx, [after]) };
    });
    const dto = await this.dtoOf(after, ctx);

    // A side that left Polling for Webhook is polled once more (one turned off is not: nothing may start from it), so nothing that arrived since its last poll is lost. A failed start
    // is logged and the save stands. A side that was switched or cleared has nothing left to poll.
    const polledBefore = polledSides(before);
    const polledAfter = polledSides(after);
    const modeOf = (row: ProjectRow, side: TicketSide) => (side === 'board' ? row.triggerMode : row.codeTriggerMode);
    const left = polledBefore.filter(
      (side) => !polledAfter.includes(side) && !changedSides.includes(side) && modeOf(after, side) === 'webhook',
    );
    for (const side of new Set<TicketSide>([...left, ...(issuesMoved ? (['code'] as const) : [])])) {
      await this.bestEffort(
        'start final poll',
        () => this.schedules.startFinalPoll(org.orgId, projectId, side, side === 'code' && issuesMoved),
        projectId,
      );
    }

    // Any explicit trigger setting or side change re-syncs (idempotent), which also re-creates a missing schedule.
    if (touchesTrigger || changedSides.length > 0) {
      await this.bestEffort(
        'sync schedule',
        () => this.schedules.sync(org.orgId, dto, { exists: polledBefore.length > 0 }),
        projectId,
      );
    }
    return dto;
  }

  /**
   * Clears sides inside the caller's transaction: the connection id goes null, the path `''`, the side's trigger columns
   * return to their defaults, and its poll cursor and registered hook row are removed. The connection and its Secrets stay.
   */
  async clearSides(tx: Tx, orgId: string, projectId: string, sides: TicketSide[]): Promise<void> {
    if (sides.length === 0) return;
    const before = await this.load(tx, projectId, true);
    const set: Partial<typeof projects.$inferInsert> = {};
    for (const side of sides) Object.assign(set, sideColumns(side, null));
    const [after] = await tx.update(projects).set(set).where(eq(projects.id, projectId)).returning();
    if (!after) throw new NotFoundException('Project not found');
    // Cursors: the cleared sides', and a board that is polled only while a repository is set.
    const stale = (['board', 'code'] as const).filter(
      (side) => sides.includes(side) || (polledSides(before).includes(side) && !polledSides(after).includes(side)),
    );
    await tx
      .delete(pollCursors)
      .where(and(eq(pollCursors.orgId, orgId), eq(pollCursors.projectId, projectId), inArray(pollCursors.side, stale)));
  }

  /** Re-syncs the poll schedule from the project's stored sides, after the commit that changed them (best effort). */
  async afterSidesChanged(orgId: string, projectId: string): Promise<void> {
    const row = await withOrg(this.db, orgId, (tx) => this.load(tx, projectId));
    await this.bestEffort('sync schedule', () => this.schedules.sync(orgId, row), projectId);
  }

  /**
   * Refuses while any run is live (its workflow and Job would outlive the row). Otherwise deletes the project (runs,
   * agents and rules cascade), then best-effort removes what lives outside Postgres: the gate workflow, the poll
   * schedule and the agents' credential Secrets.
   */
  async remove(org: OrgContext, projectId: string): Promise<void> {
    const { agentIds, keptRunIds, envSecretIds, connectionIds, spawnerIds } = await withOrg(
      this.db,
      org.orgId,
      async (tx) => {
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
        // The project's own connections cascade with it; their Secrets do not, so read the ids first.
        const owned = await tx
          .select({ id: connections.id })
          .from(connections)
          .where(eq(connections.ownerProjectId, projectId));
        // Each schedule spawner owns a Temporal Schedule; the rows cascade with the project, so read the ids first.
        const scheduled = await tx
          .select({ id: rules.id })
          .from(rules)
          .where(and(eq(rules.projectId, projectId), eq(rules.triggerType, 'schedule')));
        await tx.delete(projects).where(eq(projects.id, projectId));
        return {
          spawnerIds: scheduled.map((r) => r.id),
          connectionIds: owned.map((r) => r.id),
          agentIds: rows.map((r) => r.id),
          keptRunIds: kept.map((r) => r.id),
          envSecretIds: envRows.map((r) => r.id),
        };
      },
    );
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
    for (const spawnerId of spawnerIds) {
      await this.bestEffort('delete spawner schedule', () => this.spawnerSchedules.remove(spawnerId), projectId);
    }
    for (const connectionId of connectionIds) {
      await this.bestEffort(
        'delete connection secrets',
        () => this.host.deleteConnectionSecrets(org.orgId, connectionId),
        projectId,
      );
    }
    // A connect that never returned leaves its pending-setup Secret (App private key, client and webhook secrets).
    for (const installed of this.host.registry.list()) {
      await this.bestEffort(
        'delete connect setup secret',
        () => this.host.deleteConnectSetup(org.orgId, projectId, installed.manifest.id),
        projectId,
      );
    }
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
      const board = await this.sideHealth(tx, row, 'board');
      // With no board the main block is inert. The repository, when set, is always the code block.
      return { ...board, code: row.codeConnectionId === null ? null : await this.sideHealth(tx, row, 'code') };
    });
  }

  /** One side's mode, availability, registration and health, from its own connection, target and cursor. */
  private async sideHealth(tx: Tx, row: ProjectRow, side: TicketSide): Promise<TriggerSideDto> {
    const setting = sidesOf(row)[side];
    const connectionId = side === 'board' ? row.boardConnectionId : row.codeConnectionId;
    // A missing side has no connection to ask: an inert block with the side's stored mode, no webhook, no polling.
    if (connectionId === null) {
      return {
        mode: setting.mode,
        modes: [setting.mode],
        webhookReady: { ready: false, reason: 'not_configured' },
        webhook: null,
        polling: null,
      };
    }
    const [conn] = await tx.select().from(connections).where(eq(connections.id, connectionId)).limit(1);
    const provider = conn ? this.host.registry.get(conn.provider) : undefined;
    const modes = triggerModesOf({ intake: provider?.manifest.intake ?? [] });
    const webhookReady = webhookReadyFor(conn, provider);
    const shared = row.codeConnectionId !== null && row.codeConnectionId === row.boardConnectionId;
    if (setting.mode === 'none') return { mode: setting.mode, modes, webhookReady, webhook: null, polling: null };
    if (setting.mode === 'webhook') {
      const last = await this.lastDelivery(tx, row, side);
      // One hook serves both sides of a shared connection, unless there is one per repository (the provider makes it or
      // issues its secret, or a person's own credential has it added by hand) and they name different ones: a delivery
      // on either side then shows that it works.
      const setup = provider?.manifest.webhookSetup;
      const method = provider?.manifest.connect.find((m) => m.id === conn?.config['method']);
      const perRepository =
        setup?.issuedSecret !== undefined || setup?.managed !== undefined || method?.personCredential === true;
      let sharedLast: Date | undefined;
      if (shared && (!perRepository || row.repoPath === row.boardPath)) {
        const other = await this.lastDelivery(tx, row, side === 'code' ? 'board' : 'code');
        const found = [last?.at, other?.at].filter((at): at is Date => at !== undefined);
        sharedLast = found.length === 0 ? undefined : new Date(Math.max(...found.map((at) => at.getTime())));
      }
      return {
        mode: setting.mode,
        modes,
        webhookReady,
        webhook: {
          lastEventAt: last?.at.toISOString() ?? null,
          lastEventAction: last?.action ?? null,
          ...(sharedLast && { sharedLastEventAt: sharedLast.toISOString() }),
        },
        polling: null,
      };
    }
    const [cur] = await tx.select().from(pollCursors).where(sideCursor(row.id, side)).limit(1);
    const intervalSeconds = PollInterval.parse(setting.interval);
    // A back-off or rate-limit window is the stored next poll; a healthy side is next due one interval after its last
    // check. An estimate: the real tick is epoch-aligned and due at 0.9 of the interval, and it stays in the past while
    // the worker is down.
    const scheduled = cur?.lastPolledAt ? new Date(cur.lastPolledAt.getTime() + intervalSeconds * 1000) : null;
    // On a shared connection a rate limit of the board's poll holds the whole tick, the repository's too.
    let held: Date | undefined;
    if (side === 'code' && shared && row.triggerMode === 'polling') {
      const [board] = await tx.select().from(pollCursors).where(sideCursor(row.id, 'board')).limit(1);
      if (board?.pausedReason === 'rate_limited' && board.nextPollAt && board.nextPollAt > new Date()) {
        held = board.nextPollAt;
      }
    }
    const window = held ?? cur?.nextPollAt ?? null;
    const nextPollAt = window && (!scheduled || window > scheduled) ? window : scheduled;
    // A switch stamps `since` and `lastPolledAt` with the same instant: nothing was checked until a poll moves one of
    // them. A real check can leave `since` the later one (a comment arriving mid-poll, a provider clock ahead).
    const checked = cur?.lastPolledAt && cur.lastPolledAt.getTime() !== cur.since?.getTime() ? cur.lastPolledAt : null;
    return {
      mode: setting.mode,
      modes,
      webhookReady,
      webhook: null,
      polling: {
        intervalSeconds,
        lastCheckedAt: checked?.toISOString() ?? null,
        lastError: cur?.lastError ?? null,
        pausedReason: held ? 'rate_limited' : (cur?.pausedReason ?? null),
        nextPollAt: nextPollAt?.toISOString() ?? null,
      },
    };
  }

  /** Whether the row's board is its repository itself (the side rule). */
  private async isBoardRepository(tx: Tx, row: ProjectRow): Promise<boolean> {
    if (row.boardConnectionId === null || row.codeConnectionId === null) return false;
    const found = await tx
      .select({ id: connections.id, provider: connections.provider })
      .from(connections)
      .where(inArray(connections.id, [row.boardConnectionId, row.codeConnectionId]));
    const board = found.find((c) => c.id === row.boardConnectionId);
    const code = found.find((c) => c.id === row.codeConnectionId);
    return (
      board !== undefined &&
      code !== undefined &&
      boardIsRepository({ board, code, repoPath: row.repoPath, boardPath: row.boardPath })
    );
  }

  /** The newest webhook delivery of one side, counted from its current choice on. */
  private async lastDelivery(
    tx: Tx,
    row: ProjectRow,
    side: TicketSide,
  ): Promise<{ at: Date; action: string | null } | undefined> {
    // Events from before the side was recorded have no side: they count for the board.
    const sideFilter =
      side === 'code'
        ? eq(inboundEvents.side, 'code')
        : or(isNull(inboundEvents.side), eq(inboundEvents.side, 'board'));
    const chosenAt = side === 'code' ? row.codeChosenAt : row.boardChosenAt;
    const [last] = await tx
      .select({ at: inboundEvents.receivedAt, action: inboundEvents.action })
      .from(inboundEvents)
      .where(
        and(
          eq(inboundEvents.projectId, row.id),
          eq(inboundEvents.channel, 'webhook'),
          sideFilter,
          chosenAt === null ? undefined : gte(inboundEvents.receivedAt, chosenAt),
        ),
      )
      .orderBy(sql`${inboundEvents.receivedAt} desc`)
      .limit(1);
    return last;
  }

  /**
   * Check now: starts one poll of the project right away (a manual poll that skips the interval gate), of one side when
   * `side` is given. Refused (409, with the reason) when no side asked for is polling, polling is paused (revoked token,
   * rate limit) or a back-off window is open: a poll would only skip it. The poll itself runs on the worker; its result
   * shows up in `connection`. The guard has already checked `run:create` on the project.
   */
  async pollNow(org: OrgContext, projectId: string, side?: TicketSide): Promise<void> {
    const { refusal } = await withOrg(this.db, org.orgId, async (tx) => {
      await assertProjectVisible(tx, projectId);
      const row = await this.load(tx, projectId);
      const settings = sidesOf(row);
      const sides = (['board', 'code'] as const).filter((s) => (side === undefined || s === side) && sideIsSet(row, s));
      const pollSides = sides.filter((s) => settings[s].mode === 'polling');
      // Only a Polling side can be polled on demand.
      if (pollSides.length === 0) {
        const off = sides.length > 0 && sides.every((s) => settings[s].mode === 'none');
        return { refusal: pollRefusal(off ? 'none' : 'webhook', undefined, new Date()) };
      }
      const refusals: string[] = [];
      let due = false;
      for (const s of pollSides) {
        const [cursor] = await tx.select().from(pollCursors).where(sideCursor(projectId, s)).limit(1);
        const refused = pollRefusal('polling', cursor, new Date());
        // One side that a poll would not skip is enough: the poll runs both sides that are due.
        if (!refused) due = true;
        else refusals.push(refused);
      }
      return { refusal: due ? undefined : refusals[0] };
    });
    if (refusal) throw new ConflictException(refusal);
    try {
      await this.schedules.startManualPoll(org.orgId, projectId, side);
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
      throw new ConflictException('The poll schedule is missing. Save the trigger settings again to recreate it.');
    }
  }
}
