import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// Run detail sidebar, Runner fact: the size the run was given (set at intake, replaced by the size reserved at start, #554) beside the runner name, and
// the platform default size recorded for a runner with none (the RUN_POD_* defaults, 2 CPU and 2 GB), and no size for a run from before it was recorded. Runs 191, 192 and 195 are seeded into the browser mock only (src/mocks/dto/runs.ts
// `runnerRunFixtures`, src/mocks/msw/browser.ts).
const runUrl = (n: number) => `/o/${ORG}/p/${INVOICER_API}/runs/${n}`;
const SIZED_RUN = 191;
const DEFAULT_SIZE_RUN = 192;
const NO_SIZE_RUN = 195;

test('the run detail Runner row shows the recorded size beside the runner name', async ({ page }) => {
  await page.goto(runUrl(SIZED_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Large build, 2 CPU, 4 GB, setup v2/);
});

test('the run detail Runner row shows the recorded default size for a run whose runner was deleted', async ({
  page,
}) => {
  await page.goto(runUrl(DEFAULT_SIZE_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Old build box, 2 CPU, 2 GB, setup v1/);
});

test('the run detail Runner row shows no size for a run from before the size was recorded', async ({ page }) => {
  await page.goto(runUrl(NO_SIZE_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Old build box, setup v1/);
  await expect(side).not.toContainText(/Old build box, \d+ CPU/);
});
