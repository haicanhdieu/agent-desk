import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, PAUSED_RUN } from './mock';

// #641: Last run is the latest runner pod only; the second "total" line is every pod added up and shows once a second pod exists.
const LAST_RUN = 'Last run: how long the latest runner pod was up';
const TOTAL_RUN = 'Run: every runner pod added up';

test('a paused run shows one duration; once resumed it shows Last run and a second total line', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${PAUSED_RUN}`);
  await expect(page.getByText('Paused', { exact: true }).first()).toBeVisible();
  // One pod so far: the last run is the whole run, so there is no second line.
  await expect(page.getByTitle(LAST_RUN)).toBeVisible();
  await expect(page.getByTitle(TOTAL_RUN)).toHaveCount(0);

  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Running', { exact: true }).first()).toBeVisible({ timeout: 15_000 });

  // The new pod starts its own Last run; the first pod's time stays in the total line.
  const last = page.getByTitle(LAST_RUN);
  const total = page.getByTitle(TOTAL_RUN);
  await expect(last).toBeVisible();
  await expect(total).toBeVisible();
  await expect(total).toHaveText(/ total$/);
  await expect(last).not.toHaveText(/total/);
});
