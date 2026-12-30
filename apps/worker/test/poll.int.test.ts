import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { createLocalTestEnv } from './helpers/temporal-env';
import { Worker } from '@temporalio/worker';
import {
  TASK_QUEUE,
  copyRoleTemplates,
  WORKFLOW,
  FakePluginAvailability,
  MemorySecretStore,
  ProviderReauthRequiredError,
  ProviderUnavailableError,
  createPluginHost,
  createProviderRegistry,
  parseConfig,
  pollScheduleId,
  stubProviderPackage,
  type Clock,
  type Config,
  type PluginAvailability,
  type PluginHost,
  type ReplyUpdater,
  type WorkflowStarter,
} from '@agentdesk/core';
import {
  agents,
  connections,
  createDb,
  inboundEvents,
  pollCursors,
  projects,
  providerUserMappings,
  roleAssignments,
  roles,
  rules,
  runCommentClaims,
  runs,
  withOrg,
  type Db,
} from '@agentdesk/db';
import { makeProviderUserMapping, startPg, type TestPg } from '@agentdesk/db/testing';
import { pollScheduleOps } from '../src/activities/poll-ops';
import {
  pausePollSchedule,
  pollOnce,
  resumePollSchedule,
  type PollDeps,
  type PollInput,
  type PollScheduleOps,
} from '../src/activities/poll.activity';

let pgx: TestPg;
let db: Db;
let admin: pg.Pool;
let config: Config;

/** A settable clock; starts at real time so comments added to the stub board stay "now". */
let nowMs = Date.now();
const clock: Clock = { now: () => new Date(nowMs) };
const advance = (seconds: number) => void (nowMs += seconds * 1000);

/** The board connection's poll answer, as the plugin contract has it (a rate limit or a reauth is thrown, not returned). */
interface BoardEvent {
  deliveryId: string;
  commentId: string;
  externalId: string;
  path: string;
  ticketRef: string;
  ticketKind?: 'issue' | 'pr';
  body: string;
  author: string;
  authorId?: string;
  authorTrusted: boolean;
  createdAt: string;
}
interface PollCursor {
  since: string;
  etag: string | null;
}
type PollResult = { kind: 'not_modified' } | { kind: 'events'; events: BoardEvent[]; cursor: PollCursor };

/** The comments on the stub board; the default poll answers with the ones after the cursor (undefined = that). */
const boardComments: BoardEvent[] = [];
let pollImpl: ((cursor: PollCursor) => Promise<PollResult>) | undefined;
/** What the activity asked the board connection's pollEvents for. */
const pollInputs: { boardPath: string; cursor: PollCursor }[] = [];
let pollCalls = 0;
/** The code connection's change-request poll (mixed projects): what it answers and what it was asked. */
let codePollImpl: ((cursor: PollCursor) => Promise<PollResult>) | undefined;
const codePollInputs: { repoPath: string; cursor: PollCursor; issues?: boolean }[] = [];

async function defaultPoll(boardPath: string, cursor: PollCursor): Promise<PollResult> {
  const fresh = boardComments
    .filter((c) => c.path === boardPath && c.createdAt > cursor.since)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const last = fresh.at(-1);
  return { kind: 'events', events: fresh, cursor: { since: last?.createdAt ?? cursor.since, etag: cursor.etag } };
}

const started: string[] = [];
const updates: { workflowId: string; name: string; updateId: string }[] = [];
const starter: WorkflowStarter & ReplyUpdater = {
  start: async (_type, options) => {
    started.push(options.workflowId);
    return {};
  },
  getHandle: (workflowId) => ({
    executeUpdate: async (name, opts) => {
      updates.push({ workflowId, name, updateId: opts.updateId });
      return { accepted: true };
    },
  }),
};

const scheduleCalls: string[] = [];
const schedules: PollScheduleOps = {
  pause: async (id, note) => void scheduleCalls.push(`pause:${id}:${note}`),
  unpause: async (id) => void scheduleCalls.push(`unpause:${id}`),
  remove: async (id) => void scheduleCalls.push(`remove:${id}`),
  startResume: async (i) => void scheduleCalls.push(`resume:${i.projectId}:${i.until}`),
};

/** A real plugin host over a stub `fake` provider whose board connection polls the stub board. */
function stubHost(availability?: PluginAvailability): PluginHost {
  const log = { warn: () => undefined };
  type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
  // Only the methods the intake calls are given; the rest of each part is never reached (as in core's intake test).
  const runtime: Runtime = {
    board: {
      pollEvents: async (_ctx: unknown, i: { boardPath: string; cursor: PollCursor }) => {
        pollCalls += 1;
        pollInputs.push(i);
        return pollImpl ? pollImpl(i.cursor) : defaultPoll(i.boardPath, i.cursor);
      },
      getTicket: async (_ctx: unknown, i: { ref: string }) => ({
        ref: i.ref,
        kind: 'issue',
        title: 'T',
        url: `http://fake.invalid/issues/${i.ref}`,
        labels: [],
        linkedRefs: [],
      }),
      comment: async () => ({ commentId: 'posted-1' }),
    } as unknown as Runtime['board'],
    code: {
      checkoutRef: (t: { kind: string; ref: string }) => (t.kind === 'pr' ? `refs/pull/${t.ref}/head` : 'main'),
      pollChangeRequestEvents: async (_ctx: unknown, i: { repoPath: string; cursor: PollCursor }) => {
        codePollInputs.push(i);
        return codePollImpl
          ? codePollImpl(i.cursor)
          : ({ kind: 'events', events: [], cursor: i.cursor } satisfies PollResult);
      },
      getChangeRequest: async (_ctx: unknown, i: { ref: string }) => ({
        ref: i.ref,
        kind: 'pr',
        title: 'CR',
        url: `http://fake.invalid/pulls/${i.ref}`,
        labels: [],
        linkedRefs: [],
      }),
    } as unknown as Runtime['code'],
  };
  return createPluginHost({
    db,
    secrets: new MemorySecretStore(),
    registry: createProviderRegistry({
      enabled: ['fake-code', 'fake-board'],
      packages: [stubProviderPackage({ id: 'fake', runtime })],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log,
      }),
      log,
    }),
    clock,
    log,
    ...(availability ? { availability } : {}),
  });
}

const deps = (over: Partial<PollDeps> = {}): PollDeps => ({
  db,
  host: stubHost(),
  starter,
  clock,
  config,
  schedules,
  ...over,
});

interface Seed extends PollInput {
  repoPath: string;
  /** Provider id and login of the commenter, mapped to `ownerId` on the project's connections; unique per seed. */
  author: string;
  ownerId: string;
}

/** A change-request comment on the code connection of a mixed project (id 8 is a pull request). */
let codeSeq = 0;
const codeComment = (s: Seed, createdAtMs: number, ticketRef = '8'): BoardEvent => {
  codeSeq += 1;
  return {
    deliveryId: `poll-code-${codeSeq}`,
    commentId: `code-${codeSeq}`,
    externalId: `fake-code-${s.orgId}`,
    path: s.repoPath,
    ticketRef,
    body: '/code-review',
    author: s.author,
    authorId: s.author,
    authorTrusted: true,
    createdAt: new Date(createdAtMs).toISOString(),
  };
};
/** The code poll answers with the given comments after the cursor, as a real plugin would. */
const codeFeed = (all: BoardEvent[]) => async (cursor: PollCursor) => {
  const fresh = all.filter((c) => c.createdAt > cursor.since).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return {
    kind: 'events' as const,
    events: fresh,
    cursor: { since: fresh.at(-1)?.createdAt ?? cursor.since, etag: cursor.etag },
  };
};

describe('pollOnce: projects with one side not set', () => {
  const inboundOf = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents).where(eq(inboundEvents.projectId, s.projectId)));

  it('a board-only project has no code poll and records nothing', async () => {
    reset();
    const s = await seed({ only: 'board', codeMode: 'polling' });
    await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs).toHaveLength(0);
    expect(await cursorsOf(s, 'code')).toHaveLength(0);
    expect(await runsOf(s)).toHaveLength(0);
    expect(await inboundOf(s)).toHaveLength(0);
  });

  it('a repo-only project polls pull requests and no board', async () => {
    reset();
    const s = await seed({ only: 'code' });
    await comment(s);
    codePollImpl = codeFeed([]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollInputs).toHaveLength(0);
    expect(codePollInputs).toHaveLength(1);
    expect(codePollInputs[0]!.repoPath).toBe(s.repoPath);
    expect(await cursorsOf(s, 'code')).toHaveLength(1);
  });
});

describe('pollOnce: mixed projects (board and code on different connections)', () => {
  it('a mixed project keeps separate board and code cursors', async () => {
    reset();
    const s = await seed({ mixed: true });
    const board = await comment(s);
    const codeEvents = [codeComment(s, nowMs + 5000)];
    codePollImpl = codeFeed(codeEvents);
    expect(await pollOnce(deps(), s)).toBe('ok');

    const boardCursor = await cursorOf(s);
    const codeCursor = (await cursorsOf(s, 'code'))[0]!;
    expect(boardCursor.since?.toISOString()).toBe(board.createdAt);
    expect(codeCursor.since?.toISOString()).toBe(codeEvents[0]!.createdAt);
    expect(codePollInputs).toHaveLength(1);
    expect(codePollInputs[0]!.repoPath).toBe(s.repoPath);

    const rs = await runsOf(s);
    expect(rs.map((r) => [r.ticketSide, r.ticketRef, r.ticketKind]).sort()).toEqual([
      ['board', '7', 'issue'],
      ['code', '8', 'pr'],
    ]);
    // The next tick asks the code connection from its own cursor, so the comment is not read twice.
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs[1]!.cursor.since).toBe(codeEvents[0]!.createdAt);
    expect(await runsOf(s)).toHaveLength(2);
  });

  it('BR-4: the repository poll does not ask for issues when the board is that repository', async () => {
    reset();
    const s = await seed({ mixed: true });
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs.map((i) => i.issues)).toEqual([false]);
  });

  it('the last repository poll after the board moved onto the repository still reads its issues', async () => {
    reset();
    const s = await seed({ mixed: true });
    codePollImpl = codeFeed([{ ...codeComment(s, nowMs + 5000, '9'), ticketKind: 'issue' }]);
    expect(await pollOnce(deps(), { ...s, finalSides: ['code'], withIssues: true })).toBe('ok');
    expect(codePollInputs.map((i) => i.issues)).toEqual([true]);
    // The issue belongs to the board now (BR-4), and it is read once.
    expect((await runsOf(s)).map((r) => [r.ticketSide, r.ticketRef])).toEqual([['board', '9']]);
  });

  it('BR-3: with the board elsewhere the repository poll asks for issues and an issue command starts a run', async () => {
    reset();
    const s = await seed({ mixed: true });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(projects)
        .set({ boardPath: `acme/board-${s.projectId}` })
        .where(eq(projects.id, s.projectId)),
    );
    codePollImpl = codeFeed([{ ...codeComment(s, nowMs + 5000, '9'), ticketKind: 'issue' }]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs.map((i) => i.issues)).toEqual([true]);
    const rs = await runsOf(s);
    expect(rs.map((r) => [r.ticketSide, r.ticketRef, r.ticketKind])).toEqual([['code', '9', 'issue']]);
  });

  it('BR-9: a project with one connection polls each side on its own cursor', async () => {
    reset();
    const s = await seed();
    await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollInputs.length, codePollInputs.length]).toEqual([1, 1]);
    expect(await cursorsOf(s, 'board')).toHaveLength(1);
    expect(await cursorsOf(s, 'code')).toHaveLength(1);
  });

  it('code-side rate limiting backs off without stopping board polling', async () => {
    reset();
    const s = await seed({ mixed: true });
    await comment(s);
    const resetAt = new Date(nowMs + 600_000);
    codePollImpl = rateLimited(resetAt.toISOString());
    // The tick is not a pause: the schedule keeps ticking for the board.
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
    const board = await cursorOf(s);
    expect([board.pausedReason, board.nextPollAt]).toEqual([null, null]);
    const code = (await cursorsOf(s, 'code'))[0]!;
    expect([code.pausedReason, code.nextPollAt?.getTime(), code.lastError]).toEqual([
      'rate_limited',
      resetAt.getTime(),
      'rate limited by the provider',
    ]);
    expect(scheduleCalls).toEqual([]);

    // Inside the window the board is still polled and the code connection is left alone.
    advance(290);
    await comment(s, '/code-review', s.author, '9');
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(2);
    expect(codePollInputs).toHaveLength(1);
  });

  it('a revoked code connection pauses the code cursor as token_revoked, keeps the board polling and is not called again', async () => {
    reset();
    const s = await seed({ mixed: true });
    await comment(s);
    codePollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    // The pause is the code side's: the tick still answers for the board, which keeps its own cursor and run.
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
    const board = await cursorOf(s);
    expect([board.pausedReason, board.failures]).toEqual([null, 0]);
    const code = (await cursorsOf(s, 'code'))[0]!;
    expect([code.pausedReason, code.lastError]).toEqual([
      'token_revoked',
      'connection credentials were rejected by the provider',
    ]);
    expect(scheduleCalls).toEqual([]);
    expect(codePollInputs).toHaveLength(1);

    // While it is paused the board is still polled and the revoked code connection is not asked again.
    advance(300);
    await comment(s, '/code-review', s.author, '9');
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(2);
    expect(codePollInputs).toHaveLength(1);
  });

  it('a code-side failure backs off the code cursor only', async () => {
    reset();
    const s = await seed({ mixed: true });
    codePollImpl = async () => {
      throw new Error('network');
    };
    expect(await pollOnce(deps(), s)).toBe('ok');
    const board = await cursorOf(s);
    const code = (await cursorsOf(s, 'code'))[0]!;
    expect([board.failures, board.lastError]).toEqual([0, null]);
    expect(code.failures).toBe(1);
    expect(code.nextPollAt && code.nextPollAt.getTime() > nowMs).toBe(true);
  });
});

async function makeUser(login: string): Promise<string> {
  const id = randomUUID();
  await admin.query(`insert into "user" (id, name, email, handle) values ($1, $2, $3, $2)`, [
    id,
    login,
    `${login}-${id}@example.test`,
  ]);
  return id;
}

let seq = 0;
async function seed(
  over: {
    interval?: number;
    mode?: string;
    codeMode?: string;
    codeInterval?: number;
    role?: 'member' | 'viewer' | 'none';
    mixed?: boolean;
    /** Set only one side: `code` is a repository-only project, `board` a board-only one. */
    only?: 'board' | 'code';
  } = {},
): Promise<Seed> {
  seq += 1;
  const author = `alice-${seq}-${randomUUID().slice(0, 8)}`;
  const ownerId = await makeUser(author);
  const orgId = randomUUID();
  const repoPath = `acme/poll-${seq}`;
  const connectionIds: string[] = [];
  const projectId = await withOrg(db, orgId, async (tx) => {
    // The project is created with no sides; its connections belong to it and its sides are set after.
    const [p] = await tx
      .insert(projects)
      .values({
        orgId,
        name: repoPath,
        repoPath: '',
        triggerMode: over.mode ?? 'polling',
        pollIntervalSeconds: over.interval ?? 300,
        codeTriggerMode: over.codeMode ?? over.mode ?? 'polling',
        codePollIntervalSeconds: over.codeInterval ?? over.interval ?? 300,
      })
      .returning({ id: projects.id });
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: p!.id,
        provider: 'fake',
        externalId: `fake-${orgId}`,
        accountName: 'acme',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    // A mixed project keeps its change requests on a second connection (here the same stub provider, own external id).
    const [codeConn] = over.mixed
      ? await tx
          .insert(connections)
          .values({
            orgId,
            ownerProjectId: p!.id,
            provider: 'fake',
            externalId: `fake-code-${orgId}`,
            accountName: 'acme-code',
            capabilities: { code: true, board: true },
          })
          .returning({ id: connections.id })
      : [conn];
    connectionIds.push(...new Set([conn!.id, codeConn!.id]));
    const codeId = over.only === 'board' ? null : codeConn!.id;
    const boardId = over.only === 'code' ? null : conn!.id;
    await tx
      .update(projects)
      .set({
        codeConnectionId: codeId,
        boardConnectionId: boardId,
        repoPath: codeId === null ? '' : repoPath,
        boardPath: boardId === null ? '' : repoPath,
      })
      .where(eq(projects.id, p!.id));
    const [a] = await tx
      .insert(agents)
      .values({ orgId, projectId: p!.id, name: 'default', provider: 'claude', model: 'sonnet' })
      .returning({ id: agents.id });
    await tx.insert(rules).values({
      orgId,
      projectId: p!.id,
      name: 'code-review',
      triggerType: 'command',
      triggerConfig: { command: 'code-review', target: 'any', labelFilter: [] },
      command: 'code-review',
      skillName: 'code-review',
      agentId: a!.id,
      target: 'any',
      labelFilter: [],
    });
    await tx.insert(pollCursors).values({ projectId: p!.id, orgId, since: new Date(nowMs - 1000) });
    if (over.only === undefined) {
      await tx.insert(pollCursors).values({ projectId: p!.id, orgId, side: 'code', since: new Date(nowMs - 1000) });
    }
    await copyRoleTemplates(tx, orgId);
    const role = over.role ?? 'member';
    if (role !== 'none') {
      const [r] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.key, role));
      await tx
        .insert(roleAssignments)
        .values({ orgId, userId: ownerId, roleId: r!.id, scopeType: 'project', projectId: p!.id });
    }
    return p!.id;
  });
  // An admin mapped the commenter's provider account (its id is the login here) to the owner on each connection.
  for (const connectionId of connectionIds) {
    await makeProviderUserMapping(db, orgId, { connectionId, providerUserId: author, userId: ownerId, label: author });
  }
  return { orgId, projectId, repoPath, author, ownerId };
}

let commentSeq = 0;
const comment = (s: Seed, body = '/code-review', author = s.author, ticketRef = '7') => {
  commentSeq += 1;
  const created: BoardEvent & { id: string } = {
    id: String(commentSeq),
    deliveryId: `poll-${commentSeq}`,
    commentId: String(commentSeq),
    externalId: `fake-${s.orgId}`,
    path: s.repoPath,
    ticketRef,
    body,
    author,
    authorId: author,
    authorTrusted: true,
    createdAt: new Date(nowMs).toISOString(),
  };
  boardComments.push(created);
  return Promise.resolve(created);
};
const cursorsOf = (s: Seed, side: 'board' | 'code') =>
  withOrg(db, s.orgId, (tx) =>
    tx
      .select()
      .from(pollCursors)
      .where(and(eq(pollCursors.projectId, s.projectId), eq(pollCursors.side, side))),
  );
const cursorOf = async (s: Seed) => (await cursorsOf(s, 'board'))[0]!;
const runsOf = (s: Seed) => withOrg(db, s.orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, s.projectId)));

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  const adminUrl = new URL(pgx.adminUrl);
  adminUrl.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: adminUrl.toString() });
  // pool.end() resolves before the sockets close, so the server stop in afterAll can still reach an
  // ended client with 57P01. Without a listener that error is uncaught and fails an unrelated file.
  admin.on('error', () => undefined);
  config = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'default',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'agentdesk/runner-claude:test',
  });
}, 180_000);
afterAll(async () => {
  await admin?.end();
  await db?.close();
  await pgx?.stop();
});

/** A plugin's rate limit: the host maps it to ProviderUnavailableError carrying the plugin's retryAfter. */
const rateLimited = (retryAfter?: string) => async (): Promise<PollResult> => {
  throw new ProviderUnavailableError({ rateLimited: true, ...(retryAfter !== undefined ? { retryAfter } : {}) });
};

const reset = () => {
  pollImpl = undefined;
  pollCalls = 0;
  pollInputs.length = 0;
  codePollImpl = undefined;
  codePollInputs.length = 0;
  boardComments.length = 0;
  started.length = 0;
  updates.length = 0;
  scheduleCalls.length = 0;
};

describe('pollOnce', () => {
  it('a new comment creates one run and advances the cursor', async () => {
    reset();
    const s = await seed();
    const c = await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    const rs = await runsOf(s);
    expect(rs).toHaveLength(1);
    expect(started).toHaveLength(1);
    const cur = await cursorOf(s);
    expect(cur.since?.toISOString()).toBe(c.createdAt);
    expect(cur.lastPolledAt?.getTime()).toBe(nowMs);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => [e.channel, e.deliveryId])).toEqual([['poll', `poll-${c.id}`]]);
  });

  it('BR-34: a personal-token connection in production polls and takes tickets', async () => {
    reset();
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(connections)
        .set({ config: { method: 'pat' } })
        .where(eq(connections.ownerProjectId, s.projectId)),
    );
    const production: Config = { ...config, NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on' };
    const c = await comment(s);
    expect(await pollOnce(deps({ config: production }), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
    expect(started).toHaveLength(1);
    expect((await cursorOf(s)).since?.toISOString()).toBe(c.createdAt);
  });

  it('polling a fake-board project hands FB refs to intake', async () => {
    reset();
    const s = await seed();
    await comment(s, '/code-review', s.author, 'FB-12');
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollInputs).toEqual([{ boardPath: s.repoPath, cursor: { since: expect.any(String), etag: null } }]);
    expect((await runsOf(s))[0]).toMatchObject({ ticketRef: 'FB-12', ticketSide: 'board' });
    expect(started).toHaveLength(1);
  });

  it('a /reply comment answers the one waiting run through a replyRun update and starts no run', async () => {
    reset();
    const s = await seed();
    const [waiting] = await withOrg(db, s.orgId, (tx) =>
      tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'code-review',
          ticketRef: '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'polling',
          status: 'idle',
          idleSince: new Date(nowMs - 3_600_000),
          ownerUserId: s.ownerId,
        })
        .returning({ id: runs.id }),
    );
    const c = await comment(s, '/reply Use Postgres');
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(started).toHaveLength(0);
    expect(updates).toEqual([
      { workflowId: `run-${waiting!.id}`, name: 'replyRun', updateId: expect.stringMatching(/^reply-/) },
    ]);
    expect(await runsOf(s)).toHaveLength(1);
    expect(c.id).toBeDefined();
  });

  it('a /reply on a pull request that the repository poll reads reaches the run the webhook put on the code side', async () => {
    reset();
    const s = await seed();
    const [waiting] = await withOrg(db, s.orgId, (tx) =>
      tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'code-review',
          ticketRef: '7',
          ticketSide: 'code',
          ticketKind: 'pr',
          checkoutRef: 'refs/pull/7/head',
          triggerSource: 'polling',
          status: 'idle',
          idleSince: new Date(nowMs - 3_600_000),
          ownerUserId: s.ownerId,
        })
        .returning({ id: runs.id }),
    );
    const reply = { ...codeComment(s, nowMs + 5000, '7'), externalId: `fake-${s.orgId}`, body: '/reply Use Postgres' };
    codePollImpl = codeFeed([{ ...reply, ticketKind: 'pr' }]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(updates).toEqual([
      { workflowId: `run-${waiting!.id}`, name: 'replyRun', updateId: expect.stringMatching(/^reply-/) },
    ]);
  });

  it('the run belongs to the linked commenter', async () => {
    reset();
    const s = await seed();
    await comment(s);
    await pollOnce(deps(), s);
    expect((await runsOf(s))[0]).toMatchObject({ ownerUserId: s.ownerId, originRunId: null, triggerSource: 'polling' });
  });

  it('a comment by someone who is not linked is ignored, starts nothing and the cursor moves past it', async () => {
    reset();
    const s = await seed();
    const c = await comment(s, '/code-review', `stranger-${randomUUID()}`);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);
    expect((await cursorOf(s)).since?.toISOString()).toBe(c.createdAt);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => e.outcome)).toEqual(['ignored_owner_unlinked']);
  });

  it('a mapping deleted after the comment was written is judged at processing time and starts no run (BR-21)', async () => {
    reset();
    const s = await seed();
    const c = await comment(s);
    await withOrg(db, s.orgId, (tx) => tx.delete(providerUserMappings));
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);
    expect((await cursorOf(s)).since?.toISOString()).toBe(c.createdAt);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => e.outcome)).toEqual(['ignored_owner_unlinked']);
  });

  it('a mapped commenter without run:create is ignored and the cursor moves past the comment', async () => {
    reset();
    const s = await seed({ role: 'viewer' });
    const c = await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);
    expect((await cursorOf(s)).since?.toISOString()).toBe(c.createdAt);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => e.outcome)).toEqual(['ignored_owner_not_permitted']);
  });

  it("a bot trigger the owner's live run claimed starts a follow-up owned by the same user", async () => {
    reset();
    const s = await seed();
    await withOrg(db, s.orgId, async (tx) => {
      const [first] = await tx.select({ agentId: rules.agentId }).from(rules).where(eq(rules.projectId, s.projectId));
      await tx.insert(rules).values({
        orgId: s.orgId,
        projectId: s.projectId,
        name: 'second',
        triggerType: 'command',
        triggerConfig: { command: 'second', target: 'any', labelFilter: [] },
        command: 'second',
        skillName: 'second',
        agentId: first!.agentId,
        target: 'any',
        labelFilter: [],
      });
    });
    await comment(s);
    await pollOnce(deps(), s);
    const [origin] = await runsOf(s);
    // The first run is live now: started an hour ago, not finished.
    await admin.query(`update runs set status = 'running', started_at = now() - interval '1 hour' where id = $1`, [
      origin!.id,
    ]);
    advance(300);
    const bot = await comment(s, '/second', config.BOT_NAME);
    // The live run says it posted the comment: that claim, not the time, makes its owner the follow-up's owner.
    await withOrg(db, s.orgId, (tx) =>
      tx
        .insert(runCommentClaims)
        .values({ orgId: s.orgId, projectId: s.projectId, runId: origin!.id, commentId: bot.id }),
    );
    expect(await pollOnce(deps(), s)).toBe('ok');
    const followUp = (await runsOf(s)).find((r) => r.id !== origin!.id);
    expect(followUp).toMatchObject({ ownerUserId: s.ownerId, originRunId: origin!.id, triggerSource: 'polling' });
    expect((await cursorOf(s)).since?.toISOString()).toBe(bot.createdAt);
    expect(started).toHaveLength(2);
  });

  it('re-reading a refused comment after a crash stays refused without a second row or a run', async () => {
    reset();
    const s = await seed({ role: 'none' });
    await comment(s);
    await pollOnce(deps(), s);
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ since: new Date(nowMs - 1000) })
        .where(eq(pollCursors.projectId, s.projectId)),
    );
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => e.outcome)).toEqual(['ignored_owner_not_permitted']);
  });

  it('the same tick twice still creates one run', async () => {
    reset();
    const s = await seed();
    await comment(s);
    await pollOnce(deps(), s);
    // Rewind the cursor so the next tick re-reads the same comment (a crash between processing and persisting).
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ since: new Date(nowMs - 1000) })
        .where(eq(pollCursors.projectId, s.projectId)),
    );
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
    expect(started).toHaveLength(1);
  });

  it('not_modified updates last_polled_at only (cursor kept, no events)', async () => {
    reset();
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(pollCursors).set({ etag: 'W/"abc"' }).where(eq(pollCursors.projectId, s.projectId)),
    );
    const before = await cursorOf(s);
    advance(300);
    pollImpl = async () => ({ kind: 'not_modified' });
    expect(await pollOnce(deps(), s)).toBe('not_modified');
    const after = await cursorOf(s);
    expect(after.since?.getTime()).toBe(before.since?.getTime());
    expect(after.etag).toBe('W/"abc"');
    expect(after.lastPolledAt?.getTime()).toBe(nowMs);
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('revoked credentials set paused_reason, ask for a pause, and later ticks do not poll', async () => {
    reset();
    const s = await seed();
    pollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'token_revoked' });
    expect((await cursorOf(s)).pausedReason).toBe('token_revoked');
    expect(pollCalls).toBe(1);
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'token_revoked' });
    expect(pollCalls).toBe(1);
  });

  it('rate limiting returns the reset time and holds ticks until then', async () => {
    reset();
    const s = await seed();
    const resetAt = new Date(nowMs + 120_000);
    pollImpl = rateLimited(resetAt.toISOString());
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'rate_limited', until: resetAt.toISOString() });
    const cur = await cursorOf(s);
    expect([cur.pausedReason, cur.nextPollAt?.getTime()]).toEqual(['rate_limited', resetAt.getTime()]);
    advance(60);
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect(pollCalls).toBe(1);
  });

  it('network errors back off 600, 1200, 2400 s at a 300 s interval, capped at 3600, and a tick too early is skipped', async () => {
    reset();
    const s = await seed();
    pollImpl = async () => {
      throw new Error('ECONNRESET https://api.example/?token=SECRET');
    };
    const next = async () => (await cursorOf(s)).nextPollAt!.getTime() - nowMs;
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 600 });
    expect(await next()).toBe(600_000);
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('skipped'); // before next_poll_at
    expect(pollCalls).toBe(1);
    advance(300);
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 1200 });
    advance(1200);
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 2400 });
    expect(await next()).toBe(2_400_000);
    advance(2400);
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 3600 });
    const cur = await cursorOf(s);
    expect(cur.failures).toBe(4);
    expect(cur.lastError).toBe('poll failed (network or provider error)');
    expect(cur.lastError).not.toContain('SECRET');
  });

  it('rate_limited backs off until retryAfter, and falls back to a back-off when the plugin gives no time', async () => {
    reset();
    const s = await seed();
    const retryAfter = new Date(nowMs + 90_000).toISOString();
    pollImpl = rateLimited(retryAfter);
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'rate_limited', until: retryAfter });
    expect((await cursorOf(s)).nextPollAt?.toISOString()).toBe(retryAfter);
    advance(89);
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect(pollCalls).toBe(1);

    const none = await seed();
    pollImpl = rateLimited();
    expect(await pollOnce(deps(), none)).toEqual({ backoffSeconds: 600 });
    expect((await cursorOf(none)).pausedReason).toBeNull();
  });

  it('a connection that cannot be loaded backs off instead of failing the tick', async () => {
    reset();
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(connections).set({ provider: 'removed-plugin' }).where(eq(connections.orgId, s.orgId)),
    );
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 600 });
    expect(pollCalls).toBe(0);
  });

  it('BR-15: a connector disabled for the org is not polled, takes no comment and starts no run', async () => {
    reset();
    const s = await seed();
    await comment(s);
    const availability = new FakePluginAvailability();
    await availability.setOrg(s.orgId, 'fake-board', false, 'test');
    await availability.setOrg(s.orgId, 'fake-code', false, 'test');
    await pollOnce(deps({ host: stubHost(availability) }), s);
    expect(pollCalls).toBe(0);
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it('rate limit reset times are validated: NaN backs off, past clamps to now, far future clamps to the cap', async () => {
    reset();
    const nan = await seed();
    pollImpl = rateLimited('not a time');
    expect(await pollOnce(deps(), nan)).toEqual({ backoffSeconds: 600 });
    expect((await cursorOf(nan)).pausedReason).toBeNull();

    const past = await seed();
    pollImpl = rateLimited(new Date(nowMs - 86_400_000).toISOString());
    expect(await pollOnce(deps(), past)).toEqual({ pause: 'rate_limited', until: new Date(nowMs).toISOString() });

    const far = await seed();
    pollImpl = rateLimited(new Date(nowMs + 365 * 86_400_000).toISOString());
    const cap = Math.max(config.POLL_MAX_BACKOFF_SECONDS, 3600) * 1000;
    expect(await pollOnce(deps(), far)).toEqual({ pause: 'rate_limited', until: new Date(nowMs + cap).toISOString() });
    expect((await cursorOf(far)).nextPollAt?.getTime()).toBe(nowMs + cap);
  });

  it('a processTicketEvent failure records a back-off and does not save the cursor', async () => {
    reset();
    const s = await seed();
    const before = await cursorOf(s);
    pollImpl = async () => ({
      kind: 'events',
      cursor: { since: new Date(nowMs + 5000).toISOString(), etag: 'new' },
      events: [
        {
          // NUL bytes are rejected by Postgres text columns: the inbound insert itself fails.
          deliveryId: 'poll-\u0000bad',
          commentId: 'c1',
          externalId: `fake-${s.orgId}`,
          path: s.repoPath,
          ticketRef: '7',
          body: '/code-review',
          author: 'alice',
          authorTrusted: true,
          createdAt: new Date(nowMs).toISOString(),
        },
      ],
    });
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 600 });
    const after = await cursorOf(s);
    expect(after.since?.getTime()).toBe(before.since?.getTime());
    expect(after.etag).toBe(before.etag);
    expect(after.failures).toBe(1);
  });

  it('a success clears last_error, failures and next_poll_at', async () => {
    reset();
    const s = await seed();
    pollImpl = async () => {
      throw new Error('boom');
    };
    await pollOnce(deps(), s);
    advance(600);
    pollImpl = undefined;
    expect(await pollOnce(deps(), s)).toBe('ok');
    const cur = await cursorOf(s);
    expect([cur.failures, cur.lastError, cur.nextPollAt]).toEqual([0, null, null]);
  });

  it('is a no-op and deletes its own schedule when the project is gone or no longer polling', async () => {
    reset();
    const gone = { orgId: randomUUID(), projectId: randomUUID() };
    expect(await pollOnce(deps(), gone)).toBe('ok');
    const webhook = await seed({ mode: 'webhook' });
    await comment(webhook);
    expect(await pollOnce(deps(), webhook)).toBe('ok');
    expect(await runsOf(webhook)).toHaveLength(0);
    expect(pollCalls).toBe(0);
    expect(scheduleCalls).toEqual([`remove:${gone.projectId}`, `remove:${webhook.projectId}`]);
    // Deleting the schedule failing is tolerated.
    const failing = deps({ schedules: { ...schedules, remove: async () => Promise.reject(new Error('down')) } });
    expect(await pollOnce(failing, gone)).toBe('ok');
  });
});

describe('pollOnce: trigger mode per side', () => {
  it('a mixed project with board Webhook and code Polling polls only the code side', async () => {
    reset();
    const s = await seed({ mixed: true, mode: 'webhook', codeMode: 'polling' });
    await comment(s);
    codePollImpl = codeFeed([codeComment(s, nowMs + 5000)]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollCalls).toBe(0);
    expect(codePollInputs).toHaveLength(1);
    expect((await runsOf(s)).map((r) => r.ticketSide)).toEqual(['code']);
    expect(scheduleCalls).toEqual([]);
  });

  it('#772: with the board side off and the code side Polling, only the code side is polled', async () => {
    reset();
    const s = await seed({ mixed: true, mode: 'none', codeMode: 'polling' });
    await comment(s);
    codePollImpl = codeFeed([codeComment(s, nowMs + 5000)]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollCalls).toBe(0);
    expect(codePollInputs).toHaveLength(1);
    expect((await runsOf(s)).map((r) => r.ticketSide)).toEqual(['code']);
    expect(scheduleCalls).toEqual([]);
  });

  it('interval per side: code 300 is due, board 1800 is not', async () => {
    reset();
    const s = await seed({ mixed: true, interval: 1800, codeInterval: 300 });
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollCalls, codePollInputs.length]).toEqual([1, 1]);
    // 290 s is inside the 10% tolerance of the 300 s code interval and far from the 1800 s board interval.
    advance(290);
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect([pollCalls, codePollInputs.length]).toEqual([1, 2]);
    advance(1500);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollCalls, codePollInputs.length]).toEqual([2, 3]);
  });

  it('a side is not polled before its interval minus the 10% tolerance has passed', async () => {
    reset();
    const s = await seed({ mixed: true, interval: 300, codeInterval: 300 });
    expect(await pollOnce(deps(), s)).toBe('ok');
    advance(200);
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect([pollCalls, codePollInputs.length]).toEqual([1, 1]);
  });

  it('a manual check polls a side whose last poll was just now (a switch to Polling sets it)', async () => {
    reset();
    const s = await seed({ interval: 300 });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ lastPolledAt: new Date(nowMs) })
        .where(eq(pollCursors.projectId, s.projectId)),
    );
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect(pollCalls).toBe(0);
    expect(await pollOnce(deps(), { ...s, manual: true })).toBe('ok');
    expect(pollCalls).toBe(1);
  });

  it('a side switched to Polling (lastPolledAt equals since) is polled on the first tick, not after 0.9 of an interval', async () => {
    reset();
    const s = await seed({ interval: 300 });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ since: new Date(nowMs), lastPolledAt: new Date(nowMs) })
        .where(eq(pollCursors.projectId, s.projectId)),
    );
    advance(1);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollCalls).toBe(1);
    // A real poll moves lastPolledAt past since, so the interval gate applies again.
    advance(10);
    expect(await pollOnce(deps(), s)).toBe('skipped');
    expect(pollCalls).toBe(1);
  });

  it('a manual check still honours a back-off window and a revoked token', async () => {
    reset();
    const s = await seed({ interval: 300 });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ lastPolledAt: new Date(nowMs), nextPollAt: new Date(nowMs + 600_000), failures: 1 })
        .where(eq(pollCursors.projectId, s.projectId)),
    );
    expect(await pollOnce(deps(), { ...s, manual: true })).toBe('skipped');
    await withOrg(db, s.orgId, (tx) =>
      tx.update(pollCursors).set({ pausedReason: 'token_revoked' }).where(eq(pollCursors.projectId, s.projectId)),
    );
    expect(await pollOnce(deps(), { ...s, manual: true })).toEqual({ pause: 'token_revoked' });
    expect(pollCalls).toBe(0);
  });

  it('a Webhook side is never polled by the schedule, and a project with no Polling side removes its schedule', async () => {
    reset();
    const s = await seed({ mixed: true, mode: 'webhook', codeMode: 'webhook' });
    await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollCalls, codePollInputs.length]).toEqual([0, 0]);
    expect(scheduleCalls).toEqual([`remove:${s.projectId}`]);
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('finalSides [board] polls the board once even in Webhook mode and keeps the schedule', async () => {
    reset();
    const s = await seed({ mode: 'webhook' });
    await comment(s);
    expect(await pollOnce(deps(), { ...s, finalSides: ['board'] })).toBe('ok');
    expect(pollCalls).toBe(1);
    expect(await runsOf(s)).toHaveLength(1);
    expect(scheduleCalls).toEqual([]);
  });

  it('finalSides [code] polls only the code side of a mixed project, whatever the modes', async () => {
    reset();
    const s = await seed({ mixed: true, mode: 'polling', codeMode: 'webhook' });
    codePollImpl = codeFeed([codeComment(s, nowMs + 5000)]);
    expect(await pollOnce(deps(), { ...s, finalSides: ['code'] })).toBe('ok');
    expect([pollCalls, codePollInputs.length]).toEqual([0, 1]);
    expect((await runsOf(s)).map((r) => r.ticketSide)).toEqual(['code']);
  });

  it('a final poll never pauses: a revoked or rate-limited side is logged and answers ok', async () => {
    reset();
    const s = await seed({ mode: 'webhook' });
    pollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), { ...s, finalSides: ['board'] })).toBe('ok');
    expect(scheduleCalls).toEqual([]);

    const r = await seed({ mode: 'webhook' });
    pollImpl = rateLimited(new Date(nowMs + 120_000).toISOString());
    expect(await pollOnce(deps(), { ...r, finalSides: ['board'] })).toBe('ok');
    expect(scheduleCalls).toEqual([]);
  });

  it('a final poll polls a side that is inside its interval or back-off window', async () => {
    reset();
    const s = await seed({ mode: 'webhook', interval: 1800 });
    expect(await pollOnce(deps(), { ...s, finalSides: ['board'] })).toBe('ok');
    advance(5);
    await comment(s);
    expect(await pollOnce(deps(), { ...s, finalSides: ['board'] })).toBe('ok');
    expect(pollCalls).toBe(2);
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('an input without finalSides polls a Polling board as before', async () => {
    reset();
    const s = await seed();
    await comment(s);
    expect(await pollOnce(deps(), { orgId: s.orgId, projectId: s.projectId })).toBe('ok');
    expect(pollCalls).toBe(1);
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('a revoked code side that is the only polled side pauses the schedule', async () => {
    reset();
    const s = await seed({ mixed: true, mode: 'webhook', codeMode: 'polling' });
    codePollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'token_revoked' });
    expect((await cursorsOf(s, 'code'))[0]!.pausedReason).toBe('token_revoked');
  });

  it('a rate-limited board still pauses the schedule when both sides poll', async () => {
    reset();
    const s = await seed({ mixed: true });
    pollImpl = rateLimited(new Date(nowMs + 120_000).toISOString());
    expect(await pollOnce(deps(), s)).toMatchObject({ pause: 'rate_limited' });
  });
});

describe('pollOnce: suspended organization', () => {
  const setStatus = (orgId: string, status: 'active' | 'suspended') =>
    admin.query(
      `insert into organization (id, name, slug, created_at, status, suspended_at)
       values ($1, $1, $1, now(), $2, case when $2 = 'suspended' then now() end)
       on conflict (id) do update set status = excluded.status, suspended_at = excluded.suspended_at`,
      [orgId, status],
    );

  it('the cursor moves past a suspended org comments and nothing replays after reactivation', async () => {
    reset();
    nowMs = Date.now(); // earlier tests moved the clock; comments in the fake board carry real time
    const s = await seed();
    await setStatus(s.orgId, 'suspended');
    const c = await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);
    expect((await cursorOf(s)).since?.toISOString()).toBe(c.createdAt);
    const inbound = await withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents));
    expect(inbound.map((e) => e.outcome)).toEqual(['ignored_org_suspended']);

    await setStatus(s.orgId, 'active');
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(0);
    expect(started).toHaveLength(0);

    advance(300);
    await comment(s);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
  });
});

describe('pollOnce: a side that needs reconnect and projects with a side not set (BR-30, BR-31, BR-42, BR-46)', () => {
  const inboundOf = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents).where(eq(inboundEvents.projectId, s.projectId)));
  /** What the reconnect does to a side's cursor (the connection route clears the revoked pause). */
  const reconnected = (s: Seed, side: 'board' | 'code') =>
    withOrg(db, s.orgId, (tx) =>
      tx
        .update(pollCursors)
        .set({ pausedReason: null, lastError: null, failures: 0, nextPollAt: null })
        .where(and(eq(pollCursors.projectId, s.projectId), eq(pollCursors.side, side))),
    );

  it('BR-30: a needs-reconnect side pauses with the reason, Check now is refused, the other side is unaffected and it resumes after the reconnect', async () => {
    reset();
    const s = await seed({ mixed: true });
    await comment(s);
    codePollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), s)).toBe('ok');
    const code = (await cursorsOf(s, 'code'))[0]!;
    expect([code.pausedReason, code.lastError]).toEqual([
      'token_revoked',
      'connection credentials were rejected by the provider',
    ]);
    // The board side was polled and started its run.
    expect(await runsOf(s)).toHaveLength(1);
    expect((await cursorOf(s)).pausedReason).toBeNull();

    // Check now on the paused side is refused with the pause and does not call the provider.
    advance(300);
    codePollImpl = codeFeed([codeComment(s, nowMs + 5000)]);
    expect(await pollOnce(deps(), { ...s, manual: true })).toBe('ok');
    expect(codePollInputs).toHaveLength(1);
    expect(await runsOf(s)).toHaveLength(1);

    // After the reconnect the next cycle polls the side again and the warning clears.
    await reconnected(s, 'code');
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs).toHaveLength(2);
    expect((await runsOf(s)).map((r) => r.ticketSide).sort()).toEqual(['board', 'code']);
    expect((await cursorsOf(s, 'code'))[0]).toMatchObject({ pausedReason: null, lastError: null });
  });

  it('BR-30: a project with one connection that needs reconnect asks for a pause, refuses Check now and resumes after the reconnect', async () => {
    reset();
    const s = await seed();
    await comment(s);
    pollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'token_revoked' });
    expect(await pollOnce(deps(), { ...s, manual: true })).toEqual({ pause: 'token_revoked' });
    expect(pollCalls).toBe(1);
    await reconnected(s, 'board');
    pollImpl = undefined;
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
    expect((await cursorOf(s)).pausedReason).toBeNull();
  });

  it('BR-31: a new board is polled from its current state and tickets of the old board start no run', async () => {
    reset();
    const s = await seed();
    const old = await comment(s);
    // The project is switched to a new board: the path changes and its cursor restarts at that moment.
    const newBoard = `${s.repoPath}-new-board`;
    advance(60);
    await withOrg(db, s.orgId, async (tx) => {
      await tx.update(projects).set({ boardPath: newBoard }).where(eq(projects.id, s.projectId));
      await tx
        .update(pollCursors)
        .set({ since: new Date(nowMs), lastPolledAt: new Date(nowMs), etag: null })
        .where(eq(pollCursors.projectId, s.projectId));
    });
    // A comment already on the new board before the switch is not replayed; the old board's comment is never asked for.
    boardComments.push({
      ...old,
      deliveryId: 'poll-before-switch',
      commentId: 'before-switch',
      path: newBoard,
      createdAt: new Date(nowMs - 30_000).toISOString(),
    });
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollInputs.map((i) => i.boardPath)).toEqual([newBoard]);
    expect(pollInputs[0]!.cursor.since).toBe(new Date(nowMs - 300_000).toISOString());
    expect(await runsOf(s)).toHaveLength(0);
    expect(await inboundOf(s)).toHaveLength(0);
    // A comment written on the new board after the switch starts a run.
    advance(300);
    boardComments.push({
      ...old,
      deliveryId: 'poll-after-switch',
      commentId: 'after-switch',
      path: newBoard,
      createdAt: new Date(nowMs).toISOString(),
    });
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('BR-42: a repository with no board does no board polling, takes no intake and records nothing for the board', async () => {
    reset();
    const s = await seed({ only: 'code' });
    await comment(s);
    codePollImpl = codeFeed([]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollInputs).toHaveLength(0);
    expect(codePollInputs).toHaveLength(1);
    // The board cursor row the seed made is never touched: no board poll happened.
    expect((await cursorsOf(s, 'board')).map((c) => c.lastPolledAt)).toEqual([null]);
    expect(await runsOf(s)).toHaveLength(0);
    expect(await inboundOf(s)).toHaveLength(0);
  });

  it('BR-42: a project with no side set polls nothing and removes its schedule', async () => {
    reset();
    const s = await seed({ only: 'board' });
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ boardConnectionId: null, boardPath: '' }).where(eq(projects.id, s.projectId)),
    );
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollCalls, codePollInputs.length]).toEqual([0, 0]);
    expect(scheduleCalls).toEqual([`remove:${s.projectId}`]);
    expect(await runsOf(s)).toHaveLength(0);
    expect(await inboundOf(s)).toHaveLength(0);
  });

  it('BR-46: a board that needs reconnect takes no intake, but pull request commands on the working repository still start runs', async () => {
    reset();
    const s = await seed({ mixed: true });
    await comment(s);
    codePollImpl = codeFeed([codeComment(s, nowMs + 5000)]);
    pollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    // The pause is the board's own: the schedule keeps ticking for the repository side.
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect((await cursorOf(s)).pausedReason).toBe('token_revoked');
    expect((await runsOf(s)).map((r) => [r.ticketSide, r.ticketKind])).toEqual([['code', 'pr']]);
    expect(scheduleCalls).toEqual([]);
  });

  it('BR-46: a repository that needs reconnect starts no run while the board keeps taking intake', async () => {
    reset();
    const s = await seed({ mixed: true });
    await comment(s);
    codePollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect((await cursorsOf(s, 'code'))[0]!.pausedReason).toBe('token_revoked');
    expect((await runsOf(s)).map((r) => r.ticketSide)).toEqual(['board']);
    // The next cycle does not ask the revoked repository again.
    advance(300);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs).toHaveLength(1);
  });
});

describe('pollOnce: one connection, a trigger mode per side', () => {
  /** A comment on a pull request of the repository, as the one connection reports it to either poll. */
  const prComment = (s: Seed, createdAtMs = nowMs + 5000): BoardEvent => ({
    ...codeComment(s, createdAtMs),
    externalId: `fake-${s.orgId}`,
    ticketKind: 'pr',
  });
  const moveBoard = (s: Seed) =>
    withOrg(db, s.orgId, (tx) =>
      tx
        .update(projects)
        .set({ boardPath: `acme/board-${s.projectId}` })
        .where(eq(projects.id, s.projectId)),
    );
  const inboundOf = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents).where(eq(inboundEvents.projectId, s.projectId)));
  const sidesOfRuns = async (s: Seed) => (await runsOf(s)).map((r) => [r.ticketSide, r.ticketKind]).sort();

  it('BR-2: with the board in another repository, a pull request comment of the repository is read', async () => {
    reset();
    const s = await seed();
    await moveBoard(s);
    codePollImpl = codeFeed([prComment(s)]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await sidesOfRuns(s)).toEqual([['code', 'pr']]);
  });

  it('BR-5, BR-10: both sides polling one repository start one run per comment', async () => {
    reset();
    const s = await seed();
    const pr = prComment(s);
    boardComments.push(pr);
    codePollImpl = codeFeed([pr]);
    await comment(s);
    boardComments.at(-1)!.ticketKind = 'issue';
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(await sidesOfRuns(s)).toEqual([
      ['board', 'issue'],
      ['code', 'pr'],
    ]);
    expect(await inboundOf(s)).toHaveLength(2);
  });

  it('BR-9: the board poll leaves a pull request comment to a Webhook repository side', async () => {
    reset();
    const s = await seed({ mode: 'polling', codeMode: 'webhook' });
    boardComments.push(prComment(s));
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(codePollInputs).toHaveLength(0);
    expect(await runsOf(s)).toHaveLength(0);
    expect(await inboundOf(s)).toHaveLength(0);
  });

  it('BR-9: with the board on Webhook only the repository side is polled', async () => {
    reset();
    const s = await seed({ mode: 'webhook', codeMode: 'polling' });
    codePollImpl = codeFeed([prComment(s)]);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect(pollInputs).toHaveLength(0);
    expect(await sidesOfRuns(s)).toEqual([['code', 'pr']]);
  });

  it('BR-9: each side has its own interval and back-off', async () => {
    reset();
    const s = await seed({ interval: 300, codeInterval: 900 });
    pollImpl = async () => {
      throw new Error('network');
    };
    expect(await pollOnce(deps(), s)).toEqual({ backoffSeconds: 600 });
    expect([(await cursorOf(s)).failures, (await cursorsOf(s, 'code'))[0]!.failures]).toEqual([1, 0]);
    pollImpl = undefined;
    advance(600);
    expect(await pollOnce(deps(), s)).toBe('ok');
    expect([pollInputs.length, codePollInputs.length]).toEqual([2, 1]);
  });

  it('BR-9: the final poll is only for the side that left Polling', async () => {
    reset();
    const s = await seed({ mode: 'polling', codeMode: 'webhook' });
    expect(await pollOnce(deps(), { ...s, finalSides: ['code'] })).toBe('ok');
    expect([pollInputs.length, codePollInputs.length]).toEqual([0, 1]);
  });

  it('BR-9: a Check now of one side polls only that side and never pauses the board schedule for the repository', async () => {
    reset();
    const s = await seed();
    codePollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    expect(await pollOnce(deps(), { ...s, manual: true, side: 'code' })).toBe('skipped');
    expect([pollInputs.length, codePollInputs.length]).toEqual([0, 1]);
    expect(await pollOnce(deps(), { ...s, manual: true, side: 'board' })).toBe('ok');
    expect([pollInputs.length, codePollInputs.length]).toEqual([1, 1]);
  });

  it('BR-9: a Check now of a side that is not polled keeps the schedule of the other', async () => {
    reset();
    const s = await seed({ mode: 'polling', codeMode: 'webhook' });
    expect(await pollOnce(deps(), { ...s, manual: true, side: 'code' })).toBe('skipped');
    expect([pollInputs.length, codePollInputs.length]).toEqual([0, 0]);
    expect(scheduleCalls).toEqual([]);
  });

  it('a repository-only project resumes after a rate limit', async () => {
    reset();
    const s = await seed({ only: 'code' });
    await withOrg(db, s.orgId, (tx) => tx.delete(pollCursors).where(eq(pollCursors.projectId, s.projectId)));
    const resetAt = new Date(nowMs + 120_000);
    codePollImpl = rateLimited(resetAt.toISOString());
    expect(await pollOnce(deps(), s)).toEqual({ pause: 'rate_limited', until: resetAt.toISOString() });
    expect(await resumePollSchedule(deps(), s)).toEqual({ waitUntil: resetAt.toISOString() });
    advance(121);
    expect(await resumePollSchedule(deps(), s)).toEqual({ resumed: true });
    expect((await cursorsOf(s, 'code'))[0]).toMatchObject({ pausedReason: null, nextPollAt: null });
    expect(scheduleCalls).toEqual([`unpause:${s.projectId}`]);
  });
});

describe('pause helpers', () => {
  it('pausePollSchedule pauses and starts the resume timer only for rate limits', async () => {
    reset();
    const s = await seed();
    await pausePollSchedule(deps(), { ...s, note: 'token revoked' });
    await pausePollSchedule(deps(), { ...s, note: 'rate limited', resumeAt: '2030-01-01T00:00:00.000Z' });
    expect(scheduleCalls).toEqual([
      `pause:${s.projectId}:token revoked`,
      `pause:${s.projectId}:rate limited`,
      `resume:${s.projectId}:2030-01-01T00:00:00.000Z`,
    ]);
  });

  it('resumePollSchedule unpauses and clears a rate-limit pause, but never a token_revoked one', async () => {
    reset();
    const rl = await seed();
    await withOrg(db, rl.orgId, (tx) =>
      tx.update(pollCursors).set({ pausedReason: 'rate_limited', nextPollAt: new Date(nowMs - 1000) }),
    );
    expect(await resumePollSchedule(deps(), rl)).toEqual({ resumed: true });
    expect(await cursorOf(rl)).toMatchObject({ pausedReason: null, nextPollAt: null });
    const rv = await seed();
    await withOrg(db, rv.orgId, (tx) => tx.update(pollCursors).set({ pausedReason: 'token_revoked' }));
    expect(await resumePollSchedule(deps(), rv)).toEqual({ resumed: false });
    expect((await cursorOf(rv)).pausedReason).toBe('token_revoked');
    expect(scheduleCalls).toEqual([`unpause:${rl.projectId}`]);
  });

  it('resumePollSchedule sleeps again when a later rate limit moved next_poll_at, and skips deleted projects', async () => {
    reset();
    const s = await seed();
    const later = new Date(nowMs + 90_000);
    await withOrg(db, s.orgId, (tx) => tx.update(pollCursors).set({ pausedReason: 'rate_limited', nextPollAt: later }));
    expect(await resumePollSchedule(deps(), s)).toEqual({ waitUntil: later.toISOString() });
    expect((await cursorOf(s)).pausedReason).toBe('rate_limited');
    expect(scheduleCalls).toEqual([]);
    expect(await resumePollSchedule(deps(), { orgId: randomUUID(), projectId: randomUUID() })).toEqual({
      resumed: false,
    });
  });
});

describe('PollOnceWorkflow against a Temporal server', () => {
  let env: TestWorkflowEnvironment;
  let worker: Worker;
  let done: Promise<void>;
  beforeAll(async () => {
    env = await createLocalTestEnv();
    const d = deps({ clock: { now: () => new Date() }, schedules: pollScheduleOps(env.client) });
    worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: TASK_QUEUE,
      workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)),
      activities: {
        pollOnce: (i: PollInput) => pollOnce(d, i),
        pausePollSchedule: (i: Parameters<typeof pausePollSchedule>[1]) => pausePollSchedule(d, i),
        resumePollSchedule: (i: PollInput) => resumePollSchedule(d, i),
      },
    });
    done = worker.run();
  }, 240_000);
  afterAll(async () => {
    worker?.shutdown();
    await done;
    await env?.teardown();
  });

  const makeSchedule = async (s: Seed) =>
    env.client.schedule.create({
      scheduleId: pollScheduleId(s.projectId),
      spec: { intervals: [{ every: 3_600_000 }] },
      state: { paused: false },
      action: {
        type: 'startWorkflow',
        workflowType: WORKFLOW.pollOnce,
        taskQueue: TASK_QUEUE,
        args: [{ orgId: s.orgId, projectId: s.projectId }],
      },
    });
  const paused = async (s: Seed) =>
    (await env.client.schedule.getHandle(pollScheduleId(s.projectId)).describe()).state.paused;
  const until = async <T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (ok(v)) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('timed out');
  };

  it('revoked credentials pause the Schedule and record paused_reason', async () => {
    reset();
    const s = await seed();
    await makeSchedule(s);
    pollImpl = async () => {
      throw new ProviderReauthRequiredError();
    };
    const outcome = await env.client.workflow.execute(WORKFLOW.pollOnce, {
      taskQueue: TASK_QUEUE,
      workflowId: `t-revoked-${s.projectId}`,
      args: [s],
    });
    expect(outcome).toEqual({ pause: 'token_revoked' });
    expect(await paused(s)).toBe(true);
    expect((await cursorOf(s)).pausedReason).toBe('token_revoked');
  });

  it('rate limiting pauses the Schedule and the one-shot timer unpauses it at the reset time', async () => {
    reset();
    const s = await seed();
    await makeSchedule(s);
    const resetAt = new Date(Date.now() + 2000);
    pollImpl = rateLimited(resetAt.toISOString());
    await env.client.workflow.execute(WORKFLOW.pollOnce, {
      taskQueue: TASK_QUEUE,
      workflowId: `t-rl-${s.projectId}`,
      args: [s],
    });
    expect(await paused(s)).toBe(true);
    await until(
      () => paused(s),
      (p) => !p,
    );
    expect((await cursorOf(s)).pausedReason).toBeNull();
  });
});
