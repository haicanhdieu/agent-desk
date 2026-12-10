import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, setUninstalledProvider } from './mock';

/*
 * BR-6, mocked: a connection whose provider's plugin is not installed on the deployment (scenario
 * `connections-uninstalled-provider`: a Trello connection, Trello gone from the providers, and the invoicer-api project
 * with its board on it) still shows on the project's Connections page, marked Unavailable, and its project keeps its
 * runs.
 */
test('TC-6.4: an uninstalled provider shows Unavailable without Reconnect, its project and run are still shown, and it is not under Available plugins', async ({
  page,
}) => {
  await setUninstalledProvider(page);

  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/connections`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const row = page.getByRole('region', { name: 'Connected' }).getByRole('listitem', { name: 'Trello connection' });
  await expect(row).toContainText('Unavailable');
  await expect(row).toContainText(
    'Trello is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.',
  );
  await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
  const available = page.getByRole('region', { name: 'Available plugins' });
  await expect(available.getByRole('button', { name: /^Connect Trello/ })).toHaveCount(0);
  await expect(available.getByText('Trello', { exact: true })).toHaveCount(0);

  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
  await expect(page.getByText('Trello is unavailable')).toBeVisible();
  // The project's runs are still listed (any run: the list now holds more runs than the first page shows).
  await expect(page.getByRole('link', { name: /^Run \d+$/ }).first()).toBeVisible();
});
