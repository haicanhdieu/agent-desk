import { createHash, randomBytes, randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { z } from 'zod';
import {
  AccessDto,
  AssignmentDto,
  IgnoredEventDto,
  RuleDto,
  RunNowResponse,
  RunListResponse,
  pageOf,
  type RunDto,
} from '@agentdesk/contracts';
import {
  API,
  CommentResult,
  mapProviderUser,
  newProviderUser,
  ok,
  postFakeComment,
  runOf,
  waitForStatus,
} from './helpers';
import { REPO_P1, REPO_P2, buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';

/*
 * Local end-to-end for trigger comments and the owners of the runs they start (ADR-0106:
 * BR-12, BR-13, BR-15, BR-18; the bot follow-up cases BR-53, BR-71, BR-72 and BO come from the RBAC
 * spec). A run starts for a trigger comment only when its author's provider user id is mapped, on the event's
 * connection, to a user who holds run:create on the project, and shows that user as its owner; a bot comment takes the
 * owner of the single run that wrote it. BR-71's ownerless-origin part is not e2e (no product path makes an
 * ownerless run). Every case runs in a fresh org (`buildCast`); comments come in through the fake provider with an
 * explicit author login and provider user id.
 *
 * TC-15.2 (member role without run:create): the role matrix gives the member role run:create (migration 0026), so the
 * case is proved with a mapped member whose only assignment was revoked, who holds no run:create.
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

let cast: Cast;
/** The cast to dispose: unset until a build succeeded, and again after its disposal, so a failed build never disposes a stale one. */
let built: Cast | undefined;
/** Runs a case started (besides the cast's own): cancelled after it, whatever its result. */
let started: string[] = [];
/** Rules a case added to P1 (besides the cast's own): removed after it. */
let addedRules: string[] = [];

test.beforeEach(async ({ browser }) => {
  built = undefined;
  started = [];
  addedRules = [];
  built = await buildCast(browser);
  cast = built;
});

test.afterEach(async () => {
  const done = built;
  built = undefined;
  if (done) {
    for (const run of started) await done.o.api.post(`/api/runs/${run}/cancel`).catch(() => null);
    for (const rule of addedRules) await done.o.api.delete(`/api/rules/${rule}`).catch(() => null);
    await disposeCast(done);
  }
});

/** The text of the trigger command: the prompt rule `/rbac-run` every cast project has. */
const TRIGGER = '/rbac-run';
/**
 * The command a run's agent writes on its own ticket. It is a second rule of P1: RB (started by `/rbac-run`) is still
 * active on that ticket, and the router never starts a second run of the same rule on a ticket that has an active one.
 */
const FOLLOW_UP = '/rbac-follow';
/** The login the fake board gives the desk's own comments (the default `BOT_NAME`). */
const BOT = 'agentdesk[bot]';

const NOT_PERMITTED = 'ignored_owner_not_permitted';
/** The intake outcome for an author with no mapping on the event's connection (the stored name predates mappings). */
const UNMAPPED = 'ignored_owner_unlinked';

async function runsOf(who: Actor, projectId: string): Promise<RunListResponse['items']> {
  return RunListResponse.parse(
    await ok(await who.api.get(`/api/projects/${projectId}/runs?filter=all&pageSize=100`), 200, 'run list'),
  ).items;
}

/** A stored ticket ref names the ticket number; the fake provider writes it as `#N` (earlier stored form: `N`). */
const isTicket = (ref: string | null, ticketNumber: number): boolean =>
  ref !== null && ref.replace(/^#/, '') === String(ticketNumber);

const idsOf = (runs: { id: string }[]): string[] => runs.map((r) => r.id).sort();

async function ignoredOf(who: Actor, projectId: string): Promise<IgnoredEventDto[]> {
  return pageOf(IgnoredEventDto).parse(
    await ok(await who.api.get(`/api/projects/${projectId}/ignored?pageSize=100`), 200, 'ignored list'),
  ).items;
}

/** What the desk posted on a ticket of the repo (the fake provider's posted list): its replies to a commenter. */
async function repliesOn(who: Actor, repoPath: string, ticket: number): Promise<string[]> {
  const res = await ok(await who.api.get(`/dev/fake/posted?repoPath=${encodeURIComponent(repoPath)}`), 200, 'posted');
  return z
    .array(z.object({ ticketRef: z.string(), body: z.string() }))
    .parse(res)
    .filter((c) => isTicket(c.ticketRef, ticket))
    .map((c) => c.body);
}

/** A ticket on the fake board (a pull request unless `kind` says issue), made as `who`; returns its number. `linked`: the issues a PR closes. */
async function newTicket(
  who: Actor,
  repoPath: string,
  opts: { kind?: 'issue' | 'pr'; linked?: number[] } = {},
): Promise<number> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await who.api.post('/dev/fake/tickets', {
      data: {
        repoPath,
        number,
        kind: opts.kind ?? 'pr',
        title: `rbac trigger ${randomBytes(3).toString('hex')}`,
        ...(opts.linked ? { linked: opts.linked } : {}),
      },
    }),
    201,
    'fake ticket',
  );
  return number;
}

/** Posts the trigger command on the ticket through the fake provider as `author`; the session is only the way in. */
/** Who writes a comment at the fake provider: the login the ignored list shows, and the provider user id the mapping is keyed by. */
interface Commenter {
  login: string;
  /** Absent for a bot, an app or a ghost: they carry no provider user id. */
  id?: string;
  kind?: 'user' | 'bot';
}

/** The mapped provider users, by person (each case builds a new cast, so a person is mapped once per case). */
const mappedAs = new WeakMap<Actor, Commenter>();

/** The person's own provider user on P1's fake connection: mapped by O the first time it is asked for. */
async function commenterOf(c: Cast, who: Actor): Promise<Commenter> {
  const known = mappedAs.get(who);
  if (known) return known;
  const { providerUserId, providerLogin } = newProviderUser();
  await mapProviderUser(c.o.api, {
    projectId: c.p1,
    connectionId: c.connectionId,
    providerUserId,
    login: providerLogin,
    userId: who.userId,
  });
  // A project owns its connection: the same account is mapped on P2's connection, or a comment there is unlinked.
  await mapProviderUser(c.o.api, {
    projectId: c.p2,
    connectionId: c.connectionIdP2,
    providerUserId,
    login: providerLogin,
    userId: who.userId,
  });
  const made: Commenter = { login: providerLogin, id: providerUserId };
  mappedAs.set(who, made);
  return made;
}

/** A provider user nobody mapped (someone else's account). */
function strangerOf(login?: string): Commenter {
  const { providerUserId, providerLogin } = newProviderUser();
  return { login: login ?? providerLogin, id: providerUserId };
}

/** The desk's own comments: a bot author carries no provider user id. */
const BOT_COMMENTER: Commenter = { login: BOT, kind: 'bot' };

async function commentAs(
  session: Actor,
  author: Commenter,
  projectId: string,
  repoPath: string,
  ticketNumber: number,
  deliver: 'webhook' | 'poll',
  command: string = TRIGGER,
): Promise<z.infer<typeof CommentResult>> {
  return postFakeComment(session.api, {
    side: 'code',
    repoPath,
    ticketRef: String(ticketNumber),
    body: command,
    authorHandle: author.login,
    ...(author.id === undefined ? {} : { authorId: author.id }),
    authorKind: author.kind ?? 'user',
    projectId,
    deliver,
  });
}

/** O adds the prompt rule `/rbac-follow` to P1 (the follow-up command an agent writes). */
async function addFollowUpRule(c: Cast): Promise<void> {
  const rule = RuleDto.parse(
    await ok(
      await c.o.api.post(`/api/projects/${c.p1}/rules`, {
        data: {
          trigger: { type: 'command', command: FOLLOW_UP.slice(1), labelFilter: [], target: 'any' },
          enabled: true,
          kind: 'prompt',
          prompt: 'Reply with one short sentence.',
        },
      }),
      201,
      'create follow-up rule',
    ),
  );
  addedRules.push(rule.id);
}

/** The runs of the project that were started for the ticket. */
async function runsOnTicket(who: Actor, projectId: string, ticketNumber: number): Promise<RunListResponse['items']> {
  return (await runsOf(who, projectId)).filter((r) => isTicket(r.ticket?.ref ?? null, ticketNumber));
}

/** The run that appears for the ticket in the project (as `who` sees the list); remembered for cancelling. */
async function awaitRunOn(who: Actor, projectId: string, ticketNumber: number): Promise<RunDto> {
  await expect
    .poll(async () => (await runsOnTicket(who, projectId, ticketNumber)).length, {
      timeout: 60_000,
      intervals: [500, 1000],
    })
    .toBe(1);
  const run = (await runsOnTicket(who, projectId, ticketNumber))[0];
  expect(run, 'the run for the ticket').toBeTruthy();
  started.push(run?.id ?? '');
  return runOf(who.page, run?.id ?? '');
}

/**
 * Waits for the intake to have processed the comment (its entry in the project's ignored list, read as `who`), then
 * asserts the outcome and the commenter, and that the ignored entry is the only one for that ticket.
 */
async function expectIgnored(
  who: Actor,
  projectId: string,
  ticketNumber: number,
  author: string,
  outcome: typeof NOT_PERMITTED | typeof UNMAPPED,
): Promise<void> {
  const forTicket = async (): Promise<IgnoredEventDto[]> =>
    (await ignoredOf(who, projectId)).filter((e) => isTicket(e.ticketRef, ticketNumber));
  await expect.poll(async () => (await forTicket()).length, { timeout: 60_000, intervals: [500, 1000] }).toBe(1);
  const [entry] = await forTicket();
  expect(entry?.outcome, 'the ignored list shows the outcome').toBe(outcome);
  expect(entry?.author, 'the ignored entry names the commenter').toBe(author);
}

/** The runs of the project are exactly `ids`: no run started for the ticket (or anywhere else in the project). */
async function expectRuns(who: Actor, projectId: string, ids: string[], ticketNumber: number): Promise<void> {
  const runs = await runsOf(who, projectId);
  expect(
    runs.filter((r) => isTicket(r.ticket?.ref ?? null, ticketNumber)),
    'no run for the ticket',
  ).toEqual([]);
  expect(idsOf(runs), 'the project has only the runs it had').toEqual([...ids].sort());
}

const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

/** The outcome of a bot command no run has claimed yet: held, with no run and no ignored row, until a claim or the hold's end. */
const HELD = 'pending_owner';

/** Runs one statement in the stack's Postgres over a direct connection; every value reaches the SQL as a bound parameter. */
async function psql(statement: string, params: string[]): Promise<number> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(statement, params)).rowCount ?? 0;
  } finally {
    await client.end();
  }
}

/** Given: the run `runId` posted the comment `commentId` (the claim the worker stores from the pod's `posted` line). */
async function claimComment(runId: string, commentId: string): Promise<void> {
  const claimed = await psql(
    `INSERT INTO run_comment_claims (org_id, project_id, run_id, comment_id)
     SELECT org_id, project_id, id, $2 FROM runs WHERE id = $1`,
    [z.uuid().parse(runId), commentId],
  );
  expect(claimed, 'the claim row was stored').toBe(1);
}

/** Given: the hold of the project's pending trigger for the comment is over (the sweep then settles it). */
async function endHold(projectId: string, commentId: string): Promise<void> {
  const ended = await psql(
    `UPDATE pending_triggers SET hold_until = now() - interval '1 second'
     WHERE project_id = $1 AND comment_id = $2 AND status = 'waiting'`,
    [z.uuid().parse(projectId), commentId],
  );
  expect(ended, 'the comment has a waiting pending trigger').toBe(1);
}

/** The run that appears on the ticket besides `known` ones; remembered for cancelling. */
async function awaitNewRunOn(who: Actor, projectId: string, ticketNumber: number, known: string[]): Promise<RunDto> {
  const fresh = async (): Promise<RunListResponse['items']> =>
    (await runsOnTicket(who, projectId, ticketNumber)).filter((r) => !known.includes(r.id));
  await expect.poll(async () => (await fresh()).length, { timeout: 90_000, intervals: [500, 1000] }).toBe(1);
  const id = (await fresh())[0]?.id ?? '';
  started.push(id);
  return runOf(who.page, id);
}

const BOTH_POLLING = {
  triggerMode: 'polling',
  codeTriggerMode: 'polling',
  pollIntervalSeconds: 1800,
  codePollIntervalSeconds: 1800,
};
const BOTH_WEBHOOK = { triggerMode: 'webhook', codeTriggerMode: 'webhook' };

/** O switches P1 to polling (30 minutes: a tick can still land on a wall-clock :00/:30, so every case switches back). */
async function switchP1ToPolling(c: Cast): Promise<void> {
  await ok(await c.o.api.patch(`/api/projects/${c.p1}`, { data: BOTH_POLLING }), 200, 'switch P1 to polling');
}

/** Switches P1 back to webhook mode (deletes `poll-<P1>`); a failure here must not mask the case's own result. */
async function restoreWebhook(c: Cast): Promise<void> {
  await c.o.api.patch(`/api/projects/${c.p1}`, { data: BOTH_WEBHOOK }).catch(() => null);
}

/** Asks for a poll now as O (the route behind the poll Schedule's trigger); the queued comments are read by the poller. */
async function pollP1Now(c: Cast): Promise<void> {
  const res = await c.o.api.post(`/api/projects/${c.p1}/connection/poll`);
  expect(res.status(), `projects.pollNow: ${await res.text()}`).toBe(202);
}

/** Queues the author's trigger comment on a new P1 ticket for the poller (not delivered by webhook); returns the ticket. */
async function queueOnNewP1Ticket(c: Cast, author: Commenter): Promise<number> {
  const ticket = await newTicket(c.o, REPO_P1);
  const comment = await commentAs(c.o, author, c.p1, REPO_P1, ticket, 'poll');
  expect(comment.outcome, 'the comment is queued for the poller').toBe('queued_for_poll');
  return ticket;
}

/** The user's assignments in the org, read by O (an owner sees every assignment). */
async function assignmentsOf(c: Cast, userId: string): Promise<AssignmentDto[]> {
  const all = pageOf(AssignmentDto).parse(
    await ok(await c.o.api.get(`/api/orgs/${c.orgId}/assignments?pageSize=100`), 200, 'assignment list'),
  ).items;
  return all.filter((x) => x.userId === userId);
}

async function revokeAssignment(c: Cast, assignmentId: string | undefined): Promise<void> {
  const revoked = await c.o.api.delete(`/api/orgs/${c.orgId}/assignments/${assignmentId}`);
  expect(revoked.status(), `assignments.remove: ${await revoked.text()}`).toBe(204);
}

/** C's only assignment (P1) revoked by O: C stays a member of the org holding nothing. */
async function revokeCOnP1(c: Cast): Promise<void> {
  const ofC = await assignmentsOf(c, c.c.userId);
  expect(
    ofC.map((x) => x.scope),
    'C holds one assignment, on P1',
  ).toEqual([{ type: 'project', projectId: c.p1 }]);
  await revokeAssignment(c, ofC[0]?.id);
}

/** B's assignment on P1 revoked by O (B keeps P2). */
async function revokeBOnP1(c: Cast): Promise<void> {
  const ofB = await assignmentsOf(c, c.b.userId);
  expect(
    ofB.map((x) => (x.scope.type === 'project' ? x.scope.projectId : 'org')).sort(),
    'B holds one assignment on each of P1 and P2',
  ).toEqual([c.p1, c.p2].sort());
  await revokeAssignment(c, ofB.find((x) => x.scope.type === 'project' && x.scope.projectId === c.p1)?.id);
}

test.describe('BR-12: a mapped member with run:create starts a run they own', () => {
  test('TC-12.2: B, mapped on the connection, commenting the trigger on a P1 pull request by webhook starts a run that shows B as its owner', async () => {
    const { b, o, p1 } = cast;
    const ticket = await newTicket(b, REPO_P1);
    const comment = await commentAs(b, await commenterOf(cast, b), p1, REPO_P1, ticket, 'webhook');
    if (comment.runId) started.push(comment.runId);
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();

    const run = await awaitRunOn(b, p1, ticket);
    expect(run.id).toBe(comment.runId);
    expect(run.ownerUserId, 'the run shows B as its owner').toBe(b.userId);
    expect((await runOf(o.page, run.id)).ownerUserId, 'O reads the same owner').toBe(b.userId);
    expect(
      (await ignoredOf(o, p1)).filter((e) => isTicket(e.ticketRef, ticket)),
      'the intake ignored nothing for the ticket',
    ).toEqual([]);
  });

  test('TC-12.2: B, mapped on the connection, commenting the trigger on a P1 pull request, picked up by the poll, starts a run that shows B as its owner', async () => {
    const { b, p1 } = cast;
    try {
      await switchP1ToPolling(cast);
      const ticket = await queueOnNewP1Ticket(cast, await commenterOf(cast, b));
      await pollP1Now(cast);
      const run = await awaitRunOn(b, p1, ticket);
      expect(run.triggerSource, 'the poller started it').toBe('polling');
      expect(run.ownerUserId, 'the run shows B as its owner').toBe(b.userId);
    } finally {
      await restoreWebhook(cast);
    }
  });
});

test.describe('BR-15: a mapped member without run:create starts nothing, a permitted one runs', () => {
  test('TC-15.1: V, a mapped viewer, commenting the trigger on a P1 ticket starts no run and the ignored list shows no permission', async () => {
    const { v, o, p1, rb, rc } = cast;
    const as = await commenterOf(cast, v);
    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, as, p1, REPO_P1, ticket, 'webhook');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
    await expectIgnored(o, p1, ticket, as.login, NOT_PERMITTED);
    await expectRuns(o, p1, [rb, rc], ticket);
  });

  test('TC-15.1: V, a mapped viewer, queued for the poll starts no run and the ignored list shows no permission', async () => {
    const { v, o, p1, rb, rc } = cast;
    const as = await commenterOf(cast, v);
    try {
      await switchP1ToPolling(cast);
      const ticket = await queueOnNewP1Ticket(cast, as);
      await pollP1Now(cast);
      await expectIgnored(o, p1, ticket, as.login, NOT_PERMITTED);
      await expectRuns(o, p1, [rb, rc], ticket);
    } finally {
      await restoreWebhook(cast);
    }
  });

  test('TC-15.2: C, a mapped member whose P1 assignment was revoked, commenting the trigger on a P1 ticket starts no run and the ignored list shows no permission', async () => {
    const { c, o, p1, rb, rc } = cast;
    const as = await commenterOf(cast, c);
    await revokeCOnP1(cast);

    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, as, p1, REPO_P1, ticket, 'webhook');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
    await expectIgnored(o, p1, ticket, as.login, NOT_PERMITTED);
    await expectRuns(o, p1, [rb, rc], ticket);
  });

  test('TC-15.2: A, a mapped admin of P1 only, commenting the trigger on a P2 ticket starts no run and the ignored list shows no permission', async () => {
    const { a, o, p2, rp2 } = cast;
    const as = await commenterOf(cast, a);
    const ticket = await newTicket(o, REPO_P2);
    const comment = await commentAs(o, as, p2, REPO_P2, ticket, 'webhook');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
    await expectIgnored(o, p2, ticket, as.login, NOT_PERMITTED);
    await expectRuns(o, p2, [rp2], ticket);
  });

  test('TC-15.3: B, mapped and holding run:create on P1, commenting the same trigger starts a run (the permission alone decides)', async () => {
    const { b, o, p1 } = cast;
    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, await commenterOf(cast, b), p1, REPO_P1, ticket, 'webhook');
    if (comment.runId) started.push(comment.runId);
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    expect((await runOf(o.page, comment.runId ?? '')).ownerUserId, 'the run shows B as its owner').toBe(b.userId);
  });
});

test.describe('BR-13: an author with no mapping starts nothing', () => {
  test('TC-13.1: an author with no mapping on the connection commenting the trigger on a P1 ticket starts no run and the ignored list shows no mapping', async () => {
    const { o, p1, rb, rc } = cast;
    const as = strangerOf();
    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, as, p1, REPO_P1, ticket, 'webhook');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
    await expectIgnored(o, p1, ticket, as.login, UNMAPPED);
    await expectRuns(o, p1, [rb, rc], ticket);
  });

  test('TC-13.1: the same author queued for the poll starts no run and the ignored list shows no mapping', async () => {
    const { o, p1, rb, rc } = cast;
    const as = strangerOf();
    try {
      await switchP1ToPolling(cast);
      const ticket = await queueOnNewP1Ticket(cast, as);
      await pollP1Now(cast);
      await expectIgnored(o, p1, ticket, as.login, UNMAPPED);
      await expectRuns(o, p1, [rb, rc], ticket);
    } finally {
      await restoreWebhook(cast);
    }
  });

  test('TC-13.2: the reply to an unmapped author and to a mapped one without permission is the same, so nothing says whether a mapping exists', async () => {
    const { o, v, p1 } = cast;
    const mappedViewer = await commenterOf(cast, v);
    const stranger = strangerOf();
    const forViewer = await newTicket(o, REPO_P1);
    const forStranger = await newTicket(o, REPO_P1);
    await commentAs(o, mappedViewer, p1, REPO_P1, forViewer, 'webhook');
    await commentAs(o, stranger, p1, REPO_P1, forStranger, 'webhook');
    await expectIgnored(o, p1, forViewer, mappedViewer.login, NOT_PERMITTED);
    await expectIgnored(o, p1, forStranger, stranger.login, UNMAPPED);
    // A reply, when there is one, is posted a moment after the decision: give it time before comparing.
    await o.page.waitForTimeout(5_000);
    expect(await repliesOn(o, REPO_P1, forViewer), 'the two tickets got the same replies').toEqual(
      await repliesOn(o, REPO_P1, forStranger),
    );
  });
});

test.describe('BR-18: regression, someone else’s provider account starts nothing', () => {
  test('TC-18.1: an account that shares B’s login but is another provider user, with no mapping, starts no run', async () => {
    const { b, o, p1, rb, rc } = cast;
    const mine = await commenterOf(cast, b);
    const other = strangerOf(mine.login);
    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, other, p1, REPO_P1, ticket, 'webhook');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
    await expectIgnored(o, p1, ticket, other.login, UNMAPPED);
    await expectRuns(o, p1, [rb, rc], ticket);
  });

  test('TC-18.2: after the other account was refused, B’s own mapped account still starts a run', async () => {
    const { b, o, p1, rb, rc } = cast;
    const mine = await commenterOf(cast, b);
    const refused = await newTicket(o, REPO_P1);
    await commentAs(o, strangerOf(mine.login), p1, REPO_P1, refused, 'webhook');
    await expectIgnored(o, p1, refused, mine.login, UNMAPPED);
    await expectRuns(o, p1, [rb, rc], refused);

    const own = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, mine, p1, REPO_P1, own, 'webhook');
    if (comment.runId) started.push(comment.runId);
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    expect((await runOf(o.page, comment.runId ?? '')).ownerUserId, 'the run shows B as its owner').toBe(b.userId);
  });
});

test.describe('BR-53: a bot-written trigger inherits the owner of the run that claimed its comment', () => {
  /** RB (B's run, active on its P1 ticket) writes the trigger on its own ticket: the bot comment, posted from O's session. */
  async function botTriggerFromRb(c: Cast): Promise<{ ticket: number; followUp: string }> {
    await addFollowUpRule(c);
    const ticket = Number.parseInt(((await runOf(c.o.page, c.rb)).ticket?.ref ?? '').replace(/^#/, ''), 10);
    const comment = await commentAs(c.o, BOT_COMMENTER, c.p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    await claimComment(c.rb, comment.commentId);
    const followUp = await awaitNewRunOn(c.o, c.p1, ticket, [c.rb, c.rc]);
    return { ticket, followUp: followUp.id };
  }

  test('TC-53.1: the bot trigger on the ticket RB is active on starts a follow-up run in P1 that shows B as its owner', async () => {
    const { b, p1, rb, rc } = cast;
    const { followUp } = await botTriggerFromRb(cast);
    await expect
      .poll(async () => idsOf(await runsOf(b, p1)).includes(followUp), { timeout: 60_000, intervals: [500, 1000] })
      .toBe(true);
    const run = (await runsOf(b, p1)).find((r) => r.id === followUp);
    expect([rb, rc], 'the follow-up is a new run').not.toContain(run?.id);
    expect(run?.ownerUserId, 'the follow-up shows B (the owner of RB) as its owner').toBe(b.userId);
    expect((await runOf(b.page, followUp)).ownerUserId).toBe(b.userId);
  });

  test('TC-53.2: B cancelling the follow-up run is accepted', async () => {
    const { b } = cast;
    const { followUp } = await botTriggerFromRb(cast);
    const res = await b.api.post(`/api/runs/${followUp}/cancel`);
    expect(res.ok(), `runs.cancel: ${res.status()} ${await res.text()}`).toBe(true);
  });

  test('TC-53.3: a held bot command claimed while the follow-up run of its rule is still active is refused, the ignored list shows the active run, and no run starts', async () => {
    const { o, p1, rb } = cast;
    // Given: the first follow-up run is active on RB's ticket.
    const { ticket, followUp } = await botTriggerFromRb(cast);
    const before = await runsOnTicket(o, p1, ticket);
    expect(idsOf(before), 'RB and the follow-up are on the ticket').toEqual(expect.arrayContaining([rb, followUp]));

    // Steps: a second bot command of the same rule is held (no claim yet), then RB claims its comment.
    const second = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(second.outcome, 'the second bot command is held until a run claims the comment').toBe(HELD);
    await claimComment(rb, second.commentId);

    // Expected: the router refuses it at claim time, the ignored list shows the active-run refusal, no run starts.
    const refused = async (): Promise<IgnoredEventDto[]> =>
      (await ignoredOf(o, p1)).filter((e) => isTicket(e.ticketRef, ticket) && e.outcome === 'ignored_active_run');
    await expect.poll(async () => (await refused()).length, { timeout: 60_000, intervals: [500, 1000] }).toBe(1);
    expect((await refused())[0]?.author, 'the ignored entry names the bot').toBe(BOT);
    expect(idsOf(await runsOnTicket(o, p1, ticket)), 'no run was added on the ticket').toEqual(idsOf(before));
  });
});

test.describe('#646: a bot command claimed by a call that posted several comments', () => {
  /** The pod's claim for a call with a command word in its input: ids stored with the digest of the command word. */
  async function claimMulti(runId: string, commentId: string, word: string): Promise<void> {
    const digest = createHash('sha256').update(word, 'utf8').digest('hex');
    const claimed = await psql(
      `INSERT INTO run_comment_claims (org_id, project_id, run_id, comment_id, command_digests)
       SELECT org_id, project_id, id, $2, ARRAY[$3]::text[] FROM runs WHERE id = $1`,
      [z.uuid().parse(runId), commentId, digest],
    );
    expect(claimed, 'the multi-post claim row was stored').toBe(1);
  }

  test('TC-646.1: a held bot command with a multi-post claim from the member B run starts a follow-up run owned by B', async () => {
    const { o, b, p1, rb, rc } = cast;
    await addFollowUpRule(cast);
    const ticket = Number.parseInt(((await runOf(o.page, rb)).ticket?.ref ?? '').replace(/^#/, ''), 10);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    await claimMulti(rb, comment.commentId, FOLLOW_UP.slice(1));
    const followUp = await awaitNewRunOn(o, p1, ticket, [rb, rc]);
    started.push(followUp.id);
    expect((await runOf(b.page, followUp.id)).ownerUserId, 'the follow-up shows B as its owner').toBe(b.userId);
  });

  test('TC-646.2: a multi-post claim from a run owned by the viewer V is refused as not permitted and starts no run', async () => {
    const { o, v, p1, rc } = cast;
    await addFollowUpRule(cast);
    const ticket = await newTicket(o, REPO_P1);
    const before = await runsOnTicket(o, p1, ticket);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    const owner = z.uuid().parse((await runOf(o.page, rc)).ownerUserId);
    const was = await psql('UPDATE runs SET owner_user_id = $1 WHERE id = $2', [v.userId, z.uuid().parse(rc)]);
    expect(was, 'the run is now owned by the viewer').toBe(1);
    try {
      await claimMulti(rc, comment.commentId, FOLLOW_UP.slice(1));
      await expectIgnored(o, p1, ticket, BOT, NOT_PERMITTED);
      expect(idsOf(await runsOnTicket(o, p1, ticket)), 'no run was added on the ticket').toEqual(idsOf(before));
    } finally {
      await psql('UPDATE runs SET owner_user_id = $1 WHERE id = $2', [owner, z.uuid().parse(rc)]);
    }
  });
});

test.describe('#646: several runs claim one bot comment', () => {
  test('TC-646.3: the latest claim wins, so the follow-up run belongs to the later claimer', async () => {
    const { o, b, p1, rb, rc } = cast;
    await addFollowUpRule(cast);
    const ticket = Number.parseInt(((await runOf(o.page, rb)).ticket?.ref ?? '').replace(/^#/, ''), 10);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    // One statement, so no settle runs between the two claims: C's run claims first, B's run a minute later.
    const claimed = await psql(
      `INSERT INTO run_comment_claims (org_id, project_id, run_id, comment_id, created_at)
       SELECT org_id, project_id, id, $3, now() - CASE WHEN id = $1 THEN interval '1 minute' ELSE interval '0' END
       FROM runs WHERE id IN ($1, $2)`,
      [z.uuid().parse(rc), z.uuid().parse(rb), comment.commentId],
    );
    expect(claimed, 'both claim rows were stored').toBe(2);
    const followUp = await awaitNewRunOn(o, p1, ticket, [rb, rc]);
    started.push(followUp.id);
    expect((await runOf(b.page, followUp.id)).ownerUserId, 'the follow-up shows B as its owner').toBe(b.userId);
  });
});

test.describe('#703: a broker claim beats a hook claim on one bot comment', () => {
  /**
   * Given: the broker reported the comment for `brokerRun` a minute ago and the hook reported it for `hookRun` now, so
   * the hook claim is the later one. One statement, so no settle runs between the two.
   */
  async function claimByBrokerAndHook(brokerRun: string, hookRun: string, commentId: string): Promise<void> {
    const claimed = await psql(
      `INSERT INTO run_comment_claims (org_id, project_id, run_id, comment_id, source, created_at)
       SELECT org_id, project_id, id, $3,
              CASE WHEN id = $1 THEN 'broker' ELSE 'hook' END,
              now() - CASE WHEN id = $1 THEN interval '1 minute' ELSE interval '0' END
       FROM runs WHERE id IN ($1, $2)`,
      [z.uuid().parse(brokerRun), z.uuid().parse(hookRun), commentId],
    );
    expect(claimed, 'both claim rows were stored').toBe(2);
  }

  test("TC-703.1: a broker claim of B's run beats a later hook claim of C's run, so the follow-up belongs to B", async () => {
    const { o, b, p1, rb, rc } = cast;
    await addFollowUpRule(cast);
    const ticket = Number.parseInt(((await runOf(o.page, rb)).ticket?.ref ?? '').replace(/^#/, ''), 10);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    await claimByBrokerAndHook(rb, rc, comment.commentId);
    const followUp = await awaitNewRunOn(o, p1, ticket, [rb, rc]);
    expect((await runOf(b.page, followUp.id)).ownerUserId, 'the follow-up shows B as its owner').toBe(b.userId);
  });

  test('TC-703.2: a broker claim of a run owned by the viewer V is refused as not permitted and starts no run', async () => {
    const { o, v, p1, rb, rc } = cast;
    await addFollowUpRule(cast);
    const ticket = await newTicket(o, REPO_P1);
    const before = await runsOnTicket(o, p1, ticket);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the bot command is held until a run claims the comment').toBe(HELD);
    const owner = z.uuid().parse((await runOf(o.page, rc)).ownerUserId);
    const was = await psql('UPDATE runs SET owner_user_id = $1 WHERE id = $2', [v.userId, z.uuid().parse(rc)]);
    expect(was, 'the run is now owned by the viewer').toBe(1);
    try {
      // B's run, whose owner may start runs, holds a later hook claim: it must not stand in for the broker's.
      await claimByBrokerAndHook(rc, rb, comment.commentId);
      await expectIgnored(o, p1, ticket, BOT, NOT_PERMITTED);
      expect(idsOf(await runsOnTicket(o, p1, ticket)), 'no run was added on the ticket').toEqual(idsOf(before));
    } finally {
      await psql('UPDATE runs SET owner_user_id = $1 WHERE id = $2', [owner, z.uuid().parse(rc)]);
    }
  });
});

test.describe('BR-71: a bot-written trigger without a single same-project origin starts nothing', () => {
  test('TC-71.1: the bot trigger on a P1 ticket no P1 run is active on starts no run and the ignored list shows not linked', async () => {
    const { o, p1, rb, rc } = cast;
    const ticket = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook');
    expect(comment.outcome, 'the command is held, no run claimed the comment').toBe(HELD);
    await endHold(p1, comment.commentId);
    await expectIgnored(o, p1, ticket, BOT, UNMAPPED);
    await expectRuns(o, p1, [rb, rc], ticket);
  });

  test('TC-71.2: the bot trigger on a P2 ticket while the only active run is RB (in P1) starts no run in P2 and the ignored list shows not linked', async () => {
    const { o, p1, p2, rb, rc, rp2 } = cast;
    // The Given: no active P2 run (RP2 is finished first), RB is the only active run on its P1 ticket.
    const finish = await o.api.post(`/api/runs/${rp2}/finish`);
    expect(finish.ok(), `runs.finish: ${finish.status()} ${await finish.text()}`).toBe(true);
    await waitForStatus(o.page, rp2, 'succeeded', 60_000);

    const ticket = await newTicket(o, REPO_P2);
    const comment = await commentAs(o, BOT_COMMENTER, p2, REPO_P2, ticket, 'webhook');
    expect(comment.outcome, 'the command is held, no run claimed the comment').toBe(HELD);
    await endHold(p2, comment.commentId);
    await expectIgnored(o, p2, ticket, BOT, UNMAPPED);
    await expectRuns(o, p2, [rp2], ticket);
    expect(idsOf(await runsOf(o, p1)), 'P1 got no run either').toEqual([rb, rc].sort());
  });
});

test.describe('BO-1, BO-2: a bot-written trigger on a PR follows the comment claim, never the PR link', () => {
  /** The comments the desk posted on the ticket (the fake board's posted list for the repo). */
  async function postedOn(who: Actor, repoPath: string, ticket: number): Promise<string[]> {
    const res = await ok(await who.api.get(`/dev/fake/posted?repoPath=${encodeURIComponent(repoPath)}`), 200, 'posted');
    return z
      .array(z.object({ ticketRef: z.string(), body: z.string() }))
      .parse(res)
      .filter((c) => isTicket(c.ticketRef, ticket))
      .map((c) => c.body);
  }

  test('TC-BO-1.1: the bot trigger on a PR linked to an issue whose run is live, with no claim, is refused after the hold and starts no run', async () => {
    const { o, b, p1, rb, rc } = cast;
    const issue = await newTicket(o, REPO_P1, { kind: 'issue' });
    await commentAs(o, await commenterOf(cast, b), p1, REPO_P1, issue, 'webhook');
    const issueRun = await awaitRunOn(b, p1, issue);
    await waitForStatus(b.page, issueRun.id, 'idle', 90_000); // live
    expect(issueRun.ownerUserId, 'B owns the issue run').toBe(b.userId);

    const pr = await newTicket(o, REPO_P1, { linked: [issue] });
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, pr, 'webhook');
    expect(comment.outcome, 'the command is held, no run claimed the comment').toBe(HELD);
    await endHold(p1, comment.commentId);
    await expectIgnored(o, p1, pr, BOT, UNMAPPED);
    await expectRuns(o, p1, [rb, rc, issueRun.id], pr);
  });

  test('TC-BO-2.1: the bot trigger on a PR with no link and two active runs starts no run, the ignored list shows not linked, and the PR shows the notice once', async () => {
    const { o, p1, rb, rc } = cast;
    const pr = await newTicket(o, REPO_P1);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, pr, 'webhook');
    expect(comment.outcome, 'the command is held, no run claimed the comment').toBe(HELD);
    await endHold(p1, comment.commentId);
    await expectIgnored(o, p1, pr, BOT, UNMAPPED);
    await expectRuns(o, p1, [rb, rc], pr);
    await expect
      .poll(async () => (await postedOn(o, REPO_P1, pr)).length, { timeout: 60_000, intervals: [500, 1000] })
      .toBe(1);
    const [notice] = await postedOn(o, REPO_P1, pr);
    expect(notice, 'the notice says no owner could be detected').toContain('could not work out which person');
    expect(notice?.startsWith('/'), 'the notice is not a command').toBe(false);
  });

  /** Given: a bot command on a new ticket of the project, held then refused as unlinked; returns the ticket and the id the Ignored list shows. */
  async function refusedTrigger(projectId: string, repoPath: string): Promise<{ ticket: number; triggerId: string }> {
    const { o } = cast;
    const ticket = await newTicket(o, repoPath);
    const comment = await commentAs(o, BOT_COMMENTER, projectId, repoPath, ticket, 'webhook');
    expect(comment.outcome, 'the command is held, no run claimed the comment').toBe(HELD);
    await endHold(projectId, comment.commentId);
    await expectIgnored(o, projectId, ticket, BOT, UNMAPPED);
    const [entry] = (await ignoredOf(o, projectId)).filter((e) => isTicket(e.ticketRef, ticket));
    expect(entry?.pendingTriggerId, 'the Ignored entry carries the pending trigger id').toBeTruthy();
    return { ticket, triggerId: entry?.pendingTriggerId ?? '' };
  }
  const adoptPath = (projectId: string, triggerId: string): string =>
    `/api/projects/${projectId}/pending-triggers/${triggerId}/runs`;

  test('TC-BO-2.2: a viewer cannot adopt a refused bot command (403), an admin of P1 gets 404 for a P2 one, and a member adopts it as the owner of the new run', async () => {
    const { o, a, b, v, p1, p2 } = cast;
    const mine = await refusedTrigger(p1, REPO_P1);
    const other = await refusedTrigger(p2, REPO_P2);

    await ok(await v.api.post(adoptPath(p1, mine.triggerId)), 403, 'viewer adopt');
    await ok(await a.api.post(adoptPath(p2, other.triggerId)), 404, 'admin of P1 adopting in P2');
    expect(
      idsOf((await runsOf(o, p1)).filter((r) => isTicket(r.ticket?.ref ?? null, mine.ticket))),
      'the refusals started no run',
    ).toEqual([]);

    const adopted = RunNowResponse.parse(
      await ok(await b.api.post(adoptPath(p1, mine.triggerId)), 201, 'member adopt'),
    );
    started.push(adopted.runId);
    expect((await runOf(o.page, adopted.runId)).ownerUserId, 'the run is owned by the member who adopted it').toBe(
      b.userId,
    );
    const again = await b.api.post(adoptPath(p1, mine.triggerId));
    expect(again.status(), 'an adopted command cannot be adopted twice').toBe(409);
  });

  test('#772: a command refused as unlinked, whose side then gets no automatic trigger, is still adopted by a member as a manual run', async () => {
    const { o, b, p1 } = cast;
    const mine = await refusedTrigger(p1, REPO_P1);
    await ok(await o.api.patch(`/api/projects/${p1}`, { data: { codeTriggerMode: 'none' } }), 200, 'side off');
    // The side is really off: a new command there is refused for that reason.
    const off = await newTicket(o, REPO_P1);
    const ignored = await commentAs(o, await commenterOf(cast, b), p1, REPO_P1, off, 'webhook');
    expect(ignored.outcome).toBe('ignored_side_no_trigger');

    const adopted = RunNowResponse.parse(
      await ok(await b.api.post(adoptPath(p1, mine.triggerId)), 201, 'member adopt'),
    );
    started.push(adopted.runId);
    const run = await runOf(o.page, adopted.runId);
    expect(run.triggerSource, 'started by hand').toBe('manual');
    expect(run.ownerUserId, 'the run is owned by the member who adopted it').toBe(b.userId);
  });
});

test.describe('BR-72: a bot-written trigger whose origin owner lost run:create starts nothing', () => {
  test('TC-72.1: the bot trigger on RB ticket after the revoke of B on P1 starts no run and the ignored list shows no permission', async () => {
    const { o, b, p1, p2, rb, rc } = cast;
    await revokeBOnP1(cast);
    const held = AccessDto.parse(await ok(await b.api.get('/api/me/access'), 200, 'me access'));
    expect(
      held.assignments.map((x) => (x.scope.type === 'project' ? x.scope.projectId : 'org')),
      'B keeps P2 only',
    ).toEqual([p2]);

    await addFollowUpRule(cast);
    const ticket = Number.parseInt(((await runOf(o.page, rb)).ticket?.ref ?? '').replace(/^#/, ''), 10);
    const before = await runsOnTicket(o, p1, ticket);
    const comment = await commentAs(o, BOT_COMMENTER, p1, REPO_P1, ticket, 'webhook', FOLLOW_UP);
    expect(comment.outcome, 'the command is held until a run claims the comment').toBe(HELD);
    await claimComment(rb, comment.commentId);
    await expectIgnored(o, p1, ticket, BOT, NOT_PERMITTED);
    expect(idsOf(await runsOnTicket(o, p1, ticket)), 'no run was added on the ticket').toEqual(idsOf(before));
    expect(idsOf(await runsOf(o, p1)), 'P1 has only the runs it had').toEqual([rb, rc].sort());
  });
});
