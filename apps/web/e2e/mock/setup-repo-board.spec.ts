import { expect, test, type Page } from '@playwright/test';
import { ORG, setSetupScenario } from './mock';

const STEP_1 = `/o/${ORG}/projects/new/repo`;

async function openStep1(page: Page) {
  await page.goto(STEP_1);
  await expect(page.getByRole('heading', { name: 'Connect a repository and a board', level: 1 })).toBeVisible();
}

const repoGroup = (page: Page) => page.getByRole('region', { name: 'Repository' });
const boardGroup = (page: Page) => page.getByRole('region', { name: 'Board' });
const modes = (page: Page) =>
  page.getByRole('radiogroup', { name: 'How Agent Desk hears about new comments on the board' });

test.describe('BR-7: project pickers filter by capability', () => {
  test('TC-7.1: the Repository picker lists only the code-capable connection and the Board picker only the board-capable one', async ({
    page,
  }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    const repoOptions = repoGroup(page).getByRole('combobox', { name: 'Connection' }).getByRole('option');
    await expect(repoOptions).toHaveText(['GitHub · harbor-labs']);
    const boardOptions = boardGroup(page).getByRole('combobox', { name: 'Connection' }).getByRole('option');
    await expect(boardOptions).toHaveText(['Jira · harbor-labs.atlassian.net']);
  });

  test('TC-7.2: a repository without a board shows "Pick a board." and does not advance', async ({ page }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    await repoGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-api' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(boardGroup(page).getByText('Pick a board.')).toBeVisible();
    await expect(page.getByText('Pick a repository.')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${STEP_1}$`));
  });

  test('TC-7.3: a board without a repository shows "Pick a repository." and does not advance', async ({ page }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(repoGroup(page).getByText('Pick a repository.')).toBeVisible();
    await expect(page.getByText('Pick a board.')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${STEP_1}$`));
  });

  test('TC-7.4: with no board-capable connection the Board group says so, links to Connections and Continue is disabled', async ({
    page,
  }) => {
    await setSetupScenario(page, 'no-board-connection');
    await openStep1(page);

    await expect(boardGroup(page).getByText('No connected tool offers a board.')).toBeVisible();
    await expect(boardGroup(page).getByRole('link', { name: 'Open Connections' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });
});

test.describe('BR-10: trigger mode follows the board plugin', () => {
  test('TC-10.1: a polling-only board offers only Polling, preselected', async ({ page }) => {
    await setSetupScenario(page, 'board-polling-only');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await expect(modes(page).getByRole('radio', { name: 'Polling', exact: true })).toBeChecked();
    await expect(modes(page).getByRole('radio', { name: 'Webhook', exact: true })).toHaveCount(0);
  });

  test('TC-10.2: a webhook-only board offers only Webhook, preselected', async ({ page }) => {
    await setSetupScenario(page, 'board-webhook-only');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await expect(modes(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeChecked();
    await expect(modes(page).getByRole('radio', { name: 'Polling', exact: true })).toHaveCount(0);
  });

  test('TC-10.3: a board that offers both modes offers Webhook and Polling', async ({ page }) => {
    await setSetupScenario(page, 'board-both-modes');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'sprint' }).check();
    await expect(modes(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
    await expect(modes(page).getByRole('radio', { name: 'Polling', exact: true })).toBeVisible();
  });
});
