import { and, eq } from 'drizzle-orm';
import { Provider } from '@agentdesk/contracts';
import {
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  processTicketEvent,
  makeDeliverReply,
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
  config: Pick<Config, 'POLL_MAX_BACKOFF_SECONDS' | 'BOT_NAME'>;
  schedules: PollScheduleOps;
  log?: ReconcileLogger;
}

const NO_RUNNABLE_PROJECT = 'none' as const;

type PollResult = Awaited<ReturnType<BoundBoard['pollEvents']>>;

interface Loaded {
  project: {
    boardConnectionId: string;
    codeConnectionId: string;
    boardPath: string;
    repoPath: string;
    provider: Provider;
    pollIntervalSeconds: number;
  };
  cursor: PollCursorRow;
  /** Only a mixed project (board and code on different connections) polls the code connection too. */
  code?: { provider: Provider; cursor: PollCursorRow };
}

/** Which of a project's connections a cursor polls: tickets on the board, or change-request comments on the code host. */
type PollSide = 'board' | 'code';
type PollCursorRow = typeof pollCursors.$inferSelect;

async function load(db: Db, input: PollInput, now: Date): Promise<Loaded | typeof NO_RUNNABLE_PROJECT> {
  return withOrg(db, input.orgId, async (tx) => {
    const rows = await tx
      .select({
        boardConnectionId: projects.boardConnectionId,
        codeConnectionId: projects.codeConnectionId,
        boardPath: projects.boardPath,
        repoPath: projects.repoPath,
        triggerMode: projects.triggerMode,
        pollIntervalSeconds: projects.pollIntervalSeconds,
        provider: connections.provider,
      })
      .from(projects)
      .innerJoin(connections, eq(connections.id, projects.boardConnectionId))
      .where(eq(projects.id, input.projectId))
      .limit(1);
    const row = rows[0];
    if (!row || row.triggerMode !== 'polling') return NO_RUNNABLE_PROJECT;
    const mixed = row.codeConnectionId !== row.boardConnectionId;
    const codeProvider = mixed
      ? (
          await tx
            .select({ provider: connections.provider })
            .from(connections)
            .where(eq(connections.id, row.codeConnectionId))
        )[0]?.provider
      : undefined;
    // A mixed project whose code connection is gone has nothing to poll on that side.
    const sides: PollSide[] = mixed && codeProvider === undefined ? ['board'] : mixed ? ['board', 'code'] : ['board'];
    // A polling project without a cursor row starts now (same rule as switching to polling); a mixed one has one per side.
    await tx
      .insert(pollCursors)
      .values(sides.map((side) => ({ projectId: input.projectId, orgId: input.orgId, side, since: now })))
      .onConflictDoNothing();
    const cursorRows = await tx.select().from(pollCursors).where(eq(pollCursors.projectId, input.projectId));
    const cursor = cursorRows.find((c) => c.side === 'board');
    if (!cursor) return NO_RUNNABLE_PROJECT;
    const codeCursor = cursorRows.find((c) => c.side === 'code');
    return {
      project: {
        boardConnectionId: row.boardConnectionId,
        codeConnectionId: row.codeConnectionId,
        boardPath: row.boardPath,
        repoPath: row.repoPath,
        provider: Provider.parse(row.provider),
        pollIntervalSeconds: row.pollIntervalSeconds,
      },
      cursor,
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

/**
 * One poll tick (spec 6.4). A project that is gone or no longer polling is a no-op that deletes its own orphaned
 * Schedule. A tick before `next_poll_at` returns at once. The cursor is persisted only after every event was
 * processed (dedupe makes a re-delivery harmless), so a failed tick re-reads the same comments next time.
 */
/** One tick of one side: the board's tickets, or (mixed projects) the code connection's change-request comments. */
async function pollSide(
  deps: PollDeps,
  input: PollInput,
  project: Loaded['project'],
  side: PollSide,
  cursor: PollCursorRow,
  provider: Provider,
  now: Date,
): Promise<PollOutcome> {
  if (cursor.pausedReason === 'token_revoked') return { pause: 'token_revoked' };
  if (cursor.nextPollAt && now < cursor.nextPollAt) return 'skipped';

  const failBackoff = () => backoff(deps, input, project.pollIntervalSeconds, cursor.failures, now, side);
  const healthy = { lastError: null, failures: 0, nextPollAt: null, pausedReason: null, lastPolledAt: now };
  const since = { since: (cursor.since ?? now).toISOString(), etag: cursor.etag };
  let result: PollResult;
  try {
    // The host marks the connection revoked on a reauth; a plugin that was removed cannot be loaded (back-off).
    const bound = await deps.host.load(
      input.orgId,
      side === 'board' ? project.boardConnectionId : project.codeConnectionId,
    );
    if (!bound) return failBackoff();
    result =
      side === 'board'
        ? await bound.board().pollEvents({ boardPath: project.boardPath, cursor: since })
        : await bound.code().pollChangeRequestEvents({ repoPath: project.repoPath, cursor: since });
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
        ...(log ? { log } : {}),
        startRun: async (orgId, runId) => void (await startRunWorkflow(deps.starter, deps.db, orgId, runId, log)),
        deliverReply: makeDeliverReply(deps.starter, log),
      };
      try {
        for (const event of result.events) {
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

export async function pollOnce(deps: PollDeps, input: PollInput): Promise<PollOutcome> {
  const now = deps.clock.now();
  const loaded = await load(deps.db, input, now);
  if (loaded === NO_RUNNABLE_PROJECT) {
    try {
      await deps.schedules.remove(input.projectId);
    } catch (err) {
      deps.log?.warn('orphan poll schedule delete failed', { err: err instanceof Error ? err.name : 'unknown' });
    }
    return 'ok';
  }
  const { project } = loaded;
  const boardOutcome = await pollSide(deps, input, project, 'board', loaded.cursor, project.provider, now);
  // The schedule is the board's: it is paused, or the project has one connection, and then there is nothing more to poll.
  if (loaded.code === undefined || (typeof boardOutcome === 'object' && 'pause' in boardOutcome)) return boardOutcome;
  // The code side keeps its own cursor, back-off and rate-limit window. Its outcome never pauses the schedule: the
  // board keeps ticking while the code host is limited or failing.
  await pollSide(deps, input, project, 'code', loaded.code.cursor, loaded.code.provider, now);
  return boardOutcome;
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
 * Rate limit lifted: unpause the Schedule and clear the rate-limit pause. Re-reads the cursor first: a later rate
 * limit may have moved `next_poll_at` (sleep again), and a `token_revoked` pause or a deleted project is left alone.
 */
export async function resumePollSchedule(deps: PollDeps, input: ResumePollInput): Promise<ResumeResult> {
  const now = deps.clock.now();
  const cursor = await withOrg(deps.db, input.orgId, async (tx) => {
    // The schedule belongs to the board side; the code side (mixed projects) never pauses it.
    const onBoard = and(eq(pollCursors.projectId, input.projectId), eq(pollCursors.side, 'board'));
    const row = (await tx.select().from(pollCursors).where(onBoard))[0];
    if (!row) return undefined;
    if (row.pausedReason === 'rate_limited' && row.nextPollAt && row.nextPollAt > now) return row;
    if (row.pausedReason === 'rate_limited') {
      await tx.update(pollCursors).set({ pausedReason: null, nextPollAt: null }).where(onBoard);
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
