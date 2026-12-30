import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, STOP_IDLE_RUN, seedProjectSpace } from './mock';

/*
 * Finish from a run row in the run list (#586). Run 73 is an idle run (src/mocks/dto/sessionRuns.ts) listed under "Needs you", on its second page. The row's
 * Finish button finishes the run; it shows only where the viewer holds run:update on that run.
 */
test.describe.configure({ timeout: 60_000 });

const runsUrl = `/o/${ORG}/p/${INVOICER_API}/runs`;
const row = (page: Page) =>
  page.getByRole('row').filter({ has: page.getByRole('link', { name: `Run ${STOP_IDLE_RUN}`, exact: true }) });

async function openNeedsYou(page: Page): Promise<void> {
  await page.goto(runsUrl);
  await page.getByLabel('Filter by status').getByText('Needs you', { exact: false }).first().click();
  await expect(page).toHaveURL(/filter=needs_you/);
  // "Needs you" holds more runs than one page of 20, and Run 73 is on the second.
  await page.getByRole('navigation', { name: 'Pagination' }).getByRole('button', { name: 'Next' }).click();
}

test('run list Finish: clicking Finish on a Needs you row finishes the run', async ({ page }) => {
  await openNeedsYou(page);
  await expect(row(page)).toBeVisible();
  await row(page).getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(row(page).getByText('Finishing…')).toBeVisible();
  // The finished run leaves "Needs you" (the mock answers after 3 s).
  await expect(row(page)).toHaveCount(0, { timeout: 15_000 });
});

test('run list Finish: a viewer without run:update sees no row Finish button', async ({ page }) => {
  await seedProjectSpace(page, { role: 'viewer' });
  await openNeedsYou(page);
  await expect(row(page)).toBeVisible();
  await expect(row(page).getByRole('link', { name: 'Open terminal' })).toBeVisible();
  await expect(row(page).getByRole('button', { name: 'Finish', exact: true })).toHaveCount(0);
});
