import { expect, test, type Locator, type Page } from '@playwright/test';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { providersByType, providerFixtures } from '../../src/mocks/dto/providers';
import { MANAGED_WEBHOOK_SCENARIO_KEY, type ManagedWebhookScenario } from '../../src/mocks/msw/connections';
import {
  INVOICER_API,
  ORG,
  OTHER_PROJECT,
  answerJson,
  answerRequest,
  seedLists,
  setProjectConnectionsScenario,
} from './mock';

/*
 * The project's Connections page, mocked (BR-1, BR-2, BR-8, BR-9, BR-12, BR-16, BR-20, BR-21, BR-32, BR-36, BR-45,
 * BR-48, BR-49). The mock API holds the state of one page load: a full page load starts the scenario again, so a case
 * that follows a change on another page goes there through the side menu. The scenarios are in
 * src/mocks/msw/connections.ts: `repository-only` (GitHub on the repository), `github-and-jira` (GitHub repository,
 * Jira board), `same-connection` (GitHub on both), `plugin-without-repositories` (GitHub, used by neither),
 * `repository-needs-reconnect`, `platform-app-needs-reconnect`, `webhook-ready` and `webhook-not-ready` (GitHub on both, both sides on Webhook; the second connection's webhook is not
 * configured) and `no-plugin`. Configure webhook (BR-2 to BR-5, BR-19 of the webhook configuration spec) is at the end. The GitHub App fields are those of the mock catalog (src/mocks/dto/providers.ts).
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const BASE = `/o/${ORG}/p/${INVOICER_API}`;
const CONNECTIONS = `${BASE}/desk/connections`;
const LIST = `/api/projects/${INVOICER_API}/connections$`;

const PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8QuKUpRKfFLfRYC9AIKjbJTWit',
  '-----END RSA PRIVATE KEY-----',
  '',
].join('\n');
const pemFile = (name = 'harbor-labs-desk.private-key.pem') => ({
  name,
  mimeType: 'application/x-pem-file',
  buffer: Buffer.from(PEM),
});

const connectedRegion = (page: Page): Locator => page.getByRole('region', { name: 'Connected' });
const availableRegion = (page: Page): Locator => page.getByRole('region', { name: 'Available plugins' });
const rowOf = (page: Page, name = 'GitHub'): Locator =>
  connectedRegion(page).getByRole('listitem', { name: `${name} connection` });
/** One section of the Repository and board page: its heading and what follows it (the side menu has its own "Repository" region). */
const section = (page: Page, name: 'Repository' | 'Board'): Locator =>
  page
    .getByRole('main')
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

/** The project has finished runs only, so nothing is in progress (BR-20): a disconnect or a switch is not refused. */
const NO_RUNS_IN_PROGRESS = { runs: { total: 3 } };

async function openConnections(page: Page): Promise<void> {
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

/** The side menu of the project, so a case moves between pages without a reload (a reload starts the scenario again). */
async function goToRepoBoard(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Repository and board' }).click();
  await expect(page.getByRole('heading', { name: 'Repository', exact: true })).toBeVisible();
}

async function openDisconnect(page: Page, row: Locator, name = 'GitHub'): Promise<Locator> {
  await row.getByRole('button', { name: `Actions for ${name} connection` }).click();
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Disconnect ${name}?` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Connect on the GitHub card, the GitHub App method, to the step with its fields. */
async function openAppFields(page: Page): Promise<Locator> {
  await openConnections(page);
  const card = availableRegion(page)
    .getByRole('listitem')
    .filter({ has: page.getByText('GitHub', { exact: true }) });
  await card.getByRole('button', { name: 'Connect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect GitHub' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: /GitHub App/ }).check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByLabel('App ID')).toBeVisible();
  return dialog;
}

async function fillApp(dialog: Locator, values: { appId?: string; slug?: string; file?: ReturnType<typeof pemFile> }) {
  if (values.appId !== undefined) await dialog.getByLabel('App ID').fill(values.appId);
  if (values.slug !== undefined) await dialog.getByLabel('App slug').fill(values.slug);
  if (values.file !== undefined) await dialog.getByLabel('Private key').setInputFiles(values.file);
}

/** Nothing leaves the page for the provider: the request is answered and the browser stays where it is. */
async function expectNoNavigation(page: Page): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`${CONNECTIONS}$`));
}

const RUNS_IN_PROGRESS = (runs: number) => ({
  status: 409,
  body: { type: 'runs-in-progress', title: 'Runs in progress', status: 409, runsInProgress: runs },
});

test.describe('BR-1: the GitHub App method leads to the install page', () => {
  test('TC-1.1: App ID, slug and a key file lead to the install page of the App', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await answerRequest(page, {
      method: 'POST',
      path: `/api/projects/${INVOICER_API}/connection-requests$`,
      times: 1,
      hold: true,
    });
    await page.route('https://github.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Install the App</h1>' }),
    );
    const dialog = await openAppFields(page);
    await fillApp(dialog, { appId: '12345', slug: 'my-app', file: pemFile() });

    await expect(dialog.getByText('harbor-labs-desk.private-key.pem')).toBeVisible();
    await expect(dialog.getByText('Stored encrypted. It is never shown again.').first()).toBeVisible();

    const sent = page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/connection-requests'),
    );
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();
    await expect(dialog.getByRole('button', { name: 'Continuing to GitHub…' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());

    await expect(page).toHaveURL(/^https:\/\/github\.invalid\/install\/my-app/);
    const body = (await sent).postDataJSON() as { provider: string; setup: Record<string, string> };
    expect(body.provider).toBe('github');
    expect(body.setup['appId']).toBe('12345');
    expect(body.setup['slug']).toBe('my-app');
  });

  test('TC-1.2: a plugin with no setup fields goes straight to the provider', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await page.route('https://fake.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>The provider</h1>' }),
    );
    await openConnections(page);
    const card = availableRegion(page)
      .getByRole('listitem')
      .filter({ has: page.getByText('Fake', { exact: true }) });
    await card.getByRole('button', { name: 'Connect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Fake' });
    await dialog.getByRole('button', { name: 'Continue' }).click();

    await expect(page).toHaveURL(/^https:\/\/fake\.invalid\/install/);
  });
});

test.describe('BR-2: the setup fields are checked on Continue', () => {
  test.beforeEach(async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
  });

  test('TC-2.1: no key file gives a field error on the private key and nothing is saved', async ({ page }) => {
    const dialog = await openAppFields(page);
    await fillApp(dialog, { appId: '12345', slug: 'my-app' });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByText('Choose the private key file (.pem) for this App.')).toBeVisible();
    await expect(dialog.getByLabel('Private key')).toHaveAttribute('aria-invalid', 'true');
    await expectNoNavigation(page);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('No plugins connected yet')).toBeVisible();
  });

  test('TC-2.2: an empty App ID gives a field error on the App ID', async ({ page }) => {
    const dialog = await openAppFields(page);
    await fillApp(dialog, { slug: 'my-app', file: pemFile() });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByLabel('App ID')).toHaveAttribute('aria-invalid', 'true');
    await expectNoNavigation(page);
  });

  test('TC-2.3: a non-numeric App ID gives the numeric App ID error', async ({ page }) => {
    const dialog = await openAppFields(page);
    await fillApp(dialog, { appId: 'abc12', slug: 'my-app', file: pemFile() });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByText('Enter the numeric App ID.')).toBeVisible();
    await expectNoNavigation(page);
  });

  test('TC-2.4: a file that is not a PEM key is refused, cleared, and the typed fields stay', async ({ page }) => {
    const dialog = await openAppFields(page);
    await fillApp(dialog, {
      appId: '12345',
      slug: 'my-app',
      file: { name: 'notes.pem', mimeType: 'text/plain', buffer: Buffer.from('not a key') },
    });
    await expect(dialog.getByText('notes.pem')).toBeVisible();
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(
      dialog.getByText('This file is not a PEM private key. Choose the .pem file GitHub gave you.'),
    ).toBeVisible();
    await expect(dialog.getByText('notes.pem')).toHaveCount(0);
    await expect(dialog.getByLabel('App ID')).toHaveValue('12345');
    await expect(dialog.getByLabel('App slug')).toHaveValue('my-app');
    await expectNoNavigation(page);
  });

  test('TC-2.5: an empty slug gives a field error on the App slug', async ({ page }) => {
    const dialog = await openAppFields(page);
    await fillApp(dialog, { appId: '12345', file: pemFile() });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByLabel('App slug')).toHaveAttribute('aria-invalid', 'true');
    await expectNoNavigation(page);
  });

  test('TC-2.6: a key file over the size cap gives a field error on the private key and is cleared', async ({
    page,
  }) => {
    const dialog = await openAppFields(page);
    const big = {
      name: 'big.pem',
      mimeType: 'application/x-pem-file',
      buffer: Buffer.from(`-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(20_000)}\n-----END RSA PRIVATE KEY-----\n`),
    };
    await fillApp(dialog, { appId: '12345', slug: 'my-app', file: big });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByLabel('Private key')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog.getByText('big.pem')).toHaveCount(0);
    await expectNoNavigation(page);
  });

  test('TC-2.7: a slug that does not match the App ID is refused on the slug, the file is cleared, nothing is added', async ({
    page,
  }) => {
    const dialog = await openAppFields(page);
    // The mock plugin knows one App: ID 1234567 with the slug harbor-labs-desk.
    await fillApp(dialog, { appId: '1234567', slug: 'someone-elses-app', file: pemFile() });
    await dialog.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(dialog.getByText('This slug does not match the App ID.')).toBeVisible();
    await expect(dialog.getByLabel('App slug')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog.getByText('harbor-labs-desk.private-key.pem')).toHaveCount(0);
    await expect(dialog.getByLabel('App ID')).toHaveValue('1234567');
    await expect(dialog.getByLabel('App slug')).toHaveValue('someone-elses-app');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('No plugins connected yet')).toBeVisible();
  });
});

test.describe('BR-8: Disconnect names the sections and clears them', () => {
  test('TC-8.1: a connection that serves the repository names it, and after confirm the repository is not set', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await expect(dialog.getByText("It serves this project's repository. It will be cleared.")).toBeVisible();
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page)).toHaveCount(0);
    await goToRepoBoard(page);
    // No connection that can serve a repository is left (Jira is a board plugin), so the section says to connect one.
    await expect(section(page, 'Repository').getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(section(page, 'Repository').getByText('harbor-labs/invoicer-api')).toHaveCount(0);
    await expect(section(page, 'Board').getByText('ACME')).toBeVisible();
  });

  test('TC-8.2: a connection that serves the board names it, and after confirm the board is not set', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page, 'Jira'), 'Jira');
    await expect(dialog.getByText("It serves this project's board. It will be cleared.")).toBeVisible();
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page, 'Jira')).toHaveCount(0);
    await goToRepoBoard(page);
    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(section(page, 'Repository').getByText('harbor-labs/invoicer-api')).toBeVisible();
  });

  test('TC-8.3: a connection that serves both says both will be cleared, and both are not set after confirm', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await expect(
      dialog.getByText("It serves this project's repository and board. Both will be cleared."),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page)).toHaveCount(0);
    await goToRepoBoard(page);
    await expect(section(page, 'Repository').getByText(/Connect a repository plugin first\./)).toBeVisible();
    await expect(section(page, 'Board').getByText(/Connect a board plugin first\./)).toBeVisible();
  });

  test('TC-8.4: a connection used by neither says so, and the row is gone after confirm', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'plugin-without-repositories');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await expect(dialog.getByText("It is not used by this project's repository or board.")).toBeVisible();
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page)).toHaveCount(0);
    await expect(page.getByText('No plugins connected yet')).toBeVisible();
  });

  test('TC-8.5: the confirm of a connection that serves a Webhook section also names the old webhook', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'webhook-ready');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));

    await expect(
      dialog.getByText(
        "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
      ),
    ).toBeVisible();
  });

  test('TC-8.6: Cancel closes the dialog, the row stays and the sections are unchanged', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(rowOf(page)).toBeVisible();
    await goToRepoBoard(page);
    await expect(section(page, 'Repository').getByText('harbor-labs/invoicer-api')).toBeVisible();
    await expect(section(page, 'Board').getByText('ACME')).toBeVisible();
  });
});

test.describe('BR-9: a key that does not match the App means needs reconnect', () => {
  test('TC-9.1: the row and the repository section show needs reconnect, with Reconnect and no key text', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page);
    const row = rowOf(page);
    await expect(row).toContainText('Needs reconnect');
    await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('PRIVATE KEY');

    await goToRepoBoard(page);
    await expect(section(page, 'Repository')).toContainText('Needs reconnect');
    await expect(page.locator('body')).not.toContainText('PRIVATE KEY');
  });
});

test.describe('BR-12: no deployment App means needs reconnect', () => {
  test('TC-12.1: the platform-App row needs reconnect, the token row works, and the sections it serves need reconnect', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'platform-app-needs-reconnect');
    await openConnections(page);
    const rows = connectedRegion(page).getByRole('listitem', { name: 'GitHub connection' });
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'Needs reconnect' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'Personal access token' })).toContainText('Working');

    await goToRepoBoard(page);
    await expect(section(page, 'Repository')).toContainText('Needs reconnect');
    await expect(section(page, 'Board')).toContainText('Needs reconnect');
  });

  test('TC-12.2: Reconnect on the platform-App row opens the dialog on the empty App fields', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'platform-app-needs-reconnect');
    await openConnections(page);
    const row = connectedRegion(page)
      .getByRole('listitem', { name: 'GitHub connection' })
      .filter({ hasText: 'Needs reconnect' });
    await row.getByRole('button', { name: 'Reconnect', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect GitHub' });
    await expect(dialog.getByLabel('App ID')).toHaveValue('');
    await expect(dialog.getByLabel('App slug')).toHaveValue('');
    await expect(dialog.getByRole('button', { name: 'Continue to GitHub' })).toBeVisible();
    await expect(dialog).not.toContainText('How should Agent Desk connect?');
  });
});

test.describe('BR-16: a connection shows on this project only', () => {
  test('TC-16.1: a form connect adds a working row with its account', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);
    const card = availableRegion(page)
      .getByRole('listitem')
      .filter({ has: page.getByText('Jira', { exact: true }) });
    await card.getByRole('button', { name: 'Connect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Jira' });
    await dialog.getByLabel('Site URL').fill('https://acme.atlassian.net');
    await dialog.getByLabel('Email').fill('kim@acme.dev');
    await dialog.getByLabel('API token').fill('token-value');
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    const row = rowOf(page, 'Jira');
    await expect(row).toContainText('acme.atlassian.net');
    await expect(row).toContainText('Working');
  });

  test('TC-16.2: a project the admin has no access to shows the not-found view and none of the other connections', async ({
    page,
  }) => {
    await answerJson(page, [
      {
        path: `/api/projects/${OTHER_PROJECT}/connections$`,
        status: 404,
        body: { type: 'not-found', title: 'Not Found', status: 404 },
      },
    ]);
    await page.goto(`/o/${ORG}/p/${OTHER_PROJECT}/desk/connections`);

    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await expect(page.getByRole('listitem', { name: 'GitHub connection' })).toHaveCount(0);
  });
});

test.describe('BR-20: Disconnect refused while runs are in progress', () => {
  test('TC-20.4: a 409 keeps the dialog open with the refusal, the row stays, the buttons are enabled', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await answerJson(page, [
      { method: 'DELETE', path: `/api/projects/${INVOICER_API}/connections/[^/]+$`, ...RUNS_IN_PROGRESS(2) },
    ]);
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(
      dialog.getByText('2 runs are still in progress. Wait for them to finish or stop them, then try again.'),
    ).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'View runs in progress' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await expect(rowOf(page)).toBeVisible();
  });
});

test.describe('BR-21: Disconnect clears only what it serves', () => {
  test('TC-21.1: disconnecting the board connection leaves the repository and clears the board', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page, 'Jira'), 'Jira');
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(rowOf(page, 'Jira')).toHaveCount(0);

    await goToRepoBoard(page);
    const repository = section(page, 'Repository');
    await expect(repository).toContainText('GitHub');
    await expect(repository).toContainText('harbor-labs');
    await expect(repository).toContainText('harbor-labs/invoicer-api');
    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
  });

  test('TC-21.2: a connection that serves a section is not refused for being in use', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(page.getByText('Disconnected GitHub.')).toBeVisible();
    await expect(rowOf(page)).toHaveCount(0);
    await expect(page.getByText(/runs are still in progress/)).toHaveCount(0);
  });
});

test.describe('BR-32: webhook note on Disconnect', () => {
  test('TC-32.2: the confirm of a connection that serves a Webhook section has the webhook note', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'webhook-ready');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));

    await expect(
      dialog.getByText(
        "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
      ),
    ).toBeVisible();
  });

  test('TC-32.3: the confirm of a connection that serves only polling sections has no webhook note', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    // The mock project starts on Webhook; its repository is put on Polling first, from its own section.
    await goToRepoBoard(page);
    await section(page, 'Repository').getByRole('radio', { name: 'Polling' }).check();
    await expect(section(page, 'Repository').getByRole('radio', { name: 'Polling' })).toBeChecked();
    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    const dialog = await openDisconnect(page, rowOf(page));

    await expect(dialog.getByText("It serves this project's repository. It will be cleared.")).toBeVisible();
    await expect(dialog.getByText(/cannot remove old webhooks/)).toHaveCount(0);
  });
});

test.describe('BR-36: no people mapped yet', () => {
  test('TC-36.1: a new connection with no mappings says so on its row and on the section that uses it', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await expect(rowOf(page).getByText('No people mapped yet')).toBeVisible();

    await goToRepoBoard(page);
    await expect(section(page, 'Repository').getByText('No people mapped yet')).toBeVisible();
  });

  test('TC-36.2: a connection with at least one mapping does not say so', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Provider users' }).click();
    await page.getByRole('button', { name: 'Add mapping' }).first().click();
    const add = page.getByRole('dialog', { name: 'Map a GitHub user' });
    await add.getByRole('combobox', { name: /GitHub user/ }).click();
    await page.getByRole('option', { name: /dana-lee/ }).click();
    await add.getByRole('combobox', { name: /Agent Desk user/ }).click();
    await page.getByRole('option', { name: /Bob/ }).click();
    await add.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Mapped @dana-lee to Bob.')).toBeVisible();

    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    await expect(rowOf(page)).toBeVisible();
    await expect(rowOf(page).getByText('Connected by Kim Hale')).toBeVisible();
    await expect(rowOf(page).getByText('No people mapped yet')).toHaveCount(0);
  });
});

test.describe('BR-45: one connection for both sections', () => {
  test('TC-45.1: both sections show the same plugin and account, and the row says Repository and board', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    await expect(rowOf(page)).toContainText('Used for: Repository and board');

    await goToRepoBoard(page);
    for (const name of ['Repository', 'Board'] as const) {
      await expect(section(page, name)).toContainText('GitHub');
      await expect(section(page, name)).toContainText('harbor-labs');
    }
  });

  test('TC-45.2: disconnecting it clears both sections', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(rowOf(page)).toHaveCount(0);

    await goToRepoBoard(page);
    await expect(section(page, 'Repository')).toContainText('Connect a repository plugin first.');
    await expect(section(page, 'Board')).toContainText('Connect a board plugin first.');
  });
});

test.describe('BR-48: Clear keeps the connection', () => {
  test('TC-48.3: after the board is cleared its connection stays and is Not used', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    await goToRepoBoard(page);
    await section(page, 'Board').getByRole('button', { name: 'Clear' }).click();
    const confirm = page.getByRole('dialog', { name: 'Clear the board?' });
    await expect(confirm.getByText('The connection stays on Connections.')).toBeVisible();
    await confirm.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();

    await page.getByRole('link', { name: 'Connections', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    await expect(rowOf(page, 'Jira')).toContainText('Used for: Not used');
  });
});

/*
 * trello-connect-flow, mocked: the Trello-like managed provider (src/mocks/dto/providers.ts `trelloManaged`) and what
 * Trello answers (src/mocks/msw/connections.ts `ManagedWebhookScenario`). The scenario is chosen before the page loads;
 * the project scenarios `managed-board*` put its connection on the board "Roadmap".
 */
async function useManagedWebhook(page: Page, scenario: ManagedWebhookScenario = {}): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [MANAGED_WEBHOOK_SCENARIO_KEY, JSON.stringify(scenario)] as const,
  );
}

test.describe('BR-23: a connection with no key of its own', () => {
  test('TC-23.1: a Trello connection with no key of its own shows Needs reconnect', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board-needs-reconnect');
    await useManagedWebhook(page);
    await openConnections(page);

    await expect(rowOf(page, 'Trello')).toContainText('Needs reconnect');
  });

  test('TC-23.2: a Trello connection with its key and token shows Working, not Needs reconnect', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page);
    await openConnections(page);

    await expect(rowOf(page, 'Trello')).toContainText('Working');
    await expect(rowOf(page, 'Trello')).not.toContainText('Needs reconnect');
  });

  test('TC-23.3: Reconnect on that row opens the dialog with three empty fields', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board-needs-reconnect');
    await useManagedWebhook(page);
    await openConnections(page);
    await rowOf(page, 'Trello').getByRole('button', { name: 'Reconnect', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Connect Trello' });
    await expect(dialog).toBeVisible();
    for (const label of ['API key', 'API secret', 'API token']) {
      await expect(dialog.getByLabel(label, { exact: true })).toHaveValue('');
    }
  });
});

test.describe('BR-30: the webhook status check fails', () => {
  test('TC-30.1: the dialog shows a load error with Try again, never Not created', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'read-fails' });
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page, 'Trello'), 'Trello');

    await expect(dialog.getByText('Could not check the webhook at Trello.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(dialog.getByText('Not created')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /Remove/ })).toHaveCount(0);
  });

  test('TC-30.2: Try again after Trello recovers shows Not created with Create webhook', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'read-fails' });
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page, 'Trello'), 'Trello');
    await dialog.getByRole('button', { name: 'Try again' }).click();

    await expect(dialog.getByText('Not created')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeVisible();
  });
});

test.describe('BR-36: Reconnect warns that new credentials remove the webhook', () => {
  const NOTE =
    'New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at Trello.';

  async function openReconnect(page: Page): Promise<Locator> {
    await openConnections(page);
    await rowOf(page, 'Trello').getByRole('button', { name: 'Actions for Trello connection' }).click();
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Trello' });
    await expect(dialog).toBeVisible();
    return dialog;
  }

  test('TC-36.1: with a webhook on the current board, the note shows before submit', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'active' });
    const dialog = await openReconnect(page);

    await expect(dialog.getByText(NOTE)).toBeVisible();
  });

  test('TC-36.2: with no webhook, the note is not shown', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'none' });
    const dialog = await openReconnect(page);

    await expect(dialog.getByLabel('API key', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/New credentials remove the webhook/)).toHaveCount(0);
  });

  test('TC-36.3: the Connect dialog of a first connection shows no reconnect note', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await useManagedWebhook(page, { status: 'active' });
    await openConnections(page);
    const card = availableRegion(page)
      .getByRole('listitem')
      .filter({ has: page.getByText('Trello', { exact: true }) })
      .last();
    await card.getByRole('button', { name: 'Connect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Trello' });

    await expect(dialog.getByLabel('API key', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/New credentials remove the webhook/)).toHaveCount(0);
  });
});

test.describe('BR-37: clearing the board names the webhook that stays', () => {
  const NOTE = 'The webhook stays at Trello. Remove it with Configure webhook on Connections.';

  async function pressClear(page: Page): Promise<Locator> {
    await openConnections(page);
    await goToRepoBoard(page);
    await section(page, 'Board').getByRole('button', { name: 'Clear' }).click();
    const confirm = page.getByRole('dialog', { name: 'Clear the board?' });
    await expect(confirm).toBeVisible();
    return confirm;
  }

  test('TC-37.1: with a webhook on the current board, the confirmation includes the note', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'active' });
    const confirm = await pressClear(page);

    await expect(confirm.getByText(NOTE)).toBeVisible();
  });

  test('TC-37.2: with no webhook, the confirmation has no such note', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'none' });
    const confirm = await pressClear(page);

    await expect(confirm.getByText('The connection stays on Connections.')).toBeVisible();
    await expect(confirm.getByText(NOTE)).toHaveCount(0);
  });

  test('TC-37.3: Cancel leaves the board picked', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'active' });
    const confirm = await pressClear(page);
    await confirm.getByRole('button', { name: 'Cancel' }).click();

    await expect(confirm).toHaveCount(0);
    await expect(section(page, 'Board').getByText('Roadmap')).toBeVisible();
  });
});

test.describe('BR-38: the Disconnect confirmation names the webhook', () => {
  const NOTE = 'Agent Desk also removes its webhook from Trello. If Trello cannot be reached, delete it there.';

  test('TC-38.1: a connection whose provider manages the webhook says it is removed too', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'active' });
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page, 'Trello'), 'Trello');

    await expect(dialog.getByText(NOTE)).toBeVisible();
  });

  test('TC-38.2: a provider with a manual webhook has no such note', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'webhook-trello');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page, 'Trello'), 'Trello');

    await expect(dialog.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();
    await expect(dialog.getByText(/also removes its webhook/)).toHaveCount(0);
  });

  test('TC-38.3: confirming Disconnect removes the connection from the list', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, { status: 'active' });
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page, 'Trello'), 'Trello');
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page, 'Trello')).toHaveCount(0);
  });
});

test.describe('BR-49: the Connections page contents', () => {
  test('TC-49.1: each connection shows plugin, account, state and what it is used for; plugins show their types', async ({
    page,
  }) => {
    const items = projectConnectionItems;
    const connections = [
      { ...items.githubRepositoryOnly, id: 'c0000000-0000-4000-8000-000000000401', accountName: 'repo-account' },
      { ...items.jiraBoardOnly, id: 'c0000000-0000-4000-8000-000000000402', accountName: 'board-account' },
      { ...items.githubBoth, id: 'c0000000-0000-4000-8000-000000000403', accountName: 'both-account' },
      { ...items.githubNotUsed, id: 'c0000000-0000-4000-8000-000000000404', accountName: 'idle-account' },
    ];
    const providers = providerFixtures.filter((p) => ['github', 'jira'].includes(p.id));
    await answerJson(page, [
      { path: LIST, body: connections },
      { path: '/api/providers$', body: [...providers, providersByType.repositoryOnly] },
    ]);
    await openConnections(page);

    const used: [string, string][] = [
      ['repo-account', 'Used for: Repository'],
      ['board-account', 'Used for: Board'],
      ['both-account', 'Used for: Repository and board'],
      ['idle-account', 'Used for: Not used'],
    ];
    for (const [account, label] of used) {
      const row = connectedRegion(page).getByRole('listitem').filter({ hasText: account });
      await expect(row).toContainText(label);
      await expect(row).toContainText('Working');
    }
    const available = availableRegion(page);
    await expect(
      available.getByRole('listitem').filter({ has: page.getByText('GitHub', { exact: true }) }),
    ).toContainText(/Repository.*Board/s);
    const fake = available.getByRole('listitem').filter({ has: page.getByText('Fake', { exact: true }) });
    await expect(fake).toContainText('Repository');
    await expect(fake).not.toContainText('Board');
    const jira = available.getByRole('listitem').filter({ has: page.getByText('Jira', { exact: true }) });
    await expect(jira).toContainText('Board');
    await expect(jira).not.toContainText('Repository');
    await expect(
      page.getByText(
        'Plugins this project is connected to. Pick the repository and board from them on Repository and board.',
      ),
    ).toBeVisible();
  });

  test('TC-49.2: with no connections the page says so and how to start', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);

    await expect(page.getByText('No plugins connected yet')).toBeVisible();
    await expect(
      page.getByText("Connect a plugin below. Then pick this project's repository and board."),
    ).toBeVisible();
  });

  test('TC-49.3: a pending list shows a loading state and a failing list an error with Retry', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: LIST, times: 1, hold: true });
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(page.getByRole('heading', { name: 'Available plugins' })).toBeVisible();

    const failing = await page.context().newPage();
    await answerRequest(failing, { method: 'GET', path: LIST, times: 50 });
    await failing.goto(CONNECTIONS);
    await expect(failing.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('TC-49.4: an unavailable connection says the provider did not answer', async ({ page }) => {
    await answerJson(page, [
      {
        path: LIST,
        body: [{ ...projectConnectionItems.githubBoth, health: 'unavailable', displayValues: [] }],
      },
    ]);
    await openConnections(page);

    const row = rowOf(page);
    await expect(row).toContainText('Unavailable');
    await expect(row.getByText('GitHub did not answer. Agent Desk will check again.')).toBeVisible();
  });
});

/*
 * Configure webhook (BR-2 to BR-5, BR-19 of the webhook configuration spec): the connection's menu, the dialog with the
 * values to put in the provider and the secret field, the save and its refusals, and the steps for Trello.
 */
const SECRET = 'a-secret-of-24-chars-ok!';
const SAVED_NOTE = 'A secret is saved. Enter or generate a new one to replace it.';
const LENGTH_ERROR = 'The secret must be 16 to 256 characters.';

async function openWebhookDialog(page: Page, row: Locator, name = 'GitHub'): Promise<Locator> {
  await row.getByRole('button', { name: `Actions for ${name} connection` }).click();
  await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Counts the PUT requests of the webhook configuration the page sends from now on. */
function countSaves(page: Page): { count(): number } {
  let n = 0;
  page.on('request', (req) => {
    if (req.method() === 'PUT' && new URL(req.url()).pathname.endsWith('/webhook-configuration')) n += 1;
  });
  return { count: () => n };
}

test.describe('BR-2: the menu of a connected connection', () => {
  test('BR-2: it lists Reconnect, Provider users, Configure webhook and Disconnect, and no Register again', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();

    for (const item of ['Reconnect', 'Provider users', 'Configure webhook', 'Disconnect']) {
      await expect(page.getByRole('button', { name: item, exact: true })).toBeVisible();
    }
    await expect(page.getByRole('button', { name: /register again/i })).toHaveCount(0);
  });
});

test.describe('BR-6: who sees Configure webhook', () => {
  test('BR-6: a role without connection:create has no Configure webhook in the menu', async ({ page }) => {
    await answerJson(page, [
      {
        path: '/api/me/access$',
        body: {
          userId: 'user-alice',
          platformAdmin: false,
          assignments: [
            {
              roleKey: 'mapping-reader',
              scope: { type: 'project', projectId: INVOICER_API },
              permissions: [
                { permission: 'connection:read', condition: 'any' },
                { permission: 'connection-user-mapping:read', condition: 'any' },
              ],
            },
          ],
        },
      },
    ]);
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();

    await expect(page.getByRole('button', { name: 'Provider users', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Configure webhook', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
  });
});

test.describe('BR-3: the Configure webhook dialog', () => {
  test('BR-3: it shows a read-only Webhook URL and the provider values with copy buttons, and an editable secret', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));

    await expect(dialog.getByText('Webhook URL', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/^https:\/\/agentdesk\.example\.test\/webhooks\/github\//)).toBeVisible();
    await expect(dialog.getByText('Events to subscribe to', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Issue comments', { exact: true })).toBeVisible();
    // Only the secret is a field: the URL and the provider values are text.
    await expect(dialog.getByRole('textbox')).toHaveCount(1);
    await expect(dialog.getByLabel('Webhook secret')).toBeEditable();
    await expect(dialog.getByRole('button', { name: 'Generate' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy secret' })).toBeDisabled();

    await dialog.getByRole('button', { name: 'Copy Webhook URL' }).click();
    await expect(dialog.getByText('Copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
      /^https:\/\/agentdesk\.example\.test\/webhooks\/github\//,
    );
    await dialog.getByRole('button', { name: 'Copy Events to subscribe to' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Issue comments');
  });

  test('BR-3: Generate fills the secret and Copy secret copies it', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Generate' }).click();

    const field = dialog.getByLabel('Webhook secret');
    await expect(field).toHaveValue(/^[0-9a-f]{48}$/);
    const generated = await field.inputValue();
    await dialog.getByRole('button', { name: 'Copy secret' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(generated);
  });
});

test.describe('BR-4: saving a secret', () => {
  test('BR-4: the dialog closes, the connection is ready, and on reopen the secret is masked and the field empty', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'webhook-not-ready');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));
    await dialog.getByLabel('Webhook secret').fill(SECRET);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Webhook configured for GitHub.')).toBeVisible();

    const reopened = await openWebhookDialog(page, rowOf(page));
    await expect(reopened.getByLabel('Webhook secret')).toHaveValue('');
    await expect(reopened.getByText(SAVED_NOTE)).toBeVisible();
    await expect(page.getByText(SECRET)).toHaveCount(0);
    await reopened.getByRole('button', { name: 'Cancel' }).click();

    // Ready: the Repository and board page has no warning and offers Webhook.
    await goToRepoBoard(page);
    await expect(page.getByText(/^No webhook on /)).toHaveCount(0);
    await expect(
      page.getByRole('radiogroup', { name: 'Board trigger mode' }).getByRole('radio', { name: 'Webhook' }),
    ).toBeEnabled();
  });

  test('BR-4: a generated secret saves the same way', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'webhook-not-ready');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Generate' }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Webhook configured for GitHub.')).toBeVisible();
  });
});

test.describe('BR-5: an empty or short secret', () => {
  for (const [what, value] of [
    ['empty', ''],
    ['of 15 characters', 'a'.repeat(15)],
  ] as const) {
    test(`BR-5: a secret ${what} shows an error in the dialog and saves nothing`, async ({ page }) => {
      await setProjectConnectionsScenario(page, 'webhook-not-ready');
      const saves = countSaves(page);
      await openConnections(page);
      const dialog = await openWebhookDialog(page, rowOf(page));
      await dialog.getByLabel('Webhook secret').fill(value);
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();

      await expect(dialog.getByText(LENGTH_ERROR)).toBeVisible();
      await expect(dialog).toBeVisible();
      expect(saves.count()).toBe(0);
      await expect(page.getByText('Webhook configured for GitHub.')).toHaveCount(0);
    });
  }

  test('BR-5: the error goes away when the secret is typed again, and a secret of 16 characters saves', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'webhook-not-ready');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog.getByText(LENGTH_ERROR)).toBeVisible();

    await dialog.getByLabel('Webhook secret').fill('b'.repeat(16));
    await expect(dialog.getByText(LENGTH_ERROR)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});

test.describe('BR-19: Trello shows the API steps', () => {
  const trello = providerFixtures.find((p) => p.id === 'trello');

  test('BR-19: the dialog lists the steps with placeholders for the key and token, and has no secret field, and Save works', async ({
    page,
  }) => {
    const setup = trello?.webhookSetup;
    if (!setup) throw new Error('the mock Trello plugin has no webhook setup');
    // The Trello connection is in the mock store, so the Save PUT is answered as configured.
    await setProjectConnectionsScenario(page, 'webhook-trello');
    const saves = countSaves(page);
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page, 'Trello'), 'Trello');

    for (const step of setup.steps) await expect(dialog.getByText(step, { exact: true })).toBeVisible();
    // The key and the token are placeholders only: the dialog never asks for or shows real ones.
    await expect(dialog.getByText(/key=<your key>/)).toBeVisible();
    await expect(dialog.getByText(/tokens\/<your token>\/webhooks/)).toBeVisible();
    await expect(
      dialog.getByText('Replace <your key> and <your token> with your own; never paste them into Agent Desk.'),
    ).toBeVisible();
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await expect(dialog.getByLabel('Webhook secret')).toHaveCount(0);
    // Without a secret the dialog still offers Save: it marks the webhook configured (a Trello connection can become ready).
    await expect(dialog.getByRole('button', { name: 'Close' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(saves.count()).toBe(1);
  });
});
