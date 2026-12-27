import { createHash, randomBytes } from 'node:crypto';
import { expect, test, type APIResponse, type Page, type Response } from '@playwright/test';
import { z } from 'zod';
import { ConnectionDto, ProjectDto, RuleDto, WebhookConfigurationDto, pageOf } from '@agentdesk/contracts';
import {
  API,
  FAKE_BOARD_SITE,
  configureFakeWebhook,
  createBareProject,
  createProjectWith,
  deleteFakeManagedHook,
  deskAgentUrl,
  fakeBoardExternalId,
  grant,
  ok,
  openAgent,
  openAgentPane,
  openSidePane,
  providerNameOf,
  readAgent,
  readWebhookConfiguration,
  saveSidePane,
  setProjectSides,
  sideBlock,
  sidePane,
  waitForSideRegistration,
  editLimits,
  limitsCard,
  saveLimitsPane,
} from './helpers';
import { REPO_NEW, buildCast, disposeCast, disposeSecondOrg, secondOrg, type Actor, type Cast } from './rbac-cast';
import { pickOption } from '../select';

/*
 * Local end-to-end for the project admin's Desk (ADR-0104: BR-21, BR-22). A is the admin of P1 only
 * (`buildCast`); every case runs in a fresh org. A signs in through their own browser context, makes each change
 * through the Desk screens, and the case reloads the page to see it persisted. What a case adds to the shared fake
 * board (a skill) or switches (P1's trigger mode) the owner restores in a `finally`.
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

let cast: Cast;
/** The cast to dispose: unset until a build succeeded, and again after its disposal, so a failed build never disposes a stale one. */
let built: Cast | undefined;

test.beforeEach(async ({ browser }) => {
  built = undefined;
  built = await buildCast(browser);
  cast = built;
});

test.afterEach(async () => {
  const done = built;
  built = undefined;
  if (done) await disposeCast(done);
});

/** Cleanup that never masks the failure of the test it runs after. */
async function quietly(action: () => Promise<unknown>): Promise<void> {
  await action().catch(() => null);
}

const desk = (page: string): string => `/o/${cast.slug}/p/${cast.p1}/desk/${page}`;

/** Starts waiting for the answer to the next request with `method` whose path matches `path`. */
function answerTo(page: Page, method: string, path: RegExp): Promise<Response> {
  return page.waitForResponse((r) => r.request().method() === method && path.test(new URL(r.url()).pathname));
}

const projectPath = /^\/api\/projects\/[^/]+$/;

test('TC-21.4 A opens P1 Agent & settings and finds no Delete project control', async () => {
  const { a, slug, p1 } = cast;
  const menu = a.page.getByRole('navigation', { name: 'Project menu' });
  // The page is loaded on each destination it offers this person: an absent control is not an unrendered page.
  await openAgent(a.page, slug, p1);
  await expect(a.page.getByRole('button', { name: 'Add connector', exact: true })).toBeVisible();
  await expect(a.page.getByRole('button', { name: 'Delete project' })).toHaveCount(0);
  await menu.getByRole('link', { name: 'Limits', exact: true }).click();
  await expect(a.page.getByRole('button', { name: 'Edit live runs' })).toBeVisible();
  // Capacity is the organization's: a project admin is told whom to ask and gets no link (#718).
  await expect(a.page.getByText('Ask an organization admin to change it.')).toBeVisible();
  await expect(a.page.getByRole('link', { name: 'Change in organization Resources' })).toHaveCount(0);
  await expect(a.page.getByRole('button', { name: 'Delete project' })).toHaveCount(0);
  await expect(a.page.getByText('Delete project')).toHaveCount(0);
  await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
  // The same denial by address: ?tab=danger falls back to Connections, which the menu marks then.
  await a.page.goto(`${deskAgentUrl(slug, p1)}?tab=danger`);
  await expect(a.page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
});

test('TC-57.4 A opens ?tab=danger and lands on Connections with no Danger zone item, and DELETE of P1 answers 403 and P1 stays', async () => {
  const { a, o, slug, p1 } = cast;
  await a.page.goto(`${deskAgentUrl(slug, p1)}?tab=danger`);
  await expect(a.page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const menu = a.page.getByRole('navigation', { name: 'Project menu' });
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
  await expect(a.page.getByRole('button', { name: 'Delete project' })).toHaveCount(0);

  const res = await a.api.delete(`/api/projects/${p1}`);
  expect(res.status(), await res.text()).toBe(403);
  const stays = await o.api.get(`/api/projects/${p1}`);
  expect(stays.status(), 'P1 still exists').toBe(200);
});

test('TC-57.5 O opens P1 Agent & settings and sees four destinations, Danger zone among them', async () => {
  const { o, slug, p1 } = cast;
  await openAgent(o.page, slug, p1);
  const menu = o.page.getByRole('navigation', { name: 'Project menu' });
  for (const name of ['Connections', 'Repository and board', 'Limits', 'Delete project']) {
    await expect(menu.getByRole('link', { name, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('TC-22.1 A edits a spawner on P1, saves it, and the change shows after a reload', async () => {
  const { a } = cast;
  const prompt = `Answer in ${randomBytes(3).toString('hex')} words.`;
  const row = (): ReturnType<Page['getByRole']> => a.page.getByRole('button', { name: 'Edit spawner /rbac-run' });
  const promptBox = (): ReturnType<Page['getByRole']> => a.page.getByRole('textbox', { name: 'Prompt', exact: true });

  await a.page.goto(desk('spawners'));
  await expect(a.page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  await row().click();
  await expect(a.page.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
  await expect(promptBox()).toBeVisible();
  await expect(promptBox()).not.toHaveValue(prompt);
  await promptBox().fill(prompt);
  const saved = answerTo(a.page, 'PATCH', /^\/api\/rules\/[^/]+$/);
  await a.page.getByRole('button', { name: 'Save changes' }).click();
  expect((await saved).status(), 'the spawner save is accepted').toBe(200);
  await expect(a.page.getByRole('heading', { name: 'Edit spawner' })).toHaveCount(0);

  await a.page.goto(desk('spawners'));
  await expect(a.page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  await row().click();
  await expect(a.page.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
  await expect(promptBox()).toHaveValue(prompt);
});

test('TC-22.2 A changes a skill on P1, commits it, and the change shows after a reload', async () => {
  const { a, o, p1 } = cast;
  const skill = `rbac-d-${randomBytes(3).toString('hex')}`;
  const original = `---\nname: ${skill}\ndescription: Project admin Desk check.\n---\n\n# ${skill}\n`;
  const changed = `${original}\nChanged by the project admin.\n`;
  const editor = (): ReturnType<Page['getByRole']> => a.page.getByRole('textbox', { name: 'SKILL.md source' });
  try {
    // Given: a skill on the shared fake board, put by the owner.
    await ok(
      await o.api.put(`/api/projects/${p1}/skills/${skill}`, { data: { body: original, message: `add ${skill}` } }),
      200,
      'skills.put as owner',
    );
    await a.page.goto(`${desk('skills')}?skill=${skill}`);
    await expect(a.page.getByRole('heading', { name: skill, level: 2 })).toBeVisible();
    await expect(editor()).toHaveValue(original);
    await editor().fill(changed);
    const saved = answerTo(a.page, 'PUT', /^\/api\/projects\/[^/]+\/skills\/[^/]+$/);
    await a.page.getByRole('button', { name: 'Submit changes' }).click();
    expect((await saved).status(), 'the skill commit is accepted').toBe(200);

    await a.page.goto(`${desk('skills')}?skill=${skill}`);
    await expect(a.page.getByRole('heading', { name: skill, level: 2 })).toBeVisible();
    await expect(editor()).toHaveValue(changed);
  } finally {
    await quietly(() => o.api.delete(`/api/projects/${p1}/skills/${skill}?message=cleanup`));
  }
});

test('TC-22.3 A changes the setup script of the default runner of P1, saves it, and the change shows after a reload', async () => {
  const { a } = cast;
  const script = `#!/usr/bin/env bash\necho project-admin-${randomBytes(3).toString('hex')}`;
  const editor = (): ReturnType<Page['getByRole']> => a.page.getByRole('textbox', { name: 'Setup script' });

  await a.page.goto(desk('runners?tab=script'));
  await expect(editor()).toBeVisible();
  await expect(editor()).not.toHaveValue(script);
  await editor().fill(script);
  const saved = answerTo(a.page, 'PUT', /^\/api\/runners\/[^/]+\/setup-script$/);
  await a.page.getByRole('button', { name: /^Save version \d+$/ }).click();
  expect((await saved).status(), 'the setup script save is accepted').toBe(200);

  await a.page.goto(desk('runners?tab=script'));
  await expect(editor()).toBeVisible();
  await expect(editor()).toHaveValue(script);
});

test('TC-22.4 A changes the trigger mode of P1 to Polling, and Polling shows after a reload', async () => {
  const { a, o, p1, slug } = cast;
  const shown = (mode: string) => sideBlock(a.page, 'Board').getByText(mode, { exact: true });
  try {
    await openAgent(a.page, slug, p1, 'github');
    await expect(shown('Webhook')).toBeVisible();
    await openSidePane(a.page, 'Board');
    await pickOption(sidePane(a.page, 'Board'), 'Trigger mode', 'Polling');
    expect((await saveSidePane(a.page, 'Board')).status(), 'the trigger mode save is accepted').toBe(200);

    await openAgent(a.page, slug, p1, 'github');
    await expect(shown('Polling every 10 min')).toBeVisible();
  } finally {
    await quietly(() => o.api.patch(`/api/projects/${p1}`, { data: { triggerMode: 'webhook' } }));
  }
});

test('TC-22.5 A changes the concurrency of P1, saves it, and the new value shows after a reload', async () => {
  // Concurrency is no longer typed: P1's "Runs at once" is worked out from the runner size and the project maximum
  // (the cast: maximum 64 cores and 128 GB, runner size 0.5 core and 1 GB), so A changes it through the runner size.
  // The runner size moved from Limits to the Runners page (ADR-0109): the default runner's General tab.
  const { a } = cast;
  const cpu = (): ReturnType<Page['getByLabel']> => a.page.getByLabel('CPU (cores)', { exact: true });
  const runsAtOnce = (): ReturnType<Page['getByLabel']> => a.page.getByLabel('Runs at once', { exact: true });
  await a.page.goto(desk('runners?tab=general'));
  await expect(runsAtOnce()).toHaveText('128');
  await cpu().fill('1');
  await a.page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(a.page.getByText('Runner saved', { exact: true })).toBeVisible();

  await a.page.goto(desk('runners?tab=general'));
  await expect(cpu()).toHaveValue('1');
  await expect(runsAtOnce()).toHaveText('64');
});

test('TC-22.6 A changes the per-ticket limit of P1, saves it, and the new value shows after a reload', async () => {
  const { a, slug, p1 } = cast;
  const field = (): ReturnType<Page['getByLabel']> => a.page.getByRole('textbox', { name: 'Runs per ticket, number' });
  const before = ProjectDto.parse(await ok(await a.api.get(`/api/projects/${p1}`), 200, 'project')).maxRunsPerTicket;
  const next = String(before === 7 ? 8 : 7);
  await openAgent(a.page, slug, p1, 'limits');
  await editLimits(a.page, 'new runs');
  await expect(field()).toHaveValue(String(before));
  await field().fill(next);
  const saved = answerTo(a.page, 'PATCH', projectPath);
  await saveLimitsPane(a.page);
  expect((await saved).status(), 'the limits save is accepted').toBe(200);

  await openAgent(a.page, slug, p1, 'limits');
  await expect(limitsCard(a.page, 'New runs')).toContainText(`At most ${next}`);
});

test('TC-22.7 A changes the agent of P1, saves it, and the change shows after a reload', async () => {
  const { a, slug, p1 } = cast;
  const models = ['opus', 'sonnet', 'haiku'];
  const before = (await readAgent(a.page, p1)).model;
  const next = models.find((m) => m !== before) ?? 'haiku';
  const agentId = (await readAgent(a.page, p1)).id;
  await openAgentPane(a.page, slug, p1, agentId);
  await expect(a.page.getByRole('combobox', { name: 'Default model' })).toHaveValue(before);
  await a.page.getByRole('combobox', { name: 'Default model' }).selectOption({ label: next });
  const saved = answerTo(a.page, 'PATCH', /^\/api\/agents\/[^/]+$/);
  await a.page.getByRole('button', { name: 'Save agent' }).click();
  expect((await saved).status(), 'the agent save is accepted').toBe(200);

  await openAgentPane(a.page, slug, p1, agentId);
  await expect(a.page.getByRole('combobox', { name: 'Default model' })).toHaveValue(next);
});

// ---- Trigger mode per side: who may change it, and where (BR-12, BR-14) ----

const HookList = z.object({ hooks: z.array(z.object({ path: z.string(), url: z.string() })) });
const WEBHOOK = { triggerMode: 'webhook', codeTriggerMode: 'webhook' } as const;

/** The paths the fake provider holds a hook for on one connection (the dev route answers `{ hooks: [...] }`). */
async function hookPaths(who: Actor, externalId: string): Promise<string[]> {
  const res = await who.api.get(`/dev/fake/hooks?externalId=${encodeURIComponent(externalId)}`);
  return HookList.parse(await ok(res, 200, 'fake hooks'))
    .hooks.map((h) => h.path)
    .sort();
}

/**
 * A project on Polling in the cast's org, made by the owner on a connection of its own (a random fake account), so the
 * hooks the fake provider holds for it are this project's alone.
 */
async function pollingProject(c: Cast): Promise<{ id: string; connectionId: string; externalId: string }> {
  // A pasted-token connection delivers webhooks per target (it registers a hook on the provider); an app install
  // delivers at app level and registers none. Its external id is made from the token, so the hooks are this project's alone.
  const token = `fake-secret-${randomBytes(6).toString('hex')}`;
  const { projectId } = await createBareProject(c.o.page);
  const code = ConnectionDto.parse(
    await ok(
      await c.o.page.request.post(`/api/projects/${projectId}/connections`, {
        data: { provider: 'fake', method: 'token', fields: { token } },
      }),
      201,
      'connect fake by token',
    ),
  );
  await setProjectSides(c.o.page, projectId, {
    repository: { connection: code, path: REPO_NEW },
    board: { connection: code, path: REPO_NEW },
  });
  return {
    id: projectId,
    connectionId: code.id,
    externalId: `fake-token-${createHash('sha1').update(token).digest('hex').slice(0, 8)}`,
  };
}

async function expectUntouched(c: Cast, p: { id: string; externalId: string }): Promise<void> {
  const project = ProjectDto.parse(await ok(await c.o.api.get(`/api/projects/${p.id}`), 200, 'project'));
  expect(project.triggerMode, 'the board side is still Polling').toBe('polling');
  expect(project.codeTriggerMode, 'the repository side is still Polling').toBe('polling');
  expect(await hookPaths(c.o, p.externalId), 'no hook was added').toEqual([]);
}

for (const [tc, name, pick] of [
  ['TC-12.1', 'a member', (c: Cast): Actor => c.b],
  ['TC-12.2', 'a viewer', (c: Cast): Actor => c.v],
] as const) {
  test(`${tc} ${name} sends PATCH triggerMode webhook and gets 403, nothing is saved and no hook is added`, async () => {
    const p = await pollingProject(cast);

    const res = await pick(cast).api.patch(`/api/projects/${p.id}`, { data: WEBHOOK });
    expect(res.status(), await res.text()).toBe(403);

    await expectUntouched(cast, p);
  });
}

test('TC-12.3 a member opens the Desk agent tab of P1 and it is not reachable', async () => {
  const { b, slug, p1 } = cast;
  await b.page.goto(deskAgentUrl(slug, p1));
  await expect(b.page.getByText("You don't have access")).toBeVisible({ timeout: 30_000 });
  await expect(sideBlock(b.page, 'Repository')).toHaveCount(0);
  await expect(sideBlock(b.page, 'Board')).toHaveCount(0);
});

test('TC-12.4 a member sees the no-webhook warning on the Projects list and no Switch to polling link', async () => {
  const { o, b, pa, orgId, slug } = cast;
  const email = `rbac-board-${randomBytes(3).toString('hex')}@board.test`;
  // Given: a project whose board is saved as Webhook and whose hook was deleted at the provider.
  const { projectId, board, boardHookId } = await createProjectWith(o.page, {
    repo: REPO_NEW,
    board: {
      path: 'dev/demo-2',
      fields: { email, apiKey: `fake-secret-${randomBytes(6).toString('hex')}` },
    },
    triggerMode: 'webhook',
  });
  await waitForSideRegistration(o.page, projectId, 'board', 'registered');
  // The hook is gone at the provider while the board stays on Webhook (BR-13); the next open of the webhook settings finds it.
  if (boardHookId) await deleteFakeManagedHook(o.page, fakeBoardExternalId(FAKE_BOARD_SITE, email), boardHookId);
  await readWebhookConfiguration(o.page, projectId, board);
  await waitForSideRegistration(o.page, projectId, 'board', 'skipped');
  await grant(pa, orgId, b.userId, 'member', { type: 'project', projectId });
  const project = ProjectDto.parse(await ok(await o.api.get(`/api/projects/${projectId}`), 200, 'project'));
  const providerName = await providerNameOf(o.page, 'fake-board');

  await b.page.goto(`/o/${slug}/projects`);
  // Projects of this org share the name `New project`: the row is found by its link.
  const row = b.page.getByRole('row').filter({ has: b.page.locator(`a[href$="/p/${project.id}/runs"]`) });
  await expect(row).toContainText(new RegExp(`Board: no webhook on ${providerName}`, 'i'));
  await expect(row.getByRole('link', { name: /Switch to polling/ })).toHaveCount(0);
  await expect(row.getByRole('button', { name: /Switch to polling/ })).toHaveCount(0);
});

test('TC-14.1 an admin of P1 only sends PATCH triggerMode webhook for P2 and gets 404, P2 stays Polling', async () => {
  const p2 = await pollingProject(cast);

  const res = await cast.a.api.patch(`/api/projects/${p2.id}`, { data: WEBHOOK });
  expect(res.status(), await res.text()).toBe(404);

  await expectUntouched(cast, p2);
});

test('TC-14.2 a user of another org sends the same PATCH with the id of a project of org A and gets 404', async ({
  browser,
}) => {
  const p2 = await pollingProject(cast);
  const other = await secondOrg(browser, cast.pa);
  try {
    const res = await other.owner.api.patch(`/api/projects/${p2.id}`, { data: WEBHOOK });
    expect(res.status(), await res.text()).toBe(404);
    await expectUntouched(cast, p2);
  } finally {
    await disposeSecondOrg(other);
  }
});

test('TC-14.3 the same admin of P1 sends PATCH triggerMode webhook for their own project and gets 200 with its hook only', async () => {
  const own = await pollingProject(cast);
  await grant(cast.pa, cast.orgId, cast.a.userId, 'admin', { type: 'project', projectId: own.id });
  // Webhook is accepted only on a connection whose webhook is configured (BR-11, ADR-0106).
  await configureFakeWebhook(cast.o.api, own.id, { id: own.connectionId });

  const res = await cast.a.api.patch(`/api/projects/${own.id}`, { data: WEBHOOK });
  expect(res.status(), await res.text()).toBe(200);

  // The change is this project's own and no hook is created for it or for any other path (ADR-0106: a Webhook save
  // calls no provider; the hook is made with Configure webhook).
  expect(ProjectDto.parse(await res.json()).triggerMode).toBe('webhook');
  expect(await hookPaths(cast.o, own.externalId), 'a Webhook save creates no hook').toEqual([]);
});

// ---- Manual webhook configuration: who may save the secret (jira-connector-parity BR-16, ADR-0104) ----

const hookRoute = (projectId: string, connectionId: string): string =>
  `/api/projects/${projectId}/connections/${connectionId}/webhook-configuration`;

/** P1's connection is configured by the cast (its secret is saved): what the owner reads back, to compare after a refused write. */
async function configurationOfP1(c: Cast): Promise<WebhookConfigurationDto> {
  return WebhookConfigurationDto.parse(await ok(await c.o.api.get(hookRoute(c.p1, c.connectionId)), 200, 'P1 webhook'));
}

test('TC-16.4 a member of P1 sends PUT webhook-configuration with a secret and gets 403, the saved secret and ready flag are unchanged', async () => {
  const before = await configurationOfP1(cast);
  expect(before.configured, 'the cast saved a secret').toBe(true);

  const res = await cast.b.api.put(hookRoute(cast.p1, cast.connectionId), {
    data: { secret: `e2e-webhook-secret-${randomBytes(8).toString('hex')}` },
  });
  expect(res.status(), await res.text()).toBe(403);

  const after = await configurationOfP1(cast);
  expect(after.configured, 'still ready').toBe(true);
  expect(after.configuredAt, 'the saved secret was not replaced').toBe(before.configuredAt);
});

test('TC-16.5 a viewer sends PUT and GET on the webhook-configuration route and both answer 403', async () => {
  const before = await configurationOfP1(cast);

  const put = await cast.v.api.put(hookRoute(cast.p1, cast.connectionId), {
    data: { secret: `e2e-webhook-secret-${randomBytes(8).toString('hex')}` },
  });
  expect(put.status(), await put.text()).toBe(403);
  const get = await cast.v.api.get(hookRoute(cast.p1, cast.connectionId));
  expect(get.status(), await get.text()).toBe(403);

  expect((await configurationOfP1(cast)).configuredAt, 'nothing was saved').toBe(before.configuredAt);
});

test('TC-16.6 an admin of another project and an admin of another org get 404 on the first project webhook-configuration route', async ({
  browser,
}) => {
  // The cast has no admin of P2 only, so the case cannot call P1's route as a P2 admin. It checks the same scope rule
  // the other way round: A administers P1 only and asks for P2's own connection (another project of the same org).
  const sameOrg = await cast.a.api.get(hookRoute(cast.p2, cast.connectionIdP2));
  expect(sameOrg.status(), await sameOrg.text()).toBe(404);
  const samePut = await cast.a.api.put(hookRoute(cast.p2, cast.connectionIdP2), {
    data: { secret: `e2e-webhook-secret-${randomBytes(8).toString('hex')}` },
  });
  expect(samePut.status(), await samePut.text()).toBe(404);

  const other = await secondOrg(browser, cast.pa);
  try {
    const res = await other.owner.api.get(hookRoute(cast.p1, cast.connectionId));
    expect(res.status(), await res.text()).toBe(404);
    expect(await res.text(), 'no connection data is returned').not.toContain(cast.connectionId);
  } finally {
    await disposeSecondOrg(other);
  }
});

// ---- Spawners by role (spawners design BR-35; ADR-0104): only an admin or owner has them ----

const projectMenu = (page: Page): ReturnType<Page['getByRole']> =>
  page.getByRole('navigation', { name: 'Project menu' });
const notAllowed = (page: Page): ReturnType<Page['getByRole']> =>
  page.getByRole('heading', { name: "You don't have access" });

/** "Nightly docs": a scheduled spawner of P1 made by the owner; returns its id. */
async function nightlyOnP1(c: Cast): Promise<string> {
  const res = await c.o.api.post(`/api/projects/${c.p1}/rules`, {
    data: {
      name: 'Nightly docs',
      trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
      enabled: true,
      kind: 'prompt',
      prompt: 'Reply with one short sentence.',
    },
  });
  return z.object({ id: z.string() }).parse(await ok(res, 201, 'create scheduled spawner')).id;
}

/** The project's run list shows the project menu with Runs but no Spawners item. */
async function expectNoSpawnersNav(who: Actor): Promise<void> {
  await who.page.goto(`/o/${cast.slug}/p/${cast.p1}/runs`);
  await expect(projectMenu(who.page).getByRole('link', { name: /^Runs/ })).toBeVisible({ timeout: 30_000 });
  await expect(projectMenu(who.page).getByRole('link', { name: 'Spawners', exact: true })).toHaveCount(0);
}

/** The address shows the not-allowed page and none of the page's controls. */
async function expectNotAllowedAt(who: Actor, address: string): Promise<void> {
  await who.page.goto(address);
  await expect(notAllowed(who.page)).toBeVisible({ timeout: 30_000 });
  await expect(who.page.getByRole('button', { name: 'New spawner' })).toHaveCount(0);
  await expect(who.page.getByRole('button', { name: /^Edit spawner / })).toHaveCount(0);
  await expect(who.page.getByRole('button', { name: 'Delete spawner' })).toHaveCount(0);
  await expect(who.page.getByRole('switch')).toHaveCount(0);
  await expect(who.page.getByRole('button', { name: /^More actions for / })).toHaveCount(0);
}

/** The API refuses the person every spawner read and write with 403, and the spawner is as the owner left it. */
async function expectApiRefused(who: Actor, spawnerId: string): Promise<void> {
  const refused = async (res: Promise<APIResponse>, what: string): Promise<void> => {
    const r = await res;
    expect(r.status(), `${what}: ${await r.text()}`).toBe(403);
  };
  await refused(who.api.get(`/api/projects/${cast.p1}/rules?pageSize=100`), 'list');
  await refused(
    who.api.post(`/api/projects/${cast.p1}/rules`, {
      data: {
        name: 'Sneaky',
        trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
        enabled: true,
        kind: 'prompt',
        prompt: 'Reply with one short sentence.',
      },
    }),
    'create',
  );
  await refused(who.api.patch(`/api/rules/${spawnerId}`, { data: { enabled: false } }), 'edit and toggle');
  await refused(who.api.delete(`/api/rules/${spawnerId}`), 'delete');
  await refused(who.api.post(`/api/rules/${spawnerId}/runs`), 'Run now');

  const after = pageOf(RuleDto).parse(
    await ok(await cast.o.api.get(`/api/projects/${cast.p1}/rules?pageSize=100`), 200, 'rules as owner'),
  ).items;
  const nightly = after.find((r) => r.id === spawnerId);
  expect(nightly?.enabled, 'the toggle was refused').toBe(true);
  expect(
    after.some((r) => r.name === 'Sneaky'),
    'the create was refused',
  ).toBe(false);
  const runs = await ok(await cast.o.api.get(`/api/projects/${cast.p1}/runs?pageSize=100`), 200, 'runs as owner');
  expect(JSON.stringify(runs), 'Run now started nothing').not.toContain('Nightly docs');
}

test('TC-35.1 a member opens the project desk and the project nav has no Spawners item', async () => {
  await expectNoSpawnersNav(cast.b);
});

test('TC-35.2 a member opens /desk/spawners and sees the not-allowed page; the API refuses create, edit, toggle, delete and Run now', async () => {
  const id = await nightlyOnP1(cast);
  await expectNotAllowedAt(cast.b, desk('spawners'));
  await expectApiRefused(cast.b, id);
});

test('TC-35.3 a viewer opens the project desk and the project nav has no Spawners item', async () => {
  await expectNoSpawnersNav(cast.v);
});

test('TC-35.4 a viewer opens /desk/spawners and sees the not-allowed page; the API refuses create, edit, toggle, delete and Run now', async () => {
  const id = await nightlyOnP1(cast);
  await expectNotAllowedAt(cast.v, desk('spawners'));
  await expectApiRefused(cast.v, id);
});

test('TC-35.5 a member opens /desk/spawners?spawner=<id> and sees the not-allowed page with no pane', async () => {
  const id = await nightlyOnP1(cast);
  await expectNotAllowedAt(cast.b, `${desk('spawners')}?spawner=${id}`);
  await expect(cast.b.page.getByRole('heading', { name: 'Edit spawner' })).toHaveCount(0);
});

test('TC-35.6 a member opens /desk/rules, lands on /desk/spawners and sees the not-allowed page', async () => {
  await cast.b.page.goto(desk('rules'));
  await expect(cast.b.page).toHaveURL(/\/desk\/spawners/);
  await expect(notAllowed(cast.b.page)).toBeVisible({ timeout: 30_000 });
  await expect(cast.b.page.getByRole('button', { name: 'New spawner' })).toHaveCount(0);
});

test('TC-35.7 a project admin opens the project desk, clicks Spawners and sees the page with New spawner', async () => {
  const { a, slug, p1 } = cast;
  await a.page.goto(`/o/${slug}/p/${p1}/runs`);
  await projectMenu(a.page).getByRole('link', { name: 'Spawners', exact: true }).click();
  await expect(a.page).toHaveURL(/\/desk\/spawners/);
  await expect(a.page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  await expect(a.page.getByRole('button', { name: 'New spawner' })).toBeVisible();
});
