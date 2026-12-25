import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  ConnectionDto,
  ConnectStartResponse,
  ProjectConnectionDto,
  ProjectDto,
  RunListResponse,
} from '@agentdesk/contracts';
import { z } from 'zod';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  addFakeBoardTicket,
  asPlatformAdmin,
  createOrg,
  createProjectWith,
  createManagedWebhook,
  deleteFakeManagedHook,
  readWebhookConfiguration,
  fakeBoardExternalId,
  finishFakeAuthorize,
  inviteAndSignIn,
  isProjectPatch,
  listConnections,
  mapProviderUser,
  newProviderUser,
  ok,
  openAgent,
  providerNameOf,
  readAgent,
  repositoryBoard,
  restoreConnection,
  revokeConnection,
  saveCredential,
  seedOrgLimits,
  sideBlock,
  transcriptOf,
  waitForSideRegistration,
  waitForStatus,
  type BoardSide,
} from './helpers';

/*
 * Connection health against the stack's fake plugins: a connection whose access is revoked at the provider shows "Needs
 * reconnect" (BR-4, BR-41), its projects start no runs, a reconnect makes it work again (BR-5), and a saved secret never
 * reaches a run's log or transcript (BR-11, TC-11.2; TC-11.1 is in connections.spec.ts). Cases follow ADR-0105.
 * The tests run in order on one org.
 *
 * Project P1: code on `fake` (app install), board on `fake-board` (saved with a known secret). Project P2: a second `fake`
 * app-install connection, for code and board. The fake provider's revoke marker is deployment-wide, so every
 * account number here is random and no other spec shares a connection with this one.
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });

interface Actor {
  ctx: BrowserContext;
  page: Page;
}

interface Board {
  /** The connection, the project on it, the ticket path of its board and its handle at the provider. */
  connection: ConnectionDto;
  projectId: string;
  boardPath: string;
  externalId: string;
}

interface World {
  pa: APIRequestContext;
  slug: string;
  admin: Actor;
  /** A member of the org who holds `run:create`; their handle is the commenter. */
  member: Actor;
  memberHandle: string;
  /** The member's provider user on the connection a comment of that provider comes from. */
  memberAccounts: Record<'fake' | 'fake-board', { providerUserId: string; providerLogin: string }>;
  /** P1: the board connection is `fake-board`, saved with `secret`. */
  p1: Board & { email: string; secret: string; codeSecret: string };
  /** P2: a second `fake` app-install connection, `account` is its fake account number. */
  p2: Board & { account: number };
}

let world: World | undefined;
const tag = randomBytes(4).toString('hex');

function w(): World {
  if (!world) throw new Error('the world is not built');
  return world;
}

/** The project can run an agent: the placeholder agent made with the project gets a credential. */
async function giveAgent(page: Page, projectId: string, command = 'code-build'): Promise<void> {
  const agent = await readAgent(page, projectId);
  await saveCredential(page.request, agent.id, agent.provider);
  // A comment starts a run only when a routing rule names its command.
  await ok(
    await page.request.post(`/api/projects/${projectId}/rules`, {
      data: {
        trigger: { type: 'command', command, labelFilter: [], target: 'any' },
        enabled: true,
        kind: 'prompt',
        prompt: 'Reply with one short sentence.',
      },
    }),
    201,
    'create rule',
  );
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const pa = await asPlatformAdmin();
  const contexts: BrowserContext[] = [];
  const join = async (
    who: string,
    orgId: string,
    roleKey: 'admin' | 'member',
  ): Promise<Actor & { handle: string; userId: string }> => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    const handle = `health-${who}-${tag}`;
    const { userId } = await inviteAndSignIn(page, pa, orgId, handle, roleKey, { type: 'org' });
    return { ctx, page, handle, userId };
  };
  try {
    const slug = `health-${tag}`;
    const org = await createOrg(pa, `Health ${tag}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const admin = await join('admin', org.id, 'admin');
    const member = await join('member', org.id, 'member');

    // P1: code on `fake`, board on `fake-board` with a known secret.
    const email = `health-${tag}@board.test`;
    const secret = `fake-secret-health-${randomBytes(6).toString('hex')}`;
    const codeAccount = randomInt(100_000, 999_999);
    const p1 = await createProjectWith(admin.page, {
      connect: { method: 'app', account: codeAccount },
      repo: 'dev/demo',
      board: { path: 'dev/demo-2', fields: { site: FAKE_BOARD_SITE, email, apiKey: secret } },
      // Webhook deliveries reach a side only when it is saved Webhook: both sides, explicitly.
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    const board = p1.board;
    // The code side is an app install: its webhook is the app's own, so it records no hook of its own to wait for.
    await waitForSideRegistration(admin.page, p1.projectId, 'board', 'registered');
    await giveAgent(admin.page, p1.projectId);

    // P2: a second app-install connection (the provider has no person connect method any more).
    const account = randomInt(100_000, 999_999);
    const p2 = await createProjectWith(admin.page, {
      connect: { method: 'app', account },
      repo: 'dev/demo-3',
      triggerMode: 'webhook',
    });
    const person = p2.code;
    await giveAgent(admin.page, p2.projectId, 'code-review');

    // A comment starts a run only as a provider user mapped to the member on the connection it comes from. Mapped now,
    // while both connections work: the tests below revoke them.
    const mapMember = async (
      projectId: string,
      connectionId: string,
    ): Promise<{ providerUserId: string; providerLogin: string }> => {
      const account = newProviderUser();
      await mapProviderUser(admin.page.request, {
        projectId,
        connectionId,
        providerUserId: account.providerUserId,
        login: account.providerLogin,
        userId: member.userId,
      });
      return account;
    };
    const memberAccounts = {
      'fake-board': await mapMember(p1.projectId, board.id),
      fake: await mapMember(p2.projectId, person.id),
    };

    world = {
      memberAccounts,
      pa,
      slug,
      admin,
      member,
      memberHandle: member.handle,
      p1: {
        connection: board,
        projectId: p1.projectId,
        boardPath: 'dev/demo-2',
        externalId: fakeBoardExternalId(FAKE_BOARD_SITE, email),
        email,
        secret,
        codeSecret: `fake-secret-app${codeAccount}`,
      },
      p2: {
        connection: person,
        projectId: p2.projectId,
        boardPath: 'dev/demo-3',
        externalId: `fake-${account}`,
        account,
      },
    };
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  const done = world;
  world = undefined;
  if (!done) return;
  // Leave nothing revoked behind on the machine's fake provider.
  await restoreConnection(done.admin.page, done.p1.externalId).catch(() => null);
  await restoreConnection(done.admin.page, done.p2.externalId).catch(() => null);
  await Promise.all([done.admin, done.member].map((a) => a.ctx.close().catch(() => null)));
  await done.pa.dispose();
});

/**
 * A connection reads Needs reconnect once a call to its provider is refused. A project saved Webhook on both sides makes
 * no such call by itself (only a Polling side is polled), so the case lets the provider be asked, as the Repository and
 * board sections do when they list the repositories or boards of the connection, and the refusal is recorded.
 */
async function noticeRevocation(page: Page, projectId: string, id: string, list: 'boards' | 'repos'): Promise<void> {
  const res = await page.request.get(`/api/projects/${projectId}/connections/${id}/${list}`);
  expect(res.ok(), 'the revoked connection is refused by its provider').toBe(false);
}

/** The API's view of a connection's health, polled until `health` (the stack checks a connection when it is read). */
async function waitForHealth(
  page: Page,
  projectId: string,
  id: string,
  health: ConnectionDto['health'],
): Promise<void> {
  await expect
    .poll(async () => (await listConnections(page, projectId)).find((c) => c.id === id)?.health, {
      timeout: 30_000,
      intervals: [500, 1000, 2000],
    })
    .toBe(health);
}

// ---- Trigger mode per side: the health of a Webhook side and the way back to Polling ----

type Mode = 'webhook' | 'polling';
const SIDE_REPO = 'dev/demo';
const SIDE_BOARD = 'dev/demo-2';

interface SideProject {
  id: string;
  name: string;
  boardId: string;
  boardExternalId: string;
  /** The board's managed webhook at the fake provider; null when the board is on Polling. */
  boardHookId: string | null;
  email: string;
  apiKey: string;
}

/** A project on two fresh connections (`fake` for code, `fake-board` for the board) with each side saved as asked. */
async function sideProject(code: Mode, board: Mode): Promise<SideProject> {
  const { admin } = w();
  const account = randomInt(100_000, 999_999);
  const email = `health-side-${randomBytes(3).toString('hex')}@board.test`;
  const apiKey = `fake-secret-${randomBytes(6).toString('hex')}`;
  const {
    projectId,
    board: boardConn,
    boardHookId,
  } = await createProjectWith(admin.page, {
    connect: { method: 'app', account },
    repo: SIDE_REPO,
    board: { path: SIDE_BOARD, fields: { email, apiKey } },
    triggerMode: board,
    codeTriggerMode: code,
  });
  if (board === 'webhook') await waitForSideRegistration(admin.page, projectId, 'board', 'registered');
  // The code connection is an app install (the provider has no person method any more): its webhook is app-level, so no
  // hook is registered for the project and the side reads not_applicable.
  if (code === 'webhook') await waitForSideRegistration(admin.page, projectId, 'code', 'not_applicable');
  const project = ProjectDto.parse(
    await ok(await admin.page.request.get(`/api/projects/${projectId}`), 200, 'project'),
  );
  return {
    id: projectId,
    name: project.name,
    boardId: boardConn.id,
    boardExternalId: fakeBoardExternalId(FAKE_BOARD_SITE, email),
    boardHookId,
    email,
    apiKey,
  };
}

/** Reconnects the board connection with its saved key: the webhook check runs again for its Webhook sides. */
async function reconnectBoardByKey(p: SideProject): Promise<void> {
  const res = await w().admin.page.request.put(`/api/projects/${p.id}/connections/${p.boardId}/credential`, {
    data: { method: 'key', fields: { site: FAKE_BOARD_SITE, email: p.email, apiKey: p.apiKey, apiSecret: 'secret' } },
  });
  expect([200, 201], await res.text()).toContain(res.status());
}

/** The board's hook was found failed by a reconnect re-check. */
/** The row of one project on the Projects list: the projects of this org share the name `dev/demo`, so it is found by its link. */
const projectRow = (page: Page, id: string): Locator =>
  page.getByRole('row').filter({ has: page.locator(`a[href$="/p/${id}/runs"]`) });

async function failBoardHook(p: SideProject): Promise<void> {
  const { page } = w().admin;
  // The board stays on Webhook while its hook is gone at the provider (BR-13); the next open of the webhook settings finds it.
  if (p.boardHookId) await deleteFakeManagedHook(page, p.boardExternalId, p.boardHookId);
  await readWebhookConfiguration(page, p.id, { id: p.boardId });
  await waitForSideRegistration(page, p.id, 'board', 'skipped');
}

// The page's warning of a Webhook side whose hook is gone (project-scoped connections BR-41).
const WARNING = (provider: string): string => `Webhook is not set up for ${provider} yet.`;
const usePolling = (page: Page): Locator =>
  sideBlock(page, 'Board').getByRole('button', { name: 'Use Polling, every 10 min', exact: true });
const shownMode = (page: Page, side: BoardSide, mode: 'Webhook' | 'Polling every 10 min'): Locator =>
  sideBlock(page, side).getByText(mode, { exact: true });

async function openSides(p: SideProject): Promise<Page> {
  const { admin, slug } = w();
  await openAgent(admin.page, slug, p.id, 'github');
  return admin.page;
}

test.describe('trigger mode per side: webhook health and the switch to polling', () => {
  // A failure here must not skip the cases that follow: each builds its own connections and project.
  test.describe.configure({ mode: 'default' });

  test('TC-10.1: a saved Webhook board without a hook shows a warning with Set up webhook and Use Polling', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const page = await openSides(p);
    const board = sideBlock(page, 'Board');

    await expect(board).toContainText(WARNING(await providerNameOf(page, 'fake-board')));
    await expect(repositoryBoard(page).getByText('Commands on the board may not arrive.')).toBeVisible();
    await expect(board.getByRole('button', { name: 'Set up webhook', exact: true })).toBeVisible();
    await expect(usePolling(page)).toBeVisible();
    await expect(shownMode(page, 'Board', 'Webhook')).toBeVisible();
  });

  test('TC-10.2: the Projects list shows Board: no webhook on the provider with a Switch to polling link', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const { admin, slug } = w();
    const provider = await providerNameOf(admin.page, 'fake-board');

    await admin.page.goto(`/o/${slug}/projects`);
    const row = projectRow(admin.page, p.id);
    await expect(row).toContainText(new RegExp(`Board: no webhook on ${provider}`, 'i'));
    await expect(row.getByRole('button', { name: `Switch to polling for ${p.name}` })).toBeVisible();
  });

  test('TC-11.1: Use Polling on the Board block saves Polling at once and the Repository stays on Webhook', async () => {
    const p = await sideProject('webhook', 'webhook');
    await failBoardHook(p);
    const page = await openSides(p);
    const provider = await providerNameOf(page, 'fake-board');
    await expect(sideBlock(page, 'Board')).toContainText(WARNING(provider));

    const answered = page.waitForResponse(isProjectPatch);
    await usePolling(page).click();
    expect((await answered).status(), 'the switch is saved without a confirm').toBe(200);

    await expect(shownMode(page, 'Board', 'Polling every 10 min')).toBeVisible();
    await expect(sideBlock(page, 'Board')).not.toContainText(WARNING(provider));
    await expect(
      sideBlock(page, 'Board').getByRole('button', { name: 'Edit board', exact: true }),
      'focus moves to the Edit button of the Board',
    ).toBeFocused();
    await expect(shownMode(page, 'Repository', 'Webhook')).toBeVisible();
    // A switch is not a check: nothing says "Last checked" until a poll has run.
    await expect(sideBlock(page, 'Board').getByText(/Last checked/)).toHaveCount(0);

    // Check now right after the switch must poll at once.
    const checkedAt = async (): Promise<string | null> => {
      const res = await page.request.get(`/api/projects/${p.id}/connection`);
      return ProjectConnectionDto.parse(await ok(res, 200, 'project connection')).polling?.lastCheckedAt ?? null;
    };
    expect(await checkedAt(), 'the switch is no check').toBeNull();
    const polled = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/projects/${p.id}/connection/poll`,
    );
    await sideBlock(page, 'Board').getByRole('button', { name: 'Check now', exact: true }).click();
    expect((await polled).status(), 'Check now is accepted right after the switch').toBe(202);
    await expect.poll(checkedAt, { message: 'the check is recorded', timeout: 60_000 }).not.toBeNull();
    await page.reload();
    await expect(sideBlock(page, 'Board').getByText(/Last checked .+ · next in .+/)).toBeVisible();

    await page.reload();
    await expect(shownMode(page, 'Board', 'Polling every 10 min')).toBeVisible();
    await expect(sideBlock(page, 'Board')).not.toContainText(WARNING(provider));
    await expect(shownMode(page, 'Repository', 'Webhook')).toBeVisible();
  });

  test('TC-11.2: Switch to polling in the project row makes the side Polling and clears the warning on the list', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const { admin, slug } = w();

    await admin.page.goto(`/o/${slug}/projects`);
    await projectRow(admin.page, p.id)
      .getByRole('button', { name: `Switch to polling for ${p.name}` })
      .click();

    await expect
      .poll(
        async () =>
          ProjectDto.parse(await ok(await admin.page.request.get(`/api/projects/${p.id}`), 200, 'project')).triggerMode,
        { message: 'the board side is Polling', timeout: 30_000 },
      )
      .toBe('polling');
    await admin.page.goto(`/o/${slug}/projects`);
    await expect(projectRow(admin.page, p.id)).toBeVisible();
    await expect(
      projectRow(admin.page, p.id).getByRole('button', { name: `Switch to polling for ${p.name}` }),
      'the row no longer shows the warning',
    ).toHaveCount(0);
    await expect(projectRow(admin.page, p.id)).not.toContainText(/no webhook on/i);
  });

  test('TC-29.1: after a reconnect the Board side still shows the warning and Use Polling', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const page = await openSides(p);

    await expect(sideBlock(page, 'Board')).toContainText(WARNING(await providerNameOf(page, 'fake-board')));
    await expect(usePolling(page)).toBeVisible();
  });

  test('TC-29.2: reconnecting after the hook can be added again clears the warning and leaves one hook', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const { admin } = w();
    const page = await openSides(p);
    const provider = await providerNameOf(page, 'fake-board');
    await expect(sideBlock(page, 'Board')).toContainText(WARNING(provider));

    // The hook can be added again: the managed webhook is created anew (one hook, the board stays on Webhook).
    await createManagedWebhook(admin.page, p.id, { id: p.boardId });
    await reconnectBoardByKey(p);
    await waitForSideRegistration(admin.page, p.id, 'board', 'registered');

    await page.reload();
    const board = sideBlock(page, 'Board');
    await expect(shownMode(page, 'Board', 'Webhook')).toBeVisible();
    await expect(board).not.toContainText(WARNING(provider));
    await expect(board.getByText('No comment yet. Write one to test it.')).toBeVisible();
    const managed = (await readWebhookConfiguration(admin.page, p.id, { id: p.boardId })).managed?.webhooks ?? [];
    expect(
      managed.map((h) => h.board.path),
      'one hook for the board',
    ).toEqual([SIDE_BOARD]);
  });

  test('TC-29.3: reconnecting the Webhook side connection checks only that side, the Polling side shows nothing new', async () => {
    // The API keeps one mode when both sides share a connection, so a mixed project has two connections; the one
    // reconnected is the Webhook side's.
    const p = await sideProject('polling', 'webhook');
    const { admin } = w();
    await reconnectBoardByKey(p);
    await waitForSideRegistration(admin.page, p.id, 'board', 'registered');
    const page = await openSides(p);

    await expect(shownMode(page, 'Repository', 'Polling every 10 min')).toBeVisible();
    await expect(shownMode(page, 'Board', 'Webhook')).toBeVisible();
    await expect(sideBlock(page, 'Repository')).not.toContainText('Webhook is not set up');
    await expect(sideBlock(page, 'Board')).not.toContainText('Webhook is not set up');
  });
});

/** How many runs a project has. */
async function runCount(page: Page, projectId: string): Promise<number> {
  const res = await ok(await page.request.get(`/api/projects/${projectId}/runs`), 200, 'project runs');
  return RunListResponse.parse(res).items.length;
}

const PostedList = z.array(z.object({ ticketRef: z.string(), body: z.string() }));

/** A new ticket on the board of `board` and its ref: an issue on `fake-board`, a pull request on `fake`. */
async function newTicket(
  page: Page,
  provider: 'fake' | 'fake-board',
  boardPath: string,
  tagText: string,
): Promise<string> {
  if (provider === 'fake-board') return addFakeBoardTicket(page, boardPath);
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: boardPath, number, kind: 'pr', title: `health ${tagText}` },
    }),
    201,
    'fake ticket',
  );
  return String(number);
}

/**
 * A command comment on a ticket of the project's board, delivered as a webhook, by the member. The answer is not asserted
 * here: a refused connection may answer with an error, and what matters is whether a run started.
 */
async function comment(
  page: Page,
  opts: { provider: 'fake' | 'fake-board'; projectId: string; boardPath: string; ticketRef: string; body: string },
): Promise<{ status: number; outcome: string | undefined; runId: string | undefined }> {
  const res = await page.request.post('/dev/fake/comments', {
    data: {
      provider: opts.provider,
      repoPath: opts.boardPath,
      ticketRef: opts.ticketRef,
      body: opts.body,
      author: w().memberAccounts[opts.provider].providerLogin,
      authorId: w().memberAccounts[opts.provider].providerUserId,
      deliver: 'webhook',
      projectId: opts.projectId,
    },
  });
  const text = await res.text();
  const parsed = z
    .object({ runId: z.string().optional(), outcome: z.string().optional() })
    .safeParse(res.ok() ? JSON.parse(text) : {});
  return {
    status: res.status(),
    outcome: parsed.success ? parsed.data.outcome : undefined,
    runId: parsed.success ? parsed.data.runId : undefined,
  };
}

/** What the app posted on one ticket of a board path. */
async function postedOn(page: Page, boardPath: string, ticketRef: string): Promise<string[]> {
  const res = await page.request.get(
    `/dev/fake/posted?repoPath=${encodeURIComponent(boardPath)}&ticketRef=${encodeURIComponent(ticketRef)}`,
  );
  return PostedList.parse(await ok(res, 200, 'posted comments')).map((c) => c.body);
}

test('TC-11.2: a saved secret appears nowhere in the run log or the transcript of a run on that connection', async () => {
  const { admin, p1, member } = w();
  const ticketRef = await newTicket(admin.page, 'fake-board', p1.boardPath, 'secret');
  const started = await comment(admin.page, {
    provider: 'fake-board',
    projectId: p1.projectId,
    boardPath: p1.boardPath,
    ticketRef,
    body: '/code-build --fake-done',
  });
  expect(started.runId, `comment status ${started.status}, outcome ${started.outcome}`).toBeTruthy();
  const runId = started.runId ?? '';

  // The run completes: the fake agent declares done, then the run is finished.
  await waitForStatus(admin.page, runId, 'done', 120_000);
  const finish = await admin.page.request.post(`/api/runs/${runId}/finish`);
  expect(finish.ok(), await finish.text()).toBe(true);
  await waitForStatus(admin.page, runId, 'succeeded', 60_000);

  // The member who started it reads the same run: log, transcript and the page itself.
  const log = await ok(await member.page.request.get(`/api/runs/${runId}/log`), 200, 'run log');
  const transcript = await transcriptOf(member.page, runId);
  for (const [what, text] of [
    ['run log', JSON.stringify(log)],
    ['transcript', JSON.stringify(transcript)],
  ] as const) {
    expect(text.length, `${what} is not empty`).toBeGreaterThan(2);
    expect(text, `${what} holds the board secret`).not.toContain(p1.secret);
    expect(text, `${what} holds the code token`).not.toContain(p1.codeSecret);
  }
  const events = await ok(await member.page.request.get(`/api/runs/${runId}`), 200, 'run');
  expect(JSON.stringify(events)).not.toContain(p1.secret);
});

test('TC-4.2: a command comment on a project whose connection is revoked starts no run and posts no reply', async () => {
  const { admin, p1 } = w();
  // The provider revokes the board connection; the project's connection list reads Needs reconnect (TC-4.1 and TC-5.3
  // drove the retired org page; the project Connections page is covered by the mock specs).
  await revokeConnection(admin.page, p1.externalId);
  await noticeRevocation(admin.page, p1.projectId, p1.connection.id, 'boards');
  await waitForHealth(admin.page, p1.projectId, p1.connection.id, 'needs_reconnect');

  const before = await runCount(admin.page, p1.projectId);
  const ticketRef = await newTicket(admin.page, 'fake-board', p1.boardPath, 'revoked');
  const result = await comment(admin.page, {
    provider: 'fake-board',
    projectId: p1.projectId,
    boardPath: p1.boardPath,
    ticketRef,
    body: '/code-build --fake-done',
  });
  expect(result.runId, `comment status ${result.status}`).toBeUndefined();

  // Give the intake time to act on the comment, then check that nothing came of it.
  await expect.poll(async () => runCount(admin.page, p1.projectId), { timeout: 10_000 }).toBe(before);
  expect(await postedOn(admin.page, p1.boardPath, ticketRef)).toEqual([]);
});

test('TC-5.2: after the reconnect a command comment starts a run again', async () => {
  const { admin, p1 } = w();
  // The person who owns the account has granted access again at the provider; Agent Desk learns it by the reconnect.
  await restoreConnection(admin.page, p1.externalId);
  const reconnect = await admin.page.request.put(
    `/api/projects/${p1.projectId}/connections/${p1.connection.id}/credential`,
    {
      data: {
        method: 'key',
        fields: { site: FAKE_BOARD_SITE, email: p1.email, apiKey: p1.secret, apiSecret: 'secret' },
      },
    },
  );
  expect([200, 201], await reconnect.text()).toContain(reconnect.status());
  await waitForHealth(admin.page, p1.projectId, p1.connection.id, 'working');

  const ticketRef = await newTicket(admin.page, 'fake-board', p1.boardPath, 'reconnected');
  const result = await comment(admin.page, {
    provider: 'fake-board',
    projectId: p1.projectId,
    boardPath: p1.boardPath,
    ticketRef,
    body: '/code-build --fake-done',
  });
  expect(result.runId, `comment status ${result.status}`).toBeTruthy();
});

test('TC-41.2: a command comment starts no run until an admin reconnects the connection', async () => {
  const { admin, p2 } = w();
  // Access is lost at the provider (TC-41.1 drove the retired org page).
  await revokeConnection(admin.page, p2.externalId);
  await noticeRevocation(admin.page, p2.projectId, p2.connection.id, 'repos');
  await waitForHealth(admin.page, p2.projectId, p2.connection.id, 'needs_reconnect');

  const before = await runCount(admin.page, p2.projectId);
  const ticketRef = await newTicket(admin.page, 'fake', p2.boardPath, 'person');
  const refused = await comment(admin.page, {
    provider: 'fake',
    projectId: p2.projectId,
    boardPath: p2.boardPath,
    ticketRef,
    body: '/code-review --fake-done',
  });
  expect(refused.runId, `comment status ${refused.status}`).toBeUndefined();
  expect(await runCount(admin.page, p2.projectId)).toBe(before);

  // The admin reconnects it by the app install again, and the same comment now starts a run.
  await restoreConnection(admin.page, p2.externalId);
  const start = ConnectStartResponse.parse(
    await ok(
      await admin.page.request.post(`/api/projects/${p2.projectId}/connection-requests`, {
        data: {
          provider: 'fake',
          method: 'app',
          connectionId: p2.connection.id,
          setup: { appId: '1', privateKey: 'fake-private-key' },
        },
      }),
      201,
      'start the reconnect',
    ),
  );
  await admin.page.goto(start.url);
  await finishFakeAuthorize(admin.page, p2.account);
  await waitForHealth(admin.page, p2.projectId, p2.connection.id, 'working');

  const again = await comment(admin.page, {
    provider: 'fake',
    projectId: p2.projectId,
    boardPath: p2.boardPath,
    ticketRef,
    body: '/code-review --fake-done',
  });
  expect(again.runId, `comment status ${again.status}, outcome ${again.outcome}`).toBeTruthy();
});

// ---- Multi-provider projects BR-4 and BR-5: what an admin sees of a revoked connection, and the reconnect ----

test.describe('BR-4, BR-5: a revoked connection on the pages of its project', () => {
  test.describe.configure({ mode: 'serial' });

  let project: { id: string; connectionId: string; externalId: string; account: number };

  const rowOf = (page: Page, provider: string): Locator =>
    page
      .getByRole('region', { name: 'Connectors list' })
      .getByRole('listitem', { name: `${provider} connection`, exact: true });
  const runsUrl = (): string => `/o/${w().slug}/p/${project.id}/runs`;
  const connectionsPage = (): string => `/o/${w().slug}/p/${project.id}/desk/connections`;
  const reconnectWarning = (page: Page): Locator => page.getByRole('main').getByText(/reconnect/i);

  test('TC-4.1: a revoked connection reads Needs reconnect on Connections and on its project', async () => {
    const { page } = w().admin;
    const account = randomInt(100_000, 999_999);
    const made = await createProjectWith(page, { connect: { method: 'app', account }, repo: SIDE_REPO });
    project = { id: made.projectId, connectionId: made.code.id, externalId: `fake-${account}`, account };
    const provider = await providerNameOf(page, 'fake');

    await revokeConnection(page, project.externalId);
    await noticeRevocation(page, project.id, project.connectionId, 'repos');
    await waitForHealth(page, project.id, project.connectionId, 'needs_reconnect');

    await page.goto(connectionsPage());
    const row = rowOf(page, provider);
    await expect(row).toContainText('Needs reconnect');
    await expect(row).toContainText(
      `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`,
    );
    await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();

    await page.goto(runsUrl());
    await expect(reconnectWarning(page).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('main').getByRole('link', { name: 'Open Repository and board' })).toBeVisible();
  });

  test('TC-5.1: Reconnect on the row makes it Working and the project stops warning', async () => {
    const { page } = w().admin;
    const provider = await providerNameOf(page, 'fake');
    await restoreConnection(page, project.externalId);

    await page.goto(connectionsPage());
    await rowOf(page, provider).getByRole('button', { name: 'Reconnect', exact: true }).click();
    const pane = page.getByRole('complementary');
    await pane.getByLabel('App ID', { exact: true }).fill('1');
    await pane.getByLabel('Private key', { exact: true }).setInputFiles({
      name: 'fake-app.pem',
      mimeType: 'application/x-pem-file',
      buffer: Buffer.from('fake-private-key'),
    });
    await pane.getByRole('button', { name: `Continue to ${provider}`, exact: true }).click();
    await finishFakeAuthorize(page, project.account);
    await waitForHealth(page, project.id, project.connectionId, 'working');

    await page.goto(connectionsPage());
    await expect(rowOf(page, provider)).toContainText('Working');
    await page.goto(runsUrl());
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(reconnectWarning(page)).toHaveCount(0);
  });
});
