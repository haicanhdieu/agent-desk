import { expect, test } from '@playwright/test';
import { MANAGED_WEBHOOK_SCENARIO_KEY } from '../../src/mocks/msw/connections';
import { INVOICER_API, ORG, seedLists, setProjectConnectionsScenario, setUninstalledProvider } from './mock';

/*
 * BR-6, mocked: a connection whose provider's plugin is not installed on the deployment (scenario
 * `connections-uninstalled-provider`: a Trello connection, Trello gone from the providers, and the invoicer-api project
 * with its board on it) still shows on the project's Connections page, marked Unavailable, and its project keeps its
 * runs.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

test('TC-6.4: an uninstalled provider shows Unavailable without Reconnect, its project and run are still shown, and it is not offered in the Add pane', async ({
  page,
}) => {
  await setUninstalledProvider(page);

  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const row = page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem', { name: 'Trello connection' });
  await expect(row).toContainText('Unavailable');
  await expect(row).toContainText(
    'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
  );
  await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Available plugins' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  await expect(pane.getByRole('radio', { name: 'Trello', exact: true })).toHaveCount(0);

  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
  await expect(
    page
      .getByRole('main')
      .getByText("Tickets aren't picked up. Trello is unavailable. Comments in the repository still work."),
  ).toBeVisible();
  // The project's runs are still listed (any run: the list now holds more runs than the first page shows).
  await expect(page.getByRole('link', { name: /^Run \d+$/ }).first()).toBeVisible();
});

test.describe('Add pane BR-15: the provider does not answer', () => {
  test('TC-15.2: the unreachable message shows in the pane and the pane stays open', async ({ page }) => {
    await page.addInitScript(
      ([key, value]) => {
        sessionStorage.setItem(key, value);
      },
      [MANAGED_WEBHOOK_SCENARIO_KEY, JSON.stringify({ connect: 'unavailable' })] as const,
    );
    await setProjectConnectionsScenario(page, 'no-plugin');
    await seedLists(page, { runs: { total: 3 } });
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Add connector' }).first().click();
    const pane = page.getByRole('complementary');
    // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
    await pane.getByRole('radio', { name: 'Trello', exact: true }).last().click();
    await pane.getByLabel('API key', { exact: true }).fill('key-abc');
    await pane.getByLabel('API secret', { exact: true }).fill('secret-xyz');
    await pane.getByLabel('API token', { exact: true }).fill('token-123');
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(pane.getByText('Trello did not answer. Try again in a moment.')).toBeVisible();
    await expect(pane).toBeVisible();
  });
});
