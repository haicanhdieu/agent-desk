import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG, seedLists, setLegacyReconnect } from './mock';

/*
 * BR-28 (mocked), on the project's Connections page: the connect form of every provider offers only token-based
 * methods, and GitHub also the App install. The spec does not name the labels per provider (open question Q3), so it
 * asserts the dialog title, that a token method is offered, and that no provider OAuth button appears. Mock catalog:
 * GitHub offers its own App (App ID, slug, key) and a personal access token; GitLab, Jira and Trello a form with a
 * secret field.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

async function openConnect(page: Page, provider: string) {
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const card = page
    .getByRole('region', { name: 'Available plugins' })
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
  test('TC-28.1: GitHub offers its own App and a personal access token, and no OAuth button', async ({ page }) => {
    const dialog = await openConnect(page, 'GitHub');
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await expect(dialog.getByRole('radio', { name: /GitHub App/ })).toBeVisible();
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

/** No webhook secret is asked at connect: it is set later, from Configure webhook on the connection's menu. */
async function expectNoWebhookSecret(dialog: Locator): Promise<void> {
  await expect(dialog.getByLabel(/webhook secret/i)).toHaveCount(0);
  await expect(dialog.getByText(/webhook secret/i)).toHaveCount(0);
}

test.describe('BR-1: the Connect dialog asks for no webhook secret', () => {
  test('BR-1: the GitHub App asks for no webhook secret, on the choice or on its fields', async ({ page }) => {
    const dialog = await openConnect(page, 'GitHub');
    await expectNoWebhookSecret(dialog);

    await dialog.getByRole('radio', { name: /GitHub App/ }).check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByLabel('App ID')).toBeVisible();
    await expect(dialog.getByLabel('App slug')).toBeVisible();
    await expect(dialog.getByLabel('Private key')).toBeVisible();
    await expectNoWebhookSecret(dialog);
  });

  test('BR-1: a GitHub personal access token asks for no webhook secret', async ({ page }) => {
    const dialog = await openConnect(page, 'GitHub');
    await dialog.getByRole('radio', { name: /personal access token/i }).check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByLabel('Personal access token')).toBeVisible();
    await expectNoWebhookSecret(dialog);
  });

  for (const [provider, field] of [
    ['GitLab', 'Personal access token'],
    ['Jira', 'API token'],
    ['Trello', 'Token'],
  ] as const) {
    test(`BR-1: ${provider} asks for no webhook secret`, async ({ page }) => {
      const dialog = await openConnect(page, provider);
      await expect(dialog.getByLabel(field, { exact: true })).toBeVisible();
      await expectNoWebhookSecret(dialog);
    });
  }
});

test('a legacy GitHub connection (no saved method) is reconnected in place: the App fields go to the provider with that connection', async ({
  page,
}) => {
  await setLegacyReconnect(page);
  await seedLists(page, { runs: { total: 3 } });
  await page.route('https://github.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Install the App</h1>' }),
  );
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const row = page
    .getByRole('region', { name: 'Connected' })
    .getByRole('listitem', { name: 'GitHub connection' })
    .first();
  await expect(row.getByText('Webhooks off: this connection cannot receive them')).toBeVisible();
  await row.getByRole('button', { name: 'Actions for GitHub connection' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect GitHub' });
  await dialog.getByLabel('App ID').fill('12345');
  await dialog.getByLabel('App slug').fill('my-app');
  await dialog.getByLabel('Private key').setInputFiles({
    name: 'my-app.private-key.pem',
    mimeType: 'application/x-pem-file',
    buffer: Buffer.from(
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1P\n-----END RSA PRIVATE KEY-----\n',
    ),
  });
  const sent = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/connection-requests'),
  );
  await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

  // The request names the connection it repairs, so no second connection is made.
  const body = (await sent).postDataJSON() as { provider: string; connectionId?: string };
  expect(body.provider).toBe('github');
  expect(body.connectionId).toBeTruthy();
  await expect(page).toHaveURL(/^https:\/\/github\.invalid\/install/);
});
