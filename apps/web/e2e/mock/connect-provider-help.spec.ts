import { expect, test, type Locator, type Page } from '@playwright/test';
import { MANAGED_WEBHOOK_SCENARIO_KEY, type ManagedWebhookScenario } from '../../src/mocks/msw/connections';
import { INVOICER_API, ORG, seedLists, setProjectConnectionsScenario } from './mock';

/*
 * The Add and Reconnect pane of a provider that describes its fields (Trello-like fixture, mocked): per-field
 * help (BR-2), the "Create token on Trello" link (BR-27) and a tall dialog on a phone. The provider texts are data in the
 * mock catalog (src/mocks/dto/providers.ts: `trelloManaged`, `acmeBoard`); the dialog reads no provider name.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

/** Adds the managed provider fixtures to the catalog (and chooses what the mock answers) before the page loads. */
async function withManagedProviders(page: Page, scenario: ManagedWebhookScenario = {}): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [MANAGED_WEBHOOK_SCENARIO_KEY, JSON.stringify(scenario)] as const,
  );
}

async function openConnections(page: Page): Promise<void> {
  await seedLists(page, { runs: { total: 3 } });
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

/** Add connection, then pick the provider (the managed Trello fixture is the last choice named Trello). */
async function openConnect(page: Page, provider: string): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: 'Add connection' }).first().click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Add connection', level: 2, exact: true })).toBeVisible();
  // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
  await pane.getByRole('radio', { name: provider, exact: true }).last().click();
  await expect(pane.getByRole('heading', { level: 2 })).toContainText(provider);
  return pane;
}

/** Reconnect from the row menu of the project's managed Trello connection. */
async function openReconnect(page: Page): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: 'Actions for Trello connection' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Reconnect Trello', level: 2 })).toBeVisible();
  return pane;
}

const HELP = {
  key: 'In your Trello app, open Trello Auth and copy the API key.',
  secret: "The Secret on the same page. Agent Desk uses it to check Trello's deliveries.",
  token: 'Not the Secret. Create it for the API key above, select Allow, and paste it here.',
};

/** The text as a regex: a field's description also holds its other hint ("Stored encrypted. It is never shown again."). */
const described = (text: string): RegExp => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

async function expectTrelloHelp(dialog: Locator): Promise<void> {
  await expect(dialog.getByLabel('API key', { exact: true })).toHaveAccessibleDescription(described(HELP.key));
  await expect(dialog.getByLabel('API secret', { exact: true })).toHaveAccessibleDescription(described(HELP.secret));
  await expect(dialog.getByLabel('API token', { exact: true })).toHaveAccessibleDescription(described(HELP.token));
  await expect(dialog.getByRole('link', { name: "Open Trello's app page" })).toBeVisible();
}

test.describe('BR-2: each field says where to find it', () => {
  test('TC-2.1: Connect shows API key, API secret and API token in that order, each with its help', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const dialog = await openConnect(page, 'Trello');

    const order = await dialog
      .getByLabel(/^API (key|secret|token)$/)
      .evaluateAll((els) => els.map((el) => document.querySelector(`label[for="${el.id}"]`)?.textContent?.trim()));
    expect(order).toEqual(['API key', 'API secret', 'API token']);
    await expectTrelloHelp(dialog);
  });

  test('TC-2.2: Reconnect shows the same three help texts', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await withManagedProviders(page);
    const dialog = await openReconnect(page);
    await expectTrelloHelp(dialog);
  });

  test('TC-2.3: a provider that declares no field help shows only the labels', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const dialog = await openConnect(page, 'Acme Board');

    await expect(dialog.getByLabel('API key', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('API token', { exact: true })).toBeVisible();
    for (const text of [HELP.key, HELP.secret, HELP.token, "Open Trello's app page", 'Create token on Trello']) {
      await expect(dialog.getByText(text)).toHaveCount(0);
    }
    await expect(dialog.getByText(/Trello/)).toHaveCount(0);
    await expect(dialog.getByLabel('API key', { exact: true })).not.toHaveAccessibleDescription(/\S/);
  });
});

test.describe('BR-27: Create token on Trello', () => {
  async function openEmptyConnect(page: Page): Promise<Locator> {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    return openConnect(page, 'Trello');
  }
  const tokenLink = (dialog: Locator): Locator => dialog.getByRole('link', { name: 'Create token on Trello' });

  test('TC-27.1: with no key, the hint says to enter it and there is no link', async ({ page }) => {
    const dialog = await openEmptyConnect(page);
    await expect(dialog.getByText('Enter the API key to get the link.')).toBeVisible();
    await expect(tokenLink(dialog)).toHaveCount(0);
  });

  test('TC-27.2: a typed key makes the link: new tab, trello.com, the key, read and write, no expiry', async ({
    page,
  }) => {
    const dialog = await openEmptyConnect(page);
    await dialog.getByLabel('API key', { exact: true }).fill('abc123');

    const link = tokenLink(dialog);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(link).toHaveAttribute('rel', /noreferrer/);
    const url = new URL((await link.getAttribute('href')) ?? '');
    expect(url.host).toBe('trello.com');
    expect(url.searchParams.get('key')).toBe('abc123');
    expect(url.searchParams.get('scope')).toBe('read,write');
    expect(url.searchParams.get('expiration')).toBe('never');
  });

  test('TC-27.3: a key with reserved characters is URL-encoded and adds no query parameter', async ({ page }) => {
    const dialog = await openEmptyConnect(page);
    await dialog.getByLabel('API key', { exact: true }).fill('a&b c');

    const href = (await tokenLink(dialog).getAttribute('href')) ?? '';
    expect(href).toContain('key=a%26b%20c');
    const url = new URL(href);
    expect(url.searchParams.get('key')).toBe('a&b c');
    expect([...url.searchParams.keys()].sort()).toEqual(['expiration', 'key', 'name', 'response_type', 'scope'].sort());
  });

  test('TC-27.4: the link holds the key only, never the token or the secret', async ({ page }) => {
    const dialog = await openEmptyConnect(page);
    await dialog.getByLabel('API key', { exact: true }).fill('abc123');
    await dialog.getByLabel('API secret', { exact: true }).fill('secret-xyz');
    await dialog.getByLabel('API token', { exact: true }).fill('token-456');

    const href = (await tokenLink(dialog).getAttribute('href')) ?? '';
    expect(href).toContain('abc123');
    expect(href).not.toContain('secret-xyz');
    expect(href).not.toContain('token-456');
  });

  test('TC-27.5: clearing the key removes the link and brings the hint back', async ({ page }) => {
    const dialog = await openEmptyConnect(page);
    const key = dialog.getByLabel('API key', { exact: true });
    await key.fill('abc123');
    await expect(tokenLink(dialog)).toBeVisible();
    await key.fill('');

    await expect(tokenLink(dialog)).toHaveCount(0);
    await expect(dialog.getByText('Enter the API key to get the link.')).toBeVisible();
  });
});

test.describe('BR-6 and BR-7: fields, help and errors in the Add pane (Trello)', () => {
  test('TC-6.3: Trello has one method, so the fields show straight away with their help', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const pane = await openConnect(page, 'Trello');

    await expect(pane.getByText('How should Agent Desk connect?')).toHaveCount(0);
    await expect(pane.getByRole('button', { name: 'Continue' })).toHaveCount(0);
    await expectTrelloHelp(pane);
  });

  test('TC-7.1: a missing secret shows its error, keeps the typed key, and the pane stays open', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const pane = await openConnect(page, 'Trello');
    await pane.getByLabel('API key', { exact: true }).fill('abc123');
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(pane.getByLabel('API secret', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(pane.getByLabel('API key', { exact: true })).toHaveValue('abc123');
    await expect(pane.getByRole('heading', { name: /Trello/, level: 2 })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Connections list' }).getByRole('listitem', { name: 'Trello connection' }),
    ).toHaveCount(0);
  });

  test('TC-6.6: saving with the API secret empty shows the field error the form shows today', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const pane = await openConnect(page, 'Trello');
    await pane.getByLabel('API key', { exact: true }).fill('abc123');
    await pane.getByLabel('API token', { exact: true }).fill('token-456');
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();

    const secret = pane.getByLabel('API secret', { exact: true });
    await expect(secret).toHaveAttribute('aria-invalid', 'true');
    await expect(secret).toHaveAccessibleDescription(/\S/);
  });

  test('TC-7.3: valid values show no field error and the connect succeeds', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const pane = await openConnect(page, 'Trello');
    await pane.getByLabel('API key', { exact: true }).fill('abc123');
    await pane.getByLabel('API secret', { exact: true }).fill('secret-xyz');
    await pane.getByLabel('API token', { exact: true }).fill('token-456');
    for (const label of ['API key', 'API secret', 'API token']) {
      await expect(pane.getByLabel(label, { exact: true })).not.toHaveAttribute('aria-invalid', 'true');
    }
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(pane).toBeHidden();
    await expect(page.getByText('Connected Trello.')).toBeVisible();
  });
});
