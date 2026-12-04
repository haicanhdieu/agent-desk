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
  page.getByRole('textbox', { name: `${project} ${kind} ${dim}`, exact: true });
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
    await field(page, 'billing-jobs', 'Guaranteed', CPU).fill('2');
    await field(page, 'billing-jobs', 'Guaranteed', MEM).fill('8');
    await field(page, 'billing-jobs', 'Maximum', CPU).fill('6');
    await field(page, 'billing-jobs', 'Maximum', MEM).fill('24');
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(field(page, 'billing-jobs', 'Guaranteed', CPU)).toHaveValue('2');
    await expect(field(page, 'billing-jobs', 'Guaranteed', MEM)).toHaveValue('8');
    await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toHaveValue('6');
    await expect(field(page, 'billing-jobs', 'Maximum', MEM)).toHaveValue('24');
  });

  test('TC-2.2: an org owner saves a project row the same way', async ({ page }) => {
    await opened(page, 'twoOwners');
    await field(page, 'billing-jobs', 'Guaranteed', CPU).fill('1');
    await field(page, 'billing-jobs', 'Guaranteed', MEM).fill('4');
    await field(page, 'billing-jobs', 'Maximum', CPU).fill('4');
    await field(page, 'billing-jobs', 'Maximum', MEM).fill('16');
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
    await leaveAndReturn(page);
    await expect(field(page, 'billing-jobs', 'Guaranteed', CPU)).toHaveValue('1');
    await expect(field(page, 'billing-jobs', 'Maximum', MEM)).toHaveValue('16');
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
    // Every text box of the page belongs to a project row: four fields for each of the four projects, none for the org.
    const boxes = page.getByRole('textbox');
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
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expect(page.getByText('invoicer-api', { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-6: a project Maximum above the org Maximum', () => {
  test("TC-6.1: a Maximum CPU above the org's shows an inline error and nothing is saved", async ({ page }) => {
    // The org Maximum is 8 cores.
    await answerJson(page, [{ path: orgFigures, body: resourcesOf([8, 8, 0], [32, 32, 0]) }]);
    await opened(page);
    await field(page, 'billing-jobs', 'Maximum', CPU).fill('9');
    await save(page).click();

    await expect(page.getByText("Maximum is larger than this organization's maximum", { exact: true })).toBeVisible();
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(field(page, 'billing-jobs', 'Maximum', CPU)).toHaveValue('0');
  });

  test("TC-6.2: a Maximum CPU equal to the org's is saved", async ({ page }) => {
    // The fixtures' org Maximum is 24 cores.
    await opened(page);
    await field(page, 'billing-jobs', 'Maximum', CPU).fill('24');
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
  });

  test("TC-6.3: a Maximum memory above the org's shows an inline error on the field and nothing is saved", async ({
    page,
  }) => {
    // The org Maximum is 32 GB.
    await answerJson(page, [{ path: orgFigures, body: resourcesOf([16, 24, 0], [32, 32, 0]) }]);
    await opened(page);
    await field(page, 'billing-jobs', 'Maximum', MEM).fill('33');
    await save(page).click();

    await expect(page.getByText("Maximum is larger than this organization's maximum", { exact: true })).toBeVisible();
    await expect(field(page, 'billing-jobs', 'Maximum', MEM)).toHaveAttribute('aria-invalid', 'true');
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

  test("TC-7.1: guarantees adding up to more than the org's show an inline error and nothing is saved", async ({
    page,
  }) => {
    await openEight(page);
    await field(page, 'invoicer-web', 'Guaranteed', CPU).fill('4');
    await save(page).click();

    await expect(
      page.getByText("Guarantees add up to more than this organization's guarantee", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(SAVED, { exact: true })).toHaveCount(0);
  });

  test("TC-7.2: guarantees adding up to exactly the org's are saved", async ({ page }) => {
    await openEight(page);
    await field(page, 'invoicer-web', 'Guaranteed', CPU).fill('3');
    await save(page).click();

    await expect(page.getByText(SAVED, { exact: true })).toBeVisible();
  });

  test('TC-7.3: a Guaranteed above its own Maximum shows an inline error and nothing is saved', async ({ page }) => {
    await openEight(page);
    await field(page, 'invoicer-api', 'Guaranteed', CPU).fill('6');
    await field(page, 'invoicer-api', 'Maximum', CPU).fill('4');
    await save(page).click();

    await expect(page.getByText('Guaranteed is larger than Maximum', { exact: true })).toBeVisible();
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
    const web = page.getByRole('row').filter({ hasText: 'invoicer-web' });
    // The name is the row header; the cells are Guaranteed and Maximum (CPU, Memory each), then Running now and
    // Borrowed (CPU, Memory each).
    await expect(web.getByRole('cell').nth(4)).toHaveText('8 CPU');
    await expect(web.getByRole('cell').nth(5)).toHaveText('32 GB');
    await expect(web.getByRole('cell').nth(6)).toHaveText('6 CPU');
    await expect(web.getByRole('cell').nth(7)).toHaveText('24 GB');
    const api = page.getByRole('row').filter({ hasText: 'invoicer-api' });
    await expect(api.getByRole('cell').nth(4)).toHaveText('8 CPU');
    await expect(api.getByRole('cell').nth(5)).toHaveText('32 GB');
    await expect(api.getByRole('cell').nth(6)).toHaveText('0 CPU');
    await expect(api.getByRole('cell').nth(7)).toHaveText('0 GB');
    for (const group of ['Guaranteed', 'Maximum', 'Running now', 'Borrowed']) {
      await expect(page.getByRole('columnheader', { name: group, exact: true })).toHaveAttribute('colspan', '2');
    }
    await expect(page.getByRole('columnheader', { name: CPU, exact: true })).toHaveCount(4);
    await expect(page.getByRole('columnheader', { name: MEM, exact: true })).toHaveCount(4);
  });

  test('TC-29.9: at phone width the table scrolls sideways inside its wrapper and keeps its CPU and Memory headers', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await opened(page);

    const wrapper = page
      .getByRole('table')
      .filter({ has: page.getByRole('columnheader', { name: CPU, exact: true }).first() })
      .locator('xpath=..');
    await expect(wrapper).toHaveCSS('overflow-x', 'auto');
    const widths = await wrapper.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(widths.scroll, 'the table is wider than its wrapper').toBeGreaterThan(widths.client);
    await expect(page.getByRole('columnheader', { name: CPU, exact: true })).toHaveCount(4);
    await expect(page.getByRole('columnheader', { name: MEM, exact: true })).toHaveCount(4);
    const page_ = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    expect(page_.scroll, 'the page itself does not scroll sideways').toBeLessThanOrEqual(page_.client);
  });
});
