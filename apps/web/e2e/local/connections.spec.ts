import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { RepoDto } from '@agentdesk/contracts';
import { z } from 'zod';
import {
  AMPLE_LIMITS,
  API,
  asPlatformAdmin,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  finishFakeAuthorize,
  inviteAndSignIn,
  openSideMenu,
  seedOrgLimits,
} from './helpers';

/*
 * Settings > Connections against the stack's fake plugins (`fake`: code and board, three ways to connect; `fake-board`:
 * board only, one form): the Available tools, the connect dialog (BR-1, BR-2, BR-37, BR-38), who may open the page
 * (BR-3, the lower-role cases) and that a saved secret is never shown again (BR-11, TC-11.1; TC-11.2 is in
 * connection-health.spec.ts). Cases are in the spec's `## E2E requirements`. The tests run in order on one org.
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });

interface Actor {
  ctx: BrowserContext;
  page: Page;
}

interface World {
  pa: APIRequestContext;
  slug: string;
  /** Org admin, member, viewer (org scope) and admin of one project only, all of org A. */
  admin: Actor;
  member: Actor;
  viewer: Actor;
  projectAdmin: Actor;
  /** Org admin of org B, which holds no connection of org A. */
  otherOrgAdmin: Actor;
  /** Org A's connection `Fake account 4`, used by the project the project admin administers. */
  connectionId: string;
  /** The project that holds `connectionId`. */
  projectId: string;
}

let world: World | undefined;
const tag = randomBytes(4).toString('hex');

function w(): World {
  if (!world) throw new Error('the world is not built');
  return world;
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const pa = await asPlatformAdmin();
  const contexts: BrowserContext[] = [];
  const join = async (
    orgId: string,
    who: string,
    roleKey: 'admin' | 'member' | 'viewer',
    scope: Parameters<typeof inviteAndSignIn>[5],
  ): Promise<Actor> => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await inviteAndSignIn(page, pa, orgId, `conn-${who}-${tag}`, roleKey, scope);
    return { ctx, page };
  };
  try {
    const slug = `conn-${tag}`;
    const org = await createOrg(pa, `Connections ${tag}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const other = await createOrg(pa, `Connections B ${tag}`, `conn-b-${tag}`);
    await seedOrgLimits(pa, other.id, AMPLE_LIMITS);

    const admin = await join(org.id, 'admin', 'admin', { type: 'org' });
    // Given: a connection of org A and a project on it, so a project-only admin exists.
    const { projectId, code: connection } = await createProjectWith(admin.page, {
      connect: { method: 'app', account: 4 },
      repo: 'dev/demo-2',
    });
    const member = await join(org.id, 'member', 'member', { type: 'org' });
    const viewer = await join(org.id, 'viewer', 'viewer', { type: 'org' });
    const projectAdmin = await join(org.id, 'padmin', 'admin', { type: 'project', projectIds: [projectId] });
    const otherOrgAdmin = await join(other.id, 'other', 'admin', { type: 'org' });
    world = { pa, slug, admin, member, viewer, projectAdmin, otherOrgAdmin, connectionId: connection.id, projectId };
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
  await Promise.all(
    [done.admin, done.member, done.viewer, done.projectAdmin, done.otherOrgAdmin].map((a) =>
      a.ctx.close().catch(() => null),
    ),
  );
  await done.pa.dispose();
});

/** Connections is a project page: the one project of the world holds the connection `Fake account 4`. */
const connectionsUrl = (): string => `/o/${w().slug}/p/${w().projectId}/desk/connections`;
const availableTools = (page: Page): Locator => page.getByRole('region', { name: 'Available plugins' });
const connected = (page: Page): Locator => page.getByRole('region', { name: 'Connected' });
/** The card of one provider under "Available tools". */
const card = (page: Page, name: string): Locator =>
  availableTools(page)
    .getByRole('listitem')
    .filter({ has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
/** The rows of one provider under "Connected" (the row is named "<Provider> connection"). */
const rows = (page: Page, name: string): Locator =>
  connected(page).getByRole('listitem', { name: `${name} connection`, exact: true });
const dialogOf = (page: Page, name: string): Locator =>
  page.getByRole('dialog', { name: `Connect ${name}`, exact: true });

async function openConnections(page: Page): Promise<void> {
  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(availableTools(page)).toBeVisible();
}

/** Opens Connect on a provider card, picks the way (when the provider offers several) and presses Continue. */
async function startRedirectConnect(page: Page, provider: string, way: string): Promise<void> {
  await openConnections(page);
  await card(page, provider).getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, provider);
  await dialog.getByRole('radio', { name: way }).check();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  // The App method asks for its setup fields (the plugin manifest's App ID and private key) before it starts.
  await dialog.getByLabel('App ID', { exact: true }).fill('1');
  await dialog.getByLabel('Private key', { exact: true }).setInputFiles({
    name: 'fake-app.pem',
    mimeType: 'application/x-pem-file',
    buffer: Buffer.from('fake-private-key'),
  });
  await dialog.getByRole('button', { name: `Continue to ${provider}`, exact: true }).click();
}

/** The `fake-board` dialog on its form: the declared fields filled as given (the secret is `apiKey`). */
async function fillBoardForm(
  dialog: Locator,
  fields: { site?: string; email?: string; apiKey?: string; apiSecret?: string },
): Promise<void> {
  if (fields.site !== undefined) await dialog.getByLabel('Site', { exact: true }).fill(fields.site);
  if (fields.email !== undefined) await dialog.getByLabel('Email', { exact: true }).fill(fields.email);
  if (fields.apiKey !== undefined) await dialog.getByLabel('API key', { exact: true }).fill(fields.apiKey);
  if (fields.apiSecret !== undefined) await dialog.getByLabel('API secret', { exact: true }).fill(fields.apiSecret);
}

const BOARD_SITE = 'https://fake-board.example.test';

test('TC-1.1: Available tools has one card per installed provider with its name and what it offers', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const available = availableTools(page);

  await expect(available.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(2);
  expect((await available.locator('b').allTextContents()).sort()).toEqual(['Fake', 'Fake Board']);
  // The mark is decorative (a logo, or a monogram without one): the name beside it is what a person reads.
  await expect(
    available.getByRole('list', { name: 'Capabilities of Fake', exact: true }).getByRole('listitem'),
  ).toHaveText(['Repository', 'Board']);
  await expect(
    available.getByRole('list', { name: 'Capabilities of Fake Board', exact: true }).getByRole('listitem'),
  ).toHaveText(['Board']);
});

test('TC-1.2: providers that are not installed have no card', async () => {
  const { page } = w().admin;
  await openConnections(page);
  await expect(availableTools(page)).not.toContainText(/GitHub|GitLab|Jira|Trello/);
});

test('TC-2.1: connecting a provider by redirect adds a working connection with its account name', async () => {
  const { page } = w().admin;
  await startRedirectConnect(page, 'Fake', 'App install');
  await finishFakeAuthorize(page, 1);

  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const row = rows(page, 'Fake').filter({ hasText: 'Fake account 1' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Working');
});

test('TC-2.2: connecting by a form with a secret field adds a working connection', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const email = `tc22-${tag}@board.test`;
  await card(page, 'Fake Board').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake Board');
  await fillBoardForm(dialog, {
    site: BOARD_SITE,
    email,
    apiKey: `fake-secret-${randomBytes(6).toString('hex')}`,
    apiSecret: `fake-secret-${randomBytes(6).toString('hex')}`,
  });
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(dialog).toBeHidden();
  const row = rows(page, 'Fake Board').filter({ hasText: email });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Working');
});

test('TC-2.3: an empty required field is named under it and nothing is connected', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const before = await rows(page, 'Fake Board').count();
  await card(page, 'Fake Board').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake Board');
  await fillBoardForm(dialog, { site: BOARD_SITE, email: `tc23-${tag}@board.test` });
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(dialog.getByText('Enter the API key.')).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(rows(page, 'Fake Board')).toHaveCount(before);
});

test('TC-2.4: details the provider refuses show the banner, keep the fields and add no row', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const before = await rows(page, 'Fake Board').count();
  await card(page, 'Fake Board').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake Board');
  const email = `tc24-${tag}@board.test`;
  // The fake provider refuses an API key of `refuse-unknown` without naming a value (`refuse` is "no answer").
  await fillBoardForm(dialog, { site: BOARD_SITE, email, apiKey: 'refuse-unknown', apiSecret: 'secret' });
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(dialog.getByText('Could not connect to Fake Board')).toBeVisible();
  await expect(dialog.getByText('Fake Board refused the details. Check them and try again.')).toBeVisible();
  await expect(dialog).toContainText(/Request ID: \S+/);
  await expect(dialog.getByLabel('Site', { exact: true })).toHaveValue(BOARD_SITE);
  await expect(dialog.getByLabel('Email', { exact: true })).toHaveValue(email);
  await expect(rows(page, 'Fake Board')).toHaveCount(before);
});

/** The people who may not open Connections: no tab in the side menu, "You don't have access", and 403 from the API. */
async function expectNoConnectionsAccess(actor: Actor): Promise<void> {
  const { page } = actor;
  await page.goto(`/o/${w().slug}/projects`);
  const menu = await openSideMenu(page);
  await expect(menu.getByRole('link').first()).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveCount(0);

  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Go to projects' }).or(page.getByRole('button', { name: 'Go to projects' })),
  ).toBeVisible();

  const res = await page.request.get('/api/connections');
  expect(res.status(), await res.text()).toBe(403);
}

test('TC-3.1: a member has no Connections tab, no page and gets 403 from the API', async () => {
  await expectNoConnectionsAccess(w().member);
});

test('TC-3.2: a viewer gets no page and 403 from the API', async () => {
  const { page } = w().viewer;
  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
  const res = await page.request.get('/api/connections');
  expect(res.status(), await res.text()).toBe(403);
});

test('TC-3.3: an admin of one project only has no Connections tab and gets 403 from the API', async () => {
  await expectNoConnectionsAccess(w().projectAdmin);
});

test("TC-3.4: another org's admin gets 404 for the connection and sees nothing of it", async () => {
  const { page } = w().otherOrgAdmin;
  const res = await page.request.get(`/api/connections/${w().connectionId}/repos`);
  const text = await res.text();
  expect(res.status(), text).toBe(404);
  expect(text).not.toContain('Fake account 4');

  const list = await page.request.get('/api/connections');
  expect(list.status()).toBe(200);
  expect(await list.text()).not.toContain(w().connectionId);
});

test('TC-3.5: an org admin opens Connections, sees the org connections and the Connect buttons', async () => {
  const { page } = w().admin;
  await openConnections(page);
  await expect(rows(page, 'Fake').filter({ hasText: 'Fake account 4' })).toBeVisible();
  await expect(availableTools(page).getByRole('button', { name: 'Connect', exact: true }).first()).toBeVisible();
});

test('TC-11.1: a saved secret is not shown again in the dialog or the API', async () => {
  const { page } = w().admin;
  const email = `tc111-${tag}@board.test`;
  const secret = `fake-secret-known-${randomBytes(6).toString('hex')}`;
  await connectFakeBoard(page, w().projectId, { site: BOARD_SITE, email, apiKey: secret });

  await openConnections(page);
  const row = rows(page, 'Fake Board').filter({ hasText: email });
  await row.getByRole('button', { name: 'Actions for Fake Board connection' }).click();
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();

  const dialog = dialogOf(page, 'Fake Board');
  await expect(dialog.getByLabel('API key', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('API key', { exact: true })).toHaveValue('');
  await expect(dialog).not.toContainText(secret);

  const res = await page.request.get('/api/connections');
  const text = await res.text();
  expect(res.status(), text).toBe(200);
  expect(text).not.toContain(secret);
});

test('TC-37.1: a pasted token connects as the app and the row names the way, with no person', async () => {
  const { page } = w().admin;
  await openConnections(page);
  await card(page, 'Fake').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake');
  await expect(dialog.getByText('How should Agent Desk connect?')).toBeVisible();
  await dialog.getByRole('radio', { name: 'Pasted token' }).check();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Token', { exact: true }).fill(`fake-secret-${randomBytes(6).toString('hex')}`);
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(dialog).toBeHidden();
  const row = rows(page, 'Fake').filter({ hasText: 'Fake token' }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('Pasted token');
  await expect(row).not.toContainText(/, as /);
});

test('TC-37.2: connecting as a person is gone: the choice does not offer it and the API refuses it', async () => {
  // Provider user mapping spec: the person connect method and OAuth code are removed from every provider.
  const { page } = w().admin;
  await openConnections(page);
  await card(page, 'Fake').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake');
  await expect(dialog.getByRole('radio', { name: 'App install' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'As a person' })).toHaveCount(0);

  const res = await page.request.post('/api/connections/fake/install', { data: { method: 'person' } });
  expect(res.status(), await res.text()).toBe(400);
});

test('TC-37.3: a provider with a single way skips the choice and shows the form', async () => {
  const { page } = w().admin;
  await openConnections(page);
  await card(page, 'Fake Board').getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = dialogOf(page, 'Fake Board');
  await expect(dialog.getByLabel('Site', { exact: true })).toBeVisible();
  await expect(dialog.getByText('How should Agent Desk connect?')).toHaveCount(0);
});

test('TC-38.1: an admin who never signed in with the provider connects it and picks its repositories', async () => {
  const { page } = w().admin;
  await startRedirectConnect(page, 'Fake', 'App install');
  await finishFakeAuthorize(page, 3);

  const row = rows(page, 'Fake').filter({ hasText: 'Fake account 3' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Working');

  const list = await page.request.get('/api/connections');
  const made = z
    .array(z.object({ id: z.string(), accountName: z.string() }))
    .parse(JSON.parse(await list.text()))
    .find((c) => c.accountName === 'Fake account 3');
  expect(made, 'the connection is in the API list').toBeTruthy();
  const repos = await page.request.get(`/api/connections/${made?.id ?? ''}/repos`);
  const text = await repos.text();
  expect(repos.status(), text).toBe(200);
  expect(
    z
      .array(RepoDto)
      .parse(JSON.parse(text))
      .map((r) => r.repoPath),
  ).toContain('dev/demo');
});
