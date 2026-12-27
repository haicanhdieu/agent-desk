import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { setupScriptFixtures } from '../../src/mocks/dto/setup';
import { RUNNERS_SCENARIO_KEY } from '../../src/mocks/msw/handlers';
import type { MockLists } from '../../src/mocks/msw/e2eLists';
import { INVOICER_API, ORG, answerRequest, projectNav, seedLists, seedOnboarding } from './mock';

/*
 * The Runners page (runners spec, ## E2E requirements): navigation and redirect, the list, the General tab, New runner,
 * Duplicate, Delete, the above-maximum states, Make default through General, the setup warning and the role fixtures.
 * Mock env. The drawn runner set is the mock store's seed: Default (the default, 2 cores / 4 GB, 5 spawners), GPU
 * experiments (12 / 48, above the maximum 8 / 32), Large build (4 / 8, spawner r1), Nightly dependency check (size not
 * set, last test failed), Triage (no script) and the long-name runner. The store lives in the page and is seeded on
 * every load, so a Given that is not a fixture is made in the app, and a test goes from one runner to another by
 * clicking its row ("after a reload" is that refetch) and never reloads after a change. Cases of the same rules that
 * run elsewhere: BR-20 to BR-27 and BR-47 (desk-setup*.spec.ts), BR-3 TC-3.4, BR-29 to BR-35, BR-44, BR-46, BR-49 and
 * BR-53 (spawners.spec.ts), BR-37 and BR-50 (run.spec.ts), BR-28 (resources-limits.spec.ts), BR-34 and BR-54
 * (setup.spec.ts). BR-26, BR-41, BR-42 and BR-55 are not e2e; the local cases (TC-13.8, TC-14.5, TC-40.4, TC-40.5) are in
 * e2e/local.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US', viewport: { width: 1440, height: 900 } });

const P1 = INVOICER_API;
const RUNNERS = `/o/${ORG}/p/${P1}/desk/runners`;
const ACME_RUNNERS = `/o/acme/p/${ids.project.invoicerApi}/desk/runners`;
/** The skills of the project: the Spawners page needs them to save a spawner. */
const SKILLS = ['update-wiki', 'code-build', 'code-e2e', 'docs-update'];
/** The spawners on Project default that the cases point at a runner. */
const FOLLOWER_1 = '/code-e2e';
const FOLLOWER_2 = '/docs-update';

const LIMIT = 'This project has 20 runners, the most it can have. Delete one to add another.';
const OVER_MAX_WARNING =
  'Runner size is above the project maximum. New runs on this runner will fail until you lower it.';
const OVER_MAX_FIELD = "Runner size is larger than this project's maximum";
const NAME_REQUIRED = 'Give the runner a name.';
const NAME_LONG = 'Use 64 characters or fewer.';
const DESCRIPTION_LONG = 'Use 200 characters or fewer.';
const taken = (name: string) => `Another runner in this project is called ${name}.`;
const FORBIDDEN = "You don't have access";

// Locators.
const list = (page: Page): Locator => page.getByRole('navigation', { name: 'Runners list' });
const runnerRow = (page: Page, name: string): Locator =>
  list(page)
    .getByRole('listitem')
    .filter({ has: page.locator(`b[title=${JSON.stringify(name)}]`) });
const rowLink = (page: Page, name: string): Locator => runnerRow(page, name).getByRole('link');
const rows = (page: Page): Locator => list(page).getByRole('listitem');
const paneTitle = (page: Page): Locator => page.locator('h2[tabindex="-1"]');
const paneHead = (page: Page): Locator => paneTitle(page).locator('xpath=../..');
const chipIn = (scope: Locator, text: string): Locator =>
  scope.locator('[class*="lbl"]').filter({ hasText: new RegExp(`^${text}$`) });
const tabOf = (page: Page, name: string): Locator => page.getByRole('tab', { name, exact: true });
const nameField = (page: Page): Locator => page.getByLabel('Name', { exact: true });
const descriptionField = (page: Page): Locator => page.getByLabel('Description');
const cpuField = (page: Page): Locator => page.getByLabel('CPU (cores)');
const memoryField = (page: Page): Locator => page.getByLabel('Memory (GB)');
const defaultBox = (page: Page): Locator => page.getByRole('checkbox', { name: 'Use as the project default' });
const saveChanges = (page: Page): Locator => page.getByRole('button', { name: 'Save changes', exact: true });
const runsAtOnce = (page: Page): Locator => page.locator('output');
const useSection = (page: Page): Locator => page.getByRole('region', { name: 'Use', exact: true });
const dialogOf = (page: Page, name: string): Locator => page.getByRole('dialog', { name });
const toastRegion = (page: Page): Locator => page.getByRole('region', { name: 'Notifications' });
const versions = (page: Page): Locator => page.getByRole('list', { name: 'Setup script versions' });
const editor = (page: Page): Locator => page.getByRole('textbox', { name: 'Setup script' });
const vars = (page: Page): Locator => page.getByRole('region', { name: 'Environment variables' });
const secrets = (page: Page): Locator => page.getByRole('region', { name: 'Secrets' });

const COUNTS = /\d+ variables? · \d+ secrets?/;
const countsOf = (text: string): string | undefined => COUNTS.exec(text)?.[0];

/** Opens the Runners page with the Default runner open. */
async function open(page: Page, lists?: MockLists, path = RUNNERS): Promise<void> {
  if (lists) await seedLists(page, lists);
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
  await expect(paneTitle(page)).toHaveText('Default');
}

/** Opens a runner by its row (General tab). */
async function pick(page: Page, name: string): Promise<void> {
  await rowLink(page, name).click();
  await expect(paneTitle(page)).toHaveText(name);
}

/** Goes to another runner and back, so the page shows what the server holds ("after a reload"). */
async function leaveAndReturn(page: Page, away: string, back: string): Promise<void> {
  await pick(page, away);
  await pick(page, back);
}

/** Opens the Runners page from another Desk page by the project menu, without a reload. */
async function toRunnersByMenu(page: Page): Promise<void> {
  await projectNav(page).getByRole('link', { name: 'Runners', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
  await expect(paneTitle(page)).toBeVisible();
}

/** Starts on a Desk page that is not Runners, so the runners list is read first by the page under test. */
async function openElsewhere(page: Page, path: string, lists?: MockLists): Promise<void> {
  await seedLists(page, { skills: SKILLS, ...lists });
  await page.goto(path);
}

/** Makes `count` runners "Extra n" through the API of the page (the mock store lives there), then opens Runners by the menu. */
async function openWithRunners(page: Page, total: number, lists?: MockLists): Promise<void> {
  // The runners list is cached for 30 s (staleTime) once a Desk page reads it, so the clock moves past that after the
  // runners are made and the Runners page reads the list again.
  await page.clock.install({ time: new Date() });
  await openElsewhere(page, `/o/${ORG}/p/${P1}/runs`, lists);
  await expect(projectNav(page)).toBeVisible();
  await page.evaluate(
    async ({ project, count }) => {
      for (let i = 1; i <= count; i++) {
        const res = await fetch(`/api/projects/${project}/runners`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: `Extra ${i}` }),
        });
        if (!res.ok) throw new Error(`create runner ${i}: ${res.status}`);
      }
    },
    { project: P1, count: total - 6 },
  );
  await page.clock.fastForward(31_000);
  await toRunnersByMenu(page);
  await expect(rows(page)).toHaveCount(total);
}

/** Points a spawner on Project default at a runner, on the Spawners page (by the menu), and waits for the save. */
async function pointSpawnerAt(page: Page, spawner: string, runner: string): Promise<void> {
  await projectNav(page)
    .getByRole('link', { name: /^Spawners/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: `Edit spawner ${spawner}`, exact: true }).click();
  const pane = page.getByRole('complementary', { name: /^(New|Edit) spawner$/ });
  await pane
    .getByRole('region', { name: 'Where', exact: true })
    .getByRole('radio', { name: new RegExp(`^${runner}`) })
    .check();
  await pane.getByRole('button', { name: /^Save (spawner|changes)$/ }).click();
  await expect(pane).toHaveCount(0);
}

/** Opens Skills by the project menu: the page that carries the setup warning. */
async function toSkills(page: Page): Promise<void> {
  await projectNav(page).getByRole('link', { name: 'Skills', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Skills', level: 1 })).toBeVisible();
}

/** Saves a new version of the open runner's script ("Save version <n+1>"). */
async function saveScriptVersion(page: Page): Promise<void> {
  await tabOf(page, 'Setup script').click();
  await expect(editor(page)).toBeVisible();
  const next = Number(
    /Save version (\d+)/.exec(await page.getByRole('button', { name: /^Save version \d+$/ }).innerText())?.[1],
  );
  await editor(page).press('Control+End');
  await editor(page).pressSequentially('\necho e2e');
  await page.getByRole('textbox', { name: /Change note/ }).fill('e2e');
  await page.getByRole('button', { name: `Save version ${next}` }).click();
  await expect(versions(page).getByRole('listitem').first()).toContainText(`v${next}`);
}

/** What the setup warning banner says, and its "Open runner" link. */
/** The banner's title in the page body: the side menu's Runners marker repeats the same words for screen readers. */
const warningTitle = (page: Page, title: string): Locator => page.getByRole('main').getByText(title, { exact: true });

/**
 * Answers the runners list with `patch` merged into the runner called `name`, for this test (the service worker answers
 * requests Playwright's `page.route` never sees). Call before the first `page.goto`.
 */
async function patchRunner(page: Page, name: string, patch: Record<string, unknown>): Promise<void> {
  await page.addInitScript(
    ([runner, change]) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'GET' || !/^\/api\/projects\/[^/]+\/runners$/.test(url.pathname)) return res;
        const body = (await res.clone().json()) as { items: Array<Record<string, unknown>> };
        for (const item of body.items) if (item['name'] === runner) Object.assign(item, change);
        return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
      };
    },
    [name, patch] as const,
  );
}

/** A create that names `runner` is answered with the cap 409 (another admin took the 20th slot). */
async function refuseCreateOf(page: Page, runner: string): Promise<void> {
  await page.addInitScript((target) => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (method === 'POST' && /^\/api\/projects\/[^/]+\/runners$/.test(url.pathname)) {
        const text = typeof init?.body === 'string' ? init.body : req ? await req.clone().text() : '';
        if (text.includes(target)) {
          return new Response(
            JSON.stringify({
              type: 'conflict',
              title: 'Too many runners',
              status: 409,
              detail: 'A project can have at most 20 runners',
            }),
            { status: 409, headers: { 'content-type': 'application/problem+json' } },
          );
        }
      }
      return original(input, init);
    };
  }, runner);
}

/** The text of every row of a list region, for comparing two runners' entries. */
const itemsOf = (region: Locator): Promise<string[]> => region.getByRole('listitem').allInnerTexts();

// BR-1: Runners in Configure.
test.describe('BR-1: Runners in Configure', () => {
  test('BR-1: TC-1.1: Configure lists "Runners" and no "Workspace setup"', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${P1}/runs`);
    const menu = projectNav(page);
    await expect(menu.getByText('Configure', { exact: true })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Runners', exact: true })).toBeVisible();
    await expect(menu.getByText('Workspace setup')).toHaveCount(0);
  });

  test('BR-1: TC-1.2: clicking Runners opens /desk/runners with the page title Runners', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${P1}/runs`);
    await projectNav(page).getByRole('link', { name: 'Runners', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${P1}/desk/runners$`));
    await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
  });

  test('BR-1: TC-1.3: opening /desk/runners shows the list with Default first and Default open on General', async ({
    page,
  }) => {
    await open(page);
    await expect(list(page)).toBeVisible();
    await expect(rows(page).first()).toContainText('Default');
    await expect(chipIn(rows(page).first(), 'Default')).toBeVisible();
    await expect(tabOf(page, 'General')).toHaveAttribute('aria-selected', 'true');
  });
});

// BR-2: /desk/setup lands on Runners.
test.describe('BR-2: /desk/setup lands on Runners', () => {
  test('BR-2: TC-2.1: /desk/setup?tab=environment opens Default on its Environment tab', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${P1}/desk/setup?tab=environment`);
    await expect(page).toHaveURL(/\/desk\/runners\?.*tab=environment/);
    await expect(paneTitle(page)).toHaveText('Default');
    await expect(tabOf(page, 'Environment')).toHaveAttribute('aria-selected', 'true');
  });

  for (const [id, query] of [
    ['TC-2.2', ''],
    ['TC-2.3', '?tab=script'],
    ['TC-2.4', '?tab=foo'],
  ] as const) {
    test(`BR-2: ${id}: /desk/setup${query} opens Default on its Setup script tab`, async ({ page }) => {
      await page.goto(`/o/${ORG}/p/${P1}/desk/setup${query}`);
      await expect(page).toHaveURL(/\/desk\/runners(\?|$)/);
      await expect(paneTitle(page)).toHaveText('Default');
      await expect(tabOf(page, 'Setup script')).toHaveAttribute('aria-selected', 'true');
    });
  }
});

// BR-3: an upgraded project has one Default runner (scenario runners-migrated).
test.describe('BR-3: an upgraded project has one Default runner', () => {
  async function openMigrated(page: Page): Promise<void> {
    await page.addInitScript(
      ([key, value]) => {
        sessionStorage.setItem(key, value);
      },
      [RUNNERS_SCENARIO_KEY, 'runners-migrated'] as const,
    );
    await open(page);
  }

  test('BR-3: TC-3.1: Runners lists one row, Default, with its chip, size and counts', async ({ page }) => {
    await openMigrated(page);
    await expect(rows(page)).toHaveCount(1);
    const row = runnerRow(page, 'Default');
    await expect(chipIn(row, 'Default')).toBeVisible();
    await expect(row).toContainText('4 cores · 16 GB');
    await expect(row).toContainText('3 variables · 2 secrets · setup v1');
  });

  test('BR-3: TC-3.2: the Environment tab holds the previous variables and secrets, values masked', async ({
    page,
  }) => {
    await openMigrated(page);
    await tabOf(page, 'Environment').click();
    await expect(vars(page)).toContainText('DB_HOST');
    await expect(vars(page)).toContainText('db.internal.example.com');
    await expect(vars(page)).toContainText('LOG_LEVEL');
    await expect(vars(page)).toContainText('info');
    await expect(vars(page)).toContainText('REGION');
    await expect(vars(page)).toContainText('eu-west-1');
    await expect(secrets(page)).toContainText('NPM_TOKEN');
    await expect(secrets(page)).toContainText('SENTRY_DSN');
    await expect(secrets(page).getByText('••••••••')).toHaveCount(2);
  });

  test('BR-3: TC-3.3: the Setup script tab lists only version 1 and the editor holds its script', async ({ page }) => {
    await openMigrated(page);
    await tabOf(page, 'Setup script').click();
    await expect(versions(page).getByRole('listitem')).toHaveCount(1);
    await expect(versions(page)).toContainText('Restore .NET tools before restore');
    const first = setupScriptFixtures[ids.project.invoicerApi]?.[0];
    await expect(editor(page)).toHaveValue(first?.body ?? '');
  });
});

// BR-4: the content of a row.
test.describe('BR-4: runner row content', () => {
  test('BR-4: TC-4.1: the Default row shows its chip, size, counts that match its tabs, and "Used by 5 spawners"', async ({
    page,
  }) => {
    await open(page);
    const row = runnerRow(page, 'Default');
    await expect(chipIn(row, 'Default')).toBeVisible();
    await expect(row).toContainText('2 cores · 4 GB');
    await expect(row).toContainText('Used by 5 spawners');
    const text = await row.innerText();
    const [, nVars, nSecrets, nVersion] = /(\d+) variables? · (\d+) secrets? · setup v(\d+)/.exec(text) ?? [];
    await tabOf(page, 'Environment').click();
    await expect(vars(page).getByRole('listitem')).toHaveCount(Number(nVars));
    await expect(secrets(page).getByRole('listitem')).toHaveCount(Number(nSecrets));
    await tabOf(page, 'Setup script').click();
    await expect(versions(page).getByRole('listitem').first()).toContainText(`v${nVersion}`);
  });

  test('BR-4: TC-4.2: the Large build row shows its size, "Used by 1 spawner" and no Default chip', async ({
    page,
  }) => {
    await open(page);
    const row = runnerRow(page, 'Large build');
    await expect(row).toContainText('4 cores · 8 GB');
    await expect(row).toContainText('Used by 1 spawner');
    await expect(chipIn(row, 'Default')).toHaveCount(0);
  });

  test('BR-4: TC-4.3: the Nightly dependency check row reads "Not used yet"', async ({ page }) => {
    await open(page);
    await expect(runnerRow(page, 'Nightly dependency check')).toContainText('Not used yet');
  });

  test('BR-4: TC-4.4: the Triage row counts line ends "· no setup script"', async ({ page }) => {
    await open(page);
    await expect(runnerRow(page, 'Triage')).toContainText(/· no setup script/);
  });

  test('BR-4: TC-4.5: no row shows the name of a spawner', async ({ page }) => {
    await open(page);
    for (const spawner of ['code-build', 'code-review']) {
      await expect(list(page).getByText(spawner)).toHaveCount(0);
    }
    await expect(runnerRow(page, 'Large build')).toContainText(/Used by 1 spawner$/);
  });

  test('BR-4: TC-4.6: pointing a Project-default spawner at Triage moves one count from Default to Triage', async ({
    page,
  }) => {
    await openElsewhere(page, `/o/${ORG}/p/${P1}/desk/spawners`);
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await pointSpawnerAt(page, FOLLOWER_1, 'Triage');
    await toRunnersByMenu(page);
    await expect(runnerRow(page, 'Default')).toContainText('Used by 4 spawners');
    await expect(runnerRow(page, 'Triage')).toContainText('Used by 1 spawner');
  });
});

// BR-5: the tabs of a runner.
test.describe('BR-5: runner pane tabs', () => {
  test('BR-5: TC-5.1: Large build opens with General, Environment, Network access and Setup script, General selected', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await expect(page.getByRole('tablist', { name: 'Runner sections' }).getByRole('tab')).toHaveText([
      'General',
      'Environment',
      'Network access',
      'Setup script',
    ]);
    await expect(tabOf(page, 'General')).toHaveAttribute('aria-selected', 'true');
  });

  test('BR-5: TC-5.2: Default opens with the same four tabs', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('tablist', { name: 'Runner sections' }).getByRole('tab')).toHaveText([
      'General',
      'Environment',
      'Network access',
      'Setup script',
    ]);
  });
});

// BR-6 to BR-10: New runner and its validation.
test.describe('BR-6: New runner', () => {
  test('BR-6: TC-6.1: New runner opens a dialog with one Name field, its help, Cancel and Create runner', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox')).toHaveCount(1);
    await expect(dialog.getByLabel('Name', { exact: true })).toBeVisible();
    await expect(dialog).toContainText('Shown under Where on each spawner and on every run it starts.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create runner' })).toBeVisible();
  });

  async function createNightlyBuild(page: Page): Promise<void> {
    await open(page);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('Nightly build');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
  }

  test('BR-6: TC-6.2: Create runner closes the dialog, opens the runner on General, focused, and lists it', async ({
    page,
  }) => {
    await createNightlyBuild(page);
    await expect(dialogOf(page, 'New runner')).toHaveCount(0);
    await expect(paneTitle(page)).toHaveText('Nightly build');
    await expect(paneTitle(page)).toBeFocused();
    await expect(tabOf(page, 'General')).toHaveAttribute('aria-selected', 'true');
    await expect(runnerRow(page, 'Nightly build')).toContainText('Not used yet');
  });

  test('BR-6: TC-6.3: the new runner has the platform default size, no entries and no setup script', async ({
    page,
  }) => {
    await createNightlyBuild(page);
    await expect(paneTitle(page)).toHaveText('Nightly build');
    await expect(cpuField(page)).toHaveValue('1');
    await expect(memoryField(page)).toHaveValue('2');
    await tabOf(page, 'Environment').click();
    await expect(page.getByText('No environment variables yet. Add one to pass a setting to every run.')).toBeVisible();
    await expect(
      page.getByText('No secrets yet. Add one for the tokens and passwords your setup or agent needs.'),
    ).toBeVisible();
    await tabOf(page, 'Setup script').click();
    await expect(
      page.getByText('No setup script: runs on this runner start the agent right after cloning.'),
    ).toBeVisible();
  });

  test('BR-6: TC-6.4: after going to Triage and back, Nightly build is listed with the same size, no entries and no script', async ({
    page,
  }) => {
    await createNightlyBuild(page);
    await expect(paneTitle(page)).toHaveText('Nightly build');
    await leaveAndReturn(page, 'Triage', 'Nightly build');
    await expect(cpuField(page)).toHaveValue('1');
    await expect(memoryField(page)).toHaveValue('2');
    await expect(runnerRow(page, 'Nightly build')).toContainText('0 variables · 0 secrets · no setup script');
  });

  test('BR-6: TC-6.5: Cancel closes the dialog and adds no runner', async ({ page }) => {
    await open(page);
    const before = await rows(page).count();
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('Nightly build');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(runnerRow(page, 'Nightly build')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(before);
  });
});

test.describe('BR-7: name required, at most 64 characters', () => {
  async function tryCreate(page: Page, name: string): Promise<Locator> {
    await open(page);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    return dialog;
  }

  test('BR-7: TC-7.1: an empty name shows "Give the runner a name." and adds nothing', async ({ page }) => {
    const before = 6;
    const dialog = await tryCreate(page, '');
    await expect(dialog.getByText(NAME_REQUIRED)).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(rows(page)).toHaveCount(before);
  });

  test('BR-7: TC-7.2: a name of 3 spaces is trimmed and refused', async ({ page }) => {
    const dialog = await tryCreate(page, '   ');
    await expect(dialog.getByText(NAME_REQUIRED)).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
  });

  test('BR-7: TC-7.3: a name of 65 characters shows "Use 64 characters or fewer." and adds nothing', async ({
    page,
  }) => {
    const dialog = await tryCreate(page, 'a'.repeat(65));
    await expect(dialog.getByText(NAME_LONG)).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
  });

  test('BR-7: TC-7.4: a name of 64 characters opens the runner on General and lists it', async ({ page }) => {
    const name = 'b'.repeat(64);
    await tryCreate(page, name);
    await expect(paneTitle(page)).toHaveText(name);
    await expect(tabOf(page, 'General')).toHaveAttribute('aria-selected', 'true');
    await expect(runnerRow(page, name)).toBeVisible();
  });

  test('BR-7: TC-7.5: the name "x" opens the runner on General and lists it', async ({ page }) => {
    await tryCreate(page, 'x');
    await expect(paneTitle(page)).toHaveText('x');
    await expect(runnerRow(page, 'x')).toBeVisible();
  });

  test('BR-7: TC-7.6: clearing the name of Triage and saving shows the error and saves nothing', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await nameField(page).fill('');
    await saveChanges(page).click();
    await expect(page.getByText(NAME_REQUIRED)).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await leaveAndReturn(page, 'Large build', 'Triage');
    await expect(runnerRow(page, 'Triage')).toBeVisible();
  });

  test('BR-7: TC-7.7: a name of 65 characters on Triage shows the error and saves nothing', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await nameField(page).fill('c'.repeat(65));
    await saveChanges(page).click();
    await expect(page.getByText(NAME_LONG)).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await leaveAndReturn(page, 'Large build', 'Triage');
    await expect(paneTitle(page)).toHaveText('Triage');
  });
});

test.describe('BR-8: name unique in the project, any case', () => {
  test('BR-8: TC-8.1: creating "Large build" shows the taken-name error and keeps one Large build row', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('Large build');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(dialog.getByText(taken('Large build'))).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(runnerRow(page, 'Large build')).toHaveCount(1);
  });

  test('BR-8: TC-8.2: creating "LARGE BUILD" names the stored "Large build" in the error and adds nothing', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('LARGE BUILD');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(dialog.getByText(taken('Large build'))).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
  });

  test('BR-8: TC-8.3: renaming Triage to "Default" shows the taken-name error and saves nothing', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await nameField(page).fill('Default');
    await saveChanges(page).click();
    await expect(page.getByText(taken('Default'))).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await leaveAndReturn(page, 'Large build', 'Triage');
    await expect(paneTitle(page)).toHaveText('Triage');
  });

  test('BR-8: TC-8.4: duplicating Large build under the name "Triage" shows the taken-name error and adds nothing', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    const dialog = dialogOf(page, 'Duplicate Large build');
    await dialog.getByLabel('Name', { exact: true }).fill('Triage');
    await dialog.getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(dialog.getByText(taken('Triage'))).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
  });

  test('BR-8: TC-8.5: renaming Triage to "Triage nightly" saves, toasts and renames the row and the title', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Triage');
    await nameField(page).fill('Triage nightly');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
    await expect(runnerRow(page, 'Triage nightly')).toBeVisible();
    await expect(paneTitle(page)).toHaveText('Triage nightly');
  });
});

test.describe('BR-9: description at most 200 characters', () => {
  test('BR-9: TC-9.1: a description of 201 characters shows the error, no toast, and the old description stays', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Triage');
    await descriptionField(page).fill('d'.repeat(201));
    await saveChanges(page).click();
    await expect(page.getByText(DESCRIPTION_LONG)).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await leaveAndReturn(page, 'Large build', 'Triage');
    await expect(descriptionField(page)).toHaveValue('Light jobs that only read the ticket.');
  });

  test('BR-9: TC-9.2: a description of 200 characters saves and stays', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await descriptionField(page).fill('e'.repeat(200));
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
    await leaveAndReturn(page, 'Large build', 'Triage');
    await expect(descriptionField(page)).toHaveValue('e'.repeat(200));
  });

  test('BR-9: TC-9.3: clearing the description saves', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await descriptionField(page).fill('');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
  });
});

test.describe('BR-10: at most 20 runners', () => {
  test('BR-10: TC-10.1: with 19 runners, New runner still creates the 20th', async ({ page }) => {
    await openWithRunners(page, 19);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('Runner 20');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(paneTitle(page)).toHaveText('Runner 20');
    await expect(rows(page)).toHaveCount(20);
  });

  test('BR-10: TC-10.2: with 20 runners, New runner shows the limit and no Create runner button', async ({ page }) => {
    await openWithRunners(page, 20);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await expect(dialog.getByText(LIMIT)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create runner' })).toHaveCount(0);
  });

  test('BR-10: TC-10.3: with 20 runners, Duplicate shows the limit and no Duplicate runner button', async ({
    page,
  }) => {
    await openWithRunners(page, 20);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    const dialog = dialogOf(page, 'Duplicate Large build');
    await expect(dialog.getByText(LIMIT)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Duplicate runner' })).toHaveCount(0);
  });

  test('BR-10: TC-10.4: a create answered with the cap 409 shows the limit and adds no row', async ({ page }) => {
    await refuseCreateOf(page, 'Late runner');
    await openWithRunners(page, 19);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = dialogOf(page, 'New runner');
    await dialog.getByLabel('Name', { exact: true }).fill('Late runner');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(dialog.getByText(LIMIT)).toBeVisible();
    await expect(runnerRow(page, 'Late runner')).toHaveCount(0);
  });
});

// BR-11 and BR-12: size.
test.describe('BR-11: size within 1 millicore / 1 MiB and the project maximum', () => {
  test('BR-11: TC-11.1: 9 cores on GPU experiments shows the maximum error and the row keeps 12 cores · 48 GB', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'GPU experiments');
    await expect(cpuField(page)).toHaveValue('12');
    await expect(memoryField(page)).toHaveValue('48');
    await cpuField(page).fill('9');
    await saveChanges(page).click();
    await expect(page.getByText(OVER_MAX_FIELD).first()).toBeVisible();
    await expect(cpuField(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Runner saved', { exact: true })).toHaveCount(0);
    await leaveAndReturn(page, 'Large build', 'GPU experiments');
    await expect(runnerRow(page, 'GPU experiments')).toContainText('12 cores · 48 GB');
  });

  test('BR-11: TC-11.2: 33 GB on Large build shows the maximum error and the row keeps 4 cores · 8 GB', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await memoryField(page).fill('33');
    await saveChanges(page).click();
    await expect(page.getByText(OVER_MAX_FIELD)).toBeVisible();
    await expect(memoryField(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Runner saved', { exact: true })).toHaveCount(0);
    await leaveAndReturn(page, 'Triage', 'Large build');
    await expect(runnerRow(page, 'Large build')).toContainText('4 cores · 8 GB');
  });

  test('BR-11: TC-11.3: exactly the maximum, 8 cores and 32 GB, saves', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await cpuField(page).fill('8');
    await memoryField(page).fill('32');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
    await expect(runnerRow(page, 'Large build')).toContainText('8 cores · 32 GB');
  });

  test('BR-11: TC-11.4: 0 cores shows "Enter a size above 0", sends no size request and saves nothing', async ({
    page,
  }) => {
    const sizeRequests: string[] = [];
    page.on('request', (r) => {
      if (/\/api\/runners\/[^/]+\/size$/.test(new URL(r.url()).pathname)) sizeRequests.push(r.url());
    });
    await open(page);
    await pick(page, 'Large build');
    await cpuField(page).fill('0');
    await saveChanges(page).click();
    await expect(page.getByText('Enter a size above 0')).toBeVisible();
    await expect(page.getByText('Runner saved', { exact: true })).toHaveCount(0);
    expect(sizeRequests).toEqual([]);
    await leaveAndReturn(page, 'Triage', 'Large build');
    await expect(runnerRow(page, 'Large build')).toContainText('4 cores · 8 GB');
  });

  test('BR-11: TC-11.5: 0 GB shows "Enter a size above 0" and saves nothing', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await memoryField(page).fill('0');
    await saveChanges(page).click();
    await expect(page.getByText('Enter a size above 0')).toBeVisible();
    await expect(page.getByText('Runner saved', { exact: true })).toHaveCount(0);
    await leaveAndReturn(page, 'Triage', 'Large build');
    await expect(runnerRow(page, 'Large build')).toContainText('4 cores · 8 GB');
  });
});

test.describe('BR-12: above maximum shown', () => {
  test('BR-12: TC-12.1: the GPU experiments row shows the "Above maximum" chip', async ({ page }) => {
    await open(page);
    await expect(chipIn(runnerRow(page, 'GPU experiments'), 'Above maximum')).toBeVisible();
  });

  test('BR-12: TC-12.2: the GPU experiments pane warns and shows the chip beside its title', async ({ page }) => {
    await open(page);
    await pick(page, 'GPU experiments');
    await expect(page.getByText(OVER_MAX_WARNING)).toBeVisible();
    await expect(chipIn(paneHead(page), 'Above maximum')).toBeVisible();
  });

  test('BR-12: TC-12.3: Large build shows no Above maximum chip and no warning', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await expect(chipIn(runnerRow(page, 'Large build'), 'Above maximum')).toHaveCount(0);
    await expect(chipIn(paneHead(page), 'Above maximum')).toHaveCount(0);
    await expect(page.getByText(OVER_MAX_WARNING)).toHaveCount(0);
  });

  test('BR-12: TC-12.4: lowering GPU experiments to 8 cores and 32 GB saves and clears the chip and the warning', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'GPU experiments');
    await cpuField(page).fill('8');
    await memoryField(page).fill('32');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
    await expect(chipIn(runnerRow(page, 'GPU experiments'), 'Above maximum')).toHaveCount(0);
    await expect(chipIn(paneHead(page), 'Above maximum')).toHaveCount(0);
    await expect(page.getByText(OVER_MAX_WARNING)).toHaveCount(0);
  });
});

// BR-13: Duplicate.
test.describe('BR-13: Duplicate', () => {
  test('BR-13: TC-13.1: Duplicate opens "Duplicate Large build" with the name prefilled and the copy note', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    const dialog = dialogOf(page, 'Duplicate Large build');
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Large build copy');
    await expect(dialog).toContainText(
      'Copies its size, network access, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown.',
    );
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Duplicate runner' })).toBeVisible();
  });

  async function duplicateLarge(page: Page): Promise<{ counts: string | undefined }> {
    await open(page);
    const counts = countsOf(await runnerRow(page, 'Large build').innerText());
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dialogOf(page, 'Duplicate Large build').getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(paneTitle(page)).toHaveText('Large build copy');
    return { counts };
  }

  test('BR-13: TC-13.2: Duplicate runner opens "Large build copy" with the same size and counts and setup v1', async ({
    page,
  }) => {
    const { counts } = await duplicateLarge(page);
    const row = runnerRow(page, 'Large build copy');
    await expect(row).toContainText('4 cores · 8 GB');
    expect(countsOf(await row.innerText())).toBe(counts);
    await expect(row).toContainText('setup v1');
  });

  test('BR-13: TC-13.3: the copy has the same variables and secret names, no value shown', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await tabOf(page, 'Environment').click();
    await expect(vars(page)).toBeVisible();
    const sourceVars = await itemsOf(vars(page));
    const sourceSecrets = await itemsOf(secrets(page));
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dialogOf(page, 'Duplicate Large build').getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(paneTitle(page)).toHaveText('Large build copy');
    await tabOf(page, 'Environment').click();
    await expect(vars(page)).toBeVisible();
    expect(await itemsOf(vars(page))).toEqual(sourceVars);
    expect(await itemsOf(secrets(page))).toEqual(sourceSecrets);
    await expect(secrets(page).getByText('••••••••')).toHaveCount(sourceSecrets.length);
  });

  test('BR-13: TC-13.4: the copy has only version 1 noted "Copied from Large build" and Large build\'s script', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await tabOf(page, 'Setup script').click();
    await expect(editor(page)).toBeVisible();
    const script = await editor(page).inputValue();
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dialogOf(page, 'Duplicate Large build').getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(paneTitle(page)).toHaveText('Large build copy');
    await tabOf(page, 'Setup script').click();
    await expect(versions(page).getByRole('listitem')).toHaveCount(1);
    await expect(versions(page)).toContainText('Copied from Large build');
    await expect(editor(page)).toHaveValue(script);
  });

  test('BR-13: TC-13.5: the source Large build is unchanged', async ({ page }) => {
    const { counts } = await duplicateLarge(page);
    await pick(page, 'Large build');
    const row = runnerRow(page, 'Large build');
    await expect(row).toContainText('4 cores · 8 GB');
    expect(countsOf(await row.innerText())).toBe(counts);
    await expect(row).toContainText('setup v2');
    await expect(row).toContainText('Used by 1 spawner');
  });

  test('BR-13: TC-13.6: Cancel adds no runner', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dialogOf(page, 'Duplicate Large build').getByRole('button', { name: 'Cancel' }).click();
    await expect(dialogOf(page, 'Duplicate Large build')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(6);
    await expect(runnerRow(page, 'Large build copy')).toHaveCount(0);
  });

  test('BR-13: TC-13.7: a role with setup:update and without secret:update has no Duplicate', async ({ page }) => {
    await seedOnboarding(page, 'setupNoSecretUpdate');
    await page.goto(ACME_RUNNERS);
    await expect(paneTitle(page)).toHaveText('Default');
    await pick(page, 'Large build');
    await expect(page.getByRole('button', { name: 'Duplicate', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete runner' })).toBeVisible();
  });
});

// BR-14, BR-56, BR-57, BR-58, BR-59, BR-61: Make default through General.
test.describe('BR-14: make default through General', () => {
  async function makeDefault(page: Page, name: string): Promise<void> {
    await pick(page, name);
    await defaultBox(page).check();
    await saveChanges(page).click();
  }

  test('BR-14: TC-14.1: ticking the box on Large build and saving moves the Default chip with no confirm', async ({
    page,
  }) => {
    await open(page);
    await makeDefault(page, 'Large build');
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toBeVisible();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test("BR-14: TC-14.2: exactly one row has the Default chip, Large build's, after going away and back", async ({
    page,
  }) => {
    await open(page);
    await makeDefault(page, 'Large build');
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toBeVisible();
    await leaveAndReturn(page, 'Triage', 'Large build');
    await expect(
      list(page)
        .locator('[class*="lbl"]')
        .filter({ hasText: /^Default$/ }),
    ).toHaveCount(1);
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toBeVisible();
  });

  test('BR-14: TC-14.3: the previous default is unchecked and can be ticked', async ({ page }) => {
    await open(page);
    await makeDefault(page, 'Large build');
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toBeVisible();
    await pick(page, 'Default');
    await expect(defaultBox(page)).not.toBeChecked();
    await expect(defaultBox(page)).toBeEnabled();
  });

  test('BR-14: TC-14.4: saving a description without ticking the box leaves the chip on Default', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await descriptionField(page).fill('Builds');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toHaveCount(0);
  });

  test("BR-56: TC-56.1: Default's box is checked and disabled with the help text", async ({ page }) => {
    await open(page);
    await expect(defaultBox(page)).toBeChecked();
    await expect(defaultBox(page)).toBeDisabled();
    await expect(page.getByText('Make another runner the default to change this.')).toBeVisible();
  });

  test("BR-56: Default's box has the help text as its accessible description", async ({ page }) => {
    await open(page);
    await expect(defaultBox(page)).toHaveAccessibleDescription('Make another runner the default to change this.');
  });

  test("BR-56: TC-56.2: Large build's box is unchecked and enabled, and Save changes is disabled", async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await expect(defaultBox(page)).not.toBeChecked();
    await expect(defaultBox(page)).toBeEnabled();
    await expect(saveChanges(page)).toBeDisabled();
  });

  test('BR-56: TC-56.3: ticking the box enables Save changes', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await expect(saveChanges(page)).toBeEnabled();
  });

  test('BR-57: TC-57.1: making Large build the default toasts "Large build is now the default runner"', async ({
    page,
  }) => {
    await open(page);
    await makeDefault(page, 'Large build');
    await expect(page.getByText('Large build is now the default runner', { exact: true })).toBeVisible();
  });

  test('BR-57: TC-57.2: a description change toasts "Runner saved"', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await descriptionField(page).fill('Builds');
    await saveChanges(page).click();
    await expect(page.getByText('Runner saved', { exact: true })).toBeVisible();
  });

  test('BR-57: TC-57.3: renaming and making default toasts with the name as saved', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await nameField(page).fill('Large builder');
    await defaultBox(page).check();
    await saveChanges(page).click();
    await expect(page.getByText('Large builder is now the default runner', { exact: true })).toBeVisible();
  });

  test('BR-61: TC-61.1: an above-maximum runner made default gets the chip and keeps its warning', async ({ page }) => {
    await open(page);
    await makeDefault(page, 'GPU experiments');
    await expect(chipIn(runnerRow(page, 'GPU experiments'), 'Default')).toBeVisible();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(OVER_MAX_WARNING)).toBeVisible();
    await expect(chipIn(runnerRow(page, 'GPU experiments'), 'Above maximum')).toBeVisible();
  });
});

test.describe('BR-58: partial save of General', () => {
  test('BR-58: TC-58.1: a failed make default shows the problem title, keeps the typed values and leaves the default', async ({
    page,
  }) => {
    await open(page, { fail: [{ route: 'runners.setDefault', times: 1 }] });
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await nameField(page).fill('Large build v2');
    await descriptionField(page).fill('Builds');
    await cpuField(page).fill('3');
    await saveChanges(page).click();
    await expect(page.getByText('Internal server error')).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await expect(nameField(page)).toHaveValue('Large build v2');
    await expect(descriptionField(page)).toHaveValue('Builds');
    await expect(cpuField(page)).toHaveValue('3');
    await expect(defaultBox(page)).toBeChecked();
    await expect(saveChanges(page)).toBeEnabled();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
  });

  test('BR-58: TC-58.2: the saved fields stay after going away and back, and the runner is not the default', async ({
    page,
  }) => {
    await open(page, { fail: [{ route: 'runners.setDefault', times: 1 }] });
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await nameField(page).fill('Large build v2');
    await descriptionField(page).fill('Builds');
    await cpuField(page).fill('3');
    await saveChanges(page).click();
    await expect(page.getByText('Internal server error')).toBeVisible();
    await leaveAndReturn(page, 'Triage', 'Large build v2');
    await expect(nameField(page)).toHaveValue('Large build v2');
    await expect(descriptionField(page)).toHaveValue('Builds');
    await expect(cpuField(page)).toHaveValue('3');
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
    await expect(defaultBox(page)).not.toBeChecked();
  });

  test('BR-58: TC-58.3: a taken name shows the name error, no toast, and the default does not change', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await nameField(page).fill('Triage');
    await saveChanges(page).click();
    await expect(page.getByText(taken('Triage'))).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
    await leaveAndReturn(page, 'Default', 'Large build');
    await expect(nameField(page)).toHaveValue('Large build');
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toHaveCount(0);
  });

  test('BR-58: TC-58.4: a size above the maximum shows the field error and the default does not change', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await cpuField(page).fill('9');
    await saveChanges(page).click();
    await expect(page.getByText(OVER_MAX_FIELD)).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await expect(defaultBox(page)).toBeChecked();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
    await expect(chipIn(runnerRow(page, 'Large build'), 'Default')).toHaveCount(0);
  });

  test('BR-58: TC-58.5: a failed name and description save shows the form banner, keeps the box ticked and the default', async ({
    page,
  }) => {
    await open(page, { fail: [{ route: 'runners.update', times: 1 }] });
    await pick(page, 'Large build');
    await defaultBox(page).check();
    await descriptionField(page).fill('Builds');
    await saveChanges(page).click();
    await expect(page.getByText('Internal server error')).toBeVisible();
    await expect(toastRegion(page).getByRole('status')).toHaveCount(0);
    await expect(defaultBox(page)).toBeChecked();
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
  });
});

test.describe('BR-59: pane header actions', () => {
  for (const [id, name] of [
    ['TC-59.1', 'Large build'],
    ['TC-59.2', 'Default'],
  ] as const) {
    test(`BR-59: ${id}: the ${name} pane header offers Duplicate and Delete runner and no Make default`, async ({
      page,
    }) => {
      await open(page);
      if (name !== 'Default') await pick(page, name);
      await expect(paneHead(page).getByRole('button')).toHaveCount(2);
      await expect(paneHead(page).getByRole('button', { name: 'Duplicate', exact: true })).toBeVisible();
      await expect(paneHead(page).getByRole('button', { name: 'Delete runner' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Make .*default/ })).toHaveCount(0);
    });
  }
});

// BR-15 to BR-18: Delete.
test.describe('BR-15: delete a deletable runner', () => {
  test('BR-15: TC-15.1: Delete runner asks "Delete the runner Triage?" with Keep it and Delete runner', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Triage?');
    await expect(dialog).toContainText(
      'Its variables, secrets and setup script go with it. Runs it started keep its name.',
    );
    await expect(dialog.getByRole('button', { name: 'Keep it' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete runner' })).toBeVisible();
  });

  test('BR-15: TC-15.2: Keep it closes the dialog and keeps Triage open and listed', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    await dialogOf(page, 'Delete the runner Triage?').getByRole('button', { name: 'Keep it' }).click();
    await expect(dialogOf(page, 'Delete the runner Triage?')).toHaveCount(0);
    await expect(runnerRow(page, 'Triage')).toBeVisible();
    await expect(paneTitle(page)).toHaveText('Triage');
  });

  test('BR-15: TC-15.3: Delete runner removes Triage and opens Default; it stays gone', async ({ page }) => {
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    await dialogOf(page, 'Delete the runner Triage?').getByRole('button', { name: 'Delete runner' }).click();
    await expect(runnerRow(page, 'Triage')).toHaveCount(0);
    await expect(paneTitle(page)).toHaveText('Default');
    await leaveAndReturn(page, 'Large build', 'Default');
    await expect(runnerRow(page, 'Triage')).toHaveCount(0);
  });
});

test.describe('BR-16: the default runner cannot be deleted', () => {
  async function openRefusal(page: Page): Promise<Locator> {
    await open(page);
    await page.getByRole('button', { name: 'Delete runner' }).click();
    return dialogOf(page, 'Delete the runner Default?');
  }

  test('BR-16: TC-16.1: the dialog says Default is the default runner and offers only Close', async ({ page }) => {
    const dialog = await openRefusal(page);
    await expect(dialog).toContainText('Default is the default runner');
    await expect(dialog).toContainText('Make another runner the default first, then delete this one.');
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
    await expect(dialog.getByRole('button', { name: 'Delete runner' })).toHaveCount(0);
  });

  test('BR-16: TC-16.2: Close leaves Default listed with its chip', async ({ page }) => {
    const dialog = await openRefusal(page);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(chipIn(runnerRow(page, 'Default'), 'Default')).toBeVisible();
  });
});

test.describe('BR-17: a runner a spawner picks cannot be deleted', () => {
  test("BR-17: TC-17.1: Large build's refusal names the spawner, tells to move it under Where, and offers only Close", async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Large build?');
    await expect(dialog).toContainText('A spawner uses this runner');
    await expect(dialog).toContainText(/code-build.*another runner under Where, then delete this one/);
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
  });

  test('BR-17: TC-17.2: with r1 turned Off the refusal still names it', async ({ page }) => {
    await openElsewhere(page, `/o/${ORG}/p/${P1}/desk/spawners`);
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await page.getByRole('switch', { name: 'Enable spawner /code-build' }).click();
    await expect(page.getByRole('switch', { name: 'Enable spawner /code-build' })).not.toBeChecked();
    await toRunnersByMenu(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Large build?');
    await expect(dialog).toContainText('A spawner uses this runner');
    await expect(dialog).toContainText(/code-build/);
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
  });

  test('BR-17: TC-17.3: Close leaves Large build listed with "Used by 1 spawner"', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Large build?');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(runnerRow(page, 'Large build')).toContainText('Used by 1 spawner');
  });

  test("BR-17: TC-17.4: a 409 at delete time shows the server's title and detail, only Close, and Triage stays", async ({
    page,
  }) => {
    await answerRequest(page, {
      method: 'DELETE',
      path: '^/api/runners/',
      times: 1,
      problem: {
        status: 409,
        title: 'A spawner uses this runner',
        detail: 'Spawner /code-e2e picked it. Move it to another runner first.',
        type: 'conflict',
      },
    });
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Triage?');
    await dialog.getByRole('button', { name: 'Delete runner' }).click();
    await expect(dialog).toContainText('A spawner uses this runner');
    await expect(dialog).toContainText('Spawner /code-e2e picked it. Move it to another runner first.');
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
    await expect(runnerRow(page, 'Triage')).toBeVisible();
  });
});

test.describe('BR-18: a runner with a run still going cannot be deleted', () => {
  test('BR-18: TC-18.1: a runner with a blocking run is refused with "Triage has runs still going"', async ({
    page,
  }) => {
    await patchRunner(page, 'Triage', { usage: { rules: 0, blockingRuns: 1 } });
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Triage?');
    await expect(dialog).toContainText('Triage has runs still going');
    await expect(dialog).toContainText('Wait for them to finish, or stop them, then delete this runner.');
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
  });

  test('BR-18: TC-18.2: a 409 "run still going" at delete time shows the server\'s words, and Triage stays', async ({
    page,
  }) => {
    await answerRequest(page, {
      method: 'DELETE',
      path: '^/api/runners/',
      times: 1,
      problem: {
        status: 409,
        title: 'Triage has runs still going',
        detail: 'Run 71 is running. Finish it first, then delete.',
        type: 'conflict',
      },
    });
    await open(page);
    await pick(page, 'Triage');
    await page.getByRole('button', { name: 'Delete runner' }).click();
    const dialog = dialogOf(page, 'Delete the runner Triage?');
    await dialog.getByRole('button', { name: 'Delete runner' }).click();
    await expect(dialog).toContainText('Triage has runs still going');
    await expect(dialog).toContainText('Run 71 is running. Finish it first, then delete.');
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(runnerRow(page, 'Triage')).toBeVisible();
  });
});

// BR-40: members and viewers.
test.describe('BR-40: members and viewers have no Runners', () => {
  test('BR-40: TC-40.1: a member sees no Runners in the project nav', async ({ page }) => {
    await seedOnboarding(page, 'member');
    await page.goto(`/o/acme/p/${ids.project.invoicerApi}/runs`);
    await expect(projectNav(page)).toBeVisible();
    await expect(projectNav(page).getByRole('link', { name: 'Runners', exact: true })).toHaveCount(0);
  });

  for (const [id, role] of [
    ['TC-40.2', 'member'],
    ['TC-40.3', 'viewer'],
  ] as const) {
    test(`BR-40: ${id}: a ${role} opening /desk/runners sees the Forbidden page and no list`, async ({ page }) => {
      await seedOnboarding(page, role);
      await page.goto(ACME_RUNNERS);
      await expect(page.getByRole('heading', { name: FORBIDDEN })).toBeVisible();
      await expect(list(page)).toHaveCount(0);
    });
  }
});

// BR-43: loading and error.
test.describe('BR-43: Runners page loading and error', () => {
  test('BR-43: TC-43.1: while the list is held back a loading state shows in place of the list', async ({ page }) => {
    await seedLists(page, { hold: [{ route: 'runners.list', ms: 4000 }] });
    await page.goto(RUNNERS);
    await expect(page.locator('[aria-busy="true"]').first()).toBeVisible();
    await expect(list(page)).toHaveCount(0);
    await expect(list(page)).toBeVisible({ timeout: 15_000 });
  });

  test('BR-43: TC-43.2: a failed list shows the problem title, the request ID and Retry', async ({ page }) => {
    await seedLists(page, { fail: [{ route: 'runners.list', times: 3 }] });
    await page.goto(RUNNERS);
    await expect(page.getByText('Internal server error')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Request ID: /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(list(page)).toHaveCount(0);
  });

  test('BR-43: TC-43.3: Retry shows the drawn runners with Default open', async ({ page }) => {
    await seedLists(page, { fail: [{ route: 'runners.list', times: 3 }] });
    await page.goto(RUNNERS);
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(list(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(6);
    await expect(paneTitle(page)).toHaveText('Default');
  });
});

// BR-45: Runs at once per runner.
test.describe('BR-45: Runs at once per runner', () => {
  test('BR-45: TC-45.1: Large build reads 2 runs at once and it cannot be typed in', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await expect(runsAtOnce(page)).toHaveText('2');
    await expect(page.getByRole('textbox', { name: 'Runs at once' })).toHaveCount(0);
  });

  test('BR-45: TC-45.2: typing 2 cores on Large build changes Runs at once to 4', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await cpuField(page).fill('2');
    await expect(runsAtOnce(page)).toHaveText('4');
  });

  test('BR-45: TC-45.3: Default reads 4 runs at once', async ({ page }) => {
    await open(page);
    await expect(runsAtOnce(page)).toHaveText('4');
  });

  test('BR-45: TC-45.4: 1 core and 16 GB reads 2 (the lower of the two)', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await cpuField(page).fill('1');
    await memoryField(page).fill('16');
    await expect(runsAtOnce(page)).toHaveText('2');
  });
});

// BR-48: the setup warning.
test.describe('BR-48: setup warning for runners in use', () => {
  const CHANGED_LARGE = 'The setup script of runner Large build changed since the last passing test';
  const CHANGED_DEFAULT = 'The setup script of runner Default changed since the last passing test';
  const FAILED_NIGHTLY = 'The last setup test of runner Nightly dependency check failed';
  const UNTESTED_GPU = 'The setup script of runner GPU experiments has not passed a test yet';
  const banner = (page: Page) => page.getByRole('link', { name: 'Open runner' });

  test('BR-48: TC-48.1: with only unused runners failing or untested, Skills shows no setup warning', async ({
    page,
  }) => {
    await open(page);
    await toSkills(page);
    await expect(banner(page)).toHaveCount(0);
    for (const title of [FAILED_NIGHTLY, UNTESTED_GPU, CHANGED_LARGE, CHANGED_DEFAULT]) {
      await expect(warningTitle(page, title)).toHaveCount(0);
    }
  });

  test('BR-48: TC-48.2: a new Large build script version raises the changed banner with its words', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await saveScriptVersion(page);
    await toSkills(page);
    await expect(warningTitle(page, CHANGED_LARGE)).toBeVisible();
    await expect(
      page.getByText('Runs on it use the saved script as it is. Test it again to be sure it still works.'),
    ).toBeVisible();
    await expect(banner(page)).toBeVisible();
  });

  test('BR-48: TC-48.3: "Open runner" opens Large build\'s Setup script tab', async ({ page }) => {
    await open(page);
    await pick(page, 'Large build');
    await saveScriptVersion(page);
    await toSkills(page);
    await banner(page).click();
    await expect(paneTitle(page)).toHaveText('Large build');
    await expect(tabOf(page, 'Setup script')).toHaveAttribute('aria-selected', 'true');
  });

  test('BR-48: TC-48.4: a spawner on Nightly dependency check raises the failed banner', async ({ page }) => {
    await openElsewhere(page, `/o/${ORG}/p/${P1}/desk/spawners`);
    await pointSpawnerAt(page, FOLLOWER_1, 'Nightly dependency check');
    await toSkills(page);
    await expect(warningTitle(page, FAILED_NIGHTLY)).toBeVisible();
    await expect(
      page.getByText('Runs on it still start, but setup may fail in them. Open the runner to see the log.'),
    ).toBeVisible();
  });

  test('BR-48: TC-48.5: a spawner on GPU experiments raises the untested banner', async ({ page }) => {
    await openElsewhere(page, `/o/${ORG}/p/${P1}/desk/spawners`);
    await pointSpawnerAt(page, FOLLOWER_1, 'GPU experiments');
    await toSkills(page);
    await expect(warningTitle(page, UNTESTED_GPU)).toBeVisible();
    await expect(
      page.getByText('Runs on it use the saved script as it is. Test it on its Setup script tab to be sure it works.'),
    ).toBeVisible();
  });

  test('BR-48: TC-48.6: with Nightly dependency check and GPU experiments both in use, the banner names GPU experiments', async ({
    page,
  }) => {
    await openElsewhere(page, `/o/${ORG}/p/${P1}/desk/spawners`);
    await pointSpawnerAt(page, FOLLOWER_1, 'Nightly dependency check');
    await pointSpawnerAt(page, FOLLOWER_2, 'GPU experiments');
    await toSkills(page);
    await expect(warningTitle(page, UNTESTED_GPU)).toBeVisible();
    await expect(warningTitle(page, FAILED_NIGHTLY)).toHaveCount(0);
  });

  test('BR-48: TC-48.8: the project menu marks Runners with the warning, once the runner list is loaded', async ({
    page,
  }) => {
    await open(page);
    const runners = page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runners/ });
    await expect(runners).not.toContainText(CHANGED_LARGE);
    await pick(page, 'Large build');
    await saveScriptVersion(page);
    await toSkills(page);
    await expect(runners).toContainText(CHANGED_LARGE);
  });

  test('BR-48: TC-48.7: with Default and Large build both changed, the banner names Default', async ({ page }) => {
    await open(page);
    await saveScriptVersion(page);
    await pick(page, 'Large build');
    await saveScriptVersion(page);
    await toSkills(page);
    await expect(warningTitle(page, CHANGED_DEFAULT)).toBeVisible();
    await expect(warningTitle(page, CHANGED_LARGE)).toHaveCount(0);
  });
});

// BR-51: a failed duplicate creates nothing.
test.describe('BR-51: a failed duplicate creates nothing', () => {
  test('BR-51: TC-51.1: a failed Duplicate runner shows the problem title and Request ID and keeps the name', async ({
    page,
  }) => {
    await open(page, { fail: [{ route: 'runners.create', times: 1 }] });
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    const dialog = dialogOf(page, 'Duplicate Large build');
    await dialog.getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(dialog).toContainText('Internal server error');
    await expect(dialog.getByText(/Request ID: /)).toBeVisible();
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Large build copy');
  });

  test('BR-51: TC-51.2: after Cancel the list has no "Large build copy"', async ({ page }) => {
    await open(page, { fail: [{ route: 'runners.create', times: 1 }] });
    await pick(page, 'Large build');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    const dialog = dialogOf(page, 'Duplicate Large build');
    await dialog.getByRole('button', { name: 'Duplicate runner' }).click();
    await expect(dialog.getByText(/Request ID: /)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(runnerRow(page, 'Large build copy')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(6);
  });
});

// BR-52: General shows the row's use text.
test.describe('BR-52: General shows the use text of the row', () => {
  test('BR-52: TC-52.1: Default\'s Use section reads "Used by 5 spawners"', async ({ page }) => {
    await open(page);
    await expect(useSection(page)).toContainText('Used by 5 spawners');
  });

  test('BR-52: TC-52.2: Large build\'s Use section reads "Used by 1 spawner" and names no spawner', async ({
    page,
  }) => {
    await open(page);
    await pick(page, 'Large build');
    await expect(useSection(page)).toContainText('Used by 1 spawner');
    await expect(page.getByRole('main').getByText(/code-build/)).toHaveCount(0);
  });

  test('BR-52: TC-52.3: Nightly dependency check\'s Use section reads "Not used yet"', async ({ page }) => {
    await open(page);
    await pick(page, 'Nightly dependency check');
    await expect(useSection(page)).toContainText('Not used yet');
  });
});

// BR-60: General read-only without setup:update.
test.describe('BR-60: General is read-only without setup:update', () => {
  test("BR-60: TC-60.1: for a setup reader, Large build's Name and Description are read-only and the box is disabled and unchecked", async ({
    page,
  }) => {
    await seedOnboarding(page, 'setupReader');
    await page.goto(ACME_RUNNERS);
    await expect(paneTitle(page)).toHaveText('Default');
    await pick(page, 'Large build');
    await expect(nameField(page)).not.toBeEditable();
    await expect(descriptionField(page)).not.toBeEditable();
    await expect(defaultBox(page)).toBeDisabled();
    await expect(defaultBox(page)).not.toBeChecked();
  });

  test("BR-60: TC-60.2: for a setup reader, Default's box is checked and disabled", async ({ page }) => {
    await seedOnboarding(page, 'setupReader');
    await page.goto(ACME_RUNNERS);
    await expect(paneTitle(page)).toHaveText('Default');
    await expect(defaultBox(page)).toBeChecked();
    await expect(defaultBox(page)).toBeDisabled();
  });
});

// Roles one right short of a full setup editor: what each one still sees and cannot do.
test.describe('Runners: roles one right short', () => {
  test('without project:update the size is read-only and the rest of General still saves', async ({ page }) => {
    await seedOnboarding(page, 'setupNoProjectUpdate');
    await page.goto(ACME_RUNNERS);
    await expect(paneTitle(page)).toHaveText('Default');
    await pick(page, 'Large build');
    await expect(cpuField(page)).not.toBeEditable();
    await expect(memoryField(page)).not.toBeEditable();
    await expect(nameField(page)).toBeEditable();
    await expect(descriptionField(page)).toBeEditable();
  });

  test('without secret:update the secrets are read-only and variables can still be added', async ({ page }) => {
    await seedOnboarding(page, 'setupNoSecretUpdate');
    await page.goto(`${ACME_RUNNERS}?tab=environment`);
    await expect(paneTitle(page)).toHaveText('Default');
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
    await expect(secrets(page).getByRole('button', { name: 'Add secret' })).toHaveCount(0);
    await expect(page.getByText('You can see these but not change them.')).toHaveCount(1);
  });

  test('a setup reader sees no New runner, Duplicate or Delete runner', async ({ page }) => {
    await seedOnboarding(page, 'setupReaderNoRuleRead');
    await page.goto(ACME_RUNNERS);
    await expect(paneTitle(page)).toHaveText('Default');
    await pick(page, 'Large build');
    await expect(page.getByRole('button', { name: 'New runner' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Duplicate', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete runner' })).toHaveCount(0);
  });
});
