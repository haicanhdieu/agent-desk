import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ConnectionDto, ProjectConnectionDto, ProjectDto, RunListResponse } from '@agentdesk/contracts';
import { z } from 'zod';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  addFakeBoardTicket,
  asPlatformAdmin,
  connectFake,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  fakeBoardExternalId,
  finishFakeAuthorize,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  openAgent,
  providerNameOf,
  readAgent,
  restoreConnection,
  revokeConnection,
  saveCredential,
  scriptWebhookOutcome,
  seedOrgLimits,
  transcriptOf,
  waitForSideRegistration,
  waitForStatus,
} from './helpers';

/*
 * Connection health against the stack's fake plugins: a connection whose access is revoked at the provider shows "Needs
 * reconnect" (BR-4, BR-41), its projects start no runs, a reconnect makes it work again (BR-5), and a saved secret never
 * reaches a run's log or transcript (BR-11, TC-11.2; TC-11.1 is in connections.spec.ts). Cases are in the spec's
 * `## E2E requirements`. The tests run in order on one org.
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
  viewer: Actor;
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
        command,
        labelFilter: [],
        target: 'any',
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
    roleKey: 'admin' | 'member' | 'viewer',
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
    const viewer = await join('viewer', org.id, 'viewer');

    // P1: code on `fake`, board on `fake-board` with a known secret.
    const email = `health-${tag}@board.test`;
    const secret = `fake-secret-health-${randomBytes(6).toString('hex')}`;
    const codeAccount = randomInt(100_000, 999_999);
    const code = await connectFake(admin.page, 'app', codeAccount);
    const board = await connectFakeBoard(admin.page, { site: FAKE_BOARD_SITE, email, apiKey: secret });
    const p1 = await createProjectWith(admin.page, {
      code,
      repo: 'dev/demo',
      board,
      boardPath: 'dev/demo-2',
      // Webhook deliveries reach a side only when it is saved Webhook: both sides, explicitly.
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    // The code side is an app install: its webhook is the app's own, so it records no hook of its own to wait for.
    await waitForSideRegistration(admin.page, p1.projectId, 'board', 'registered');
    await giveAgent(admin.page, p1.projectId);

    // P2: a second app-install connection (the provider has no person connect method any more).
    const account = randomInt(100_000, 999_999);
    const person = await connectFake(admin.page, 'app', account);
    const p2 = await createProjectWith(admin.page, { code: person, repo: 'dev/demo-3', triggerMode: 'webhook' });
    await giveAgent(admin.page, p2.projectId, 'code-review');

    // A comment starts a run only as a provider user mapped to the member on the connection it comes from. Mapped now,
    // while both connections work: the tests below revoke them.
    const mapMember = async (connectionId: string): Promise<{ providerUserId: string; providerLogin: string }> => {
      const account = newProviderUser();
      await mapProviderUser(admin.page.request, {
        connectionId,
        providerUserId: account.providerUserId,
        login: account.providerLogin,
        userId: member.userId,
      });
      return account;
    };
    const memberAccounts = { 'fake-board': await mapMember(board.id), fake: await mapMember(person.id) };

    world = {
      memberAccounts,
      pa,
      slug,
      admin,
      member,
      memberHandle: member.handle,
      viewer,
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
  await Promise.all([done.admin, done.member, done.viewer].map((a) => a.ctx.close().catch(() => null)));
  await done.pa.dispose();
});

const connectionsUrl = (): string => `/o/${w().slug}/settings/connections`;
const projectUrl = (projectId: string): string => `/o/${w().slug}/p/${projectId}/runs`;
const connected = (page: Page): Locator => page.getByRole('region', { name: 'Connected' });
/** The rows of one provider under "Connected" (the row is named "<Provider> connection"). */
const rows = (page: Page, name: string): Locator =>
  connected(page).getByRole('listitem', { name: `${name} connection`, exact: true });
const dialogOf = (page: Page, name: string): Locator =>
  page.getByRole('dialog', { name: `Connect ${name}`, exact: true });
const needsReconnectText = (provider: string): string =>
  `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`;
/** The project banner for a connection that needs a person. */
const reconnectBanner = (page: Page): Locator => page.getByRole('status').filter({ hasText: 'Needs reconnect' });

async function openConnections(page: Page): Promise<void> {
  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Connected' })).toBeVisible();
}

/** The connection row of the board connection (`fake-board`, by its account email) or of a `fake` account. */
const boardRow = (page: Page): Locator => rows(page, 'Fake Board').filter({ hasText: w().p1.email });
const personRow = (page: Page): Locator => rows(page, 'Fake').filter({ hasText: `Fake account ${w().p2.account}` });

/** The API's view of a connection's health, polled until `health` (the stack checks a connection when it is read). */
/**
 * A connection reads Needs reconnect once a call to its provider is refused. A project saved Webhook on both sides makes
 * no such call by itself (only a Polling side is polled), so the case lets the provider be asked, as the setup wizard
 * does when it lists the repositories or boards of the connection, and the refusal is recorded.
 */
async function noticeRevocation(page: Page, id: string, list: 'boards' | 'repos'): Promise<void> {
  const res = await page.request.get(`/api/connections/${id}/${list}`);
  expect(res.ok(), 'the revoked connection is refused by its provider').toBe(false);
}

async function waitForHealth(page: Page, id: string, health: ConnectionDto['health']): Promise<void> {
  await expect
    .poll(
      async () => {
        const list = z
          .array(ConnectionDto)
          .parse(await ok(await page.request.get('/api/connections'), 200, 'connections'));
        return list.find((c) => c.id === id)?.health;
      },
      { timeout: 30_000, intervals: [500, 1000, 2000] },
    )
    .toBe(health);
}

// ---- Trigger mode per side: the health of a Webhook side and the way back to Polling ----

type Mode = 'webhook' | 'polling';
type Side = 'Repository' | 'Board';
const SIDE_REPO = 'dev/demo';
const SIDE_BOARD = 'dev/demo-2';

interface SideProject {
  id: string;
  name: string;
  boardId: string;
  boardExternalId: string;
  email: string;
  apiKey: string;
}

/** A project on two fresh connections (`fake` for code, `fake-board` for the board) with each side saved as asked. */
async function sideProject(code: Mode, board: Mode): Promise<SideProject> {
  const { admin } = w();
  const account = randomInt(100_000, 999_999);
  const email = `health-side-${randomBytes(3).toString('hex')}@board.test`;
  const apiKey = `fake-secret-${randomBytes(6).toString('hex')}`;
  const codeConn = await connectFake(admin.page, 'app', account);
  const boardConn = await connectFakeBoard(admin.page, { email, apiKey });
  const { projectId } = await createProjectWith(admin.page, {
    code: codeConn,
    repo: SIDE_REPO,
    board: boardConn,
    boardPath: SIDE_BOARD,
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
    email,
    apiKey,
  };
}

/** Reconnects the board connection with its saved key: the webhook check runs again for its Webhook sides. */
async function reconnectBoardByKey(p: SideProject): Promise<void> {
  const res = await w().admin.page.request.post(`/api/connections/${p.boardId}/reconnect`, {
    data: { method: 'key', fields: { site: FAKE_BOARD_SITE, email: p.email, apiKey: p.apiKey } },
  });
  expect([200, 201], await res.text()).toContain(res.status());
}

/** The board's hook was found failed by a reconnect re-check. */
/** The row of one project on the Projects list: the projects of this org share the name `dev/demo`, so it is found by its link. */
const projectRow = (page: Page, id: string): Locator =>
  page.getByRole('row').filter({ has: page.locator(`a[href$="/p/${id}/runs"]`) });

async function failBoardHook(p: SideProject): Promise<void> {
  const { page } = w().admin;
  await scriptWebhookOutcome(page, p.boardExternalId, 'skipped:no_permission');
  await reconnectBoardByKey(p);
  await waitForSideRegistration(page, p.id, 'board', 'skipped');
}

const sectionOf = (page: Page, side: Side): Locator =>
  page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: side, level: 2, exact: true }) })
    .last();
const modeGroup = (page: Page, side: Side): Locator =>
  sectionOf(page, side).getByRole('radiogroup', { name: `${side} trigger mode`, exact: true });
const WARNING = (provider: string): string => `No webhook on ${provider}`;
const CHECKING = 'Checking the webhook…';

async function openSides(p: SideProject): Promise<Page> {
  const { admin, slug } = w();
  await openAgent(admin.page, slug, p.id, 'github');
  return admin.page;
}

async function boardHooks(externalId: string): Promise<string[]> {
  const res = await w().admin.page.request.get(`/dev/fake/hooks?externalId=${encodeURIComponent(externalId)}`);
  const body = z.object({ hooks: z.array(z.object({ path: z.string(), url: z.string() })) });
  return body.parse(await ok(res, 200, 'fake hooks')).hooks.map((h) => h.path);
}

test.describe('trigger mode per side: webhook health and the switch to polling', () => {
  // A failure here must not skip the cases that follow: each builds its own connections and project.
  test.describe.configure({ mode: 'default' });

  test('TC-10.1: a saved Webhook board without a hook shows a warning with the reason and Switch to polling', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const page = await openSides(p);
    const board = sectionOf(page, 'Board');

    await expect(board.getByText(WARNING(await providerNameOf(page, 'fake-board')))).toBeVisible();
    await expect(board.getByText('Comments on this board do not start runs.')).toBeVisible();
    // The no_permission reason, worded for the board, sits in the Board section's warning.
    await expect(board).toContainText('The account cannot add webhooks to this board.');
    await expect(board).toContainText('Reconnect with an account that can, or use Polling.');
    await expect(board.getByRole('button', { name: 'Switch to polling', exact: true })).toBeVisible();
    await expect(modeGroup(page, 'Board').getByRole('radio', { name: 'Webhook', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(board.getByText('Last event', { exact: true })).toBeVisible();
    await expect(board.getByText('none yet', { exact: true })).toBeVisible();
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

  test('TC-11.1: Switch to polling in the Board section saves Polling at once and the Repository stays on Webhook', async () => {
    const p = await sideProject('webhook', 'webhook');
    await failBoardHook(p);
    const page = await openSides(p);
    const provider = await providerNameOf(page, 'fake-board');
    await expect(sectionOf(page, 'Board').getByText(WARNING(provider))).toBeVisible();

    const answered = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(new URL(r.url()).pathname),
    );
    await sectionOf(page, 'Board').getByRole('button', { name: 'Switch to polling', exact: true }).click();
    expect((await answered).status(), 'the switch is saved without a confirm').toBe(200);

    const polling = (): Locator => modeGroup(page, 'Board').getByRole('radio', { name: 'Polling', exact: true });
    await expect(polling()).toHaveAttribute('aria-checked', 'true');
    await expect(sectionOf(page, 'Board').getByText(WARNING(provider))).toHaveCount(0);
    await expect(
      sectionOf(page, 'Board')
        .getByRole('radiogroup', { name: 'Check every', exact: true })
        .getByRole('radio', { name: '10 min' }),
    ).toHaveAttribute('aria-checked', 'true');
    await expect
      .poll(() => modeGroup(page, 'Board').evaluate((el) => el.contains(document.activeElement)), {
        message: 'focus is on the Board mode control',
      })
      .toBe(true);
    await expect(modeGroup(page, 'Repository').getByRole('radio', { name: 'Webhook', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // "Last checked" and the next check show right after the switch, with no poll run yet.
    await expect(sectionOf(page, 'Board').getByText('Last checked', { exact: true })).toBeVisible();
    // A Polling side also names when the next poll is due.
    const nextCheck = sectionOf(page, 'Board').getByText('Next check', { exact: true });
    await expect(nextCheck).toBeVisible();
    await expect(sectionOf(page, 'Board')).toContainText(/Next check\s*in .+/);

    // Check now right after the switch must poll at once, although the switch set "Last checked" a moment ago.
    const checkedAt = async (): Promise<string | null> => {
      const res = await page.request.get(`/api/projects/${p.id}/connection`);
      return ProjectConnectionDto.parse(await ok(res, 200, 'project connection')).polling?.lastCheckedAt ?? null;
    };
    const switchedAt = await checkedAt();
    expect(switchedAt, 'the switch set a last-checked time').not.toBeNull();
    const polled = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/projects/${p.id}/connection/poll`),
    );
    await page.getByRole('button', { name: 'Check now', exact: true }).click();
    expect((await polled).status(), 'Check now is accepted right after the switch').toBe(202);
    await expect
      .poll(async () => Date.parse((await checkedAt()) ?? '') > Date.parse(switchedAt ?? ''), {
        message: 'Last checked moves past the switch time',
        timeout: 60_000,
      })
      .toBe(true);

    await page.reload();
    await expect(polling()).toHaveAttribute('aria-checked', 'true');
    await expect(sectionOf(page, 'Board').getByText(WARNING(provider))).toHaveCount(0);
    await expect(modeGroup(page, 'Repository').getByRole('radio', { name: 'Webhook', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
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

  // TC-29.1 and TC-29.3 also expect "Checking the webhook…" while the check runs. The webhook-check workflow answers
  // within a few hundred milliseconds and the fake provider has no way to hold it open (a rate limit writes a failed
  // row, which is no longer "checking"), so a page load never catches it (tried: eight reconnect and reload rounds).
  // That state is proved at the lower layer: the mock e2e of the Desk (`e2e/mock/agent-tabs.spec.ts`, task 21) and
  // `TriggerModeSetting`'s stories. These local cases prove what the reconnect leaves behind.
  test('TC-29.1: after a reconnect the Board side shows the warning with the new reason and Switch to polling', async () => {
    const p = await sideProject('polling', 'webhook');
    const { admin } = w();
    await scriptWebhookOutcome(admin.page, p.boardExternalId, 'skipped:no_permission');
    await reconnectBoardByKey(p);
    await waitForSideRegistration(admin.page, p.id, 'board', 'skipped');
    const page = await openSides(p);
    const board = sectionOf(page, 'Board');

    await expect(board.getByText(WARNING(await providerNameOf(page, 'fake-board')))).toBeVisible();
    await expect(board.getByText(CHECKING)).toHaveCount(0);
    await expect(board.getByRole('button', { name: 'Switch to polling', exact: true })).toBeVisible();
  });

  test('TC-29.2: reconnecting after the hook can be added again clears the warning and leaves one hook', async () => {
    const p = await sideProject('polling', 'webhook');
    await failBoardHook(p);
    const { admin } = w();
    const page = await openSides(p);
    const provider = await providerNameOf(page, 'fake-board');
    await expect(sectionOf(page, 'Board').getByText(WARNING(provider))).toBeVisible();

    await scriptWebhookOutcome(admin.page, p.boardExternalId, 'registered');
    await reconnectBoardByKey(p);
    await waitForSideRegistration(admin.page, p.id, 'board', 'registered');

    await page.reload();
    const board = sectionOf(page, 'Board');
    await expect(board.getByText(WARNING(provider))).toHaveCount(0);
    await expect(modeGroup(page, 'Board').getByRole('radio', { name: 'Webhook', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(board.getByText('none yet', { exact: true })).toBeVisible();
    expect(await boardHooks(p.boardExternalId), 'one hook for the board').toEqual([SIDE_BOARD]);
  });

  test('TC-29.3: reconnecting the Webhook side connection checks only that side, the Polling side shows nothing new', async () => {
    // The API keeps one mode when both sides share a connection, so a mixed project has two connections; the one
    // reconnected is the Webhook side's.
    const p = await sideProject('polling', 'webhook');
    const { admin } = w();
    await reconnectBoardByKey(p);
    await waitForSideRegistration(admin.page, p.id, 'board', 'registered');
    const page = await openSides(p);

    await expect(modeGroup(page, 'Repository').getByRole('radio', { name: 'Polling', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(sectionOf(page, 'Repository').getByText(CHECKING)).toHaveCount(0);
    await expect(sectionOf(page, 'Repository').getByText(/No webhook on/)).toHaveCount(0);
    await expect(sectionOf(page, 'Board').getByText(/No webhook on/)).toHaveCount(0);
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

/** Presses Reconnect on a `fake-board` row and completes the same form again. */
async function reconnectBoard(page: Page): Promise<void> {
  await openConnections(page);
  await boardRow(page).getByRole('button', { name: 'Reconnect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake Board');
  await dialog.getByLabel('Site', { exact: true }).fill(FAKE_BOARD_SITE);
  await dialog.getByLabel('Email', { exact: true }).fill(w().p1.email);
  await dialog.getByLabel('API key', { exact: true }).fill(w().p1.secret);
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(dialog).toBeHidden();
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

test('TC-4.1: a revoked connection shows Needs reconnect with a Reconnect button, and its project a banner', async () => {
  const { admin, p1 } = w();
  await revokeConnection(admin.page, p1.externalId);
  await noticeRevocation(admin.page, p1.connection.id, 'boards');
  await waitForHealth(admin.page, p1.connection.id, 'needs_reconnect');

  await openConnections(admin.page);
  const row = boardRow(admin.page);
  await expect(row).toContainText('Needs reconnect');
  await expect(row).toContainText(needsReconnectText('Fake Board'));
  await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();

  await admin.page.goto(projectUrl(p1.projectId));
  const banner = reconnectBanner(admin.page);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(needsReconnectText('Fake Board'));
  await expect(banner.getByRole('link', { name: 'Open Connections' })).toBeVisible();
});

test('TC-4.2: a command comment on a project whose connection is revoked starts no run and posts no reply', async () => {
  const { admin, p1 } = w();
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

test('TC-4.3: a viewer is offered no Reconnect button and cannot read the connections', async () => {
  const { viewer } = w();
  await viewer.page.goto(connectionsUrl());
  await expect(viewer.page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
  await expect(viewer.page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
  const res = await viewer.page.request.get('/api/connections');
  expect(res.status(), await res.text()).toBe(403);
});

test('TC-5.3: the row menu of a Needs reconnect connection has the single item Reconnect, and no run starts meanwhile', async () => {
  const { admin, p1 } = w();
  await openConnections(admin.page);
  await boardRow(admin.page).getByRole('button', { name: 'Actions for Fake Board connection' }).click();
  const menu = admin.page.getByRole('dialog', { name: 'Actions for Fake Board connection' });
  await expect(menu.getByRole('button')).toHaveText(['Reconnect']);
  await admin.page.keyboard.press('Escape');

  // Still revoked and not reconnected: the project starts nothing.
  const before = await runCount(admin.page, p1.projectId);
  const ticketRef = await newTicket(admin.page, 'fake-board', p1.boardPath, 'menu');
  const result = await comment(admin.page, {
    provider: 'fake-board',
    projectId: p1.projectId,
    boardPath: p1.boardPath,
    ticketRef,
    body: '/code-build --fake-done',
  });
  expect(result.runId, `comment status ${result.status}`).toBeUndefined();
  expect(await runCount(admin.page, p1.projectId)).toBe(before);
});

test('TC-5.1: reconnecting shows the connection as Working and clears the project banner', async () => {
  const { admin, p1 } = w();
  // The person who owns the account has granted access again at the provider; Agent Desk learns it by the reconnect.
  await restoreConnection(admin.page, p1.externalId);
  await reconnectBoard(admin.page);

  const row = boardRow(admin.page);
  await expect(row).toContainText('Working');
  await expect(row).not.toContainText('Needs reconnect');
  await waitForHealth(admin.page, p1.connection.id, 'working');

  await admin.page.goto(projectUrl(p1.projectId));
  await expect(admin.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  await expect(reconnectBanner(admin.page)).toHaveCount(0);
});

test('TC-5.2: after the reconnect a command comment starts a run again', async () => {
  const { admin, p1 } = w();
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

test('TC-41.1: a connection shows Needs reconnect when access is lost at the provider', async () => {
  const { admin, p2 } = w();
  await openConnections(admin.page);
  await expect(personRow(admin.page)).toContainText('Working');

  await revokeConnection(admin.page, p2.externalId);
  await noticeRevocation(admin.page, p2.connection.id, 'repos');
  await waitForHealth(admin.page, p2.connection.id, 'needs_reconnect');
  await openConnections(admin.page);
  await expect(personRow(admin.page)).toContainText('Needs reconnect');
});

test('TC-41.2: a command comment starts no run until an admin reconnects the connection', async () => {
  const { admin, p2 } = w();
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
  await openConnections(admin.page);
  await personRow(admin.page).getByRole('button', { name: 'Reconnect', exact: true }).click();
  const dialog = dialogOf(admin.page, 'Fake');
  const way = dialog.getByRole('radio', { name: 'App install' });
  if ((await way.count()) > 0) await way.check();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await finishFakeAuthorize(admin.page, p2.account);
  await expect(personRow(admin.page)).toContainText('Working');
  await waitForHealth(admin.page, p2.connection.id, 'working');

  const again = await comment(admin.page, {
    provider: 'fake',
    projectId: p2.projectId,
    boardPath: p2.boardPath,
    ticketRef,
    body: '/code-review --fake-done',
  });
  expect(again.runId, `comment status ${again.status}, outcome ${again.outcome}`).toBeTruthy();
});
