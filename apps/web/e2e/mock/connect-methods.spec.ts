import { expect, test, type Locator, type Page } from '@playwright/test';
import { MANAGED_WEBHOOK_SCENARIO_KEY } from '../../src/mocks/msw/connections';
import { INVOICER_API, ORG, seedLists, setLegacyReconnect, setProjectConnectionsScenario } from './mock';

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

/*
 * BR-5 (trello-connect-flow): an empty key, secret or token is a field error and nothing is saved. The spec states no
 * text for the error (open question Q1), so the cases assert an error on the named field and that nothing is sent.
 * The provider is the Trello-like fixture of the managed-webhook mock catalog (src/mocks/dto/providers.ts).
 */
async function withManagedProviders(page: Page): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [MANAGED_WEBHOOK_SCENARIO_KEY, '{}'] as const,
  );
}

/** Connect on the last card named Trello: the managed fixture comes after the plain one in the catalog. */
async function openManagedConnect(page: Page): Promise<Locator> {
  await setProjectConnectionsScenario(page, 'no-plugin');
  await withManagedProviders(page);
  await seedLists(page, { runs: { total: 3 } });
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const card = page
    .getByRole('region', { name: 'Available plugins' })
    .getByRole('listitem')
    .filter({ has: page.getByText('Trello', { exact: true }) })
    .last();
  await card.getByRole('button', { name: 'Connect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Trello' });
  await expect(dialog).toBeVisible();
  return dialog;
}

const CONNECT_FIELDS = ['API key', 'API secret', 'API token'] as const;

/** Counts what would save a connection: a POST to the project's connections or connection requests. */
function countConnectRequests(page: Page): () => number {
  let sent = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/(connections|connection-requests)(\/|$)/.test(new URL(r.url()).pathname)) sent += 1;
  });
  return () => sent;
}

async function expectFieldError(dialog: Locator, label: (typeof CONNECT_FIELDS)[number]): Promise<void> {
  const field = dialog.getByLabel(label, { exact: true });
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(/\S/);
}

async function fillConnect(dialog: Locator, values: Partial<Record<(typeof CONNECT_FIELDS)[number], string>>) {
  for (const label of CONNECT_FIELDS) {
    const value = values[label];
    if (value !== undefined) await dialog.getByLabel(label, { exact: true }).fill(value);
  }
}

test.describe('BR-5: an empty value is a field error and nothing is saved', () => {
  const full = { 'API key': 'key-abc', 'API secret': 'secret-xyz', 'API token': 'token-123' };

  const emptyFieldCase = async (page: Page, empty: (typeof CONNECT_FIELDS)[number]) => {
    const sent = countConnectRequests(page);
    const dialog = await openManagedConnect(page);
    await fillConnect(dialog, { ...full, [empty]: '' });
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    await expectFieldError(dialog, empty);
    expect(sent()).toBe(0);
    await expect(page.getByRole('listitem', { name: 'Trello connection' })).toHaveCount(0);
  };

  test('TC-5.1: an empty API key shows an error on it and sends nothing', async ({ page }) => {
    await emptyFieldCase(page, 'API key');
  });

  test('TC-5.2: an empty API secret shows an error on it and sends nothing', async ({ page }) => {
    await emptyFieldCase(page, 'API secret');
  });

  test('TC-5.3: an empty API token shows an error on it and sends nothing', async ({ page }) => {
    await emptyFieldCase(page, 'API token');
  });

  test('TC-5.4: spaces only in API secret are an error on it (values are trimmed)', async ({ page }) => {
    const sent = countConnectRequests(page);
    const dialog = await openManagedConnect(page);
    await fillConnect(dialog, { ...full, 'API secret': '    ' });
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    await expectFieldError(dialog, 'API secret');
    expect(sent()).toBe(0);
    await expect(page.getByRole('listitem', { name: 'Trello connection' })).toHaveCount(0);
  });

  test('TC-5.5: Reconnect with all fields empty shows an error on each and keeps the connection', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await withManagedProviders(page);
    const sent = countConnectRequests(page);
    await seedLists(page, { runs: { total: 3 } });
    await page.goto(CONNECTIONS);
    const row = page.getByRole('region', { name: 'Connected' }).getByRole('listitem', { name: 'Trello connection' });
    await row.getByRole('button', { name: 'Actions for Trello connection' }).click();
    await page.getByRole('button', { name: 'Reconnect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Trello' });
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    for (const label of CONNECT_FIELDS) await expectFieldError(dialog, label);
    expect(sent()).toBe(0);
    await expect(row).toContainText('Working');
  });
});
