import { and, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import type { Ticket, TicketEvent, TicketKind } from '@agentdesk/plugin-sdk';
import {
  agents,
  connections,
  inboundEvents,
  organization,
  pendingTriggers,
  projects,
  resolveProjects,
  rules,
  runs,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import {
  parseTriggerConfig,
  runTriggerConfigColumns,
  type ProviderId,
  type RunReply,
  type TicketSide,
} from '@agentdesk/contracts';
import type { Clock } from '../clock';
import type { RunPodConfig } from '../kube/job-spec';
import { effectiveRunnerSize, intakeRunner } from '../runners/resolve';
import { isDeskAuthor } from '../router/desk-author';
import { parseCommand } from '../router/parse-command';
import { parseReply } from '../router/parse-reply';
import { routeReply } from './route-reply';
import { commentSide, runsOfSide } from './comment-side';
import type { DeliverReply } from './deliver-reply';
import { isAuthorizedAuthor, routeEvent, type OwnerCheck, type RuleRow } from '../router/route-event';
import { ConnectionUnavailableError } from '../providers/errors';
import type { HostConnectionRow, PluginHost } from '../providers/host';
import { connectionHealth } from '../providers/to-dto';
import { normalizeLinkedRefs } from '../providers/linked-refs';
import { resolveRunOwner, runOwnerLogFields } from '../access/run-owner';
import { isUniqueViolation } from './pg-errors';
import { loadPromptTemplate } from '../prompt-template-store';
import type { IntakeLogger } from './start-run';
import { PENDING_TRIGGER_HOLD_SECONDS, resolvePendingTrigger, type PendingTriggerRef } from './pending-trigger';

export type IntakeChannel = 'webhook' | 'poll';

/** A plugin's ticket event, with the provider it came from and the side of the project it was seen on. */
export type IntakeTicketEvent = TicketEvent & { provider: ProviderId; side: TicketSide };

/** What the routing tail and the notice read from the intake's dependencies. */
export type RouteDeps = Pick<IntakeDeps, 'host' | 'botLogin' | 'pod' | 'log' | 'ticketTimeoutMs'>;

export interface IntakeDeps {
  db: Db;
  /** Binds a project's board and code connections to their plugins. */
  host: PluginHost;
  /** Called after the run row is committed. Must not throw for ordinary Temporal failures (see startRunWorkflow). */
  startRun: (orgId: string, runId: string) => Promise<void>;
  /** Called after the transaction commits, with a `/reply` that may answer a waiting run. Failures come back as a result. */
  deliverReply: DeliverReply;
  clock: Clock;
  /** Login the desk comments as; its own comments may trigger chains. */
  botLogin: string;
  log?: IntakeLogger;
  /** Bound on one board ticket fetch (default 5 s); a timeout counts as "ticket unavailable". */
  ticketTimeoutMs?: number;
  /** The run pod limits (`RUN_POD_*`): a run on no runner size is recorded with the size these give it. */
  pod: RunPodConfig;
}

/**
 * Posted on the ticket when a bot-authored trigger cannot be given an owner. Fixed text: no ticket, comment, command or
 * author text, and its first line is not a command, so it can never start a run when it comes back as a comment.
 */
export const OWNER_UNDETECTED_NOTICE =
  "Agent Desk did not start this command: it could not work out which person's run posted the comment, so there is no owner to start it as. Post the command again yourself to start it.";

/**
 * Posted on the ticket when a `/reply` is refused because a person typed into the waiting run. Fixed text, never the reply,
 * and its first line is not a command.
 */
export const REPLY_TYPED_NOTICE =
  "Agent Desk could not resume the run from your reply: a person has typed in the run's terminal since the agent started waiting. The run did not take the reply and is still waiting.\n\nAnswer in the run's terminal, or try `/reply` again later.";

/** Where to post `OWNER_UNDETECTED_NOTICE`, decided inside the intake transaction and posted after it commits. */
export interface OwnerNotice {
  side: TicketSide;
  project: ProjectContext;
  ticketRef: string;
  /** A repository issue takes its notice through the plugin's board part, a change request through its code part. */
  ticketKind?: TicketKind | undefined;
}

/** A project's paths and its two connections, read in the intake transaction. */
export interface ProjectContext {
  /** Trigger mode of the board side and of the code side. */
  triggerMode: string;
  codeTriggerMode: string;
  repoPath: string;
  /** Where tickets live on the board connection; a project that has none of its own uses its repository path. */
  boardPath: string;
  defaultBranch: string | null;
  maxRunsPerTicket: number;
  /** Null for a repository-only project: it takes pull request commands on the code side and no board events. */
  board: HostConnectionRow | null;
  code: HostConnectionRow;
}

export async function loadProjectContext(tx: Tx, projectId: string): Promise<ProjectContext | undefined> {
  const [proj] = await tx
    .select({
      triggerMode: projects.triggerMode,
      codeTriggerMode: projects.codeTriggerMode,
      repoPath: projects.repoPath,
      boardPath: projects.boardPath,
      defaultBranch: projects.defaultBranch,
      maxRunsPerTicket: projects.maxRunsPerTicket,
      boardConnectionId: projects.boardConnectionId,
      codeConnectionId: projects.codeConnectionId,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  // No repository means the project takes no events (see `takesEvent`); a missing board only drops board events.
  if (!proj || proj.codeConnectionId === null) return undefined;
  const rows = await tx
    .select()
    .from(connections)
    .where(
      inArray(
        connections.id,
        proj.boardConnectionId === null ? [proj.codeConnectionId] : [proj.boardConnectionId, proj.codeConnectionId],
      ),
    );
  const toRow = (id: string): HostConnectionRow | undefined => {
    const c = rows.find((r) => r.id === id);
    return (
      c && {
        id: c.id,
        orgId: c.orgId,
        provider: c.provider,
        externalId: c.externalId,
        config: c.config,
        status: c.status,
        capabilities: c.capabilities,
      }
    );
  };
  const board = proj.boardConnectionId === null ? null : (toRow(proj.boardConnectionId) ?? null);
  const code = toRow(proj.codeConnectionId);
  if (!code) return undefined;
  return {
    triggerMode: proj.triggerMode,
    codeTriggerMode: proj.codeTriggerMode,
    repoPath: proj.repoPath,
    boardPath: proj.boardPath === '' ? proj.repoPath : proj.boardPath,
    defaultBranch: proj.defaultBranch,
    maxRunsPerTicket: proj.maxRunsPerTicket,
    board,
    code,
  };
}

/** Why a project cannot take events right now (a connection needs reconnecting or its plugin is gone), else null. */
export function connectionProblem(
  host: PluginHost,
  p: ProjectContext,
  side: TicketSide,
): 'needs_reconnect' | 'unavailable' | null {
  // A code-side event depends on the code connection only; a board-side event on both (BR-46).
  const rows = side === 'code' || p.board === null ? [p.code] : [p.board, p.code];
  const health = rows.map((c) => connectionHealth(c, host.registry));
  if (health.includes('needs_reconnect')) return 'needs_reconnect';
  return health.includes('unavailable') ? 'unavailable' : null;
}

/**
 * Whether the repository's plugin reads and comments issues for this org: they go through its board part, so its board
 * capability must be on and available, as `bind` sees it. Asked only for an event that may be a repository issue (true
 * otherwise). Call it outside any transaction: it takes pool connections of its own.
 */
export async function repositoryReadsIssues(
  deps: Pick<IntakeDeps, 'db' | 'host'>,
  event: { side: TicketSide; ticketKind?: TicketKind | undefined },
  target: { orgId: string; projectId: string },
): Promise<boolean> {
  if (event.side !== 'code' || event.ticketKind === 'pr') return true;
  const proj = await withOrg(deps.db, target.orgId, (tx) => loadProjectContext(tx, target.projectId));
  if (!proj) return true;
  const { provider } = await deps.host.bind(proj.code, { credential: false });
  return provider?.capabilities.board === true && provider.runtime().board !== undefined;
}

const NO_ISSUES_DETAIL = "the repository's plugin cannot read issues";

/**
 * The ticket (board side), change request or repository issue (code side) through the connection of the event's side.
 */
export async function fetchBySide(
  deps: Pick<IntakeDeps, 'host'>,
  p: ProjectContext,
  side: TicketSide,
  ref: string,
  kind?: TicketKind,
): Promise<Ticket> {
  if (side === 'board') {
    // A board event on a project with no board is dropped before any fetch (`takesEvent`).
    if (!p.board) throw new Error('the project has no board connection');
    const bound = await deps.host.bind(p.board);
    return bound.board().getTicket({ boardPath: p.boardPath, ref });
  }
  const bound = await deps.host.bind(p.code);
  if (kind === 'issue') return bound.board().getTicket({ boardPath: p.repoPath, ref });
  return bound.code().getChangeRequest({ repoPath: p.repoPath, ref });
}

/** A reply to hand to the run's workflow once the intake transaction has committed. */
interface PendingReply {
  inboundId: string;
  reply: RunReply;
  /** Where a refusal is told. */
  notice: OwnerNotice;
}

type Routed = IntakeResult & { notice?: OwnerNotice; delivery?: PendingReply; resolve?: PendingTriggerRef };

export interface IntakeResult {
  /** `run_created`, `duplicate`, `duplicate_comment`, `ignored_*`. */
  outcome: string;
  runId?: string;
}

const FINAL_STATUSES = ['succeeded', 'failed', 'cancelled', 'timed_out'];
/** Unique constraint on runs (project_id, trigger_comment_id). */
const RUN_COMMENT_UNIQUE = 'runs_project_trigger_comment_key';
/** Outcome of a webhook delivery to a side whose trigger mode is polling. */
export const IGNORED_SIDE_POLLING = 'ignored_side_polling';
/** The outcome of a comment for a side with no automatic trigger, on either channel. */
export const IGNORED_SIDE_NO_TRIGGER = 'ignored_side_no_trigger';

const NO_TRIGGER_DETAIL = 'side has no automatic trigger';
const sideModeOf = (proj: ProjectContext, side: TicketSide) =>
  side === 'code' ? proj.codeTriggerMode : proj.triggerMode;

const MAX_COMMAND_COLUMN = 100;
export const TICKET_TIMEOUT_MS = 5000;

/** The board did not answer a ticket fetch in time. */
export class TicketFetchTimeoutError extends Error {
  override readonly name = 'TicketFetchTimeoutError';
  constructor() {
    super('ticket fetch timed out');
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TicketFetchTimeoutError()), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** A ticket fetched before the routing transaction: the ticket, or the error the fetch failed with. */
type Prefetched = { ok: true; ticket: Ticket } | { ok: false; err: unknown };

/** The command column of an inbound row: the parsed command, else the (truncated) first line that failed to parse. */
function commandColumn(body: string): string | null {
  // A reply's first line is the answer itself: never store it (the text stays out of Postgres).
  if (parseReply(body) !== null) return 'reply';
  const parsed = parseCommand(body);
  if (parsed) return parsed.command;
  const first = (body.split(/\r|\n/, 1)[0] ?? '').trim();
  return first === '' ? null : first.slice(0, MAX_COMMAND_COLUMN);
}

/**
 * Steps 2-6 of control-plane design 6.1, shared by the webhook and polling channels.
 *
 * The projects are resolved first so each delivery row can carry its org: rows with a null org are insert-only for the
 * app role (never updatable, never readable), so an unresolvable delivery is inserted once with its final outcome and
 * a resolvable one is inserted as `received` and finalised inside the same org transaction that routes it.
 *
 * Orgs may share one installation (ADR-0106), so an event can match a project in several orgs. It is then handled once
 * per match, each in its own `withOrg` transaction, and the delivery is deduped per org on `(org_id, provider,
 * delivery_id)`: a replay is `duplicate` in every org that already recorded it. A project that fails does not stop the
 * others; its error is rethrown after all of them ran, so the sender retries and only the failed org does the work.
 * The result is the first `run_created`, else the first project's. `startRun` runs only after that org's transaction
 * commits.
 */
export async function processTicketEvent(
  deps: IntakeDeps,
  received: IntakeTicketEvent,
  channel: IntakeChannel,
  known?: { orgId: string; projectId: string },
  onlyOrgId?: string,
  onlyProjectId?: string,
): Promise<IntakeResult> {
  let event = received;
  // `onlyOrgId` is the per-connection webhook route: its secret proves one org's connection, so only that org's projects
  // may start runs even when other orgs share the installation (ADR-0106). `onlyProjectId` narrows it to the project
  // that owns the connection: a project uses only the connections it owns (ADR-0105).
  const resolveOn = async (side: TicketSide): Promise<{ orgId: string; projectId: string }[]> =>
    (await resolveProjects(deps.db, event.provider, event.externalId, event.path, side)).filter(
      (t) =>
        (onlyOrgId === undefined || t.orgId === onlyOrgId) &&
        (onlyProjectId === undefined || t.projectId === onlyProjectId),
    );
  let targets = (known ? [known] : await resolveOn(event.side)).map((target) => ({ target, event }));
  // A code host's plugin may report a comment of the repository on the board side (GitHub does). A project whose board
  // is elsewhere matches on its code side only, also while the repository is another project's board.
  if (!known && event.side === 'board' && event.ticketKind !== undefined) {
    const matched = new Set(targets.map((t) => t.target.projectId));
    const onCode = (await resolveOn('code')).filter((t) => !matched.has(t.projectId));
    if (onCode.length > 0) {
      const repositoryEvent: IntakeTicketEvent = { ...event, side: 'code' };
      // With no board match the whole delivery is the repository's.
      if (targets.length === 0) event = repositoryEvent;
      targets = [...targets, ...onCode.map((target) => ({ target, event: repositoryEvent }))];
    }
  }
  if (targets.length === 0) return recordUnknownProject(deps, event, channel);

  const results: IntakeResult[] = [];
  const failures: unknown[] = [];
  for (const { target, event: seen } of targets) {
    try {
      results.push(await processForProject(deps, await onItsSide(deps, seen, target), channel, target));
    } catch (err) {
      failures.push(err);
      deps.log?.warn(
        { deliveryId: event.deliveryId, projectId: target.projectId, err: err instanceof Error ? err.name : 'unknown' },
        'intake failed for one project',
      );
    }
  }
  if (failures.length > 0) throw failures[0];
  const result = results.find((r) => r.outcome === 'run_created') ?? results[0];
  if (!result) throw new Error('intake produced no result');
  return result;
}

/**
 * The event on the side of this project it belongs to, decided before the delivery is recorded, so the side's trigger
 * mode and the stored side agree.
 */
async function onItsSide(
  deps: IntakeDeps,
  event: IntakeTicketEvent,
  target: { orgId: string; projectId: string },
): Promise<IntakeTicketEvent> {
  const proj = await withOrg(deps.db, target.orgId, (tx) => loadProjectContext(tx, target.projectId));
  return proj ? { ...event, side: commentSide(event, proj) } : event;
}

async function processForProject(
  deps: IntakeDeps,
  event: IntakeTicketEvent,
  channel: IntakeChannel,
  target: { orgId: string; projectId: string },
): Promise<IntakeResult> {
  // A project with no repository, or a board event on a project with no board, records, fetches and posts nothing.
  if (!(await takesEvent(deps, event, target))) return { outcome: 'ignored_unknown_project' };
  const readsIssues = await repositoryReadsIssues(deps, event, target);
  const prefetched = await prefetchTicket(deps, event, channel, target, readsIssues);
  const routed = await withOrg(deps.db, target.orgId, (tx) =>
    routeInTx(deps, tx, event, channel, target, prefetched, readsIssues),
  );
  if (routed.notice) await postOwnerNotice(deps, routed.notice);
  // A redelivery of a held or refused comment: settle its pending trigger now the intake transaction has committed.
  if (routed.resolve) {
    try {
      await resolvePendingTrigger(deps, routed.resolve);
    } catch (err) {
      deps.log?.warn(
        { pendingTriggerId: routed.resolve.pendingTriggerId, err: err instanceof Error ? err.name : 'unknown' },
        'pending trigger resolve failed',
      );
    }
  }
  if (routed.delivery) return deliverPendingReply(deps, target, routed.delivery, routed.runId);
  const result: IntakeResult = {
    outcome: routed.outcome,
    ...(routed.runId !== undefined ? { runId: routed.runId } : {}),
  };
  if (result.outcome === 'run_created' && result.runId !== undefined) {
    await deps.startRun(target.orgId, result.runId);
  }
  return result;
}

/** False when the project has no code connection, or has no board and the event is a board event. Reads only. */
async function takesEvent(
  deps: IntakeDeps,
  event: { side: TicketSide },
  target: { orgId: string; projectId: string },
): Promise<boolean> {
  const [proj] = await withOrg(deps.db, target.orgId, (tx) =>
    tx
      .select({ code: projects.codeConnectionId, board: projects.boardConnectionId })
      .from(projects)
      .where(eq(projects.id, target.projectId))
      .limit(1),
  );
  // A project that no longer exists keeps its recorded `ignored_unknown_project` decision in the routing transaction.
  if (!proj) return true;
  // No repository: nothing starts. No board: board events are dropped, pull request commands on the code side go on.
  return proj.code !== null && (event.side === 'code' || proj.board !== null);
}

const REPLY_OUTCOME = {
  delivered: 'reply_delivered',
  not_waiting: 'ignored_reply_not_waiting',
  typed_into: 'ignored_reply_not_waiting',
  error: 'error',
} as const;

/** The decision row's detail for a reply refused because a person typed: the ticket has been told about it. */
const TYPED_DETAIL = 'a person typed in the session';

/** Hands the reply to the run's workflow after the intake transaction committed, then records what happened. */
export async function deliverPendingReply(
  deps: IntakeDeps,
  target: { orgId: string; projectId: string },
  pending: PendingReply,
  runId: string | undefined,
): Promise<IntakeResult> {
  let outcome: string = REPLY_OUTCOME.error;
  let typedInto = false;
  if (runId !== undefined) {
    try {
      const delivery = await deps.deliverReply(target.orgId, runId, pending.reply);
      typedInto = delivery === 'typed_into';
      outcome = REPLY_OUTCOME[delivery];
    } catch (err) {
      // Error name only: the message may echo the reply.
      deps.log?.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'reply delivery threw');
    }
  }
  const told = await withOrg(deps.db, target.orgId, async (tx) => {
    let earlier = false;
    if (typedInto) {
      // The lock of the routing transaction: of two deliveries of one comment, only the first posts the notice.
      const { commentId } = pending.reply;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${target.projectId}:${commentId}`}, 0))`);
      const [row] = await tx
        .select({ id: inboundEvents.id })
        .from(inboundEvents)
        .where(
          and(
            eq(inboundEvents.projectId, target.projectId),
            eq(inboundEvents.commentId, commentId),
            eq(inboundEvents.outcome, REPLY_OUTCOME.typed_into),
            eq(inboundEvents.detail, TYPED_DETAIL),
            ne(inboundEvents.id, pending.inboundId),
          ),
        )
        .limit(1);
      earlier = row !== undefined;
    }
    await tx
      .update(inboundEvents)
      .set({ outcome, ...(typedInto ? { detail: TYPED_DETAIL } : {}) })
      .where(eq(inboundEvents.id, pending.inboundId));
    return earlier;
  });
  if (typedInto && !told)
    await postTicketNotice(deps, pending.notice, REPLY_TYPED_NOTICE, 'reply refusal notice not posted');
  return { outcome, ...(runId !== undefined ? { runId } : {}) };
}

type NoticeDeps = Pick<IntakeDeps, 'host' | 'log' | 'ticketTimeoutMs'>;

export async function postOwnerNotice(deps: NoticeDeps, notice: OwnerNotice): Promise<void> {
  await postTicketNotice(deps, notice, OWNER_UNDETECTED_NOTICE, 'owner notice not posted');
}

/** Best effort: a failed or slow post is logged by error name and never changes the intake outcome. */
async function postTicketNotice(deps: NoticeDeps, notice: OwnerNotice, text: string, failed: string): Promise<void> {
  const { project, ticketRef } = notice;
  const issueOfRepository = notice.side === 'code' && notice.ticketKind === 'issue';
  const post = async (): Promise<void> => {
    if (notice.side === 'board') {
      // A notice goes to the board only when the project has one.
      if (!project.board) return;
      const bound = await deps.host.bind(project.board);
      await bound.board().comment({ boardPath: project.boardPath, ref: ticketRef, text });
      return;
    }
    const bound = await deps.host.bind(project.code);
    if (issueOfRepository) {
      await bound.board().comment({ boardPath: project.repoPath, ref: ticketRef, text });
      return;
    }
    await bound.code().commentOnChangeRequest({ repoPath: project.repoPath, ref: ticketRef, text });
  };
  try {
    await withTimeout(post(), deps.ticketTimeoutMs ?? TICKET_TIMEOUT_MS);
  } catch (err) {
    deps.log?.warn({ err: err instanceof Error ? err.name : 'unknown' }, failed);
  }
}

/**
 * Fetches the ticket before the routing transaction opens, so the provider call never holds a pool connection or the
 * per-comment advisory lock. Only for events that look runnable (a command from an authorized author, an enabled rule
 * for it, a new delivery, an owner who may start it and no run for the comment yet), read in a short transaction of their own; anything else
 * returns undefined and is decided in the routing transaction as before, which then fetches lazily (still bounded) in
 * the rare case a concurrent change made it runnable. The fetch is bounded by `ticketTimeoutMs`.
 */
async function prefetchTicket(
  deps: IntakeDeps,
  event: IntakeTicketEvent,
  channel: IntakeChannel,
  target: { orgId: string; projectId: string },
  readsIssues: boolean,
): Promise<Prefetched | undefined> {
  const parsed = parseCommand(event.body);
  if (!parsed || !isAuthorizedAuthor(event, deps.botLogin)) return undefined;
  const { projectId } = target;
  const pre = await withOrg(deps.db, target.orgId, async (tx) => {
    // A suspended org's event is decided (ignored) in the routing transaction; the board is never called for it.
    if (await isOrgSuspended(tx, target.orgId)) return undefined;
    const [delivery] = await tx
      .select({ id: inboundEvents.id })
      .from(inboundEvents)
      .where(
        and(
          eq(inboundEvents.orgId, target.orgId),
          eq(inboundEvents.provider, event.provider),
          eq(inboundEvents.deliveryId, event.deliveryId),
          eq(inboundEvents.projectId, projectId),
        ),
      )
      .limit(1);
    if (delivery) return undefined;
    const [sameComment] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.projectId, projectId), eq(runs.triggerCommentId, event.commentId)))
      .limit(1);
    if (sameComment) return undefined;
    const [rule] = await tx
      .select({ enabled: rules.enabled })
      .from(rules)
      .where(
        and(
          eq(rules.projectId, projectId),
          eq(rules.triggerType, 'command'),
          sql`${rules.triggerConfig}->>'command' = ${parsed.command}`,
        ),
      )
      .limit(1);
    if (!rule?.enabled) return undefined;
    const proj = await loadProjectContext(tx, projectId);
    if (!proj) return undefined;
    // Same gate as `decideInTx`: an off side, or a leftover hook on a Polling one, is ignored there, so it costs no
    // provider call here.
    const mode = sideModeOf(proj, event.side);
    if (mode === 'none' || (channel === 'webhook' && mode !== 'webhook')) return undefined;
    // A project that cannot take events is decided (ignored) in the routing transaction; no plugin is called for it.
    if (connectionProblem(deps.host, proj, event.side) !== null) return undefined;
    if (event.side === 'code' && event.ticketKind === 'issue' && !readsIssues) return undefined;
    // Judge the comment as `decideInTx` will: on a separate board a desk-flagged account is a person.
    const judged = personalBoardEvent(event, proj);
    if (!isAuthorizedAuthor(judged, deps.botLogin)) return undefined;
    // The desk's own bot is trusted to cause a fetch: the ticket is needed for the run, and its owner is decided at routing.
    if (isDeskAuthor(judged, deps.botLogin)) return proj;
    // A comment whose owner would be refused is never fetched for: an untrusted commenter cannot make the desk call the provider.
    const owner = await resolveRunOwner(tx, {
      projectId,
      connectionId: sideConnectionId(proj, judged),
      event: judged,
      botLogin: deps.botLogin,
    });
    return owner.kind === 'owner' ? proj : undefined;
  });
  if (!pre) return undefined;
  try {
    const ticket = await withTimeout(
      fetchBySide(deps, pre, event.side, event.ticketRef, event.ticketKind),
      deps.ticketTimeoutMs ?? TICKET_TIMEOUT_MS,
    );
    return { ok: true, ticket };
  } catch (err) {
    return { ok: false, err };
  }
}

/** The connection a comment came in on: the board connection for a board-side event, the code connection otherwise. */
export function sideConnectionId(proj: ProjectContext, event: { side: TicketSide }): string {
  if (event.side === 'code') return proj.code.id;
  // A board event on a project with no board is dropped before this point (`takesEvent`, `routeInTx`).
  if (!proj.board) throw new Error('the project has no board connection');
  return proj.board.id;
}

/** Whether the org is suspended, by its resolved id. A missing organization row counts as not suspended. */
export async function isOrgSuspended(tx: Tx, orgId: string): Promise<boolean> {
  const [org] = await tx
    .select({ status: organization.status })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1);
  return org?.status === 'suspended';
}

async function recordUnknownProject(
  deps: IntakeDeps,
  event: IntakeTicketEvent,
  channel: IntakeChannel,
): Promise<IntakeResult> {
  // One insert with the final values and no RETURNING: the row is invisible to every tenant afterwards.
  const res = await deps.db.orm
    .insert(inboundEvents)
    .values({
      provider: event.provider,
      channel,
      deliveryId: event.deliveryId,
      commentId: event.commentId,
      outcome: 'ignored_unknown_project',
      ticketRef: event.ticketRef,
      author: event.author,
      command: commandColumn(event.body),
      detail: 'no project matches this connection and repository',
      receivedAt: deps.clock.now(),
    })
    .onConflictDoNothing();
  return { outcome: res.rowCount === 0 ? 'duplicate' : 'ignored_unknown_project' };
}

async function routeInTx(
  deps: IntakeDeps,
  tx: Tx,
  event: IntakeTicketEvent,
  channel: IntakeChannel,
  target: { orgId: string; projectId: string },
  prefetched: Prefetched | undefined,
  readsIssues: boolean,
): Promise<Routed> {
  const { orgId, projectId } = target;
  const [inserted] = await tx
    .insert(inboundEvents)
    .values({
      provider: event.provider,
      channel,
      deliveryId: event.deliveryId,
      commentId: event.commentId,
      orgId,
      projectId,
      outcome: 'received',
      side: event.side,
      ticketRef: event.ticketRef,
      author: event.author,
      authorExternalId: event.authorId ?? null,
      command: commandColumn(event.body),
      receivedAt: deps.clock.now(),
    })
    .onConflictDoNothing()
    .returning({ id: inboundEvents.id });
  if (!inserted) return { outcome: 'duplicate' };
  const inboundId = inserted.id;
  try {
    // A savepoint: a routing failure must not take the already-written delivery row down with it.
    return await tx.transaction((sp) =>
      decideInTx(deps, sp, event, channel, target, inboundId, prefetched, readsIssues),
    );
  } catch (err) {
    const name = err instanceof Error ? err.name : 'UnknownError';
    deps.log?.warn({ deliveryId: event.deliveryId, projectId, err: name }, 'intake routing failed');
    // Error name only: messages can echo row values or provider payloads.
    await tx.update(inboundEvents).set({ outcome: 'error', detail: name }).where(eq(inboundEvents.id, inboundId));
    return { outcome: 'error' };
  }
}

/**
 * A board connection that is not the code connection is the only writer of its account's comments that Agent Desk
 * knows of: a run pod holds the code connection's credential only. So a comment there written by the connected
 * account is a person's (a personal token acts as its member), never the desk's own: it takes the person path
 * (provider-user mapping, `run:create` or `run:update`). A board that shares the code connection keeps the plugin's
 * answer, as the run pod may hold that account's token.
 */
function personalBoardEvent(event: IntakeTicketEvent, proj: ProjectContext): IntakeTicketEvent {
  if (event.side !== 'board' || !proj.board || proj.board.id === proj.code.id) return event;
  return event.authorIsDesk === true ? { ...event, authorIsDesk: false } : event;
}

/**
 * The project's command spawners that can match this comment, read from `trigger_type` and `trigger_config` (the
 * `rules_project_trigger_command_key` index serves the command lookup). A row with a null or unreadable
 * `trigger_config` (written by the previous app version after the backfill) is skipped with a warning.
 */
async function loadCommandRules(
  deps: Pick<IntakeDeps, 'log'>,
  tx: Tx,
  projectId: string,
  body: string,
): Promise<RuleRow[]> {
  const parsed = parseCommand(body);
  if (!parsed) return [];
  const rows = await tx
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.projectId, projectId),
        eq(rules.triggerType, 'command'),
        sql`(${rules.triggerConfig} is null or ${rules.triggerConfig}->>'command' = ${parsed.command})`,
      ),
    );
  return rows.flatMap((r): RuleRow[] => {
    try {
      if (r.triggerConfig === null) throw new Error('no trigger_config');
      const trigger = parseTriggerConfig(r.triggerType, r.triggerConfig);
      return [
        {
          id: r.id,
          name: r.name ?? (trigger.type === 'command' ? trigger.command : ''),
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          skillName: r.skillName,
          prompt: r.prompt,
          enabled: r.enabled,
          trigger,
        },
      ];
    } catch (err) {
      deps.log?.warn({ ruleId: r.id, projectId, err: err instanceof Error ? err.name : 'unknown' }, 'spawner skipped');
      return [];
    }
  });
}

async function decideInTx(
  deps: IntakeDeps,
  tx: Tx,
  incoming: IntakeTicketEvent,
  channel: IntakeChannel,
  target: { orgId: string; projectId: string },
  inboundId: string,
  prefetched: Prefetched | undefined,
  readsIssues: boolean,
): Promise<Routed> {
  const { orgId, projectId } = target;
  const finish = async (outcome: string, detail: string | null = null): Promise<IntakeResult> => {
    await tx.update(inboundEvents).set({ outcome, detail }).where(eq(inboundEvents.id, inboundId));
    return { outcome };
  };

  // A suspended org starts nothing (ADR-0103, BR-39). Read by the resolved org id in this transaction; the event is
  // recorded and the poll cursor moves past it, so nothing replays after reactivation. A missing row is not suspended.
  if (await isOrgSuspended(tx, orgId)) return finish('ignored_org_suspended', 'organization suspended');

  const proj = await loadProjectContext(tx, projectId);
  if (!proj) return finish('ignored_unknown_project', 'project no longer exists');
  const event = personalBoardEvent(incoming, proj);
  if (event.side === 'board' && !proj.board) return finish('ignored_unknown_project', 'project has no board');
  // A side with no automatic trigger takes no comment on either channel (a last poll can still be queued). Else only a
  // Webhook side takes deliveries: a Polling side's tickets arrive through the poll.
  const sideMode = sideModeOf(proj, event.side);
  if (sideMode === 'none') return finish(IGNORED_SIDE_NO_TRIGGER, NO_TRIGGER_DETAIL);
  if (channel === 'webhook' && sideMode !== 'webhook') return finish(IGNORED_SIDE_POLLING, 'side uses polling');
  // A connection that needs reconnecting, or whose plugin is not installed, takes no events: nothing is read or posted.
  const problem = connectionProblem(deps.host, proj, event.side);
  if (problem !== null) return finish('ignored_connection', problem);
  if (event.side === 'code' && event.ticketKind === 'issue' && !readsIssues) {
    return finish('ignored_target', NO_ISSUES_DETAIL);
  }

  // Serialise deliveries of the same comment: the loser waits here until the winner commits, then sees its run below
  // (otherwise its guards could see the winner's fresh run first and report ignored_active_run).
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${projectId}:${event.commentId}`}, 0))`);

  // A `/reply` is an answer to a waiting run, never a command: it takes its own path and starts no run.
  if (parseReply(event.body) !== null) {
    const routing = await routeReply(tx, {
      event,
      projectId,
      connectionId: sideConnectionId(proj, event),
      botLogin: deps.botLogin,
      now: deps.clock.now(),
      onSide: runsOfSide(proj, event.side),
    });
    // The decision row keeps the mapped user, as for a command.
    if (routing.mappedUserId !== undefined) {
      await tx.update(inboundEvents).set({ mappedUserId: routing.mappedUserId }).where(eq(inboundEvents.id, inboundId));
    }
    if (routing.reply === undefined) {
      const result = await finish(routing.outcome, routing.detail ?? null);
      return routing.runId !== undefined ? { ...result, runId: routing.runId } : result;
    }
    // Once per comment: the same comment can come through both channels under different delivery ids. Checked only for a
    // reply that is authorized and about to be delivered (so a stranger's `/reply x` never runs this scan); the Temporal
    // update id `reply-<commentId>` also keeps delivery idempotent.
    const [delivered] = await tx
      .select({ id: inboundEvents.id })
      .from(inboundEvents)
      .where(
        and(
          eq(inboundEvents.projectId, projectId),
          eq(inboundEvents.commentId, event.commentId),
          eq(inboundEvents.outcome, 'reply_delivered'),
          ne(inboundEvents.id, inboundId),
        ),
      )
      .limit(1);
    if (delivered) return finish('duplicate_comment', 'this reply was already delivered');
    const notice = { side: event.side, project: proj, ticketRef: event.ticketRef, ticketKind: event.ticketKind };
    return { outcome: routing.outcome, runId: routing.runId, delivery: { inboundId, reply: routing.reply, notice } };
  }

  // The same comment may arrive through both channels under different delivery ids.
  const [sameComment] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.projectId, projectId), eq(runs.triggerCommentId, event.commentId)))
    .limit(1);
  if (sameComment) return finish('duplicate_comment', 'a run already exists for this comment');

  // A held or refused bot command for this comment already has its pending trigger: this delivery adds nothing, and the
  // trigger is resolved after this transaction commits (it takes the same advisory lock in a transaction of its own).
  const [existing] = await tx
    .select({ id: pendingTriggers.id })
    .from(pendingTriggers)
    .where(and(eq(pendingTriggers.projectId, projectId), eq(pendingTriggers.commentId, event.commentId)))
    .limit(1);
  if (existing) {
    const result = await finish('duplicate_comment', 'a pending trigger already exists for this comment');
    return { ...result, resolve: { orgId, projectId, pendingTriggerId: existing.id } };
  }

  /** Set by the owner check when a bot command is to be held or refused with a row of its own. */
  const hold: { held?: HeldCommand } = {};

  /** The prefetched ticket (or its failure); a lazy, bounded fetch only when nothing was prefetched. */
  let fetched: Promise<Ticket> | undefined;
  const fetchTicket = (): Promise<Ticket> =>
    (fetched ??= prefetched
      ? prefetched.ok
        ? Promise.resolve(prefetched.ticket)
        : Promise.reject(prefetched.err)
      : withTimeout(
          fetchBySide(deps, proj, event.side, event.ticketRef, event.ticketKind),
          deps.ticketTimeoutMs ?? TICKET_TIMEOUT_MS,
        ));

  const routed = await routeStoredEventInTx(deps, tx, {
    event,
    channel,
    target,
    inboundId,
    project: proj,
    readsIssues,
    fetchTicket,
    // The owner is the mapped commenter (or, for the bot, the owner of the run that claimed the comment) and must hold run:create here.
    owner: async () => {
      const owner = await resolveRunOwner(tx, {
        projectId,
        connectionId: sideConnectionId(proj, event),
        event,
        botLogin: deps.botLogin,
      });
      // The decision row keeps the mapped user (null when unmapped or a bot comment) next to the author id.
      await tx
        .update(inboundEvents)
        .set({ mappedUserId: owner.kind === 'unclaimed' ? null : (owner.mappedUserId ?? null) })
        .where(eq(inboundEvents.id, inboundId));
      const verdict: OwnerCheck =
        owner.kind === 'owner'
          ? { kind: 'ok', userId: owner.userId, originRunId: owner.originRunId }
          : owner.kind === 'unclaimed'
            ? { kind: 'ignored', outcome: 'ignored_owner_unlinked', detail: 'bot comment has no claiming run' }
            : { kind: 'ignored', outcome: owner.outcome, detail: owner.detail };
      // A bot command with an enabled spawner that cannot start now keeps a pending trigger of its own.
      const parsed = parseCommand(event.body);
      if (verdict.kind === 'ignored' && parsed && isDeskAuthor(event, deps.botLogin)) {
        const spawners = await loadCommandRules(deps, tx, projectId, event.body);
        if (spawners.some((r) => r.enabled && r.trigger.type === 'command' && r.trigger.command === parsed.command)) {
          hold.held = {
            outcome: verdict.outcome,
            command: parsed.command,
            args: parsed.args,
            waiting: owner.kind === 'unclaimed',
          };
        }
      }
      deps.log?.info?.(
        {
          deliveryId: event.deliveryId,
          projectId,
          channel,
          ...runOwnerLogFields(owner, event, deps.botLogin),
          pending: hold.held?.waiting === true,
        },
        'intake run owner decided',
      );
      return verdict;
    },
  });
  if (routed.outcome === 'run_created') {
    return { outcome: 'run_created', ...(routed.runId !== undefined ? { runId: routed.runId } : {}) };
  }
  const held = hold.held;
  if (held && routed.outcome === held.outcome) {
    await tx.insert(pendingTriggers).values({
      orgId,
      projectId,
      inboundEventId: inboundId,
      commentId: event.commentId,
      side: event.side,
      ticketRef: event.ticketRef,
      ticketKind: event.ticketKind ?? null,
      command: held.command,
      args: held.args === '' ? null : held.args,
      author: event.author,
      authorExternalId: event.authorId ?? null,
      // The raw provider string: stored as given and never used to pick an owner.
      commentCreatedAt: event.createdAt,
      channel,
      status: held.waiting ? 'waiting' : 'refused',
      reason: held.waiting ? null : held.outcome,
      holdUntil: held.waiting ? sql`now() + make_interval(secs => ${PENDING_TRIGGER_HOLD_SECONDS})` : null,
    });
    // No run claimed the comment yet: the command waits, with no notice and no ignored row.
    if (held.waiting) return finish('pending_owner', 'waiting for a run to claim the comment');
  }
  const result = await finish(routed.outcome, routed.detail);
  if (routed.outcome !== 'ignored_owner_unlinked' || !isDeskAuthor(event, deps.botLogin)) return result;
  // Once per trigger comment: the same comment can come through both channels, and each delivery is routed.
  const [earlier] = await tx
    .select({ id: inboundEvents.id })
    .from(inboundEvents)
    .where(
      and(
        eq(inboundEvents.projectId, projectId),
        // A comment belongs to one ticket; these two predicates let the planner use the partial
        // inbound_events_project_ticket_ref_ignored_idx instead of scanning the project's events.
        eq(inboundEvents.ticketRef, event.ticketRef),
        sql`starts_with(${inboundEvents.outcome}, 'ignored_')`,
        eq(inboundEvents.commentId, event.commentId),
        eq(inboundEvents.outcome, 'ignored_owner_unlinked'),
        ne(inboundEvents.id, inboundId),
      ),
    )
    .limit(1);
  if (earlier) return result;
  return {
    ...result,
    notice: { side: event.side, project: proj, ticketRef: event.ticketRef, ticketKind: event.ticketKind },
  };
}

/** A bot command kept as a pending trigger: why it cannot start now, and the command the row stores. */
interface HeldCommand {
  outcome: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';
  command: string;
  args: string;
  /** No run claimed the comment yet: held up to the hold, not refused. */
  waiting: boolean;
}

export type StoredOwner = { userId: string; originRunId: string | null };

/** Everything the shared routing tail needs from its caller (intake, resolve or adopt). */
export interface StoredRouteInput {
  event: IntakeTicketEvent;
  channel: IntakeChannel;
  target: { orgId: string; projectId: string };
  /** The delivery row to finish with `run_created`; null when the trigger has none. */
  inboundId: string | null;
  /** A fixed owner (resolve, adopt), or the intake's own check, called once after the association check. */
  owner: StoredOwner | (() => Promise<OwnerCheck>);
  /** `manual` for an adopted trigger; otherwise the channel decides. */
  source?: 'manual';
  /** Who the run is attributed to when that is not the comment's author. */
  triggeredBy?: { login: string; externalId: string | null };
  /** The project context when the caller already read it. */
  project?: ProjectContext;
  /** `repositoryReadsIssues` for the event, asked by the caller before its transaction. */
  readsIssues: boolean;
  /** The ticket fetch when the caller already made it; else a bounded fetch when the router needs it. */
  fetchTicket?: () => Promise<Ticket>;
}

/** What the routing tail decided. Only `run_created` writes anything; every other outcome leaves the rows as they were. */
export interface StoredRouteResult {
  outcome: string;
  detail: string | null;
  runId?: string;
}

/**
 * The tail of the intake decision, shared by intake, resolve and adopt (ADR 0106, one pipeline): the connection and
 * target guards, the router with the given owner, the frozen run and its unique key. It writes the run and, when
 * `inboundId` is set, the `run_created` outcome; an ignored outcome or a duplicate comment is returned, not written.
 * Runs inside the caller's transaction, after the caller took the `projectId:commentId` advisory lock.
 */
export async function routeStoredEventInTx(deps: RouteDeps, tx: Tx, i: StoredRouteInput): Promise<StoredRouteResult> {
  const { event, channel, target, inboundId } = i;
  const { orgId, projectId } = target;
  const proj = i.project ?? (await loadProjectContext(tx, projectId));
  if (!proj) return { outcome: 'ignored_unknown_project', detail: 'project no longer exists' };
  // A held command starts nothing once its side is off; a person adopting one is not an automatic trigger.
  if (i.source !== 'manual' && sideModeOf(proj, event.side) === 'none') {
    return { outcome: IGNORED_SIDE_NO_TRIGGER, detail: NO_TRIGGER_DETAIL };
  }
  const problem = connectionProblem(deps.host, proj, event.side);
  if (problem !== null) return { outcome: 'ignored_connection', detail: problem };
  if (event.side === 'code' && event.ticketKind === 'issue' && !i.readsIssues) {
    return { outcome: 'ignored_target', detail: NO_ISSUES_DETAIL };
  }
  const finish = (outcome: string, detail: string | null = null): StoredRouteResult => ({ outcome, detail });

  let fetched: Promise<Ticket> | undefined;
  const fetchTicket = (): Promise<Ticket> =>
    (fetched ??=
      i.fetchTicket?.() ??
      withTimeout(
        fetchBySide(deps, proj, event.side, event.ticketRef, event.ticketKind),
        deps.ticketTimeoutMs ?? TICKET_TIMEOUT_MS,
      ));
  const fixedOwner = i.owner;
  const ownerCheck: () => Promise<OwnerCheck> =
    typeof fixedOwner === 'function'
      ? fixedOwner
      : async () => ({ kind: 'ok', userId: fixedOwner.userId, originRunId: fixedOwner.originRunId });

  const ruleList = await loadCommandRules(deps, tx, projectId, event.body);

  const onTicket = and(
    eq(runs.projectId, projectId),
    eq(runs.ticketRef, event.ticketRef),
    runsOfSide(proj, event.side),
  );
  const [counted] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(runs)
    .where(onTicket);
  const active = await tx
    .select({ skillName: runs.skillName, ruleId: runs.ruleId })
    .from(runs)
    .where(and(onTicket, notInArray(runs.status, FINAL_STATUSES)));

  const decision = await routeEvent({
    event,
    project: { id: projectId, maxRunsPerTicket: proj.maxRunsPerTicket },
    rules: ruleList,
    ticket: fetchTicket,
    counts: {
      runsForTicket: counted?.total ?? 0,
      activeSkillsOnTicket: [...new Set(active.flatMap((a) => (a.skillName === null ? [] : [a.skillName])))],
      activeRuleIdsOnTicket: [...new Set(active.flatMap((a) => (a.ruleId === null ? [] : [a.ruleId])))],
    },
    botLogin: deps.botLogin,
    owner: ownerCheck,
  });
  if (decision.kind === 'ignored') return finish(decision.outcome, decision.detail);

  // The router fetches the ticket only when it needs it; the run's snapshot columns always want it.
  let ticket: Ticket | null = decision.ticket;
  if (!ticket) {
    try {
      ticket = await fetchTicket();
    } catch (err) {
      deps.log?.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'ticket snapshot unavailable');
    }
  }
  const kind = ticket?.kind ?? event.ticketKind;
  if (!kind) return finish('ignored_target', 'ticket kind unknown');
  // The event did not say what it was and the fetched item is a repository issue the plugin could not comment on.
  if (kind === 'issue' && event.side === 'code' && !i.readsIssues) {
    return finish('ignored_target', NO_ISSUES_DETAIL);
  }
  // The ref is the provider's own string (#12, !5); it is used as given, and a PR ref with no digit cannot name a checkout.
  if (kind === 'pr' && !/\d/.test(event.ticketRef)) return finish('ignored_target', 'pull request ref unknown');
  // The checkout ref is the code connection's plugin's call, whichever side the trigger came from; it needs no credential.
  const codePart = deps.host.registry.get(proj.code.provider)?.runtime().code;
  if (!codePart) throw new ConnectionUnavailableError('no installed plugin serves code for this project');
  const checkoutRef = codePart.checkoutRef({
    kind,
    ref: ticket?.ref ?? event.ticketRef,
    ...(proj.defaultBranch !== null ? { defaultBranch: proj.defaultBranch } : {}),
  });

  // Freeze the agent, its name, the model and the effort on the run: the rule's agent, else the project's default as it is now.
  // A missing default or an agent outside this project throws; the handler records an error outcome and no run, and no other agent is used.
  const [agent] = await tx
    .select({ id: agents.id, name: agents.name, model: agents.model })
    .from(agents)
    .where(
      and(
        eq(agents.projectId, projectId),
        decision.rule.agentId === null ? eq(agents.isDefault, true) : eq(agents.id, decision.rule.agentId),
      ),
    )
    .limit(1);
  if (!agent)
    throw new Error('no agent to run on: the rule agent is not in this project or the project has no default');
  const runModel = decision.rule.model ?? agent.model;
  // Freeze the runner (the rule's, else the project's default as it is now) and its name; a runner outside the project throws.
  const [ruleRunner] = await tx
    .select({ runnerId: rules.runnerId })
    .from(rules)
    .where(and(eq(rules.id, decision.rule.id), eq(rules.projectId, projectId)))
    .limit(1);
  const runner = await intakeRunner(tx, { projectId, runnerId: ruleRunner?.runnerId ?? null });
  // Freeze the ticket prompt template on the run (the platform's, else the built-in default), so a later save or a new
  // built-in default changes only later runs.
  const promptTemplate = await loadPromptTemplate(tx, 'command');

  try {
    // A savepoint: a unique violation must not abort the surrounding transaction.
    const run = await tx.transaction(async (sp) => {
      const [row] = await sp
        .insert(runs)
        .values({
          orgId,
          projectId,
          ruleId: decision.rule.id,
          agentId: agent.id,
          agentName: agent.name,
          runnerId: runner?.id ?? null,
          runnerName: runner?.name ?? null,
          runnerSize: runner ? effectiveRunnerSize(runner.size, deps.pod) : null,
          model: runModel,
          effort: decision.rule.effort ?? null,
          // The trigger snapshot is what new code reads; the old command and args columns are still written.
          ...runTriggerConfigColumns({
            type: 'command',
            command: decision.command,
            ...(decision.args === '' ? {} : { args: decision.args }),
          }),
          ruleName: decision.rule.name,
          command: decision.command,
          skillName: decision.rule.skillName,
          prompt: decision.rule.prompt,
          promptTemplate,
          ticketRef: event.ticketRef,
          ticketSide: event.side,
          ticketKind: kind,
          ticketTitle: ticket?.title ?? null,
          ticketUrl: ticket?.url ?? null,
          ticketLabels: ticket?.labels ?? [],
          linkedIssueRefs: kind === 'pr' ? normalizeLinkedRefs(ticket?.linkedRefs ?? []) : [],
          checkoutRef,
          args: decision.args === '' ? null : decision.args,
          status: 'queued',
          triggerSource: i.source ?? (channel === 'webhook' ? 'webhook' : 'polling'),
          triggerCommentId: event.commentId,
          inboundEventId: inboundId,
          triggeredBy: i.triggeredBy?.login ?? event.author,
          triggeredByExternalId: i.triggeredBy ? i.triggeredBy.externalId : (event.authorId ?? null),
          ownerUserId: decision.owner.userId,
          originRunId: decision.owner.originRunId,
        })
        .returning({ id: runs.id });
      return row;
    });
    if (!run) throw new Error('run insert returned no row');
    if (inboundId !== null) {
      await tx.update(inboundEvents).set({ outcome: 'run_created' }).where(eq(inboundEvents.id, inboundId));
    }
    return { outcome: 'run_created', detail: null, runId: run.id };
  } catch (err) {
    if (!isUniqueViolation(err, RUN_COMMENT_UNIQUE)) throw err;
    return finish('duplicate_comment', 'a run already exists for this comment');
  }
}
