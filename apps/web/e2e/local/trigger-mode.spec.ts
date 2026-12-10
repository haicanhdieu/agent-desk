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
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  asPlatformAdmin,
  ok,
  openAgent,
  providerNameOf,
  scriptWebhookOutcome,
  seedOrgLimits,
  seedProjectLimits,
  setProjectSides,
  setRunnerSize,
  waitForSideRegistration,
} from './helpers';

/*
 * Local end-to-end for the trigger mode of each side (spec "E2E requirements": BR-7, BR-15 to BR-18, BR-20, BR-21,
 * BR-25 to BR-28, BR-30, BR-31). Every case builds its own project, which connects its own fake connection (a random
 * fake account, so its hooks are counted on their own), and talks to the fake provider through the dev routes: a
 * scripted webhook outcome (`POST /dev/fake/connections/:externalId/webhook-outcome`) and the hooks it recorded
 * (`GET /dev/fake/hooks`). A webhook delivery is a signed POST to `/webhooks/fake`, as a provider sends it.
 *
 * Connections belong to a project (ADR-0052), so the cases that drove the retired org Connections page, the retired
 * wizard repository step, or two projects on one connection are not here; the mock specs of tasks 20 to 22 cover the
 * Connections page, the Repository and board sections and the wizard.
 *
 * Open questions of the spec (E2E Q1 to Q6): the audit log's row labels are not fixed, so TC-21.x assert the changed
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

// ---- BR-5 and BR-6: a refused Webhook is still offered; Polling is the default ----

test.describe('BR-5: Webhook stays offered after a refusal', () => {
  test('TC-5.2: after a refused Webhook save on the repository, Webhook is still offered with the last failure', async () => {
    const { page } = w();
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createProjectWith(page, {
      connect: { method: 'app', account },
      repo: REPO,
      board: { path: BOARD_PATH },
    });
    projectIds.push(projectId);
    await scriptWebhookOutcome(page, `fake-${account}`, 'skipped:no_permission');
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

test.describe('BR-6: Polling is the default', () => {
  test('TC-6.2: a project created without a mode is Polling on both sides and adds no hook', async () => {
    const p = await projectOn();
    const saved = await readProject(p.id);
    expect(saved.triggerMode, 'the board side').toBe('polling');
    expect(saved.codeTriggerMode, 'the repository side').toBe('polling');

    const page = await openDesk(p.id);
    await expect(modeRadio(page, 'Polling')).toHaveAttribute('aria-checked', 'true');
    expect(await hooksOf(p.conn), 'no hook').toEqual([]);
  });
});

// ---- BR-7: 400 when Webhook cannot be carried ----

test.describe('BR-7: 400 when Webhook cannot be carried', () => {
  test.describe.configure({ mode: 'serial' });

  test('TC-7.1: saving Webhook on a connection with a recorded skip answers 400 on /triggerMode and changes nothing', async () => {
    const p = await projectOn();
    const conn = p.conn;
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
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createProjectWith(page, {
      connect: { method: 'app', account },
      repo: REPO,
      board: { path: BOARD_PATH },
    });
    projectIds.push(projectId);
    await scriptWebhookOutcome(page, `fake-${account}`, 'skipped:secret_missing:connection');

    const res = await page.request.patch(`/api/projects/${projectId}`, { data: { codeTriggerMode: 'webhook' } });
    const text = await res.text();
    expect(res.status(), text).toBe(400);
    expect(Reason.parse(JSON.parse(text)).errors[0]?.pointer).toBe('/codeTriggerMode');
    expect((await readProject(projectId)).triggerMode, 'the board side is unchanged').toBe('polling');
    expect(await hooksOf({ externalId: `fake-${account}` })).toEqual([]);
  });

  test('TC-7.4: saving Webhook on a connection that can carry hooks answers 200', async () => {
    const p = await projectOn();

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

  test('TC-18.1: picking Webhook shows "Setting up the webhook…" with the controls disabled, then Webhook with one hook', async () => {
    const p = await projectOn({ runnable: true });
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

  test('TC-18.4: Webhook on an app-level connection is saved at once with no hook, and a signed webhook starts a run', async () => {
    const p = await projectOn({ runnable: true });
    const conn = p.conn;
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
    const p = await projectOn({ mode: 'webhook' });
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
    const p = await projectOn();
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
    const p = await projectOn();
    const conn = p.conn;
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
    const p = await projectOn({ runnable: true });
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
  // TC-26.1 and TC-26.2 (two projects on one board) cannot exist now: a connection belongs to one project, so two
  // projects never share a board connection. One hook per path inside a project is TC-26.3 and TC-26.4.

  test('TC-26.3: saving Webhook again after Polling keeps one hook and one comment starts one run', async () => {
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
    expect((await saveMode(p.id, 'polling')).status()).toBe(200);
    expect((await saveMode(p.id, 'webhook')).status()).toBe(200);
    await waitForSideRegistration(w().page, p.id, 'board', 'registered');

    expect(await hooksOf(conn), 'one hook for the path').toEqual([REPO]);
    const { ticketNumber, res } = await webhookComment(conn);
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectOneRun(p.id, ticketNumber);
  });

  test('TC-26.4: a hook left from an earlier project does not stop a new save, and one hook remains', async () => {
    const earlier = await projectOn({ mode: 'webhook' });
    const conn = earlier.conn;
    expect((await deleteProject(earlier.id)).status()).toBeLessThan(300);
    expect(await hooksOf(conn), 'the hook outlives its project').toEqual([REPO]);

    // The same fake account, connected again on a new project: its hook is the one the earlier project left.
    const p = await projectOn({ account: conn.account });
    const res = await saveMode(p.id, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(conn), 'still one hook').toEqual([REPO]);
  });
});

// ---- BR-27 and BR-28: a refusal keeps the previous mode; fix and save again ----

const NO_PERMISSION = 'Could not set up the webhook: the account cannot add webhooks to this board.';

test.describe('BR-27: a provider refusal keeps the previous mode', () => {
  test('TC-27.1: a refused Webhook pick shows the reason under the row and the side stays Polling with no hook', async () => {
    const p = await projectOn();
    const conn = p.conn;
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
    const p = await projectOn();
    const conn = p.conn;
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
    const p = await projectOn();
    const conn = p.conn;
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
    const p = await projectOn({ mode: 'webhook' });
    const conn = p.conn;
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
});

test.describe('BR-28: fixing the cause and saving Webhook again', () => {
  test.describe.configure({ mode: 'serial' });
  let state: { conn: Conn; p: Proj } | undefined;

  test('TC-28.2: picking Webhook again without a fix shows the refusal again and keeps Polling', async () => {
    const p = await projectOn();
    const conn = p.conn;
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
  let state: { conn: Conn; projectId: string; connection: ConnectionDto } | undefined;

  test('TC-30.1: a newly connected fake connection has no hook', async () => {
    const { page } = w();
    const account = randomInt(100_000, 999_999);
    const { projectId } = await createBareProject(page);
    projectIds.push(projectId);
    const connection = await connectFake(page, projectId, 'app', account);
    const conn = connOf(projectId, connection, account, await mapOwner(projectId, connection.id));
    state = { conn, projectId, connection };
    expect(await hooksOf(conn)).toEqual([]);
  });

  test('TC-30.2: a project created on Polling on it still has no hook', async () => {
    if (!state) throw new Error('TC-30.1 did not run first');
    // The project has its connection; its repository and board are the same fake repo on it.
    await setProjectSides(w().page, state.projectId, {
      repository: { connection: state.connection, path: REPO },
      board: { connection: state.connection, path: REPO },
    });
    expect(await hooksOf(state.conn)).toEqual([]);
  });

  test('TC-30.3: saving Webhook on its board adds exactly one hook, for that board', async () => {
    if (!state) throw new Error('TC-30.2 did not run first');
    const res = await saveMode(state.projectId, 'webhook');
    expect(res.status(), await res.text()).toBe(200);
    expect(await hooksOf(state.conn)).toEqual([REPO]);
  });
});

// ---- BR-31: hooks stay on a switch to Polling or a delete ----

test.describe('BR-31: hooks are kept when a side switches to Polling or its project is deleted', () => {
  test.describe.configure({ mode: 'serial' });
  // TC-31.1 and TC-31.2 (two projects on one board) cannot exist now: a connection belongs to one project.

  test('TC-31.3: deleting a Webhook project keeps the hook and a later delivery starts no run', async () => {
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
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
    const p = await projectOn({ mode: 'webhook', runnable: true });
    const conn = p.conn;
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
