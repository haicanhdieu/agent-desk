import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { z } from 'zod';
import {
  AgentDto,
  IgnoredEventDto,
  ProjectDto,
  RuleDto,
  ReconnectResponse,
  RunListResponse,
  pageOf,
  AuditEntryDto,
  type ConnectionDto,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  REPO,
  REPO_RADIO,
  addFakeBoardTicket,
  fakeBoardExternalId,
  finishFakeAuthorize,
  mapProviderUser,
  newProviderUser,
  asPlatformAdmin,
  connectFake,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  ok,
  openAgent,
  providerNameOf,
  scriptWebhookOutcome,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  waitForSideRegistration,
} from './helpers';

/*
 * Local end-to-end for the trigger mode of each side (spec "E2E requirements": BR-1, BR-3 to BR-7, BR-15 to BR-18,
 * BR-20, BR-21, BR-25 to BR-28, BR-30, BR-31). Every case builds its own connection (a random fake account, so its hooks
 * are counted on their own) and its own project, and talks to the fake provider through the dev routes: a scripted
 * webhook outcome (`POST /dev/fake/connections/:externalId/webhook-outcome`) and the hooks it recorded
 * (`GET /dev/fake/hooks`). A webhook delivery is a signed POST to `/webhooks/fake`, as a provider sends it.
 *
 * Open questions of the spec (E2E Q1 to Q6): the audit log's row labels are not fixed, so TC-21.x assert the changed
 * field, its old value and its new value through the project audit API; TC-3.4 (no connection yet) is a mock case;
 * `failed:unavailable` stands for an unreachable provider (TC-27.3); TC-26.2 asserts that no project gets two runs;
 * TC-20.2 asserts that the Check now control is absent.
 */

test.describe.configure({ timeout: 300_000 });

// Renewed by every `beforeAll`: Playwright runs it again in a new worker after a failure, and the org slug must be new.
let TAG = randomBytes(3).toString('hex');
const TRIGGER = '/tm-run';
const RUNNER = { cpuMillicores: 500, memoryMiB: 1024 };
const BOARD_PATH = 'dev/demo';
const WEBHOOK_SECRET = process.env['FAKE_WEBHOOK_SECRET'] ?? 'dev';
const CommentStored = z.object({ commentId: z.string() });

interface World {
  pa: APIRequestContext;
  orgId: string;
  slug: string;
  handle: string;
  userId: string;
  ctx: BrowserContext;
  page: Page;
}

let world: World | undefined;
const projectIds: string[] = [];
const started: string[] = [];

function w(): World {
  if (!world) throw new Error('the world is not built');
  return world;
}

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  TAG = randomBytes(3).toString('hex');
  const pa = await asPlatformAdmin();
  const ctx = await browser.newContext();
  try {
    const slug = `tm-${TAG}`;
    const org = await createOrg(pa, `Trigger mode ${TAG}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const page = await ctx.newPage();
    const handle = `tm-owner-${TAG}`;
    const { userId } = await inviteAndSignIn(page, pa, org.id, handle, 'owner', { type: 'org' });
    world = { pa, orgId: org.id, slug, handle, userId, ctx, page };
  } catch (error) {
    await ctx.close().catch(() => null);
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  if (!world) return;
  for (const runId of started) await world.page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  await world.ctx.close().catch(() => null);
  await world.pa.dispose().catch(() => null);
});

// ---- Building blocks ----

interface Conn {
  dto: ConnectionDto;
  /** The connection's handle at the fake provider, the key of its hooks and scripted outcomes. */
  externalId: string;
  account: number;
  /** The provider user mapped to the owner on this connection: a comment of theirs starts a run as the owner. */
  commenter: Commenter;
}

interface Commenter {
  login: string;
  id: string;
}

/** Maps the org owner to a new provider user on the connection; a comment starts a run only as a mapped provider user. */
async function mapOwner(connectionId: string): Promise<Commenter> {
  const { providerUserId, providerLogin } = newProviderUser();
  await mapProviderUser(w().page.request, {
    connectionId,
    providerUserId,
    login: providerLogin,
    userId: w().userId,
  });
  return { login: providerLogin, id: providerUserId };
}

/** A new per-target (`person`) or app-level (`app`) fake connection on a random account. */
async function freshConn(method: 'person' | 'app' = 'person'): Promise<Conn> {
  const account = randomInt(100_000, 999_999);
  const dto = await connectFake(w().page, method, account);
  return { dto, externalId: `fake-${account}`, account, commenter: await mapOwner(dto.id) };
}

interface Proj {
  id: string;
  conn: Conn;
  repo: string;
}

interface ProjectOptions {
  mode?: 'polling' | 'webhook';
  runnable?: boolean;
  repo?: string;
  interval?: 300 | 600 | 900 | 1800;
}

/** A project on one connection, saved on `mode` (Polling when left out) on both sides. */
async function projectOn(conn: Conn, opts: ProjectOptions = {}): Promise<Proj> {
  const repo = opts.repo ?? REPO;
  const { projectId } = await createProjectWith(w().page, {
    code: conn.dto,
    repo,
    ...(opts.mode ? { triggerMode: opts.mode, codeTriggerMode: opts.mode } : {}),
    ...(opts.interval ? { pollIntervalSeconds: opts.interval, codePollIntervalSeconds: opts.interval } : {}),
  });
  projectIds.push(projectId);
  if (opts.runnable) await makeRunnable(projectId);
  if (opts.mode === 'webhook') await waitForSideRegistration(w().page, projectId, 'board', 'registered');
  return { id: projectId, conn, repo };
}

/** What a run needs: a runner size, project limits, an agent credential and a rule for TRIGGER. */
async function makeRunnable(projectId: string): Promise<void> {
  const { page, orgId } = w();
  const api = page.request;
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
}

async function readProject(projectId: string): Promise<ProjectDto> {
  return ProjectDto.parse(await ok(await w().page.request.get(`/api/projects/${projectId}`), 200, 'project'));
}

/** Deletes a project and drops it from the ids whose limits are seeded. */
async function deleteProject(projectId: string): Promise<APIResponse> {
  const res = await w().page.request.delete(`/api/projects/${projectId}`);
  const at = projectIds.indexOf(projectId);
  if (at >= 0) projectIds.splice(at, 1);
  return res;
}

/** Saves `mode` on both sides of a same-connection project (the API wants the two sides equal). */
async function saveMode(projectId: string, mode: 'polling' | 'webhook'): Promise<APIResponse> {
  return w().page.request.patch(`/api/projects/${projectId}`, { data: { triggerMode: mode, codeTriggerMode: mode } });
}

async function hooksOf(conn: { externalId: string }): Promise<string[]> {
  // The dev route answers `{ hooks: [...] }`; the shared `fakeHooks` helper parses a bare array, so this reads it itself.
  const res = await w().page.request.get(`/dev/fake/hooks?externalId=${encodeURIComponent(conn.externalId)}`);
  const body = z.object({ hooks: z.array(z.object({ path: z.string(), url: z.string() })) });
  return body.parse(await ok(res, 200, 'fake hooks')).hooks.map((h) => h.path);
}

async function newIssue(): Promise<number> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await w().page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number, kind: 'issue', title: `tm issue ${number}`, labels: [] },
    }),
    201,
    'fake ticket',
  );
  return number;
}

/** A command comment stored at the provider; no webhook is sent and nothing polls it yet. */
async function storeComment(conn: Conn, ticketNumber: number): Promise<string> {
  const res = await w().page.request.post('/dev/fake/comments', {
    data: {
      repoPath: REPO,
      ticketNumber,
      body: TRIGGER,
      author: conn.commenter.login,
      authorId: conn.commenter.id,
      deliver: 'poll',
    },
  });
  return CommentStored.parse(await ok(res, 201, 'fake comment')).commentId;
}

/** The signed webhook delivery of a stored comment, as the provider sends it to `POST /webhooks/fake`. */
async function deliver(
  conn: Conn,
  ticketNumber: number,
  commentId: string,
  signWith: string = WEBHOOK_SECRET,
): Promise<APIResponse> {
  const payload = Buffer.from(
    JSON.stringify({
      deliveryId: `e2e-${randomUUID()}`,
      commentId,
      repoPath: REPO,
      ticketRef: String(ticketNumber),
      ticketKind: 'issue',
      body: TRIGGER,
      author: conn.commenter.login,
      authorId: conn.commenter.id,
      authorAssociation: 'OWNER',
      createdAt: new Date().toISOString(),
      externalId: conn.externalId,
    }),
  );
  return w().page.request.post(`${API}/webhooks/fake`, {
    data: payload,
    headers: {
      'content-type': 'application/json',
      'x-fake-signature': createHmac('sha256', signWith).update(payload).digest('hex'),
    },
  });
}

/** Stores a command comment on a new ticket and delivers it as a webhook. */
async function webhookComment(conn: Conn): Promise<{ ticketNumber: number; commentId: string; res: APIResponse }> {
  const ticketNumber = await newIssue();
  const commentId = await storeComment(conn, ticketNumber);
  return { ticketNumber, commentId, res: await deliver(conn, ticketNumber, commentId) };
}

/** The runs of a project for a ticket, by its number (`fake`) or its ref (`FB-12` on the fake board). */
async function runsFor(projectId: string, ticket: number | string): Promise<RunListResponse['items']> {
  const list = RunListResponse.parse(
    await ok(await w().page.request.get(`/api/projects/${projectId}/runs?filter=all&pageSize=100`), 200, 'run list'),
  );
  const mine = list.items.filter((r) => r.ticket.ref.replace(/^#/, '') === String(ticket));
  for (const r of mine) started.push(r.id);
  return mine;
}

/** Exactly one run for the ticket, and still one after the intake had time to see the comment again. */
async function expectOneRun(projectId: string, ticketNumber: number | string): Promise<void> {
  await expect
    .poll(async () => (await runsFor(projectId, ticketNumber)).length, { timeout: 60_000, intervals: [500, 1000] })
    .toBe(1);
  await w().page.waitForTimeout(3_000);
  expect((await runsFor(projectId, ticketNumber)).length, 'still one run').toBe(1);
}

async function expectNoRun(projectId: string, ticketNumber: number): Promise<void> {
  await w().page.waitForTimeout(3_000);
  expect(await runsFor(projectId, ticketNumber), 'no run').toEqual([]);
}

// Two projects cannot share a repository on one connection, so the cases that need two projects on one board put
// the board on the fake board and give each project its own repository.

interface BoardSide {
  code: Conn;
  board: ConnectionDto;
  /** The board connection's handle at the fake board, the key of its hooks. */
  boardExternalId: string;
  /** The provider user mapped to the owner on the board connection. */
  author: Commenter;
}

async function boardSide(): Promise<BoardSide> {
  const { page } = w();
  const code = await freshConn();
  const email = `tm-${TAG}-${randomBytes(3).toString('hex')}@board.test`;
  const board = await connectFakeBoard(page, { email });
  return {
    code,
    board,
    boardExternalId: fakeBoardExternalId(FAKE_BOARD_SITE, email),
    author: await mapOwner(board.id),
  };
}

/** A project with its code on `repo` and its board on the shared fake board path; the code side stays Polling. */
async function boardProject(s: BoardSide, repo: string, mode?: 'webhook'): Promise<string> {
  const { projectId } = await createProjectWith(w().page, {
    code: s.code.dto,
    repo,
    board: s.board,
    boardPath: BOARD_PATH,
    ...(mode ? { triggerMode: mode } : {}),
  });
  projectIds.push(projectId);
  await makeRunnable(projectId);
  if (mode) await waitForSideRegistration(w().page, projectId, 'board', 'registered');
  return projectId;
}

/** Project limits for several projects in one call (the route sets the rows it is given). */
async function seedLimitsFor(ids: string[]): Promise<void> {
  const { page, orgId } = w();
  await ok(
    await page.request.put(`/api/orgs/${orgId}/resource-allocations`, {
      data: { rows: ids.map((projectId) => ({ projectId, limits: AMPLE_LIMITS })) },
    }),
    200,
    'seed project limits',
  );
}

/** Saves a mode on the board side only. */
async function saveBoardMode(projectId: string, mode: 'polling' | 'webhook'): Promise<APIResponse> {
  return w().page.request.patch(`/api/projects/${projectId}`, { data: { triggerMode: mode } });
}

/** A command comment on a new ticket of the fake board, delivered as the board's signed webhook. */
async function boardWebhookComment(s: BoardSide): Promise<{ ticketRef: string; res: APIResponse }> {
  const { page } = w();
  const ticketRef = await addFakeBoardTicket(page, BOARD_PATH);
  const stored = await page.request.post('/dev/fake/comments', {
    data: {
      provider: 'fake-board',
      repoPath: BOARD_PATH,
      ticketRef,
      body: TRIGGER,
      author: s.author.login,
      authorId: s.author.id,
      deliver: 'poll',
    },
  });
  const { commentId } = CommentStored.parse(await ok(stored, 201, 'fake board comment'));
  const payload = Buffer.from(
    JSON.stringify({
      deliveryId: `e2e-${randomUUID()}`,
      commentId,
      repoPath: BOARD_PATH,
      ticketRef,
      ticketKind: 'issue',
      body: TRIGGER,
      author: s.author.login,
      authorId: s.author.id,
      authorTrusted: true,
      createdAt: new Date().toISOString(),
      externalId: s.boardExternalId,
    }),
  );
  const res = await page.request.post(`${API}/webhooks/fake-board`, {
    data: payload,
    headers: {
      'content-type': 'application/json',
      'x-fake-board-signature': createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex'),
    },
  });
  return { ticketRef, res };
}

async function ignoredFor(projectId: string): Promise<IgnoredEventDto[]> {
  return pageOf(IgnoredEventDto).parse(
    await ok(await w().page.request.get(`/api/projects/${projectId}/ignored?pageSize=100`), 200, 'ignored list'),
  ).items;
}

async function auditOf(projectId: string): Promise<AuditEntryDto[]> {
  return pageOf(AuditEntryDto).parse(
    await ok(await w().page.request.get(`/api/projects/${projectId}/audit?pageSize=100`), 200, 'project audit'),
  ).items;
}

const Reason = z
  .object({ errors: z.array(z.object({ pointer: z.string(), reason: z.string().optional() }).passthrough()).min(1) })
  .passthrough();

// ---- UI locators ----

/** A side's trigger mode control; a same-connection project has one, named after the board. */
const modeControl = (page: Page, name = 'Board trigger mode'): Locator =>
  page.getByRole('radiogroup', { name, exact: true });
const modeRadio = (page: Page, mode: 'Webhook' | 'Polling', name?: string): Locator =>
  modeControl(page, name).getByRole('radio', { name: mode, exact: true });
const intervalControl = (page: Page): Locator => page.getByRole('radiogroup', { name: 'Check every', exact: true });
const checkNow = (page: Page): Locator => page.getByRole('button', { name: 'Check now', exact: true });

const openDesk = async (projectId: string): Promise<Page> => {
  const { page, slug } = w();
  await openAgent(page, slug, projectId, 'github');
  return page;
};

const isProjectPatch = (res: { url(): string; request(): { method(): string } }): boolean =>
  res.request().method() === 'PATCH' && /\/api\/projects\/[^/?]+$/.test(new URL(res.url()).pathname);

/** Picks `mode` on a side of the Repository and board tab and waits for the save to be answered. */
async function pickMode(
  page: Page,
  mode: 'Webhook' | 'Polling',
  name?: string,
): Promise<Awaited<ReturnType<Page['waitForResponse']>>> {
  const answered = page.waitForResponse(isProjectPatch);
  await modeRadio(page, mode, name).click();
  return answered;
}

const setupGroup = (page: Page, side: 'both' | 'repository' | 'board' = 'both'): Locator =>
  page.getByRole('radiogroup', {
    name: `How Agent Desk hears about new comments${side === 'both' ? '' : ` on the ${side}`}`,
    exact: true,
  });

/** Opens setup step 1 on a connection and picks the repository and the board of it. */
async function openSetup(conn: Conn): Promise<Page> {
  const { page, slug } = w();
  await page.goto(`/o/${slug}/projects/new/repo?connection=${conn.dto.id}`);
  await expect(page.getByRole('heading', { name: 'Connect a repository', level: 1 })).toBeVisible({ timeout: 30_000 });
  // The org holds many connections: the Board section does not follow `?connection=`, so both sections are set.
  for (const section of ['Repository', 'Board']) {
    await page.getByRole('region', { name: section }).getByLabel('Connection').selectOption(conn.dto.id);
  }
  return page;
}

async function pickRepoAndBoard(page: Page, repo: RegExp = REPO_RADIO): Promise<void> {
  await page.getByRole('region', { name: 'Repository' }).getByRole('radio', { name: repo }).check();
  await page.getByRole('region', { name: 'Board' }).getByRole('radio', { name: repo }).check();
}

/** The project created on a connection by the setup (its newest). */
async function projectCreatedOn(conn: Conn): Promise<ProjectDto | undefined> {
  const list = pageOf(ProjectDto).parse(
    await ok(await w().page.request.get('/api/projects?pageSize=100'), 200, 'projects'),
  );
  const mine = list.items.filter((p) => p.codeConnectionId === conn.dto.id);
  for (const p of mine) if (!projectIds.includes(p.id)) projectIds.push(p.id);
  return mine[0];
}

/** Reconnects a connection as its admin does (the Reconnect action), through the provider's consent page. */
async function reconnect(conn: Conn): Promise<void> {
  const { page } = w();
  const res = await page.request.post(`/api/connections/${conn.dto.id}/reconnect`, { data: {} });
  const answer = ReconnectResponse.parse(JSON.parse(await res.text()) as unknown);
  if (answer.kind === 'redirect') {
    await page.goto(answer.url);
    await finishFakeAuthorize(page, conn.account);
  }
}

/** Records a connection-wide skip on a connection (a refused Webhook save does it), then returns. */
async function recordConnectionSkip(conn: Conn, reason: string): Promise<void> {
  await scriptWebhookOutcome(w().page, conn.externalId, `skipped:${reason}:connection`);
  const probe = await projectOn(conn, { repo: 'dev/demo-3' });
  const res = await saveMode(probe.id, 'webhook');
  expect(res.status(), await res.text()).toBe(400);
}

// ---- BR-1: one Trigger mode row for a same-connection project ----

test.describe('BR-1: one Trigger mode row for a same-connection project', () => {
  test('TC-1.1: a same-connection project shows one Trigger mode row in the Board section and one Check every', async () => {
    const p = await projectOn(await freshConn(), { interval: 600 });
    const page = await openDesk(p.id);

    await expect(page.getByText('Trigger mode', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('radiogroup', { name: /trigger mode$/i })).toHaveCount(1);
    await expect(intervalControl(page)).toHaveCount(1);
    await expect(intervalControl(page).getByRole('radio', { name: '10 min', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(
      page.getByText(
        'Covers the repository and the board. Webhook is near-instant. Polling works without a public URL; runs start up to one interval later.',
        { exact: true },
      ),
    ).toBeVisible();
    const repository = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Repository', exact: true }) });
    const board = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Board', exact: true }) });
    await expect(repository.getByText('Trigger mode', { exact: true })).toHaveCount(0);
    await expect(board.getByText('Trigger mode', { exact: true })).toHaveCount(1);
  });

  test('TC-1.2: changing Check every to 30 min runs both sides on 30 min and no second interval appears', async () => {
    const p = await projectOn(await freshConn(), { interval: 600 });
    const page = await openDesk(p.id);

    const answered = page.waitForResponse(isProjectPatch);
    await intervalControl(page).getByRole('radio', { name: '30 min', exact: true }).click();
    expect((await answered).status(), 'the interval save is accepted').toBe(200);

    await page.reload();
    await expect(intervalControl(page)).toHaveCount(1);
    await expect(intervalControl(page).getByRole('radio', { name: '30 min', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    const saved = await readProject(p.id);
    expect(saved.pollIntervalSeconds, 'the board side runs on 30 min').toBe(1800);
    expect(saved.codePollIntervalSeconds, 'the repository side runs on 30 min').toBe(1800);
  });
});

// ---- BR-3: setup step 1 mode groups ----

test.describe('BR-3: setup step 1 mode groups', () => {
  test('TC-3.3: a repository and a board from different connections show a mode group per section, each with its modes', async () => {
    const { page } = w();
    const code = await freshConn();
    const board = await connectFakeBoard(page, { email: `tm-${TAG}-${randomBytes(3).toString('hex')}@board.test` });
    await openSetup(code);
    await page.getByRole('region', { name: 'Board' }).getByLabel('Connection').selectOption(board.id);
    await page.getByRole('region', { name: 'Repository' }).getByRole('radio', { name: REPO_RADIO }).check();
    await page.getByRole('region', { name: 'Board' }).getByRole('radio').first().check();

    await expect(setupGroup(page, 'repository')).toBeVisible();
    await expect(setupGroup(page, 'board')).toBeVisible();
    await expect(setupGroup(page)).toHaveCount(0);
    for (const side of ['repository', 'board'] as const) {
      await expect(setupGroup(page, side).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
      await expect(setupGroup(page, side).getByRole('radio', { name: 'Polling', exact: true })).toBeVisible();
    }
  });
});

// ---- BR-4 and BR-5: which modes are offered ----

test.describe('BR-4 and BR-5: the modes a side offers', () => {
  test('TC-4.1: a connection with a recorded connection-wide skip offers Polling only, with the reason and the fix', async () => {
    const conn = await freshConn();
    await recordConnectionSkip(conn, 'secret_missing');
    try {
      const page = await openSetup(conn);
      await pickRepoAndBoard(page);

      // One mode left: the group shows as text, with no Webhook option.
      await expect(page.getByText('How Agent Desk hears about new comments', { exact: true })).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Webhook', exact: true })).toHaveCount(0);
      await expect(
        page.getByText('Webhook is not available for this connection: webhooks are not set up on this deployment.'),
      ).toBeVisible();
      await expect(page.getByText('Ask your operator to set them up, or use Polling.')).toBeVisible();
    } finally {
      await scriptWebhookOutcome(w().page, conn.externalId, 'registered');
    }
  });

  test('TC-5.1: a connection that can carry hooks offers Webhook and Polling in the mode group', async () => {
    const page = await openSetup(await freshConn());
    await pickRepoAndBoard(page);

    await expect(setupGroup(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
    await expect(setupGroup(page).getByRole('radio', { name: 'Polling', exact: true })).toBeVisible();
  });

  test('TC-5.2: after a refused Webhook save on the repository, Webhook is still offered with the last failure', async () => {
    const { page } = w();
    const code = await freshConn();
    const board = await connectFakeBoard(page, { email: `tm-${TAG}-${randomBytes(3).toString('hex')}@board.test` });
    const { projectId } = await createProjectWith(page, { code: code.dto, repo: REPO, board, boardPath: BOARD_PATH });
    projectIds.push(projectId);
    await scriptWebhookOutcome(page, code.externalId, 'skipped:no_permission');
    const refused = await page.request.patch(`/api/projects/${projectId}`, { data: { codeTriggerMode: 'webhook' } });
    expect(refused.status(), await refused.text()).toBe(400);

    await openDesk(projectId);
    await expect(modeRadio(page, 'Webhook', 'Repository trigger mode')).toBeVisible();
    await expect(modeRadio(page, 'Polling', 'Repository trigger mode')).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.getByText('Last webhook setup failed: the account cannot add webhooks to this repository.'),
    ).toBeVisible();
    await expect(page.getByText('Reconnect with an account that can, or use Polling.')).toBeVisible();
  });
});

// ---- BR-6: Polling is the default ----

test.describe('BR-6: Polling is the default', () => {
  test('TC-6.2: a project created without a mode is Polling on both sides and adds no hook', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    const saved = await readProject(p.id);
    expect(saved.triggerMode, 'the board side').toBe('polling');
    expect(saved.codeTriggerMode, 'the repository side').toBe('polling');

    const page = await openDesk(p.id);
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });

  test('TC-6.3: pressing Continue in setup without changing a mode creates the project on Polling and adds no hook', async () => {
    const conn = await freshConn();
    const page = await openSetup(conn);
    await pickRepoAndBoard(page);
    await expect(setupGroup(page).getByRole('radio', { name: 'Polling', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible({ timeout: 30_000 });

    const created = await projectCreatedOn(conn);
    expect(created, 'the project exists').toBeDefined();
    expect(created?.triggerMode).toBe('polling');
    expect(created?.codeTriggerMode).toBe('polling');
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });
});

// ---- BR-7: 400 when Webhook cannot be carried ----

test.describe('BR-7: 400 when Webhook cannot be carried', () => {
  test.describe.configure({ mode: 'serial' });
  let conn: Conn | undefined;

  test('TC-7.1: saving Webhook on a connection with a recorded skip answers 400 on /triggerMode and changes nothing', async () => {
    conn = await freshConn();
    const p = await projectOn(conn);
    await scriptWebhookOutcome(w().page, conn.externalId, 'skipped:secret_missing:connection');

    const res = await saveMode(p.id, 'webhook');
    const text = await res.text();
    expect(res.status(), text).toBe(400);
    const body = Reason.parse(JSON.parse(text));
    expect(body.errors[0]?.pointer).toBe('/triggerMode');
    expect(body.errors[0]?.reason, 'the reason is named').toBe('secret_missing');

    // The connection now offers Polling only: the mode shows as text, with no Webhook option.
    const page = await openDesk(p.id);
    await expect(page.getByText('Polling', { exact: true })).toBeVisible();
    await expect(modeRadio(page, 'Webhook')).toHaveCount(0);
    expect((await readProject(p.id)).triggerMode, 'nothing changed').toBe('polling');
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });

  test('TC-7.2: saving codeTriggerMode webhook on a mixed project whose code connection has the skip answers 400 on /codeTriggerMode', async () => {
    const { page } = w();
    const code = await freshConn();
    const board = await connectFakeBoard(page, { email: `tm-${TAG}-${randomBytes(3).toString('hex')}@board.test` });
    const { projectId } = await createProjectWith(page, { code: code.dto, repo: REPO, board, boardPath: BOARD_PATH });
    projectIds.push(projectId);
    await scriptWebhookOutcome(page, code.externalId, 'skipped:secret_missing:connection');

    const res = await page.request.patch(`/api/projects/${projectId}`, { data: { codeTriggerMode: 'webhook' } });
    const text = await res.text();
    expect(res.status(), text).toBe(400);
    expect(Reason.parse(JSON.parse(text)).errors[0]?.pointer).toBe('/codeTriggerMode');
    expect((await readProject(projectId)).triggerMode, 'the board side is unchanged').toBe('polling');
    expect(await hooksOf(code)).toEqual([]);
  });

  test('TC-7.3: Webhook is not offered on the connection until it is reconnected after the marker is cleared', async () => {
    if (!conn) throw new Error('TC-7.1 did not run first');
    // Another board than the one TC-7.1 saved on: the skip is the connection's, so it applies to every board.
    const other = /^dev\/demo-2(?![\w-])/;
    const page = await openSetup(conn);
    await pickRepoAndBoard(page, other);
    await expect(page.getByText('How Agent Desk hears about new comments', { exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Webhook', exact: true })).toHaveCount(0);

    await scriptWebhookOutcome(page, conn.externalId, 'registered');
    await reconnect(conn);
    await openSetup(conn);
    await pickRepoAndBoard(page, other);
    await expect(setupGroup(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
  });

  test('TC-7.4: saving Webhook on a connection that can carry hooks answers 200', async () => {
    const conn7 = await freshConn();
    const p = await projectOn(conn7);

    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect((await readProject(p.id)).triggerMode).toBe('webhook');
  });
});

// ---- BR-15: run after the next poll on a Polling side ----

test.describe('BR-15: a comment on a Polling side starts a run after its next poll', () => {
  test('TC-15.1: a comment on a Polling side starts a run after Check now', async () => {
    const p = await projectOn(await freshConn(), { runnable: true });
    const ticket = await newIssue();
    await storeComment(p.conn, ticket);

    const page = await openDesk(p.id);
    const polled = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/projects/${p.id}/connection/poll`),
    );
    await checkNow(page).click();
    expect((await polled).status(), 'Check now is accepted').toBe(202);

    await expect
      .poll(async () => (await runsFor(p.id, ticket)).length, { timeout: 90_000, intervals: [1000, 2000] })
      .toBe(1);
  });

  test('TC-15.2: before any poll a comment on a Polling side has started no run', async () => {
    const p = await projectOn(await freshConn(), { runnable: true });
    const ticket = await newIssue();
    await storeComment(p.conn, ticket);

    await expectNoRun(p.id, ticket);
  });
});

// ---- BR-16: a webhook for a Polling side is ignored ----

test.describe('BR-16: a webhook delivered to a Polling side is ignored', () => {
  test('TC-16.1: a signed webhook for a Polling side starts no run and is listed as "side uses polling"', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { runnable: true });
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);

    await expectNoRun(p.id, ticketNumber);
    await expect
      .poll(
        async () => (await ignoredFor(p.id)).filter((e) => e.ticketRef?.replace(/^#/, '') === String(ticketNumber)),
        {
          timeout: 30_000,
        },
      )
      .toEqual([expect.objectContaining({ outcome: 'ignored_side_polling', detail: 'side uses polling' })]);
  });

  test('TC-16.2: a webhook with a bad signature answers 401 and lists nothing as ignored', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { runnable: true });
    const ticketNumber = await newIssue();
    const commentId = await storeComment(conn, ticketNumber);

    const res = await deliver(conn, ticketNumber, commentId, `wrong-${WEBHOOK_SECRET}`);
    expect(res.status(), await res.text()).toBe(401);
    expect(await ignoredFor(p.id), 'nothing is listed').toEqual([]);
  });
});

// ---- BR-17 and BR-18: a Webhook side ----

test.describe('BR-17: a Webhook side runs from the webhook', () => {
  test('TC-17.1: a signed webhook for a Webhook side starts exactly one run', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { mode: 'webhook', runnable: true });
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);

    await expectOneRun(p.id, ticketNumber);
  });
});

test.describe('BR-18: saving Webhook adds the hook', () => {
  test.describe.configure({ mode: 'serial' });
  let saved: { p: Proj } | undefined;

  test('TC-18.1: picking Webhook shows "Setting up the webhook…" with the controls disabled, then Webhook with one hook', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { runnable: true });
    saved = { p };
    const page = await openDesk(p.id);
    // The fake answers at once: hold the save back so the pending state can be seen.
    await page.route(
      (url) => /\/api\/projects\/[^/]+$/.test(url.pathname),
      async (route) => {
        if (route.request().method() === 'PATCH') await new Promise((r) => setTimeout(r, 1_500));
        await route.continue();
      },
    );
    const answered = page.waitForResponse(isProjectPatch);
    await modeRadio(page, 'Webhook').click();
    await expect(page.getByText('Setting up the webhook…')).toBeVisible();
    await expect(modeRadio(page, 'Polling')).toBeDisabled();
    expect((await answered).status()).toBe(200);
    await page.unroute((url) => /\/api\/projects\/[^/]+$/.test(url.pathname));

    await expect(modeRadio(page, 'Webhook')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Setting up the webhook…')).toHaveCount(0);
    await expect(page.getByText('none yet', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'one hook for the board').toEqual([REPO]);
  });

  test('TC-18.2: after the save a signed webhook starts a run within seconds', async () => {
    if (!saved) throw new Error('TC-18.1 did not run first');
    const { ticketNumber, res } = await webhookComment(saved.p.conn);
    expect(res.status(), await res.text()).toBeLessThan(300);

    await expect.poll(async () => (await runsFor(saved?.p.id ?? '', ticketNumber)).length, { timeout: 30_000 }).toBe(1);
  });

  test('TC-18.3: setup with Webhook picked on the Board group creates the project on Webhook with one hook and waits for the first comment', async () => {
    const conn = await freshConn();
    const page = await openSetup(conn);
    await pickRepoAndBoard(page);
    await setupGroup(page).getByRole('radio', { name: 'Webhook', exact: true }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    // The project is created and setup moves on; step 1 of the saved project shows what the hook did.
    await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('link', { name: 'Back', exact: true }).click();

    await expect(page.getByText('Waiting for the first comment', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Webhook set up. Waiting for the first comment.')).toBeVisible();
    const created = await projectCreatedOn(conn);
    expect(created?.triggerMode, 'the project is on Webhook').toBe('webhook');
    expect(await hooksOf(conn), 'one hook for the board').toEqual([REPO]);
  });

  test('TC-18.4: Webhook on an app-level connection is saved at once with no hook, and a signed webhook starts a run', async () => {
    const conn = await freshConn('app');
    const p = await projectOn(conn, { runnable: true });
    const page = await openDesk(p.id);

    const res = await pickMode(page, 'Webhook');
    expect(res.status(), await res.text()).toBe(200);
    await expect(modeRadio(page, 'Webhook')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Setting up the webhook…')).toHaveCount(0);
    expect(await hooksOf(conn), 'the app delivers: no hook').toEqual([]);

    const sent = await webhookComment(conn);
    expect(sent.res.status(), await sent.res.text()).toBeLessThan(300);
    await expectOneRun(p.id, sent.ticketNumber);
  });
});

// ---- BR-20: Check now polls only Polling sides ----

test.describe('BR-20: Check now', () => {
  test('TC-20.2: a project with both sides on Webhook offers no Check now and the poll route answers 409', async () => {
    const p = await projectOn(await freshConn(), { mode: 'webhook' });
    const page = await openDesk(p.id);

    await expect(modeRadio(page, 'Webhook')).toHaveAttribute('aria-checked', 'true');
    await expect(checkNow(page)).toHaveCount(0);
    const res = await page.request.post(`/api/projects/${p.id}/connection/poll`);
    expect(res.status(), await res.text()).toBe(409);
  });
});

// ---- BR-21: audit log ----

test.describe('BR-21: the audit log shows the side, the old and the new value', () => {
  test('TC-21.2: saving Webhook is audited as a mode change from polling to webhook, with no entry for the hook result', async () => {
    const p = await projectOn(await freshConn());
    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);

    const entries = await auditOf(p.id);
    const changes = entries.flatMap((e) => e.changes);
    expect(changes).toContainEqual({ field: 'triggerMode', from: 'polling', to: 'webhook' });
    for (const e of entries) {
      expect(`${e.action} ${e.target.label ?? ''}`.toLowerCase(), 'no entry for the hook result').not.toContain('hook');
    }
  });

  test('TC-21.3: a Webhook save the provider refuses leaves no audit entry', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    await scriptWebhookOutcome(w().page, conn.externalId, 'failed:unavailable');
    const before = (await auditOf(p.id)).length;

    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), 'the save is refused').toBeGreaterThanOrEqual(400);

    const entries = await auditOf(p.id);
    expect(entries.length, 'no new entry').toBe(before);
    expect(entries.flatMap((e) => e.changes).filter((c) => c.to === 'webhook')).toEqual([]);
  });
});

// ---- BR-25: a comment just before the switch ----

test.describe('BR-25: a comment posted shortly before the switch to Webhook', () => {
  test.describe.configure({ mode: 'serial' });
  let pending: { p: Proj; ticket: number } | undefined;

  test('TC-25.1: a comment posted before the switch starts exactly one run, without a further poll', async () => {
    const p = await projectOn(await freshConn(), { runnable: true });
    const ticket = await newIssue();
    await storeComment(p.conn, ticket);
    pending = { p, ticket };

    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    await expect
      .poll(async () => (await runsFor(p.id, ticket)).length, { timeout: 90_000, intervals: [1000, 2000] })
      .toBe(1);
  });

  test('TC-25.2: after the next poll window the same comment still has exactly one run', async () => {
    if (!pending) throw new Error('TC-25.1 did not run first');
    const page = await openDesk(pending.p.id);
    // On Webhook there is no Check now to press: the project is not polled, and the poll route says so.
    await expect(checkNow(page)).toHaveCount(0);
    expect((await page.request.post(`/api/projects/${pending.p.id}/connection/poll`)).status()).toBe(409);
    await expectOneRun(pending.p.id, pending.ticket);
  });
});

// ---- BR-26: one hook per path, one run per comment ----

test.describe('BR-26: one hook per path and one run per comment', () => {
  test.describe.configure({ mode: 'serial' });
  let shared: { s: BoardSide; p1: string; p2: string } | undefined;

  test('TC-26.1: two projects saving Webhook on the same board leave one hook', async () => {
    const s = await boardSide();
    const p1 = await boardProject(s, 'dev/demo-2');
    const p2 = await boardProject(s, 'dev/demo-3');
    await seedLimitsFor([p1, p2]);
    shared = { s, p1, p2 };

    for (const id of [p1, p2]) {
      const res = await saveBoardMode(id, 'webhook');
      expect(res.status(), await res.text()).toBe(200);
    }
    expect(await hooksOf({ externalId: s.boardExternalId }), 'one hook for the board').toEqual([BOARD_PATH]);
  });

  test('TC-26.2: one signed webhook for the board starts one run in each project and none gets two', async () => {
    if (!shared) throw new Error('TC-26.1 did not run first');
    const { s, p1, p2 } = shared;
    const { ticketRef, res } = await boardWebhookComment(s);
    expect(res.status(), await res.text()).toBeLessThan(300);

    // Inbound dedupe is per project (R3): each project gets its own run and none gets two.
    await expectOneRun(p1, ticketRef);
    await expectOneRun(p2, ticketRef);
  });

  test('TC-26.3: saving Webhook again after Polling keeps one hook and one comment starts one run', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { mode: 'webhook', runnable: true });
    expect((await saveMode(p.id, 'polling')).status()).toBe(200);
    expect((await saveMode(p.id, 'webhook')).status()).toBe(200);
    await waitForSideRegistration(w().page, p.id, 'board', 'registered');

    expect(await hooksOf(conn), 'one hook for the path').toEqual([REPO]);
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectOneRun(p.id, ticketNumber);
  });

  test('TC-26.4: a hook left from an earlier project does not stop a new save, and one hook remains', async () => {
    const conn = await freshConn();
    const earlier = await projectOn(conn, { mode: 'webhook' });
    expect((await deleteProject(earlier.id)).status()).toBeLessThan(300);
    expect(await hooksOf(conn), 'the hook outlives its project').toEqual([REPO]);

    const p = await projectOn(conn);
    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(conn), 'still one hook').toEqual([REPO]);
  });
});

// ---- BR-27 and BR-28: a refusal keeps the previous mode; fix and save again ----

const NO_PERMISSION = 'Could not set up the webhook: the account cannot add webhooks to this board.';

test.describe('BR-27: a provider refusal keeps the previous mode', () => {
  test('TC-27.1: a refused Webhook pick shows the reason under the row and the side stays Polling with no hook', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    await scriptWebhookOutcome(w().page, conn.externalId, 'skipped:no_permission');
    const page = await openDesk(p.id);

    await pickMode(page, 'Webhook');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText(NO_PERMISSION);
    await expect(alert).toContainText('Reconnect with an account that can, or use Polling.');
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });

  test('TC-27.2: a rate-limited Webhook pick shows the limit and keeps Polling', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    await scriptWebhookOutcome(w().page, conn.externalId, 'rate_limited:60');
    const provider = await providerNameOf(w().page, 'fake');
    const page = await openDesk(p.id);

    await pickMode(page, 'Webhook');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText(`Could not set up the webhook: ${provider} is limiting requests.`);
    await expect(alert).toContainText('Try again in a few minutes, or use Polling.');
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
  });

  test('TC-27.3: a Webhook pick the provider fails on shows the refusal and keeps Polling', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    await scriptWebhookOutcome(w().page, conn.externalId, 'failed:unavailable');
    const provider = await providerNameOf(w().page, 'fake');
    const page = await openDesk(p.id);

    await pickMode(page, 'Webhook');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText(`Could not set up the webhook: ${provider} refused to add a webhook.`);
    await expect(alert).toContainText('Try again later, or use Polling.');
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
  });

  test('TC-27.4: on a Webhook project, Polling and then a refused Webhook pick keeps Polling', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { mode: 'webhook' });
    const page = await openDesk(p.id);
    expect((await pickMode(page, 'Polling')).status()).toBe(200);
    await scriptWebhookOutcome(page, conn.externalId, 'failed:unavailable');

    await pickMode(page, 'Webhook');
    const provider = await providerNameOf(page, 'fake');
    await expect(page.getByRole('alert')).toContainText(
      `Could not set up the webhook: ${provider} refused to add a webhook.`,
    );
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
  });

  test.describe('setup', () => {
    test.describe.configure({ mode: 'serial' });
    let conn: Conn | undefined;

    test('TC-27.5: a refused Webhook in setup creates no project, shows the reason under the Board group and keeps every pick', async () => {
      conn = await freshConn();
      await scriptWebhookOutcome(w().page, conn.externalId, 'skipped:no_permission');
      const page = await openSetup(conn);
      await pickRepoAndBoard(page);
      await setupGroup(page).getByRole('radio', { name: 'Webhook', exact: true }).click();
      await page.getByRole('button', { name: 'Continue' }).click();

      await expect(page.getByRole('alert')).toContainText(NO_PERMISSION, { timeout: 30_000 });
      expect(await projectCreatedOn(conn), 'no project is created').toBeUndefined();
      await expect(
        page.getByRole('region', { name: 'Repository' }).getByRole('radio', { name: REPO_RADIO }),
      ).toBeChecked();
      await expect(page.getByRole('region', { name: 'Board' }).getByRole('radio', { name: REPO_RADIO })).toBeChecked();
      await expect(setupGroup(page).getByRole('radio', { name: 'Webhook', exact: true })).toHaveAttribute(
        'aria-checked',
        'true',
      );
    });

    test('TC-27.6: picking Polling after the refusal and pressing Continue creates the project on Polling', async () => {
      if (!conn) throw new Error('TC-27.5 did not run first');
      const page = w().page;
      await setupGroup(page).getByRole('radio', { name: 'Polling', exact: true }).click();
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible({ timeout: 30_000 });

      const created = await projectCreatedOn(conn);
      expect(created?.triggerMode).toBe('polling');
      expect(created?.codeTriggerMode).toBe('polling');
    });
  });
});

test.describe('BR-28: fixing the cause and saving Webhook again', () => {
  test.describe.configure({ mode: 'serial' });
  let state: { conn: Conn; p: Proj } | undefined;

  test('TC-28.2: picking Webhook again without a fix shows the refusal again and keeps Polling', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn);
    state = { conn, p };
    await scriptWebhookOutcome(w().page, conn.externalId, 'skipped:no_permission');
    const page = await openDesk(p.id);

    await pickMode(page, 'Webhook');
    await expect(page.getByRole('alert')).toContainText(NO_PERMISSION);
    await page.reload();
    await pickMode(page, 'Webhook');
    await expect(page.getByRole('alert')).toContainText(NO_PERMISSION);
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
  });

  test('TC-28.1: after the outcome is fixed, picking Webhook saves it with one hook and drops the last failure', async () => {
    if (!state) throw new Error('TC-28.2 did not run first');
    const { conn, p } = state;
    await scriptWebhookOutcome(w().page, conn.externalId, 'registered');
    const page = await openDesk(p.id);
    await expect(page.getByText('Last webhook setup failed', { exact: false })).toBeVisible();

    const res = await pickMode(page, 'Webhook');
    expect(res.status(), await res.text()).toBe(200);
    await expect(modeRadio(page, 'Webhook')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Last webhook setup failed', { exact: false })).toHaveCount(0);
    expect(await hooksOf(conn), 'one hook for the board').toEqual([REPO]);
  });
});

// ---- BR-30: connect adds no hook ----

test.describe('BR-30: connecting adds no hook until a Webhook is saved', () => {
  test.describe.configure({ mode: 'serial' });
  let state: { conn: Conn; p?: Proj } | undefined;

  test('TC-30.1: a newly connected fake connection has no hook', async () => {
    const conn = await freshConn();
    state = { conn };
    expect(await hooksOf(conn)).toEqual([]);
  });

  test('TC-30.2: a project created on Polling on it still has no hook', async () => {
    if (!state) throw new Error('TC-30.1 did not run first');
    state.p = await projectOn(state.conn);
    expect(await hooksOf(state.conn)).toEqual([]);
  });

  test('TC-30.3: saving Webhook on its board adds exactly one hook, for that board', async () => {
    if (!state?.p) throw new Error('TC-30.2 did not run first');
    const res = await saveMode(state.p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(state.conn)).toEqual([REPO]);
  });
});

// ---- BR-31: hooks stay on a switch to Polling or a delete ----

test.describe('BR-31: hooks are kept when a side switches to Polling or its project is deleted', () => {
  test.describe.configure({ mode: 'serial' });
  let shared: { s: BoardSide; p1: string; p2: string } | undefined;

  test('TC-31.1: after P1 switches to Polling the hook stays, P2 gets the run and P1 lists the delivery as ignored', async () => {
    const s = await boardSide();
    const p1 = await boardProject(s, 'dev/demo-2', 'webhook');
    const p2 = await boardProject(s, 'dev/demo-3', 'webhook');
    await seedLimitsFor([p1, p2]);
    shared = { s, p1, p2 };
    expect((await saveBoardMode(p1, 'polling')).status()).toBe(200);
    expect(await hooksOf({ externalId: s.boardExternalId }), 'the hook stays').toEqual([BOARD_PATH]);

    const { ticketRef, res } = await boardWebhookComment(s);
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectOneRun(p2, ticketRef);
    expect(await runsFor(p1, ticketRef), 'P1 starts nothing').toEqual([]);
    expect(
      (await ignoredFor(p1)).filter((e) => e.detail === 'side uses polling'),
      'P1 lists the delivery as ignored',
    ).not.toHaveLength(0);
  });

  test('TC-31.2: after P2 switches to Polling too, one hook remains', async () => {
    if (!shared) throw new Error('TC-31.1 did not run first');
    expect((await saveBoardMode(shared.p2, 'polling')).status()).toBe(200);
    expect(await hooksOf({ externalId: shared.s.boardExternalId })).toEqual([BOARD_PATH]);
  });

  test('TC-31.3: deleting a Webhook project keeps the hook and a later delivery starts no run', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { mode: 'webhook', runnable: true });
    expect((await deleteProject(p.id)).status()).toBeLessThan(300);
    expect(await hooksOf(conn), 'the hook stays').toEqual([REPO]);

    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), 'the delivery is accepted or dropped, never a fault').toBeLessThan(500);
    const outcome = z.object({ outcome: z.string(), runId: z.string().optional() }).parse(await res.json());
    expect(outcome.outcome, 'the delivery matches no project').toBe('ignored_unknown_project');
    expect(outcome.runId, 'no run starts').toBeUndefined();
    const posted = await w().page.request.get(
      `/dev/fake/posted?repoPath=${encodeURIComponent(REPO)}&ticketRef=${ticketNumber}`,
    );
    expect(z.array(z.unknown()).parse(await ok(posted, 200, 'posted')), 'the ticket got no desk comment').toEqual([]);
  });

  test('TC-31.4: on Polling after Webhook a comment starts a run only from the poll', async () => {
    const conn = await freshConn();
    const p = await projectOn(conn, { mode: 'webhook', runnable: true });
    expect((await saveMode(p.id, 'polling')).status()).toBe(200);
    const ticket = await newIssue();
    await storeComment(conn, ticket);
    await expectNoRun(p.id, ticket);

    const page = await openDesk(p.id);
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
    const polled = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/projects/${p.id}/connection/poll`),
    );
    await checkNow(page).click();
    expect((await polled).status()).toBe(202);
    await expect
      .poll(async () => (await runsFor(p.id, ticket)).length, { timeout: 90_000, intervals: [1000, 2000] })
      .toBe(1);
  });
});
