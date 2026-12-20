import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// Run detail sidebar, Runner fact: the size the run started with (frozen at intake, #554) beside the runner name, and
// no size when none was recorded. Runs 191 and 192 are seeded into the browser mock only (src/mocks/dto/runs.ts
// `runnerRunFixtures`, src/mocks/msw/browser.ts).
const runUrl = (n: number) => `/o/${ORG}/p/${INVOICER_API}/runs/${n}`;
const SIZED_RUN = 191;
const UNSIZED_RUN = 192;

test('the run detail Runner row shows the recorded size beside the runner name', async ({ page }) => {
  await page.goto(runUrl(SIZED_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Large build, 2 CPU, 4 GB, setup v2/);
});

test('the run detail Runner row shows no size for a run with none recorded', async ({ page }) => {
  await page.goto(runUrl(UNSIZED_RUN));
  const side = page.getByRole('complementary', { name: 'Run context' });
  await expect(side).toContainText(/Old build box, setup v1/);
  await expect(side).not.toContainText(/CPU/);
  await expect(side).not.toContainText(/\bGB\b/);
});
