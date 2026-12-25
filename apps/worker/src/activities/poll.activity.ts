import { and, eq } from 'drizzle-orm';
import { Provider, type TicketSide } from '@agentdesk/contracts';
import {
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  boardIsRepository,
  processTicketEvent,
  makeDeliverReply,
  runPodConfigFrom,
  startRunWorkflow,
  type BoundBoard,
  type Clock,
  type Config,
  type IntakeDeps,
  type PluginHost,
  type ReplyUpdater,
  type WorkflowStarter,
} from '@agentdesk/core';
import { connections, pollCursors, projects, withOrg, type Db } from '@agentdesk/db';
import type { ReconcileLogger } from './reconcile.activity';

export interface PollInput {
  orgId: string;
  projectId: string;
  /**
   * The final poll after a side switches from Polling to Webhook: exactly these sides are polled once, whatever their
   * mode and interval, and the outcome never asks for a pause. Absent: the schedule's tick, which polls the due
   * sides that use polling.
   */
  finalSides?: TicketSide[];
  /**
   * A manual Check now: the interval gate is skipped (a side switched to Polling has a fresh last-polled time), but a
   * back-off or rate-limit window and a revoked token still hold the side back.
   */
  manual?: boolean;
  /** A Check now of one side: only that side is polled. Absent: as the tick. */
  side?: TicketSide;
  /**
   * The final repository poll after the board moved onto the repository: it reads the issues once more, which the ticks
   * from now on leave to the board.
   */
  withIssues?: boolean;
}

/** What one tick did. Pauses are carried out by the workflow (activities `pausePollSchedule`). */
export type PollOutcome =
  | 'ok'
  | 'not_modified'
  /** Tick skipped without polling: inside a back-off/rate-limit window or paused as token_revoked. */
  | 'skipped'
  | { pause: 'rate_limited'; until: string }
  | { pause: 'token_revoked' }
  | { backoffSeconds: number };

export interface PausePollInput {
  orgId: string;
  projectId: string;
  note: string;
  /** Rate limits: when to start `resumePollWorkflow` (ISO time). */
  resumeAt?: string;
}

export interface ResumePollInput {
  orgId: string;
  projectId: string;
}

/** `waitUntil`: a later rate limit moved the reset time; the timer must sleep again. */
export type ResumeResult = { resumed: boolean } | { waitUntil: string };

/** Poll activities as seen from workflow code. */
export interface PollActivities {
  pollOnce(input: PollInput): Promise<PollOutcome>;
  pausePollSchedule(input: PausePollInput): Promise<void>;
  resumePollSchedule(input: ResumePollInput): Promise<ResumeResult>;
}

/** Temporal calls the poll activities need (a Temporal Client in production). Missing schedules are not errors. */
export interface PollScheduleOps {
  pause(projectId: string, note: string): Promise<void>;
  unpause(projectId: string): Promise<void>;
  remove(projectId: string): Promise<void>;
  /** Starts the one-shot resume timer; idempotent per project (a running timer is kept). */
  startResume(input: ResumePollInput & { until: string }): Promise<void>;
}

export interface PollDeps {
  db: Db;
  /** The plugin host: the board connection polls through it and the intake routes through it. */
  host: PluginHost;
  starter: WorkflowStarter & ReplyUpdater;
  clock: Clock;
  config: Pick<Config, 'POLL_MAX_BACKOFF_SECONDS' | 'BOT_NAME'> & Parameters<typeof runPodConfigFrom>[0];
  schedules: PollScheduleOps;
  log?: ReconcileLogger;
}

const NO_RUNNABLE_PROJECT = 'none' as const;

type PollResult = Awaited<ReturnType<BoundBoard['pollEvents']>>;

interface Loaded {
  project: {
    /** Null when the project has no board connection. */
    boardConnectionId: string | null;
    /** Null when the project has no repository connection. */
    codeConnectionId: string | null;
    boardPath: string;
    repoPath: string;
    pollIntervalSeconds: number;
    codePollIntervalSeconds: number;
  };
  /** The board side's cursor; absent when this call does not poll the board. */
  board?: { provider: Provider; cursor: PollCursorRow };
  /** The repository side's cursor, also on one shared connection; absent when this call does not poll it. */
  code?: { provider: Provider; cursor: PollCursorRow };
  /**
   * The board is the repository: its pull request comments belong to the repository side, and no other poll than the
   * board's reads the repository's issues.
   */
  boardIsRepository: boolean;
}

/** Which of a project's connections a cursor polls: tickets on the board, or comments of the repository. */
type PollSide = 'board' | 'code';
type PollCursorRow = typeof pollCursors.$inferSelect;

async function load(db: Db, input: PollInput, now: Date): Promise<Loaded | typeof NO_RUNNABLE_PROJECT> {
  return withOrg(db, input.orgId, async (tx) => {
    const [row] = await tx
      .select({
        boardConnectionId: projects.boardConnectionId,
        codeConnectionId: projects.codeConnectionId,
        boardPath: projects.boardPath,
        repoPath: projects.repoPath,
        triggerMode: projects.triggerMode,
        codeTriggerMode: projects.codeTriggerMode,
        pollIntervalSeconds: projects.pollIntervalSeconds,
        codePollIntervalSeconds: projects.codePollIntervalSeconds,
      })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!row) return NO_RUNNABLE_PROJECT;
    const providerOf = async (connectionId: string | null): Promise<string | undefined> =>
      connectionId === null
        ? undefined
        : (
            await tx
              .select({ provider: connections.provider })
              .from(connections)
              .where(eq(connections.id, connectionId))
          )[0]?.provider;
    // A side that is not set (null connection) is never polled; a connection that is gone has nothing to poll either.
    const boardProvider = await providerOf(row.boardConnectionId);
    const codeProvider = await providerOf(row.codeConnectionId);
    const available: PollSide[] = [
      ...(boardProvider !== undefined ? (['board'] as const) : []),
      ...(codeProvider !== undefined ? (['code'] as const) : []),
    ];
    // The schedule polls the sides in Polling mode; a final poll polls the named sides.
    const sides = available.filter((side) =>
      input.finalSides
        ? input.finalSides.includes(side)
        : (side === 'board' ? row.triggerMode : row.codeTriggerMode) === 'polling',
    );
    if (sides.length === 0) return NO_RUNNABLE_PROJECT;
    // A polling project without a cursor row starts now (same rule as switching to polling); a mixed one has one per side.
    await tx
      .insert(pollCursors)
      .values(sides.map((side) => ({ projectId: input.projectId, orgId: input.orgId, side, since: now })))
      .onConflictDoNothing();
    const cursorRows = await tx.select().from(pollCursors).where(eq(pollCursors.projectId, input.projectId));
    const boardCursor = sides.includes('board') ? cursorRows.find((c) => c.side === 'board') : undefined;
    const codeCursor = sides.includes('code') ? cursorRows.find((c) => c.side === 'code') : undefined;
    const sameRepository =
      codeProvider !== undefined &&
      boardIsRepository({
        board: boardProvider === undefined ? null : { provider: boardProvider },
        code: { provider: codeProvider },
        repoPath: row.repoPath,
        boardPath: row.boardPath === '' ? row.repoPath : row.boardPath,
      });
    return {
      boardIsRepository: sameRepository,
      project: {
        boardConnectionId: row.boardConnectionId,
        codeConnectionId: row.codeConnectionId,
        boardPath: row.boardPath,
        repoPath: row.repoPath,
        pollIntervalSeconds: row.pollIntervalSeconds,
        codePollIntervalSeconds: row.codePollIntervalSeconds,
      },
      ...(boardProvider !== undefined && boardCursor
        ? { board: { provider: Provider.parse(boardProvider), cursor: boardCursor } }
        : {}),
      ...(codeProvider !== undefined && codeCursor
        ? { code: { provider: Provider.parse(codeProvider), cursor: codeCursor } }
        : {}),
    };
  });
}

const patchCursor = (
  db: Db,
  input: PollInput,
  set: Partial<typeof pollCursors.$inferInsert>,
  side: PollSide = 'board',
) =>
  withOrg(db, input.orgId, (tx) =>
    tx
      .update(pollCursors)
      .set(set)
      .where(and(eq(pollCursors.projectId, input.projectId), eq(pollCursors.side, side))),
  );

/** One tick of one side: the board's tickets, or the repository's comments. */
async function pollSide(
  deps: PollDeps,
  input: PollInput,
  { project, boardIsRepository: sameRepository }: Loaded,
  side: PollSide,
  cursor: PollCursorRow,
  provider: Provider,
  now: Date,
  /** A final poll: the schedule's back-off and rate-limit window do not hold it back. */
  force = false,
): Promise<PollOutcome> {
  if (cursor.pausedReason === 'token_revoked') return { pause: 'token_revoked' };
  if (!force && cursor.nextPollAt && now < cursor.nextPollAt) return 'skipped';

  const intervalSeconds = side === 'board' ? project.pollIntervalSeconds : project.codePollIntervalSeconds;
  const failBackoff = () => backoff(deps, input, intervalSeconds, cursor.failures, now, side);
  const healthy = { lastError: null, failures: 0, nextPollAt: null, pausedReason: null, lastPolledAt: now };
  const since = { since: (cursor.since ?? now).toISOString(), etag: cursor.etag };
  let result: PollResult;
  try {
    // The host marks the connection revoked on a reauth; a plugin that was removed cannot be loaded (back-off).
    const connectionId = side === 'board' ? project.boardConnectionId : project.codeConnectionId;
    // `load` only offers a side that has a connection, so this is a type guard, not a path.
    if (connectionId === null) return 'skipped';
    const bound = await deps.host.load(input.orgId, connectionId);
    if (!bound) return failBackoff();
    result =
      side === 'board'
        ? await bound.board().pollEvents({ boardPath: project.boardPath, cursor: since })
        : await bound.code().pollChangeRequestEvents({
            repoPath: project.repoPath,
            cursor: since,
            issues: !sameRepository || input.withIssues === true,
          });
  } catch (err) {
    if (err instanceof ProviderReauthRequiredError) {
      await patchCursor(
        deps.db,
        input,
        {
          lastPolledAt: now,
          lastError: 'connection credentials were rejected by the provider',
          pausedReason: 'token_revoked',
        },
        side,
      );
      return { pause: 'token_revoked' };
    }
    if (err instanceof ProviderUnavailableError && err.rateLimited && err.retryAfter !== undefined) {
      return rateLimitPause(deps, input, new Date(err.retryAfter), now, failBackoff, side);
    }
    return failBackoff();
  }

  switch (result.kind) {
    case 'not_modified':
      await patchCursor(deps.db, input, healthy, side);
      return 'not_modified';
    case 'events': {
      const log = deps.log && {
        warn: (obj: object, msg: string) => deps.log?.warn(msg, Object.fromEntries(Object.entries(obj))),
      };
      const intake: IntakeDeps = {
        db: deps.db,
        host: deps.host,
        clock: deps.clock,
        botLogin: deps.config.BOT_NAME,
        pod: runPodConfigFrom(deps.config),
        ...(log ? { log } : {}),
        startRun: async (orgId, runId) => void (await startRunWorkflow(deps.starter, deps.db, orgId, runId, log)),
        deliverReply: makeDeliverReply(deps.starter, log),
      };
      try {
        for (const event of result.events) {
          // A board that is the repository reads its pull requests too: they are the repository side's (BR-2), which
          // reads them itself or takes them by webhook, so its own mode decides.
          if (side === 'board' && sameRepository && event.ticketKind === 'pr') continue;
          await processTicketEvent(intake, { ...event, provider, side }, 'poll', input);
        }
      } catch {
        return failBackoff();
      }
      await patchCursor(
        deps.db,
        input,
        { ...healthy, since: new Date(result.cursor.since), etag: result.cursor.etag },
        side,
      );
      return 'ok';
    }
  }
}

/**
 * Due when the side's interval, less a 10% tolerance for Schedule jitter, has passed since its last poll. A side
 * never really polled (switching to Polling sets `lastPolledAt` and `since` to the same instant, for the "Last
 * checked" display; a poll moves `lastPolledAt` past `since`) is due at once.
 */
function isDue(cursor: PollCursorRow, intervalSeconds: number, now: Date): boolean {
  if (!cursor.lastPolledAt) return true;
  if (cursor.since && cursor.lastPolledAt.getTime() <= cursor.since.getTime()) return true;
  return now.getTime() >= cursor.lastPolledAt.getTime() + intervalSeconds * 1000 * 0.9;
}

const isPause = (outcome: PollOutcome) => typeof outcome === 'object' && 'pause' in outcome;

/**
 * One poll tick (ADR-0106). A project that is gone or has no side in Polling mode is a no-op that deletes its own
 * orphaned Schedule. A side is polled only when its mode is Polling and its own interval has passed; a tick before
 * `next_poll_at` skips it. The cursor is persisted only after every event was processed (dedupe makes a re-delivery
 * harmless), so a failed tick re-reads the same comments next time.
 *
 * With `finalSides` (a side switched from Polling to Webhook) exactly those sides are polled once, whatever their
 * mode and interval, and no pause is ever returned: a revoke or rate limit is logged and the schedule left alone.
 */
export async function pollOnce(deps: PollDeps, input: PollInput): Promise<PollOutcome> {
  const now = deps.clock.now();
  const final = input.finalSides !== undefined;
  const loaded = await load(deps.db, input, now);
  if (loaded === NO_RUNNABLE_PROJECT) {
    if (!final) {
      try {
        await deps.schedules.remove(input.projectId);
      } catch (err) {
        deps.log?.warn('orphan poll schedule delete failed', { err: err instanceof Error ? err.name : 'unknown' });
      }
    }
    return 'ok';
  }
  const { project } = loaded;
  const run = async (side: PollSide, cursor: PollCursorRow, provider: Provider, intervalSeconds: number) => {
    // A Check now of the other side leaves this one alone.
    if (input.side !== undefined && input.side !== side) return 'skipped' as const;
    // A revoked side is not held back by its interval: its tick keeps answering with the pause.
    if (!final && !input.manual && cursor.pausedReason !== 'token_revoked' && !isDue(cursor, intervalSeconds, now)) {
      return 'skipped' as const;
    }
    const outcome = await pollSide(deps, input, loaded, side, cursor, provider, now, final);
    if (final && isPause(outcome)) {
      deps.log?.warn('final poll was paused by the provider', { side });
      return 'ok' as const;
    }
    return outcome;
  };
  const boardOutcome = loaded.board
    ? await run('board', loaded.board.cursor, loaded.board.provider, project.pollIntervalSeconds)
    : undefined;
  // A board whose own connection needs a reconnect has paused only itself: the repository side is another connection
  // and keeps taking pull request commands (BR-46). Any other board pause holds the whole tick: a rate limit, or a
  // reconnect of the one connection both sides use.
  const boardNeedsReconnect =
    typeof boardOutcome === 'object' &&
    'pause' in boardOutcome &&
    boardOutcome.pause === 'token_revoked' &&
    project.boardConnectionId !== project.codeConnectionId;
  // The code side keeps its own cursor, back-off and rate-limit window. When the board is polled too, the code outcome
  // never pauses the schedule: the board keeps ticking while the code host is limited or failing. When it is the only
  // polled side, its pause is the schedule's pause.
  if (loaded.code && !(boardOutcome !== undefined && isPause(boardOutcome) && !boardNeedsReconnect)) {
    // (`boardOutcome` is a pause here only when it needs a reconnect.)
    const codeOutcome = await run('code', loaded.code.cursor, loaded.code.provider, project.codePollIntervalSeconds);
    if (boardOutcome === undefined) return codeOutcome;
    if (boardNeedsReconnect) return isPause(codeOutcome) ? boardOutcome : 'ok';
  }
  return boardOutcome ?? 'ok';
}

/**
 * Parks the project until the provider's reset time. The time comes from a plugin: reject garbage (back-off instead),
 * and never park a project longer than the cap.
 */
async function rateLimitPause(
  deps: PollDeps,
  input: PollInput,
  resetAt: Date,
  now: Date,
  fallback: () => Promise<PollOutcome>,
  side: PollSide = 'board',
): Promise<PollOutcome> {
  const resetMs = resetAt.getTime();
  if (!Number.isFinite(resetMs)) return fallback();
  const maxHold = Math.max(deps.config.POLL_MAX_BACKOFF_SECONDS, 3600) * 1000;
  const until = new Date(Math.min(Math.max(resetMs, now.getTime()), now.getTime() + maxHold));
  await patchCursor(
    deps.db,
    input,
    {
      lastPolledAt: now,
      lastError: 'rate limited by the provider',
      nextPollAt: until,
      pausedReason: 'rate_limited',
    },
    side,
  );
  return { pause: 'rate_limited', until: until.toISOString() };
}

/** `interval * 2^failures` (counting this failure), capped at POLL_MAX_BACKOFF_SECONDS. */
async function backoff(
  deps: PollDeps,
  input: PollInput,
  intervalSeconds: number,
  failuresSoFar: number,
  now: Date,
  side: PollSide = 'board',
): Promise<PollOutcome> {
  const failures = failuresSoFar + 1;
  const backoffSeconds = Math.min(intervalSeconds * 2 ** Math.min(failures, 30), deps.config.POLL_MAX_BACKOFF_SECONDS);
  await patchCursor(
    deps.db,
    input,
    {
      failures,
      lastPolledAt: now,
      // Generic text only: provider error messages can carry URLs or tokens.
      lastError: 'poll failed (network or provider error)',
      nextPollAt: new Date(now.getTime() + backoffSeconds * 1000),
    },
    side,
  );
  return { backoffSeconds };
}

/** Pauses the project's Schedule; for rate limits also starts the one-shot timer that unpauses it. */
export async function pausePollSchedule(deps: PollDeps, input: PausePollInput): Promise<void> {
  await deps.schedules.pause(input.projectId, input.note);
  if (input.resumeAt) {
    await deps.schedules.startResume({ orgId: input.orgId, projectId: input.projectId, until: input.resumeAt });
  }
}

/**
 * Rate limit lifted: unpause the Schedule and clear the rate-limit pause. Re-reads the cursor of the side whose pause
 * holds the Schedule first (the board's while the board is polled, else the repository's): a later rate
 * limit may have moved `next_poll_at` (sleep again), and a `token_revoked` pause or a deleted project is left alone.
 */
export async function resumePollSchedule(deps: PollDeps, input: ResumePollInput): Promise<ResumeResult> {
  const now = deps.clock.now();
  const cursor = await withOrg(deps.db, input.orgId, async (tx) => {
    const [project] = await tx
      .select({
        boardConnectionId: projects.boardConnectionId,
        codeConnectionId: projects.codeConnectionId,
        triggerMode: projects.triggerMode,
      })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!project) return undefined;
    // While the board is polled only its pause holds the Schedule; without it, the repository side's does.
    const boardPolled =
      project.boardConnectionId !== null && project.codeConnectionId !== null && project.triggerMode === 'polling';
    const onSide = and(
      eq(pollCursors.projectId, input.projectId),
      eq(pollCursors.side, boardPolled ? 'board' : 'code'),
    );
    const row = (await tx.select().from(pollCursors).where(onSide))[0];
    if (!row) return undefined;
    if (row.pausedReason === 'rate_limited' && row.nextPollAt && row.nextPollAt > now) return row;
    if (row.pausedReason === 'rate_limited') {
      await tx.update(pollCursors).set({ pausedReason: null, nextPollAt: null }).where(onSide);
    }
    return row;
  });
  if (!cursor || cursor.pausedReason === 'token_revoked') return { resumed: false };
  if (cursor.pausedReason === 'rate_limited' && cursor.nextPollAt && cursor.nextPollAt > now) {
    return { waitUntil: cursor.nextPollAt.toISOString() };
  }
  await deps.schedules.unpause(input.projectId);
  return { resumed: true };
}
