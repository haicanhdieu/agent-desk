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
  UserMappingsPage,
  pageOf,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  acceptViaApi,
  addFakeBoardTicket,
  asPlatformAdmin,
  createManagedWebhook,
  createOrg,
  createProjectWith,
  fakeBoardExternalId,
  grant,
  inviteAndSignIn,
  inviteViaApi,
  mapProviderUser,
  newProviderUser,
  ok,
  postFakeComment,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  type InviteScope,
  type RoleKey,
} from './helpers';
import { REPO_NEW, REPO_P1, REPO_P2 } from './rbac-cast';

/*
 * Local end-to-end for runs started by comments through provider user mappings (ADR-0106:
 * BR-12, BR-13, BR-15, BR-18, plus regressions kept from the linked-accounts version of this file). A
 * comment starts a run only when its author's provider user id is mapped, on the connection the event came from, to a
 * user who holds run:create on the project; the run then shows that user as its owner. An org admin (the owner of the
 * org here) maps people through the mapping route, one provider user per account; a `fake-board` account `n` comments
 * as its mapping's login with its provider user id. Comments come in through the dev fake endpoints with an explicit
 * author login and author id; the session is only the way in.
 *
 * Not proved here: the "change request opens and the result comment appears" part of TC-12.2. The local fake pod
 * (packages/core/src/kube/fake-pod.mjs) runs the agent but opens no change request and posts no result comment, so the
 * case asserts the run (right project, owner) and the "started" comment on the board ticket. The lower tests that prove
 * the rest are in apps/worker/test/run.activities.int.test.ts ("a code-side run posts on the change request", "posts a
 * finish comment again when the end status differs, and once per status").
 *
 * Not observable at the surface: the inbound events list shows only refused events (`GET /api/projects/:id/ignored`),
 * so TC-12.1 and TC-12.2 assert the run and its owner, and the refusals assert the outcome and the commenter in that
 * list. The allowed outcome with the provider user id and the mapped user (BR-30) is proved by integration.
 *
 * TC-15.2 (member role without run:create): the role matrix gives the member role run:create (migration 0026), so the
 * refusal for a person who holds nothing on the project is proved with the viewer (TC-15.1) and with an admin of another
 * project (TC-15.2).
 */

test.describe.configure({ timeout: 300_000 });

/** Names this build of the world; renewed by each `beforeAll`, which Playwright runs again for a serial group. */
let TAG = randomBytes(3).toString('hex');
const TRIGGER = '/lk-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const WEBHOOK_SECRET = process.env['FAKE_WEBHOOK_SECRET'] ?? 'dev';
const NOT_PERMITTED = 'ignored_owner_not_permitted';
/** The intake outcome for an author with no mapping on the event's connection (the stored name predates mappings). */
const UNMAPPED = 'ignored_owner_unlinked';
const UNAUTHORIZED = 'ignored_unauthorized';

/** A project and the connection of its own that a provider user is mapped on. */
interface MappingTarget {
  projectId: string;
  connectionId: string;
}

/** A provider user mapped (or not) on project connections: what a comment is written as. */
interface Account {
  /** The provider user id the mapping is keyed by; a comment carries it as its author id. */
  providerUserId: string;
  /** The commenter login the provider shows for it. */
  author: string;
  /** Where it is mapped: one project connection each (a connection belongs to its project); none for a stranger. */
  mappings: MappingTarget[];
}

interface Person {
  handle: string;
  userId: string;
  page: Page;
  /** The provider users the person is mapped to on the board connections of the org's projects. */
  accounts: Account[];
}

interface Proj {
  id: string;
  repo: string;
  boardPath: string | null;
  /** The project's own connection that carries its code. */
  codeConnectionId: string;
  /** The project's own connection that carries its board (the code connection when one serves both). */
  boardConnectionId: string;
}

interface Side {
  id: string;
  slug: string;
  owner: Person;
  boardEmail: string;
  /** The `fake-board` board connections of the org's projects, filled as they are made. */
  boardTargets: MappingTarget[];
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
  /** `mem` on PS's code connection (the same connection carries its board). */
  memCode: Account;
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

/**
 * `admin` maps `who` to a provider user (a new one unless `as` names it) on each target connection, one mapping per
 * project; returns the account.
 */
async function mapAccount(
  admin: Person,
  targets: MappingTarget[],
  who: Person,
  as: { providerUserId: string; providerLogin: string } = newProviderUser(),
): Promise<Account> {
  for (const target of targets) {
    await mapProviderUser(admin.page.request, {
      projectId: target.projectId,
      connectionId: target.connectionId,
      providerUserId: as.providerUserId,
      login: as.providerLogin,
      userId: who.userId,
    });
  }
  return { providerUserId: as.providerUserId, author: as.providerLogin, mappings: targets };
}

/** Maps the person to a new provider user on the board connection of every project of the org; kept on the person. */
async function mapBoard(side: Side, who: Person): Promise<Account> {
  const account = await mapAccount(side.owner, side.boardTargets, who);
  who.accounts.push(account);
  return account;
}

/** The person's n-th board account. */
function accountOf(who: Person, n = 0): Account {
  const account = who.accounts[n];
  if (!account) throw new Error(`${who.handle} has no board account #${n}`);
  return account;
}

/** A provider user nobody mapped: someone else's account. */
function strangerOf(): Account {
  const { providerUserId, providerLogin } = newProviderUser();
  return { providerUserId, author: providerLogin, mappings: [] };
}

/** Deletes the account's mapping on every project connection it is mapped on, as the admin (the Provider users page's Remove). */
async function unmap(admin: Person, account: Account): Promise<void> {
  for (const { projectId, connectionId } of account.mappings) {
    const url = `/api/projects/${projectId}/connections/${connectionId}/user-mappings`;
    const page = UserMappingsPage.parse(await ok(await admin.page.request.get(`${url}?pageSize=100`), 200, 'mappings'));
    const row = page.items.find((m) => m.providerUserId === account.providerUserId);
    expect(row, `${account.author} is mapped on ${connectionId}`).toBeTruthy();
    const res = await admin.page.request.delete(`${url}/${row?.id ?? ''}`);
    expect([200, 204], `userMappings.remove: ${res.status()} ${await res.text()}`).toContain(res.status());
  }
}

async function makeProject(
  owner: Person,
  orgId: string,
  opts: {
    account: number;
    repo: string;
    board?: { path: string; email: string };
    polling?: boolean;
    /** With `polling`, only the board side polls; the repository side takes webhooks. */
    boardPollingOnly?: boolean;
  },
): Promise<Proj> {
  const api = owner.page.request;
  // The project connects `fake` on its own (an app install) and, when it has a board of its own, `fake-board` too.
  const { projectId, code, board } = await createProjectWith(owner.page, {
    connect: { method: 'app', account: opts.account },
    repo: opts.repo,
    ...(opts.board ? { board: { path: opts.board.path, fields: { email: opts.board.email } } } : {}),
    // Each side is saved explicitly: Webhook for webhook deliveries, Polling for the poller cases.
    triggerMode: opts.polling ? ('polling' as const) : ('webhook' as const),
    ...(opts.board
      ? { codeTriggerMode: opts.polling && !opts.boardPollingOnly ? ('polling' as const) : ('webhook' as const) }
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
          trigger: { type: 'command', command: TRIGGER.slice(1), labelFilter: [], target: 'any' },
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
  return {
    id: projectId,
    repo: opts.repo,
    boardPath: project.boardPath ?? null,
    codeConnectionId: code.id,
    boardConnectionId: board.id,
  };
}

async function makeSide(browser: Browser, label: string): Promise<Side> {
  const slug = `lk${label}-${TAG}`;
  const org = await createOrg(platform, `Mapped ${label} ${TAG}`, slug);
  await seedOrgLimits(platform, org.id, AMPLE_LIMITS);
  const owner = await join(browser, org.id, `${label}-owner`, 'owner', { type: 'org' });
  return { id: org.id, slug, owner, boardEmail: `lk-${label}-${TAG}@board.test`, boardTargets: [] };
}

test.beforeAll(async ({ browser, request }) => {
  // The world (two orgs, six projects, ten people, a mapping each) takes minutes on a small machine: the default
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

    // Org A: every project owns its connections (a project's connection is its own): P1, P2 and PL each a fake and a
    // fake-board connection, PS one fake connection that carries its board too.
    // The fake-board connection lists only the fake plugin's fixed boards (dev/demo, dev/demo-2, dev/demo-3), so each
    // project of org A takes its own; org B's has its own connection, so it may reuse one.
    const board = (name: 'p1' | 'p2' | 'pl' | 'pb'): { path: string; email: string } => ({
      path: { p1: 'dev/demo', p2: 'dev/demo-2', pl: 'dev/demo-3', pb: 'dev/demo' }[name],
      email: name === 'pb' ? b.boardEmail : a.boardEmail,
    });
    const p1 = await makeProject(a.owner, a.id, { account: accountNo(), repo: REPO_P1, board: board('p1') });
    const p2 = await makeProject(a.owner, a.id, { account: accountNo(), repo: REPO_P2, board: board('p2') });
    const pl = await makeProject(a.owner, a.id, {
      account: accountNo(),
      repo: REPO_NEW,
      board: board('pl'),
      polling: true,
      // REPO_NEW is also PL's board path, and the two fake providers share one comment store: a repository poll would
      // report each board comment a second time, which two real providers never do (#706).
      boardPollingOnly: true,
    });
    const ps = await makeProject(a.owner, a.id, { account: accountNo(), repo: REPO_P1 });
    a.boardTargets = [p1, p2, pl].map((p) => ({ projectId: p.id, connectionId: p.boardConnectionId }));

    // Org B: one project on its own fake-board board.
    const pb = await makeProject(b.owner, b.id, { account: accountNo(), repo: REPO_P1, board: board('pb') });
    b.boardTargets = [{ projectId: pb.id, connectionId: pb.boardConnectionId }];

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

    // `mem` also comments on PS's code connection, which carries its board.
    const memCode = await mapAccount(a.owner, [{ projectId: ps.id, connectionId: ps.codeConnectionId }], mem);
    world = { pa, a, b, p1, p2, pl, ps, pb, mem, memCode, viewer, adminP2, dual, dual2, qs, xorg };
    for (const who of [mem, viewer, adminP2, qs, xorg]) await mapBoard(a, who);
    for (const who of [dual, dual2]) {
      await mapBoard(a, who);
      await mapBoard(a, who);
    }
    // xorg comments as one provider user in both orgs: org B's admin maps the same provider user on org B's board.
    const xorgAccount = accountOf(xorg);
    await mapAccount(b.owner, b.boardTargets, xorg, {
      providerUserId: xorgAccount.providerUserId,
      providerLogin: xorgAccount.author,
    });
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

/** A new ticket on the project's fake-board board and a comment on it as `account`, posted through the dev endpoint. */
async function boardComment(
  side: Side,
  p: Proj,
  account: Account,
  deliver: 'webhook' | 'poll' = 'webhook',
): Promise<Commented> {
  const ticketRef = await addFakeBoardTicket(side.owner.page, p.boardPath ?? '');
  const result = await postFakeComment(side.owner.page.request, {
    side: 'board',
    repoPath: p.boardPath ?? '',
    ticketRef,
    body: TRIGGER,
    authorHandle: account.author,
    authorId: account.providerUserId,
    projectId: p.id,
    deliver,
  });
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
    (await runsOf(side, p)).filter((r) => r.ticket?.ref.replace(/^#/, '') === c.ticketRef.replace(/^#/, '')),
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
  account: Account,
  /** The plugin's own call that the author is the connected account (what a personal Trello token makes of a person). */
  authorIsDesk = false,
): Promise<void> {
  const payload = Buffer.from(
    JSON.stringify({
      ...(authorIsDesk ? { authorIsDesk: true } : {}),
      deliveryId: `e2e-${randomUUID()}`,
      commentId: c.commentId,
      repoPath: p.boardPath,
      ticketRef: c.ticketRef,
      ticketKind: 'issue',
      body: TRIGGER,
      author: account.author,
      authorId: account.providerUserId,
      authorKind: 'user',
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
    (await runsOf(side, p)).filter((r) => r.ticket?.ref === ticketRef);
  await expect.poll(async () => (await forTicket()).length, { timeout: 60_000, intervals: [500, 1000] }).toBe(1);
  const [run] = await forTicket();
  started.push({ owner: side.owner, runId: run?.id ?? '' });
  await side.owner.page.waitForTimeout(5_000);
  expect((await forTicket()).map((r) => r.id)).toEqual([run?.id]);
}

// ---- BR-12 ----

test.describe('BR-12: a mapped member comments and a run starts', () => {
  test('TC-12.1: a mapped member with run:create comments on a ticket of the board, a run starts in the project and shows them as owner', async () => {
    const { a, p1, mem } = world;
    await expectRun(a, p1, await boardComment(a, p1, accountOf(mem)), mem.userId);
  });

  test('TC-12.2: a mapped member with run:create comments on a change request of a same-connection project, a run starts in its repo and the ticket gets the desk comment', async () => {
    const { a, ps, mem, memCode } = world;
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
        author: memCode.author,
        authorId: memCode.providerUserId,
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

test.describe('BR-13: an author with no mapping starts nothing', () => {
  test('TC-13.1: a comment by an account mapped to nobody starts no run and the ticket gets no comment', async () => {
    const { a, p1 } = world;
    const c = await boardComment(a, p1, strangerOf());
    await expectNoRun(a, p1, c, UNMAPPED);
  });

  test('TC-13.2: the desk answers an unmapped author and a mapped one without permission the same way', async () => {
    const { a, p1, viewer } = world;
    const mappedViewer = await boardComment(a, p1, accountOf(viewer));
    const stranger = await boardComment(a, p1, strangerOf());
    expect(mappedViewer.outcome, 'the viewer is refused for permission').toBe(NOT_PERMITTED);
    expect(stranger.outcome, 'the stranger is refused for no mapping').toBe(UNMAPPED);
    // A reply, when there is one, is posted a moment after the decision: give it time before comparing.
    await a.owner.page.waitForTimeout(5_000);
    const board = p1.boardPath ?? p1.repo;
    expect(await postedOn(a, board, mappedViewer.ticketRef), 'the two tickets got the same replies').toEqual(
      await postedOn(a, board, stranger.ticketRef),
    );
  });
});

// ---- BR-21 ----

test.describe('BR-21: the mapping is judged when the comment is processed', () => {
  test('a member whose mapping is deleted between the comment and its processing starts no run', async () => {
    const { a, pl, qs } = world;
    const account = accountOf(qs);
    const c = await boardComment(a, pl, account, 'poll');
    expect(c.outcome, 'the comment waits for the poller').toBe('queued_for_poll');
    await unmap(a.owner, account);
    await pollNow(a, pl);
    await expect
      .poll(async () => (await ignoredFor(a, pl, c.ticketRef)).map((e) => e.outcome), {
        timeout: 60_000,
        intervals: [500, 1000],
      })
      .toEqual([UNMAPPED]);
    // The poll above passes on the first row it sees: give the intake time to write a second one (#706).
    await a.owner.page.waitForTimeout(5_000);
    expect((await ignoredFor(a, pl, c.ticketRef)).map((e) => e.outcome)).toEqual([UNMAPPED]);
    expect((await runsOf(a, pl)).filter((r) => r.ticket?.ref === c.ticketRef)).toEqual([]);
  });
});

// ---- BR-15 ----

test.describe('BR-15: a mapped author without run:create on the project starts nothing', () => {
  test('TC-15.1: a mapped viewer comments on a ticket of P1 and no run starts', async () => {
    const { a, p1, viewer } = world;
    const c = await boardComment(a, p1, accountOf(viewer));
    await expectNoRun(a, p1, c, NOT_PERMITTED);
  });

  test('TC-15.2: a user who is admin of P2 only comments on a ticket of P1 and no run starts for P1', async () => {
    const { a, p1, adminP2 } = world;
    const c = await boardComment(a, p1, accountOf(adminP2));
    await expectNoRun(a, p1, c, NOT_PERMITTED);
  });

  test('TC-15.3: the same user comments on a ticket of P2 and a run starts for P2 (the permission alone decides)', async () => {
    const { a, p2, adminP2 } = world;
    const c = await boardComment(a, p2, accountOf(adminP2));
    await expectRun(a, p2, c, adminP2.userId);
  });
});

// ---- trust ----

test.describe('Trust: only a trusted commenter starts a run', () => {
  async function fakeComment(
    trust: 'NONE' | 'MEMBER',
  ): Promise<{ ticketRef: string; outcome: string; runId?: string }> {
    const { a, ps, memCode } = world;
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
        author: memCode.author,
        authorId: memCode.providerUserId,
        authorAssociation: trust,
      },
    });
    const body = z
      .object({ outcome: z.string(), runId: z.string().optional() })
      .parse(await ok(res, 201, 'fake comment'));
    return { ticketRef: String(ticket), ...body };
  }

  test('a mapped commenter with run:create who is not trusted on the fake host starts no run', async () => {
    const { a, ps } = world;
    const c = await fakeComment('NONE');
    await expectNoRun(a, ps, c, UNAUTHORIZED);
  });

  test('the same commenter with a trusted author value starts a run', async () => {
    const { a, ps, mem } = world;
    await expectRun(a, ps, await fakeComment('MEMBER'), mem.userId);
  });
});

// ---- the same comment twice ----

test.describe('#493: a personal account on a separate board connection is a person, not the desk', () => {
  /** Stage a board comment on a new ticket, then deliver it by webhook flagged as written by the connected account. */
  const deskFlagged = async (request: APIRequestContext, p: Proj, account: Account): Promise<string> => {
    const { a } = world;
    const ticketRef = await addFakeBoardTicket(a.owner.page, p.boardPath ?? '');
    const staged = await postFakeComment(a.owner.page.request, {
      side: 'board',
      repoPath: p.boardPath ?? '',
      ticketRef,
      body: TRIGGER,
      authorHandle: account.author,
      authorId: account.providerUserId,
      projectId: p.id,
      deliver: 'poll',
    });
    await deliverBoardComment(request, a, p, { ticketRef, commentId: staged.commentId }, account, true);
    return ticketRef;
  };

  test('a command from the connected account, mapped to a member with run:create, starts a run owned by that member', async ({
    request,
  }) => {
    const { a, p1, mem } = world;
    const ticketRef = await deskFlagged(request, p1, accountOf(mem));
    await expectOneRunOn(a, p1, ticketRef);
    const [run] = (await runsOf(a, p1)).filter((r) => r.ticket?.ref === ticketRef);
    expect((await runOf(a.owner.page, run?.id ?? '')).ownerUserId, 'the member owns the run').toBe(mem.userId);
  });

  test('a command from the connected account that is mapped to nobody starts no run', async ({ request }) => {
    const { a, p1 } = world;
    const ticketRef = await deskFlagged(request, p1, strangerOf());
    await expect
      .poll(async () => (await ignoredFor(a, p1, ticketRef)).map((e) => e.outcome), { timeout: 60_000 })
      .toContain(UNMAPPED);
    expect((await runsOf(a, p1)).filter((r) => r.ticket?.ref === ticketRef)).toEqual([]);
  });

  test('a command from the connected account mapped to a viewer starts no run', async ({ request }) => {
    const { a, p1, viewer } = world;
    const ticketRef = await deskFlagged(request, p1, accountOf(viewer));
    await expect
      .poll(async () => (await ignoredFor(a, p1, ticketRef)).map((e) => e.outcome), { timeout: 60_000 })
      .toContain(NOT_PERMITTED);
    expect((await runsOf(a, p1)).filter((r) => r.ticket?.ref === ticketRef)).toEqual([]);
  });
});

test.describe('Regression: the same comment twice starts one run', () => {
  test('the same comment delivered twice by webhook leaves exactly one run', async ({ request }) => {
    const { a, p1, mem } = world;
    const account = accountOf(mem);
    const ticketRef = await addFakeBoardTicket(a.owner.page, p1.boardPath ?? '');
    const staged = await postFakeComment(a.owner.page.request, {
      side: 'board',
      repoPath: p1.boardPath ?? '',
      ticketRef,
      body: TRIGGER,
      authorHandle: account.author,
      authorId: account.providerUserId,
      projectId: p1.id,
      deliver: 'poll',
    });
    const comment = { ticketRef, commentId: staged.commentId };
    await deliverBoardComment(request, a, p1, comment, account);
    await deliverBoardComment(request, a, p1, comment, account);
    await expectOneRunOn(a, p1, ticketRef);
  });

  test('a comment picked up by polling and then delivered by webhook leaves exactly one run', async ({ request }) => {
    const { a, pl, mem } = world;
    const account = accountOf(mem);
    const ticketRef = await addFakeBoardTicket(a.owner.page, pl.boardPath ?? '');
    const staged = await postFakeComment(a.owner.page.request, {
      side: 'board',
      repoPath: pl.boardPath ?? '',
      ticketRef,
      body: TRIGGER,
      authorHandle: account.author,
      authorId: account.providerUserId,
      projectId: pl.id,
      deliver: 'poll',
    });
    await pollNow(a, pl);
    await expectOneRunOn(a, pl, ticketRef);
    // A Polling side ignores webhook deliveries, so the board takes Webhook for the second delivery. It goes this way
    // round because a switch to Polling starts the cursor at the switch time, past an older comment.
    const setBoardMode = async (triggerMode: 'polling' | 'webhook'): Promise<void> => {
      await ok(
        await a.owner.page.request.patch(`/api/projects/${pl.id}`, { data: { triggerMode } }),
        200,
        `set the board to ${triggerMode}`,
      );
    };
    await createManagedWebhook(a.owner.page, pl.id, { id: pl.boardConnectionId });
    await setBoardMode('webhook');
    try {
      await deliverBoardComment(request, a, pl, { ticketRef, commentId: staged.commentId }, account);
      await expectOneRunOn(a, pl, ticketRef);
      expect(
        (await ignoredFor(a, pl, ticketRef)).map((e) => e.outcome),
        'the delivery was not ignored for the side',
      ).not.toContain('ignored_side_polling');
    } finally {
      await setBoardMode('polling');
    }
  });
});

// ---- BR-6: one mapping removed, the other stays ----

test.describe('BR-6: after one mapping is removed only the other still starts runs', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const { a, dual2 } = world;
    expect(dual2.accounts, 'dual2 has two mapped accounts').toHaveLength(2);
    await unmap(a.owner, accountOf(dual2, 0));
  });

  test('a comment by the removed account starts no run', async () => {
    const { a, p1, dual2 } = world;
    const c = await boardComment(a, p1, accountOf(dual2, 0));
    await expectNoRun(a, p1, c, UNMAPPED);
  });

  test('a comment by the other account starts a run owned by the person', async () => {
    const { a, p1, dual2 } = world;
    const c = await boardComment(a, p1, accountOf(dual2, 1));
    await expectRun(a, p1, c, dual2.userId);
  });
});

// ---- one person in two orgs ----

test.describe('Two orgs: one person is checked in each project only', () => {
  test.describe.configure({ mode: 'serial' });

  test('run:create in P-A and viewer in P-B: a run starts in P-A and none in P-B', async () => {
    const { a, b, p1, pb, xorg } = world;
    const account = accountOf(xorg);
    await expectRun(a, p1, await boardComment(a, p1, account), xorg.userId);
    const inB = await boardComment(b, pb, account);
    await expectNoRun(b, pb, inB, NOT_PERMITTED);
  });

  test('with run:create in both orgs a run starts in each and each org shows nothing of the other', async () => {
    const { pa, a, b, p1, p2, pl, ps, pb, xorg } = world;
    await grant(pa, b.id, xorg.userId, 'member', { type: 'project', projectId: pb.id });
    const account = accountOf(xorg);
    await expectRun(a, p1, await boardComment(a, p1, account), xorg.userId);
    await expectRun(b, pb, await boardComment(b, pb, account), xorg.userId);

    const asXorg = (org: Side, path: string) => xorg.page.request.get(path, { headers: { [ORG_HEADER]: org.id } });
    // What each org's Connections shows its own owner: the names that must never appear in the other org's pages.
    const connectionNames = async (side: Side, projects: Proj[]): Promise<string[]> =>
      (
        await Promise.all(
          projects.map(async (p) =>
            z
              .array(z.object({ accountName: z.string().min(1) }))
              .parse(
                await ok(
                  await side.owner.page.request.get(`/api/projects/${p.id}/connections`),
                  200,
                  `${side.slug} connections`,
                ),
              )
              .map((c) => c.accountName),
          ),
        )
      ).flat();
    const namesOf = {
      [a.id]: await connectionNames(a, [p1, p2, pl, ps]),
      [b.id]: await connectionNames(b, [pb]),
    };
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
      const connections = await asXorg(org, `/api/projects/${own.id}/connections`);
      expect(connections.status(), `${org.slug} shows a member no connections`).toBe(403);
      const orgConnections = await asXorg(org, '/api/connections');
      expect(orgConnections.status(), `${org.slug} has no org-level connection list any more`).toBe(404);

      await xorg.page.goto(`/o/${org.slug}/p/${own.id}/runs`);
      await expect(xorg.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
      await expect(xorg.page.locator(`a[href*="${foreign.id}"]`)).toHaveCount(0);

      // Step 2 "open ... Connections": the page itself, in the browser, shows nothing of the other org.
      await xorg.page.goto(`/o/${org.slug}/p/${own.id}/desk/connections`);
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

// ---- several provider users for one person ----

test.describe('Several provider users: a person with two accounts at one provider comments from either', () => {
  test('a comment as account #1 on P1 and as account #2 on P2 start a run each, both owned by the person', async () => {
    const { a, p1, p2, dual } = world;
    expect(dual.accounts, 'dual has two mapped accounts').toHaveLength(2);
    await expectRun(a, p1, await boardComment(a, p1, accountOf(dual, 0)), dual.userId);
    await expectRun(a, p2, await boardComment(a, p2, accountOf(dual, 1)), dual.userId);
  });
});
