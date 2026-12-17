import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, seedLists } from './mock';

const RUNS = `/o/${ORG}/p/${INVOICER_API}/runs`;

test.describe('BR-22: a run from before the feature on the run list', () => {
  test('TC-22.3: a legacy running and a legacy idle run show no task line and keep their note', async ({ page }) => {
    // Seeded runs carry no activity (the DTO's `activity` is null), as a run that predates the feature does.
    await seedLists(page, { runs: { total: 30, statuses: { running: 1 } }, needsYou: 1 });
    await page.goto(RUNS);
    await expect(page.getByRole('link', { name: /^Run \d+$/ }).first()).toBeVisible();

    const rows = page.getByRole('row').filter({ has: page.getByRole('link', { name: /^Run \d+$/ }) });
    await expect(rows.first()).toBeVisible();
    for (const row of await rows.all()) {
      await expect(row).not.toContainText(/Working on|Still on/);
    }
    // The existing note is unchanged: the idle run still has no "Needs you:" task line made of an invented task.
    await expect(rows.filter({ hasText: /Needs you:.*\(still on/ })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Running' }).first()).toBeVisible();
  });
});
