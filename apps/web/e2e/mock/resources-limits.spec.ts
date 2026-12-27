import { expect, test, type Locator, type Page } from '@playwright/test';
import { runnerIds } from '../../src/mocks/dto/runners';
import { projectResourceFixtures } from '../../src/mocks/dto/resources';
import type { ProjectSpaceRole } from '../../src/mocks/msw/projectSpaceScenarios';
import {
  answerJson,
  INVOICER_API,
  ORG,
  nameProjectAndResumeSetup,
  queuedRun,
  queuedRunsOf,
  resourcesOf,
  seedProjectSpace,
  seedTenantAdmin,
} from './mock';

/*
 * The project Limits tab, the runner General tab and the new-project Agent step (ADR-0109:
 * TC-3.1, TC-4.2, TC-5.1, TC-5.2, TC-8.1 to TC-8.4, TC-9.1 to TC-9.5, TC-27.1, TC-27.3), and the runners spec BR-28
 * (Limits has no Runner size). The runner size lives on each runner's General tab since runners: the cases that
 * edited it on Limits (TC-3.1, the runner half of TC-4.2, TC-8.x, TC-9.1 to TC-9.4 and the #499 case) run on Large
 * build's General tab, relabelled with "General tab" in the title and otherwise unchanged.
 *
 * The mock project (invoicer-api, "P1" of the cases) has a Maximum of 8 CPU and 32 GB (src/mocks/dto/resources.ts). A
 * case that states another Maximum (4 CPU and 8 GB) serves it with `answerJson`;
 * the runner size the case starts from is typed in. A save goes to the mock API, and a page load reseeds its store, so
 * "after a reload" is read after leaving the page by the project menu and coming back (client-side navigation).
 */
test.describe.configure({ timeout: 60_000 });

const LIMITS = `/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`;
const GENERAL = (runnerId: string) => `/o/${ORG}/p/${INVOICER_API}/desk/runners?runner=${runnerId}&tab=general`;
const projectResources = '^/api/projects/[^/]+/resources$';

/** Opens the project's Limits tab. */
async function openLimits(page: Page, role?: ProjectSpaceRole): Promise<void> {
  if (role) await seedProjectSpace(page, { role });
  await page.goto(LIMITS);
  await expect(page.getByRole('heading', { level: 1, name: 'Limits', exact: true })).toBeVisible();
}

/** Opens a runner's General tab (Large build unless stated): the runner size fields live here. */
async function open(page: Page, runnerId: string = runnerIds.largeBuild, name = 'Large build'): Promise<void> {
  await page.goto(GENERAL(runnerId));
  await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
  await expect(cpu(page)).toBeVisible();
}

const cpu = (page: Page): Locator => page.getByLabel('CPU (cores)', { exact: true });
const memory = (page: Page): Locator => page.getByLabel('Memory (GB)', { exact: true });
const runsAtOnce = (page: Page): Locator => page.getByRole('status', { name: 'Runs at once', exact: true });
const saveButton = (page: Page): Locator => page.getByRole('button', { name: 'Save changes', exact: true });
const limitsSaved = (page: Page): Locator => page.getByText('Runner saved', { exact: true });
const tooBig = (page: Page): Locator =>
  page.getByText("Runner size is larger than this project's maximum", { exact: true });

/** The Maximum of the project is 4 CPU and 8 GB; the runner size starts at 1 CPU and 2 GB, as the cases state. */
async function openSmall(page: Page): Promise<void> {
  await answerJson(page, [{ path: projectResources, body: resourcesOf([0, 4, 0], [0, 8, 0]) }]);
  await open(page);
  await cpu(page).fill('1');
  await memory(page).fill('2');
}

async function leaveAndReturn(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runs/ }).click();
  await expect(page.getByRole('link', { name: /^Run \d+$/ }).first()).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Project menu' })
    .getByRole('link', { name: /^Runners/ })
    .click();
  await page
    .getByRole('navigation', { name: 'Runners list' })
    .getByRole('link', { name: /^Large build/ })
    .click();
  await expect(cpu(page)).toBeVisible();
}

test.describe('BR-3: a project admin saves the runner size', () => {
  test('TC-3.1: on the runner General tab, the runner size fields are editable, and the saved size shows after leaving and returning', async ({
    page,
  }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await open(page);
    await expect(cpu(page)).toBeEditable();
    await expect(memory(page)).toBeEditable();
    await cpu(page).fill('2');
    await memory(page).fill('4');
    await saveButton(page).click();

    await expect(limitsSaved(page)).toBeVisible();
    await leaveAndReturn(page);
    await expect(cpu(page)).toHaveValue('2');
    await expect(memory(page)).toHaveValue('4');
  });
});

test.describe('BR-4: a project admin cannot edit the project limits', () => {
  test("TC-4.2: the project's Guaranteed and Maximum show with no edit control on Limits", async ({ page }) => {
    await openLimits(page, 'projectAdmin');

    await expect(page.getByRole('heading', { name: 'Capacity', level: 2 })).toBeVisible();
    await expect(page.getByRole('meter').first()).toBeVisible();
    // Guaranteed and Maximum are set at the level above: no field of this page carries those names.
    await expect(page.getByRole('textbox', { name: /Guaranteed|Maximum/ })).toHaveCount(0);
  });

  test('TC-4.2: the runner half: on the runner General tab the runner size is editable and Save changes is offered', async ({
    page,
  }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await open(page);
    await expect(cpu(page)).toBeEditable();
    await expect(memory(page)).toBeEditable();
    await expect(saveButton(page)).toBeVisible();
  });
});

test.describe('BR-5: Limits is for project owners and admins only (#444)', () => {
  for (const role of ['member', 'viewer'] as const) {
    test(`TC-5.${role === 'member' ? 1 : 2}: a ${role} of the project opening the Limits address gets no access and no usage`, async ({
      page,
    }) => {
      await seedProjectSpace(page, { role });
      await page.goto(LIMITS);

      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(page.getByRole('meter')).toHaveCount(0);
      await expect(saveButton(page)).toHaveCount(0);
    });
  }

  test('TC-5.1: a member has no Resources item in the org settings menu', async ({ page }) => {
    await seedTenantAdmin(page, 'member');
    await page.goto(`/o/${ORG}/projects`);

    const menu = page.getByRole('navigation', { name: 'Organization menu' });
    await expect(menu.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Resources', exact: true })).toHaveCount(0);
  });
});

// The mock API checks a save against the fixtures' Maximum of the project (8 CPU and 32 GB), so these cases use it.
test.describe('BR-8: a runner size above the project Maximum', () => {
  test('TC-8.1: on the runner General tab, a CPU above the Maximum shows an inline error, keeps the entry and saves nothing', async ({
    page,
  }) => {
    await open(page);
    await cpu(page).fill('9');
    await saveButton(page).click();

    await expect(tooBig(page)).toBeVisible();
    await expect(cpu(page)).toHaveValue('9');
    await expect(cpu(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(limitsSaved(page)).toHaveCount(0);
  });

  test('TC-8.2: on the runner General tab, a memory above the Maximum shows the same inline error and saves nothing', async ({
    page,
  }) => {
    await open(page);
    await memory(page).fill('33');
    await saveButton(page).click();

    await expect(tooBig(page)).toBeVisible();
    await expect(memory(page)).toHaveValue('33');
    await expect(limitsSaved(page)).toHaveCount(0);
  });

  test('TC-8.3: on the runner General tab, a runner size equal to the Maximum is saved', async ({ page }) => {
    await open(page);
    await cpu(page).fill('8');
    await memory(page).fill('32');
    await saveButton(page).click();

    await expect(limitsSaved(page)).toBeVisible();
  });

  test('TC-8.4: on the runner General tab, a CPU of 0 shows an inline error and saves nothing', async ({ page }) => {
    await open(page);
    await cpu(page).fill('0');
    await saveButton(page).click();

    await expect(cpu(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(limitsSaved(page)).toHaveCount(0);
  });
});

test.describe('BR-9: "Runs at once" is calculated and read-only', () => {
  test('TC-9.1: on the runner General tab, Runs at once shows 4 and cannot be typed into', async ({ page }) => {
    await openSmall(page);

    await expect(runsAtOnce(page)).toHaveText('4');
    await expect(page.getByRole('textbox', { name: 'Runs at once' })).toHaveCount(0);
    // A calculated figure (an <output>), not a field: it has no edit control.
    await expect(page.getByLabel('Runs at once', { exact: true })).toHaveJSProperty('tagName', 'OUTPUT');
  });

  test('TC-9.2: on the runner General tab, a runner CPU of 2 makes Runs at once 2 (CPU-bound)', async ({ page }) => {
    await openSmall(page);
    await cpu(page).fill('2');

    // floor(4 / 2) = 2 and floor(8 / 2) = 4: the lower is 2.
    await expect(runsAtOnce(page)).toHaveText('2');
  });

  test('TC-9.3: on the runner General tab, a runner memory of 3 GB makes Runs at once 2 (RAM-bound)', async ({
    page,
  }) => {
    await openSmall(page);
    await memory(page).fill('3');
    await cpu(page).fill('1');

    // floor(4 / 1) = 4 and floor(8 / 3) = 2.
    await expect(runsAtOnce(page)).toHaveText('2');
  });

  test('TC-9.4: on the runner General tab, a project with no limits shows Runs at once 0 with the hint "No limits set yet."', async ({
    page,
  }) => {
    await answerJson(page, [{ path: projectResources, body: projectResourceFixtures.empty }]);
    await open(page);

    await expect(runsAtOnce(page)).toHaveText('0');
    await expect(page.getByText('No limits set yet.', { exact: true })).toBeVisible();
  });

  test('TC-9.5: the new-project Agent step has no max-concurrent input, but the runner size and a read-only Runs at once', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('link', { name: 'New project' }).click();
    await nameProjectAndResumeSetup(page);
    await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();

    await page.getByRole('radio', { name: 'Claude Code' }).check();

    await expect(page.getByLabel(/concurrent/i)).toHaveCount(0);
    await expect(cpu(page)).toBeVisible();
    await expect(cpu(page)).not.toHaveValue('');
    await expect(memory(page)).toBeVisible();
    await expect(memory(page)).not.toHaveValue('');
    await expect(runsAtOnce(page)).toBeVisible();
    await expect(page.getByLabel('Runs at once', { exact: true })).toHaveJSProperty('tagName', 'OUTPUT');
  });
});

test.describe('a runner with no saved size shows the platform default (#499)', () => {
  test('with no saved runner size the runner General tab and the new-project Agent step show the platform default (#499)', async ({
    page,
  }) => {
    // Every project the API sends has no runner size saved and a platform default of 2 CPU and 4 GB: not the old
    // fixed 1 CPU and 2 GB. The new project's id is not known beforehand, so its create, list and read answers are
    // patched as they come back from the mock API.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      const platformDefault = { cpuMillicores: 2000, memoryMiB: 4096 };
      const unsave = (value: unknown): unknown => {
        if (typeof value !== 'object' || value === null) return value;
        if ('items' in value && Array.isArray(value.items)) return { ...value, items: value.items.map(unsave) };
        if ('defaultRunnerSize' in value) return { ...value, runnerSize: null, defaultRunnerSize: platformDefault };
        // A runner with no saved size shows the platform default as its effective size.
        if ('effectiveSize' in value && 'size' in value && value.size === null)
          return { ...value, effectiveSize: platformDefault };
        return value;
      };
      window.fetch = async (input, init) => {
        const res = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (!/^\/api\/(projects(\/[0-9a-f-]{36}(\/runners)?)?|runners\/[0-9a-f-]{36})$/.test(url.pathname) || !res.ok)
          return res;
        return new Response(JSON.stringify(unsave(await res.json())), { status: res.status, headers: res.headers });
      };
    });
    await open(page, runnerIds.nightly, 'Nightly dependency check');

    await expect(cpu(page)).toHaveValue('2');
    await expect(memory(page)).toHaveValue('4');

    // A new project has no saved size either: its Agent step shows the platform default its GET reports (2 CPU, 4 GB,
    // not the old fixed 1 CPU and 2 GB).
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('link', { name: 'New project' }).click();
    await nameProjectAndResumeSetup(page);
    await page.getByRole('radio', { name: 'Claude Code' }).check();

    await expect(cpu(page)).toHaveValue('2');
    await expect(memory(page)).toHaveValue('4');
  });
});

test.describe('BR-27: a project without limits uses the org Maximum', () => {
  test('TC-27.1: with the org Maximum at 8 CPU and 32 GB, the project shows Guaranteed 0 and that Maximum', async ({
    page,
  }) => {
    // The project has no limits of its own: the API answers 0 guaranteed and the org's Maximum.
    await answerJson(page, [{ path: projectResources, body: resourcesOf([0, 8, 0], [0, 32, 0]) }]);
    // The project's capacity (Guaranteed and Maximum) is on Limits; the runner's own size is on its General tab.
    await openLimits(page);

    const cpuBar = page.getByRole('meter', { name: /^CPU:/ }).first();
    await expect(cpuBar).toHaveAccessibleName(
      'CPU: 0 of 8 cores running now, 0 cores borrowed, 8 cores available, 0 cores guaranteed',
    );
    await expect(cpuBar).toHaveAttribute('aria-valuemax', '8');
    await expect(cpuBar.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 0%/);
    const memoryBar = page.getByRole('meter', { name: /^Memory:/ }).first();
    await expect(memoryBar).toHaveAttribute('aria-valuemax', '32');
    await expect(memoryBar.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 0%/);
    const card = page.getByRole('region', { name: 'Capacity', exact: true });
    await expect(card).toContainText('0 of 8 CPU');
    await expect(card).toContainText('0 of 32 GB');
  });

  test('TC-27.3: with the org at 0 and 0, the project shows a Maximum of 0 and its runs show "Blocked: no capacity allocated to this project"', async ({
    page,
  }) => {
    await answerJson(page, [
      { path: projectResources, body: projectResourceFixtures.empty },
      ...queuedRunsOf([queuedRun(201, 'no_allocation_project', 1)]),
    ]);
    // The project's capacity (Guaranteed and Maximum) is on Limits; the runner's own size is on its General tab.
    await openLimits(page);

    await expect(page.getByText('0 of 0 CPU', { exact: true })).toBeVisible();
    await expect(
      page.getByText('No limits set yet. Runs wait until an organization admin sets a maximum.', { exact: true }),
    ).toBeVisible();

    await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runs/ }).click();
    await expect(page.getByText('Blocked: no capacity allocated to this project').first()).toBeVisible();
  });
});

test.describe('BR-28: Limits has no Runner size (runners spec)', () => {
  test('BR-28: TC-28.1: Limits shows the run cards and Capacity, with no Runner size section and no CPU (cores) field', async ({
    page,
  }) => {
    await openLimits(page, 'projectAdmin');

    await expect(page.getByRole('heading', { name: 'Capacity', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Live runs', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Runner size' })).toHaveCount(0);
    await expect(page.getByText('Runner size', { exact: true })).toHaveCount(0);
    await expect(cpu(page)).toHaveCount(0);
  });
});
