import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ApplicationFailure, WorkflowNotFoundError, WorkflowUpdateFailedError, type Client } from '@temporalio/client';
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import {
  agents,
  connections,
  inboundEvents,
  pendingTriggers,
  projects,
  runActivity,
  runActivityState,
  runBlockedSites,
  runEvents,
  rules,
  runners,
  runTranscriptEntries,
  runChangeRequests,
  runs,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import {
  ACTIVE_RUN_STATUSES,
  ActivitySource,
  ActivityStatus,
  StoredCapability,
  AGENT_IDLE_END_SECONDS_DEFAULT,
  AGENT_PAUSED_KEEP_SECONDS_DEFAULT,
  AGENT_TIMEOUT_SECONDS_DEFAULT,
  FINAL_RUN_STATUSES,
  FINISHABLE_RUN_STATUSES,
  FailureCode,
  FailureStage,
  RunDto,
  RunStatus,
  STOPPABLE_RUN_STATUSES,
  TicketKind,
  TranscriptFormat,
  TranscriptKind,
  TriggerSource,
  PauseReason,
  WaitReasonSchema,
  WaitingOn,
  canResume,
  pageWindow,
  parseRunTriggerConfig,
  toPage,
  type ActivityCapability,
  type ActivityItem,
  type AgentActivity,
  type IgnoredEventDto,
  type LinkedTicketDto,
  type Page,
  type PageQuery,
  type RunListItem,
  type RunActivitySummary,
  type RunUsageDetail,
  type BlockedSite,
  blockedSiteProfiles,
  type RunListQuery,
  type RunListFilter,
  type RunListResponse,
  type RunLogResponse,
  type RunTranscriptQuery,
  type RunTranscriptResponse,
  type RunStatsDto,
  type WaitReason,
} from '@agentdesk/contracts';
import {
  SIGNAL,
  TASK_QUEUE,
  UPDATE,
  WORKFLOW,
  deriveCurrentTask,
  derivedMaxConcurrentRuns,
  effectiveProjectNode,
  poolFromConfig,
  runPodConfigFrom,
  runCapacity,
  type RunCapacityInput,
  runPodReservation,
  runWorkflowId,
  toUsageSummary,
  type AgentRegistry,
  type GateTotals,
  boardIsRepository,
} from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { CONFIG, type Config } from '../config/config.module';
import { GateTotalsClient } from '../resources/gate-totals.client';
import { DB } from '../db/db.module';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { loadLimits } from '../runners/runners.service';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import { assembleLinkedTickets, newestLinks, newestSnapshots, sideKey, sideOfRun } from './linked-tickets';
import { runSearchCondition } from './run-search';
import { usageFor } from './run-usage';

/** The log endpoint has no pagination in the contract: it returns at most the newest LOG_CAP events, oldest first. */
export const LOG_CAP = 5000;
/** Provider id for a run whose project row is gone from the lookup (never expected: runs cascade with the project). */
const UNKNOWN_PROVIDER = 'unknown';

const isFinal = (status: string): boolean => (FINAL_RUN_STATUSES as readonly string[]).includes(status);

/** "Keep session" works at most this many times in a row (the run workflow enforces it). */
const MAX_SESSION_EXTENSIONS = 2;

/** The idle deadline fields of the run DTO and the status frame, as the run workflow wrote them on the row. */
export function idleDeadlineOf(row: { idleEndsAt: Date | null; sessionExtensionsUsed: number }) {
  return {
    idleEndsAt: row.idleEndsAt?.toISOString() ?? null,
    sessionExtensionsLeft: MAX_SESSION_EXTENSIONS - row.sessionExtensionsUsed,
  };
}

/**
 * The command a run was started with, read from its `trigger_config` snapshot (the old `command` column is never read).
 * Null for a schedule run, a Run now run, and a row with no snapshot yet (written by the previous app version).
 */
function commandOf(row: RunRow): string | null {
  if (row.triggerConfig === null) return null;
  try {
    const trigger = parseRunTriggerConfig(row.triggerType, row.triggerConfig);
    return trigger.type === 'command' ? trigger.command : null;
  } catch {
    return null;
  }
}

/** The ticket refs of the runs that have a ticket; a ticketless run has none. */
function ticketRefsOf(rows: RunRow[]): string[] {
  return rows.flatMap((r) => (r.ticketRef === null ? [] : [r.ticketRef]));
}

/** The stored `runs.wait_reason` code as a `WaitReason`; null when there is none or the code is not one we know. */
export function waitReasonOf(raw: string | null): WaitReason | null {
  const parsed = WaitReasonSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Why Cancel, Stop and Finish are refused while a succeeded run's session is reopened (its result is fixed, ADR 0108). */
const REOPENED_ONLY_CLOSE = 'This session is reopened; the run has already succeeded. Close the session instead';

type RunRow = typeof runs.$inferSelect;
interface AgentInfo {
  id: string;
  name: string;
  model: string;
  provider: string;
}
/** The project-wide limits every run of the project follows. */
interface ProjectLimits {
  timeoutSeconds: number;
  idleEndSeconds: number;
  pausedKeepSeconds: number;
  /** The providers behind the project's board and code connections: the run's ticket and change request come from one. */
  boardProvider: string | null;
  codeProvider: string | null;
  /** The board is the repository itself; `sharedConnection`: on the repository's own connection too. */
  boardIsRepository: boolean;
  sharedConnection: boolean;
  /** The provider of each repository connection a run of the project was stamped with (a run keeps its own, BR-38). */
  stampedCodeProviders: ReadonlyMap<string, string>;
  /** Runs at once at each runner's current size (BR-9), by runner id; the project's default runner stands in for a deleted one. */
  runnerSlots: ReadonlyMap<string, number | null>;
  defaultRunnerSlots: number | null;
}

/** The activity of a run with no state row: nothing reported, and what the agent can report is not known. */
const emptyActivity = (): AgentActivity => ({
  currentTask: null,
  tasks: [],
  subagents: [],
  background: [],
  capabilities: { tasks: 'unknown', subagents: 'unknown', background: 'unknown' },
  capReached: false,
  rev: 0,
});

const capabilityOf = (stored: Record<string, string>, kind: string): ActivityCapability =>
  StoredCapability.safeParse(stored[kind]).data ?? 'unknown';

const toItem = (r: typeof runActivity.$inferSelect): ActivityItem => ({
  id: r.itemId,
  text: r.text,
  status: ActivityStatus.parse(r.status),
  source: ActivitySource.parse(r.source),
  startedAt: r.startedAt?.toISOString() ?? null,
  endedAt: r.endedAt?.toISOString() ?? null,
});

/** The run page's activity from one run's state row and item rows (already ordered). `focus` and `action` only feed the current task. */
function buildActivity(
  state: typeof runActivityState.$inferSelect,
  rows: (typeof runActivity.$inferSelect)[],
  runStatus: string,
): AgentActivity {
  const of = (kind: string): ActivityItem[] => rows.filter((r) => r.kind === kind).map(toItem);
  const tasks = of('task');
  const subagents = of('subagent');
  const background = of('background');
  const currentTask = deriveCurrentTask({
    tasks,
    subagents,
    focus: of('focus')[0] ?? null,
    action: of('action')[0] ?? null,
    runStatus,
  });
  return {
    currentTask,
    tasks,
    subagents,
    background,
    capabilities: {
      tasks: capabilityOf(state.capabilities, 'tasks'),
      subagents: capabilityOf(state.capabilities, 'subagents'),
      background: capabilityOf(state.capabilities, 'background'),
    },
    capReached: state.capReached,
    rev: state.rev,
  };
}

type CreatedChangeRequest = { ref: string; url: string };

/** What the transaction reads for the capacity line; the gate's totals are joined in afterwards. */
type CapacityInputs = Omit<RunCapacityInput, 'orgUsed' | 'poolUsed'> & { orgUsedFromRuns: RunCapacityInput['orgUsed'] };

@Injectable()
export class RunsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(TEMPORAL_CLIENT) private readonly temporal: Client,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(GateTotalsClient) private readonly gate: GateTotalsClient,
  ) {}

  private toDto(
    row: RunRow,
    agent: AgentInfo | undefined,
    limits: ProjectLimits | undefined,
    usage: RunUsageDetail | null,
    queuePosition: number | null,
    activity: RunActivitySummary | null,
    created: CreatedChangeRequest[],
  ): RunDto {
    return {
      ...this.toBase(row, agent, limits, queuePosition, activity, created),
      prompt: row.prompt,
      finalPrompt: row.finalPrompt,
      usage,
      blockedSiteCount: row.blockedSiteCount,
    };
  }

  /** The run without its prompt texts, and with the list-only ticket count and linked tickets. */
  private toListItem(
    row: RunRow,
    agent: AgentInfo | undefined,
    limits: ProjectLimits | undefined,
    ticketRunCount: number,
    usage: RunUsageDetail | null,
    queuePosition: number | null,
    activity: RunActivitySummary | null,
    linkedTickets: LinkedTicketDto[] = [],
    created: CreatedChangeRequest[] = [],
  ): RunListItem {
    return {
      ...this.toBase(row, agent, limits, queuePosition, activity, created),
      usage: usage === null ? null : toUsageSummary(usage),
      ticketRunCount,
      linkedTickets,
    };
  }

  private toBase(
    row: RunRow,
    agent: AgentInfo | undefined,
    limits: ProjectLimits | undefined,
    queuePosition: number | null,
    activity: RunActivitySummary | null,
    created: CreatedChangeRequest[],
  ): Omit<RunListItem, 'ticketRunCount' | 'linkedTickets' | 'usage'> {
    const ticketSide = sideOfRun(row, limits?.sharedConnection ?? false);
    // The run's own repository connection when it has started (its stamp), else the project's current one. The stamp has
    // no foreign key: when its connection was deleted (a disconnect), the project's current provider stands in.
    const codeProvider =
      (row.codeConnectionId === null ? undefined : limits?.stampedCodeProviders.get(row.codeConnectionId)) ??
      limits?.codeProvider ??
      UNKNOWN_PROVIDER;
    const changeRequests = created.map((c) => ({ ...c, provider: codeProvider }));
    return {
      activity,
      id: row.id,
      number: row.number,
      projectId: row.projectId,
      ruleId: row.ruleId,
      command: commandOf(row),
      ruleKind: row.prompt !== null ? 'prompt' : 'skill',
      skillName: row.skillName,
      effort: row.effort,
      // The live name, else the name recorded at queue time (the agent row can be gone: agent_id is ON DELETE SET NULL),
      // else a legacy run with neither.
      agent: {
        id: agent?.id ?? null,
        name: agent?.name ?? row.agentName ?? '(deleted agent)',
        model: row.model ?? agent?.model ?? 'unknown',
        provider: RunDto.shape.agent.shape.provider.parse(agent?.provider ?? null),
      },
      // Frozen at intake (survives a rename or delete of the spawner); null on older runs.
      ruleName: row.ruleName,
      // A ticketless run (a schedule or Run now run) has no ticket.
      ticket:
        row.ticketRef === null || row.ticketKind === null
          ? null
          : {
              ref: row.ticketRef,
              kind: TicketKind.parse(row.ticketKind),
              title: row.ticketTitle ?? '',
              url: row.ticketUrl ?? '',
              labels: row.ticketLabels,
            },
      args: row.args,
      status: RunStatus.parse(row.status),
      triggerSource: TriggerSource.parse(row.triggerSource),
      triggeredBy: row.triggeredBy,
      ownerUserId: row.ownerUserId,
      queuedAt: row.queuedAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      exitCode: row.exitCode,
      failureReason: row.failureReason,
      failureStage: row.failureStage === null ? null : FailureStage.parse(row.failureStage),
      failureCode: row.failureCode === null ? null : FailureCode.parse(row.failureCode),
      setupScriptVersion: row.setupScriptVersion,
      // Null for a run from before runners; else the name and size (replaced at start by the reserved size), kept after a rename (BR-39) and after
      // the runner is deleted (runner_id is then set null).
      runner: row.runnerName === null ? null : { id: row.runnerId, name: row.runnerName, size: row.runnerSize },
      // The runs at once at that runner's current size; the default runner's once it is deleted; null before runners.
      runnerMaxConcurrentRuns:
        row.runnerName === null
          ? null
          : row.runnerId !== null && limits?.runnerSlots.has(row.runnerId)
            ? (limits.runnerSlots.get(row.runnerId) ?? null)
            : (limits?.defaultRunnerSlots ?? null),
      costUsd: row.costUsd === null ? null : Number(row.costUsd),
      timeoutSeconds: row.timeoutSeconds ?? limits?.timeoutSeconds ?? AGENT_TIMEOUT_SECONDS_DEFAULT,
      idleEndSeconds: row.idleEndSeconds ?? limits?.idleEndSeconds ?? AGENT_IDLE_END_SECONDS_DEFAULT,
      pausedKeepSeconds: limits?.pausedKeepSeconds ?? AGENT_PAUSED_KEEP_SECONDS_DEFAULT,
      idleSince: row.idleSince?.toISOString() ?? null,
      ...idleDeadlineOf(row),
      waitingOn: row.waitingOn === null ? null : WaitingOn.parse(row.waitingOn),
      agentNote: row.agentNote,
      pausedAt: row.pausedAt?.toISOString() ?? null,
      podStartedAt: row.podStartedAt?.toISOString() ?? null,
      podSeconds: row.podSeconds,
      lastPodSeconds: row.lastPodSeconds,
      sessionExpiresAt: row.sessionExpiresAt?.toISOString() ?? null,
      sessionEndingAt: row.sessionEndingAt?.toISOString() ?? null,
      pauseReason: row.pauseReason === null ? null : PauseReason.parse(row.pauseReason),
      reopenedAt: row.reopenedAt?.toISOString() ?? null,
      waitReason: waitReasonOf(row.waitReason),
      queuePosition,
      ticketSide,
      ticketProvider: (ticketSide === 'code' ? codeProvider : limits?.boardProvider) ?? UNKNOWN_PROVIDER,
      changeRequest: changeRequests[0] ?? null,
      changeRequests,
    };
  }

  /**
   * The place of each queued run in its project's queue: 1 plus the older queued runs of the same project (oldest
   * `queuedAt` first, the run number breaks a tie). The count runs in the database so timestamps compare at full
   * precision, and filters by org and project as well as by the transaction's org scope. Runs that are not queued
   * have no entry.
   */
  private async queuePositionsFor(tx: Tx, rows: RunRow[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const queued = rows.filter((r) => r.status === 'queued');
    if (queued.length === 0) return out;
    // Written with explicit table names: drizzle leaves column names unqualified inside a single-table select.
    const found = await tx
      .select({
        id: runs.id,
        ahead: sql<number>`(
          select count(*)::int from runs older
          where older.org_id = runs.org_id
            and older.project_id = runs.project_id
            and older.status = 'queued'
            and (older.queued_at < runs.queued_at
              or (older.queued_at = runs.queued_at and older.number < runs.number))
        )`,
      })
      .from(runs)
      .where(
        and(
          inArray(runs.orgId, [...new Set(queued.map((r) => r.orgId))]),
          inArray(runs.projectId, [...new Set(queued.map((r) => r.projectId))]),
          inArray(
            runs.id,
            queued.map((r) => r.id),
          ),
        ),
      );
    for (const f of found) out.set(f.id, f.ahead + 1);
    return out;
  }

  private async agentsFor(tx: Tx, rows: RunRow[]): Promise<Map<string, AgentInfo>> {
    const out = new Map<string, AgentInfo>();
    const ids = [...new Set(rows.flatMap((r) => (r.agentId === null ? [] : [r.agentId])))];
    if (ids.length === 0) return out;
    const found = await tx
      .select({
        id: agents.id,
        name: agents.name,
        model: agents.model,
        provider: agents.provider,
        projectId: agents.projectId,
      })
      .from(agents)
      .where(and(inArray(agents.id, ids), inArray(agents.projectId, [...new Set(rows.map((r) => r.projectId))])));
    // A run only shows an agent of its own project; an agent_id into another project reads as a gone agent.
    const pairs = new Set(rows.map((r) => `${r.agentId}|${r.projectId}`));
    for (const { projectId, ...a } of found) if (pairs.has(`${a.id}|${projectId}`)) out.set(a.id, a);
    return out;
  }

  /** BR-9, per runner: the runs at once its current size allows under the project's, the org's and the pool's maximum. */
  private async runnerSlotsFor(
    tx: Tx,
    orgId: string,
    projectIds: string[],
    runnerIds: string[],
  ): Promise<{ byRunner: Map<string, number | null>; defaultOf: Map<string, number | null> }> {
    const byRunner = new Map<string, number | null>();
    const defaultOf = new Map<string, number | null>();
    const limits = await loadLimits(tx, orgId, projectIds);
    const pod = runPodConfigFrom(this.config);
    const poolMax = poolFromConfig(this.config);
    const found = await tx
      .select({ id: runners.id, projectId: runners.projectId, size: runners.size, isDefault: runners.isDefault })
      .from(runners)
      // Only the runners the rows name, plus each project's default (the fallback for a deleted runner).
      .where(
        and(
          inArray(runners.projectId, projectIds),
          or(eq(runners.isDefault, true), runnerIds.length > 0 ? inArray(runners.id, runnerIds) : undefined),
        ),
      );
    const slotsOf = (projectId: string, size: { cpuMillicores: number; memoryMiB: number } | null) =>
      derivedMaxConcurrentRuns({
        runner: runPodReservation({ runnerSize: size, pod }),
        projectMax: effectiveProjectNode({
          project: limits.byProject.get(projectId) ?? null,
          org: limits.org,
          reserved: { cpuMillicores: 0, memoryMiB: 0 },
        }).maximum,
        orgMax: { cpuMillicores: limits.org.cpu.maximum, memoryMiB: limits.org.memory.maximum },
        poolMax,
      });
    for (const r of found) {
      const n = slotsOf(r.projectId, r.size);
      byRunner.set(r.id, n);
      if (r.isDefault) defaultOf.set(r.projectId, n);
    }
    return { byRunner, defaultOf };
  }

  /** Whether the board is the repository on the repository's own connection (`sideOfRun`'s `shared`). */
  private async isSharedConnection(tx: Tx, projectId: string): Promise<boolean> {
    const [p] = await tx
      .select({
        boardConnectionId: projects.boardConnectionId,
        codeConnectionId: projects.codeConnectionId,
        boardPath: projects.boardPath,
        repoPath: projects.repoPath,
      })
      .from(projects)
      .innerJoin(connections, eq(connections.id, projects.codeConnectionId))
      .where(eq(projects.id, projectId));
    return p !== undefined && p.boardConnectionId === p.codeConnectionId && p.boardPath === p.repoPath;
  }

  private async limitsFor(tx: Tx, rows: RunRow[]): Promise<Map<string, ProjectLimits>> {
    const out = new Map<string, ProjectLimits>();
    const ids = [...new Set(rows.map((r) => r.projectId))];
    if (ids.length === 0) return out;
    const board = alias(connections, 'board');
    const code = alias(connections, 'code');
    const found = await tx
      .select({
        id: projects.id,
        timeoutSeconds: projects.timeoutSeconds,
        idleEndSeconds: projects.idleEndSeconds,
        pausedKeepSeconds: projects.pausedKeepSeconds,
        boardProvider: board.provider,
        codeProvider: code.provider,
        boardConnectionId: projects.boardConnectionId,
        codeConnectionId: projects.codeConnectionId,
        boardPath: projects.boardPath,
        repoPath: projects.repoPath,
      })
      .from(projects)
      // A side that was cleared has no connection: its runs still read, with an unknown provider.
      .leftJoin(board, eq(board.id, projects.boardConnectionId))
      .leftJoin(code, eq(code.id, projects.codeConnectionId))
      .where(inArray(projects.id, ids));
    // A started run keeps the repository connection it started on (its stamp), whatever the project uses now (BR-38).
    const stamps = [...new Set(rows.flatMap((r) => (r.codeConnectionId === null ? [] : [r.codeConnectionId])))];
    const stamped = new Map<string, string>();
    if (stamps.length > 0) {
      const own = await tx
        .select({ id: connections.id, provider: connections.provider })
        .from(connections)
        .where(inArray(connections.id, stamps));
      for (const c of own) stamped.set(c.id, c.provider);
    }
    // No row has a runner (all from before runners): nothing to size, so skip the allocation and runner reads.
    const runnerIds = [...new Set(rows.flatMap((r) => (r.runnerId === null ? [] : [r.runnerId])))];
    const slots = rows.some((r) => r.runnerName !== null)
      ? await this.runnerSlotsFor(tx, rows[0]?.orgId ?? '', ids, runnerIds)
      : { byRunner: new Map<string, number | null>(), defaultOf: new Map<string, number | null>() };
    for (const p of found) {
      const sameRepository =
        p.codeProvider !== null &&
        boardIsRepository({
          board: p.boardProvider === null ? null : { provider: p.boardProvider },
          code: { provider: p.codeProvider },
          repoPath: p.repoPath,
          boardPath: p.boardPath,
        });
      out.set(p.id, {
        ...p,
        boardIsRepository: sameRepository,
        sharedConnection: sameRepository && p.boardConnectionId === p.codeConnectionId,
        stampedCodeProviders: stamped,
        runnerSlots: slots.byRunner,
        defaultRunnerSlots: slots.defaultOf.get(p.id) ?? null,
      });
    }
    return out;
  }

  /** The change requests each of these runs created, in the order stored; filtered by the runs' projects beside `withOrg`. */
  private async changeRequestsFor(tx: Tx, rows: RunRow[]): Promise<Map<string, CreatedChangeRequest[]>> {
    const out = new Map<string, CreatedChangeRequest[]>();
    if (rows.length === 0) return out;
    const found = await tx
      .select({ runId: runChangeRequests.runId, ref: runChangeRequests.ref, url: runChangeRequests.url })
      .from(runChangeRequests)
      .where(
        and(
          inArray(runChangeRequests.projectId, [...new Set(rows.map((r) => r.projectId))]),
          inArray(
            runChangeRequests.runId,
            rows.map((r) => r.id),
          ),
        ),
      )
      .orderBy(runChangeRequests.createdAt, runChangeRequests.ref);
    for (const { runId, ref, url } of found) out.set(runId, [...(out.get(runId) ?? []), { ref, url }]);
    return out;
  }

  private async dto(tx: Tx, row: RunRow): Promise<RunDto> {
    const agent = row.agentId === null ? undefined : (await this.agentsFor(tx, [row])).get(row.agentId);
    const limits = (await this.limitsFor(tx, [row])).get(row.projectId);
    const position = (await this.queuePositionsFor(tx, [row])).get(row.id) ?? null;
    const activity = (await this.activitySummariesFor(tx, [row])).get(row.id) ?? null;
    const created = (await this.changeRequestsFor(tx, [row])).get(row.id) ?? [];
    const usage = (await usageFor(tx, [row.id])).get(row.id) ?? null;
    return this.toDto(row, agent, limits, usage, position, activity, created);
  }

  /**
   * The activity read of one run: its items by kind, the capabilities and the counter. The state row and every item
   * are read by run and project, so a row written under another project never shows. No state row (a legacy run, or
   * one that reported nothing) gives empty lists, every capability `unknown` and rev 0.
   */
  async readActivity(tx: Tx, runId: string, projectId: string): Promise<AgentActivity> {
    const state = (
      await tx
        .select()
        .from(runActivityState)
        .where(and(eq(runActivityState.runId, runId), eq(runActivityState.projectId, projectId)))
        .limit(1)
    )[0];
    if (!state) return emptyActivity();
    const items = await tx
      .select()
      .from(runActivity)
      .where(and(eq(runActivity.runId, runId), eq(runActivity.projectId, projectId)))
      .orderBy(asc(runActivity.rev), asc(runActivity.itemId));
    const status = (
      await tx
        .select({ status: runs.status })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)))
        .limit(1)
    )[0]?.status;
    return buildActivity(state, items, status ?? 'unknown');
  }

  /**
   * One batched read for a set of runs (two queries, whatever the count): each run's activity as the list, detail
   * and project stream carry it, with its rev. Both queries filter by run and project. A run with no state row, or one
   * whose every capability is `unknown` at rev 0, reported nothing: `null` activity and rev 0.
   */
  async activityFieldsFor(
    tx: Tx,
    rows: Pick<RunRow, 'id' | 'projectId' | 'status'>[],
  ): Promise<Map<string, { activity: RunActivitySummary | null; activityRev: number }>> {
    const out = new Map<string, { activity: RunActivitySummary | null; activityRev: number }>();
    const reads = await this.activityReadsFor(tx, rows);
    for (const r of rows) {
      const read = reads.get(r.id);
      out.set(
        r.id,
        read === undefined || !read.reported
          ? { activity: null, activityRev: 0 }
          : { activity: read.summary, activityRev: read.rev },
      );
    }
    return out;
  }

  /** The list and detail summary of each run that reported activity; a run with no state row has no entry. */
  private async activitySummariesFor(tx: Tx, rows: RunRow[]): Promise<Map<string, RunActivitySummary>> {
    const out = new Map<string, RunActivitySummary>();
    for (const [id, read] of await this.activityReadsFor(tx, rows)) out.set(id, read.summary);
    return out;
  }

  private async activityReadsFor(
    tx: Tx,
    rows: Pick<RunRow, 'id' | 'projectId' | 'status'>[],
  ): Promise<Map<string, { summary: RunActivitySummary; rev: number; reported: boolean }>> {
    const out = new Map<string, { summary: RunActivitySummary; rev: number; reported: boolean }>();
    if (rows.length === 0) return out;
    const ids = rows.map((r) => r.id);
    const projectIds = [...new Set(rows.map((r) => r.projectId))];
    const states = await tx
      .select()
      .from(runActivityState)
      .where(and(inArray(runActivityState.runId, ids), inArray(runActivityState.projectId, projectIds)));
    const items = await tx
      .select()
      .from(runActivity)
      .where(
        and(
          inArray(runActivity.runId, ids),
          inArray(runActivity.projectId, projectIds),
          // The summary needs only the running items (task, helper, background) and the focus and action lines.
          or(eq(runActivity.status, 'running'), inArray(runActivity.kind, ['focus', 'action'])),
        ),
      )
      .orderBy(asc(runActivity.rev), asc(runActivity.itemId));
    for (const r of rows) {
      const state = states.find((s) => s.runId === r.id && s.projectId === r.projectId);
      if (!state) continue;
      const own = items.filter((i) => i.runId === r.id && i.projectId === r.projectId);
      const a = buildActivity(state, own, r.status);
      out.set(r.id, {
        summary: {
          currentTask: a.currentTask,
          activeHelpers: [...a.subagents, ...a.background].filter((i) => i.status === 'running').length,
        },
        rev: a.rev,
        reported: Object.values(a.capabilities).some((c) => c !== 'unknown') || a.rev > 0,
      });
    }
    return out;
  }

  async getActivity(org: OrgContext, runId: string): Promise<AgentActivity> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const row = await this.loadRun(tx, runId);
      return this.readActivity(tx, row.id, row.projectId);
    });
  }

  /** Runs each ticket has had in the project, all statuses, by `sideKey`: one grouped query for the page's refs. */
  private async ticketRunCountsFor(
    tx: Tx,
    projectId: string,
    refs: string[],
    shared: boolean,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const unique = [...new Set(refs)];
    if (unique.length === 0) return out;
    const found = await tx
      .select({
        ref: runs.ticketRef,
        ticketSide: runs.ticketSide,
        ticketKind: runs.ticketKind,
        n: sql<number>`count(*)::int`,
      })
      .from(runs)
      .where(and(eq(runs.projectId, projectId), inArray(runs.ticketRef, unique)))
      .groupBy(runs.ticketRef, runs.ticketSide, runs.ticketKind);
    for (const f of found) {
      if (f.ref === null) continue;
      const key = sideKey(sideOfRun(f, shared), f.ref);
      out.set(key, (out.get(key) ?? 0) + f.n);
    }
    return out;
  }

  private async listItems(tx: Tx, projectId: string, rows: RunRow[]): Promise<RunListItem[]> {
    const ag = await this.agentsFor(tx, rows);
    const limits = await this.limitsFor(tx, rows);
    const links = await newestLinks(
      tx,
      projectId,
      ticketRefsOf(rows.filter((r) => r.ticketKind === 'pr')),
      ticketRefsOf(rows.filter((r) => r.ticketKind !== 'pr')),
    );
    const linkedRefs = links.flatMap((l) => [l.ref, ...l.refs]);
    const project = {
      shared: limits.get(projectId)?.sharedConnection ?? false,
      boardIsRepository: limits.get(projectId)?.boardIsRepository ?? false,
    };
    const counts = await this.ticketRunCountsFor(tx, projectId, [...ticketRefsOf(rows), ...linkedRefs], project.shared);
    const snapshots = await newestSnapshots(tx, projectId, linkedRefs, project.shared);
    const linked = assembleLinkedTickets(rows, links, counts, snapshots, project);
    const usage = await usageFor(
      tx,
      rows.map((r) => r.id),
    );
    const positions = await this.queuePositionsFor(tx, rows);
    const activities = await this.activitySummariesFor(tx, rows);
    const created = await this.changeRequestsFor(tx, rows);
    return rows.map((r) =>
      this.toListItem(
        r,
        r.agentId === null ? undefined : ag.get(r.agentId),
        limits.get(r.projectId),
        (r.ticketRef === null ? undefined : counts.get(sideKey(sideOfRun(r, project.shared), r.ticketRef))) ?? 1,
        usage.get(r.id) ?? null,
        positions.get(r.id) ?? null,
        activities.get(r.id) ?? null,
        linked.get(r.id) ?? [],
        created.get(r.id) ?? [],
      ),
    );
  }

  /** The status condition of a run list filter; `all` and no filter have none. */
  private statusIn(filter: RunListFilter | undefined): SQL | undefined {
    switch (filter) {
      case 'needs_you':
        return inArray(runs.status, ['idle', 'paused']);
      case 'active':
        return inArray(runs.status, [...ACTIVE_RUN_STATUSES]);
      case 'queued':
        return eq(runs.status, 'queued');
      case 'ended':
        return inArray(runs.status, [...FINAL_RUN_STATUSES]);
      default:
        return undefined;
    }
  }

  private async requireProject(tx: Tx, projectId: string): Promise<void> {
    const p = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!p[0]) throw new NotFoundException('Project not found');
  }

  private async loadRun(tx: Tx, runId: string): Promise<RunRow> {
    const row = (await tx.select().from(runs).where(eq(runs.id, runId)).limit(1))[0];
    if (!row) throw new NotFoundException('Run not found');
    return row;
  }

  async list(org: OrgContext, projectId: string, q: RunListQuery): Promise<RunListResponse> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await this.requireProject(tx, projectId);
      const where = and(
        eq(runs.projectId, projectId),
        this.statusIn(q.filter),
        q.ticket === undefined ? undefined : eq(runs.ticketRef, q.ticket),
        runSearchCondition(projectId, q.q, await this.isSharedConnection(tx, projectId)),
      );
      const { limit, offset } = pageWindow(q);
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(runs)
        .where(where);
      const rows = await tx
        .select()
        .from(runs)
        .where(where)
        .orderBy(desc(runs.queuedAt), asc(runs.id))
        .limit(limit)
        .offset(offset);
      return toPage(await this.listItems(tx, projectId, rows), counted?.total ?? 0, q);
    });
  }

  /** The Run list's numbers in one transaction: chip counts, today's runs, the idle run and the next queued number. */
  async stats(org: OrgContext, projectId: string, since: string): Promise<RunStatsDto> {
    const sinceDate = new Date(since);
    // Start the gate read now and await it after the transaction: it can take seconds to answer, so it overlaps the
    // database work and no connection waits on it. read() never throws.
    const totalsRead = this.gate.read();
    const result = await withOrg(this.db, org.orgId, async (tx) => {
      await this.requireProject(tx, projectId);
      const inStatuses = (statuses: readonly string[]) =>
        sql`${runs.status} in (${sql.join(
          statuses.map((x) => sql`${x}`),
          sql`, `,
        )})`;
      const [c] = await tx
        .select({
          needsYou: sql<number>`(count(*) filter (where ${inStatuses(['idle', 'paused'])}))::int`,
          active: sql<number>`(count(*) filter (where ${inStatuses(ACTIVE_RUN_STATUSES)}))::int`,
          queued: sql<number>`(count(*) filter (where ${runs.status} = 'queued'))::int`,
          ended: sql<number>`(count(*) filter (where ${inStatuses(FINAL_RUN_STATUSES)}))::int`,
          all: sql<number>`count(*)::int`,
          todayTotal: sql<number>`(count(*) filter (where ${runs.queuedAt} >= ${sinceDate}))::int`,
          todayFailed: sql<number>`(count(*) filter (where ${runs.queuedAt} >= ${sinceDate} and ${runs.status} = 'failed'))::int`,
        })
        .from(runs)
        .where(eq(runs.projectId, projectId));
      const [ign] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(inboundEvents)
        .where(and(eq(inboundEvents.projectId, projectId), sql`starts_with(${inboundEvents.outcome}, 'ignored_')`));
      const idleRow = (
        await tx
          .select()
          .from(runs)
          .where(and(eq(runs.projectId, projectId), eq(runs.status, 'idle')))
          .orderBy(desc(runs.queuedAt), asc(runs.id))
          .limit(1)
      )[0];
      const queuedRow = (
        await tx
          .select({ number: runs.number })
          .from(runs)
          .where(and(eq(runs.projectId, projectId), eq(runs.status, 'queued')))
          .orderBy(asc(runs.queuedAt), desc(runs.id))
          .limit(1)
      )[0];
      const idleRun = idleRow ? ((await this.listItems(tx, projectId, [idleRow]))[0] ?? null) : null;
      return {
        counts: {
          needs_you: c?.needsYou ?? 0,
          active: c?.active ?? 0,
          queued: c?.queued ?? 0,
          ended: c?.ended ?? 0,
          all: c?.all ?? 0,
          ignored: ign?.n ?? 0,
        },
        today: { total: c?.todayTotal ?? 0, failed: c?.todayFailed ?? 0 },
        idleRun,
        nextQueuedNumber: queuedRow?.number ?? null,
        capacityInputs: await this.capacityInputs(tx, org.orgId, projectId),
      };
    });
    const { capacityInputs, ...rest } = result;
    return { ...rest, capacity: this.capacityOf(capacityInputs, await totalsRead, org.orgId) };
  }

  /** What the transaction reads for the capacity line: the project's and org's maximums, what runs hold and the spawners; the gate's totals join later. */
  private async capacityInputs(tx: Tx, orgId: string, projectId: string): Promise<CapacityInputs> {
    const limits = await loadLimits(tx, orgId, [projectId]);
    const pod = runPodConfigFrom(this.config);
    const reserve = (size: { cpuMillicores: number; memoryMiB: number } | null) =>
      runPodReservation({ runnerSize: size, pod });
    const sums = await tx
      .select({
        projectId: runs.projectId,
        cpu: sql<number>`coalesce(sum(${runs.reservedCpuMillicores}), 0)::int`,
        memory: sql<number>`coalesce(sum(${runs.reservedMemoryMib}), 0)::int`,
      })
      .from(runs)
      .where(eq(runs.orgId, orgId))
      .groupBy(runs.projectId);
    // A live run from before the reserved columns holds what its runner size (or the default pod) would have reserved.
    const unreserved = await tx
      .select({ projectId: runs.projectId, size: runs.runnerSize })
      .from(runs)
      .where(
        and(eq(runs.orgId, orgId), inArray(runs.status, [...ACTIVE_RUN_STATUSES]), isNull(runs.reservedCpuMillicores)),
      );
    const orgUsed = { cpuMillicores: 0, memoryMiB: 0 };
    const used = { cpuMillicores: 0, memoryMiB: 0 };
    const hold = (projectOf: string, v: { cpuMillicores: number; memoryMiB: number }) => {
      orgUsed.cpuMillicores += v.cpuMillicores;
      orgUsed.memoryMiB += v.memoryMiB;
      if (projectOf === projectId) {
        used.cpuMillicores += v.cpuMillicores;
        used.memoryMiB += v.memoryMiB;
      }
    };
    for (const s of sums) hold(s.projectId, { cpuMillicores: s.cpu, memoryMiB: s.memory });
    for (const r of unreserved) hold(r.projectId, reserve(r.size));
    const sizes = await tx
      .select({ id: runners.id, size: runners.size, isDefault: runners.isDefault })
      .from(runners)
      .where(eq(runners.projectId, projectId));
    const sizeOfRunner = new Map(sizes.map((r) => [r.id, r.size] as const));
    const defaultSize = sizes.find((r) => r.isDefault)?.size ?? null;
    const spawners = await tx
      .select({ id: rules.id, name: rules.name, triggerConfig: rules.triggerConfig, runnerId: rules.runnerId })
      .from(rules)
      .where(and(eq(rules.projectId, projectId), eq(rules.enabled, true)))
      .orderBy(asc(rules.createdAt), asc(rules.id));
    return {
      projectMax: effectiveProjectNode({
        project: limits.byProject.get(projectId) ?? null,
        org: limits.org,
        reserved: { cpuMillicores: 0, memoryMiB: 0 },
      }).maximum,
      orgMax: { cpuMillicores: limits.org.cpu.maximum, memoryMiB: limits.org.memory.maximum },
      poolMax: poolFromConfig(this.config),
      used,
      orgUsedFromRuns: orgUsed,
      spawners: spawners.map((r) => ({
        id: r.id,
        // A row written before the name backfill reads as its command.
        name: r.name ?? (r.triggerConfig !== null && 'command' in r.triggerConfig ? r.triggerConfig.command : ''),
        runner: reserve(r.runnerId === null ? defaultSize : (sizeOfRunner.get(r.runnerId) ?? defaultSize)),
      })),
    };
  }

  /** The project's CPU and RAM against the lower of its project and org maximums, and the runs each enabled spawner could still start at its runner's size, once the gate's totals are in (null when it did not answer). */
  private capacityOf(inputs: CapacityInputs, totals: GateTotals | null, orgId: string): RunStatsDto['capacity'] {
    const { orgUsedFromRuns, ...rest } = inputs;
    const c = runCapacity({
      ...rest,
      // The gate also counts setup-test leases; the run rows are the fallback when it does not answer.
      orgUsed: totals === null ? orgUsedFromRuns : (totals.byOrg[orgId] ?? { cpuMillicores: 0, memoryMiB: 0 }),
      poolUsed: totals?.poolReserved ?? null,
    });
    return {
      cpuMillicores: { used: c.used.cpuMillicores, total: c.total.cpuMillicores },
      memoryMiB: { used: c.used.memoryMiB, total: c.total.memoryMiB },
      free: c.free,
    };
  }

  async byNumber(org: OrgContext, projectId: string, number: number): Promise<RunDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await this.requireProject(tx, projectId);
      const row = (
        await tx
          .select()
          .from(runs)
          .where(and(eq(runs.projectId, projectId), eq(runs.number, number)))
          .limit(1)
      )[0];
      if (!row) throw new NotFoundException('Run not found');
      return this.dto(tx, row);
    });
  }

  async get(org: OrgContext, runId: string): Promise<RunDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const row = await this.loadRun(tx, runId);
      return this.dto(tx, row);
    });
  }

  /** The sites the run's gateway refused, first blocked first; new ones arrive at the end, so no page shifts. */
  async blockedSites(org: OrgContext, runId: string, q: PageQuery): Promise<Page<BlockedSite>> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const run = await this.loadRun(tx, runId);
      const where = and(eq(runBlockedSites.runId, run.id), eq(runBlockedSites.projectId, run.projectId));
      const { limit, offset } = pageWindow(q);
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(runBlockedSites)
        .where(where);
      const rows = await tx
        .select({ host: runBlockedSites.host, kind: runBlockedSites.kind, profileKinds: runBlockedSites.profileKinds })
        .from(runBlockedSites)
        .where(where)
        .orderBy(asc(runBlockedSites.firstBlockedAt), asc(runBlockedSites.host))
        .limit(limit)
        .offset(offset);
      const sites = rows.map(({ profileKinds, ...site }) => ({ ...site, profiles: blockedSiteProfiles(profileKinds) }));
      return toPage(sites, counted?.total ?? 0, q);
    });
  }

  async log(org: OrgContext, runId: string): Promise<RunLogResponse> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await this.loadRun(tx, runId);
      const rows = await tx
        .select()
        .from(runEvents)
        .where(eq(runEvents.runId, runId))
        .orderBy(desc(runEvents.seq))
        .limit(LOG_CAP);
      rows.reverse();
      return {
        items: rows.map((e) => ({
          seq: e.seq,
          ts: e.ts.toISOString(),
          type: z.enum(['lifecycle', 'status', 'scrollback', 'comment']).parse(e.type),
          payload: e.payload,
        })),
      };
    });
  }

  /**
   * One thread of the saved transcript: the main one, or with `parent` that of the subagent the call started. Newest page
   * first by `seq desc` and returned oldest first; `nextBefore` pages further back.
   */
  async transcript(org: OrgContext, runId: string, q: RunTranscriptQuery): Promise<RunTranscriptResponse> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await this.loadRun(tx, runId);
      const thread = and(
        eq(runTranscriptEntries.runId, runId),
        q.parent === undefined
          ? isNull(runTranscriptEntries.parentCallId)
          : eq(runTranscriptEntries.parentCallId, q.parent),
      );
      const rows = await tx
        .select()
        .from(runTranscriptEntries)
        .where(q.before === undefined ? thread : and(thread, lt(runTranscriptEntries.seq, q.before)))
        .orderBy(desc(runTranscriptEntries.seq))
        .limit(q.limit + 1);
      const more = rows.length > q.limit;
      if (more) rows.pop();
      const nextBefore = more ? (rows.at(-1)?.seq ?? null) : null;
      rows.reverse();
      const calls = [...new Set(rows.flatMap((e) => (e.kind === 'tool' && e.callId !== null ? [e.callId] : [])))];
      const subagents = new Map(
        calls.length === 0
          ? []
          : (
              await tx
                .select({ call: runTranscriptEntries.parentCallId, n: sql<number>`count(*)::int` })
                .from(runTranscriptEntries)
                .where(
                  and(
                    eq(runTranscriptEntries.runId, runId),
                    inArray(runTranscriptEntries.parentCallId, calls),
                    // A result is shown as part of its call.
                    ne(runTranscriptEntries.kind, 'result'),
                  ),
                )
                .groupBy(runTranscriptEntries.parentCallId)
            ).map((r) => [r.call, r.n] as const),
      );
      return {
        items: rows.map((e) => ({
          seq: e.seq,
          at: e.at.toISOString(),
          kind: TranscriptKind.parse(e.kind),
          tool: e.tool,
          text: e.text,
          truncated: e.truncated,
          callId: e.callId,
          failed: e.failed,
          format: TranscriptFormat.nullable().parse(e.format),
          moreLines: e.moreLines,
          note: e.note,
          subagentEntries: e.kind === 'tool' ? (subagents.get(e.callId) ?? 0) : 0,
        })),
        nextBefore,
      };
    });
  }

  /**
   * Cancel is a signal to the run's workflow; the API never writes runs.status. A queued run whose workflow has not
   * been started yet (outbox not swept) gets signalWithStart, so the workflow itself performs the cancellation.
   */
  async cancel(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (run.reopenedAt !== null) throw new ConflictException(REOPENED_ONLY_CLOSE);
    if (isFinal(run.status)) throw new ConflictException(`Run already ${run.status}`);
    const workflowId = runWorkflowId(run.id);
    if (run.status === 'queued' && run.workflowId === null) {
      await this.temporal.workflow.signalWithStart(WORKFLOW.run, {
        taskQueue: TASK_QUEUE,
        workflowId,
        args: [{ orgId: run.orgId, runId: run.id }],
        signal: SIGNAL.cancel,
        signalArgs: [],
      });
      return;
    }
    await this.signal(workflowId, SIGNAL.cancel);
  }

  /**
   * Stop session is a workflow update too: the workflow's validator decides and its answer is what the caller gets. The
   * DB status and `sessionEndingAt` are only a cheap pre-check. The run stays live until the workflow parks it.
   */
  async stop(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (run.reopenedAt !== null) throw new ConflictException(REOPENED_ONLY_CLOSE);
    if (run.sessionEndingAt !== null) throw new ConflictException('The session is already ending');
    if (!(STOPPABLE_RUN_STATUSES as readonly string[]).includes(run.status))
      throw new ConflictException('Only a live session can be stopped');
    try {
      await this.temporal.workflow.getHandle(runWorkflowId(run.id)).executeUpdate(UPDATE.stopSession);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'NotStoppable'
      )
        throw new ConflictException(err.cause.message);
      // The server fails an accepted update when the workflow completes before the handler returns.
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'AcceptedUpdateCompletedWorkflow'
      )
        throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  /**
   * Keep session is a workflow update: the workflow's validator decides (two presses in a row, runs from before the
   * feature). The DB status and `sessionEndingAt` are only a cheap pre-check.
   */
  async extendSession(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (run.sessionEndingAt !== null) throw new ConflictException('The session is already ending');
    if (run.status !== 'idle' && run.status !== 'done')
      throw new ConflictException('Only a waiting or done run can be kept');
    try {
      await this.temporal.workflow.getHandle(runWorkflowId(run.id)).executeUpdate(UPDATE.keepSession);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'NotKeepable'
      )
        throw new ConflictException(err.cause.message);
      // The server fails an accepted update when the workflow completes before the handler returns.
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'AcceptedUpdateCompletedWorkflow'
      )
        throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  /**
   * Finish is a workflow update: the workflow's own validator decides, and its answer is what the caller gets. The DB
   * status is only a cheap pre-check; the workflow phase is authoritative.
   */
  async finish(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (run.reopenedAt !== null) throw new ConflictException(REOPENED_ONLY_CLOSE);
    if (!(FINISHABLE_RUN_STATUSES as readonly string[]).includes(run.status))
      throw new ConflictException(`Only a run that needs you or is done can be finished (status is ${run.status})`);
    try {
      await this.temporal.workflow.getHandle(runWorkflowId(run.id)).executeUpdate(UPDATE.finishRun);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'NotFinishable'
      )
        throw new ConflictException(err.cause.message);
      // The server fails an accepted update when the workflow completes before the handler returns.
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'AcceptedUpdateCompletedWorkflow'
      )
        throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  /**
   * Close session ends a reopened session: the workflow ends the pod and the run returns to succeeded with its disk kept
   * for a fresh keep time (ADR 0108). It is the same workflow update as Finish; the run row says which one applies, so
   * only a reopened run can be closed and a reopened run cannot be finished.
   */
  async closeSession(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (run.reopenedAt === null) throw new ConflictException('Only a reopened session can be closed');
    try {
      await this.temporal.workflow.getHandle(runWorkflowId(run.id)).executeUpdate(UPDATE.finishRun);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'NotFinishable'
      )
        throw new ConflictException(err.cause.message);
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'AcceptedUpdateCompletedWorkflow'
      )
        throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  /**
   * A started run resumes only on the repository it started in (BR-10): refused when the project's repository switched
   * or was disconnected. A run that never started has no stamp and no check. The worker checks again before any token.
   */
  private async requireSameRepository(org: OrgContext, run: RunRow): Promise<void> {
    if (run.codeConnectionId === null || run.repoPath === null) return;
    const [project] = await withOrg(this.db, org.orgId, (tx) =>
      tx
        .select({ codeConnectionId: projects.codeConnectionId, repoPath: projects.repoPath })
        .from(projects)
        .where(eq(projects.id, run.projectId))
        .limit(1),
    );
    if (project?.codeConnectionId === run.codeConnectionId && project.repoPath === run.repoPath) return;
    throw new ConflictException("this run's repository is no longer the project's");
  }

  /**
   * Resume is a workflow update that is accepted at once (the pod starts afterwards). The DB status and the agent row
   * are cheap pre-checks; the workflow's own validator decides, so a second press while resuming is a 409.
   */
  async resume(org: OrgContext, runId: string): Promise<void> {
    const run = await withOrg(this.db, org.orgId, (tx) => this.loadRun(tx, runId));
    if (
      !canResume(
        {
          status: RunStatus.parse(run.status),
          sessionExpiresAt: run.sessionExpiresAt?.toISOString() ?? null,
          sessionEndingAt: run.sessionEndingAt?.toISOString() ?? null,
          reopenedAt: run.reopenedAt?.toISOString() ?? null,
        },
        new Date(),
      )
    )
      throw new ConflictException('Only a paused run, or a finished run whose session is still kept, can be resumed');
    await this.requireSameRepository(org, run);
    const agentId = run.agentId;
    const agent =
      agentId === null
        ? undefined
        : (
            await withOrg(this.db, org.orgId, (tx) =>
              tx
                .select({ credentialSecretName: agents.credentialSecretName, provider: agents.provider })
                .from(agents)
                .where(eq(agents.id, agentId))
                .limit(1),
            )
          )[0];
    // A kind whose capability row says the credential is optional (OpenCode) resumes without one.
    // Resume is never gated by availability: a disabled plugin's package is still installed (BR-17).
    const credentialOptional =
      agent !== undefined && this.registry.get(agent.provider)?.manifest.capabilities.credentialOptional === true;
    if (!agent || (agent.credentialSecretName === null && !credentialOptional))
      throw new ConflictException('This project has no agent credential, so the run cannot be resumed');
    try {
      await this.temporal.workflow.getHandle(runWorkflowId(run.id)).executeUpdate(UPDATE.resumeRun);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'NotResumable'
      )
        throw new ConflictException(err.cause.message);
      if (
        err instanceof WorkflowUpdateFailedError &&
        err.cause instanceof ApplicationFailure &&
        err.cause.type === 'AcceptedUpdateCompletedWorkflow'
      )
        throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  private async signal(workflowId: string, name: string): Promise<void> {
    try {
      await this.temporal.workflow.getHandle(workflowId).signal(name);
    } catch (err) {
      // The run changed state under us (its workflow completed): report it as a conflict, not a server error.
      if (err instanceof WorkflowNotFoundError) throw new ConflictException('Run is no longer active');
      throw err;
    }
  }

  async ignored(org: OrgContext, projectId: string, q: PageQuery): Promise<Page<IgnoredEventDto>> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await this.requireProject(tx, projectId);
      const where = and(eq(inboundEvents.projectId, projectId), sql`starts_with(${inboundEvents.outcome}, 'ignored_')`);
      const { limit, offset } = pageWindow(q);
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(inboundEvents)
        .where(where);
      const rows = await tx
        .select({
          event: inboundEvents,
          triggerId: pendingTriggers.id,
          triggerStatus: pendingTriggers.status,
          triggerReason: pendingTriggers.reason,
        })
        .from(inboundEvents)
        .leftJoin(
          pendingTriggers,
          and(
            eq(pendingTriggers.inboundEventId, inboundEvents.id),
            eq(pendingTriggers.projectId, inboundEvents.projectId),
          ),
        )
        .where(where)
        .orderBy(desc(inboundEvents.receivedAt), asc(inboundEvents.id))
        .limit(limit)
        .offset(offset);
      const items = rows.map(({ event: r, triggerId, triggerStatus, triggerReason }) => ({
        id: r.id,
        receivedAt: r.receivedAt.toISOString(),
        ticketRef: r.ticketRef,
        // inbound_events does not store the ticket kind.
        ticketKind: null,
        command: r.command,
        author: r.author,
        outcome: r.outcome,
        detail: r.detail,
        // Only a command refused for want of a claiming run can be adopted.
        pendingTriggerId:
          triggerStatus === 'refused' && triggerReason === 'ignored_owner_unlinked' ? (triggerId ?? null) : null,
      }));
      return toPage(items, counted?.total ?? 0, q);
    });
  }
}
