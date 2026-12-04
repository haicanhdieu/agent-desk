import { expect, test, type Locator, type Page } from '@playwright/test';
import { orgResourceFixtures, projectAllocationFixtures } from '../../src/mocks/dto/resources';
import type { TenantAdminScenario } from '../../src/mocks/msw/tenantAdminScenarios';
import { answerJson, answerRequest, cores, gb, ORG, resourcesOf, seedTenantAdmin } from './mock';

/*
 * The org Resources tab (spec 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements": TC-2.1 to
 * TC-2.3, TC-4.1, TC-5.3, TC-6.1 to TC-6.3, TC-7.1 to TC-7.3, TC-29.1 to TC-29.3, TC-29.9).
 *
 * The mock store (src/mocks/dto/resources.ts) holds the org (16 CPU and 64 GB guaranteed, 24 CPU and 96 GB maximum) and
 * four projects: invoicer-api, invoicer-web, docs-site with limits and billing-jobs at 0 and 0, the project "P1" of the
 * cases that has no limits yet. A save is kept in memory, but a page load reseeds the store, so "after a reload" is read
 * after leaving the page by the org menu and coming back (client-side navigation). A case that needs other figures than
 * the fixtures (an org maximum of 8 CPU) states them with `answerJson`; the cases that save use the fixtures.
 */
test.describe.configure({ timeout: 60_000 });

const RESOURCES = `/o/${ORG}/settings/resources`;
const CPU = 'CPU (cores)';
const MEM = 'Memory (GB)';
const SAVED = 'Project limits saved';

async function open(page: Page, scenario: TenantAdminScenario = 'twoOwners'): Promise<void> {
  await seedTenantAdmin(page, scenario);
  await page.goto(RESOURCES);
}

async function opened(page: Page, scenario: TenantAdminScenario = 'twoOwners'): Promise<void> {
  await open(page, scenario);
  await expect(page.getByRole('heading', { name: 'Resources', level: 1 })).toBeVisible();
  await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toBeVisible();
}

const field = (page: Page, project: string, kind: 'Guaranteed' | 'Maximum', dim: typeof CPU | typeof MEM): Locator =>
  page.getByRole('slider', { name: `${project} ${kind} ${dim}`, exact: true });

/** Moves a handle to a value (cores or GB) the way a person would: focus it, then set the position. */
async function setTo(handle: Locator, units: number): Promise<void> {
  await handle.fill(String(units));
}
const save = (page: Page): Locator => page.getByRole('button', { name: 'Save changes', exact: true });
const orgMenu = (page: Page): Locator => page.getByRole('navigation', { name: 'Organization menu' });

/** Leaves the page by the org menu and comes back: what the server holds is read again. */
async function leaveAndReturn(page: Page): Promise<void> {
  await orgMenu(page).getByRole('link', { name: 'Members', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Members', level: 1 })).toBeVisible();
  await orgMenu(page).getByRole('link', { name: 'Resources', exact: true }).click();
  await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toBeVisible();
}

const [apiRow, webRow] = projectAllocationFixtures.rows;
if (!apiRow || !webRow) throw new Error('the project allocation fixtures changed');

/** A project row with limits as cores and GB, nothing running. */
function projectOf(source: typeof apiRow, cpu: [number, number], memory: [number, number]) {
  return {
    ...source,
    limits: {
      cpu: { guaranteed: cores(cpu[0]), maximum: cores(cpu[1]) },
      memory: { guaranteed: gb(memory[0]), maximum: gb(memory[1]) },
    },
    figures: { reserved: { cpu: 0, memory: 0 }, borrowed: { cpu: 0, memory: 0 } },
  };
}

const orgList = '^/api/orgs/[^/]+/resource-allocations$';
const orgFigures = '^/api/orgs/[^/]+/resources$';

test.describe('BR-2: an org admin or owner saves project limits', () => {
  test('TC-2.1: an org admin saves a project row with no review step, and the row shows it after leaving and returning', async ({
    page,
  }) => {
    await opened(page, 'admin');
    // Maximum first: Guaranteed cannot pass it.
    await setTo(field(page, 'billing-jobs', 'Maximum', CPU), cores(6));
    await setTo(field(page, 'billing-jobs', 'Maximum', MEM), gb(24));
    await setTo(field(page, 'billing-jobs', 'Guaranteed', CPU), cores(2));
    await setTo(field(page, 'billing-jobs', 'Guaranteed', MEM), gb(8));
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(field(page, 'billing-jobs', 'Guaranteed', CPU)).toHaveValue(String(cores(2)));
    await expect(field(page, 'billing-jobs', 'Guaranteed', MEM)).toHaveValue(String(gb(8)));
    await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toHaveValue(String(cores(6)));
    await expect(field(page, 'billing-jobs', 'Maximum', MEM)).toHaveValue(String(gb(24)));
  });

  test('TC-2.2: an org owner saves a project row the same way', async ({ page }) => {
    await opened(page, 'twoOwners');
    await setTo(field(page, 'billing-jobs', 'Maximum', CPU), cores(4));
    await setTo(field(page, 'billing-jobs', 'Maximum', MEM), gb(16));
    await setTo(field(page, 'billing-jobs', 'Guaranteed', CPU), cores(1));
    await setTo(field(page, 'billing-jobs', 'Guaranteed', MEM), gb(4));
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
    await leaveAndReturn(page);
    await expect(field(page, 'billing-jobs', 'Guaranteed', CPU)).toHaveValue(String(cores(1)));
    await expect(field(page, 'billing-jobs', 'Maximum', MEM)).toHaveValue(String(gb(16)));
  });

  test('TC-2.3: an org at 0 and 0 shows the info banner and the project rows are disabled with a hint', async ({
    page,
  }) => {
    await answerJson(page, [
      { path: orgFigures, body: orgResourceFixtures.empty },
      { path: orgList, body: projectAllocationFixtures.noLimits },
    ]);
    await open(page);

    await expect(
      page.getByText('No limits set yet. Runs in this organization wait until a platform admin sets its limits.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("Project limits can be set once a platform admin sets this organization's limits.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(field(page, 'invoicer-api', 'Maximum', CPU)).toBeDisabled();
    await expect(field(page, 'billing-jobs', 'Guaranteed', MEM)).toBeDisabled();
    await expect(save(page)).toBeDisabled();
  });
});

test.describe('BR-4: the level above cannot be edited', () => {
  test("TC-4.1: an org admin sees the org's own figures with no edit control, and only the project table is editable", async ({
    page,
  }) => {
    await opened(page, 'admin');

    await expect(page.getByRole('heading', { name: 'Organization capacity', level: 2 })).toBeVisible();
    // Every handle of the page belongs to a project row: four for each of the four projects, none for the org.
    const boxes = page.getByRole('slider');
    await expect(boxes).toHaveCount(16);
    for (const name of await boxes.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))) {
      expect(name).toMatch(/^(invoicer-api|invoicer-web|docs-site|billing-jobs) (Guaranteed|Maximum) /);
    }
    await expect(field(page, 'invoicer-api', 'Maximum', CPU)).toBeEnabled();
  });
});

test.describe('BR-5: a member or viewer has no Resources tab', () => {
  test('TC-5.3: a member who visits Resources directly sees "You don\'t have access" and no limits', async ({
    page,
  }) => {
    await open(page, 'member');

    await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
    await expect(page.getByRole('slider')).toHaveCount(0);
    await expect(page.getByText('invoicer-api', { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-6: a project Maximum above the org Maximum', () => {
  test("TC-6.1: a Maximum CPU handle stops at the org's, so a Maximum above it cannot be set", async ({ page }) => {
    // The org Maximum is 8 cores.
    await answerJson(page, [{ path: orgFigures, body: resourcesOf([8, 8, 0], [32, 32, 0]) }]);
    await opened(page);
    const handle = field(page, 'billing-jobs', 'Maximum', CPU);
    await expect(handle).toHaveAttribute('max', String(cores(8)));
    await handle.focus();
    await page.keyboard.press('End');

    await expect(handle).toHaveValue(String(cores(8)));
    await page.keyboard.press('ArrowRight');
    await expect(handle).toHaveValue(String(cores(8)));
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
  });

  test("TC-6.2: a Maximum CPU equal to the org's is saved", async ({ page }) => {
    // The fixtures' org Maximum is 24 cores.
    await opened(page);
    await setTo(field(page, 'billing-jobs', 'Maximum', CPU), cores(24));
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
  });

  test("TC-6.3: a Maximum memory handle stops at the org's, so a Maximum above it cannot be set", async ({ page }) => {
    // The org Maximum is 32 GB.
    await answerJson(page, [{ path: orgFigures, body: resourcesOf([16, 24, 0], [32, 32, 0]) }]);
    await opened(page);
    const handle = field(page, 'billing-jobs', 'Maximum', MEM);
    await expect(handle).toHaveAttribute('max', String(gb(32)));
    await handle.focus();
    await page.keyboard.press('End');

    await expect(handle).toHaveValue(String(gb(32)));
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-7: guarantee sums and a guarantee above its Maximum', () => {
  // The org guarantees 8 CPU. invoicer-api guarantees 5 and invoicer-web 0 (the "P1" and "P2" of the cases).
  const eight = (page: Page) =>
    answerJson(page, [
      { path: orgFigures, body: resourcesOf([8, 16, 0], [64, 96, 0]) },
      { path: orgList, body: [projectOf(apiRow, [5, 8], [0, 0]), projectOf(webRow, [0, 8], [0, 0])] },
    ]);

  async function openEight(page: Page): Promise<void> {
    await eight(page);
    await open(page);
    await expect(field(page, 'invoicer-web', 'Guaranteed', CPU)).toBeVisible();
  }

  test("TC-7.1: a Guaranteed that would take the guarantees over the org's stops at what is left and says why", async ({
    page,
  }) => {
    await openEight(page);
    // 5 of the 8 cores are given out: 3 are left, so 4 stops at 3.
    await setTo(field(page, 'invoicer-web', 'Guaranteed', CPU), cores(4));

    await expect(field(page, 'invoicer-web', 'Guaranteed', CPU)).toHaveValue(String(cores(3)));
    await expect(page.getByRole('status').filter({ hasText: /guarantee left/i })).toBeVisible();
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
  });

  test("TC-7.2: guarantees adding up to exactly the org's are saved", async ({ page }) => {
    await openEight(page);
    await setTo(field(page, 'invoicer-web', 'Guaranteed', CPU), cores(3));
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
  });

  test('TC-7.3: a Guaranteed handle cannot pass its own Maximum', async ({ page }) => {
    await openEight(page);
    // invoicer-api: Guaranteed 5, Maximum 8. Raise Guaranteed to the Maximum, then try to pull Maximum below it.
    await setTo(field(page, 'invoicer-api', 'Guaranteed', CPU), cores(8));
    await setTo(field(page, 'invoicer-api', 'Maximum', CPU), cores(6));

    await expect(field(page, 'invoicer-api', 'Maximum', CPU)).toHaveValue(String(cores(8)));
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-29: the org figures', () => {
  test('TC-29.1: CPU and Memory show Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar', async ({
    page,
  }) => {
    // CPU: guaranteed 8, maximum 16, 10 running of which 2 borrowed, 6 available.
    await answerJson(page, [{ path: orgFigures, body: resourcesOf([8, 16, 10], [32, 64, 40]) }]);
    await opened(page);

    const cpu = page.getByRole('meter', { name: /^CPU:/ }).first();
    await expect(cpu).toHaveAccessibleName('CPU: 10 of 16 cores running now, 2 cores borrowed, 6 cores available');
    await expect(cpu).toHaveAttribute('aria-valuemax', '16');
    await expect(cpu.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 50%/);
    const memory = page.getByRole('meter', { name: /^Memory:/ }).first();
    await expect(memory).toHaveAccessibleName('Memory: 40 of 64 GB running now, 8 GB borrowed, 24 GB available');
    await expect(memory).toHaveAttribute('aria-valuemax', '64');
    await expect(memory.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 50%/);
    const card = cpu.locator('xpath=ancestor::div[contains(@class, "card")][1]');
    await expect(card).toContainText('10 of 16 CPU');
    await expect(card).toContainText('Running now');
    await expect(card).toContainText('Borrowed');
    await expect(card).toContainText('Available');
    await expect(card).toContainText('Based on reserved size, not live usage.');
  });

  test('TC-29.2: loading shows a skeleton, an org with no limits shows zeros and "No limits set yet", an error shows a Banner and Retry', async ({
    page,
  }) => {
    // Loading: the figures are held until released.
    await answerRequest(page, { method: 'GET', path: orgFigures, times: 1, hold: true });
    await open(page);
    await expect(page.getByRole('group', { name: 'Loading resources' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toBeVisible();
    await expect(page.getByRole('group', { name: 'Loading resources' })).toHaveCount(0);
  });

  test('TC-29.2: an org with no limits shows zeros and "No limits set yet"', async ({ page }) => {
    await answerJson(page, [
      { path: orgFigures, body: orgResourceFixtures.empty },
      { path: orgList, body: projectAllocationFixtures.noLimits },
    ]);
    await open(page);

    await expect(page.getByText('0 of 0 CPU', { exact: true })).toBeVisible();
    await expect(page.getByText('0 of 0 GB', { exact: true })).toBeVisible();
    await expect(page.getByText('No limits set yet', { exact: true }).first()).toBeVisible();
  });

  test('TC-29.2: a failing page shows the error Banner, and Retry shows the page', async ({ page }) => {
    // Three failures cover the first load and its two retries; the next request succeeds.
    await answerRequest(page, {
      method: 'GET',
      path: orgList,
      times: 3,
      problem: { status: 500, title: 'Internal server error' },
    });
    await open(page);

    await expect(page.getByText("Couldn't load resources", { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Retry', exact: true }).click();

    await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toBeVisible();
  });

  test('TC-29.3: each project row shows what is running now and what is borrowed', async ({ page }) => {
    await opened(page);

    // invoicer-web runs 8 CPU and 32 GB, of which 6 CPU and 24 GB are borrowed; invoicer-api borrows nothing.
    // Each row is a block with a CPU line and a Memory line; the caption under each slider reads the two figures.
    const web = page.getByRole('listitem', { name: 'invoicer-web', exact: true });
    await expect(web.getByRole('group', { name: 'CPU', exact: true })).toContainText(
      'Running now 8 CPU · Borrowed 6 CPU',
    );
    await expect(web.getByRole('group', { name: 'Memory', exact: true })).toContainText(
      'Running now 32 GB · Borrowed 24 GB',
    );
    const api = page.getByRole('listitem', { name: 'invoicer-api', exact: true });
    await expect(api.getByRole('group', { name: 'CPU', exact: true })).toContainText(
      'Running now 8 CPU · Borrowed 0 CPU',
    );
    await expect(api.getByRole('group', { name: 'Memory', exact: true })).toContainText(
      'Running now 32 GB · Borrowed 0 GB',
    );
  });

  for (const width of [360, 768, 1280]) {
    test(`TC-29.9: at ${width}px nothing scrolls sideways and every handle is inside the viewport`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await opened(page);

      const sizes = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(sizes.scroll, 'the page does not scroll sideways').toBeLessThanOrEqual(sizes.client);
      const handles = page.getByRole('slider');
      await expect(handles).toHaveCount(16);
      const boxes = await handles.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        }),
      );
      for (const box of boxes) {
        expect(box.left, 'a handle track is clipped on the left').toBeGreaterThanOrEqual(0);
        expect(box.right, 'a handle track is clipped on the right').toBeLessThanOrEqual(sizes.client);
      }
    });
  }
});
