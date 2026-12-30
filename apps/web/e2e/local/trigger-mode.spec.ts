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
import { Client, Connection } from '@temporalio/client';
import { z } from 'zod';
import {
  AgentDto,
  IgnoredEventDto,
  ProjectDto,
  RuleDto,
  RunListResponse,
  pageOf,
  AuditEntryDto,
  type ConnectionDto,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  REPO,
  connectFake,
  createBareProject,
  createOrg,
  createProjectWith,
  finishFakeAuthorize,
  inviteAndSignIn,
  listConnections,
  mapProviderUser,
  newProviderUser,
  asPlatformAdmin,
  configureFakeWebhook,
  isProjectPatch,
  ok,
  openAgent,
  openSidePane,
  paneMode,
  providerNameOf,
  saveSidePane,
  sideBlock,
  sidePane,
  scriptWebhookOutcome,
  seedOrgLimits,
  seedProjectLimits,
  setProjectSides,
  setRunnerSize,
  waitForSideRegistration,
  type BoardSide,
} from './helpers';
import { closeSelect, expectMode, openSelect, pickOption } from '../select';

/*
 * Local end-to-end for the trigger mode of each side (ADR-0106: BR-7, BR-15 to BR-18, BR-20, BR-21,
 * BR-25 to BR-28, BR-30, BR-31; and BR-5 and BR-9 of the repository and board redesign design: one comment on one
 * connection starts one run, and each side has its own mode). Every case builds its own project, which connects its own fake connection (a random
 * fake account, so its hooks are counted on their own), and talks to the fake provider through the dev routes: a
 * scripted webhook outcome (`POST /dev/fake/connections/:externalId/webhook-outcome`) and the hooks it recorded
 * (`GET /dev/fake/hooks`). A webhook delivery is a signed POST to `/webhooks/fake`, as a provider sends it.
 *
 * Connections belong to a project (ADR-0105), so the cases that drove the retired org Connections page, the retired
 * wizard repository step, or two projects on one connection are not here; the mock specs cover the
 * Connections page, the Sources sections and the wizard.
 *
 * Open points: the audit log's row labels are not fixed, so TC-21.x assert the changed
 * field, its old value and its new value through the project audit API; `failed:unavailable` stands for an unreachable
 * provider (TC-27.3); TC-20.2 asserts that the Check now control is absent.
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
  /** The project that owns the connection. */
  projectId: string;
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

/** Maps the org owner to a new provider user on the project's connection; a comment starts a run only as a mapped provider user. */
async function mapOwner(projectId: string, connectionId: string): Promise<Commenter> {
  const { providerUserId, providerLogin } = newProviderUser();
  await mapProviderUser(w().page.request, {
    projectId,
    connectionId,
    providerUserId,
    login: providerLogin,
    userId: w().userId,
  });
  return { login: providerLogin, id: providerUserId };
}

/** The project's connection as a case sees it. */
function connOf(projectId: string, dto: ConnectionDto, account: number, commenter: Commenter): Conn {
  return { projectId, dto, externalId: `fake-${account}`, account, commenter };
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
  /** The fake account to connect (a random one when left out). */
  account?: number;
  /** Save the connection's webhook configuration (BR-11): Webhook can be picked or saved only on a configured connection. */
  configured?: boolean;
}

/** A project on its own app-install connection, saved on `mode` (Polling when left out) on both sides. */
async function projectOn(opts: ProjectOptions = {}): Promise<Proj> {
  const repo = opts.repo ?? REPO;
  const account = opts.account ?? randomInt(100_000, 999_999);
  const { projectId, code } = await createProjectWith(w().page, {
    connect: { method: 'app', account },
    repo,
    ...(opts.mode ? { triggerMode: opts.mode, codeTriggerMode: opts.mode } : {}),
    ...(opts.interval ? { pollIntervalSeconds: opts.interval, codePollIntervalSeconds: opts.interval } : {}),
  });
  projectIds.push(projectId);
  const conn = connOf(projectId, code, account, await mapOwner(projectId, code.id));
  if (opts.configured && opts.mode !== 'webhook') await configureFakeWebhook(w().page.request, projectId, code);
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

/** Saves `mode` on both sides of a same-connection project (each side has its own mode). */
async function saveMode(projectId: string, mode: 'polling' | 'webhook'): Promise<APIResponse> {
  return w().page.request.patch(`/api/projects/${projectId}`, { data: { triggerMode: mode, codeTriggerMode: mode } });
}

async function hooksOf(conn: { externalId: string }): Promise<string[]> {
  // The dev route answers `{ hooks: [...] }`; the shared `fakeHooks` helper parses a bare array, so this reads it itself.
  const res = await w().page.request.get(`/dev/fake/hooks?externalId=${encodeURIComponent(conn.externalId)}`);
  const body = z.object({ hooks: z.array(z.object({ path: z.string(), url: z.string() })) });
  return body.parse(await ok(res, 200, 'fake hooks')).hooks.map((h) => h.path);
}

function newIssue(): Promise<number> {
  return newTicket('issue');
}

async function newTicket(kind: 'issue' | 'pr'): Promise<number> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await w().page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number, kind, title: `tm ${kind} ${number}`, labels: [] },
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
  const mine = list.items.filter((r) => r.ticket?.ref.replace(/^#/, '') === String(ticket));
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

type UiMode = 'Webhook' | 'Polling' | 'No automatic trigger';

/** How a side's block names its trigger mode. */
const shownMode = (page: Page, mode: UiMode, side: BoardSide = 'Board'): Locator =>
  sideBlock(page, side).getByText(mode === 'Polling' ? 'Polling every 10 min' : mode, { exact: true });
const checkNow = (page: Page, side: BoardSide = 'Board'): Locator =>
  sideBlock(page, side).getByRole('button', { name: 'Check now', exact: true });
const isPollOf =
  (projectId: string) =>
  (r: { url(): string; request(): { method(): string } }): boolean =>
    r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/projects/${projectId}/connection/poll`;

const openDesk = async (projectId: string): Promise<Page> => {
  const { page, slug } = w();
  await openAgent(page, slug, projectId, 'github');
  return page;
};

/** Picks `mode` in a side's Edit pane, saves, and waits for the save to be answered. */
async function pickMode(
  page: Page,
  mode: UiMode,
  side: BoardSide = 'Board',
): Promise<Awaited<ReturnType<Page['waitForResponse']>>> {
  await openSidePane(page, side);
  await pickOption(sidePane(page, side), 'Trigger mode', mode);
  return saveSidePane(page, side);
}

// ---- BR-5 and BR-6: a refused Webhook is still offered; Polling is the default ----

test.describe('BR-5: Webhook stays offered after a refusal', () => {
  test('TC-5.2: after a refused Webhook save on the repository (webhook not configured), Webhook is still offered and Polling stays checked', async () => {
    const { page } = w();
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createProjectWith(page, {
      connect: { method: 'app', account },
      repo: REPO,
      board: { path: BOARD_PATH },
    });
    projectIds.push(projectId);
    // No webhook is configured on the connection (ADR-0106), so the save is refused.
    const refused = await page.request.patch(`/api/projects/${projectId}`, { data: { codeTriggerMode: 'webhook' } });
    const refusedBody = await refused.text();
    expect(refused.status(), refusedBody).toBe(400);
    expect(refusedBody).toContain('webhook_not_configured');

    await openDesk(projectId);
    await openSidePane(page, 'Repository');
    await expect(
      (await openSelect(sidePane(page, 'Repository'), 'Trigger mode')).getByRole('radio', {
        name: 'Webhook',
        exact: true,
      }),
    ).toBeVisible();
    await closeSelect(sidePane(page, 'Repository'), 'Trigger mode');
    await expect(paneMode(page, 'Repository')).toContainText('Polling');
    await expect(page.getByText('Last webhook setup failed', { exact: false })).toHaveCount(0);
  });
});

test.describe('BR-6: Polling is the default', () => {
  test('TC-6.2: a project created without a mode is Polling on both sides and adds no hook', async () => {
    const p = await projectOn();
    const saved = await readProject(p.id);
    expect(saved.triggerMode, 'the board side').toBe('polling');
    expect(saved.codeTriggerMode, 'the repository side').toBe('polling');

    const page = await openDesk(p.id);
    await expect(shownMode(page, 'Polling')).toBeVisible();
    await expect(shownMode(page, 'Polling', 'Repository')).toBeVisible();
    expect(await hooksOf(p.conn), 'no hook').toEqual([]);
  });
});

// ---- BR-7: 400 when Webhook cannot be carried ----

test.describe('BR-7: 400 when Webhook cannot be carried', () => {
  test.describe.configure({ mode: 'serial' });

  test('TC-7.1: saving Webhook on a connection with no webhook configured answers 400 on /triggerMode and changes nothing', async () => {
    const p = await projectOn();
    const conn = p.conn;

    const res = await saveMode(p.id, 'webhook');
    const text = await res.text();
    expect(res.status(), text).toBe(400);
    const body = Reason.parse(JSON.parse(text));
    expect(body.errors[0]?.pointer).toBe('/triggerMode');
    expect(body.errors[0]?.reason, 'the reason is named').toBe('webhook_not_configured');

    // The connection is not ready for Webhook (ADR-0106): Polling stays checked and Webhook cannot be picked.
    const page = await openDesk(p.id);
    await openSidePane(page, 'Board');
    await expect(paneMode(page, 'Board')).toContainText('Polling');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    expect((await readProject(p.id)).triggerMode, 'nothing changed').toBe('polling');
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });

  test('TC-7.2: saving codeTriggerMode webhook on a mixed project whose code connection has no webhook configured answers 400 on /codeTriggerMode', async () => {
    const { page } = w();
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createProjectWith(page, {
      connect: { method: 'app', account },
      repo: REPO,
      board: { path: BOARD_PATH },
    });
    projectIds.push(projectId);

    const res = await page.request.patch(`/api/projects/${projectId}`, { data: { codeTriggerMode: 'webhook' } });
    const text = await res.text();
    expect(res.status(), text).toBe(400);
    expect(Reason.parse(JSON.parse(text)).errors[0]?.pointer).toBe('/codeTriggerMode');
    expect((await readProject(projectId)).triggerMode, 'the board side is unchanged').toBe('polling');
    expect(await hooksOf({ externalId: `fake-${account}` })).toEqual([]);
  });

  test('TC-7.4: saving Webhook on a connection that can carry hooks answers 200', async () => {
    const p = await projectOn({ configured: true });

    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect((await readProject(p.id)).triggerMode).toBe('webhook');
  });
});

// ---- BR-15: run after the next poll on a Polling side ----

test.describe('BR-15: a comment on a Polling side starts a run after its next poll', () => {
  test('TC-15.1: a comment on a Polling side starts a run after Check now', async () => {
    const p = await projectOn({ runnable: true });
    const ticket = await newIssue();
    await storeComment(p.conn, ticket);

    const page = await openDesk(p.id);
    const polled = page.waitForResponse(isPollOf(p.id));
    await checkNow(page).click();
    expect((await polled).status(), 'Check now is accepted').toBe(202);

    await expect
      .poll(async () => (await runsFor(p.id, ticket)).length, { timeout: 90_000, intervals: [1000, 2000] })
      .toBe(1);
  });

  test('TC-15.2: before any poll a comment on a Polling side has started no run', async () => {
    const p = await projectOn({ runnable: true });
    const ticket = await newIssue();
    await storeComment(p.conn, ticket);

    await expectNoRun(p.id, ticket);
  });
});

// ---- BR-16: a webhook for a Polling side is ignored ----

test.describe('BR-16: a webhook delivered to a Polling side is ignored', () => {
  test('TC-16.1: a signed webhook for a Polling side starts no run and is listed as "side uses polling"', async () => {
    const p = await projectOn({ runnable: true });
    const conn = p.conn;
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
    const p = await projectOn({ runnable: true });
    const conn = p.conn;
    const ticketNumber = await newIssue();
    const commentId = await storeComment(conn, ticketNumber);

    const res = await deliver(conn, ticketNumber, commentId, `wrong-${WEBHOOK_SECRET}`);
    expect(res.status(), await res.text()).toBe(401);
    expect(await ignoredFor(p.id), 'nothing is listed').toEqual([]);
  });
});

// ---- #772: no automatic trigger ----

/** Fires a scheduled spawner's Temporal Schedule now, as its cron time would (`spawnScheduleId`, temporal-names.ts). */
async function fireSchedule(spawnerId: string): Promise<void> {
  const connection = await Connection.connect({ address: process.env['TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233' });
  try {
    const client = new Client({ connection, namespace: process.env['TEMPORAL_NAMESPACE'] ?? 'agentdesk' });
    await client.schedule.getHandle(`spawn-${spawnerId}`).trigger();
  } finally {
    await connection.close();
  }
}

test.describe('#772: a side with no automatic trigger', () => {
  test('#772: saved from both panes, a webhook and Check now start nothing, and a scheduled spawner still runs', async () => {
    const p = await projectOn({ configured: true, runnable: true });
    const page = await openDesk(p.id);
    for (const side of ['Repository', 'Board'] as const) {
      expect((await pickMode(page, 'No automatic trigger', side)).status()).toBe(200);
      await expect(shownMode(page, 'No automatic trigger', side)).toBeVisible();
      await expect(checkNow(page, side)).toHaveCount(0);
    }
    const saved = await readProject(p.id);
    expect([saved.triggerMode, saved.codeTriggerMode]).toEqual(['none', 'none']);

    const api = w().page.request;
    const poll = await api.post(`/api/projects/${p.id}/connection/poll`);
    expect(poll.status(), await poll.text()).toBe(409);

    const { ticketNumber, res } = await webhookComment(p.conn);
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectNoRun(p.id, ticketNumber);
    await expect
      .poll(
        async () => (await ignoredFor(p.id)).filter((e) => e.ticketRef?.replace(/^#/, '') === String(ticketNumber)),
        { timeout: 30_000 },
      )
      .toEqual([
        expect.objectContaining({ outcome: 'ignored_side_no_trigger', detail: 'side has no automatic trigger' }),
      ]);

    // The Ignored list names the reason, and the setup-ready page names the mode of both sides.
    const { slug } = w();
    await page.goto(`/o/${slug}/p/${p.id}/runs?filter=ignored`);
    await expect(page.getByText('No automatic trigger', { exact: true })).toBeVisible();
    await ok(await page.request.patch(`/api/projects/${p.id}`, { data: { setupStep: 'ready' } }), 200, 'finish setup');
    await page.goto(`/o/${slug}/projects/new/ready?project=${p.id}`);
    await expect(page.getByText('Board: no automatic trigger. Repository: no automatic trigger.')).toBeVisible();

    const spawner = RuleDto.parse(
      await ok(
        await api.post(`/api/projects/${p.id}/rules`, {
          data: {
            name: 'tm nightly',
            trigger: { type: 'schedule', cron: '0 3 * * *', timeZone: 'UTC' },
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create schedule spawner',
      ),
    );
    await fireSchedule(spawner.id);
    await expect
      .poll(
        async () => {
          const list = RunListResponse.parse(
            await ok(await api.get(`/api/projects/${p.id}/runs?filter=all&pageSize=100`), 200, 'run list'),
          );
          started.push(...list.items.map((r) => r.id));
          return list.items.map((r) => r.triggerSource);
        },
        { timeout: 60_000, intervals: [500, 1000] },
      )
      .toEqual(['schedule']);
  });

  test('#772: a Polling side turned off stays quiet, and its comments stay ignored once it polls again', async () => {
    const p = await projectOn({ runnable: true });
    const page = await openDesk(p.id);
    for (const side of ['Repository', 'Board'] as const) {
      expect((await pickMode(page, 'No automatic trigger', side)).status()).toBe(200);
    }
    const missed = await newIssue();
    await storeComment(p.conn, missed);
    await expectNoRun(p.id, missed);

    for (const side of ['Repository', 'Board'] as const) {
      expect((await pickMode(page, 'Polling', side)).status()).toBe(200);
    }
    // A later comment shows the poll ran; the one written while the side was off is not picked up by it.
    const later = await newIssue();
    await storeComment(p.conn, later);
    const polled = page.waitForResponse(isPollOf(p.id));
    await checkNow(page).click();
    expect((await polled).status(), 'Check now is accepted').toBe(202);
    await expectOneRun(p.id, later);
    await expectNoRun(p.id, missed);
  });
});

// ---- BR-17 and BR-18: a Webhook side ----

test.describe('BR-17: a Webhook side runs from the webhook', () => {
  test('TC-17.1: a signed webhook for a Webhook side starts exactly one run', async () => {
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);

    await expectOneRun(p.id, ticketNumber);
  });
});

test.describe('BR-18: saving Webhook adds the hook', () => {
  test.describe.configure({ mode: 'serial' });
  let saved: { p: Proj } | undefined;

  test('TC-18.1: saving Webhook shows "Saving…" with the pane buttons off, then Webhook with no hook added', async () => {
    const p = await projectOn({ runnable: true, configured: true });
    const conn = p.conn;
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
    const pane = await openSidePane(page, 'Board');
    await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Webhook');
    const answered = page.waitForResponse(isProjectPatch);
    await pane.getByRole('button', { name: 'Save board', exact: true }).click();
    await expect(pane.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();
    await expect(pane.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    // (ADR-0106: no hook is added at the provider, so "one hook" below is none and the app delivers.)
    expect((await answered).status()).toBe(200);
    await page.unroute((url) => /\/api\/projects\/[^/]+$/.test(url.pathname));

    await expect(sidePane(page, 'Board')).toHaveCount(0);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(sideBlock(page, 'Board').getByText('No comment yet. Write one to test it.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'the app delivers: no hook').toEqual([]);
  });

  test('TC-18.2: after the save a signed webhook starts a run within seconds', async () => {
    if (!saved) throw new Error('TC-18.1 did not run first');
    const { ticketNumber, res } = await webhookComment(saved.p.conn);
    expect(res.status(), await res.text()).toBeLessThan(300);

    await expect.poll(async () => (await runsFor(saved?.p.id ?? '', ticketNumber)).length, { timeout: 30_000 }).toBe(1);
  });

  test('TC-18.4: Webhook on an app-level connection is saved at once with no hook, and a signed webhook starts a run', async () => {
    const p = await projectOn({ runnable: true, configured: true });
    const conn = p.conn;
    const page = await openDesk(p.id);

    const res = await pickMode(page, 'Webhook');
    expect(res.status(), await res.text()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(sidePane(page, 'Board')).toHaveCount(0);
    expect(await hooksOf(conn), 'the app delivers: no hook').toEqual([]);

    const sent = await webhookComment(conn);
    expect(sent.res.status(), await sent.res.text()).toBeLessThan(300);
    await expectOneRun(p.id, sent.ticketNumber);
  });
});

// ---- Redesign BR-5 and BR-9: one connection, a mode per side ----

test.describe('Redesign BR-9: each side of one connection has its own trigger mode', () => {
  test('BR-9: picking Webhook on the Board leaves the Repository on Polling, also after a reload', async () => {
    const p = await projectOn({ configured: true });
    const page = await openDesk(p.id);

    expect((await pickMode(page, 'Webhook')).status()).toBe(200);
    await page.reload();

    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(shownMode(page, 'Polling', 'Repository')).toBeVisible();
    const saved = await readProject(p.id);
    expect(saved.triggerMode, 'the board side').toBe('webhook');
    expect(saved.codeTriggerMode, 'the repository side').toBe('polling');
  });

  // A pull request comment: both sides' polls read it, while an issue comment is seen by the board's alone.
  test('BR-5: with both sides polling one repository, one pull request comment starts one run', async () => {
    const p = await projectOn({ runnable: true });
    const ticket = await newTicket('pr');
    await storeComment(p.conn, ticket);

    const res = await w().page.request.post(`/api/projects/${p.id}/connection/poll`);
    expect(res.status(), 'Check now is accepted').toBe(202);

    await expectOneRun(p.id, ticket);
  });
});

// ---- BR-20: Check now polls only Polling sides ----

test.describe('BR-20: Check now', () => {
  test('TC-20.2: a project with both sides on Webhook offers no Check now and the poll route answers 409', async () => {
    const p = await projectOn({ mode: 'webhook' });
    const page = await openDesk(p.id);

    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(checkNow(page)).toHaveCount(0);
    await expect(checkNow(page, 'Repository')).toHaveCount(0);
    const res = await page.request.post(`/api/projects/${p.id}/connection/poll`);
    expect(res.status(), await res.text()).toBe(409);
  });
});

// ---- BR-21: audit log ----

test.describe('BR-21: the audit log shows the side, the old and the new value', () => {
  test('TC-21.2: saving Webhook is audited as a mode change from polling to webhook, with no entry for the hook result', async () => {
    const p = await projectOn({ configured: true });
    // The setup's webhook configuration is audited too; only what the Webhook save itself wrote is judged.
    const setup = new Set((await auditOf(p.id)).map((e) => e.id));
    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);

    const entries = (await auditOf(p.id)).filter((e) => !setup.has(e.id));
    const changes = entries.flatMap((e) => e.changes);
    expect(changes).toContainEqual({ field: 'triggerMode', from: 'polling', to: 'webhook' });
    for (const e of entries) {
      expect(`${e.action} ${e.target.label ?? ''}`.toLowerCase(), 'no entry for the hook result').not.toContain('hook');
    }
  });

  test('TC-21.3: a Webhook save that is refused (webhook not configured) leaves no audit entry', async () => {
    const p = await projectOn();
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
    const p = await projectOn({ runnable: true, configured: true });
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
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(checkNow(page)).toHaveCount(0);
    await expect(checkNow(page, 'Repository')).toHaveCount(0);
    expect((await page.request.post(`/api/projects/${pending.p.id}/connection/poll`)).status()).toBe(409);
    await expectOneRun(pending.p.id, pending.ticket);
  });
});

// ---- BR-26: one hook per path, one run per comment ----

test.describe('BR-26: one hook per path and one run per comment', () => {
  test.describe.configure({ mode: 'serial' });
  // TC-26.1 and TC-26.2 (two projects on one board) cannot exist now: a connection belongs to one project, so two
  // projects never share a board connection. One hook per path inside a project is TC-26.3 and TC-26.4.

  test('TC-26.3: saving Webhook again after Polling adds no second hook and one comment starts one run', async () => {
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
    expect((await saveMode(p.id, 'polling')).status()).toBe(200);
    expect((await saveMode(p.id, 'webhook')).status()).toBe(200);
    await waitForSideRegistration(w().page, p.id, 'board', 'registered');

    // ADR-0106: saving Webhook makes no provider call, so saving it again never adds a second hook.
    expect(await hooksOf(conn), 'no second hook for the path').toEqual([]);
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectOneRun(p.id, ticketNumber);
  });

  test('TC-26.4: an earlier project on the same account leaves nothing that stops a new save, and no hook is added', async () => {
    const earlier = await projectOn({ mode: 'webhook' });
    const conn = earlier.conn;
    expect((await deleteProject(earlier.id)).status()).toBeLessThan(300);

    // The same fake account, connected again on a new project (ADR-0106: the earlier project made no hook and left none).
    const p = await projectOn({ account: conn.account, configured: true });
    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(p.conn), 'no hook').toEqual([]);
  });
});

// ---- BR-27 and BR-28: a refusal keeps the previous mode; fix and save again ----

test.describe('BR-27: a provider refusal keeps the previous mode', () => {
  // ADR-0106: Agent Desk makes no provider call when a side is saved as Webhook, so a provider can no longer refuse the
  // pick. The refusal that remains is BR-11: Webhook is not offered until the connection's webhook is configured.
  test('TC-27.1: a Webhook pick that cannot be carried shows the reason beside the row and the side stays Polling with no hook', async () => {
    const p = await projectOn();
    const conn = p.conn;
    const page = await openDesk(p.id);

    const pane = await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    await expect(pane.getByText(`Not set up for ${await providerNameOf(page, 'fake')} yet.`)).toBeVisible();
    await expect(paneMode(page, 'Board')).toContainText('Polling');
    expect((await saveMode(p.id, 'webhook')).status(), 'the API refuses it too').toBe(400);
    expect(await hooksOf(conn), 'no hook').toEqual([]);
  });

  test('TC-27.2: a provider that limits requests does not stop a Webhook pick: no provider call is made', async () => {
    const p = await projectOn({ configured: true });
    const conn = p.conn;
    await scriptWebhookOutcome(w().page, conn.externalId, 'rate_limited:60');
    const page = await openDesk(p.id);

    expect((await pickMode(page, 'Webhook')).status()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'no hook is added').toEqual([]);
  });

  test('TC-27.3: a provider that fails does not stop a Webhook pick: no provider call is made', async () => {
    const p = await projectOn({ configured: true });
    const conn = p.conn;
    await scriptWebhookOutcome(w().page, conn.externalId, 'failed:unavailable');
    const page = await openDesk(p.id);

    expect((await pickMode(page, 'Webhook')).status()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'no hook is added').toEqual([]);
  });

  test('TC-27.4: on a Webhook project, Polling and then a Webhook pick with the provider failing saves Webhook again', async () => {
    const p = await projectOn({ mode: 'webhook' });
    const conn = p.conn;
    const page = await openDesk(p.id);
    expect((await pickMode(page, 'Polling')).status()).toBe(200);
    await scriptWebhookOutcome(page, conn.externalId, 'failed:unavailable');

    expect((await pickMode(page, 'Webhook')).status()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'no hook is added').toEqual([]);
  });
});

test.describe('BR-28: fixing the cause and saving Webhook again', () => {
  // ADR-0106: the cause to fix is the missing webhook configuration (BR-11); there is no provider failure to retry.
  test('TC-28.2: Webhook still cannot be picked without a fix, also after a reload, and Polling stays', async () => {
    const p = await projectOn();
    const page = await openDesk(p.id);

    await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    await page.reload();
    await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    await expect(paneMode(page, 'Board')).toContainText('Polling');
    expect((await saveMode(p.id, 'webhook')).status(), 'the API refuses it again').toBe(400);
  });

  test('TC-28.1: after the webhook is configured, picking Webhook saves it with no refusal left on the page', async () => {
    const p = await projectOn();
    const conn = p.conn;
    await configureFakeWebhook(w().page.request, p.id, conn.dto);
    const page = await openDesk(p.id);
    await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'enabled');
    await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Webhook');

    const res = await saveSidePane(page, 'Board');
    expect(res.status(), await res.text()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hooksOf(conn), 'the app delivers: no hook').toEqual([]);
  });
});

// ---- BR-30: connect adds no hook ----

test.describe('BR-30: connecting adds no hook until a Webhook is saved', () => {
  // Each case builds its own connected project, so it runs alone as well as in order.
  const connected = async () => {
    const { page } = w();
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createBareProject(page);
    projectIds.push(projectId);
    const connection = await connectFake(page, projectId, 'app', account);
    const conn = connOf(projectId, connection, account, await mapOwner(projectId, connection.id));
    return { conn, projectId, connection };
  };
  // The project has its connection; its repository and board are the same fake repo on it.
  const withSides = async (s: Awaited<ReturnType<typeof connected>>) =>
    setProjectSides(w().page, s.projectId, {
      repository: { connection: s.connection, path: REPO },
      board: { connection: s.connection, path: REPO },
    });

  test('TC-30.1: a newly connected fake connection has no hook', async () => {
    const s = await connected();
    expect(await hooksOf(s.conn)).toEqual([]);
  });

  test('TC-30.2: a project created on Polling on it still has no hook', async () => {
    const s = await connected();
    await withSides(s);
    expect(await hooksOf(s.conn)).toEqual([]);
  });

  test('TC-30.3: saving Webhook on its board adds no hook: the configured webhook is what delivers (ADR-0106)', async () => {
    const s = await connected();
    await withSides(s);
    await configureFakeWebhook(w().page.request, s.projectId, s.connection);
    const res = await saveMode(s.projectId, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(s.conn)).toEqual([]);
  });
});

// ---- BR-31: hooks stay on a switch to Polling or a delete ----

test.describe('BR-31: hooks are kept when a side switches to Polling or its project is deleted', () => {
  test.describe.configure({ mode: 'serial' });
  // TC-31.1 and TC-31.2 (two projects on one board) cannot exist now: a connection belongs to one project.

  test('TC-31.3: deleting a Webhook project leaves no hook and a later delivery starts no run', async () => {
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
    expect(await hooksOf(conn), 'no hook was made for the project').toEqual([]);
    expect((await deleteProject(p.id)).status()).toBeLessThan(300);
    // The connection belongs to the project and goes with it: the fake provider no longer knows it.
    expect(
      (await w().page.request.get(`/dev/fake/hooks?externalId=${encodeURIComponent(conn.externalId)}`)).status(),
    ).toBe(404);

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
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
    expect((await saveMode(p.id, 'polling')).status()).toBe(200);
    const ticket = await newIssue();
    await storeComment(conn, ticket);
    await expectNoRun(p.id, ticket);

    const page = await openDesk(p.id);
    await expect(shownMode(page, 'Polling')).toBeVisible();
    const polled = page.waitForResponse(isPollOf(p.id));
    await checkNow(page).click();
    expect((await polled).status()).toBe(202);
    await expect
      .poll(async () => (await runsFor(p.id, ticket)).length, { timeout: 90_000, intervals: [1000, 2000] })
      .toBe(1);
  });
});

// ---- Manual webhook through the UI: connect, secret, mode (jira-connector-parity BR-8, BR-11, BR-16, BR-17) ----
// Jira cannot be reached from local e2e, so the fake provider's manual webhook (`configureFakeWebhook`) stands in.

test.describe('Manual webhook: connect, save the secret, pick the mode', () => {
  const connectionsUrl = (projectId: string): string => `/o/${w().slug}/p/${projectId}/desk/connections`;
  const fakeRow = (page: Page): Locator =>
    page
      .getByRole('region', { name: 'Connectors list' })
      .getByRole('listitem', { name: 'Fake connection', exact: true });
  const SAVED_NOTE = 'A secret is saved. Enter or generate a new one to replace it.';

  /** Connects the fake provider on the Connections page, as an admin does, and puts the project's sides on it. */
  async function connectInUi(account: number): Promise<{ projectId: string; connection: ConnectionDto }> {
    const { page } = w();
    const { projectId } = await createBareProject(page);
    projectIds.push(projectId);
    await page.goto(connectionsUrl(projectId));
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Add connector', exact: true }).first().click();
    // Click, not check: the pane moves on to the next step at once.
    await page.getByRole('complementary').getByRole('radio', { name: 'Fake', exact: true }).click();
    await fillAppInstall(page.getByRole('complementary'));
    await finishFakeAuthorize(page, account);
    await expect(fakeRow(page)).toContainText('Working');
    const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
    if (!connection) throw new Error('no fake connection after the connect');
    await setProjectSides(page, projectId, {
      repository: { connection, path: REPO },
      board: { connection, path: REPO },
    });
    return { projectId, connection };
  }

  /** The App install way of the Fake pane: choose it when offered, give the setup fields, continue. */
  async function fillAppInstall(dialog: Locator): Promise<void> {
    const way = dialog.getByRole('radio', { name: 'App install' });
    if (await way.isVisible()) {
      await way.check();
      await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
    }
    await dialog.getByLabel('App ID', { exact: true }).fill('1');
    await dialog.getByLabel('Private key', { exact: true }).setInputFiles({
      name: 'fake-app.pem',
      mimeType: 'application/x-pem-file',
      buffer: Buffer.from('fake-private-key'),
    });
    await dialog.getByRole('button', { name: 'Continue to Fake', exact: true }).click();
  }

  /** Opens Configure webhook on the Fake row of the Connections page. */
  async function openWebhookDialog(page: Page, projectId: string): Promise<Locator> {
    await page.goto(connectionsUrl(projectId));
    await fakeRow(page).getByRole('button', { name: 'Actions for Fake connection' }).click();
    await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
    await expect(dialog).toBeVisible();
    return dialog;
  }

  /** Generate, then Save: the connection becomes ready. */
  async function saveGeneratedSecret(page: Page, projectId: string): Promise<void> {
    const dialog = await openWebhookDialog(page, projectId);
    await dialog.getByRole('button', { name: 'Generate', exact: true }).click();
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().endsWith('/webhook-configuration'),
    );
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await saved).status(), 'the secret is saved').toBe(200);
    await expect(dialog).toBeHidden();
  }

  test('TC-8.3: a connect with valid values shows Working, mode Polling, and Webhook cannot be selected', async () => {
    const { projectId } = await connectInUi(randomInt(100_000, 999_999));

    const page = await openDesk(projectId);
    await openSidePane(page, 'Board');
    await expect(paneMode(page, 'Board')).toContainText('Polling');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    expect((await readProject(projectId)).triggerMode).toBe('polling');
  });

  test('TC-11.1: before a secret is saved Webhook is refused and the mode stays Polling', async () => {
    const { projectId } = await connectInUi(randomInt(100_000, 999_999));

    const page = await openDesk(projectId);
    await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'disabled');
    expect((await saveMode(projectId, 'webhook')).status(), 'the API refuses it too').toBe(400);
    await expect(paneMode(page, 'Board')).toContainText('Polling');
  });

  test('TC-11.2 and TC-11.3: saving the secret makes Webhook selectable, the mode stays Polling, and Webhook survives a reload', async () => {
    const { projectId } = await connectInUi(randomInt(100_000, 999_999));
    await saveGeneratedSecret(w().page, projectId);

    const page = await openDesk(projectId);
    await openSidePane(page, 'Board');
    await expectMode(sidePane(page, 'Board'), 'Webhook', 'enabled');
    await expect(paneMode(page, 'Board')).toContainText('Polling');
    await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Webhook');

    const res = await saveSidePane(page, 'Board');
    expect(res.status(), await res.text()).toBe(200);
    await page.reload();
    await expect(shownMode(page, 'Webhook')).toBeVisible();
  });

  test('TC-16.3: connect, save the secret, select Webhook, then select Polling: each step succeeds', async () => {
    const { projectId } = await connectInUi(randomInt(100_000, 999_999));
    await expect(fakeRow(w().page)).toContainText('Working');
    await saveGeneratedSecret(w().page, projectId);

    const page = await openDesk(projectId);
    expect((await pickMode(page, 'Webhook')).status()).toBe(200);
    await expect(shownMode(page, 'Webhook')).toBeVisible();
    expect((await pickMode(page, 'Polling')).status()).toBe(200);
    await expect(shownMode(page, 'Polling')).toBeVisible();
  });

  test('TC-17.2: a reconnect keeps the mode Webhook and the saved secret, and the connection stays ready', async () => {
    const account = randomInt(100_000, 999_999);
    const { projectId } = await connectInUi(account);
    await saveGeneratedSecret(w().page, projectId);
    const first = await openDesk(projectId);
    expect((await pickMode(first, 'Webhook')).status()).toBe(200);

    const page = w().page;
    await page.goto(connectionsUrl(projectId));
    await fakeRow(page).getByRole('button', { name: 'Actions for Fake connection' }).click();
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    await fillAppInstall(page.getByRole('complementary'));
    await finishFakeAuthorize(page, account);
    await expect(fakeRow(page)).toContainText('Working');

    const dialog = await openWebhookDialog(page, projectId);
    await expect(dialog.getByText(SAVED_NOTE)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    const desk = await openDesk(projectId);
    await expect(shownMode(desk, 'Webhook')).toBeVisible();
    expect((await readProject(projectId)).triggerMode).toBe('webhook');
  });
});
