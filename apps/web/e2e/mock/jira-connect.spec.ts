import { expect, test, type Locator, type Page } from '@playwright/test';
import { MANAGED_WEBHOOK_SCENARIO_KEY, type ManagedWebhookScenario } from '../../src/mocks/msw/connections';
import { INVOICER_API, ORG, answerJson, seedLists, setProjectConnectionsScenario } from './mock';
import { closeSelect, expectMode, openSelect, paneSelect } from '../select';

/*
 * The Jira connect and Configure webhook dialogs and the connection row menu, mocked (jira-connector-parity BR-1 to
 * BR-8, BR-10, BR-16, BR-17, BR-18). The Jira texts are data in the mock catalog (src/mocks/dto/providers.ts: `jira`);
 * how Jira answers on Connect (401, 403 or CAPTCHA, no answer, scoped token) is chosen with the managed-webhook scenario
 * key (src/mocks/msw/connections.ts: `connect`). Not e2e here: BR-9, BR-12 to BR-15 (unit and API integration).
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const SITE = 'https://your-team.atlassian.net';
const EMAIL = 'you@example.com';
const TOKEN = 'test-token-not-real';
const AGENT_CONNECTION_TAB = `/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`;
const JIRA_WEBHOOK_TIP =
  'Creating a webhook in Jira needs the Administer Jira permission. Agent Desk cannot create it for you: you set it up by hand with Configure webhook.';
const JIRA_RUNBOOK = 'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md';
const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';

const HELP = {
  site: 'The address you open Jira at, like https://your-team.atlassian.net. No path.',
  email: 'The email of the Atlassian account that owns the token.',
  token: 'Create it in your Atlassian account.',
};
const MESSAGE = {
  site: 'Enter your Jira site address.',
  email: 'Enter the account email.',
  token: 'Enter the API token.',
  notCloud: 'Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.',
  tokenRefused: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.',
};
const BANNER = {
  title: 'Jira would not let this account in',
  body: 'The account lacks permission or is locked. Sign in to Jira once in a browser, then try again.',
};

type JiraProject = 'no-plugin' | 'jira-webhook' | 'jira-webhook-saved';

/** Chooses the project's connections and how Jira answers on Connect, before the page loads. */
async function seed(page: Page, project: JiraProject, jira: ManagedWebhookScenario = {}): Promise<void> {
  await setProjectConnectionsScenario(page, project);
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [MANAGED_WEBHOOK_SCENARIO_KEY, JSON.stringify(jira)] as const,
  );
  await seedLists(page, { runs: { total: 3 } });
}

async function openConnections(page: Page): Promise<void> {
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

const jiraRow = (page: Page): Locator =>
  page.getByRole('region', { name: 'Connectors list' }).getByRole('listitem', { name: 'Jira connection' });

async function openConnect(page: Page): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
  await pane.getByRole('radio', { name: 'Jira', exact: true }).click();
  await expect(pane.getByRole('heading', { level: 2 })).toContainText('Jira');
  return pane;
}

async function openRowMenu(page: Page): Promise<void> {
  await openConnections(page);
  await jiraRow(page).getByRole('button', { name: 'Actions for Jira connection' }).click();
}

async function openReconnect(page: Page): Promise<Locator> {
  await openRowMenu(page);
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Reconnect Jira', level: 2 })).toBeVisible();
  return pane;
}

async function openWebhook(page: Page): Promise<Locator> {
  await openRowMenu(page);
  await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Webhook URL', { exact: true })).toBeVisible();
  return dialog;
}

const site = (dialog: Locator): Locator => dialog.getByLabel('Jira site', { exact: true });
const email = (dialog: Locator): Locator => dialog.getByLabel('Account email', { exact: true });
const token = (dialog: Locator): Locator => dialog.getByLabel('API token', { exact: true });

async function fill(dialog: Locator, values: { site?: string; email?: string; token?: string } = {}): Promise<void> {
  await site(dialog).fill(values.site ?? SITE);
  await email(dialog).fill(values.email ?? EMAIL);
  await token(dialog).fill(values.token ?? TOKEN);
}

const connect = (dialog: Locator): Locator => dialog.getByRole('button', { name: 'Connect', exact: true });

/** The text as a regex: a field's description also holds its other hint ("Stored encrypted. It is never shown again."). */
const described = (text: string): RegExp => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

/** What the field says is wrong with it: set by the dialog as `aria-invalid`, with the message in its description. */
async function expectInvalid(field: Locator, message: string): Promise<void> {
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(described(message));
}
async function expectNoFieldError(field: Locator): Promise<void> {
  await expect(field).not.toHaveAttribute('aria-invalid', 'true');
}

/** Closes the dialog and checks the list has no Jira connection: nothing was saved. */
async function expectNothingSaved(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await expect(jiraRow(page)).toHaveCount(0);
}

async function expectHelp(dialog: Locator): Promise<void> {
  await expect(site(dialog)).toHaveAccessibleDescription(described(HELP.site));
  await expect(email(dialog)).toHaveAccessibleDescription(described(HELP.email));
  await expect(token(dialog)).toHaveAccessibleDescription(described(HELP.token));
  const link = dialog.getByRole('link', { name: 'Create an API token' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', TOKEN_PAGE);
}

test.describe('Jira BR-1 and BR-2: help on each field', () => {
  test('TC-1.1: Connect shows Jira site, Account email and API token, each with its help and the token link', async ({
    page,
  }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await expect(site(dialog)).toBeVisible();
    await expect(email(dialog)).toBeVisible();
    await expect(token(dialog)).toBeVisible();
    await expectHelp(dialog);
  });

  test('TC-1.2: Reconnect shows the same three help lines and the link', async ({ page }) => {
    await seed(page, 'jira-webhook');
    const dialog = await openReconnect(page);
    await expectHelp(dialog);
  });

  test('TC-2.1: the API token help says a scoped token works and needs the two scopes', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await expect(token(dialog)).toHaveAccessibleDescription(/scoped token/i);
    await expect(token(dialog)).toHaveAccessibleDescription(/read:jira-work/);
    await expect(token(dialog)).toHaveAccessibleDescription(/read:jira-user/);
    await expect(token(dialog)).toHaveAccessibleDescription(/write:jira-work/);
  });
});

test.describe('Jira BR-3: empty site, email or token', () => {
  test('TC-3.1: all three empty shows a message on each field and saves nothing', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await connect(dialog).click();
    await expectInvalid(site(dialog), MESSAGE.site);
    await expectInvalid(email(dialog), MESSAGE.email);
    await expectInvalid(token(dialog), MESSAGE.token);
    await expectNothingSaved(page, dialog);
  });

  test('TC-3.2: only the empty Jira site shows its message', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await email(dialog).fill(EMAIL);
    await token(dialog).fill(TOKEN);
    await connect(dialog).click();
    await expectInvalid(site(dialog), MESSAGE.site);
    await expectNoFieldError(email(dialog));
    await expectNoFieldError(token(dialog));
    await expectNothingSaved(page, dialog);
  });

  test('TC-3.3: only the empty Account email shows its message', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await site(dialog).fill(SITE);
    await token(dialog).fill(TOKEN);
    await connect(dialog).click();
    await expectInvalid(email(dialog), MESSAGE.email);
    await expectNoFieldError(site(dialog));
    await expectNoFieldError(token(dialog));
    await expectNothingSaved(page, dialog);
  });

  test('TC-3.4: only the empty API token shows its message', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await site(dialog).fill(SITE);
    await email(dialog).fill(EMAIL);
    await connect(dialog).click();
    await expectInvalid(token(dialog), MESSAGE.token);
    await expectNoFieldError(site(dialog));
    await expectNoFieldError(email(dialog));
    await expectNothingSaved(page, dialog);
  });
});

test.describe('Jira BR-4: the site must be an Atlassian Cloud address', () => {
  for (const [id, label, value] of [
    ['TC-4.1', 'another host', 'https://jira.example.com'],
    ['TC-4.2', 'a path', 'https://your-team.atlassian.net/jira'],
    ['TC-4.3', 'a port', 'https://your-team.atlassian.net:8443'],
  ] as const) {
    test(`${id}: ${label} shows the Atlassian Cloud message on Jira site and saves nothing`, async ({ page }) => {
      await seed(page, 'no-plugin');
      const dialog = await openConnect(page);
      await fill(dialog, { site: value });
      await connect(dialog).click();
      await expectInvalid(site(dialog), MESSAGE.notCloud);
      await expectNothingSaved(page, dialog);
    });
  }

  test('TC-4.4: an Atlassian Cloud address shows no error and the connection is added', async ({ page }) => {
    await seed(page, 'no-plugin');
    const dialog = await openConnect(page);
    await fill(dialog);
    await connect(dialog).click();
    await expect(dialog).toBeHidden();
    await expect(jiraRow(page)).toBeVisible();
  });
});

test.describe('Jira BR-5 to BR-7: how Jira answers on Connect', () => {
  test('TC-5.1: a 401 puts the refusal on the API token field and clears it', async ({ page }) => {
    await seed(page, 'no-plugin', { connect: 'refuses-token' });
    const dialog = await openConnect(page);
    await fill(dialog);
    await connect(dialog).click();
    await expectInvalid(token(dialog), MESSAGE.tokenRefused);
    await expect(token(dialog)).toHaveValue('');
    await expectNoFieldError(site(dialog));
    await expectNoFieldError(email(dialog));
    await expect(dialog.getByText(BANNER.title)).toHaveCount(0);
    await expectNothingSaved(page, dialog);
  });

  for (const [id, label] of [
    ['TC-6.1', '403'],
    ['TC-6.2', 'CAPTCHA lockout'],
  ] as const) {
    test(`${id}: ${label} shows the banner for the whole form, never "token refused"`, async ({ page }) => {
      await seed(page, 'no-plugin', { connect: 'refuses-no-field' });
      const dialog = await openConnect(page);
      await fill(dialog);
      await connect(dialog).click();
      const banner = dialog.getByRole('alert');
      await expect(banner).toContainText(BANNER.title);
      await expect(banner).toContainText(BANNER.body);
      await expectNoFieldError(site(dialog));
      await expectNoFieldError(email(dialog));
      await expectNoFieldError(token(dialog));
      await expect(token(dialog)).toHaveValue('');
      await expect(dialog.getByText(/refused the email or token/)).toHaveCount(0);
      await expectNothingSaved(page, dialog);
    });
  }

  test('TC-7.1: no answer shows the "did not answer" banner, not the refused one', async ({ page }) => {
    await seed(page, 'no-plugin', { connect: 'unavailable' });
    const dialog = await openConnect(page);
    await fill(dialog);
    await connect(dialog).click();
    await expect(dialog.getByRole('alert')).toContainText(/did not answer/i);
    await expect(dialog.getByText(BANNER.title)).toHaveCount(0);
    await expect(dialog.getByText(/refused the email or token/)).toHaveCount(0);
    await expectNoFieldError(token(dialog));
    await expectNothingSaved(page, dialog);
  });
});

test.describe('Jira BR-8: a valid connect', () => {
  async function connectedRow(page: Page, scenario: ManagedWebhookScenario): Promise<void> {
    await seed(page, 'no-plugin', scenario);
    const dialog = await openConnect(page);
    await fill(dialog);
    await connect(dialog).click();
    await expect(dialog).toBeHidden();
    await expect(jiraRow(page)).toBeVisible();
    await expect(jiraRow(page).getByText('Working', { exact: true })).toBeVisible();
    await jiraRow(page).getByRole('button', { name: 'Actions for Jira connection' }).click();
    // Configure webhook is offered, but no webhook is set up: its dialog has no saved note.
    await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
    const webhook = page.getByRole('dialog', { name: 'Configure webhook' });
    await expect(webhook.getByText('Webhook URL', { exact: true })).toBeVisible();
    await expect(webhook.getByText(/A secret is saved/)).toHaveCount(0);
    await webhook.getByRole('button', { name: 'Cancel' }).click();
  }

  async function expectProjectsPickable(page: Page): Promise<void> {
    await page.getByRole('link', { name: 'Repository and board' }).click();
    await expect(page.getByRole('heading', { name: 'Repository', exact: true })).toBeVisible();
    await page.getByRole('region', { name: 'Board settings' }).getByRole('button', { name: 'Choose board' }).click();
    const board = page.getByRole('complementary', { name: 'Edit board' });
    await board.getByLabel('Connection').selectOption({ label: 'Jira · your-team.atlassian.net' });
    const picker = await openSelect(board, 'Board');
    await expect(picker.getByRole('radio', { name: /Acme product board/ })).toBeVisible();
    await expect(picker.getByRole('radio', { name: /Billing/ })).toBeVisible();
    // No mode was chosen by the connect: nothing is set on Webhook.
    await closeSelect(board, 'Board');
    await expect(paneSelect(board, 'Trigger mode')).toContainText('Polling');
    await expect(paneSelect(board, 'Trigger mode')).not.toContainText('Webhook');
  }

  test('TC-8.1: the row is Working, the Jira projects are pickable, no webhook and no Webhook mode', async ({
    page,
  }) => {
    await connectedRow(page, {});
    await expectProjectsPickable(page);
  });

  test('TC-8.2: a scoped token that only the gateway accepts gives the same result', async ({ page }) => {
    await connectedRow(page, { connect: 'accepts-scoped-token-only' });
    await expectProjectsPickable(page);
  });
});

test.describe('Jira BR-10 and BR-17: the Configure webhook dialog', () => {
  test('TC-10.1: the dialog shows the URL, event, JQL hint, steps and an empty secret field; the tip and runbook link are on the trigger mode', async ({
    page,
  }) => {
    await seed(page, 'jira-webhook');
    await openConnections(page);
    const dialog = await openWebhook(page);
    await expect(dialog.getByRole('button', { name: /Copy Webhook URL/ })).toBeVisible();
    await expect(dialog.getByText('Events', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Comment created', { exact: true })).toBeVisible();
    await expect(dialog.getByText('JQL filter (optional)', { exact: true })).toBeVisible();
    await expect(dialog.getByText('project = <KEY>', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('listitem')).toHaveCount(4);
    await expect(dialog.getByLabel('Webhook secret', { exact: true })).toHaveValue('');
    await expect(dialog.getByRole('button', { name: 'Generate' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy secret' })).toBeVisible();
    await expect(dialog.getByText(/A secret is saved/)).toHaveCount(0);

    // The Administer Jira tip and the runbook link are on the Board's trigger mode, not in the dialog.
    await expect(dialog.getByText(/Administer Jira/)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.goto(AGENT_CONNECTION_TAB);
    await page.getByRole('region', { name: 'Board settings' }).getByRole('button', { name: 'Edit board' }).click();
    const board = page.getByRole('complementary', { name: 'Edit board' });
    await expectMode(board, 'Webhook', 'disabled');
    await expect(board.getByText(JIRA_WEBHOOK_TIP)).toBeVisible();
    await expect(board.getByRole('link', { name: 'Setup guide' })).toHaveAttribute('href', JIRA_RUNBOOK);
  });

  test('TC-10.2: Generate fills the secret and Copy secret confirms the copy', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await seed(page, 'jira-webhook');
    await openConnections(page);
    const dialog = await openWebhook(page);
    const secret = dialog.getByLabel('Webhook secret', { exact: true });
    await expect(secret).toHaveValue('');
    await dialog.getByRole('button', { name: 'Generate' }).click();
    await expect(secret).not.toHaveValue('');
    await dialog.getByRole('button', { name: 'Copy secret' }).click();
    await expect(dialog.getByText(/copied/i)).toBeVisible();
  });

  test('TC-10.3: a saved secret shows the saved note and an empty secret field, never the secret', async ({ page }) => {
    await seed(page, 'jira-webhook-saved');
    await openConnections(page);
    const dialog = await openWebhook(page);
    await expect(dialog.getByText('A secret is saved. Enter or generate a new one to replace it.')).toBeVisible();
    await expect(dialog.getByLabel('Webhook secret', { exact: true })).toHaveValue('');
  });

  test('TC-17.1: Reconnect on a connection with a saved secret and Webhook mode has no removal note', async ({
    page,
  }) => {
    await seed(page, 'jira-webhook-saved');
    const dialog = await openReconnect(page);
    await expect(dialog.getByText(/remove the webhook/i)).toHaveCount(0);
    await expect(dialog.getByText(/New credentials/)).toHaveCount(0);
  });
});

test.describe('Jira BR-16: without connection:create', () => {
  const access = (role: 'member' | 'viewer') => ({
    userId: 'user-alice',
    platformAdmin: false,
    assignments: [
      {
        roleKey: `project-${role}`,
        scope: { type: 'project', projectId: INVOICER_API },
        permissions: [{ permission: 'connection:read', condition: 'any' }],
      },
    ],
  });

  for (const [id, role] of [
    ['TC-16.1', 'member'],
    ['TC-16.2', 'viewer'],
  ] as const) {
    test(`${id}: a project ${role} sees the row and no Connect, Reconnect or Configure webhook`, async ({ page }) => {
      await answerJson(page, [{ path: '/api/me/access$', body: access(role) }]);
      await seed(page, 'jira-webhook');
      await openConnections(page);
      await expect(jiraRow(page)).toBeVisible();
      await expect(jiraRow(page).getByText('Working', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Connect/ })).toHaveCount(0);
      const menu = jiraRow(page).getByRole('button', { name: 'Actions for Jira connection' });
      // Without connection:create the row has no actions at all: the menu button is not drawn, so no item can show.
      await expect(menu).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Configure webhook' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
    });
  }
});

test.describe('Jira BR-18: Disconnect', () => {
  test('TC-18.1: the Disconnect confirmation tells the admin to delete the old webhook', async ({ page }) => {
    await seed(page, 'jira-webhook-saved');
    await openRowMenu(page);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog', { name: /Disconnect/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/Delete the old webhook in the provider's settings\./)).toBeVisible();
  });

  test('TC-18.2: with Jira not answering, Disconnect still removes the connection', async ({ page }) => {
    await seed(page, 'jira-webhook-saved', { connect: 'unavailable' });
    await openRowMenu(page);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog', { name: /Disconnect/ });
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(jiraRow(page)).toHaveCount(0);
    await expect(page.getByText('Disconnected Jira.')).toBeVisible();
    // The case's "no error": nothing in the page announces a failure.
    await expect(page.getByRole('alert')).toHaveCount(0);
    // "It stays gone after a reload" cannot be seen here: the mock keeps no state across a reload. The apps/api
    // connections.int BR-18 case proves the row is deleted when Jira does not answer.
  });
});

test.describe('Pane BR-6 and BR-7: Jira fields, help and errors in the Add pane', () => {
  test('TC-6.3: Jira has one method, so the fields show straight away with their help', async ({ page }) => {
    await seed(page, 'no-plugin');
    const pane = await openConnect(page);
    await expect(pane.getByText('How should Agent Desk connect?')).toHaveCount(0);
    await expect(pane.getByRole('button', { name: 'Continue' })).toHaveCount(0);
    await expect(site(pane)).toBeVisible();
    await expect(email(pane)).toBeVisible();
    await expect(token(pane)).toBeVisible();
    await expectHelp(pane);
  });

  test('TC-6.6: saving with the API token empty shows the token message the form shows today', async ({ page }) => {
    await seed(page, 'no-plugin');
    const pane = await openConnect(page);
    await fill(pane, { token: '' });
    await connect(pane).click();
    await expectInvalid(token(pane), MESSAGE.token);
  });

  test('TC-7.1: a missing secret shows its error, keeps the typed text, and the pane stays open with no new row', async ({
    page,
  }) => {
    await seed(page, 'no-plugin');
    const pane = await openConnect(page);
    await site(pane).fill(SITE);
    await connect(pane).click();
    await expectInvalid(token(pane), MESSAGE.token);
    await expect(site(pane)).toHaveValue(SITE);
    await expect(pane.getByRole('heading', { name: /Jira/, level: 2 })).toBeVisible();
    await expectNothingSaved(page, pane);
  });

  test('TC-7.3: valid values show no field error and the connect succeeds', async ({ page }) => {
    await seed(page, 'no-plugin');
    const pane = await openConnect(page);
    await fill(pane);
    await expectNoFieldError(site(pane));
    await expectNoFieldError(email(pane));
    await expectNoFieldError(token(pane));
    await connect(pane).click();
    await expect(pane).toBeHidden();
    await expect(jiraRow(page)).toBeVisible();
  });
});
