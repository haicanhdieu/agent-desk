import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, openAgentDestination, seedProjectConnectionMissing, seedProjectSpace } from './mock';

/*
 * BR-27 (mocked): a project whose provider-OAuth connection was removed shows a "not connected" notice to everyone
 * with project access, and an "Open Connections" button only to who holds `connection:create`. Scenario
 * `project-connection-missing`: the project's board connection is read as removed (`board`).
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const RUNS = `/o/${ORG}/p/${INVOICER_API}/runs`;
const TEXT =
  "This project's board connection was removed. Runs cannot start from it until an admin connects GitHub again.";

test.describe('BR-27: OAuth connections removed', () => {
  test('TC-27.1: an admin sees the notice with the text and an Open Connections button', async ({ page }) => {
    await seedProjectConnectionMissing(page, 'board');
    await page.goto(RUNS);

    await expect(page.getByText('GitHub is not connected')).toBeVisible();
    await expect(page.getByText(TEXT)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Connections' })).toBeVisible();
  });

  test('TC-27.2: a member sees the same title and text and no Open Connections button', async ({ page }) => {
    await seedProjectConnectionMissing(page, 'board');
    await seedProjectSpace(page, { role: 'member' });
    await page.goto(RUNS);

    await expect(page.getByText('GitHub is not connected')).toBeVisible();
    await expect(page.getByText(TEXT)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open Connections' })).toHaveCount(0);
  });

  test('TC-27.3: the Desk Board row reads No connection, Not connected, with an Open Connect action', async ({
    page,
  }) => {
    await seedProjectConnectionMissing(page, 'board');
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent`);
    await openAgentDestination(page, 'Repository and board');

    const board = page.getByRole('main').getByRole('region', { name: 'Board' });
    await expect(board.getByText('No connection')).toBeVisible();
    await expect(board.getByText('Not connected')).toBeVisible();
    await expect(board.getByRole('link', { name: 'Open Connect' })).toBeVisible();
  });

  test('TC-27.4: a project whose connections are token or app based shows no not-connected notice', async ({
    page,
  }) => {
    await page.goto(RUNS);

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText(/is not connected/)).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveCount(0);
  });
});
