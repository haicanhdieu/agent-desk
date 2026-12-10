import { expect, test } from '@playwright/test';
import {
  INVOICER_API,
  ORG,
  seedOnboarding,
  seedProjectConnectionMissing,
  seedProjectSpace,
  setProjectConnectionsScenario,
} from './mock';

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
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      `${RUNS.replace(/\/runs$/, '')}/desk/connections`,
    );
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

  test('TC-27.4: a project whose connections are token or app based shows no not-connected notice', async ({
    page,
  }) => {
    await page.goto(RUNS);

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText(/is not connected/)).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveCount(0);
  });
});

/*
 * Project connections (issue 458): a side of the project that is not set shows a notice on the Runs page. Org is Acme
 * (the onboarding scenarios); the project's sides come from the project connections scenario: `repository-only` has no
 * board, `board-only` has no repository.
 */
const ACME_RUNS = `/o/acme/p/${INVOICER_API}/runs`;
const ACME_CONNECTIONS = `/o/acme/p/${INVOICER_API}/desk/connections`;
const NO_BOARD = 'No board set. No tickets will be picked up.';
const NO_REPOSITORY = 'No repository set. Runs cannot start.';
const ASK_ADMIN = 'Ask an admin of this project to fix it.';

test.describe('BR-42: a repository with no board', () => {
  test('TC-42.2: a viewer sees the no-board notice with the ask-an-admin line and no Open Connections', async ({
    page,
  }) => {
    await seedOnboarding(page, 'viewer');
    await setProjectConnectionsScenario(page, 'repository-only');
    await page.goto(ACME_RUNS);

    await expect(page.getByText('No board connected')).toBeVisible();
    await expect(page.getByText(NO_BOARD)).toBeVisible();
    await expect(page.getByText(ASK_ADMIN)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveCount(0);
  });
});

test.describe('BR-43: a board with no repository', () => {
  test('TC-43.3: a project admin sees the no-repository notice with Open Connections', async ({ page }) => {
    await seedOnboarding(page, 'projectAdmin');
    await setProjectConnectionsScenario(page, 'board-only');
    await page.goto(ACME_RUNS);

    await expect(page.getByText('No repository connected', { exact: true })).toBeVisible();
    await expect(page.getByText(NO_REPOSITORY)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Connections' })).toHaveAttribute('href', ACME_CONNECTIONS);
  });
});
