import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { z } from 'zod';
import {
  AgentDto,
  IgnoredEventDto,
  ORG_HEADER,
  ProjectDto,
  RuleDto,
  RunListResponse,
  pageOf,
  type ConnectionDto,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  acceptViaApi,
  addFakeBoardTicket,
  asPlatformAdmin,
  commentOnFakeBoard,
  connectFake,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  fakeBoardExternalId,
  grant,
  inviteAndSignIn,
  inviteViaApi,
  linkFakeAccount,
  ok,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  unlinkFakeAccount,
  type InviteScope,
  type RoleKey,
} from './helpers';
import { REPO_NEW, REPO_P1, REPO_P2 } from './rbac-cast';

/*
 * Local end-to-end for runs started by comments through linked accounts (spec "E2E requirements": BR-12 same
 * connection, BR-13, BR-14, BR-15, BR-16, BR-22 runs part, BR-29, BR-43). A comment starts a run only when its
 * author's provider account is linked to a user who holds run:create on the project; the run then shows that user as
 * its owner. A dev login links a `fake` account (the handle) for every user, which the `fake` cases use; the
 * `fake-board` cases link accounts through the Profile flow (the account `n` is the commenter `fake-board-acct-n`, and
 * the numbers are global, so each one is drawn at random). Comments come in through the dev fake endpoints with an
 * explicit author; the session is only the way in.
 *
 * Not proved here: the "change request opens and the result comment appears" part of TC-12.2. The local fake pod
 * (packages/core/src/kube/fake-pod.mjs) runs the agent but opens no change request and posts no result comment, so the
 * case asserts the run (right project, owner) and the "started" comment on the board ticket. The lower tests that prove
 * the rest are in apps/worker/test/run.activities.int.test.ts ("a code-side run posts on the change request", "posts a
 * finish comment again when the end status differs, and once per status").
 */

test.describe.configure({ timeout: 300_000 });

/** Names this build of the world; renewed by each `beforeAll`, which Playwright runs again for a serial group. */
let TAG = randomBytes(3).toString('hex');
const TRIGGER = '/lk-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const WEBHOOK_SECRET = process.env['FAKE_WEBHOOK_SECRET'] ?? 'dev';
const NOT_PERMITTED = 'ignored_owner_not_permitted';
const UNLINKED = 'ignored_owner_unlinked';
const UNAUTHORIZED = 'ignored_unauthorized';

interface Account {
  id: string;
  /** The commenter the fake board reports for this account. */
  author: string;
}

interface Person {
  handle: string;
  userId: string;
  page: Page;
  accounts: Account[];
}

interface Proj {
  id: string;
  repo: string;
  boardPath: string | null;
}

interface Side {
  id: string;
  slug: string;
  owner: Person;
  boardEmail: string;
}

interface World {
  pa: APIRequestContext;
  a: Side;
  b: Side;
  /** A (org A): P1 and P2 have a fake-board board, PL polls, PS has its board on the code connection. */
  p1: Proj;
  p2: Proj;
  pl: Proj;
  ps: Proj;
  pb: Proj;
  mem: Person;
  viewer: Person;
  adminP2: Person;
  dual: Person;
  dual2: Person;
  qs: Person;
  xorg: Person;
}

let world: World;
/** The platform admin client, set before the world is built (a failed build still disposes it). */
let platform: APIRequestContext;
const contexts: BrowserContext[] = [];
/** Runs the cases started, cancelled at the end by the owner of their org. */
const started: { owner: Person; runId: string }[] = [];

const accountNo = (): number => randomInt(100_000, 999_999);

async function join(browser: Browser, orgId: string, name: string, role: RoleKey, scope: InviteScope): Promise<Person> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const handle = `lk-${name}-${TAG}`;
  const { userId } = await inviteAndSignIn(page, platform, orgId, handle, role, scope);
  return { handle, userId, page, accounts: [] };
}

/** Links a new fake-board account (through the Profile flow) to the person; the commenter name is its author. */
async function linkBoard(who: Person): Promise<Account> {
  const n = accountNo();
  const { id } = await linkFakeAccount(who.page, 'fake-board', n);
  const account = { id, author: `fake-board-acct-${n}` };
  who.accounts.push(account);
  return account;
}

async function makeProject(
  owner: Person,
  orgId: string,
  opts: { code: ConnectionDto; repo: string; board?: ConnectionDto; boardPath?: string; polling?: boolean },
): Promise<Proj> {
  const api = owner.page.request;
  const { projectId } = await createProjectWith(owner.page, {
    code: opts.code,
    repo: opts.repo,
    ...(opts.board && opts.boardPath ? { board: opts.board, boardPath: opts.boardPath } : {}),
    // Each side is saved explicitly: Webhook for webhook deliveries, Polling for the poller cases.
    triggerMode: opts.polling ? ('polling' as const) : ('webhook' as const),
    ...(opts.board && opts.boardPath
      ? { codeTriggerMode: opts.polling ? ('polling' as const) : ('webhook' as const) }
      : {}),
  });
  await setRunnerSize(api, projectId, RUNNER);
  await seedProjectLimits(api, orgId, projectId, AMPLE_LIMITS);
  const agent = AgentDto.parse(await ok(await api.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  await ok(
    await api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await api.post(`/api/projects/${projectId}/rules`, {
        data: {
          command: TRIGGER.slice(1),
          labelFilter: [],
          target: 'any',
          enabled: true,
          kind: 'prompt',
          prompt: 'Reply with one short sentence.',
        },
      }),
      201,
      'create rule',
    ),
  );
  // 30 minutes: a tick must not pick comments up before a case asks for a poll.
  if (opts.polling) {
    await ok(
      await api.patch(`/api/projects/${projectId}`, { data: { triggerMode: 'polling', pollIntervalSeconds: 1800 } }),
      200,
      'set poll interval',
    );
  }
  const project = ProjectDto.parse(await ok(await api.get(`/api/projects/${projectId}`), 200, 'project'));
  return { id: projectId, repo: opts.repo, boardPath: project.boardPath ?? null };
}

async function makeSide(browser: Browser, label: string): Promise<Side> {
  const slug = `lk${label}-${TAG}`;
  const org = await createOrg(platform, `Linked ${label} ${TAG}`, slug);
  await seedOrgLimits(platform, org.id, AMPLE_LIMITS);
  const owner = await join(browser, org.id, `${label}-owner`, 'owner', { type: 'org' });
  return { id: org.id, slug, owner, boardEmail: `lk-${label}-${TAG}@board.test` };
}

test.beforeAll(async ({ browser, request }) => {
  // The world (two orgs, six projects, ten people, a Profile link each) takes minutes on a small machine: the default
  // 30 s hook timeout does not cover it, and the tests' own 5 minutes (describe.configure above) do not apply to hooks.
  test.setTimeout(900_000);
  TAG = randomBytes(3).toString('hex');
  contexts.length = 0;
  started.length = 0;
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const pa = await asPlatformAdmin();
  platform = pa;
  try {
    const a = await makeSide(browser, 'a');
    const b = await makeSide(browser, 'b');

    // Org A: two fake connections (a repo is unique per connection) and one fake-board connection.
    const codeA = await connectFake(a.owner.page, 'app', accountNo());
    const codeA2 = await connectFake(a.owner.page, 'app', accountNo());
    const boardA = await connectFakeBoard(a.owner.page, { email: a.boardEmail });
    // The fake-board connection lists only the fake plugin's fixed boards (dev/demo, dev/demo-2, dev/demo-3), so each
    // project of org A takes its own; org B's lives on its own connection, so it may reuse one.
    const board = (name: 'p1' | 'p2' | 'pl' | 'pb'): string =>
      ({ p1: 'dev/demo', p2: 'dev/demo-2', pl: 'dev/demo-3', pb: 'dev/demo' })[name];
    const p1 = await makeProject(a.owner, a.id, { code: codeA, repo: REPO_P1, board: boardA, boardPath: board('p1') });
    const p2 = await makeProject(a.owner, a.id, { code: codeA, repo: REPO_P2, board: boardA, boardPath: board('p2') });
    const pl = await makeProject(a.owner, a.id, {
      code: codeA,
      repo: REPO_NEW,
      board: boardA,
      boardPath: board('pl'),
      polling: true,
    });
    const ps = await makeProject(a.owner, a.id, { code: codeA2, repo: REPO_P1 });

    // Org B: one project on its own fake-board board.
    const codeB = await connectFake(b.owner.page, 'app', accountNo());
    const boardB = await connectFakeBoard(b.owner.page, { email: b.boardEmail });
    const pb = await makeProject(b.owner, b.id, { code: codeB, repo: REPO_P1, board: boardB, boardPath: board('pb') });

    const projectsOfA: InviteScope = { type: 'project', projectIds: [p1.id, p2.id, pl.id, ps.id] };
    const mem = await join(browser, a.id, 'mem', 'member', projectsOfA);
    const viewer = await join(browser, a.id, 'viewer', 'viewer', { type: 'org' });
    const adminP2 = await join(browser, a.id, 'adm2', 'admin', { type: 'project', projectIds: [p2.id] });
    const dual = await join(browser, a.id, 'dual', 'member', { type: 'project', projectIds: [p1.id, p2.id] });
    const dual2 = await join(browser, a.id, 'dual2', 'member', { type: 'project', projectIds: [p1.id] });
    const qs = await join(browser, a.id, 'qs', 'member', { type: 'project', projectIds: [pl.id] });
    const xorg = await join(browser, a.id, 'xorg', 'member', { type: 'project', projectIds: [p1.id] });
    // The same person joins org B as a viewer (assignments add up: a case later grants more).
    const second = await inviteViaApi(pa, b.id, `${xorg.handle}@dev.local`, 'viewer', { type: 'org' });
    await acceptViaApi(xorg.page, second.id);

    world = { pa, a, b, p1, p2, pl, ps, pb, mem, viewer, adminP2, dual, dual2, qs, xorg };
    for (const who of [mem, viewer, adminP2, qs, xorg]) await linkBoard(who);
    for (const who of [dual, dual2]) {
      await linkBoard(who);
      await linkBoard(who);
    }
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  for (const { owner, runId } of started) await owner.page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await world.pa.dispose().catch(() => null);
});

// ---- helpers for the cases ----

interface Commented {
  ticketRef: string;
  outcome: string;
  runId?: string;
}

/** A new ticket on the project's fake-board board and a comment on it by `author`, posted through the dev endpoint. */
async function boardComment(
  side: Side,
  p: Proj,
  author: string,
  deliver: 'webhook' | 'poll' = 'webhook',
): Promise<Commented> {
  const page = side.owner.page;
  const ticketRef = await addFakeBoardTicket(page, p.boardPath ?? '');
  const result = await commentOnFakeBoard(page, { projectId: p.id, ticketRef, body: TRIGGER, author, deliver });
  return { ticketRef, ...result };
}

async function runsOf(side: Side, p: Proj): Promise<RunListResponse['items']> {
  return RunListResponse.parse(
    await ok(await side.owner.page.request.get(`/api/projects/${p.id}/runs?filter=all&pageSize=100`), 200, 'run list'),
  ).items;
}

const PostedList = z.array(z.object({ ticketRef: z.string(), body: z.string() }));

/** What the desk posted on a ticket (`GET /dev/fake/posted`). */
async function postedOn(side: Side, repoPath: string, ticketRef: string): Promise<string[]> {
  const res = await side.owner.page.request.get(
    `/dev/fake/posted?repoPath=${encodeURIComponent(repoPath)}&ticketRef=${encodeURIComponent(ticketRef)}`,
  );
  return PostedList.parse(await ok(res, 200, 'posted comments')).map((c) => c.body);
}

/** A run started for the comment, in the project, with `ownerId` as its owner. */
async function expectRun(side: Side, p: Proj, c: Commented, ownerId: string): Promise<void> {
  expect(c.runId, `comment outcome ${c.outcome}`).toBeTruthy();
  const runId = c.runId ?? '';
  started.push({ owner: side.owner, runId });
  expect(
    (await runsOf(side, p)).map((r) => r.id),
    'the run is in the project',
  ).toContain(runId);
  expect((await runOf(side.owner.page, runId)).ownerUserId, 'the run shows the commenter as owner').toBe(ownerId);
}

/** No run started for the comment's ticket, the intake said `outcome`, and the ticket got no comment from the desk. */
async function expectNoRun(side: Side, p: Proj, c: Commented, outcome: string): Promise<void> {
  expect(c.outcome, 'the intake outcome').toBe(outcome);
  expect(c.runId, 'no run id').toBeUndefined();
  expect(
    (await runsOf(side, p)).filter((r) => r.ticket.ref.replace(/^#/, '') === c.ticketRef.replace(/^#/, '')),
    'no run for the ticket',
  ).toEqual([]);
  expect(await postedOn(side, p.boardPath ?? p.repo, c.ticketRef), 'the ticket got no comment').toEqual([]);
}

async function pollNow(side: Side, p: Proj): Promise<void> {
  const res = await side.owner.page.request.post(`/api/projects/${p.id}/connection/poll`);
  expect(res.status(), `projects.pollNow: ${await res.text()}`).toBe(202);
}

async function ignoredFor(side: Side, p: Proj, ticketRef: string): Promise<IgnoredEventDto[]> {
  const page = pageOf(IgnoredEventDto).parse(
    await ok(await side.owner.page.request.get(`/api/projects/${p.id}/ignored?pageSize=100`), 200, 'ignored list'),
  );
  return page.items.filter((e) => e.ticketRef === ticketRef);
}

/** The signed webhook delivery of an already stored comment, as the provider would send it (and resend it). */
async function deliverBoardComment(
  request: APIRequestContext,
  side: Side,
  p: Proj,
  c: { ticketRef: string; commentId: string },
  author: string,
): Promise<void> {
  const payload = Buffer.from(
    JSON.stringify({
      deliveryId: `e2e-${randomUUID()}`,
      commentId: c.commentId,
      repoPath: p.boardPath,
      ticketRef: c.ticketRef,
      ticketKind: 'issue',
      body: TRIGGER,
      author,
      authorTrusted: true,
      createdAt: new Date().toISOString(),
      externalId: fakeBoardExternalId(FAKE_BOARD_SITE, side.boardEmail),
    }),
  );
  const res = await request.post(`${API}/webhooks/fake-board`, {
    data: payload,
    headers: {
      'content-type': 'application/json',
      'x-fake-board-signature': createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex'),
    },
  });
  expect(res.ok(), `webhook delivery: ${res.status()} ${await res.text()}`).toBe(true);
}

/** Exactly one run exists for the ticket, and still one after the intake had time to see the comment again. */
async function expectOneRunOn(side: Side, p: Proj, ticketRef: string): Promise<void> {
  const forTicket = async (): Promise<RunListResponse['items']> =>
    (await runsOf(side, p)).filter((r) => r.ticket.ref === ticketRef);
  await expect.poll(async () => (await forTicket()).length, { timeout: 60_000, intervals: [500, 1000] }).toBe(1);
  const [run] = await forTicket();
  started.push({ owner: side.owner, runId: run?.id ?? '' });
  await side.owner.page.waitForTimeout(5_000);
  expect((await forTicket()).map((r) => r.id)).toEqual([run?.id]);
}

// ---- BR-12 ----

test.describe('BR-12: a linked member comments and a run starts (same connection)', () => {
  test('TC-12.2: a linked member with run:create comments on a ticket of a same-connection project, a run starts in its repo and the ticket gets the desk comment', async () => {
    const { a, ps, mem } = world;
    const ticket = randomInt(100_000, 1_000_000_000);
    await ok(
      await a.owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: ps.repo, number: ticket, kind: 'pr', title: `lk same connection ${TAG}` },
      }),
      201,
      'fake ticket',
    );
    const res = await a.owner.page.request.post('/dev/fake/comments', {
      data: {
        repoPath: ps.repo,
        ticketNumber: ticket,
        body: TRIGGER,
        deliver: 'webhook',
        projectId: ps.id,
        author: mem.handle,
      },
    });
    const body = z
      .object({ outcome: z.string(), runId: z.string().optional() })
      .parse(await ok(res, 201, 'fake comment'));
    await expectRun(a, ps, { ticketRef: String(ticket), ...body }, mem.userId);
    await expect
      .poll(
        async () => (await postedOn(a, ps.repo, String(ticket))).some((t) => /^Agent Desk started run #\d+ /.test(t)),
        {
          timeout: 60_000,
        },
      )
      .toBe(true);
  });
});

// ---- BR-13 ----

test.describe('BR-13: an author linked to nobody starts nothing', () => {
  test('TC-13.1: a comment by an account linked to nobody starts no run and the ticket gets no comment', async () => {
    const { a, p1 } = world;
    const c = await boardComment(a, p1, `fake-board-acct-${accountNo()}`);
    await expectNoRun(a, p1, c, UNLINKED);
  });

  test('TC-13.2: a member who unlinks between the comment and its processing starts no run', async () => {
    const { a, pl, qs } = world;
    const account = qs.accounts[0];
    expect(account, 'qs has a linked account').toBeTruthy();
    const c = await boardComment(a, pl, account?.author ?? '', 'poll');
    expect(c.outcome, 'the comment waits for the poller').toBe('queued_for_poll');
    await unlinkFakeAccount(qs.page, account?.id ?? '');
    await pollNow(a, pl);
    await expect
      .poll(async () => (await ignoredFor(a, pl, c.ticketRef)).map((e) => e.outcome), {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toEqual([UNLINKED]);
    expect((await runsOf(a, pl)).filter((r) => r.ticket.ref === c.ticketRef)).toEqual([]);
  });
});

// ---- BR-14 ----

test.describe('BR-14: a linked author without run:create on the project starts nothing', () => {
  test('TC-14.1: a linked viewer comments on a ticket of P1 and no run starts', async () => {
    const { a, p1, viewer } = world;
    const c = await boardComment(a, p1, viewer.accounts[0]?.author ?? '');
    await expectNoRun(a, p1, c, NOT_PERMITTED);
  });

  test('TC-14.2: a user who is admin of P2 only comments on a ticket of P1 and no run starts for P1', async () => {
    const { a, p1, adminP2 } = world;
    const c = await boardComment(a, p1, adminP2.accounts[0]?.author ?? '');
    await expectNoRun(a, p1, c, NOT_PERMITTED);
  });

  test('TC-14.3: the same user comments on a ticket of P2 and a run starts for P2', async () => {
    const { a, p2, adminP2 } = world;
    const c = await boardComment(a, p2, adminP2.accounts[0]?.author ?? '');
    await expectRun(a, p2, c, adminP2.userId);
  });
});

// ---- BR-15 ----

test.describe('BR-15: only a trusted commenter starts a run', () => {
  async function fakeComment(
    trust: 'NONE' | 'MEMBER',
  ): Promise<{ ticketRef: string; outcome: string; runId?: string }> {
    const { a, ps, mem } = world;
    const ticket = randomInt(100_000, 1_000_000_000);
    await ok(
      await a.owner.page.request.post('/dev/fake/tickets', {
        data: { repoPath: ps.repo, number: ticket, kind: 'pr', title: `lk trust ${TAG}` },
      }),
      201,
      'fake ticket',
    );
    const res = await a.owner.page.request.post('/dev/fake/comments', {
      data: {
        repoPath: ps.repo,
        ticketNumber: ticket,
        body: TRIGGER,
        deliver: 'webhook',
        projectId: ps.id,
        author: mem.handle,
        authorAssociation: trust,
      },
    });
    const body = z
      .object({ outcome: z.string(), runId: z.string().optional() })
      .parse(await ok(res, 201, 'fake comment'));
    return { ticketRef: String(ticket), ...body };
  }

  test('TC-15.1: a linked commenter with run:create who is not trusted on the fake board starts no run', async () => {
    const { a, ps } = world;
    const c = await fakeComment('NONE');
    await expectNoRun(a, ps, c, UNAUTHORIZED);
  });

  test('TC-15.2: the same commenter with a trusted author value starts a run', async () => {
    const { a, ps, mem } = world;
    await expectRun(a, ps, await fakeComment('MEMBER'), mem.userId);
  });

  test('TC-15.3: on the fake-board board a linked commenter with run:create who is no member of the code host starts a run', async () => {
    const { a, p1, mem } = world;
    const c = await boardComment(a, p1, mem.accounts[0]?.author ?? '');
    await expectRun(a, p1, c, mem.userId);
  });
});

// ---- BR-16 ----

test.describe('BR-16: the same comment twice starts one run', () => {
  test('TC-16.1: the same comment delivered twice by webhook leaves exactly one run', async ({ request }) => {
    const { a, p1, mem } = world;
    const author = mem.accounts[0]?.author ?? '';
    const ticketRef = await addFakeBoardTicket(a.owner.page, p1.boardPath ?? '');
    const staged = await commentOnFakeBoard(a.owner.page, {
      projectId: p1.id,
      ticketRef,
      body: TRIGGER,
      author,
      deliver: 'poll',
    });
    const comment = { ticketRef, commentId: staged.commentId };
    await deliverBoardComment(request, a, p1, comment, author);
    await deliverBoardComment(request, a, p1, comment, author);
    await expectOneRunOn(a, p1, ticketRef);
  });

  test('TC-16.2: a comment delivered by webhook and then picked up by polling leaves exactly one run', async ({
    request,
  }) => {
    const { a, pl, mem } = world;
    const author = mem.accounts[0]?.author ?? '';
    const ticketRef = await addFakeBoardTicket(a.owner.page, pl.boardPath ?? '');
    const staged = await commentOnFakeBoard(a.owner.page, {
      projectId: pl.id,
      ticketRef,
      body: TRIGGER,
      author,
      deliver: 'poll',
    });
    await deliverBoardComment(request, a, pl, { ticketRef, commentId: staged.commentId }, author);
    await pollNow(a, pl);
    await expectOneRunOn(a, pl, ticketRef);
  });
});

// ---- BR-22 (runs part) ----

test.describe('BR-22: after one account is unlinked only the other still starts runs', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const { dual2 } = world;
    expect(dual2.accounts, 'dual2 has two linked accounts').toHaveLength(2);
    await unlinkFakeAccount(dual2.page, dual2.accounts[0]?.id ?? '');
  });

  test('TC-22.2: a comment by the unlinked account starts no run', async () => {
    const { a, p1, dual2 } = world;
    const c = await boardComment(a, p1, dual2.accounts[0]?.author ?? '');
    await expectNoRun(a, p1, c, UNLINKED);
  });

  test('TC-22.3: a comment by the other account starts a run owned by the person', async () => {
    const { a, p1, dual2 } = world;
    const c = await boardComment(a, p1, dual2.accounts[1]?.author ?? '');
    await expectRun(a, p1, c, dual2.userId);
  });
});

// ---- BR-29 ----

test.describe('BR-29: one person in two orgs is checked in each project only', () => {
  test.describe.configure({ mode: 'serial' });

  test('TC-29.1: run:create in P-A and viewer in P-B: a run starts in P-A and none in P-B', async () => {
    const { a, b, p1, pb, xorg } = world;
    const author = xorg.accounts[0]?.author ?? '';
    await expectRun(a, p1, await boardComment(a, p1, author), xorg.userId);
    const inB = await boardComment(b, pb, author);
    await expectNoRun(b, pb, inB, NOT_PERMITTED);
  });

  test('TC-29.2: with run:create in both orgs a run starts in each and each org shows nothing of the other', async () => {
    const { pa, a, b, p1, pb, xorg } = world;
    await grant(pa, b.id, xorg.userId, 'member', { type: 'project', projectId: pb.id });
    const author = xorg.accounts[0]?.author ?? '';
    await expectRun(a, p1, await boardComment(a, p1, author), xorg.userId);
    await expectRun(b, pb, await boardComment(b, pb, author), xorg.userId);

    const asXorg = (org: Side, path: string) => xorg.page.request.get(path, { headers: { [ORG_HEADER]: org.id } });
    // What each org's Connections shows its own owner: the names that must never appear in the other org's pages.
    const connectionNames = async (side: Side): Promise<string[]> =>
      z
        .array(z.object({ accountName: z.string().min(1) }))
        .parse(await ok(await side.owner.page.request.get('/api/connections'), 200, `${side.slug} connections`))
        .map((c) => c.accountName);
    const namesOf = { [a.id]: await connectionNames(a), [b.id]: await connectionNames(b) };
    const mine: [Side, Proj, Side, Proj][] = [
      [a, p1, b, pb],
      [b, pb, a, p1],
    ];
    for (const [org, own, other, foreign] of mine) {
      // Step 2 "Switch org": what the org switcher does, so the active org is the one the requests below name.
      await ok(
        await xorg.page.request.post('/auth/organization/set-active', {
          data: { organizationId: org.id },
          headers: { origin: new URL(xorg.page.url()).origin },
        }),
        200,
        `switch to ${org.slug}`,
      );
      const ownRuns = RunListResponse.parse(
        await ok(await asXorg(org, `/api/projects/${own.id}/runs?filter=all&pageSize=100`), 200, 'own runs'),
      );
      expect(ownRuns.items.length, `${org.slug} lists its own runs`).toBeGreaterThan(0);
      const foreignRuns = await asXorg(org, `/api/projects/${foreign.id}/runs?filter=all&pageSize=100`);
      expect(foreignRuns.status(), `${org.slug} does not know ${other.slug}'s project`).toBe(404);
      const connections = await asXorg(org, '/api/connections');
      expect(connections.status(), `${org.slug} shows a member no connections`).toBe(403);

      await xorg.page.goto(`/o/${org.slug}/p/${own.id}/runs`);
      await expect(xorg.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
      await expect(xorg.page.locator(`a[href*="${foreign.id}"]`)).toHaveCount(0);

      // Step 2 "open ... Connections": the page itself, in the browser, shows nothing of the other org.
      await xorg.page.goto(`/o/${org.slug}/settings/connections`);
      // The member has run:create only, so the page is the access-denied state, not the connection list.
      await expect(xorg.page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
      await expect(xorg.page.locator(`a[href*="${foreign.id}"]`)).toHaveCount(0);
      const main = (await xorg.page.getByRole('main').innerText()).toLowerCase();
      for (const name of (namesOf[other.id] ?? []).filter((n) => !(namesOf[org.id] ?? []).includes(n))) {
        expect(main, `${org.slug}'s Connections page does not show ${other.slug}'s connection "${name}"`).not.toContain(
          name.toLowerCase(),
        );
      }
    }
  });
});

// ---- BR-43 ----

test.describe('BR-43: a person with two accounts at one provider comments from either', () => {
  test('TC-43.1: a comment as account #1 on P1 and as account #2 on P2 start a run each, both owned by the person', async () => {
    const { a, p1, p2, dual } = world;
    expect(dual.accounts, 'dual has two linked accounts').toHaveLength(2);
    await expectRun(a, p1, await boardComment(a, p1, dual.accounts[0]?.author ?? ''), dual.userId);
    await expectRun(a, p2, await boardComment(a, p2, dual.accounts[1]?.author ?? ''), dual.userId);
  });
});
