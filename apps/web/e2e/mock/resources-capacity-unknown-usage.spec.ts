import { expect, test } from '@playwright/test';
import { answerJson, cores, gb, seedPlatform } from './mock';

/*
 * Issue #376: the platform Capacity page when the resource gate cannot say what is in use (`reserved: null`).
 * The card still shows the pool size ("– of 4 CPU", "– of 8 GB") and "Usage unavailable" as a note.
 */
test.describe.configure({ timeout: 60_000 });

const dim = (maximum: number) => ({ guaranteed: maximum, maximum, reserved: null, borrowed: null, available: null });

test('#376: unknown usage still shows the pool size with a Usage unavailable note', async ({ page }) => {
  await answerJson(page, [
    {
      path: '^/api/platform/resource-pool$',
      body: { figures: { cpu: dim(cores(4)), memory: dim(gb(8)) }, overAllocated: false },
    },
  ]);
  await seedPlatform(page, 'platformAdminOrgs');
  await page.goto('/platform/capacity');

  await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
  await expect(page.getByText('– of 4 CPU', { exact: true })).toBeVisible();
  await expect(page.getByText('– of 8 GB', { exact: true })).toBeVisible();
  await expect(page.getByText('Usage unavailable')).toHaveCount(2);
});
