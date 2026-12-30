import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG, OTHER_PROJECT, answerJson, answerRequest, seedLists } from './mock';
import { closeSelect, expectMode, openSelect, paneSelect, pickOption } from '../select';

/*
 * The managed webhook flow of the Connections page, mocked (ADR-0106).
 * The mock catalog adds the managed Trello provider when a scenario is stored under
 * `agentdesk.mock.managedWebhook` (status, create, remove and connect answers, see src/mocks/msw/connections.ts); the
 * project scenario `managed-board` puts a Working managed connection on the board "Roadmap". A page load starts the
 * scenario again, so a case that follows a change on another page goes there through the side menu.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const MANAGED_KEY = 'agentdesk.mock.managedWebhook';
const PROJECT_KEY = 'agentdesk.mock.projectConnections';
const ORIGIN = 'https://desk.example.test';

interface Managed {
  status?: 'none' | 'active' | 'old-board' | 'active-and-old-board' | 'gone' | 'read-fails';
  create?: 'ok' | 'key-refused' | 'secret-missing' | 'unreachable' | 'no-answer' | 'already-there';
  remove?: 'ok' | 'fails' | 'not-found';
  connect?: 'accepts' | 'refuses-key' | 'refuses-token' | 'refuses-no-field' | 'unavailable';
}
type Project =
  | 'managed-board'
  | 'managed-board-webhook-mode'
  | 'managed-board-no-board'
  | 'managed-board-needs-reconnect'
  | 'no-plugin';

async function seed(page: Page, managed: Managed, project: Project = 'managed-board'): Promise<void> {
  await page.addInitScript(
    ([mKey, mValue, pKey, pValue]) => {
      sessionStorage.setItem(mKey, mValue);
      sessionStorage.setItem(pKey, pValue);
    },
    [MANAGED_KEY, JSON.stringify(managed), PROJECT_KEY, project] as const,
  );
  await seedLists(page, { runs: { total: 3 } });
}

async function openConnections(page: Page): Promise<void> {
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

const rowOf = (page: Page): Locator =>
  page.getByRole('region', { name: 'Connectors list' }).getByRole('listitem', { name: 'Trello connection' });

async function openWebhook(page: Page): Promise<Locator> {
  await rowOf(page).getByRole('button', { name: 'Actions for Trello connection' }).click();
  await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Opens the page and the Configure webhook dialog, waiting for the status read. */
async function openDialog(page: Page, managed: Managed, project: Project = 'managed-board'): Promise<Locator> {
  await seed(page, managed, project);
  await openConnections(page);
  const dialog = await openWebhook(page);
  await expect(dialog.getByText(/^(Not created|Active on Trello)$/)).toBeVisible();
  return dialog;
}

async function goToRepoBoard(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Sources', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Repository', exact: true })).toBeVisible();
}

const boardBlock = (page: Page): Locator => page.getByRole('region', { name: 'Board settings' });
/** The board's saved trigger mode, as its block shows it. */
const boardMode = (page: Page, mode: 'Webhook' | 'Polling'): Locator =>
  mode === 'Webhook'
    ? boardBlock(page).getByText('Webhook', { exact: true })
    : boardBlock(page).getByText(/^Polling every /);
const NOT_SET_UP = /^Webhook is not set up for .+ yet\.$/;

/** The board's Edit pane, where the modes are picked. */
async function editBoard(page: Page): Promise<Locator> {
  await boardBlock(page).getByRole('button', { name: 'Edit board' }).click();
  return page.getByRole('complementary', { name: 'Edit board' });
}

/** A plugin card of the Available list (the mock catalog has a manual and a managed Trello). */
async function openConnect(page: Page, name = 'Trello'): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
  await pane.getByRole('radio', { name, exact: true }).last().click();
  await expect(pane.getByRole('heading', { level: 2 })).toContainText(name);
  return pane;
}

/** Opens the Reconnect pane of the Trello row. */
async function openReconnect(page: Page): Promise<Locator> {
  await openConnections(page);
  await rowOf(page).getByRole('button', { name: 'Actions for Trello connection' }).click();
  // A row that needs reconnect also has its own Reconnect button, so take the one in the menu.
  await page
    .getByRole('dialog', { name: 'Actions for Trello connection' })
    .getByRole('button', { name: 'Reconnect', exact: true })
    .click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Reconnect Trello', level: 2 })).toBeVisible();
  return pane;
}

async function fillConnect(
  dialog: Locator,
  values: { key?: string; secret?: string; token?: string } = {},
): Promise<void> {
  await dialog.getByLabel('API key', { exact: true }).fill(values.key ?? 'key-abc');
  await dialog.getByLabel('API secret', { exact: true }).fill(values.secret ?? 'secret-xyz');
  await dialog.getByLabel('API token', { exact: true }).fill(values.token ?? 'token-123');
}

const toast = (page: Page, text: string): Locator => page.getByText(text, { exact: true });

/** Lets the one request `answerRequest(…, { hold: true })` is holding go to the mock. */
async function releaseHeldRequest(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __releaseHeldRequest: () => void }).__releaseHeldRequest());
}

test.describe('BR-1: allowed origin with Copy', () => {
  test('TC-1.1: Connect shows the allowed origin without a path, its help and a Copy button', async ({ page }) => {
    await seed(page, {}, 'no-plugin');
    const dialog = await openConnect(page);
    await expect(dialog.getByText('Allowed origin', { exact: true })).toBeVisible();
    await expect(dialog.getByText(ORIGIN, { exact: true })).toBeVisible();
    await expect(
      dialog.getByText("Trello asks for it when you create the app. Add it to the app's allowed origins."),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Copy/ }).first()).toBeVisible();
  });

  test('TC-1.2: Copy puts the origin on the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await seed(page, {}, 'no-plugin');
    const dialog = await openConnect(page);
    await dialog.getByRole('button', { name: 'Copy Allowed origin' }).click();
    await expect(dialog.getByText('Copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ORIGIN);
  });

  test('TC-1.3: Reconnect shows the same allowed origin with Copy', async ({ page }) => {
    await seed(page, {});
    const dialog = await openReconnect(page);
    await expect(dialog.getByText('Allowed origin', { exact: true })).toBeVisible();
    await expect(dialog.getByText(ORIGIN, { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy Allowed origin' })).toBeVisible();
  });
});

test.describe('BR-3: valid values connect and create no webhook', () => {
  test('TC-3.1: valid values connect Trello and the row is Working', async ({ page }) => {
    await seed(page, {}, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(toast(page, 'Connected Trello.')).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(rowOf(page)).toContainText('Working');
  });

  test('TC-3.2: the connection lists boards and Configure webhook shows Not created', async ({ page }) => {
    await seed(page, {}, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(toast(page, 'Connected Trello.')).toBeVisible();

    await goToRepoBoard(page);
    await boardBlock(page).getByRole('button', { name: 'Choose board' }).click();
    const picker = page.getByRole('complementary', { name: 'Edit board' });
    await picker.getByLabel('Connection').selectOption({ index: 1 });
    const boards = await openSelect(picker, 'Board');
    await expect(boards.getByRole('radio', { name: 'Roadmap' })).toBeVisible();
    await expect(boards.getByRole('radio', { name: 'Backlog' })).toBeVisible();
    await closeSelect(picker, 'Board');

    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    // The picked connection is not saved, so leaving the page asks first.
    await page.getByRole('dialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard' }).click();
    const hook = await openWebhook(page);
    await expect(hook.getByText('Not created', { exact: true })).toBeVisible();
  });
});

test.describe('BR-4: the refused value is named', () => {
  test('TC-4.1: a refused API key shows on the key field and adds no connection', async ({ page }) => {
    await seed(page, { connect: 'refuses-key' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    const key = dialog.getByLabel('API key', { exact: true });
    await expect(key).toHaveAttribute('aria-invalid', 'true');
    await expect(key).toHaveAccessibleDescription(/Trello refused this API key\./);
    await expect(dialog).toBeVisible();
    await expect(rowOf(page)).toHaveCount(0);
  });

  test('TC-4.2: a refused token shows on the token field and adds no connection', async ({ page }) => {
    await seed(page, { connect: 'refuses-token' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    const token = dialog.getByLabel('API token', { exact: true });
    await expect(token).toHaveAttribute('aria-invalid', 'true');
    await expect(token).toHaveAccessibleDescription(
      /Trello refused this token\. Create it with Create token on Trello; the Secret is not the token\./,
    );
    await expect(rowOf(page)).toHaveCount(0);
  });

  test('TC-4.3: a refusal with no field shows the banner from the manifest', async ({ page }) => {
    await seed(page, { connect: 'refuses-no-field' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Trello refused the key or token', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Check both values. The Secret is not the token.')).toBeVisible();
    await expect(rowOf(page)).toHaveCount(0);
  });

  test('TC-4.4: after a refused key the key text stays and the token and secret are empty', async ({ page }) => {
    await seed(page, { connect: 'refuses-key' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Trello refused this API key.')).toBeVisible();
    await expect(dialog.getByLabel('API key', { exact: true })).toHaveValue('key-abc');
    await expect(dialog.getByLabel('API token', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('API secret', { exact: true })).toHaveValue('');
  });

  test('TC-4.5: a provider with no refusal text gets the generic banner', async ({ page }) => {
    await seed(page, { connect: 'refuses-no-field' }, 'no-plugin');
    const dialog = await openConnect(page, 'Acme Board');
    await dialog.getByLabel('API key', { exact: true }).fill('key-abc');
    await dialog.getByLabel('API token', { exact: true }).fill('token-123');
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Acme Board refused the details. Check them and try again.')).toBeVisible();
  });
});

test.describe('BR-6: the secret is masked, required and never shown again', () => {
  test('TC-6.1: the secret is a password input with the stored-encrypted hint', async ({ page }) => {
    await seed(page, {}, 'no-plugin');
    const dialog = await openConnect(page);
    const secret = dialog.getByLabel('API secret', { exact: true });
    await secret.fill('secret-xyz');
    await expect(secret).toHaveAttribute('type', 'password');
    await expect(secret).toHaveAccessibleDescription(/Stored encrypted\. It is never shown again\./);
  });

  test('TC-6.2: Reconnect shows an empty secret field', async ({ page }) => {
    await seed(page, {});
    const dialog = await openReconnect(page);
    await expect(dialog.getByLabel('API secret', { exact: true })).toHaveValue('');
  });

  test('TC-6.3: Reconnect without the secret shows a field error and changes nothing', async ({ page }) => {
    await seed(page, {});
    const dialog = await openReconnect(page);
    await dialog.getByLabel('API key', { exact: true }).fill('key-abc');
    await dialog.getByLabel('API token', { exact: true }).fill('token-123');
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByLabel('API secret', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog).toBeVisible();
    await expect(toast(page, 'Connected Trello.')).toHaveCount(0);
  });

  test('TC-6.4: after a refusal on Reconnect the secret is empty again', async ({ page }) => {
    await seed(page, { connect: 'refuses-token' });
    const dialog = await openReconnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText(/Trello refused this token/)).toBeVisible();
    await expect(dialog.getByLabel('API secret', { exact: true })).toHaveValue('');
  });
});

test.describe('BR-8: the not-created dialog', () => {
  test('TC-8.1: it shows Board, Webhook URL, what it listens for, Not created, Cancel and Create webhook', async ({
    page,
  }) => {
    const dialog = await openDialog(page, {});
    await expect(dialog.getByText('Board:')).toContainText('Roadmap');
    await expect(dialog.getByText('Webhook URL', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy Webhook URL' })).toBeVisible();
    await expect(dialog.getByText(/Listens for\s+card comments/)).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeEnabled();
  });

  test('TC-8.2: the copy control copies the Webhook URL', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const dialog = await openDialog(page, {});
    const url = await dialog.getByText(/^https:\/\/agentdesk\.example\.test\/webhooks\//).innerText();
    await dialog.getByRole('button', { name: 'Copy Webhook URL' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  });

  test('TC-8.3: while the status is read a skeleton says Checking Trello and no action shows', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: '/webhook-configuration$', times: 1, hold: true });
    await seed(page, {});
    await openConnections(page);
    const dialog = await openWebhook(page);
    await expect(dialog.getByText('Checking Trello…')).toBeVisible();
    await expect(dialog.getByText('Not created')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest: () => void }).__releaseHeldRequest());
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
  });

  test('TC-8.4: Cancel closes the dialog and creates nothing', async ({ page }) => {
    const dialog = await openDialog(page, {});
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    const again = await openWebhook(page);
    await expect(again.getByText('Not created', { exact: true })).toBeVisible();
  });
});

test.describe('BR-9: an active webhook is read-only', () => {
  test('TC-9.1: Active on Trello offers Remove from Trello and Close, no Create', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' });
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove from Trello' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toHaveCount(0);
  });

  test('TC-9.2: no way to create a second webhook; one webhook row only', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' });
    await expect(dialog.getByRole('button', { name: /create/i })).toHaveCount(0);
    await expect(dialog.getByText('Active on Trello')).toHaveCount(1);
    await expect(dialog.getByRole('listitem')).toHaveCount(0);
  });

  test('TC-9.3: Close closes the dialog and changes nothing', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    const again = await openWebhook(page);
    await expect(again.getByText('Active on Trello', { exact: true })).toBeVisible();
  });
});

test.describe('BR-10: Create keeps the mode', () => {
  test('TC-10.1: Create webhook toasts, keeps the dialog open and shows Active', async ({ page }) => {
    await answerRequest(page, { method: 'POST', path: '/webhooks$', times: 1, hold: true });
    const dialog = await openDialog(page, {});
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByRole('button', { name: 'Creating…' })).toBeVisible();
    await releaseHeldRequest(page);
    await expect(toast(page, 'Webhook created.')).toBeVisible();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove from Trello' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
  });

  test('TC-10.2: after Create the mode is still Polling and Webhook is selectable', async ({ page }) => {
    const dialog = await openDialog(page, {});
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
    const pane = await editBoard(page);
    await expect(paneSelect(pane, 'Trigger mode')).toContainText('Polling');
    await expectMode(pane, 'Webhook', 'enabled');
  });

  test('TC-10.3: with no webhook created Webhook is not selectable', async ({ page }) => {
    await seed(page, {});
    await openConnections(page);
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
    const pane = await editBoard(page);
    await expect(paneSelect(pane, 'Trigger mode')).toContainText('Polling');
    await expectMode(pane, 'Webhook', 'disabled');
  });

  test('TC-10.4: a webhook another admin created first shows one Active webhook', async ({ page }) => {
    const dialog = await openDialog(page, { create: 'already-there' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Active on Trello')).toHaveCount(1);
    await expect(dialog.getByRole('listitem')).toHaveCount(0);
  });
});

test.describe('BR-12: Remove with confirm and cancel', () => {
  test('TC-12.1: Remove from Trello asks first, with Cancel focused', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await expect(dialog.getByText('Remove the webhook from Trello? The board goes back to Polling.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
  });

  test('TC-12.2: confirming removes it, toasts, shows Not created and the board on Polling', async ({ page }) => {
    await answerRequest(page, { method: 'DELETE', path: '/webhooks/[^/]+$', times: 1, hold: true });
    const dialog = await openDialog(page, { status: 'active' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Removing…' })).toBeVisible();
    await releaseHeldRequest(page);
    await expect(toast(page, 'Webhook removed. The board is on Polling.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
  });

  test('TC-12.3: Cancel on the confirmation keeps Active and the Webhook mode', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Webhook removed/)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Webhook')).toBeVisible();
  });

  test('TC-12.4: Escape on the confirmation deletes nothing', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    const again = await openWebhook(page);
    await expect(again.getByText('Active on Trello', { exact: true })).toBeVisible();
  });
});

test.describe('BR-13: a webhook deleted in Trello', () => {
  test('TC-13.1: the next open shows Not created with Create webhook', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'gone' });
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const again = await openWebhook(page);
    await expect(again.getByText('Not created', { exact: true })).toBeVisible();
    await expect(again.getByRole('button', { name: 'Create webhook' })).toBeVisible();
  });

  test('TC-13.2: a Webhook board shows the not-set-up problem with Use Polling and keeps its mode', async ({
    page,
  }) => {
    const dialog = await openDialog(page, { status: 'gone' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const again = await openWebhook(page);
    await expect(again.getByText('Not created', { exact: true })).toBeVisible();
    await again.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardBlock(page).getByText(NOT_SET_UP)).toBeVisible();
    await expect(boardBlock(page).getByRole('button', { name: 'Use Polling, every 10 min' })).toBeVisible();
    await expect(boardMode(page, 'Webhook')).toBeVisible();
  });

  test('TC-13.3: a Polling board shows no not-set-up problem', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'gone' });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const again = await openWebhook(page);
    await expect(again.getByText('Not created', { exact: true })).toBeVisible();
    await again.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
    await expect(page.getByText(NOT_SET_UP)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Use Polling, every 10 min' })).toHaveCount(0);
  });
});

test.describe('BR-15: a webhook left on an old board', () => {
  test('TC-15.1: the old board row has its own Remove and Create stays available', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'old-board' });
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByText('A webhook is still on Backlog.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove the webhook on Backlog' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeEnabled();
  });

  test('TC-15.2: removing the old one confirms without Polling and toasts Webhook removed.', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'old-board' });
    await dialog.getByRole('button', { name: 'Remove the webhook on Backlog' }).click();
    await expect(dialog.getByText('Remove the webhook on Backlog from Trello?')).toBeVisible();
    await expect(dialog.getByText(/Polling/)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Webhook removed.')).toBeVisible();
    await expect(dialog.getByText('A webhook is still on Backlog.')).toHaveCount(0);
  });

  test('TC-15.3: removing the old one leaves the current webhook and the mode alone', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active-and-old-board' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove the webhook on Backlog' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Webhook removed.')).toBeVisible();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Webhook')).toBeVisible();
  });

  test('TC-15.4: Create for the new board keeps the old board row', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'old-board' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await expect(dialog.getByText('A webhook is still on Backlog.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove the webhook on Backlog' })).toBeVisible();
  });

  test('TC-15.5: with the board cleared the old board row is still shown with its Remove', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'old-board' }, 'managed-board-no-board');
    await expect(dialog.getByText('A webhook is still on Backlog.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove the webhook on Backlog' })).toBeVisible();
  });
});

test.describe('BR-16: no board picked', () => {
  test('TC-16.1: the dialog asks for a board first and Create is not possible', async ({ page }) => {
    await seed(page, {}, 'managed-board-no-board');
    await openConnections(page);
    const dialog = await openWebhook(page);
    await expect(dialog.getByText('Pick a board on Sources first.')).toBeVisible();
    await expect(dialog.getByRole('link', { name: /Sources/ })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeDisabled();
  });

  test('TC-16.2: the link opens Sources', async ({ page }) => {
    await seed(page, {}, 'managed-board-no-board');
    await openConnections(page);
    const dialog = await openWebhook(page);
    await dialog.getByRole('link', { name: /Sources/ }).click();
    await expect(page).toHaveURL(/\/desk\/sources$/);
    await expect(page.getByRole('heading', { name: 'Repository', exact: true })).toBeVisible();
  });
});

test.describe('BR-17: Create refused for the key or token', () => {
  test('TC-17.1: the dialog says to reconnect and Create is available again', async ({ page }) => {
    const dialog = await openDialog(page, { create: 'key-refused' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(
      dialog.getByText("Trello refused the connection's credentials. Reconnect this connection."),
    ).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeEnabled();
  });
});

test.describe('BR-19: Trello cannot reach Agent Desk or does not answer', () => {
  test('TC-19.1: unreachable says it needs a public address', async ({ page }) => {
    const dialog = await openDialog(page, { create: 'unreachable' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Trello could not reach Agent Desk. It needs a public address.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
  });

  test('TC-19.2: no answer says Trello did not answer', async ({ page }) => {
    const dialog = await openDialog(page, { create: 'no-answer' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Trello did not answer. Try again.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
  });
});

test.describe('BR-20: Configure webhook needs connection:create', () => {
  const access = (assignments: unknown[]) => ({
    userId: 'user-alice',
    platformAdmin: false,
    assignments,
  });
  const admin = (projectId: string) => ({
    roleKey: 'project-admin',
    scope: { type: 'project', projectId },
    permissions: [
      { permission: 'connection:read', condition: 'any' },
      { permission: 'connection:create', condition: 'any' },
    ],
  });

  test('TC-20.1: an admin has Configure webhook in the row menu', async ({ page }) => {
    await seed(page, {});
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for Trello connection' }).click();
    await expect(page.getByRole('button', { name: 'Configure webhook', exact: true })).toBeVisible();
  });

  const cannotReach = async (page: Page, role: 'member' | 'viewer') => {
    await answerJson(page, [
      {
        path: '/api/me/access$',
        body: access([
          { roleKey: `project-${role}`, scope: { type: 'project', projectId: INVOICER_API }, permissions: [] },
        ]),
      },
    ]);
    await seed(page, {});
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Configure webhook' })).toHaveCount(0);
  };

  test('TC-20.2: a project member cannot reach the Connections page', async ({ page }) => {
    await cannotReach(page, 'member');
  });

  test('TC-20.3: a project viewer cannot reach the Connections page', async ({ page }) => {
    await cannotReach(page, 'viewer');
  });

  test('TC-20.4: an admin of another project only gets no Connections page for this one', async ({ page }) => {
    await answerJson(page, [{ path: '/api/me/access$', body: access([admin(OTHER_PROJECT)]) }]);
    await seed(page, {});
    await page.goto(CONNECTIONS);
    // Another project's data is not shown and does not exist for this admin (BR-21): no page, no menu item.
    await expect(page.getByRole('heading', { name: 'Page not found', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Connections', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Configure webhook' })).toHaveCount(0);
  });
});

test.describe('BR-26: Trello does not answer on Connect', () => {
  test('TC-26.1: a banner says Trello did not answer, not refused', async ({ page }) => {
    await seed(page, { connect: 'unavailable' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Trello did not answer. Try again in a moment.')).toBeVisible();
    await expect(dialog.getByText(/refused/i)).toHaveCount(0);
    await expect(rowOf(page)).toHaveCount(0);
  });

  test('TC-26.2: pressing Connect again connects', async ({ page }) => {
    await seed(page, { connect: 'unavailable' }, 'no-plugin');
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Trello did not answer. Try again in a moment.')).toBeVisible();
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(toast(page, 'Connected Trello.')).toBeVisible();
  });
});

const pending = (page: Page): Promise<void> =>
  answerRequest(page, { method: 'POST', path: '/connections$', times: 1, hold: true });

const closeButton = (pane: Locator): Locator => pane.getByRole('button', { name: 'Close', exact: true });

test.describe('Add pane BR-7: a refused field value', () => {
  test('TC-7.2: the refusal shows under the refused field, the pane stays and the secret is empty', async ({
    page,
  }) => {
    await seed(page, { connect: 'refuses-key' }, 'no-plugin');
    const pane = await openConnect(page);
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    const key = pane.getByLabel('API key', { exact: true });
    await expect(key).toHaveAttribute('aria-invalid', 'true');
    await expect(key).toHaveAccessibleDescription(/Trello refused this API key\./);
    await expect(pane).toBeVisible();
    await expect(key).toHaveValue('key-abc');
    await expect(pane.getByLabel('API token', { exact: true })).toHaveValue('');
    await expect(pane.getByLabel('API secret', { exact: true })).toHaveValue('');
  });
});

test.describe('Add pane BR-10: while the connect request is held', () => {
  async function save(page: Page): Promise<Locator> {
    await seed(page, {}, 'no-plugin');
    await pending(page);
    const pane = await openConnect(page);
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(pane.getByRole('button', { name: 'Connecting…' })).toBeVisible();
    return pane;
  }

  test('TC-10.1: every field is read only', async ({ page }) => {
    const pane = await save(page);
    for (const label of ['API key', 'API secret', 'API token']) {
      await expect(pane.getByLabel(label, { exact: true })).toHaveAttribute('readonly', '');
    }
  });

  test('TC-10.2: Close does not close the pane', async ({ page }) => {
    const pane = await save(page);
    await closeButton(pane).click();
    await expect(pane).toBeVisible();
  });

  test('TC-10.3: Escape does not close the pane', async ({ page }) => {
    const pane = await save(page);
    await page.keyboard.press('Escape');
    await expect(pane).toBeVisible();
  });

  test('TC-10.4: releasing the response with success closes the pane with the Connected toast', async ({ page }) => {
    const pane = await save(page);
    await releaseHeldRequest(page);
    await expect(toast(page, 'Connected Trello.')).toBeVisible();
    await expect(pane).toBeHidden();
  });
});

test.describe('Add pane BR-14: Reconnect', () => {
  test('TC-14.1: valid fields close the pane, toast Connected and the row reads Working', async ({ page }) => {
    await seed(page, {}, 'managed-board-needs-reconnect');
    await openConnections(page);
    await expect(rowOf(page)).toContainText('Needs reconnect');
    const pane = await openReconnect(page);
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(toast(page, 'Connected Trello.')).toBeVisible();
    await expect(pane).toBeHidden();
    await expect(rowOf(page)).toContainText('Working');
  });

  test('TC-14.2: a managed webhook shows the reconnect note; changed credentials remove the webhook and set Polling', async ({
    page,
  }) => {
    await seed(page, { status: 'active' }, 'managed-board-webhook-mode');
    const pane = await openReconnect(page);
    await expect(pane.getByText(/New credentials remove the webhook and set the board to Polling/)).toBeVisible();
    await fillConnect(pane, { key: 'key-new', secret: 'secret-new', token: 'token-new' });
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(toast(page, 'Connected Trello.')).toBeVisible();
    await expect(pane).toBeHidden();
    await expect(rowOf(page)).toContainText('Working');

    const hook = await openWebhook(page);
    await expect(hook.getByText('Not created', { exact: true })).toBeVisible();
    await expect(hook.getByText('Active on Trello', { exact: true })).toHaveCount(0);
    // The webhook secret is kept: the dialog shows no "signing secret is not set" note.
    await expect(hook.getByText(/signing secret is not set/)).toHaveCount(0);
    await hook.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
  });
});

test.describe('#772: a board with no automatic trigger is not promised Polling', () => {
  /** Saves the board with no automatic trigger on Sources, keeping the page session, and returns to Connections. */
  async function boardOff(page: Page): Promise<void> {
    await seed(page, { status: 'active' });
    await openConnections(page);
    await goToRepoBoard(page);
    const pane = await editBoard(page);
    await pickOption(pane, 'Trigger mode', 'No automatic trigger');
    await pane.getByRole('button', { name: 'Save board' }).click();
    await expect(boardBlock(page).getByText('No automatic trigger', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  }

  test('#772: the remove confirmation and toast keep the board on no automatic trigger', async ({ page }) => {
    await boardOff(page);
    const dialog = await openWebhook(page);
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await expect(
      dialog.getByText('Remove the webhook from Trello? The board stays on No automatic trigger.'),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Webhook removed.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardBlock(page).getByText('No automatic trigger', { exact: true })).toBeVisible();
  });

  test('#772: removing the webhook from Sources keeps the board on no automatic trigger', async ({ page }) => {
    await seed(page, {});
    await openConnections(page);
    await goToRepoBoard(page);
    let pane = await editBoard(page);
    await pickOption(pane, 'Trigger mode', 'No automatic trigger');
    await pane.getByRole('button', { name: 'Save board' }).click();
    await expect(boardBlock(page).getByText('No automatic trigger', { exact: true })).toBeVisible();

    pane = await editBoard(page);
    await pane.getByRole('button', { name: 'Set up webhook' }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(toast(page, 'Webhook created.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await expect(
      dialog.getByText('Remove the webhook from Trello? The board stays on No automatic trigger.'),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Webhook removed.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(toast(page, 'Webhook removed. The board is on Polling.')).toHaveCount(0);
  });

  test('#772: the reconnect note says the board stays on no automatic trigger', async ({ page }) => {
    await boardOff(page);
    await rowOf(page).getByRole('button', { name: 'Actions for Trello connection' }).click();
    await page
      .getByRole('dialog', { name: 'Actions for Trello connection' })
      .getByRole('button', { name: 'Reconnect', exact: true })
      .click();
    const pane = page.getByRole('complementary');
    await expect(
      pane.getByText(/New credentials remove the webhook\. The board stays on No automatic trigger\./),
    ).toBeVisible();
    await expect(pane.getByText(/set the board to Polling/)).toHaveCount(0);
  });
});

test.describe('Add pane BR-15: a failed save leaves the pane open', () => {
  test('TC-15.1: a provider refusal shows a whole-form message with the Request ID', async ({ page }) => {
    await seed(page, { connect: 'refuses-no-field' }, 'no-plugin');
    const pane = await openConnect(page);
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(pane.getByRole('alert')).toContainText('Trello refused the key or token');
    await expect(pane.getByRole('alert')).toContainText(/Request ID: \S+/);
    await expect(pane).toBeVisible();
  });

  test('TC-15.3: an unexpected error shows a whole-form message, the pane stays and the secret is empty', async ({
    page,
  }) => {
    await seed(page, {}, 'no-plugin');
    await answerRequest(page, {
      method: 'POST',
      path: '/connections$',
      times: 1,
      problem: { status: 500, title: 'Internal server error' },
    });
    const pane = await openConnect(page);
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(pane.getByRole('alert')).toContainText('Could not connect to Trello');
    await expect(pane).toBeVisible();
    await expect(pane.getByLabel('API secret', { exact: true })).toHaveValue('');
  });
});

test.describe('Add pane BR-21: the header names the plugin', () => {
  test('TC-21.5: the header still reads Add connection and the plugin while saving and with the error shown', async ({
    page,
  }) => {
    await seed(page, { connect: 'refuses-key' }, 'no-plugin');
    await pending(page);
    const pane = await openConnect(page);
    const header = pane.getByRole('heading', { level: 2 });
    await fillConnect(pane);
    await pane.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(pane.getByRole('button', { name: 'Connecting…' })).toBeVisible();
    await expect(header).toHaveAccessibleName('Add connection Trello');
    await expect(header).toContainText('·');
    await releaseHeldRequest(page);
    await expect(pane.getByLabel('API key', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(header).toHaveAccessibleName('Add connection Trello');
    await expect(header).toContainText('·');
  });
});

test.describe('BR-29: Remove fails', () => {
  test('TC-29.1: an error shows, the webhook is still Active and the mode is Webhook', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active', remove: 'fails' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(dialog.getByText('Could not remove the webhook. Nothing was changed. Try again.')).toBeVisible();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Webhook')).toBeVisible();
  });

  test('TC-29.2: Remove again succeeds', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'active', remove: 'fails' }, 'managed-board-webhook-mode');
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(dialog.getByText('Could not remove the webhook. Nothing was changed. Try again.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Webhook removed. The board is on Polling.')).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
  });
});

test.describe('BR-30: the status check fails', () => {
  test('TC-30.1: a load error with Try again, never Not created', async ({ page }) => {
    await seed(page, { status: 'read-fails' });
    await openConnections(page);
    const dialog = await openWebhook(page);
    await expect(dialog.getByText('Could not check the webhook at Trello.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(dialog.getByText('Not created')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Remove from Trello' })).toHaveCount(0);
  });

  test('TC-30.2: Try again after recovery shows Not created with Create webhook', async ({ page }) => {
    await seed(page, { status: 'read-fails' });
    await openConnections(page);
    const dialog = await openWebhook(page);
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeVisible();
  });
});

test.describe('BR-35: Remove on a webhook already deleted in Trello', () => {
  const NOTICE = 'This webhook was already deleted in Trello';

  async function removeCurrent(dialog: Locator): Promise<void> {
    await dialog.getByRole('button', { name: 'Remove from Trello' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  }

  test('TC-35.1: the notice shows, Not created shows, and there is no error or success toast', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'gone' }, 'managed-board-webhook-mode');
    await removeCurrent(dialog);
    await expect(dialog.getByText(NOTICE)).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/Could not remove/)).toHaveCount(0);
    await expect(page.getByText(/^Webhook removed/)).toHaveCount(0);
  });

  test('TC-35.2: the Webhook mode is unchanged and Use Polling shows', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'gone' }, 'managed-board-webhook-mode');
    await removeCurrent(dialog);
    await expect(dialog.getByText(NOTICE)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Webhook')).toBeVisible();
    await expect(boardBlock(page).getByRole('button', { name: 'Use Polling, every 10 min' })).toBeVisible();
  });

  test('TC-35.3: on a Polling board the notice shows and the mode stays Polling', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'gone' });
    await removeCurrent(dialog);
    await expect(dialog.getByText(NOTICE)).toBeVisible();
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
  });

  test('TC-35.4: an old-board webhook already deleted shows the notice and its row goes', async ({ page }) => {
    const dialog = await openDialog(page, { status: 'old-board', remove: 'not-found' });
    await dialog.getByRole('button', { name: 'Remove the webhook on Backlog' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(dialog.getByText(NOTICE)).toBeVisible();
    await expect(dialog.getByText('A webhook is still on Backlog.')).toHaveCount(0);
    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Webhook removed/)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(boardMode(page, 'Polling')).toBeVisible();
  });
});

test.describe('regression: the manual webhook dialog', () => {
  test('a manual provider still opens the secret dialog with Generate and Save, and no managed content', async ({
    page,
  }) => {
    await seedLists(page, { runs: { total: 3 } });
    await page.addInitScript(([k, v]) => sessionStorage.setItem(k, v), [PROJECT_KEY, 'same-connection'] as const);
    await openConnections(page);
    await page
      .getByRole('listitem', { name: 'GitHub connection' })
      .getByRole('button', { name: 'Actions for GitHub connection' })
      .click();
    await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
    await expect(dialog.getByLabel('Webhook secret')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Generate' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeVisible();
    await expect(dialog.getByText('Not created')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toHaveCount(0);
    await expect(dialog.getByText('Checking')).toHaveCount(0);
  });
});
