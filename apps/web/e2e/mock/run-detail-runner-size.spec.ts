import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// Run detail sidebar, Runner fact: the size the run started with (frozen at intake, #554) beside the runner name, and
// the platform default size when the runner had none (the RUN_POD_* defaults, 2 CPU and 2 GB). Runs 191 and 192 are seeded into the browser mock only (src/mocks/dto/runs.ts
// `runnerRunFixtures`, src/mocks/msw/browser.ts).
const runUrl = (n: number) => `/o/${ORG}/p/${INVOICER_API}/runs/${n}`;
const SIZED_RUN = 191;
const DEFAULT_SIZE_RUN = 192;

test('the run detail Runner row shows the recorded size beside the runner name', async ({ page }) => {
  await page.goto(runUrl(SIZED_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Large build, 2 CPU, 4 GB, setup v2/);
});

test('the run detail Runner row shows the default size for a run on a runner with no size of its own', async ({
  page,
}) => {
  await page.goto(runUrl(DEFAULT_SIZE_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Old build box, 2 CPU, 2 GB, setup v1/);
});
