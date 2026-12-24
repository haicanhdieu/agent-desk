import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ProjectConnectionItemDto } from '@agentdesk/contracts';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { providersByType, providerFixtures } from '../../src/mocks/dto/providers';
import {
  MANAGED_WEBHOOK_SCENARIO_KEY,
  runsRefusalConnections,
  runsRefusalProviders,
  type ManagedWebhookScenario,
  type RunsRefusalScenario,
} from '../../src/mocks/msw/connections';
import {
  INVOICER_API,
  ORG,
  OTHER_PROJECT,
  answerJson,
  answerRequest,
  seedAgents,
  seedLists,
  setProjectConnectionsScenario,
  setUninstalledProvider,
} from './mock';

/*
 * The project's Connections page, mocked: the list and the Add and Reconnect pane (the "List and pane BR-n" groups:
 * BR-1 to BR-5, BR-11 to BR-13, BR-16 to BR-20, BR-22 of the connector page redesign), then the older groups (BR-1, BR-2,
 * BR-8, BR-9, BR-12, BR-16, BR-20, BR-21, BR-32, BR-36, BR-45, BR-48, BR-49), which reach their forms through the pane. The mock API holds the state of one page load: a full page load starts the scenario again, so a case
 * that follows a change on another page goes there through the side menu. The scenarios are in
 * src/mocks/msw/connections.ts: `repository-only` (GitHub on the repository), `github-and-jira` (GitHub repository,
 * Jira board), `same-connection` (GitHub on both), `plugin-without-repositories` (GitHub, used by neither),
 * `repository-needs-reconnect`, `platform-app-needs-reconnect`, `webhook-ready` and `webhook-not-ready` (GitHub on both, both sides on Webhook; the second connection's webhook is not
 * configured) and `no-plugin`. Configure webhook (BR-2 to BR-5, BR-19 of webhook configuration) is at the end. The GitHub App fields are those of the mock catalog (src/mocks/dto/providers.ts).
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const BASE = `/o/${ORG}/p/${INVOICER_API}`;
const CONNECTIONS = `${BASE}/desk/connections`;
const LIST = `/api/projects/${INVOICER_API}/connections$`;
const AGENTS_LIST = `/api/projects/${INVOICER_API}/agents$`;
/** Every source of the page fails (the connections, the plugins and the agents): the page error, not one inline Retry. */
async function failEverySource(page: Page, paths: string[]): Promise<void> {
  for (const path of paths) await answerRequest(page, { method: 'GET', path, times: 50 });
}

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

/** The list of connections beside the pane. */
const listRegion = (page: Page): Locator => page.getByRole('region', { name: 'Connectors list' });
const rowOf = (page: Page, name = 'GitHub'): Locator =>
  listRegion(page).getByRole('listitem', { name: `${name} connection` });
/** The list head under the title: the description only (Add connection is on the page header's title row, #513). */
const descriptionRow = (page: Page): Locator =>
  page.locator('header').filter({ hasText: 'Agents, repositories and boards this project is connected to.' });
/** The page header: the Connections title with Add connection on its row. */
const pageHeader = (page: Page): Locator =>
  page.getByRole('heading', { name: 'Connections', level: 1 }).locator('xpath=ancestor::header[1]');
/** Add connection on the page header's title row. */
const addButton = (page: Page): Locator => pageHeader(page).getByRole('button', { name: 'Add connector' });
/** The pane beside the list: "Add connection" (with the plugin's name once picked) or "Reconnect <plugin>". */
const paneOf = (page: Page, name: string | RegExp = /^(Add connector|Add connection|Reconnect)/): Locator =>
  page.getByRole('complementary', { name });
/** The mark drawn from a plugin's logo path data (a plugin with no logo draws its initials instead). */
const logoIn = (where: Locator): Locator => where.locator('path[fill-rule="evenodd"]');
/** The plugin choices of the Add pane. */
const choiceOf = (page: Page, name: string): Locator =>
  paneOf(page, 'Add connector').getByRole('radio', { name, exact: true });
/** The access of a person who can read this project's connections and nothing else (no `connection:create`). */
const asReader = (page: Page) =>
  answerJson(page, [
    {
      path: '/api/me/access$',
      body: {
        userId: 'user-alice',
        platformAdmin: false,
        assignments: [
          {
            roleKey: 'connection-reader',
            scope: { type: 'project', projectId: INVOICER_API },
            permissions: [{ permission: 'connection:read', condition: 'any' }],
          },
        ],
      },
    },
  ]);
/** The plugins the deployment answers with: these of the mock catalog, by id. */
const installed = (page: Page, ids: string[]) => {
  const chosen = providerFixtures.filter((p) => ids.includes(p.id));
  // The picker takes the plugins the org turned on from the project's available-plugins (no agent plugins here), the
  // page's own lookups from /api/providers.
  return answerJson(page, [
    { path: '/api/providers$', body: chosen },
    { path: '^/api/projects/[^/]+/available-plugins$', body: { agents: [], connectors: chosen } },
  ]);
};
/** A GET that answers 500 until the page sets `window.__recovered` (a failure that then clears, for Retry). */
async function failUntilRecovered(page: Page, path: string): Promise<void> {
  await page.addInitScript((source) => {
    const original = window.fetch.bind(window);
    const pattern = new RegExp(source);
    const state = window as unknown as { __recovered?: boolean };
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (method !== 'GET' || !pattern.test(url.pathname) || state.__recovered === true) return original(input, init);
      return new Response(JSON.stringify({ type: 'about:blank', title: 'Internal server error', status: 500 }), {
        status: 500,
        headers: { 'content-type': 'application/problem+json' },
      });
    };
  }, path);
}
/** One section of the Repository and board page: its heading and what follows it (the side menu has its own "Repository" region). */
const section = (page: Page, name: 'Repository' | 'Board'): Locator =>
  page
    .getByRole('main')
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

/** The project has finished runs only, so nothing is in progress (BR-20): a disconnect or a switch is not refused. */
const NO_RUNS_IN_PROGRESS = { runs: { total: 3 } };

async function openConnections(page: Page, search = ''): Promise<void> {
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  // The project's seeded agent would sit in the merged list: these cases are about its connections only.
  await seedAgents(page, 'agentsEmpty');
  await page.goto(`${CONNECTIONS}${search}`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

/** Add connection on the page title row, to the plugin choices. */
async function openAddPane(page: Page): Promise<Locator> {
  await addButton(page).click();
  const pane = paneOf(page, 'Add connector');
  await expect(pane).toBeVisible();
  return pane;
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

/** Add connection, the GitHub choice and its GitHub App method, to the step with its fields. */
async function openAppFields(page: Page): Promise<Locator> {
  await openConnections(page);
  await openAddPane(page);
  await choiceOf(page, 'GitHub').click();
  const dialog = paneOf(page, /^Add connection.*GitHub/);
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
  await expect(page).toHaveURL(new RegExp(`${CONNECTIONS}(\\?.*)?$`));
}

const RUNS_IN_PROGRESS = (runs: number) => ({
  status: 409,
  body: { type: 'runs-in-progress', title: 'Runs in progress', status: 409, runsInProgress: runs },
});

const ANY_ROW = /connection$/;

test.describe('List and pane BR-1: rows with logos, no plugins grid', () => {
  test('TC-1.1: two rows, each with logo, plugin name, account and health, and no Available plugins grid', async ({
    page,
  }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);

    await expect(page.getByRole('listitem', { name: ANY_ROW })).toHaveCount(2);
    for (const [name, item] of [
      ['GitHub', projectConnectionItems.githubRepositoryOnly],
      ['Jira', projectConnectionItems.jiraBoardOnly],
    ] as const) {
      const row = rowOf(page, name);
      await expect(logoIn(row)).toHaveCount(1);
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await expect(row).toContainText(item.accountName);
      await expect(row).toContainText('Working');
    }
    await expect(page.getByRole('heading', { name: 'Available plugins' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  });

  test('TC-1.2: exactly one row with logo, name, account and health, and no Available plugins grid', async ({
    page,
  }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);

    await expect(page.getByRole('listitem', { name: ANY_ROW })).toHaveCount(1);
    const row = rowOf(page);
    await expect(logoIn(row)).toHaveCount(1);
    await expect(row).toContainText(projectConnectionItems.githubRepositoryOnly.accountName);
    await expect(row).toContainText('Working');
    await expect(page.getByRole('heading', { name: 'Available plugins' })).toHaveCount(0);
  });
});

test.describe('List and pane BR-2: empty state and Add on the page title row', () => {
  test('TC-2.1: an admin sees the empty state and Add connection on the page title row', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);

    await expect(page.getByText('No connectors yet')).toBeVisible();
    await expect(page.getByText("Add a connector. Then pick this project's repository and board.")).toBeVisible();
    await expect(addButton(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(1);
  });

  test('TC-2.2: a read-only member sees the empty state and no Add connection button', async ({ page }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);

    await expect(page.getByText('No connectors yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-2.3: with a connection the button is in the page title row, above the list', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);

    await expect(addButton(page)).toBeVisible();
    await expect(rowOf(page)).toBeVisible();
    const button = await addButton(page).boundingBox();
    const row = await rowOf(page).boundingBox();
    expect(button).not.toBeNull();
    expect(row).not.toBeNull();
    expect((button?.y ?? 0) + (button?.height ?? 0)).toBeLessThanOrEqual(row?.y ?? 0);
  });
});

test.describe('List and pane BR-3: no Add and no row actions without connection:create', () => {
  test('TC-3.1: a read-only member sees the row with its logo, no Add connection, no Reconnect and no row menu', async ({
    page,
  }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page);

    const row = rowOf(page);
    await expect(row).toContainText('Needs reconnect');
    await expect(logoIn(row)).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Actions for GitHub connection' })).toHaveCount(0);
  });

  test('TC-3.2: an admin sees Add connection and the row actions', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);

    await expect(addButton(page)).toBeVisible();
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();
    for (const item of ['Reconnect', 'Disconnect', 'Configure webhook']) {
      await expect(page.getByRole('button', { name: item, exact: true })).toBeVisible();
    }
  });
});

test.describe('List and pane BR-4: the pane beside the list', () => {
  test('TC-4.1: on a desktop the pane opens beside the list, with Close, the list still visible', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByRole('button', { name: 'Close' })).toBeVisible();
    await expect(rowOf(page)).toBeVisible();
  });

  test('TC-4.2: at 1024px wide the pane opens beside the list, the list still visible', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane).toBeVisible();
    await expect(rowOf(page)).toBeVisible();
  });

  test('TC-4.3: at 1023px wide the pane replaces the list', async ({ page }) => {
    await page.setViewportSize({ width: 1023, height: 800 });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane).toBeVisible();
    await expect(rowOf(page)).toBeHidden();
  });

  test('TC-4.4: at 390px wide the pane is full width, replaces the list and shows Close', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByRole('button', { name: 'Close' })).toBeVisible();
    await expect(rowOf(page)).toBeHidden();
    const box = await pane.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(370);
  });
});

test.describe('List and pane BR-5: the plugin choices', () => {
  test('TC-5.1: one choice per installed plugin with its logo or initials, its name and what it is used for', async ({
    page,
  }) => {
    await installed(page, ['github', 'jira', 'fake']);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByRole('group', { name: 'Connector' })).toBeVisible();
    await expect(pane.getByText('Pick what to connect to this project.')).toBeVisible();
    await expect(pane.getByRole('radio')).toHaveCount(3);
    // GitHub and Jira draw their logos; the plugin with none draws its initials.
    await expect(logoIn(pane)).toHaveCount(2);
    await expect(pane.getByText('FA', { exact: true })).toBeVisible();
    const types = (name: string) => pane.getByRole('list', { name: `Capabilities of ${name}` });
    await expect(types('GitHub')).toContainText(/Repository.*Board/s);
    await expect(types('Jira')).toContainText('Board');
    await expect(types('Jira')).not.toContainText('Repository');
    await expect(types('Fake')).toContainText(/Repository.*Board/s);
  });

  test('TC-5.2: with one plugin installed exactly one choice is shown', async ({ page }) => {
    await installed(page, ['github']);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByRole('radio')).toHaveCount(1);
  });
});

test.describe('List and pane BR-11: Close and Escape', () => {
  async function typeInJiraSiteUrl(page: Page): Promise<void> {
    await openConnections(page);
    await openAddPane(page);
    await choiceOf(page, 'Jira').click();
    await paneOf(page, /^Add connection.*Jira/)
      .getByLabel('Jira site')
      .fill('https://acme.atlassian.net');
  }

  test('TC-11.1: Close closes the pane, saves nothing, and focus returns to Add connection', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await typeInJiraSiteUrl(page);
    await paneOf(page).getByRole('button', { name: 'Close' }).click();

    await expect(paneOf(page)).toHaveCount(0);
    await expect(page.getByRole('listitem', { name: ANY_ROW })).toHaveCount(1);
    await expect(rowOf(page, 'Jira')).toHaveCount(0);
    await expect(addButton(page)).toBeFocused();
  });

  test('TC-11.2: Escape closes the pane and the list is unchanged', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await typeInJiraSiteUrl(page);
    await page.keyboard.press('Escape');

    await expect(paneOf(page)).toHaveCount(0);
    await expect(page.getByRole('listitem', { name: ANY_ROW })).toHaveCount(1);
    await expect(rowOf(page, 'Jira')).toHaveCount(0);
  });

  test('TC-11.3: Close on the plugin choices closes the pane and the address no longer carries add', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    const pane = await openAddPane(page);
    await expect(page).toHaveURL(/[?&]add=new/);
    await pane.getByRole('button', { name: 'Close' }).click();

    await expect(paneOf(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]add=/);
  });

  test("TC-11.4: Close on Reconnect closes the pane, focus returns to that row's Reconnect and its health stays", async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page);
    const reconnect = rowOf(page).getByRole('button', { name: 'Reconnect', exact: true });
    await reconnect.click();
    await paneOf(page, /^Reconnect/)
      .getByRole('button', { name: 'Close' })
      .click();

    await expect(paneOf(page)).toHaveCount(0);
    await expect(reconnect).toBeFocused();
    await expect(rowOf(page)).toContainText('Needs reconnect');
  });
});

test.describe('List and pane BR-12: reload keeps the step', () => {
  test('TC-12.1: the pane opened on the plugin choices is open on them again after a reload', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await openAddPane(page);
    await page.reload();

    await expect(paneOf(page, 'Add connector').getByRole('group', { name: 'Connector' })).toBeVisible();
  });

  test('TC-12.2: after a reload the pane is open on the picked plugin with empty fields', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await openAddPane(page);
    await choiceOf(page, 'Jira').click();
    const pane = paneOf(page, /^Add connection.*Jira/);
    await pane.getByLabel('Jira site').fill('https://acme.atlassian.net');
    await page.reload();

    await expect(pane).toBeVisible();
    await expect(pane.getByLabel('Jira site')).toHaveValue('');
  });

  test("TC-12.3: opening the address with a known plugin's id opens the pane on that plugin", async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page, '?add=jira');

    const pane = paneOf(page, /^Add connection.*Jira/);
    await expect(pane).toBeVisible();
    await expect(pane.getByLabel('Jira site')).toBeVisible();
  });

  test('TC-12.4: an id of no installed plugin shows the plain list, and no connect request is made', async ({
    page,
  }) => {
    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/connection/.test(new URL(r.url()).pathname)) sent.push(r.url());
    });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page, '?add=no-such-plugin');

    await expect(rowOf(page)).toBeVisible();
    await expect(paneOf(page)).toHaveCount(0);
    expect(sent).toEqual([]);
  });

  test('TC-12.5: the browser Back closes the pane opened from the list', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await openAddPane(page);
    await page.goBack();

    await expect(paneOf(page)).toHaveCount(0);
    await expect(rowOf(page)).toBeVisible();
  });

  test("TC-12.6: the browser Back from a plugin's fields closes the pane", async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await openAddPane(page);
    await choiceOf(page, 'Jira').click();
    await expect(paneOf(page, /^Add connection.*Jira/)).toBeVisible();
    await page.goBack();

    await expect(paneOf(page)).toHaveCount(0);
    await expect(rowOf(page)).toBeVisible();
  });
});

test.describe('List and pane BR-13: Reconnect opens at the fields', () => {
  test('TC-13.1: Reconnect on a row opens the pane headed with the plugin on its fields, with Cancel', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Reconnect', exact: true }).click();

    const pane = paneOf(page, /^Reconnect.*GitHub/);
    await expect(pane).toBeVisible();
    await expect(logoIn(pane)).toHaveCount(1);
    await expect(pane.getByLabel('App ID')).toBeVisible();
    await expect(pane.getByRole('group', { name: 'Connector' })).toHaveCount(0);
    await expect(pane).not.toContainText('How should Agent Desk connect?');
    await expect(pane.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Back' })).toHaveCount(0);
  });

  test('TC-13.2: Reconnect from the row menu opens the same pane', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();

    const pane = paneOf(page, /^Reconnect.*GitHub/);
    await expect(pane).toBeVisible();
    await expect(pane.getByLabel('App ID')).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });

  test('TC-13.3: Add connection while Reconnect is open switches to Add on the plugin choices with empty fields', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Reconnect', exact: true }).click();
    await paneOf(page, /^Reconnect.*GitHub/)
      .getByLabel('App ID')
      .fill('12345');
    await addButton(page).click();

    const pane = paneOf(page, 'Add connector');
    await expect(pane.getByRole('group', { name: 'Connector' })).toBeVisible();
    await expect(page.getByLabel('App ID')).toHaveCount(0);
    await choiceOf(page, 'GitHub').click();
    await paneOf(page, /^Add connection.*GitHub/)
      .getByRole('radio', { name: /GitHub App/ })
      .check();
    await paneOf(page, /^Add connection.*GitHub/)
      .getByRole('button', { name: 'Continue' })
      .click();
    await expect(page.getByLabel('App ID')).toHaveValue('');
  });

  test('TC-13.4: a connection whose plugin is no longer installed offers no Reconnect', async ({ page }) => {
    await setUninstalledProvider(page);
    await openConnections(page);

    const row = rowOf(page, 'Trello');
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
    await row.getByRole('button', { name: 'Actions for Trello connection' }).click();
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
  });

  test('TC-13.5: a reconnect address of no connection shows the plain list', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page, '?reconnect=c0000000-0000-4000-8000-000000009999');

    await expect(rowOf(page)).toBeVisible();
    await expect(paneOf(page)).toHaveCount(0);
  });
});

test.describe('List and pane BR-16: load error and loading', () => {
  test('TC-16.1: while the connections load, skeleton rows show and there is no Add connection', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: LIST, times: 1, hold: true });
    await page.goto(CONNECTIONS);

    await expect(page.getByRole('status', { name: 'Loading connectors' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-16.2: when the connections fail, the load error with Retry shows and no Add connection', async ({
    page,
  }) => {
    await failEverySource(page, [LIST, AGENTS_LIST, '/api/providers$']);
    await openConnections(page);

    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-16.3: when the plugins fail, the load error with Retry shows and no Add connection', async ({ page }) => {
    await failEverySource(page, ['/api/providers$', AGENTS_LIST, LIST]);
    await openConnections(page);

    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-16.4: Retry after the mock recovers shows the list and the Add connection button', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await failUntilRecovered(page, LIST);
    await openConnections(page);
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __recovered: boolean }).__recovered = true;
    });
    await page.getByRole('button', { name: 'Retry' }).click();

    await expect(addButton(page)).toBeVisible();
    await expect(rowOf(page)).toBeVisible();
  });
});

test.describe('List and pane BR-17: no plugins installed', () => {
  test('TC-17.1: with no plugin installed the pane says no plugins are available to connect', async ({ page }) => {
    await installed(page, []);
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByText('No plugins are available to connect.')).toBeVisible();
    await expect(pane.getByRole('radio')).toHaveCount(0);
  });

  test('TC-17.2: with one plugin installed the no-plugins message is not shown, the choice is', async ({ page }) => {
    await installed(page, ['github']);
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);
    const pane = await openAddPane(page);

    await expect(pane.getByText('No plugins are available to connect.')).toHaveCount(0);
    await expect(pane.getByRole('radio', { name: 'GitHub', exact: true })).toBeVisible();
  });
});

test.describe('List and pane BR-18: initials fallback', () => {
  test('TC-18.1: the row of a plugin with no logo shows its initials', async ({ page }) => {
    await answerJson(page, [
      {
        path: LIST,
        body: [
          {
            ...projectConnectionItems.githubRepositoryOnly,
            provider: 'fake',
            accountName: 'fake-account',
            displayValues: [],
          },
        ],
      },
    ]);
    await openConnections(page);

    const row = rowOf(page, 'Fake');
    await expect(row.getByText('FA', { exact: true })).toBeVisible();
    await expect(logoIn(row)).toHaveCount(0);
  });

  test('TC-18.2: the choice of a plugin with no logo shows its initials, and one with a logo draws it', async ({
    page,
  }) => {
    await installed(page, ['github', 'fake']);
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);
    await openAddPane(page);

    const fake = choiceOf(page, 'Fake').locator('xpath=ancestor::label');
    await expect(fake.getByText('FA', { exact: true })).toBeVisible();
    await expect(logoIn(fake)).toHaveCount(0);
    await expect(logoIn(choiceOf(page, 'GitHub').locator('xpath=ancestor::label'))).toHaveCount(1);
  });

  test('TC-18.3: the row of a plugin no longer installed shows initials, the row otherwise intact', async ({
    page,
  }) => {
    await setUninstalledProvider(page);
    await openConnections(page);

    const row = rowOf(page, 'Trello');
    await expect(row.getByText('TR', { exact: true })).toBeVisible();
    await expect(logoIn(row)).toHaveCount(0);
    await expect(row).toContainText('Unavailable');
    await expect(row.getByText('Trello', { exact: true })).toBeVisible();
  });
});

test.describe('List and pane BR-19: a viewer with an add or reconnect address', () => {
  test('TC-19.1: ?add=new shows the list, no pane and no Add connection', async ({ page }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page, '?add=new');

    await expect(rowOf(page)).toBeVisible();
    await expect(paneOf(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test("TC-19.2: ?add=<a known plugin's id> shows the list and no pane", async ({ page }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page, '?add=github');

    await expect(rowOf(page)).toBeVisible();
    await expect(paneOf(page)).toHaveCount(0);
  });

  test("TC-19.3: ?reconnect=<a connection's id> shows the list and no pane", async ({ page }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await openConnections(page, `?reconnect=${projectConnectionItems.githubNeedsReconnect.id}`);

    await expect(rowOf(page)).toBeVisible();
    await expect(paneOf(page)).toHaveCount(0);
  });
});

test.describe('List and pane BR-20: other row actions unchanged', () => {
  test('TC-20.1: Disconnect opens its confirmation and confirming removes the row', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await openConnections(page);
    const dialog = await openDisconnect(page, rowOf(page));
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(rowOf(page)).toHaveCount(0);
    await expect(rowOf(page, 'Jira')).toBeVisible();
  });

  test('TC-20.2: Configure webhook opens its dialog', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));

    await expect(dialog.getByLabel('Webhook secret')).toBeVisible();
  });

  test('TC-20.3: Provider users opens its page', async ({ page }) => {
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
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);
    await rowOf(page).getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Provider users', exact: true }).click();

    await expect(page).toHaveURL(/\/desk\/connections\/[^/]+\/people$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Provider users' })).toBeVisible();
  });
});

test.describe('List and pane BR-22: Add on the page title row', () => {
  test('TC-22.1: Add connection is on the title row, right of the Connections title; the description row has none', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);

    await expect(pageHeader(page)).not.toContainText('Agents, repositories and boards this project is connected to.');
    await expect(addButton(page)).toBeVisible();
    const text = descriptionRow(page).getByText(/^Agents, repositories and boards this project is connected to\./);
    await expect(text).toContainText(
      'Agents, repositories and boards this project is connected to. Pick the repository and board from them on Repository and board.',
    );
    await expect(descriptionRow(page).getByRole('button', { name: 'Add connector' })).toHaveCount(0);
    const title = await page.getByRole('heading', { name: 'Connections', level: 1 }).boundingBox();
    const button = await addButton(page).boundingBox();
    expect(title).not.toBeNull();
    expect(button).not.toBeNull();
    expect(button?.x ?? 0).toBeGreaterThan((title?.x ?? 0) + (title?.width ?? 0) - 1);
    // Same row as the title: the button's vertical span overlaps the title's.
    expect(button?.y ?? 0).toBeLessThan((title?.y ?? 0) + (title?.height ?? 0));
    expect((button?.y ?? 0) + (button?.height ?? 0)).toBeGreaterThan(title?.y ?? 0);
  });

  test('TC-22.2: while the connections load there is no Add connection', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: LIST, times: 1, hold: true });
    await page.goto(CONNECTIONS);

    await expect(page.getByRole('status', { name: 'Loading connectors' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-22.3: on the load error there is no Add connection', async ({ page }) => {
    await failEverySource(page, [LIST, AGENTS_LIST, '/api/providers$']);
    await openConnections(page);

    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-22.4: a read-only member sees the description row and no Add connection', async ({ page }) => {
    await asReader(page);
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);

    await expect(descriptionRow(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  });

  test('TC-22.5: at 390px wide the first sentence and Add connection show and the second sentence is hidden', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await setProjectConnectionsScenario(page, 'repository-only');
    await openConnections(page);

    await expect(
      descriptionRow(page).getByText('Agents, repositories and boards this project is connected to.'),
    ).toBeVisible();
    await expect(addButton(page)).toBeVisible();
    await expect(page.getByText('Pick the repository and board from them on Repository and board.')).toBeHidden();
  });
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
    await installed(page, ['fake']);
    await setProjectConnectionsScenario(page, 'no-plugin');
    await page.route('https://fake.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>The provider</h1>' }),
    );
    await openConnections(page);
    await openAddPane(page);
    await choiceOf(page, 'Fake').click();
    const dialog = paneOf(page, /^Add connection.*Fake/);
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
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('No connectors yet')).toBeVisible();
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
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('No connectors yet')).toBeVisible();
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
    await expect(page.getByText('No connectors yet')).toBeVisible();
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
    const rows = listRegion(page).getByRole('listitem', { name: 'GitHub connection' });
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
    const row = listRegion(page)
      .getByRole('listitem', { name: 'GitHub connection' })
      .filter({ hasText: 'Needs reconnect' });
    await row.getByRole('button', { name: 'Reconnect', exact: true }).click();
    const dialog = paneOf(page, /^Reconnect.*GitHub/);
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
    await openAddPane(page);
    await choiceOf(page, 'Jira').click();
    const dialog = paneOf(page, /^Add connection.*Jira/);
    await dialog.getByLabel('Jira site').fill('https://acme.atlassian.net');
    await dialog.getByLabel('Account email').fill('kim@acme.dev');
    await dialog.getByLabel('API token').fill('token-value');
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Connected Jira.')).toBeVisible();
    const row = rowOf(page, 'Jira');
    await expect(row).toContainText('acme.atlassian.net');
    await expect(row).toContainText('Working');
    await expect(logoIn(row)).toHaveCount(1);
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
 * Managed webhooks (ADR-0106), mocked: the Trello-like managed provider (src/mocks/dto/providers.ts `trelloManaged`) and what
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

    const dialog = paneOf(page, /^Reconnect.*Trello/);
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
    const dialog = paneOf(page, /^Reconnect.*Trello/);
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
    await openAddPane(page);
    await paneOf(page, 'Add connector').getByRole('radio', { name: 'Trello', exact: true }).last().click();
    const dialog = paneOf(page, /^Add connection.*Trello/);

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
      // The picker reads the project's available-plugins, so it gets the same list.
      {
        path: '^/api/projects/[^/]+/available-plugins$',
        body: { agents: [], connectors: [...providers, providersByType.repositoryOnly] },
      },
    ]);
    await openConnections(page);

    const used: [string, string][] = [
      ['repo-account', 'Used for: Repository'],
      ['board-account', 'Used for: Board'],
      ['both-account', 'Used for: Repository and board'],
      ['idle-account', 'Used for: Not used'],
    ];
    for (const [account, label] of used) {
      const row = listRegion(page).getByRole('listitem').filter({ hasText: account });
      await expect(row).toContainText(label);
      await expect(row).toContainText('Working');
    }
    // The plugin choices of the Add pane show each plugin's types.
    const pane = await openAddPane(page);
    const types = (name: string) => pane.getByRole('list', { name: `Capabilities of ${name}` });
    await expect(types('GitHub')).toContainText(/Repository.*Board/s);
    await expect(types('Fake')).toContainText('Repository');
    await expect(types('Fake')).not.toContainText('Board');
    await expect(types('Jira')).toContainText('Board');
    await expect(types('Jira')).not.toContainText('Repository');
    await pane.getByRole('button', { name: 'Close' }).click();
    await expect(
      page.getByText(
        'Agents, repositories and boards this project is connected to. Pick the repository and board from them on Repository and board.',
      ),
    ).toBeVisible();
  });

  test('TC-49.2: with no connections the page says so and how to start', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await openConnections(page);

    await expect(page.getByText('No connectors yet')).toBeVisible();
    await expect(page.getByText("Add a connector. Then pick this project's repository and board.")).toBeVisible();
  });

  test('TC-49.3: a pending list shows a loading state and a failing list an error with Retry', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: LIST, times: 1, hold: true });
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('status', { name: 'Loading connectors' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(addButton(page)).toBeVisible();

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

  test('an Agent row and a Repository or Board row share one card look, status glyph and menu place on a phone', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await answerJson(page, [{ path: LIST, body: [projectConnectionItems.githubBoth] }]);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    // The project's seeded agents stay in the merged list beside the GitHub connection.
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();

    const connectionRow = rowOf(page);
    const agentMenu = listRegion(page)
      .getByRole('button', { name: /^Actions for (?!.*connection$)/ })
      .first();
    const agentRow = agentMenu.locator('xpath=ancestor::li[1]');
    await expect(connectionRow).toBeVisible();
    await expect(agentRow).toBeVisible();

    const card = (row: Locator) =>
      row.evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          border: `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`,
          radius: s.borderTopLeftRadius,
          background: s.backgroundColor,
        };
      });
    expect(await card(agentRow)).toEqual(await card(connectionRow));

    const glyph = async (row: Locator) => {
      const box = await row
        // Repository/Board words, then the Agent words (AgentStatus WORDS).
        .getByText(
          /^(Working|Needs|Unavailable|No credential|Testing|Ready|Not tested|Not checkable|Credential rejected|Can't)/,
        )
        .first()
        .locator('xpath=..')
        .locator('svg')
        .first()
        .boundingBox();
      if (!box) throw new Error('status glyph not laid out');
      return Math.round(box.width);
    };
    expect(await glyph(agentRow)).toBe(await glyph(connectionRow));

    // The three-dot menu is pinned to the top right corner of the card, not stacked under the content.
    const corner = async (row: Locator, menu: Locator) => {
      const r = await row.boundingBox();
      const m = await menu.boundingBox();
      if (!r || !m) throw new Error('row or menu not laid out');
      return { top: Math.round(m.y - r.y), right: Math.round(r.x + r.width - (m.x + m.width)) };
    };
    const connectionMenu = connectionRow.getByRole('button', { name: /^Actions for GitHub connection$/ });
    const fromConnection = await corner(connectionRow, connectionMenu);
    const fromAgent = await corner(agentRow, agentMenu);
    expect(fromAgent.top).toBeLessThanOrEqual(fromConnection.top + 4);
    expect(fromAgent.right).toBeLessThanOrEqual(fromConnection.right + 4);
    // Edit stays beside the menu on the Agent row.
    await expect(agentRow.getByRole('button', { name: /^Edit / })).toBeVisible();
  });
});

/*
 * Configure webhook (BR-2 to BR-5, BR-19 of webhook configuration): the connection's menu, the dialog with the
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

  test('BR-3: the Webhook URL label and value show once, not twice', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'same-connection');
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page));

    await expect(dialog.getByText('Webhook URL', { exact: true })).toHaveCount(1);
    await expect(dialog.getByText(/^https:\/\/agentdesk\.example\.test\/webhooks\/github\//)).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: 'Copy Webhook URL' })).toHaveCount(1);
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
  test('BR-19: the Trello dialog shows the managed body with no API steps and no secret field, and Create webhook works', async ({
    page,
  }) => {
    // The API steps are removed (spec Trello copy): Agent Desk creates the webhook itself.
    await setProjectConnectionsScenario(page, 'managed-board');
    await useManagedWebhook(page, {});
    await openConnections(page);
    const dialog = await openWebhookDialog(page, rowOf(page, 'Trello'), 'Trello');

    await expect(dialog.getByText('Not created', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/key=<your key>/)).toHaveCount(0);
    await expect(dialog.getByText(/tokens\/<your token>\/webhooks/)).toHaveCount(0);
    await expect(dialog.getByText(/Replace <your key> and <your token>/)).toHaveCount(0);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await expect(dialog.getByLabel('Webhook secret')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await expect(dialog.getByText('Active on Trello', { exact: true })).toBeVisible();
  });
});

/** The reason on the marker of a row runs refuse (its tooltip and screen-reader text). */
const RUNS_REFUSED_ROW_REASON =
  "Runs can't use it here: it holds a personal token, and a run could act as its owner. Reconnect it another way, or ask your operator to set RUN_ALLOW_PERSON_TOKENS=true on the api and the worker.";

/**
 * The project's connection list on a deployment of this scenario, as src/mocks/msw/connections.ts serves it
 * (`runsRefusalConnections`), with the plugins named by `enabled` on (default: every one). Call before the first goto.
 */
async function savedOn(
  page: Page,
  scenario: RunsRefusalScenario,
  connections: ProjectConnectionItemDto[],
  enabled: string[] = providerFixtures.map((p) => p.id),
): Promise<void> {
  await setProjectConnectionsScenario(page, 'no-plugin');
  await answerJson(page, [
    { path: '/api/providers$', body: runsRefusalProviders(scenario, providerFixtures) },
    {
      path: '^/api/projects/[^/]+/available-plugins$',
      body: {
        agents: [],
        connectors: runsRefusalProviders(scenario, providerFixtures).filter((p) => enabled.includes(p.id)),
      },
    },
    { path: LIST, body: runsRefusalConnections(scenario, connections) },
  ]);
}

test.describe('BR-32: a saved personal-token connection is marked', () => {
  const { gitlabPersonalWorking, githubBoth } = projectConnectionItems;

  test('TC-32.1: on a refusing deployment the row shows "Runs can\'t use this" beside its health', async ({ page }) => {
    await savedOn(page, 'refusing', [gitlabPersonalWorking]);
    await openConnections(page);
    const row = rowOf(page, 'GitLab');
    await expect(row.getByText("Runs can't use this")).toBeVisible();
    await expect(row.getByText('Working')).toBeVisible();
    await expect(row.getByText(RUNS_REFUSED_ROW_REASON)).toBeAttached();
  });

  test('TC-32.2: with the operator opt-in the same connection has no marker', async ({ page }) => {
    await savedOn(page, 'opt-in', [gitlabPersonalWorking]);
    await openConnections(page);
    await expect(rowOf(page, 'GitLab')).toBeVisible();
    await expect(page.getByText("Runs can't use this")).toHaveCount(0);
  });

  test('TC-32.3: a saved GitHub App connection has no marker on a refusing deployment', async ({ page }) => {
    await savedOn(page, 'refusing', [githubBoth]);
    await openConnections(page);
    await expect(rowOf(page, 'GitHub')).toBeVisible();
    await expect(page.getByText("Runs can't use this")).toHaveCount(0);
  });

  test('TC-32.4: a personal-token connection whose plugin is disabled shows the disabled-plugin status, not the marker', async ({
    page,
  }) => {
    await savedOn(
      page,
      'refusing',
      [gitlabPersonalWorking],
      providerFixtures.map((p) => p.id).filter((id) => id !== 'gitlab'),
    );
    await openConnections(page);
    const row = rowOf(page, 'GitLab');
    await expect(row.getByText('Unavailable')).toBeVisible();
    await expect(row.getByText("Runs can't use this")).toHaveCount(0);
  });
});
