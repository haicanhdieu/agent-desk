import { expect, test, type Locator, type Page } from '@playwright/test';
import { PROVIDER_UNAVAILABLE_PROBLEM_TYPE, type ProjectConnectionItemDto } from '@agentdesk/contracts';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { managedProviderFixtures, providerFixtures } from '../../src/mocks/dto/providers';
import {
  MANAGED_WEBHOOK_SCENARIO_KEY,
  runsRefusalConnections,
  runsRefusalProviders,
  type RunsRefusalScenario,
} from '../../src/mocks/msw/connections';
import {
  INVOICER_API,
  ORG,
  answerJson,
  answerRequest,
  openSideMenu,
  seedLists,
  seedProjectSpace,
  setLegacyReconnect,
  setProjectConnectionsScenario,
} from './mock';

/*
 * BR-28 (mocked), on the project's Connections page: the connect form of every provider offers only token-based
 * methods, and GitHub also the App install. The labels per provider are not fixed, so it
 * asserts the dialog title, that a token method is offered, and that no provider OAuth button appears. Mock catalog:
 * GitHub offers its own App (App ID, slug, key) and a personal access token; GitLab, Jira and Trello a form with a
 * secret field.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

/** The project's available plugins: every provider of the mock catalog (the Add connector choices read this, not the catalog). */
const PLUGINS_PATH = '^/api/projects/[^/]+/available-plugins$';
const ALL_PROVIDERS = [...providerFixtures, ...managedProviderFixtures];

async function openAdd(page: Page, connectors: unknown[] = ALL_PROVIDERS): Promise<Locator> {
  await answerJson(page, [{ path: PLUGINS_PATH, body: { agents: [], connectors } }]);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  return pane;
}

/** Picks a plugin on the plugin choices; the pane moves on at once. `last` takes the last of several with one name. */
async function pickPlugin(pane: Locator, provider: string, last = false): Promise<void> {
  const choice = pane.getByRole('radio', { name: provider, exact: true });
  // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
  await (last ? choice.last() : choice).click();
}

/** The Add pane of a plugin, on the first step it shows. */
async function openConnect(page: Page, provider: string, connectors: unknown[] = providerFixtures): Promise<Locator> {
  const pane = await openAdd(page, connectors);
  await pickPlugin(pane, provider);
  await expect(pane.getByRole('heading', { level: 2 })).toContainText(provider);
  return pane;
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

  test('Connect dialog (older spec, not the webhook TC-28.1): GitLab offers Bot account and Personal access token, and no OAuth button', async ({
    page,
  }) => {
    const dialog = await openConnect(page, 'GitLab');
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await expect(dialog.getByRole('radio', { name: /Bot account/ })).toBeVisible();
    await expect(dialog.getByRole('radio', { name: /Personal access token/ })).toBeVisible();
    await expectNoOAuth(page);

    await dialog.getByRole('radio', { name: /Personal access token/ }).check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByLabel('Personal access token', { exact: true })).toBeVisible();
    await expectNoOAuth(page);
  });

  for (const [provider, field] of [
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

  test('BR-1: GitLab asks for no webhook secret, on the choice or on either method', async ({ page }) => {
    const dialog = await openConnect(page, 'GitLab');
    await expectNoWebhookSecret(dialog);
    for (const [method, field] of [
      ['Bot account', 'Access token'],
      ['Personal access token', 'Personal access token'],
    ] as const) {
      await dialog.getByRole('radio', { name: new RegExp(method) }).check();
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog.getByLabel(field, { exact: true })).toBeVisible();
      await expectNoWebhookSecret(dialog);
      await dialog.getByRole('button', { name: 'Back' }).click();
      await pickPlugin(dialog, 'GitLab');
    }
  });

  for (const [provider, field] of [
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
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem', { name: 'GitHub connection' })
    .first();
  await expect(row.getByText('Webhooks off: this connection cannot receive them')).toBeVisible();
  await row.getByRole('button', { name: 'Actions for GitHub connection' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  const dialog = page.getByRole('complementary');
  await expect(dialog.getByRole('heading', { name: 'Reconnect GitHub', level: 2 })).toBeVisible();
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
 * BR-5 (ADR-0105): an empty key, secret or token is a field error and nothing is saved. There is no fixed
 * text for the error, so the cases assert an error on the named field and that nothing is sent.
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
  const pane = await openAdd(page);
  await pickPlugin(pane, 'Trello', true);
  await expect(pane.getByLabel('API secret', { exact: true })).toBeVisible();
  return pane;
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
    // Trello is enabled for the project (a plugin that is off shows its row as Unavailable, with no Reconnect).
    await answerJson(page, [{ path: PLUGINS_PATH, body: { agents: [], connectors: ALL_PROVIDERS } }]);
    const sent = countConnectRequests(page);
    await seedLists(page, { runs: { total: 3 } });
    await page.goto(CONNECTIONS);
    const row = page
      .getByRole('region', { name: 'Connectors list' })
      .getByRole('listitem', { name: 'Trello connection' });
    await row.getByRole('button', { name: 'Actions for Trello connection' }).click();
    await page.getByRole('button', { name: 'Reconnect' }).click();
    const dialog = page.getByRole('complementary');
    await expect(dialog.getByRole('heading', { name: 'Reconnect Trello', level: 2 })).toBeVisible();
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

    for (const label of CONNECT_FIELDS) await expectFieldError(dialog, label);
    expect(sent()).toBe(0);
    await expect(row).toContainText('Working');
  });
});

/*
 * GitLab: the connect methods (Bot account, Personal access token), reconnect, the row's details and the
 * hand-made webhook with a signing token, mocked. What GitLab accepts is not decided here (that is proved below the UI,
 * in the plugin and the API tests): a case scripts the answer of the mocked API and proves what the screen shows for
 * it. `scriptConnections` answers `POST .../connections` and `PUT .../connections/:id/credential` from a queue and
 * serves the connection list from what those answers saved; every other request goes to the mock API. All tokens are fake.
 */
const items = projectConnectionItems;
const TOKEN = 'glpat-fake-token-0000000000';
const OTHER_TOKEN = 'glpat-fake-token-1111111111';
const BOT_MESSAGE =
  'Paste a service account, project or group access token with the api and write_repository scopes that has not expired.';
const PAT_MESSAGE =
  'Paste your own personal access token with the api and write_repository scopes that has not expired.';
const BANNER = 'Check the details and try again.';
const DID_NOT_ANSWER = 'GitLab did not answer. Try again in a moment.';
const BOTH_SCOPES = 'api, write_repository';
const PERMISSION_DENIED = "You don't have access";

type Step =
  | { kind: 'ok'; row: ProjectConnectionItemDto }
  | { kind: 'field'; message: string }
  | { kind: 'conflict' }
  | { kind: 'unavailable' };

/** A GitLab row as the project's connection list serves it: a bot or a personal token, with what its row shows. */
function gitlabRow(
  method: 'bot' | 'pat',
  over: {
    id?: string;
    accountName?: string;
    token?: string;
    scopes?: string;
    expires?: string;
    health?: ProjectConnectionItemDto['health'];
  } = {},
): ProjectConnectionItemDto {
  const base = method === 'bot' ? items.gitlabBotWorking : items.gitlabPersonalWorking;
  return {
    ...base,
    id: over.id ?? base.id,
    accountName: over.accountName ?? base.accountName,
    health: over.health ?? 'working',
    displayValues: [
      { label: 'Token', value: over.token ?? (method === 'bot' ? 'Project access token' : 'Personal access token') },
      { label: 'Scopes', value: over.scopes ?? BOTH_SCOPES },
      { label: 'Expires', value: over.expires ?? '12 Dec 2027' },
    ],
  };
}

/** Wraps `window.fetch`: the saves of a connection take their answer from `steps`, in order; the list follows them. */
async function scriptConnections(page: Page, initial: ProjectConnectionItemDto[], steps: Step[]): Promise<void> {
  await page.addInitScript(
    (arg) => {
      const original = window.fetch.bind(window);
      let list = arg.initial.slice();
      const queue = arg.steps.slice();
      const answer = (status: number, body: unknown, problem: boolean) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': problem ? 'application/problem+json' : 'application/json' },
        });
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const path = new URL(req ? req.url : String(input), window.location.href).pathname;
        const isList = /^\/api\/projects\/[^/]+\/connections$/.test(path);
        const credential = /^\/api\/projects\/[^/]+\/connections\/([^/]+)\/credential$/.exec(path);
        if (method === 'GET' && isList) return answer(200, list, false);
        const saves = (method === 'POST' && isList) || (method === 'PUT' && credential !== null);
        if (!saves) return original(input, init);
        const step = queue.shift();
        if (step === undefined) return original(input, init);
        if (step.kind === 'field') {
          return answer(
            400,
            {
              type: 'validation',
              title: 'Validation failed',
              status: 400,
              errors: [{ pointer: '/fields/token', detail: step.message }],
            },
            true,
          );
        }
        if (step.kind === 'conflict') {
          return answer(409, { type: 'conflict', title: 'Conflict', status: 409 }, true);
        }
        if (step.kind === 'unavailable') {
          return answer(503, { type: arg.unavailableType, title: 'The provider did not answer.', status: 503 }, true);
        }
        const id = credential?.[1] ?? step.row.id;
        const saved = { ...step.row, id };
        list = list.some((c) => c.id === id) ? list.map((c) => (c.id === id ? saved : c)) : [...list, saved];
        return answer(method === 'POST' ? 201 : 200, saved, false);
      };
    },
    { initial, steps, unavailableType: PROVIDER_UNAVAILABLE_PROBLEM_TYPE },
  );
}

/** Opens the project's Connections page. */
async function openConnections(page: Page): Promise<void> {
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

const gitlabRows = (page: Page): Locator =>
  page.getByRole('region', { name: 'Connectors list' }).getByRole('listitem', { name: 'GitLab connection' });

async function seedScript(page: Page, initial: ProjectConnectionItemDto[], steps: Step[]): Promise<void> {
  await setProjectConnectionsScenario(page, 'no-plugin');
  await seedLists(page, { runs: { total: 3 } });
  await scriptConnections(page, initial, steps);
}

/** The Connect dialog of GitLab on a project with `initial` listed and `steps` answering the saves. */
async function startConnect(page: Page, steps: Step[], initial: ProjectConnectionItemDto[] = []): Promise<Locator> {
  await seedScript(page, initial, steps);
  return openConnect(page, 'GitLab');
}

type Method = 'Bot account' | 'Personal access token';
const fieldOf = (method: Method): string => (method === 'Bot account' ? 'Access token' : 'Personal access token');

async function chooseMethod(dialog: Locator, method: Method): Promise<Locator> {
  await dialog.getByRole('radio', { name: new RegExp(`^${method}`) }).check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  const field = dialog.getByLabel(fieldOf(method), { exact: true });
  await expect(field).toBeVisible();
  return field;
}

async function submitToken(dialog: Locator, method: Method, token: string): Promise<void> {
  await dialog.getByLabel(fieldOf(method), { exact: true }).fill(token);
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
}

/** Connect on a project with no GitLab connection, through the method, to the answer of the first scripted save. */
async function connectThrough(page: Page, method: Method, steps: Step[]): Promise<Locator> {
  const dialog = await startConnect(page, steps);
  await chooseMethod(dialog, method);
  await submitToken(dialog, method, TOKEN);
  return dialog;
}

const connectedToast = (page: Page): Locator => page.getByText('Connected GitLab.', { exact: true });

/** Opens the Reconnect dialog of the only GitLab row, from its menu. */
async function reconnect(page: Page): Promise<Locator> {
  await openConnections(page);
  await gitlabRows(page).getByRole('button', { name: 'Actions for GitLab connection' }).click();
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
  const dialog = page.getByRole('complementary');
  await expect(dialog.getByRole('heading', { name: 'Reconnect GitLab', level: 2 })).toBeVisible();
  return dialog;
}

test.describe('GitLab connect', () => {
  test('TC-1.1: Connect on GitLab asks how to connect, with a description for each method', async ({ page }) => {
    const dialog = await startConnect(page, []);
    await expect(dialog.getByText('How should Agent Desk connect?')).toBeVisible();
    await expect(dialog.getByRole('radio', { name: /^Bot account/ })).toBeVisible();
    await expect(
      dialog.getByText(
        "Agent Desk acts as a bot. Comments and merge requests show the bot's name. Use a service account token, or a project or group access token.",
      ),
    ).toBeVisible();
    await expect(dialog.getByRole('radio', { name: /^Personal access token/ })).toBeVisible();
    await expect(
      dialog.getByText('Agent Desk acts as you. Comments and merge requests show your login.'),
    ).toBeVisible();
  });

  test('TC-1.2: Bot account asks for one masked Access token with its help', async ({ page }) => {
    const dialog = await startConnect(page, []);
    const field = await chooseMethod(dialog, 'Bot account');
    await expect(dialog.locator('input')).toHaveCount(1);
    await expect(field).toHaveAttribute('type', 'password');
    await expect(field).toHaveAccessibleDescription(
      'Needs the api and write_repository scopes. Give a project or group token the Developer role. Stored encrypted. It is never shown again.',
    );
  });

  test('TC-1.3: Personal access token asks for one masked Personal access token with its help', async ({ page }) => {
    const dialog = await startConnect(page, []);
    const field = await chooseMethod(dialog, 'Personal access token');
    await expect(dialog.locator('input')).toHaveCount(1);
    await expect(field).toHaveAttribute('type', 'password');
    await expect(field).toHaveAccessibleDescription(
      'Needs the api and write_repository scopes. Stored encrypted. It is never shown again.',
    );
  });

  test('TC-1.4: an empty Access token is an error on the field and nothing is saved', async ({ page }) => {
    const sent = countConnectRequests(page);
    const dialog = await startConnect(page, []);
    const field = await chooseMethod(dialog, 'Bot account');
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByText('Enter the Access token.')).toBeVisible();
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog).toBeVisible();
    expect(sent()).toBe(0);
    await expect(gitlabRows(page)).toHaveCount(0);
  });

  const accepted: ReadonlyArray<[string, string, string, string]> = [
    ['TC-2.1', 'desk-service', 'Service account token', '12 Dec 2027'],
    ['TC-2.2', 'acme/shop', 'Project access token', '12 Dec 2027'],
    ['TC-2.3', 'acme', 'Group access token', '12 Dec 2027'],
    ['TC-2.4', 'desk-service', 'Service account token', 'Never'],
  ];
  for (const [id, account, token, expires] of accepted) {
    test(`${id}: ${token.toLowerCase()} of ${account} connects through Bot account and its row shows Expires: ${expires}`, async ({
      page,
    }) => {
      await connectThrough(page, 'Bot account', [
        { kind: 'ok', row: gitlabRow('bot', { accountName: account, token, expires }) },
      ]);
      await expect(connectedToast(page)).toBeVisible();
      const row = gitlabRows(page);
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(account);
      await expect(row).toContainText(`Token: ${token}`);
      await expect(row).toContainText(`Scopes: ${BOTH_SCOPES}`);
      await expect(row).toContainText(`Expires: ${expires}`);
    });
  }

  test('TC-3.1: a personal access token connects and its row is under the username', async ({ page }) => {
    await connectThrough(page, 'Personal access token', [
      { kind: 'ok', row: gitlabRow('pat', { accountName: 'jdoe' }) },
    ]);
    await expect(connectedToast(page)).toBeVisible();
    const row = gitlabRows(page);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('jdoe');
    await expect(row).toContainText('Token: Personal access token');
    await expect(row).toContainText(`Scopes: ${BOTH_SCOPES}`);
    await expect(row).toContainText('Expires: 12 Dec 2027');
    await expect(row).not.toContainText(/\bas jdoe\b/);
  });

  test('TC-3.2: a personal access token with no expiry date shows Expires: Never', async ({ page }) => {
    await connectThrough(page, 'Personal access token', [
      { kind: 'ok', row: gitlabRow('pat', { accountName: 'jdoe', expires: 'Never' }) },
    ]);
    await expect(gitlabRows(page)).toContainText('Expires: Never');
  });

  test('TC-4.1: a token of the wrong kind for Bot account shows the Bot account message and clears the field', async ({
    page,
  }) => {
    const dialog = await connectThrough(page, 'Bot account', [{ kind: 'field', message: 'wrong kind' }]);
    await expect(dialog.getByText(BOT_MESSAGE)).toBeVisible();
    await expect(dialog.getByLabel('Access token', { exact: true })).toHaveValue('');
    await expect(dialog).toBeVisible();
  });

  test('TC-4.3: a token of the wrong kind for Personal access token shows its message and saves nothing', async ({
    page,
  }) => {
    const dialog = await connectThrough(page, 'Personal access token', [{ kind: 'field', message: 'wrong kind' }]);
    await expect(dialog.getByText(PAT_MESSAGE)).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await expect(gitlabRows(page)).toHaveCount(0);
  });

  test('TC-4.6: a second token is accepted after the first was refused and the message goes', async ({ page }) => {
    const dialog = await connectThrough(page, 'Bot account', [
      { kind: 'field', message: 'wrong kind' },
      { kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop' }) },
    ]);
    await expect(dialog.getByText(BOT_MESSAGE)).toBeVisible();
    await submitToken(dialog, 'Bot account', OTHER_TOKEN);
    await expect(dialog.getByText(BOT_MESSAGE)).toHaveCount(0);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page)).toContainText('Token: Project access token');
  });

  test('TC-5.1: a personal access token without the scopes shows a message that names both', async ({ page }) => {
    const dialog = await connectThrough(page, 'Personal access token', [{ kind: 'field', message: 'missing scope' }]);
    const message = dialog.getByText(PAT_MESSAGE);
    await expect(message).toBeVisible();
    await expect(message).toContainText('api and write_repository scopes');
  });

  test('TC-5.6: a token with an extra read_user scope lists all three scopes', async ({ page }) => {
    await connectThrough(page, 'Bot account', [
      {
        kind: 'ok',
        row: gitlabRow('bot', { accountName: 'acme/shop', scopes: 'api, read_user, write_repository' }),
      },
    ]);
    await expect(gitlabRows(page)).toContainText('Scopes: api, read_user, write_repository');
  });

  test('TC-6.1: a refused Bot account token is a message on the field, not a banner, and the field is cleared', async ({
    page,
  }) => {
    const dialog = await connectThrough(page, 'Bot account', [{ kind: 'field', message: 'expired' }]);
    await expect(dialog.getByText(BOT_MESSAGE)).toBeVisible();
    await expect(dialog.getByText('Could not connect to GitLab')).toHaveCount(0);
    await expect(dialog.getByLabel('Access token', { exact: true })).toHaveValue('');
  });

  test('TC-6.3: a refused personal access token is a message on the field, not a banner, and the dialog stays', async ({
    page,
  }) => {
    const dialog = await connectThrough(page, 'Personal access token', [{ kind: 'field', message: 'revoked' }]);
    await expect(dialog.getByText(PAT_MESSAGE)).toBeVisible();
    await expect(dialog.getByText('Could not connect to GitLab')).toHaveCount(0);
    await expect(dialog.getByLabel('Personal access token', { exact: true })).toHaveValue('');
    await expect(dialog).toBeVisible();
  });

  test('TC-6.6: a token that expires in a month shows that date on its row', async ({ page }) => {
    const inAMonth = new Date();
    inAMonth.setUTCMonth(inAMonth.getUTCMonth() + 1);
    const expires = inAMonth.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    await connectThrough(page, 'Bot account', [{ kind: 'ok', row: gitlabRow('bot', { expires }) }]);
    await expect(gitlabRows(page)).toContainText(`Expires: ${expires}`);
  });

  test('TC-22.1: when GitLab does not answer the dialog says so, with no field error and no row', async ({ page }) => {
    const dialog = await connectThrough(page, 'Bot account', [{ kind: 'unavailable' }]);
    await expect(dialog.getByText(DID_NOT_ANSWER)).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Access token', { exact: true })).not.toHaveAttribute('aria-invalid', 'true');
    await expect(dialog.getByText(BOT_MESSAGE)).toHaveCount(0);
    await expect(gitlabRows(page)).toHaveCount(0);
  });

  test('TC-22.4: after GitLab did not answer, the same token connects on the next try', async ({ page }) => {
    const dialog = await connectThrough(page, 'Bot account', [
      { kind: 'unavailable' },
      { kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop' }) },
    ]);
    await expect(dialog.getByText(DID_NOT_ANSWER)).toBeVisible();
    await submitToken(dialog, 'Bot account', TOKEN);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
  });
});

test.describe('GitLab reconnect and row', () => {
  const later = '12 Dec 2028';

  test('TC-7.1: reconnecting a bot connection keeps one Working row with the new expiry', async ({ page }) => {
    await seedScript(
      page,
      [gitlabRow('bot', { accountName: 'acme/shop' })],
      [{ kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop', expires: later }) }],
    );
    const dialog = await reconnect(page);
    await submitToken(dialog, 'Bot account', TOKEN);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page)).toContainText('acme/shop');
    await expect(gitlabRows(page)).toContainText('Working');
    await expect(gitlabRows(page)).toContainText(`Expires: ${later}`);
  });

  test('TC-7.4: reconnecting a personal token connection keeps one Working row with the new expiry', async ({
    page,
  }) => {
    await seedScript(
      page,
      [gitlabRow('pat', { accountName: 'jdoe' })],
      [{ kind: 'ok', row: gitlabRow('pat', { accountName: 'jdoe', expires: later }) }],
    );
    const dialog = await reconnect(page);
    await submitToken(dialog, 'Personal access token', TOKEN);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page)).toContainText('jdoe');
    await expect(gitlabRows(page)).toContainText('Working');
    await expect(gitlabRows(page)).toContainText(`Expires: ${later}`);
  });

  test('TC-7.5: a connection that needs reconnect is Working after a new token is accepted', async ({ page }) => {
    await seedScript(
      page,
      [gitlabRow('bot', { accountName: 'harbor-labs', health: 'needs_reconnect' })],
      [{ kind: 'ok', row: gitlabRow('bot', { accountName: 'harbor-labs' }) }],
    );
    await openConnections(page);
    await expect(gitlabRows(page)).toContainText('Needs reconnect');
    await gitlabRows(page).getByRole('button', { name: 'Reconnect', exact: true }).click();
    const dialog = page.getByRole('complementary');
    await submitToken(dialog, 'Bot account', TOKEN);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toContainText('Working');
    await expect(gitlabRows(page)).not.toContainText('Needs reconnect');
  });

  for (const [id, method, account] of [
    ['TC-8.1', 'bot', 'acme/shop'],
    ['TC-8.3', 'pat', 'jdoe'],
  ] as const) {
    test(`${id}: a token of another identity is refused with the banner and the old row stays`, async ({ page }) => {
      await seedScript(page, [gitlabRow(method, { accountName: account })], [{ kind: 'conflict' }]);
      const dialog = await reconnect(page);
      await submitToken(dialog, method === 'bot' ? 'Bot account' : 'Personal access token', TOKEN);
      await expect(dialog.getByText(BANNER)).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(gitlabRows(page)).toContainText(account);
      await expect(gitlabRows(page)).toContainText('Expires: 12 Dec 2027');
    });
  }

  test('TC-8.5: a personal token in the bot field is a message on the field and the row is unchanged', async ({
    page,
  }) => {
    await seedScript(page, [gitlabRow('bot', { accountName: 'acme/shop' })], [{ kind: 'field', message: 'kind' }]);
    const dialog = await reconnect(page);
    await submitToken(dialog, 'Bot account', TOKEN);
    await expect(dialog.getByText(BOT_MESSAGE)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(gitlabRows(page)).toContainText('acme/shop');
    await expect(gitlabRows(page)).toContainText('Token: Project access token');
    await expect(gitlabRows(page)).toContainText('Expires: 12 Dec 2027');
  });

  test('TC-8.7: after another identity was refused, the right token is accepted and the banner goes', async ({
    page,
  }) => {
    await seedScript(
      page,
      [gitlabRow('bot', { accountName: 'acme/shop' })],
      [{ kind: 'conflict' }, { kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop', expires: later }) }],
    );
    const dialog = await reconnect(page);
    await submitToken(dialog, 'Bot account', TOKEN);
    await expect(dialog.getByText(BANNER)).toBeVisible();
    await submitToken(dialog, 'Bot account', OTHER_TOKEN);
    await expect(dialog.getByText(BANNER)).toHaveCount(0);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page)).toContainText('acme/shop');
    await expect(gitlabRows(page)).toContainText(`Expires: ${later}`);
  });

  test('TC-10.1: a connection GitLab no longer accepts shows Needs reconnect, its message and Reconnect', async ({
    page,
  }) => {
    await seedScript(page, [items.gitlabNeedsReconnect], []);
    await openConnections(page);
    const row = gitlabRows(page);
    await expect(row).toContainText('Needs reconnect');
    await expect(row).toContainText('GitLab no longer accepts this connection. Reconnect it to keep runs starting.');
    await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();
  });

  test('TC-10.5: a healthy connection shows Working and no reconnect message', async ({ page }) => {
    await seedScript(page, [items.gitlabBotWorking], []);
    await openConnections(page);
    const row = gitlabRows(page);
    await expect(row).toContainText('Working');
    await expect(row).not.toContainText('Needs reconnect');
    await expect(row).not.toContainText('no longer accepts this connection');
  });

  test('TC-24.1: Reconnect on a bot connection opens on the Access token with the Bot account help', async ({
    page,
  }) => {
    await seedScript(page, [gitlabRow('bot', { accountName: 'acme/shop' })], []);
    const dialog = await reconnect(page);
    await expect(dialog.getByLabel('Access token', { exact: true })).toHaveAccessibleDescription(
      /Give a project or group token the Developer role/,
    );
    await expect(dialog.getByRole('radio')).toHaveCount(0);
  });

  test('TC-24.2: Reconnect on a personal token connection opens on the Personal access token', async ({ page }) => {
    await seedScript(page, [gitlabRow('pat', { accountName: 'jdoe' })], []);
    const dialog = await reconnect(page);
    await expect(dialog.getByLabel('Personal access token', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('Access token', { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('radio')).toHaveCount(0);
  });
});

/** The Connections page on a scenario and the Configure webhook dialog of the one row of `name`. */
async function openWebhookDialog(
  page: Page,
  scenario: Parameters<typeof setProjectConnectionsScenario>[1],
  name: 'GitLab' | 'GitHub',
): Promise<Locator> {
  await setProjectConnectionsScenario(page, scenario);
  await seedLists(page, { runs: { total: 3 } });
  await openConnections(page);
  await page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem', { name: `${name} connection` })
    .getByRole('button', { name: `Actions for ${name} connection` })
    .click();
  await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('GitLab permissions', () => {
  for (const [role, n] of [
    ['member', '1'],
    ['viewer', '2'],
  ] as const) {
    test(`TC-9.${n}: a ${role} gets the permission-denied state with no Connect and no Reconnect`, async ({ page }) => {
      await setProjectConnectionsScenario(page, 'gitlab-bot');
      await seedProjectSpace(page, { role });
      await page.goto(CONNECTIONS);
      await expect(page.getByRole('heading', { name: PERMISSION_DENIED, level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: /^(Connect|Reconnect)/ })).toHaveCount(0);
    });

    test(`TC-32.${n}: a ${role} gets the permission-denied state with no Configure webhook`, async ({ page }) => {
      await setProjectConnectionsScenario(page, 'gitlab-bot');
      await seedProjectSpace(page, { role });
      await page.goto(CONNECTIONS);
      await expect(page.getByRole('heading', { name: PERMISSION_DENIED, level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Configure webhook' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Actions for GitLab connection' })).toHaveCount(0);
    });
  }

  test('TC-9.7: the org owner connects through Bot account and reconnects', async ({ page }) => {
    await seedProjectSpace(page, { role: 'owner' });
    await seedScript(
      page,
      [],
      [
        { kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop' }) },
        { kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop', expires: '12 Dec 2028' }) },
      ],
    );
    const first = await openConnect(page, 'GitLab');
    await chooseMethod(first, 'Bot account');
    await submitToken(first, 'Bot account', TOKEN);
    await expect(gitlabRows(page)).toHaveCount(1);

    await gitlabRows(page).getByRole('button', { name: 'Actions for GitLab connection' }).click();
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    const second = page.getByRole('complementary');
    await submitToken(second, 'Bot account', OTHER_TOKEN);
    await expect(second).toBeHidden();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page)).toContainText('Expires: 12 Dec 2028');
  });

  test('TC-32.7: an admin sees the saved-signing-token dialog with an empty Signing token field', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-webhook-saved', 'GitLab');
    await expect(dialog.getByText('Webhook URL', { exact: true })).toBeVisible();
    await expect(dialog.locator('ol > li')).toHaveCount(6);
    await expect(dialog.getByText('A signing token is saved. Paste a new one to replace it.')).toBeVisible();
    await expect(dialog.getByLabel('Signing token', { exact: true })).toHaveValue('');
  });
});

const SIGNING_TOKEN = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
const FORMAT_ERROR = 'This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_.';
const SAVED = 'A signing token is saved. Paste a new one to replace it.';
const webhookToast = (page: Page): Locator => page.getByText('Webhook configured for GitLab.', { exact: true });

async function saveSigningToken(dialog: Locator, value: string): Promise<void> {
  await dialog.getByLabel('Signing token', { exact: true }).fill(value);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
}

/** Reopens Configure webhook on the only connection row. */
async function reopenWebhook(page: Page): Promise<Locator> {
  await page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('button', { name: 'Actions for GitLab connection' })
    .click();
  await page.getByRole('button', { name: 'Configure webhook', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configure webhook' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('GitLab webhook dialog', () => {
  test('TC-28.1: Configure webhook on GitLab has the lead and the Webhook URL as the only copy box', async ({
    page,
  }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await expect(
      dialog.getByText('Webhooks are set up by hand. Put these values in GitLab, then paste the signing token here.'),
    ).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Put these in GitLab' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Copy/ })).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: 'Copy Webhook URL' })).toBeVisible();
  });

  test('TC-28.2: the Signing token field is masked, has its help, and has no Generate or Copy secret', async ({
    page,
  }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    const field = dialog.getByLabel('Signing token', { exact: true });
    await expect(field).toHaveAttribute('type', 'password');
    await expect(field).toHaveAccessibleDescription('The token you generated in GitLab. It starts with whsec_.');
    await expect(dialog.getByRole('button', { name: 'Generate' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Copy secret' })).toHaveCount(0);
  });

  test('TC-28.3: the numbered steps name the signing token, the triggers and SSL verification in order', async ({
    page,
  }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    const steps = dialog.locator('ol > li');
    await expect(steps).toHaveCount(6);
    await expect(steps.nth(0)).toContainText('GitLab 19.1');
    await expect(steps.nth(1)).toHaveText(
      'Select Generate signing token and copy the token. GitLab shows it only once.',
    );
    await expect(steps.nth(2)).toHaveText('Under Trigger, tick Comments and Confidential comments.');
    await expect(steps.nth(3)).toHaveText('Under SSL verification, tick Enable SSL verification.');
    await expect(steps.nth(4)).toHaveText(
      'Save the webhook in GitLab, then paste the signing token below and select Save.',
    );
    await expect(steps.nth(5)).toContainText('Warning:');
  });

  test('TC-28.4: a GitHub connection keeps the Webhook secret dialog with Generate', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'same-connection', 'GitHub');
    await expect(dialog.getByLabel('Webhook secret', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Generate' })).toBeVisible();
    await expect(dialog.getByLabel('Signing token')).toHaveCount(0);
  });

  test('TC-28.5: when the configuration does not load there is an error and no lead line', async ({ page }) => {
    await answerRequest(page, {
      method: 'GET',
      path: '/webhook-configuration$',
      times: 30,
      problem: { status: 500, title: 'Internal server error' },
    });
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await expect(dialog.getByText('Could not load the webhook configuration.')).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText('Put these values in GitLab, then save your secret here.')).toHaveCount(0);
  });

  test('TC-36.1: step 6 warns that a confidential comment gets a reply everyone can read', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await expect(dialog.locator('ol > li').nth(5)).toHaveText(
      'Warning: with Confidential comments ticked, a command in an internal note gets a reply that everyone who can see the issue or merge request can read.',
    );
  });

  test('TC-36.2: a GitHub connection shows no such warning', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'same-connection', 'GitHub');
    await expect(dialog.getByText(/Confidential comments/)).toHaveCount(0);
  });

  test('TC-38.1: step 1 names GitLab 19.1 and Polling for an older GitLab', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await expect(dialog.locator('ol > li').nth(0)).toHaveText(
      "In GitLab 19.1 or later, open your project's Settings > Webhooks, add a webhook and paste the Webhook URL into URL. On an older GitLab, use Polling.",
    );
  });

  test('TC-38.2: a GitHub connection shows no GitLab version text', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'same-connection', 'GitHub');
    await expect(dialog.getByText(/19\.1/)).toHaveCount(0);
    await expect(dialog.getByText(/older GitLab/)).toHaveCount(0);
  });

  const refused: ReadonlyArray<[string, string, string]> = [
    ['TC-37.1', '40 characters without whsec_', 'x'.repeat(40)],
    ['TC-37.2', 'whsec_ followed by characters that are not base64', 'whsec_not*base64!!'],
    ['TC-37.3', 'an empty value', ''],
    ['TC-37.4', '15 characters', `whsec_${'A'.repeat(9)}`],
    ['TC-37.7', '257 characters', `whsec_${'A'.repeat(251)}`],
  ];
  for (const [id, what, value] of refused) {
    test(`${id}: ${what} gets the format error and nothing is saved`, async ({ page }) => {
      const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
      await saveSigningToken(dialog, value);
      await expect(dialog.getByText(FORMAT_ERROR)).toBeVisible();
      await expect(dialog.getByLabel('Signing token', { exact: true })).toHaveValue(value);
      await expect(webhookToast(page)).toHaveCount(0);
      await expect(dialog).toBeVisible();
    });
  }

  const savedValues: ReadonlyArray<[string, string, string]> = [
    ['TC-37.5', '16 characters', `whsec_${'A'.repeat(10)}`],
    ['TC-37.6', '256 characters', `whsec_${'A'.repeat(250)}`],
  ];
  for (const [id, what, value] of savedValues) {
    test(`${id}: ${what} is saved`, async ({ page }) => {
      const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
      await saveSigningToken(dialog, value);
      await expect(webhookToast(page)).toBeVisible();
    });
  }

  test('TC-37.9: a value that is not a signing token leaves the saved one in place', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-webhook-saved', 'GitLab');
    await saveSigningToken(dialog, 'not-a-signing-token');
    await expect(dialog.getByText(FORMAT_ERROR)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect((await reopenWebhook(page)).getByText(SAVED)).toBeVisible();
  });

  test('TC-37.10: a valid signing token is saved and the dialog says so when reopened', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await saveSigningToken(dialog, SIGNING_TOKEN);
    await expect(webhookToast(page)).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect((await reopenWebhook(page)).getByText(SAVED)).toBeVisible();
  });
});

test.describe('GitLab webhook mode', () => {
  const REPO_BOARD = `/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`;
  const modeOf = (page: Page, side: 'Repository' | 'Board'): Locator =>
    page.getByRole('radiogroup', { name: `${side} trigger mode` }).getByRole('radio', { name: 'Webhook' });

  /** Moves to Repository and board through the side menu: the mock API holds its state for one page load only. */
  async function goToRepoBoard(page: Page): Promise<void> {
    const menu = await openSideMenu(page);
    await menu.getByRole('link', { name: 'Repository and board' }).click();
    await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Board', level: 2, exact: true })).toBeVisible();
  }

  test('TC-29.1: Webhook cannot be chosen for the GitLab sides before a signing token is saved', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'gitlab-bot');
    await seedLists(page, { runs: { total: 3 } });
    await page.goto(REPO_BOARD);
    await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toBeVisible();
    await expect(modeOf(page, 'Repository')).toBeDisabled();
    await expect(modeOf(page, 'Board')).toBeDisabled();
  });

  test('TC-29.3: after the signing token is saved, Webhook can be chosen for both sides and stays chosen', async ({
    page,
  }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await saveSigningToken(dialog, SIGNING_TOKEN);
    await expect(webhookToast(page)).toBeVisible();
    await goToRepoBoard(page);
    await expect(modeOf(page, 'Repository')).toBeEnabled();
    await expect(modeOf(page, 'Board')).toBeEnabled();
    await modeOf(page, 'Repository').click();
    await expect(modeOf(page, 'Repository')).toBeChecked();
    await expect(modeOf(page, 'Board')).toBeChecked();
    // Saved: the "Setting up the webhook…" status is gone, and Webhook is still chosen for both sides after leaving
    // Repository and board and coming back (not just picked on screen).
    await expect(page.getByText('Setting up the webhook…')).toHaveCount(0);
    const menu = await openSideMenu(page);
    await menu.getByRole('link', { name: 'Connections' }).click();
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    await goToRepoBoard(page);
    await expect(modeOf(page, 'Repository')).toBeChecked();
    await expect(modeOf(page, 'Board')).toBeChecked();
  });

  test('TC-29.4: a value that is not a signing token leaves Webhook unavailable', async ({ page }) => {
    const dialog = await openWebhookDialog(page, 'gitlab-bot', 'GitLab');
    await saveSigningToken(dialog, 'not-a-signing-token');
    await expect(dialog.getByText(FORMAT_ERROR)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await goToRepoBoard(page);
    await expect(modeOf(page, 'Repository')).toBeDisabled();
    await expect(modeOf(page, 'Board')).toBeDisabled();
  });
});

/*
 * The Add pane (connector page redesign): the method step, the Back control, the success and return paths of a
 * connect, and the pane header. The plugins are the mock catalog's: GitHub (logo, two methods), GitLab (logo, two
 * form methods), Jira (logo, one method), Fake (no logo, one redirect method).
 */
const header = (pane: Locator): Locator => pane.getByRole('heading', { level: 2 });
const GITHUB_LOGO = /^M12 \.297c/;
const GITLAB_LOGO = /^m23\.6004/;

test.describe('BR-6: method step, fields, help text, Back', () => {
  test('TC-6.1: picking a plugin with two methods moves on at once to the method choice with Continue and Back', async ({
    page,
  }) => {
    await seedScript(page, [], []);
    const pane = await openAdd(page);
    await expect(pane.getByRole('button', { name: 'Continue' })).toHaveCount(0);
    await pickPlugin(pane, 'GitHub');
    await expect(pane.getByText('How should Agent Desk connect?')).toBeVisible();
    await expect(pane.getByRole('radio', { name: /^GitHub App/ })).toBeVisible();
    await expect(pane.getByRole('radio', { name: /^Personal access token/ })).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Continue' })).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Back' })).toBeVisible();
  });

  test("TC-6.2: a chosen method and Continue show that method's fields with the help text it has", async ({ page }) => {
    await seedScript(page, [], []);
    const pane = await openConnect(page, 'GitLab');
    await chooseMethod(pane, 'Bot account');
    await expect(pane.getByLabel('Access token', { exact: true })).toHaveAccessibleDescription(
      'Needs the api and write_repository scopes. Give a project or group token the Developer role. Stored encrypted. It is never shown again.',
    );
    await pane.getByRole('button', { name: 'Back' }).click();
    await pickPlugin(pane, 'GitLab');
    await chooseMethod(pane, 'Personal access token');
    await expect(pane.getByLabel('Personal access token', { exact: true })).toHaveAccessibleDescription(
      'Needs the api and write_repository scopes. Stored encrypted. It is never shown again.',
    );
  });

  test('TC-6.4: Back on the fields step shows the plugin choices again, titled Add connector', async ({ page }) => {
    await seedScript(page, [], []);
    const pane = await openConnect(page, 'Jira');
    await expect(pane.getByLabel('API token', { exact: true })).toBeVisible();
    await pane.getByRole('button', { name: 'Back' }).click();
    await expect(header(pane)).toHaveText('Add connector');
    await expect(pane.getByText('Pick what to connect to this project.')).toBeVisible();
    await expect(pane.getByRole('radio', { name: /^Jira/ })).toBeVisible();
    await expect(pane.getByLabel('API token', { exact: true })).toHaveCount(0);
  });

  test('TC-6.5: Back on the method step shows the plugin choices again', async ({ page }) => {
    await seedScript(page, [], []);
    const pane = await openConnect(page, 'GitHub');
    await expect(pane.getByText('How should Agent Desk connect?')).toBeVisible();
    await pane.getByRole('button', { name: 'Back' }).click();
    await expect(header(pane)).toHaveText('Add connector');
    await expect(pane.getByText('Pick what to connect to this project.')).toBeVisible();
    await expect(pane.getByRole('radio', { name: /^GitHub/ })).toBeVisible();
  });
});

test.describe('BR-8: a form connect succeeds', () => {
  test('TC-8.1: saving valid fields closes the pane, toasts Connected GitLab. and lists a row with its logo', async ({
    page,
  }) => {
    await seedScript(page, [], [{ kind: 'ok', row: gitlabRow('bot', { accountName: 'acme/shop' }) }]);
    const pane = await openConnect(page, 'GitLab');
    await chooseMethod(pane, 'Bot account');
    await submitToken(pane, 'Bot account', TOKEN);
    await expect(pane).toBeHidden();
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(1);
    await expect(gitlabRows(page).locator('svg path').first()).toHaveAttribute('d', GITLAB_LOGO);
  });

  test('TC-8.2: a second connection to a plugin that is already connected is added next to the first', async ({
    page,
  }) => {
    await seedScript(
      page,
      [gitlabRow('bot', { accountName: 'acme/shop' })],
      [
        {
          kind: 'ok',
          row: gitlabRow('bot', { id: '7c1f4a52-3b9e-4d1a-8f60-2a5d9e0b6c34', accountName: 'acme/other' }),
        },
      ],
    );
    const pane = await openConnect(page, 'GitLab');
    await chooseMethod(pane, 'Bot account');
    await submitToken(pane, 'Bot account', TOKEN);
    await expect(connectedToast(page)).toBeVisible();
    await expect(gitlabRows(page)).toHaveCount(2);
    await expect(gitlabRows(page).nth(0)).toContainText('acme/shop');
    await expect(gitlabRows(page).nth(1)).toContainText('acme/other');
  });
});

test.describe('BR-9: a redirect connect returns to Connections', () => {
  test('TC-9.1: the return from the provider shows the Connected banner and the list, with no pane', async ({
    page,
  }) => {
    await seedScript(page, [items.githubBoth], []);
    await page.goto(`${CONNECTIONS}?connected=github`);
    await expect(page.getByText('Connected GitHub.', { exact: true })).toBeVisible();
    await expect(page.getByRole('listitem', { name: 'GitHub connection' })).toBeVisible();
    await expect(page.getByRole('complementary')).toHaveCount(0);
  });

  test('TC-9.2: a failed return shows the not connected banner and the list, with no pane', async ({ page }) => {
    await seedScript(page, [items.githubBoth], []);
    await page.goto(`${CONNECTIONS}?connectError=github`);
    await expect(page.getByText('GitHub was not connected', { exact: true })).toBeVisible();
    await expect(page.getByRole('listitem', { name: 'GitHub connection' })).toBeVisible();
    await expect(page.getByRole('complementary')).toHaveCount(0);
  });

  test('TC-9.3: Continue on a redirect plugin goes to the provider and lands back with the banner and no pane', async ({
    page,
  }) => {
    await seedLists(page, { runs: { total: 3 } });
    // The provider answers its install page with a redirect back to Connections, as the real one does.
    await page.route('https://fake.invalid/**', (route) =>
      route.fulfill({
        status: 302,
        headers: { location: new URL(`${CONNECTIONS}?connected=fake`, page.url()).href },
      }),
    );
    const pane = await openConnect(page, 'Fake');
    await pane.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Connected Fake.', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\?connected=fake/);
    await expect(page.getByRole('complementary')).toHaveCount(0);
  });
});

test.describe('BR-21: the pane header names the plugin', () => {
  test('TC-21.1: the plugin choices are titled Add connector with no logo', async ({ page }) => {
    await seedScript(page, [], []);
    const pane = await openAdd(page);
    await expect(header(pane)).toHaveText('Add connector');
    await expect(header(pane).locator('svg')).toHaveCount(0);
  });

  test('TC-21.2: a plugin with a logo shows "Add connection · logo name" on the method step and on the fields', async ({
    page,
  }) => {
    await seedScript(page, [], []);
    const pane = await openConnect(page, 'GitHub');
    await expect(pane.getByText('How should Agent Desk connect?')).toBeVisible();
    // The "·" is drawn but hidden from screen readers (spec, Gate P2 change 2), so the accessible name has no dot.
    await expect(header(pane)).toHaveAccessibleName('Add connection GitHub');
    await expect(header(pane)).toContainText('·');
    await expect(header(pane).locator('svg path').first()).toHaveAttribute('d', GITHUB_LOGO);
    await expect(header(pane).getByText('GitHub', { exact: true })).toBeVisible();

    await pane.getByRole('radio', { name: /^Personal access token/ }).check();
    await pane.getByRole('button', { name: 'Continue' }).click();
    await expect(pane.getByLabel('Personal access token', { exact: true })).toBeVisible();
    await expect(header(pane)).toHaveAccessibleName('Add connection GitHub');
    await expect(header(pane)).toContainText('·');
    await expect(header(pane).locator('svg path').first()).toHaveAttribute('d', GITHUB_LOGO);
  });

  test('TC-21.3: a plugin with no logo shows its initials and its name', async ({ page }) => {
    await seedScript(page, [], []);
    const pane = await openConnect(page, 'Fake');
    await expect(header(pane).locator('svg')).toHaveCount(0);
    await expect(header(pane).getByText('FA', { exact: true })).toBeVisible();
    await expect(header(pane).getByText('Fake', { exact: true })).toBeVisible();
  });

  test('TC-21.4: Reconnect on a row titles the pane "Reconnect logo name"', async ({ page }) => {
    await seedScript(page, [gitlabRow('bot', { accountName: 'acme/shop' })], []);
    const pane = await reconnect(page);
    await expect(header(pane)).toHaveAccessibleName('Reconnect GitLab');
    await expect(header(pane).locator('svg path').first()).toHaveAttribute('d', GITLAB_LOGO);
  });

  test('TC-21.6: a long plugin name wraps within the header and does not overflow the pane', async ({ page }) => {
    const longName = 'Enterprise Source Control Platform for Regulated Industries Edition';
    const github = providerFixtures.find((p) => p.id === 'github');
    if (github === undefined) throw new Error('the github provider fixture is missing');
    await seedScript(page, [], []);
    // The choices read the project's plugins; the pane header reads the provider catalog.
    await answerJson(page, [{ path: '/api/providers$', body: [{ ...github, displayName: longName }] }]);
    const pane = await openConnect(page, longName, [{ ...github, displayName: longName }]);
    const title = header(pane);
    await expect(title.getByText(longName, { exact: true })).toBeVisible();
    const paneBox = await pane.boundingBox();
    const titleBox = await title.boundingBox();
    if (paneBox === null || titleBox === null) throw new Error('the pane or its header has no box');
    expect(titleBox.x).toBeGreaterThanOrEqual(paneBox.x);
    expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);
    // Wrapped onto more than one line: taller than a single-line title.
    expect(titleBox.height).toBeGreaterThan(36);
    expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
});

/** The reason a refused method shows in place of its description. */
const RUNS_REFUSED_REASON =
  'Blocked for security: a run handles untrusted code and could act as the owner of a personal token. Pick another way, or ask your operator to set RUN_ALLOW_PERSON_TOKENS=true on the api and the worker.';

/**
 * A deployment of this scenario: the providers (the page's own lookups and the picker's available plugins) and the
 * project's connection list as src/mocks/msw/connections.ts serves them (`runsRefusalProviders`,
 * `runsRefusalConnections`). Call before the first `page.goto`; returns the providers it serves.
 */
async function deployment(
  page: Page,
  scenario: RunsRefusalScenario,
  connections: ProjectConnectionItemDto[] = [],
  catalog = providerFixtures,
) {
  const providers = runsRefusalProviders(scenario, catalog);
  await setProjectConnectionsScenario(page, 'no-plugin');
  await seedLists(page, { runs: { total: 3 } });
  await answerJson(page, [
    { path: '/api/providers$', body: providers },
    { path: PLUGINS_PATH, body: { agents: [], connectors: providers } },
    { path: '^/api/projects/[^/]+/connections$', body: runsRefusalConnections(scenario, connections) },
  ]);
  return providers;
}

/** GitHub with only its personal access token method. */
const githubTokenOnlyCatalog = providerFixtures.map((p) =>
  p.id === 'github' ? { ...p, connect: p.connect.filter((m) => m.id === 'pat') } : p,
);

/** Reconnect from the row's menu; the pane opens on the method step or fields. */
async function reconnectRow(page: Page, name: string): Promise<Locator> {
  await openConnections(page);
  await page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem', { name: `${name} connection` })
    .getByRole('button', { name: `Actions for ${name} connection` })
    .click();
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
  const pane = page.getByRole('complementary');
  await expect(pane.getByRole('heading', { name: `Reconnect ${name}`, level: 2 })).toBeVisible();
  return pane;
}

test.describe('BR-31: a personal token method runs refuse', () => {
  test('TC-31.1: the personal access token method shows disabled with the reason; the App method is selectable', async ({
    page,
  }) => {
    const providers = await deployment(page, 'refusing');
    const pane = await openConnect(page, 'GitHub', providers);
    const token = pane.getByRole('radio', { name: /Personal access token/ });
    await expect(token).toBeDisabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toBeVisible();
    await expect(pane.getByRole('radio', { name: /GitHub App/ })).toBeEnabled();
  });

  test('TC-31.1: GitLab personal access token shows disabled with the operator setting; Bot account is selectable', async ({
    page,
  }) => {
    const providers = await deployment(page, 'refusing');
    const pane = await openConnect(page, 'GitLab', providers);
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeDisabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toBeVisible();
    await expect(pane.getByRole('radio', { name: /Bot account/ })).toBeEnabled();
  });

  test('TC-31.2: a plugin whose only method is refused shows the method step with the reason and Continue disabled', async ({
    page,
  }) => {
    const providers = await deployment(page, 'refusing', [], githubTokenOnlyCatalog);
    const pane = await openConnect(page, 'GitHub', providers);
    await expect(pane.getByText('How should Agent Desk connect?')).toBeVisible();
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeDisabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  test('TC-31.3: Reconnect on a saved personal-token connection opens on the method step with it disabled and the other pickable', async ({
    page,
  }) => {
    await deployment(page, 'refusing', [items.gitlabPersonalWorking]);
    const pane = await reconnectRow(page, 'GitLab');
    await expect(pane.getByText('How should Agent Desk connect?')).toBeVisible();
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeDisabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toBeVisible();
    await expect(pane.getByRole('radio', { name: /Bot account/ })).toBeEnabled();
    await pane.getByRole('radio', { name: /Bot account/ }).check();
    await expect(pane.getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  test('TC-31.4: with the operator opt-in the personal access token method is enabled with no reason', async ({
    page,
  }) => {
    const providers = await deployment(page, 'opt-in');
    const pane = await openConnect(page, 'GitHub', providers);
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeEnabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toHaveCount(0);
  });

  test('TC-31.4: with the operator opt-in the GitLab personal access token method is enabled with no reason', async ({
    page,
  }) => {
    const providers = await deployment(page, 'opt-in');
    const pane = await openConnect(page, 'GitLab', providers);
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeEnabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toHaveCount(0);
  });

  test('TC-31.5: on a non-production deployment the personal access token method is enabled with no reason', async ({
    page,
  }) => {
    const providers = await deployment(page, 'non-production');
    const pane = await openConnect(page, 'GitHub', providers);
    await expect(pane.getByRole('radio', { name: /Personal access token/ })).toBeEnabled();
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toHaveCount(0);
  });

  test('TC-31.6: Reconnect on a saved personal-token connection with no other method shows the reason and no way to continue', async ({
    page,
  }) => {
    await deployment(page, 'refusing', [items.githubPersonalWorking], githubTokenOnlyCatalog);
    const pane = await reconnectRow(page, 'GitHub');
    await expect(pane.getByText(RUNS_REFUSED_REASON)).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await expect(pane.locator('input[type="password"]')).toHaveCount(0);
  });
});
