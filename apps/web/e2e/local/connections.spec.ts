import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { AgentDto, RepoDto, RuleDto } from '@agentdesk/contracts';
import { z } from 'zod';
import {
  AMPLE_LIMITS,
  API,
  addFakeTicket,
  asPlatformAdmin,
  commentOn,
  connectFake,
  connectFakeBoard,
  createBareProject,
  createOrg,
  createProjectWith,
  finishFakeAuthorize,
  inviteAndSignIn,
  ok,
  openSideMenu,
  seedOrgLimits,
  setRunnerSize,
  waitForStatus,
} from './helpers';

/*
 * Settings > Connections against the stack's fake plugins (`fake`: code and board, three ways to connect; `fake-board`:
 * board only, one form): the Add pane and its plugin choices (BR-1, BR-2, BR-37, BR-38), who may open the page
 * (BR-3, the lower-role cases) and that a saved secret is never shown again (BR-11, TC-11.1; TC-11.2 is in
 * connection-health.spec.ts). See ADR-0105. The tests run in order on one org.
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
  /** Project P1's connection `Fake account 4`; P1 is the project the project admin administers. */
  connectionId: string;
  /** P1, the project that holds `connectionId`. */
  projectId: string;
  /** Project P2 of the same org (the project admin has no grant on it) and its connection `Fake account 5`. */
  otherProjectId: string;
  otherConnectionId: string;
  /** A project of org B, which the org A project admin must not reach. */
  otherOrgProjectId: string;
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
    // Given: project P1 with its own connection and project P2 with another one, so a project-only admin exists.
    const { projectId, code: connection } = await createProjectWith(admin.page, {
      connect: { method: 'app', account: 4 },
      repo: 'dev/demo-2',
    });
    const { projectId: otherProjectId } = await createBareProject(admin.page, { name: `Connections P2 ${tag}` });
    const otherConnection = await connectFake(admin.page, otherProjectId, 'app', 5);
    const member = await join(org.id, 'member', 'member', { type: 'org' });
    const viewer = await join(org.id, 'viewer', 'viewer', { type: 'org' });
    const projectAdmin = await join(org.id, 'padmin', 'admin', { type: 'project', projectIds: [projectId] });
    const otherOrgAdmin = await join(other.id, 'other', 'admin', { type: 'org' });
    const { projectId: otherOrgProjectId } = await createBareProject(otherOrgAdmin.page, {
      name: `Connections B project ${tag}`,
    });
    world = {
      otherOrgProjectId,
      pa,
      slug,
      admin,
      member,
      viewer,
      projectAdmin,
      otherOrgAdmin,
      connectionId: connection.id,
      projectId,
      otherProjectId,
      otherConnectionId: otherConnection.id,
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
  await Promise.all(
    [done.admin, done.member, done.viewer, done.projectAdmin, done.otherOrgAdmin].map((a) =>
      a.ctx.close().catch(() => null),
    ),
  );
  await done.pa.dispose();
});

/** Connections is a project page: the one project of the world holds the connection `Fake account 4`. */
const connectionsUrl = (): string => `/o/${w().slug}/p/${w().projectId}/desk/connections`;
const connected = (page: Page): Locator => page.getByRole('region', { name: 'Connectors list' });
/** The pane beside the list: Add (all steps) or Reconnect. */
const pane = (page: Page): Locator => page.getByRole('complementary');
const addButton = (page: Page): Locator => page.getByRole('button', { name: 'Add connector', exact: true }).first();
const rows = (page: Page, name: string): Locator =>
  connected(page).getByRole('listitem', { name: `${name} connection`, exact: true });

async function openConnections(page: Page): Promise<void> {
  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(addButton(page)).toBeVisible();
}

/** Opens the Add pane on the plugin choices. */
async function openAdd(page: Page): Promise<Locator> {
  await openConnections(page);
  await addButton(page).click();
  await expect(pane(page).getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  return pane(page);
}

/** Opens the Add pane and picks one plugin. */
async function openConnect(page: Page, provider: string): Promise<Locator> {
  const added = await openAdd(page);
  // Click, not check: the pane moves on to the next step at once, so the radio is gone before a check could read it back.
  await added.getByRole('radio', { name: provider, exact: true }).click();
  await expect(added.getByRole('heading', { level: 2 })).toContainText(provider);
  return added;
}

/** Opens the Add pane on a provider, picks the way (when the provider offers several) and presses Continue. */
async function startRedirectConnect(page: Page, provider: string, way: string): Promise<void> {
  const dialog = await openConnect(page, provider);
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

test('TC-1.1: the Add pane has one choice per installed provider with its name and what it offers', async () => {
  const { page } = w().admin;
  const added = await openAdd(page);

  // The choices list the enabled agent plugins (Claude Code, OpenAI Codex, OpenCode) and the installed connector plugins.
  await expect(added.getByRole('radio')).toHaveCount(5);
  await expect(added.getByRole('radio', { name: 'Fake', exact: true })).toBeVisible();
  await expect(added.getByRole('radio', { name: 'Fake Board', exact: true })).toBeVisible();
  // The mark is decorative (a logo, or a monogram without one): the name beside it is what a person reads.
  await expect(added.getByRole('list', { name: 'Capabilities of Fake', exact: true }).getByRole('listitem')).toHaveText(
    ['Repository', 'Board'],
  );
  await expect(
    added.getByRole('list', { name: 'Capabilities of Fake Board', exact: true }).getByRole('listitem'),
  ).toHaveText(['Board']);
});

test('TC-1.2: providers that are not installed have no choice', async () => {
  const { page } = w().admin;
  const added = await openAdd(page);
  await expect(added).not.toContainText(/GitHub|GitLab|Jira|Trello/);
});

test('TC-9.4: connecting a provider by redirect lands back with the banner, the new connection and no pane', async () => {
  const { page } = w().admin;
  await startRedirectConnect(page, 'Fake', 'App install');
  await finishFakeAuthorize(page, 1);

  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(page.getByText('Connected Fake.', { exact: true })).toBeVisible();
  const row = rows(page, 'Fake').filter({ hasText: 'Fake account 1' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Working');
  await expect(pane(page)).toHaveCount(0);
});

test('TC-8.3: connecting by a form with a secret field closes the pane, toasts and lists the connection', async () => {
  const { page } = w().admin;
  const email = `tc22-${tag}@board.test`;
  const form = await openConnect(page, 'Fake Board');
  await fillBoardForm(form, {
    site: BOARD_SITE,
    email,
    apiKey: `fake-secret-${randomBytes(6).toString('hex')}`,
    apiSecret: `fake-secret-${randomBytes(6).toString('hex')}`,
  });
  await form.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(pane(page)).toHaveCount(0);
  await expect(page.getByText('Connected Fake Board.', { exact: true })).toBeVisible();
  const row = rows(page, 'Fake Board').filter({ hasText: email });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Working');
});

test('TC-7.4: an empty required field is named under it, the pane stays with the typed values and nothing is connected', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const before = await rows(page, 'Fake Board').count();
  const form = await openConnect(page, 'Fake Board');
  const email = `tc23-${tag}@board.test`;
  await fillBoardForm(form, { site: BOARD_SITE, email });
  await form.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(form.getByText('Enter the API key.')).toBeVisible();
  await expect(form).toBeVisible();
  await expect(form.getByLabel('Site', { exact: true })).toHaveValue(BOARD_SITE);
  await expect(form.getByLabel('Email', { exact: true })).toHaveValue(email);
  await expect(rows(page, 'Fake Board')).toHaveCount(before);
});

test('TC-15.4: details the provider refuses show the message in the pane, keep the fields and add no row', async () => {
  const { page } = w().admin;
  await openConnections(page);
  const before = await rows(page, 'Fake Board').count();
  const form = await openConnect(page, 'Fake Board');
  const email = `tc24-${tag}@board.test`;
  // The fake provider refuses an API key of `refuse-unknown` without naming a value (`refuse` is "no answer").
  await fillBoardForm(form, { site: BOARD_SITE, email, apiKey: 'refuse-unknown', apiSecret: 'secret' });
  await form.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(form.getByText('Could not connect to Fake Board')).toBeVisible();
  await expect(form.getByText('Fake Board refused the details. Check them and try again.')).toBeVisible();
  await expect(form).toContainText(/Request ID: \S+/);
  await expect(form).toBeVisible();
  await expect(form.getByLabel('Site', { exact: true })).toHaveValue(BOARD_SITE);
  await expect(form.getByLabel('Email', { exact: true })).toHaveValue(email);
  await expect(rows(page, 'Fake Board')).toHaveCount(before);
});

/** The project's own side menu (Connections is a project page, ADR-0105). */
const projectRunsUrl = (projectId: string): string => `/o/${w().slug}/p/${projectId}/runs`;

/**
 * The people who may not open the project's Connections: no tab in the project side menu, "You don't have access",
 * and 403 from the project connection routes, a made-up connection id included (the permission is checked before any
 * id lookup, ADR-0104).
 */
async function expectNoConnectionsAccess(actor: Actor): Promise<void> {
  const { page } = actor;
  await page.goto(projectRunsUrl(w().projectId));
  const menu = await openSideMenu(page);
  await expect(menu.getByRole('link').first()).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveCount(0);

  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Go to projects' }).or(page.getByRole('button', { name: 'Go to projects' })),
  ).toBeVisible();

  await expectProjectConnectionApi(page, w().projectId, randomUUID(), 403);
}

/** The project's connection list and one connection's repositories answer `status` to this person. */
async function expectProjectConnectionApi(
  page: Page,
  projectId: string,
  connectionId: string,
  status: number,
): Promise<void> {
  const list = await page.request.get(`/api/projects/${projectId}/connections`);
  expect(list.status(), await list.text()).toBe(status);
  const repos = await page.request.get(`/api/projects/${projectId}/connections/${connectionId}/repos`);
  expect(repos.status(), await repos.text()).toBe(status);
}

test('TC-3.1: a member has no Connections tab, no page and gets 403 from the API', async () => {
  await expectNoConnectionsAccess(w().member);
});

test('TC-3.2: a viewer gets no page and 403 from the API', async () => {
  const { page } = w().viewer;
  await page.goto(connectionsUrl());
  await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
  await expectProjectConnectionApi(page, w().projectId, randomUUID(), 403);
});

test('TC-3.3: an admin of one project has the Connections tab and the API on that project', async () => {
  const { page } = w().projectAdmin;
  await page.goto(projectRunsUrl(w().projectId));
  const menu = await openSideMenu(page);
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toBeVisible();

  await openConnections(page);
  await expect(rows(page, 'Fake').filter({ hasText: 'Fake account 4' })).toBeVisible();
  await expectProjectConnectionApi(page, w().projectId, w().connectionId, 200);
});

test("TC-3.3: an admin of one project gets 404 for another project's connections and sees nothing of them", async () => {
  const { page } = w().projectAdmin;
  // Out of scope: the permission is project level, so project scope answers (404), never 403 (ADR-0104).
  await expectProjectConnectionApi(page, w().otherProjectId, w().otherConnectionId, 404);
  const list = await page.request.get(`/api/projects/${w().otherProjectId}/connections`);
  expect(await list.text()).not.toContain(w().otherConnectionId);
  const repos = await page.request.get(
    `/api/projects/${w().otherProjectId}/connections/${w().otherConnectionId}/repos`,
  );
  expect(await repos.text()).not.toContain('Fake account 5');

  await page.goto(`/o/${w().slug}/p/${w().otherProjectId}/desk/connections`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toHaveCount(0);
  await expect(page.getByText('Fake account 5')).toHaveCount(0);
});

test("TC-3.4: another org's admin gets 404 for the connection and sees nothing of it", async () => {
  const { page } = w().otherOrgAdmin;
  await expectProjectConnectionApi(page, w().projectId, w().connectionId, 404);
  const repos = await page.request.get(`/api/projects/${w().projectId}/connections/${w().connectionId}/repos`);
  expect(await repos.text()).not.toContain('Fake account 4');
  const list = await page.request.get(`/api/projects/${w().projectId}/connections`);
  expect(await list.text()).not.toContain(w().connectionId);
});

test("TC-3.5: an org admin opens the project's Connections, sees its connections and the Connect buttons", async () => {
  const { page } = w().admin;
  await openConnections(page);
  await expect(rows(page, 'Fake').filter({ hasText: 'Fake account 4' })).toBeVisible();
  await expect(addButton(page)).toBeVisible();
});

test('TC-19.4: a member gets 403 for the connect request on the project', async () => {
  const { page } = w().member;
  const res = await page.request.post(`/api/projects/${w().projectId}/connection-requests`, {
    data: { provider: 'fake', method: 'app' },
  });
  expect(res.status(), await res.text()).toBe(403);
});

test("TC-19.5: the connect request for another org's project, and for a project without a grant, gets 404", async () => {
  const { page } = w().projectAdmin;
  for (const projectId of [w().otherOrgProjectId, w().otherProjectId]) {
    const res = await page.request.post(`/api/projects/${projectId}/connection-requests`, {
      data: { provider: 'fake', method: 'app' },
    });
    expect(res.status(), await res.text()).toBe(404);
  }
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

  const dialog = pane(page);
  await expect(dialog.getByRole('heading', { name: 'Reconnect Fake Board', level: 2 })).toBeVisible();
  await expect(dialog.getByLabel('API key', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('API key', { exact: true })).toHaveValue('');
  await expect(dialog).not.toContainText(secret);

  const res = await page.request.get(`/api/projects/${w().projectId}/connections`);
  const text = await res.text();
  expect(res.status(), text).toBe(200);
  expect(text).not.toContain(secret);
});

test('TC-37.1: a pasted token connects as the app and the row names the way, with no person', async () => {
  const { page } = w().admin;
  const dialog = await openConnect(page, 'Fake');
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
  // Provider user mapping (ADR-0105): the person connect method and OAuth code are removed from every provider.
  const { page } = w().admin;
  const dialog = await openConnect(page, 'Fake');
  await expect(dialog.getByRole('radio', { name: 'App install' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'As a person' })).toHaveCount(0);

  const res = await page.request.post(`/api/projects/${w().projectId}/connection-requests`, {
    data: { provider: 'fake', method: 'person' },
  });
  expect(res.status(), await res.text()).toBe(400);
});

test('TC-37.3: a provider with a single way skips the choice and shows the form', async () => {
  const { page } = w().admin;
  const dialog = await openConnect(page, 'Fake Board');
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

  const list = await page.request.get(`/api/projects/${w().projectId}/connections`);
  const made = z
    .array(z.object({ id: z.string(), accountName: z.string() }))
    .parse(JSON.parse(await list.text()))
    .find((c) => c.accountName === 'Fake account 3');
  expect(made, 'the connection is in the API list').toBeTruthy();
  const repos = await page.request.get(`/api/projects/${w().projectId}/connections/${made?.id ?? ''}/repos`);
  const text = await repos.text();
  expect(repos.status(), text).toBe(200);
  expect(
    z
      .array(RepoDto)
      .parse(JSON.parse(text))
      .map((r) => r.repoPath),
  ).toContain('dev/demo');
});

/*
 * BR-34 (credential broker, step 2): a connection made with the fake code host's "Pasted token" method (a person
 * credential) keeps working and keeps taking tickets. Outside production the personal-token refusal is off, so its runs
 * start too. The production half (runs refused at start, intake untouched) is proved in the worker integration tests.
 */
test.describe('BR-34: a personal-token connection keeps taking tickets', () => {
  let projectId = '';

  test.beforeAll(async () => {
    const { page } = w().admin;
    const made = await createProjectWith(page, {
      connect: { method: 'token' },
      repo: 'dev/demo',
      triggerMode: 'webhook',
    });
    projectId = made.projectId;
    await setRunnerSize(page.request, projectId, { cpuMillicores: 500, memoryMiB: 512 });
    const agent = AgentDto.parse(await ok(await page.request.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
    await ok(
      await page.request.put(`/api/agents/${agent.id}/credential`, {
        data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
      }),
      200,
      'set credential',
    );
    RuleDto.parse(
      await ok(
        await page.request.post(`/api/projects/${projectId}/rules`, {
          data: {
            trigger: { type: 'command', command: 'e2e-run', labelFilter: [], target: 'any' },
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create rule',
      ),
    );
  });

  test('TC-34.1: the pasted-token connection shows as connected and a new ticket still arrives', async () => {
    const { page } = w().admin;
    const number = await addFakeTicket(page, 'issue');
    await page.goto(`/o/${w().slug}/p/${projectId}/desk/connections`);
    const row = rows(page, 'Fake').filter({ hasText: 'Pasted token' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Working');
    // The ticket reaches intake through the connection: the webhook comment is accepted and routed (it holds no command,
    // so the intake records exactly that), neither refused for the connection nor dropped before routing.
    const result = await commentOn(page, projectId, number, 'hello from the pasted-token connection');
    expect(result.outcome, 'the intake accepted the ticket and found no command in it').toBe('ignored_no_command');
  });

  test('TC-34.2: a run on that ticket starts', async () => {
    const { page } = w().admin;
    const number = await addFakeTicket(page, 'pr');
    const result = await commentOn(page, projectId, number, '/e2e-run');
    expect(result.runId, `comment outcome ${result.outcome}`).toBeTruthy();
    await waitForStatus(page, result.runId ?? '', 'idle', 120_000);
    await page.request.post(`/api/runs/${result.runId ?? ''}/cancel`).catch(() => null);
  });
});
