import { expect, test, type Page } from '@playwright/test';
import { ORG, setLegacyReconnect } from './mock';

/*
 * BR-28 (mocked): the connect form of every provider offers only token-based methods, and GitHub also the App install.
 * The spec does not name the labels per provider (open question Q3), so it asserts the dialog title, that a token
 * method is offered, and that no provider OAuth button appears. Mock catalog: GitHub offers the App and a personal
 * access token; GitLab, Jira and Trello a form with a secret field.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

async function openConnect(page: Page, provider: string) {
  await page.goto(`/o/${ORG}/settings/connections`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const card = page
    .getByRole('region', { name: 'Available tools' })
    .getByRole('listitem')
    .filter({ has: page.getByText(provider, { exact: true }) });
  await card.getByRole('button', { name: 'Connect' }).click();
  const dialog = page.getByRole('dialog', { name: `Connect ${provider}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function expectNoOAuth(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: /oauth/i })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: /oauth/i })).toHaveCount(0);
  await expect(page.getByText(/sign in with|authori[sz]e with|log in with/i)).toHaveCount(0);
}

test.describe('BR-28: Connect offers token methods only', () => {
  test('TC-28.1: GitHub offers the App install and a personal access token, and no OAuth button', async ({ page }) => {
    const dialog = await openConnect(page, 'GitHub');
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await expect(dialog.getByRole('radio', { name: /Install the GitHub App/ })).toBeVisible();
    await expect(dialog.getByRole('radio', { name: /personal access token/i })).toBeVisible();
    await expectNoOAuth(page);

    await dialog.getByRole('radio', { name: /personal access token/i }).check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByLabel('Personal access token')).toBeVisible();
    await expectNoOAuth(page);
  });

  for (const [provider, field] of [
    ['GitLab', 'Personal access token'],
    ['Jira', 'API token'],
    ['Trello', 'Token'],
  ] as const) {
    test(`TC-28.1: ${provider} offers a token form and no OAuth button`, async ({ page }) => {
      const dialog = await openConnect(page, provider);
      await expect(dialog.getByLabel(field, { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
      await expectNoOAuth(page);
    });
  }
});

test('a legacy GitHub connection (no saved method) is repaired in place: Reconnect closes the dialog and confirms', async ({
  page,
}) => {
  await setLegacyReconnect(page);
  await page.goto(`/o/${ORG}/settings/connections`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const row = page
    .getByRole('region', { name: 'Connected' })
    .getByRole('listitem', { name: 'GitHub connection' })
    .first();
  const off = row.getByText('Webhooks off: this connection cannot receive them');
  await expect(off).toBeVisible();
  await row.getByRole('button', { name: 'Actions for GitHub connection' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect GitHub' });
  await dialog.getByRole('radio', { name: /Install the GitHub App/ }).check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Connected GitHub.')).toBeVisible();
  await expect(off).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/settings/connections$`));
});
