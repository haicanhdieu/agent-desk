import { expect, test, type Locator, type Page } from '@playwright/test';
import { MANAGED_WEBHOOK_SCENARIO_KEY, type ManagedWebhookScenario } from '../../src/mocks/msw/connections';
import { INVOICER_API, ORG, seedLists, setProjectConnectionsScenario } from './mock';

/*
 * The Connect and Reconnect dialog of a provider that describes its fields (Trello-like fixture, mocked): per-field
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

/** Connect on the card of the provider (the managed Trello fixture is the last card named Trello). */
async function openConnect(page: Page, provider: string): Promise<Locator> {
  await openConnections(page);
  const card = page
    .getByRole('region', { name: 'Available plugins' })
    .getByRole('listitem')
    .filter({ has: page.getByText(provider, { exact: true }) })
    .last();
  await card.getByRole('button', { name: 'Connect' }).click();
  const dialog = page.getByRole('dialog', { name: `Connect ${provider}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Reconnect from the row menu of the project's managed Trello connection. */
async function openReconnect(page: Page): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: 'Actions for Trello connection' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Trello' });
  await expect(dialog).toBeVisible();
  return dialog;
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

test.describe('a tall Connect dialog on a phone', () => {
  test.use({ viewport: { width: 390, height: 560 } });

  test('the dialog stays inside the screen and its Connect button can be reached', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await withManagedProviders(page);
    const dialog = await openConnect(page, 'Trello');

    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.height ?? Infinity).toBeLessThanOrEqual(560);
    const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
    await connect.scrollIntoViewIfNeeded();
    await expect(connect).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });
});
