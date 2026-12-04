import { expect, test, type Locator, type Page } from '@playwright/test';
import { platformAllocationFixtures, resourcePoolFixtures } from '../../src/mocks/dto/resources';
import { answerJson, answerRequest, cores, gb, seedPlatform } from './mock';

/*
 * The platform admin's Capacity page (spec 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements":
 * TC-1.1, TC-6.4, TC-6.5, TC-7.4, TC-23.1 to TC-23.5, TC-25.1 to TC-25.3, TC-26.1, TC-26.2, TC-30.1 to TC-30.3).
 *
 * The mock store (src/mocks/dto/resources.ts) holds five orgs and a pool of 64 CPU and 256 GB: Harbor Labs, Northwind
 * Analytics and Riverside (with limits), Acme Rockets and Bluefin Health (0 and 0, the "Org A" and "Org B" of the cases).
 * The default answers keep a save in memory, but a page load reseeds the store, so "after a reload" is read after
 * leaving the page by its side menu and coming back (client-side navigation, no second goto). A case that needs other
 * figures than the fixtures (a total of 16 CPU) states them with `answerJson`; that case saves nothing.
 */
test.describe.configure({ timeout: 60_000 });

const CAPACITY = '/platform/capacity';
const ACME = 'Acme Rockets';
const BLUEFIN = 'Bluefin Health';
const HARBOR = 'Harbor Labs';
const NORTHWIND = 'Northwind Analytics';
const CPU = 'CPU (cores)';
const MEM = 'Memory (GB)';

async function open(page: Page): Promise<void> {
  await seedPlatform(page, 'platformAdminOrgs');
  await page.goto(CAPACITY);
  await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
  await expect(field(page, ACME, 'Maximum', CPU)).toBeVisible();
}

const field = (page: Page, org: string, kind: 'Guaranteed' | 'Maximum', dim: typeof CPU | typeof MEM): Locator =>
  page.getByRole('slider', { name: `${org} ${kind} ${dim}`, exact: true });
const review = (page: Page): Locator => page.getByRole('button', { name: 'Review changes', exact: true });
const dialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Review changes' });
const saveAll = (page: Page): Locator => dialog(page).getByRole('button', { name: 'Save all', exact: true });
const platformMenu = (page: Page): Locator => page.getByRole('navigation', { name: 'Platform menu' });
const saved = (page: Page): Locator => page.getByText('Capacity saved', { exact: true });

/** Leaves the page by its side menu and comes back: what the server holds is read again, edits not saved are gone. */
async function leaveAndReturn(page: Page): Promise<void> {
  await platformMenu(page).getByRole('link', { name: 'Platform admins', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Platform admins', level: 1 })).toBeVisible();
  await platformMenu(page).getByRole('link', { name: 'Capacity', exact: true }).click();
  await expect(field(page, ACME, 'Maximum', CPU)).toBeVisible();
}

/** A number of cores or GB as the slider holds it (millicores or MiB). */
const units = (dim: typeof CPU | typeof MEM, n: number): string => String(dim === CPU ? cores(n) : gb(n));

/** Moves a handle to a number of cores or GB (by its label); the slider stops it where a person would be stopped. */
async function fill(locator: Locator, value: string): Promise<void> {
  const label = (await locator.getAttribute('aria-label')) ?? '';
  await locator.fill(units(label.endsWith('(GB)') ? MEM : CPU, Number(value)));
}

/** An org row of the allocation list: limits as cores and GB, nothing running. */
function orgRow(n: number, orgName: string, cpu: [number, number], memory: [number, number]) {
  return {
    orgId: `b9000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    orgName,
    version: n,
    limits: {
      cpu: { guaranteed: cores(cpu[0]), maximum: cores(cpu[1]) },
      memory: { guaranteed: gb(memory[0]), maximum: gb(memory[1]) },
    },
    reserved: { cpu: 0, memory: 0 },
    borrowed: { cpu: 0, memory: 0 },
  };
}

/** A pool with the given totals and the guarantees given out (cores and GB); nothing runs. */
function pool(total: [number, number] | null, given: [number, number]) {
  const dim = (unit: (n: number) => number, max: number | null, g: number) => ({
    guaranteed: unit(g),
    maximum: max === null ? null : unit(max),
    reserved: 0,
    borrowed: 0,
    available: max === null ? null : unit(max),
  });
  return {
    figures: { cpu: dim(cores, total?.[0] ?? null, given[0]), memory: dim(gb, total?.[1] ?? null, given[1]) },
    overAllocated: false,
  };
}

const wholeList = (items: unknown[]) => ({ items, page: 1, pageSize: Math.max(items.length, 1), total: items.length });

test.describe('BR-1: a platform bulk save', () => {
  test('TC-1.1: two orgs are given limits in one review, and the table shows them after leaving and returning', async ({
    page,
  }) => {
    await open(page);
    // Maximum first: Guaranteed cannot pass it.
    await fill(field(page, ACME, 'Maximum', CPU), '8');
    await fill(field(page, ACME, 'Maximum', MEM), '32');
    await fill(field(page, ACME, 'Guaranteed', CPU), '4');
    await fill(field(page, ACME, 'Guaranteed', MEM), '16');
    await fill(field(page, BLUEFIN, 'Maximum', CPU), '6');
    await fill(field(page, BLUEFIN, 'Maximum', MEM), '24');
    await fill(field(page, BLUEFIN, 'Guaranteed', CPU), '2');
    await fill(field(page, BLUEFIN, 'Guaranteed', MEM), '8');
    await review(page).click();
    await saveAll(page).click();

    await expect(saved(page)).toBeVisible();
    await leaveAndReturn(page);
    for (const [org, values] of [
      [ACME, [4, 16, 8, 32]],
      [BLUEFIN, [2, 8, 6, 24]],
    ] as const) {
      await expect(field(page, org, 'Guaranteed', CPU)).toHaveValue(units(CPU, values[0]));
      await expect(field(page, org, 'Guaranteed', MEM)).toHaveValue(units(MEM, values[1]));
      await expect(field(page, org, 'Maximum', CPU)).toHaveValue(units(CPU, values[2]));
      await expect(field(page, org, 'Maximum', MEM)).toHaveValue(units(MEM, values[3]));
    }
  });
});

test.describe('BR-6: a Maximum above the platform total', () => {
  test('TC-6.4: a Maximum handle stops at the total, so a Maximum above it cannot be set', async ({ page }) => {
    // Total 16 CPU and 64 GB; Org A and Org B at 0 and 0.
    await answerJson(page, [
      { path: '^/api/platform/resource-pool$', body: pool([16, 64], [0, 0]) },
      {
        path: '^/api/platform/resource-allocations$',
        body: wholeList([orgRow(4, 'Org A', [0, 0], [0, 0]), orgRow(5, 'Org B', [0, 0], [0, 0])]),
      },
    ]);
    await seedPlatform(page, 'platformAdminOrgs');
    await page.goto(CAPACITY);
    await expect(field(page, 'Org A', 'Maximum', CPU)).toBeVisible();

    const handle = field(page, 'Org A', 'Maximum', CPU);
    await expect(handle).toHaveAttribute('max', units(CPU, 16));
    await handle.focus();
    await page.keyboard.press('End');
    await expect(handle).toHaveValue(units(CPU, 16));
    await page.keyboard.press('ArrowRight');
    await expect(handle).toHaveValue(units(CPU, 16));
    await expect(saved(page)).toHaveCount(0);
  });

  test('TC-6.5: a Maximum equal to the total is saved', async ({ page }) => {
    await open(page);
    await fill(field(page, ACME, 'Maximum', CPU), '64');
    await review(page).click();
    await saveAll(page).click();

    await expect(saved(page)).toBeVisible();
  });
});

test.describe('BR-7: the budget counts every org', () => {
  test('TC-7.4: editing one org still counts every guarantee against the total: the handle stops at what is left', async ({
    page,
  }) => {
    // Total 16 CPU. Org A guarantees 10 and Org C 4, both saved; Org B has a Maximum of 4 and no guarantee.
    await answerJson(page, [
      { path: '^/api/platform/resource-pool$', body: pool([16, 64], [14, 0]) },
      {
        path: '^/api/platform/resource-allocations$',
        body: wholeList([
          orgRow(4, 'Org A', [10, 10], [0, 0]),
          orgRow(5, 'Org B', [0, 4], [0, 0]),
          orgRow(6, 'Org C', [4, 4], [0, 0]),
        ]),
      },
    ]);
    await seedPlatform(page, 'platformAdminOrgs');
    await page.goto(CAPACITY);
    await expect(field(page, 'Org B', 'Guaranteed', CPU)).toBeVisible();

    // 14 of the 16 cores are given out: 2 are left, so 3 stops at 2.
    await fill(field(page, 'Org B', 'Guaranteed', CPU), '3');

    await expect(field(page, 'Org B', 'Guaranteed', CPU)).toHaveValue(units(CPU, 2));
    await expect(page.getByRole('status').filter({ hasText: /guarantee left/i })).toBeVisible();
    await expect(page.getByText(/^Budget: 16 CPU/)).toBeVisible();
  });
});

test.describe('BR-23: review before saving', () => {
  test('TC-23.1: the review lists the two edited orgs with before and after, and not the third', async ({ page }) => {
    await open(page);
    await fill(field(page, HARBOR, 'Guaranteed', CPU), '15');
    await fill(field(page, NORTHWIND, 'Guaranteed', CPU), '11');
    await review(page).click();

    await expect(dialog(page).getByText(HARBOR, { exact: true })).toBeVisible();
    await expect(dialog(page).getByText(NORTHWIND, { exact: true })).toBeVisible();
    await expect(dialog(page).getByText(/^Riverside/)).toHaveCount(0);
    await expect(dialog(page).getByText('Guaranteed CPU: 16 → 15 cores', { exact: true })).toBeVisible();
    await expect(dialog(page).getByText('Guaranteed CPU: 12 → 11 cores', { exact: true })).toBeVisible();
  });

  test('TC-23.2: one edited org shows that row only, and the budget footer counts every org', async ({ page }) => {
    await open(page);
    await fill(field(page, HARBOR, 'Guaranteed', CPU), '15');
    await review(page).click();

    await expect(dialog(page).getByText(HARBOR, { exact: true })).toBeVisible();
    await expect(dialog(page).getByText(NORTHWIND, { exact: true })).toHaveCount(0);
    // 36 CPU given out less the 1 lowered; the 144 GB of the other orgs are in the count too.
    await expect(dialog(page)).toContainText('Budget: 35 CPU · 144 GB of 64 CPU · 256 GB guaranteed');
  });

  test('TC-23.3: Save all saves both changes together, and they show after leaving and returning', async ({ page }) => {
    await open(page);
    await fill(field(page, HARBOR, 'Guaranteed', CPU), '15');
    await fill(field(page, NORTHWIND, 'Guaranteed', CPU), '11');
    await review(page).click();
    await saveAll(page).click();

    await expect(saved(page)).toBeVisible();
    await leaveAndReturn(page);
    await expect(field(page, HARBOR, 'Guaranteed', CPU)).toHaveValue(units(CPU, 15));
    await expect(field(page, NORTHWIND, 'Guaranteed', CPU)).toHaveValue(units(CPU, 11));
  });

  test('TC-23.4: Cancel closes the review, keeps the entries in the table and saves nothing', async ({ page }) => {
    await open(page);
    await fill(field(page, HARBOR, 'Guaranteed', CPU), '15');
    await fill(field(page, NORTHWIND, 'Guaranteed', CPU), '11');
    await review(page).click();
    await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(field(page, HARBOR, 'Guaranteed', CPU)).toHaveValue(units(CPU, 15));
    await expect(field(page, NORTHWIND, 'Guaranteed', CPU)).toHaveValue(units(CPU, 11));
    await expect(saved(page)).toHaveCount(0);

    await leaveAndReturn(page);
    await expect(field(page, HARBOR, 'Guaranteed', CPU)).toHaveValue(units(CPU, 16));
    await expect(field(page, NORTHWIND, 'Guaranteed', CPU)).toHaveValue(units(CPU, 12));
  });

  test('TC-23.5: with no edit made, Review changes is disabled', async ({ page }) => {
    await open(page);

    await expect(review(page)).toBeDisabled();
  });
});

test.describe('BR-25: the total is below the guarantees', () => {
  const overAllocated = (page: Page) =>
    answerJson(page, [{ path: '^/api/platform/resource-pool$', body: resourcePoolFixtures.overAllocated }]);

  test('TC-25.1: a red banner says the capacity is below the guarantees', async ({ page }) => {
    await overAllocated(page);
    await open(page);

    await expect(
      page.getByText(
        'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.',
        { exact: true },
      ),
    ).toBeVisible();
  });

  test('TC-25.2: a Guaranteed handle cannot be raised while the total is below the guarantees', async ({ page }) => {
    await overAllocated(page);
    await open(page);
    const handle = field(page, NORTHWIND, 'Guaranteed', CPU);
    await expect(handle).toHaveValue(units(CPU, 12));
    await fill(handle, '13');

    await expect(handle).toHaveValue(units(CPU, 12));
    await expect(review(page)).toBeDisabled();
  });

  test('TC-25.3: lowering a guarantee while the total stays over is accepted', async ({ page }) => {
    await overAllocated(page);
    await open(page);
    await fill(field(page, HARBOR, 'Guaranteed', CPU), '15');
    await review(page).click();
    await expect(saveAll(page)).toBeEnabled();
    await saveAll(page).click();

    await expect(saved(page)).toBeVisible();
  });
});

test.describe('BR-25 with BR-6: a lowering that fits the total still checks every Maximum', () => {
  const MAX_ERROR = 'Maximum is larger than the platform capacity';
  const openOver = async (page: Page, a: [number, number], b: [number, number], dim: 'cpu' | 'memory') => {
    const none: [number, number] = [0, 0];
    const rows = (x: [number, number], y: [number, number]) =>
      dim === 'cpu'
        ? [orgRow(4, 'Org A', x, none), orgRow(5, 'Org B', y, none)]
        : [orgRow(4, 'Org A', none, x), orgRow(5, 'Org B', none, y)];
    // The total was lowered to 12: the guarantees add up to 20 and Org A's Maximum (15) sits above it.
    await answerJson(page, [
      { path: '^/api/platform/resource-pool$', body: pool(dim === 'cpu' ? [12, 64] : [16, 12], [20, 20]) },
      { path: '^/api/platform/resource-allocations$', body: wholeList(rows(a, b)) },
    ]);
    await seedPlatform(page, 'platformAdminOrgs');
    await page.goto(CAPACITY);
    await expect(field(page, 'Org A', 'Maximum', dim === 'cpu' ? CPU : MEM)).toBeVisible();
  };

  for (const dim of ['cpu', 'memory'] as const) {
    const label = dim === 'cpu' ? CPU : MEM;

    test(`${dim}: lowering while the sum stays over is saved with the Maximum left as it was`, async ({ page }) => {
      await openOver(page, [10, 15], [10, 12], dim);
      await fill(field(page, 'Org A', 'Guaranteed', label), '9');
      await review(page).click();
      await expect(saveAll(page)).toBeEnabled();
    });

    test(`${dim}: lowering until the sum fits shows the Maximum error and Save all is blocked`, async ({ page }) => {
      await openOver(page, [10, 15], [10, 12], dim);
      await fill(field(page, 'Org A', 'Guaranteed', label), '6');
      await fill(field(page, 'Org B', 'Guaranteed', label), '6');
      await review(page).click();
      await expect(page.getByText(MAX_ERROR, { exact: true })).toBeVisible();
      await expect(saveAll(page)).toBeDisabled();
    });
  }
});

test.describe('BR-26: the platform total is not set', () => {
  const unset = (page: Page) =>
    answerJson(page, [{ path: '^/api/platform/resource-pool$', body: resourcePoolFixtures.unset }]);

  test('TC-26.1: the total shows Not set and a guarantee above 0 cannot be set', async ({ page }) => {
    await unset(page);
    await open(page);

    await expect(page.getByText('Not set', { exact: true }).first()).toBeVisible();
    await expect(
      page.getByText(
        'Platform capacity is not set. Set it in the environment before giving any organization a guarantee.',
        { exact: true },
      ),
    ).toBeVisible();
    await fill(field(page, ACME, 'Guaranteed', CPU), '1');

    await expect(field(page, ACME, 'Guaranteed', CPU)).toHaveValue('0');
    await expect(review(page)).toBeDisabled();
    await expect(saved(page)).toHaveCount(0);
  });

  test('TC-26.2: an org set to 0 and 0 is saved while the total is not set', async ({ page }) => {
    await unset(page);
    await open(page);
    // Harbor Labs has limits; setting all four to 0 is the change (an entry equal to the saved values is no edit).
    for (const dim of [CPU, MEM] as const) {
      await fill(field(page, HARBOR, 'Guaranteed', dim), '0');
      await fill(field(page, HARBOR, 'Maximum', dim), '0');
    }
    await review(page).click();
    await expect(saveAll(page)).toBeEnabled();
    await saveAll(page).click();

    await expect(saved(page)).toBeVisible();
  });
});

test.describe('BR-30: the platform pool figures', () => {
  test('TC-30.1: the summary shows Running now, Borrowed and Available as text and Guaranteed and Maximum on the bar', async ({
    page,
  }) => {
    await open(page);

    // The pool: 64 CPU and 256 GB; 28 and 112 running, 2 and 8 of it borrowed, 36 and 144 guaranteed to the orgs.
    const cpu = page.getByRole('meter', { name: /^CPU:/ }).first();
    await expect(cpu).toHaveAccessibleName('CPU: 28 of 64 cores running now, 2 cores borrowed, 36 cores available');
    await expect(cpu).toHaveAttribute('aria-valuemax', '64');
    await expect(cpu.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 56\.25%/);
    const memory = page.getByRole('meter', { name: /^Memory:/ }).first();
    await expect(memory).toHaveAccessibleName('Memory: 112 of 256 GB running now, 8 GB borrowed, 144 GB available');
    await expect(memory).toHaveAttribute('aria-valuemax', '256');
    await expect(memory.locator('[data-marker="guaranteed"]')).toHaveAttribute('style', /left: 56\.25%/);
    const card = cpu.locator('xpath=ancestor::div[contains(@class, "card")][1]');
    await expect(card).toContainText('28 of 64 CPU');
    await expect(card).toContainText('112 of 256 GB');
    await expect(card).toContainText('Running now');
    await expect(card).toContainText('Borrowed');
    await expect(card).toContainText('Available');
  });

  test('TC-30.2: a pending page shows a skeleton until the list arrives', async ({ page }) => {
    // Loading: the allocation list is held until released.
    await answerRequest(page, { method: 'GET', path: '^/api/platform/resource-allocations$', times: 1, hold: true });
    await seedPlatform(page, 'platformAdminOrgs');
    await page.goto(CAPACITY);
    await expect(page.getByRole('group', { name: 'Loading resources' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(field(page, ACME, 'Maximum', CPU)).toBeVisible();
    await expect(page.getByRole('group', { name: 'Loading resources' })).toHaveCount(0);
  });

  test('TC-30.2: an unset total shows Not set in the summary', async ({ page }) => {
    await answerJson(page, [{ path: '^/api/platform/resource-pool$', body: resourcePoolFixtures.unset }]);
    await open(page);

    await expect(page.getByText('Not set', { exact: true })).toHaveCount(2);
  });

  test('TC-30.2: a failing page shows the error Banner, and Retry shows the page', async ({ page }) => {
    // Three failures cover the first load and its two retries; the next request succeeds.
    await answerRequest(page, {
      method: 'GET',
      path: '^/api/platform/resource-allocations$',
      times: 3,
      problem: { status: 500, title: 'Internal server error' },
    });
    await seedPlatform(page, 'platformAdminOrgs');
    await page.goto(CAPACITY);

    await expect(page.getByText("Couldn't load capacity", { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Retry', exact: true }).click();

    await expect(field(page, ACME, 'Maximum', CPU)).toBeVisible();
  });

  test('TC-30.3: an org whose running figures cannot be read shows Unavailable and the page does not error', async ({
    page,
  }) => {
    await answerJson(page, [
      {
        path: '^/api/platform/resource-allocations$',
        body: wholeList(platformAllocationFixtures.nullReserved),
      },
    ]);
    await open(page);

    const row = page.getByRole('listitem', { name: HARBOR, exact: true });
    await expect(row.getByText('Usage unavailable', { exact: true })).toHaveCount(2);
    await expect(page.getByText("Couldn't load capacity")).toHaveCount(0);
  });
});

test.describe('The allocation list never scrolls sideways', () => {
  for (const width of [360, 768, 1280]) {
    test(`at ${width}px the page does not scroll sideways and every handle is inside the viewport`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await open(page);

      const sizes = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(sizes.scroll, 'the page does not scroll sideways').toBeLessThanOrEqual(sizes.client);
      const boxes = await page.getByRole('slider').evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        }),
      );
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) {
        expect(box.left, 'a handle track is clipped on the left').toBeGreaterThanOrEqual(0);
        expect(box.right, 'a handle track is clipped on the right').toBeLessThanOrEqual(sizes.client);
      }
    });
  }
});
