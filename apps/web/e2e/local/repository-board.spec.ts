import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ProjectDto } from '@agentdesk/contracts';
import {
  API,
  REPO,
  REPO_RADIO,
  asPlatformAdmin,
  configureFakeWebhook,
  connectFake,
  connectFakeBoard,
  createBareProject,
  createOrg,
  createProjectWith,
  deleteFakeManagedHook,
  deskUrl,
  fakeBoardExternalId,
  FAKE_BOARD_SITE,
  inviteAndSignIn,
  listConnections,
  ok,
  openAgent,
  openSidePane,
  paneInterval,
  providerNameOf,
  readWebhookConfiguration,
  repositoryBoard,
  restoreConnection,
  revokeConnection,
  saveSidePane,
  sideBlock,
  sidePane,
  waitForSideRegistration,
  isProjectPatch,
  type BoardSide,
  type RoleKey,
} from './helpers';
import { expectMode, pickOption } from '../select';

/*
 * One case per action of Sources, by role (ADR-0104): an org admin does it on the page, and a viewer,
 * who has no `agent:read` or `connection:read`, can neither see the page nor do the same over the API. Every case builds
 * its own project on a fake connection of its own.
 */

test.describe.configure({ timeout: 300_000 });

interface Person {
  ctx: BrowserContext;
  page: Page;
}

interface World {
  pa: APIRequestContext;
  slug: string;
  admin: Person;
  viewer: Person;
}

let world: World | undefined;
const contexts: BrowserContext[] = [];

function w(): World {
  if (!world) throw new Error('the world is not built');
  return world;
}

/** A person invited into the org with `role`, signed in on a browser context of their own. */
async function join(
  browser: Browser,
  pa: APIRequestContext,
  orgId: string,
  handle: string,
  role: RoleKey,
): Promise<Person> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await inviteAndSignIn(page, pa, orgId, handle, role, { type: 'org' });
  return { ctx, page };
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const tag = randomBytes(3).toString('hex');
  const pa = await asPlatformAdmin();
  const slug = `rb-${tag}`;
  const org = await createOrg(pa, `Repository board ${tag}`, slug);
  const admin = await join(browser, pa, org.id, `rb-admin-${tag}`, 'admin');
  const viewer = await join(browser, pa, org.id, `rb-viewer-${tag}`, 'viewer');
  world = { pa, slug, admin, viewer };
});

test.afterAll(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => null)));
  await world?.pa.dispose().catch(() => null);
  world = undefined;
});

const account = (): number => randomInt(100_000, 999_999);

/** A project with one fake connection serving both sides, both on Polling. */
async function pollingProject(): Promise<{ id: string; connectionId: string; externalId: string }> {
  const number = account();
  const made = await createProjectWith(w().admin.page, {
    connect: { method: 'app', account: number },
    repo: REPO,
  });
  return { id: made.projectId, connectionId: made.code.id, externalId: `fake-${number}` };
}

/** A project whose board (on `fake-board`) stays saved as Webhook after its hook was deleted at the provider. */
async function brokenBoardHook(): Promise<{ id: string; provider: string }> {
  const { page } = w().admin;
  const email = `rb-${randomBytes(3).toString('hex')}@board.test`;
  const made = await createProjectWith(page, {
    connect: { method: 'app', account: account() },
    repo: REPO,
    board: { path: 'dev/demo-2', fields: { email } },
    triggerMode: 'webhook',
  });
  await waitForSideRegistration(page, made.projectId, 'board', 'registered');
  if (made.boardHookId)
    await deleteFakeManagedHook(page, fakeBoardExternalId(FAKE_BOARD_SITE, email), made.boardHookId);
  await readWebhookConfiguration(page, made.projectId, made.board);
  await waitForSideRegistration(page, made.projectId, 'board', 'skipped');
  return { id: made.projectId, provider: await providerNameOf(page, 'fake-board') };
}

async function readProject(projectId: string): Promise<ProjectDto> {
  return ProjectDto.parse(await ok(await w().admin.page.request.get(`/api/projects/${projectId}`), 200, 'project'));
}

async function open(projectId: string): Promise<Page> {
  const { admin, slug } = w();
  await openAgent(admin.page, slug, projectId, 'github');
  return admin.page;
}

/** The viewer opens the page by its address and gets no-access, with none of its blocks or buttons. */
async function expectViewerSeesNoPage(projectId: string): Promise<void> {
  const { viewer, slug } = w();
  await viewer.page.goto(deskUrl(slug, projectId, 'sources'));
  await expect(viewer.page.getByText("You don't have access")).toBeVisible({ timeout: 30_000 });
  for (const side of ['Repository', 'Board'] as BoardSide[]) {
    await expect(sideBlock(viewer.page, side)).toHaveCount(0);
  }
  await expect(repositoryBoard(viewer.page)).toHaveCount(0);
}

async function expectViewerPatchRefused(projectId: string, data: Record<string, unknown>): Promise<void> {
  const res = await w().viewer.page.request.patch(`/api/projects/${projectId}`, { data });
  expect(res.status(), await res.text()).toBe(403);
}

test('Choose: an admin chooses repository and board, each with one Save of the choice and its trigger mode; a viewer cannot', async () => {
  const { page } = w().admin;
  const { projectId } = await createBareProject(page);
  const connection = await connectFake(page, projectId, 'app', account());
  await configureFakeWebhook(page.request, projectId, connection);
  await open(projectId);
  const patches: unknown[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/projects/${projectId}`)
      patches.push(r.postDataJSON());
  });

  await sideBlock(page, 'Repository').getByRole('button', { name: 'Choose repository', exact: true }).click();
  const repository = sidePane(page, 'Repository');
  await repository.getByRole('combobox', { name: 'Connection', exact: true }).selectOption(connection.id);
  await pickOption(repository, 'Repository', REPO_RADIO);
  await pickOption(sidePane(page, 'Repository'), 'Trigger mode', 'Webhook');
  expect(patches, 'nothing is saved before Save').toEqual([]);
  expect((await saveSidePane(page, 'Repository')).status()).toBe(200);
  await expect(repository).toHaveCount(0);
  await expect(sideBlock(page, 'Repository')).toContainText(REPO);
  await expect(sideBlock(page, 'Repository')).toContainText('Webhook');

  await sideBlock(page, 'Board').getByRole('button', { name: 'Choose board', exact: true }).click();
  const board = sidePane(page, 'Board');
  await board.getByRole('combobox', { name: 'Connection', exact: true }).selectOption(connection.id);
  await pickOption(board, 'Board', REPO_RADIO);
  await paneInterval(page, 'Board').selectOption('30 min');
  expect((await saveSidePane(page, 'Board')).status()).toBe(200);
  await expect(sideBlock(page, 'Board')).toContainText('Polling every 30 min');

  const side = { connectionId: connection.id, path: REPO };
  expect(patches).toEqual([
    { repository: side, codeTriggerMode: 'webhook' },
    { board: side, triggerMode: 'polling', pollIntervalSeconds: 1800 },
  ]);
  await expectViewerSeesNoPage(projectId);
  await expectViewerPatchRefused(projectId, { repository: side });
});

test('Edit: an admin changes the board trigger mode with one Save and the repository keeps its own; a viewer cannot', async () => {
  const p = await pollingProject();
  await configureFakeWebhook(w().admin.page.request, p.id, { id: p.connectionId });
  const page = await open(p.id);

  await openSidePane(page, 'Board');
  await pickOption(sidePane(page, 'Board'), 'Trigger mode', 'Webhook');
  expect((await saveSidePane(page, 'Board')).status()).toBe(200);
  await page.reload();
  await expect(sideBlock(page, 'Board')).toContainText('Webhook');
  await expect(sideBlock(page, 'Repository')).toContainText('Polling every 10 min');
  expect((await readProject(p.id)).codeTriggerMode).toBe('polling');

  await expectViewerSeesNoPage(p.id);
  await expectViewerPatchRefused(p.id, { triggerMode: 'polling' });
  expect((await readProject(p.id)).triggerMode, 'the viewer changed nothing').toBe('webhook');
});

test('Remove from project: an admin confirms and only that side goes, Cancel keeps it; a viewer cannot', async () => {
  const p = await pollingProject();
  const page = await open(p.id);
  const dialog = page.getByRole('dialog', { name: 'Remove the board from this project?' });

  const pane = await openSidePane(page, 'Board');
  await pane.getByRole('button', { name: 'Remove from project', exact: true }).click();
  await expect(dialog).toContainText('The connection stays on Connections.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await readProject(p.id)).boardConnectionId).toBe(p.connectionId);

  await expectViewerSeesNoPage(p.id);
  await expectViewerPatchRefused(p.id, { board: null });

  await pane.getByRole('button', { name: 'Remove from project', exact: true }).click();
  const answered = page.waitForResponse(isProjectPatch);
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  expect((await answered).status()).toBe(200);
  await expect(sideBlock(page, 'Board').getByRole('button', { name: 'Choose board', exact: true })).toBeVisible();
  const saved = await readProject(p.id);
  expect(saved.boardConnectionId).toBeNull();
  expect(saved.repoPath).toBe(REPO);
  expect((await listConnections(page, p.id)).map((c) => c.id)).toContain(p.connectionId);
});

test('Use Polling: an admin switches a Webhook side whose webhook is gone to Polling every 10 min; a viewer cannot', async () => {
  const p = await brokenBoardHook();
  await expectViewerSeesNoPage(p.id);
  await expectViewerPatchRefused(p.id, { triggerMode: 'polling' });

  const page = await open(p.id);
  const board = sideBlock(page, 'Board');
  await expect(board).toContainText(`Webhook is not set up for ${p.provider} yet.`);
  const answered = page.waitForResponse(isProjectPatch);
  await board.getByRole('button', { name: 'Use Polling, every 10 min', exact: true }).click();
  expect((await answered).status()).toBe(200);
  await expect(board).toContainText('Polling every 10 min');
  await expect(board).not.toContainText('Webhook is not set up');
  await expect(board.getByRole('button', { name: 'Edit board', exact: true })).toBeFocused();
});

test('Set up webhook: an admin saves a secret from the pane and then picks Webhook; a viewer cannot', async () => {
  const p = await pollingProject();
  const hookUrl = `/api/projects/${p.id}/connections/${p.connectionId}/webhook-configuration`;
  await expectViewerSeesNoPage(p.id);
  const refused = await w().viewer.page.request.put(hookUrl, {
    data: { secret: `e2e-webhook-secret-${randomBytes(8).toString('hex')}` },
  });
  expect(refused.status(), await refused.text()).toBe(403);

  const page = await open(p.id);
  const pane = await openSidePane(page, 'Repository');
  await expectMode(sidePane(page, 'Repository'), 'Webhook', 'disabled');
  await pane.getByRole('button', { name: 'Set up webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await dialog.getByRole('button', { name: 'Generate', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();

  await pickOption(sidePane(page, 'Repository'), 'Trigger mode', 'Webhook');
  expect((await saveSidePane(page, 'Repository')).status()).toBe(200);
  expect((await readProject(p.id)).codeTriggerMode).toBe('webhook');
});

test('Check now: an admin checks each side on its own; a viewer cannot', async () => {
  const p = await pollingProject();
  await expectViewerSeesNoPage(p.id);
  for (const side of ['code', 'board']) {
    const res = await w().viewer.page.request.post(`/api/projects/${p.id}/connection/poll?side=${side}`);
    expect(res.status(), await res.text()).toBe(403);
  }

  const page = await open(p.id);
  for (const [side, query] of [
    ['Repository', '?side=code'],
    ['Board', '?side=board'],
  ] as const) {
    const polled = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/projects/${p.id}/connection/poll`,
    );
    await sideBlock(page, side).getByRole('button', { name: 'Check now', exact: true }).click();
    const answer = await polled;
    expect(new URL(answer.url()).search).toBe(query);
    expect(answer.status()).toBe(202);
    await expect(sideBlock(page, side)).toContainText(/Last checked /, { timeout: 60_000 });
  }
});

test('Reconnect: an admin follows the link of a revoked connection, shown once on Repository; a viewer cannot reconnect', async () => {
  const p = await pollingProject();
  const { page: adminPage } = w().admin;
  const provider = await providerNameOf(adminPage, 'fake');
  await revokeConnection(adminPage, p.externalId);
  try {
    // Listing is a provider call: its refusal marks the connection Needs reconnect.
    const list = await adminPage.request.get(`/api/projects/${p.id}/connections/${p.connectionId}/repos`);
    expect(list.ok(), 'the revoked connection is refused by its provider').toBe(false);
    await expect
      .poll(async () => (await listConnections(adminPage, p.id)).find((c) => c.id === p.connectionId)?.health, {
        timeout: 30_000,
      })
      .toBe('needs_reconnect');

    await expectViewerSeesNoPage(p.id);
    const refused = await w().viewer.page.request.post(`/api/projects/${p.id}/connection-requests`, {
      data: {
        provider: 'fake',
        method: 'app',
        connectionId: p.connectionId,
        setup: { appId: '1', privateKey: 'fake-private-key' },
      },
    });
    expect(refused.status(), await refused.text()).toBe(403);

    const page = await open(p.id);
    await expect(sideBlock(page, 'Repository')).toContainText(`${provider} no longer accepts this connection.`);
    await expect(sideBlock(page, 'Board').getByRole('link', { name: 'Reconnect', exact: true })).toHaveCount(0);
    await sideBlock(page, 'Repository').getByRole('link', { name: 'Reconnect', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/desk/connections\\?.*reconnect=${p.connectionId}`));
  } finally {
    await restoreConnection(adminPage, p.externalId).catch(() => null);
  }
});

test('Match people: an admin follows the link to the people of a connection with nobody matched; a viewer cannot', async () => {
  const p = await pollingProject();
  await expectViewerSeesNoPage(p.id);
  const refused = await w().viewer.page.request.get(
    `/api/projects/${p.id}/connections/${p.connectionId}/user-mappings`,
  );
  expect(refused.status(), await refused.text()).toBe(403);

  const page = await open(p.id);
  const repository = sideBlock(page, 'Repository');
  await expect(repository).toContainText(`Nobody at ${await providerNameOf(page, 'fake')} is matched yet.`);
  await repository.getByRole('link', { name: 'Match people', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/desk/connections/${p.connectionId}/people$`));
});

test('No status banner: the page has no See ignored commands link and Runs keeps Ignored; a viewer sees no page', async () => {
  const p = await pollingProject();
  const page = await open(p.id);
  await expect(sideBlock(page, 'Repository')).toBeVisible();
  await expect(repositoryBoard(page).getByText(/^(Working\.|Ready\.) /)).toHaveCount(0);
  await expect(repositoryBoard(page).getByRole('link', { name: 'See ignored commands' })).toHaveCount(0);
  await page.goto(`/o/${w().slug}/p/${p.id}/runs?filter=ignored`);
  await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();

  await expectViewerSeesNoPage(p.id);
  const { viewer, slug } = w();
  await viewer.page.goto(`/o/${slug}/p/${p.id}/runs?filter=ignored`);
  await expect(viewer.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  await expect(viewer.page.getByRole('link', { name: 'Open Sources' })).toHaveCount(0);
});

test("a user of another org gets 404 on this page's PATCH and Check now", async ({ browser }) => {
  const p = await pollingProject();
  const tag = randomBytes(3).toString('hex');
  const org = await createOrg(w().pa, `Other ${tag}`, `rb-other-${tag}`);
  const other = await join(browser, w().pa, org.id, `rb-other-${tag}`, 'owner');

  const patched = await other.page.request.patch(`/api/projects/${p.id}`, { data: { board: null } });
  expect(patched.status(), await patched.text()).toBe(404);
  const polled = await other.page.request.post(`/api/projects/${p.id}/connection/poll?side=code`);
  expect(polled.status(), await polled.text()).toBe(404);
  expect((await readProject(p.id)).boardConnectionId).toBe(p.connectionId);
});

/** A new project by its name through the wizard's first step, which opens its Connections; returns the project id. */
async function newProject(page: Page, name: string): Promise<string> {
  await page.goto(`/o/${w().slug}/projects/new/repo`);
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: /^(Create project|Continue)$/ }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/desk\/connections/);
  const projectId = /\/p\/([0-9a-f-]+)\//.exec(page.url())?.[1] ?? '';
  expect(projectId, page.url()).toBeTruthy();
  return projectId;
}

/** Chooses a side's repository or board in its pane, on the connection the pane offers unless one is named. */
async function chooseSide(page: Page, side: BoardSide, path: string | RegExp, connectionId?: string): Promise<void> {
  await sideBlock(page, side)
    .getByRole('button', { name: `Choose ${side.toLowerCase()}`, exact: true })
    .click();
  const pane = sidePane(page, side);
  if (connectionId !== undefined) {
    await pane.getByRole('combobox', { name: 'Connection', exact: true }).selectOption(connectionId);
  }
  await pickOption(pane, side, path);
  expect((await saveSidePane(page, side)).status()).toBe(200);
  await expect(pane).toHaveCount(0);
}

test('TC-8.1: an admin creates a project with its repository on fake and its board on fake-board', async () => {
  const { page } = w().admin;
  const projectId = await newProject(page, `mixed ${randomBytes(3).toString('hex')}`);
  const code = await connectFake(page, projectId, 'app', account());
  const board = await connectFakeBoard(page, projectId);
  const codeName = await providerNameOf(page, 'fake');
  const boardName = await providerNameOf(page, 'fake-board');

  await open(projectId);
  await chooseSide(page, 'Repository', REPO_RADIO, code.id);
  await chooseSide(page, 'Board', /dev\/demo-2|demo-2/, board.id);

  await expect(sideBlock(page, 'Repository')).toContainText(codeName);
  await expect(sideBlock(page, 'Repository')).toContainText(REPO);
  await expect(sideBlock(page, 'Board')).toContainText(boardName);
  const project = await readProject(projectId);
  expect(project.codeConnectionId).toBe(code.id);
  expect(project.boardConnectionId).toBe(board.id);
});

test('TC-9.1: an admin picks one fake connection for both the repository and the board', async () => {
  const { page } = w().admin;
  const projectId = await newProject(page, `shared ${randomBytes(3).toString('hex')}`);
  const connection = await connectFake(page, projectId, 'app', account());
  const provider = await providerNameOf(page, 'fake');

  await open(projectId);
  await chooseSide(page, 'Repository', REPO_RADIO, connection.id);
  // The old case's "defaults to" clause went with the setup step removed by #461: the Board picker starts empty.
  await sideBlock(page, 'Board').getByRole('button', { name: 'Choose board', exact: true }).click();
  const board = sidePane(page, 'Board');
  const picker = board.getByRole('combobox', { name: 'Connection', exact: true });
  await expect(picker).toHaveValue('');
  await picker.selectOption(connection.id);
  await pickOption(board, 'Board', REPO_RADIO);
  expect((await saveSidePane(page, 'Board')).status()).toBe(200);
  await expect(board).toHaveCount(0);

  for (const side of ['Repository', 'Board'] as const) {
    await expect(sideBlock(page, side)).toContainText(provider);
    await expect(sideBlock(page, side)).toContainText(REPO);
  }
  const project = await readProject(projectId);
  expect(project.boardConnectionId).toBe(project.codeConnectionId);
});
