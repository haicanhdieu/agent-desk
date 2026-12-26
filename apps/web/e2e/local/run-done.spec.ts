import { expect, test } from '@playwright/test';
import { API, commentOnNewTicket, runHeader, signInAndCreateProject } from './helpers';

/*
 * The done run of run.spec.ts, on the real localhost stack. It is its own file because it needs the default idle timer:
 * in the last minute before the idle deadline the run page shows the countdown banner in place of the done banner.
 */

// Queued → idle takes a few seconds with the fake pod; each turn ends 2 s after input.
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test('a --fake-done run shows Done and Finish closes it as succeeded', async ({ page }) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  await commentOnNewTicket(page, handle, projectId, '/code-review --fake-done');

  const runLink = page.getByRole('link', { name: 'Run 1', exact: true });
  await expect(runLink).toBeVisible({ timeout: 30_000 });
  await runLink.click();

  // The fake pod declares `done` at the end of its first turn: the Done status and its banner, not Needs you.
  const header = runHeader(page);
  await expect(header.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(header.getByText('Needs you', { exact: true })).toHaveCount(0);
  await expect(page.getByText('The agent says the task is done')).toBeVisible();

  await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
  await expect(header.getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 30_000 });
});
