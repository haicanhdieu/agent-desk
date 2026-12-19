import { randomInt } from 'node:crypto';
import { RuleDto, RunListResponse, pageOf } from '@agentdesk/contracts';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  API,
  REPO,
  cancelRun,
  commentOn,
  createAgent,
  mappedAuthorOn,
  ok,
  openAgent,
  postedComments,
  runOf,
  signInAndCreateProject,
} from './helpers';
import { buildCast, disposeCast, type Cast } from './rbac-cast';

/*
 * Local end-to-end for spawners on the real stack and the fake provider (spec 2026-12-17-spawners-design, ## E2E
 * requirements): BR-3 TC-3.1 to TC-3.4, BR-31 TC-31.1 to TC-31.4, BR-32 TC-32.1 and TC-32.2, BR-38 TC-38.1 to TC-38.3.
 * Every case makes its own org, owner and project. A spawner is made through the API, the row and the menu are used
 * through the UI, and a run is started by Run now or by a fake-provider comment, never by a wall-clock firing. The
 * cases that follow another ("As TC-3.1") rebuild their Given in their own project.
 *
 * Open points of the spec this file follows: Q1 (a nameless command spawner shows a name that contains the command),
 * Q9 (TC-31.3 uses the rbac cast, whose org admin D is a second admin with run:create), Q10 (no comment shows on the
 * fake board for the run), Q11 (TC-32.1 presses Run now twice in a row right after the first start) and Q12 (the
 * agent-delete refusal says "spawner" and lists the schedule spawner by name).
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

type RunItem = ReturnType<typeof RunListResponse.parse>['items'][number];

const toCancel: { request: APIRequestContext; runId: string }[] = [];

test.afterEach(async () => {
  for (const { request, runId } of toCancel.splice(0)) {
    await request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  }
});

interface World {
  page: Page;
  handle: string;
  projectId: string;
}

async function newWorld(page: Page): Promise<World> {
  const { handle, projectId } = await signInAndCreateProject(page);
  return { page, handle, projectId };
}

const spawnersUrl = (handle: string, projectId: string): string => `/o/${handle}/p/${projectId}/desk/spawners`;
const runsUrl = (handle: string, projectId: string): string => `/o/${handle}/p/${projectId}/runs`;

/** The skill of a rule the setup made: a spawner of kind skill must name a skill that exists on the repository. */
async function skillOf(request: APIRequestContext, projectId: string): Promise<string> {
  const { items } = pageOf(RuleDto).parse(
    await ok(await request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
  );
  const skill = items.find((r) => r.skillName !== null)?.skillName;
  if (skill) return skill;
  // A project made through the API (the rbac cast) has no setup rule to borrow from: put a skill on it.
  const name = `spawner-e2e-${Math.random().toString(36).slice(2, 8)}`;
  const put = await request.put(`/api/projects/${projectId}/skills/${name}`, {
    data: { body: '---\ndescription: Spawner e2e skill\n---\nDo the task.\n', message: `add ${name}` },
  });
  expect([200, 201], `put skill: ${await put.text()}`).toContain(put.status());
  return name;
}

const WEEKLY = { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' } as const;

/** "Nightly docs": Weekly, Monday 09:00 Asia/Saigon, a skill, the project default agent unless `agentId` is given. */
async function createNightly(
  request: APIRequestContext,
  projectId: string,
  opts: { enabled?: boolean; agentId?: string; name?: string } = {},
): Promise<RuleDto> {
  return RuleDto.parse(
    await ok(
      await request.post(`/api/projects/${projectId}/rules`, {
        data: {
          name: opts.name ?? 'Nightly docs',
          trigger: WEEKLY,
          enabled: opts.enabled ?? true,
          kind: 'skill',
          skillName: await skillOf(request, projectId),
          ...(opts.agentId !== undefined && { agentId: opts.agentId }),
        },
      }),
      201,
      'create scheduled spawner',
    ),
  );
}

/** "update-wiki": By command, posted on an issue labelled docs, Name empty. */
async function createUpdateWiki(request: APIRequestContext, projectId: string): Promise<RuleDto> {
  return RuleDto.parse(
    await ok(
      await request.post(`/api/projects/${projectId}/rules`, {
        data: {
          trigger: { type: 'command', command: 'update-wiki', labelFilter: ['docs'], target: 'issue' },
          enabled: true,
          kind: 'skill',
          skillName: await skillOf(request, projectId),
        },
      }),
      201,
      'create command spawner',
    ),
  );
}

/** A new issue on the fake board with these labels. */
async function issueLabelled(page: Page, labels: string[]): Promise<number> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number, kind: 'issue', title: `e2e issue ${number}`, labels },
    }),
    201,
    'fake ticket',
  );
  return number;
}

async function runsOf(request: APIRequestContext, projectId: string): Promise<RunItem[]> {
  return RunListResponse.parse(await ok(await request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'))
    .items;
}

async function runsOfSpawner(request: APIRequestContext, projectId: string, name: string): Promise<RunItem[]> {
  return (await runsOf(request, projectId)).filter((r) => r.ruleName === name);
}

async function runsOnTicket(request: APIRequestContext, projectId: string, ticketNumber: number): Promise<RunItem[]> {
  const res = await request.get(`/api/projects/${projectId}/runs?ticket=${encodeURIComponent(`#${ticketNumber}`)}`);
  return RunListResponse.parse(await ok(res, 200, 'runs of the ticket')).items;
}

// ---- the Spawners page, as the specs of the mock layer name its parts ----

const rowButton = (page: Page, name: string | RegExp): Locator =>
  page.getByRole('button', {
    name: typeof name === 'string' ? `Edit spawner ${name}` : name,
  });
const rowOf = (page: Page, name: string | RegExp): Locator =>
  rowButton(page, name).locator('xpath=ancestor::div[contains(@class, "ruleRow")][1]');
const moreButton = (page: Page, name: string): Locator =>
  page.getByRole('button', { name: `More actions for ${name}` });
const moreMenu = (page: Page, name: string): Locator => page.getByRole('dialog', { name: `Actions for ${name}` });

async function openSpawners(page: Page, handle: string, projectId: string, search = ''): Promise<void> {
  await page.goto(`${spawnersUrl(handle, projectId)}${search}`);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible({ timeout: 30_000 });
}

/** Run now in the row's More menu. */
async function pressRunNow(page: Page, name: string): Promise<void> {
  await moreButton(page, name).click();
  await moreMenu(page, name).getByRole('button', { name: 'Run now' }).click();
}

const startedToast = (page: Page): Locator => page.getByText('Run started', { exact: true });

// ---- BR-3: an existing routing rule works as a By command spawner ----

test.describe('BR-3: a command spawner starts runs from comments', () => {
  test('TC-3.1: a trusted mapped commenter posts /update-wiki on an issue labelled docs and a run starts', async ({
    page,
  }) => {
    const w = await newWorld(page);
    await createUpdateWiki(page.request, w.projectId);
    const ticket = await issueLabelled(page, ['docs']);

    const comment = await commentOn(page, w.projectId, ticket, '/update-wiki');
    if (comment.runId) toCancel.push({ request: page.request, runId: comment.runId });

    await expect.poll(async () => (await runsOnTicket(page.request, w.projectId, ticket)).length).toBe(1);
    const [run] = await runsOnTicket(page.request, w.projectId, ticket);
    expect(run?.command).toBe('update-wiki');
    expect(run?.ticket, 'the issue is the run ticket').not.toBeNull();

    await page.goto(runsUrl(w.handle, w.projectId));
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    // The ticket's group header row holds the title; the run's own row (under it) holds the command and Triggered by.
    const row = page
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: /^Run / }), hasText: 'update-wiki' });
    await expect(row).toHaveCount(1);
    // Triggered by shows the commenter's provider login: the fake account the signed-in person is mapped to.
    const commenter = await mappedAuthorOn(page.request, w.projectId);
    await expect(row.locator('td[data-label="Triggered by"]')).toContainText(commenter.providerLogin);
  });

  test('TC-3.2: the spawner is listed under By command with the slash icon and its command as its name', async ({
    page,
  }) => {
    const w = await newWorld(page);
    await createUpdateWiki(page.request, w.projectId);

    await openSpawners(page, w.handle, w.projectId);
    await page.getByRole('tab', { name: 'By command', exact: true }).click();
    const row = rowOf(page, /^Edit spawner .*update-wiki$/);
    await expect(row).toBeVisible();
    await expect(row.getByText('By command')).toBeAttached();
    await expect(page.getByRole('tab', { name: 'By command', exact: true })).toHaveAttribute('aria-selected', 'true');
  });

  test('TC-3.3: another command on the same issue starts no run', async ({ page }) => {
    const w = await newWorld(page);
    await createUpdateWiki(page.request, w.projectId);
    const ticket = await issueLabelled(page, ['docs']);

    const comment = await commentOn(page, w.projectId, ticket, '/other-command');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();

    expect(await runsOnTicket(page.request, w.projectId, ticket)).toEqual([]);
    await page.goto(runsUrl(w.handle, w.projectId));
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(page.getByText(`e2e issue ${ticket}`)).toHaveCount(0);
  });

  test('TC-3.4: /update-wiki on an issue that is not labelled docs starts no run', async ({ page }) => {
    const w = await newWorld(page);
    await createUpdateWiki(page.request, w.projectId);
    const ticket = await issueLabelled(page, ['other']);

    const comment = await commentOn(page, w.projectId, ticket, '/update-wiki');
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();

    expect(await runsOnTicket(page.request, w.projectId, ticket)).toEqual([]);
    await page.goto(runsUrl(w.handle, w.projectId));
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(page.getByText(`e2e issue ${ticket}`)).toHaveCount(0);
  });
});

// ---- BR-31: Run now ----

test.describe('BR-31: Run now on a scheduled spawner', () => {
  for (const [tc, enabled] of [
    ['TC-31.1', false],
    ['TC-31.2', true],
  ] as const) {
    test(`${tc}: Run now on "Nightly docs" (${enabled ? 'On' : 'Off'}) starts a run with "Spawned by Nightly docs" and no ticket`, async ({
      page,
    }) => {
      const w = await newWorld(page);
      await createNightly(page.request, w.projectId, { enabled });

      await openSpawners(page, w.handle, w.projectId);
      await pressRunNow(page, 'Nightly docs');
      await expect(startedToast(page)).toBeVisible();

      await expect.poll(async () => (await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).length).toBe(1);
      const [run] = await runsOfSpawner(page.request, w.projectId, 'Nightly docs');
      if (run) toCancel.push({ request: page.request, runId: run.id });
      expect(run?.ticket, 'a Run now run has no ticket').toBeNull();

      await page.goto(runsUrl(w.handle, w.projectId));
      // A ticketless spawner group has a header row and the run's own row (the one with the Run link); both say "Spawned by".
      await expect(
        page
          .getByRole('row')
          .filter({ has: page.getByRole('link', { name: /^Run / }), hasText: 'Spawned by Nightly docs' }),
      ).toHaveCount(1);
    });
  }

  test('TC-31.3: admin B presses Run now on a spawner admin A saved, and the run is B\'s, not "Schedule" and not A\'s', async ({
    browser,
  }) => {
    // The rbac cast: the owner O saves the spawner, the org admin D (a second admin who holds run:create) presses Run now.
    let cast: Cast | undefined;
    try {
      cast = await buildCast(browser);
      const { o, d, slug, p1 } = cast;
      await createNightly(o.api, p1);

      await openSpawners(d.page, slug, p1);
      await pressRunNow(d.page, 'Nightly docs');
      await expect(startedToast(d.page)).toBeVisible();

      await expect.poll(async () => (await runsOfSpawner(d.api, p1, 'Nightly docs')).length).toBe(1);
      const [run] = await runsOfSpawner(d.api, p1, 'Nightly docs');
      expect(run?.ownerUserId, 'the presser owns the run').toBe(d.userId);
      expect(run?.ownerUserId).not.toBe(o.userId);
      expect(run?.triggerSource, 'a person started it, not the schedule').not.toBe('schedule');

      await d.page.goto(`/o/${slug}/p/${p1}/runs/${run?.number ?? ''}`);
      await expect(d.page.getByText('Spawned by', { exact: true }).first()).toBeVisible();
      await expect(d.page.getByText('Schedule ·')).toHaveCount(0);
      // Triggered by names admin B (the presser), from the cast, and not the owner who saved the spawner.
      // The cell ends with the handle (after the avatar initials): match it whole, not as a part of a longer text.
      await expect(
        d.page
          .getByRole('main')
          .getByText(new RegExp(`${d.handle}$`))
          .first(),
      ).toBeVisible();
      await expect(d.page.getByRole('main').getByText(new RegExp(`${o.handle}$`))).toHaveCount(0);
    } finally {
      if (cast) await disposeCast(cast);
    }
  });

  test('TC-31.4: the run page shows "Spawned by Nightly docs" in place of a ticket and no comment is posted for it', async ({
    page,
  }) => {
    const w = await newWorld(page);
    await createNightly(page.request, w.projectId, { enabled: false });
    await openSpawners(page, w.handle, w.projectId);
    await pressRunNow(page, 'Nightly docs');
    await expect(startedToast(page)).toBeVisible();
    await expect.poll(async () => (await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).length).toBe(1);
    const [run] = await runsOfSpawner(page.request, w.projectId, 'Nightly docs');
    const runId = run?.id ?? '';
    toCancel.push({ request: page.request, runId });

    await page.goto(`/o/${w.handle}/p/${w.projectId}/runs/${(await runOf(page, runId)).number}`);
    const main = page.getByRole('main');
    await expect(main.getByText('Spawned by', { exact: true }).first()).toBeVisible();
    await expect(main.getByText('Nightly docs').first()).toBeVisible();
    await expect(main.getByText('Chain on this ticket')).toHaveCount(0);

    const number = (await runOf(page, runId)).number;
    const mentioning = (await postedComments(page)).filter((c) => c.body.includes(`/p/${w.projectId}/runs/${number}`));
    expect(mentioning, 'no comment on any fake ticket for this run').toEqual([]);
  });
});

// ---- BR-32: Run now while a run is active ----

test.describe('BR-32: Run now while a run from the spawner is active', () => {
  test('TC-32.1: a second Run now right after the first is refused and the spawner still has one run', async ({
    page,
  }) => {
    const w = await newWorld(page);
    await createNightly(page.request, w.projectId);
    await openSpawners(page, w.handle, w.projectId);
    await pressRunNow(page, 'Nightly docs');
    await expect(startedToast(page)).toBeVisible();
    await expect.poll(async () => (await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).length).toBe(1);
    const [first] = await runsOfSpawner(page.request, w.projectId, 'Nightly docs');
    toCancel.push({ request: page.request, runId: first?.id ?? '' });

    await pressRunNow(page, 'Nightly docs');
    await expect(page.getByText('A run from this spawner is still going.')).toBeVisible();
    expect(await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).toHaveLength(1);
    await expect(rowButton(page, 'Nightly docs')).toBeVisible();

    // The Runs page still has one run from it.
    await page.goto(runsUrl(w.handle, w.projectId));
    // Count run rows only: the ticketless group header row repeats the "Spawned by" text.
    await expect(
      page
        .getByRole('row')
        .filter({ has: page.getByRole('link', { name: /^Run \d+$/ }) })
        .filter({ hasText: 'Spawned by Nightly docs' }),
    ).toHaveCount(1);
  });

  test('TC-32.2: once that run has reached a final state, Run now starts a second run', async ({ page }) => {
    const w = await newWorld(page);
    await createNightly(page.request, w.projectId);
    await openSpawners(page, w.handle, w.projectId);
    await pressRunNow(page, 'Nightly docs');
    await expect(startedToast(page)).toBeVisible();
    await expect.poll(async () => (await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).length).toBe(1);
    const [first] = await runsOfSpawner(page.request, w.projectId, 'Nightly docs');
    const firstId = first?.id ?? '';
    toCancel.push({ request: page.request, runId: firstId });
    await pressRunNow(page, 'Nightly docs');
    await expect(page.getByText('A run from this spawner is still going.')).toBeVisible();

    // The first run reaches a final state.
    await cancelRun(page, firstId);

    await pressRunNow(page, 'Nightly docs');
    await expect.poll(async () => (await runsOfSpawner(page.request, w.projectId, 'Nightly docs')).length).toBe(2);
    for (const r of await runsOfSpawner(page.request, w.projectId, 'Nightly docs')) {
      toCancel.push({ request: page.request, runId: r.id });
    }
  });
});

// ---- BR-38: deleting an agent a spawner names is refused ----

test.describe('BR-38: an agent a spawner names', () => {
  const rowInAgents = (page: Page, name: string): Locator =>
    page
      .getByRole('region', { name: 'Connectors list' })
      .getByRole('listitem')
      .filter({ has: page.getByText(name, { exact: true }) });
  const deleteDialog = (page: Page, name: string): Locator =>
    page.getByRole('dialog', { name: `Delete agent ${name}?` });

  /** Presses "Delete" in the agent's row menu, then "Delete agent" in the dialog. */
  async function deleteAgentFromRow(page: Page, name: string): Promise<void> {
    await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await deleteDialog(page, name).getByRole('button', { name: 'Delete agent', exact: true }).click();
  }

  test('TC-38.1: deleting "Docs agent", named by the scheduled "Nightly docs", is refused naming that spawner', async ({
    page,
  }) => {
    const w = await newWorld(page);
    const docs = await createAgent(page.request, w.handle, w.projectId, { provider: 'claude', name: 'Docs agent' });
    await createNightly(page.request, w.projectId, { agentId: docs.id });

    await openAgent(page, w.handle, w.projectId);
    await expect(rowInAgents(page, 'Docs agent')).toBeVisible();
    await deleteAgentFromRow(page, 'Docs agent');
    const refusal = deleteDialog(page, 'Docs agent');
    await expect(refusal.getByText(/spawner/i).first()).toBeVisible();
    await expect(refusal.getByText(/Nightly docs/)).toBeVisible();
    await refusal.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(rowInAgents(page, 'Docs agent')).toBeVisible();
  });

  test('TC-38.2: deleting "Docs agent", named by the By command "update-wiki", is refused naming a spawner', async ({
    page,
  }) => {
    const w = await newWorld(page);
    const docs = await createAgent(page.request, w.handle, w.projectId, { provider: 'claude', name: 'Docs agent' });
    await ok(
      await page.request.post(`/api/projects/${w.projectId}/rules`, {
        data: {
          trigger: { type: 'command', command: 'update-wiki', labelFilter: ['docs'], target: 'issue' },
          enabled: true,
          kind: 'skill',
          skillName: await skillOf(page.request, w.projectId),
          agentId: docs.id,
        },
      }),
      201,
      'create command spawner naming the agent',
    );

    await openAgent(page, w.handle, w.projectId);
    await deleteAgentFromRow(page, 'Docs agent');
    const refusal = deleteDialog(page, 'Docs agent');
    await expect(refusal.getByText(/spawner/i).first()).toBeVisible();
    await refusal.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(rowInAgents(page, 'Docs agent')).toBeVisible();
  });

  test('TC-38.3: after "Nightly docs" is deleted on the Spawners page, "Docs agent" can be deleted', async ({
    page,
  }) => {
    const w = await newWorld(page);
    const docs = await createAgent(page.request, w.handle, w.projectId, { provider: 'claude', name: 'Docs agent' });
    await createNightly(page.request, w.projectId, { agentId: docs.id });

    // Step 1: delete the spawner from the More menu and the dialog.
    await openSpawners(page, w.handle, w.projectId);
    await moreButton(page, 'Nightly docs').click();
    await moreMenu(page, 'Nightly docs').getByRole('button', { name: 'Delete' }).click();
    await page
      .getByRole('dialog', { name: 'Delete the spawner Nightly docs?' })
      .getByRole('button', { name: 'Delete spawner' })
      .click();
    await expect(rowButton(page, 'Nightly docs')).toHaveCount(0);

    // Step 2: the agent no longer has a spawner naming it.
    await openAgent(page, w.handle, w.projectId);
    await deleteAgentFromRow(page, 'Docs agent');
    await expect(rowInAgents(page, 'Docs agent')).toHaveCount(0);
  });
});
