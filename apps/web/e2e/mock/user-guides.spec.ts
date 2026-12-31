import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AgentPluginDto, ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { agentsFixture } from '../../src/mocks/dto/agents';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { ids } from '../../src/mocks/dto/ids';
import { loginMethodDtos, loginPluginDtos } from '../../src/mocks/dto/loginMethods';
import { agentPluginDtos } from '../../src/mocks/dto/plugins';
import { MOCK_PUBLIC_ORIGIN, providerFixtures } from '../../src/mocks/dto/providers';
import { MOCK_SETUP_CODE, type LoginScenario } from '../../src/mocks/msw/loginMethods';
import {
  INVOICER_API,
  ORG,
  answerJson,
  seedAgents,
  seedLists,
  seedLoginMethods,
  seedOnboarding,
  seedPlatform,
  setProjectConnectionsScenario,
  startSignedOut,
} from './mock';

/*
 * The setup guides of the connection, login method and agent forms (spec 2026-12-29-plugin-user-guides, TC-1.x to
 * TC-45.x; the project setup step cases are in setup-agent.spec.ts). The mock catalog gives every choice its own guide
 * text. A case that needs a plugin without a guide answers the catalog with a copy that drops the field.
 */
test.setTimeout(60_000);
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const CALLBACK = `${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback`;
const CALLBACK_HELP = 'Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret.';
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nTYPED-KEY-751\n-----END RSA PRIVATE KEY-----\n';
/** The real guide of OpenCode with no credential: its words are what TC-45 expects a person to read. */
const NO_SIGN_IN_GUIDE = readFileSync(
  new URL('../../../../plugins/opencode-agent/docs/user-guides/connect-opencode-free.md', import.meta.url),
  'utf8',
);

// Shared locators.
const pane = (page: Page): Locator => page.getByRole('complementary');
const guideButton = (scope: Locator | Page): Locator => scope.getByRole('button', { name: 'Read the setup guide' });
const askLine = (scope: Locator | Page, name: string): Locator =>
  scope.getByText(`Not sure what to set up at ${name}?`, { exact: true });
const guideDialog = (page: Page, title: string): Locator => page.getByRole('dialog', { name: title, exact: true });
const guideBody = (dialog: Locator): Locator => dialog.getByRole('region', { name: 'Guide' });

async function expectNoGuide(scope: Locator): Promise<void> {
  await expect(scope.getByText(/Not sure what to set up at/)).toHaveCount(0);
  await expect(guideButton(scope)).toHaveCount(0);
}

async function expectGuideLine(scope: Locator, name: string): Promise<void> {
  await expect(askLine(scope, name)).toBeVisible();
  await expect(guideButton(scope)).toBeVisible();
}

/** Presses the button in `scope` and returns the dialog that opens. */
async function openGuide(page: Page, scope: Locator, title: string): Promise<Locator> {
  await guideButton(scope).click();
  const dialog = guideDialog(page, title);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function closeGuide(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

const top = async (locator: Locator): Promise<number> => {
  const box = await locator.boundingBox();
  if (box === null) throw new Error('the element is not on screen');
  return box.y;
};

// ---- Connections ----

/** A copy of the catalog without the guide of the given methods of a provider (all of them when none is named). */
const providersWithout = (providerId: string, ...methods: string[]): ProviderDto[] =>
  providerFixtures.map((p) =>
    p.id !== providerId
      ? p
      : {
          ...p,
          connect: p.connect.map((m) =>
            methods.length === 0 || methods.includes(m.id) ? { ...m, guide: undefined } : m,
          ),
        },
  );

/** The mock serves the given catalog, and every provider of it can be added. */
async function answerCatalog(page: Page, providers: ProviderDto[] = providerFixtures): Promise<void> {
  await answerJson(page, [
    { path: '^/api/providers$', body: providers },
    { path: '^/api/projects/[^/]+/available-plugins$', body: { agents: agentPluginDtos, connectors: providers } },
  ]);
}

async function openConnections(page: Page): Promise<void> {
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
}

async function openChoices(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Add connector', exact: true }).first().click();
  await expect(pane(page).getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  return pane(page);
}

/** Picks a plugin on the choices; a click, not a check: the pane moves on at once. */
async function pickProvider(page: Page, name: string): Promise<Locator> {
  await pane(page).getByRole('radio', { name, exact: true }).click();
  await expect(pane(page).getByRole('heading', { level: 2 })).toContainText(name);
  return pane(page);
}

async function startConnect(page: Page, name: string, providers?: ProviderDto[]): Promise<Locator> {
  await answerCatalog(page, providers);
  await openConnections(page);
  await openChoices(page);
  return pickProvider(page, name);
}

const methodRadio = (scope: Locator, name: string): Locator =>
  scope.getByRole('radio', { name: new RegExp(`^${name}`) });

async function toFields(scope: Locator): Promise<void> {
  await scope.getByRole('button', { name: 'Continue', exact: true }).click();
}

async function githubAppFields(page: Page): Promise<Locator> {
  const form = await startConnect(page, 'GitHub');
  await toFields(form);
  await expect(form.getByLabel('App ID')).toBeVisible();
  return form;
}

async function pickPrivateKey(form: Locator): Promise<void> {
  await form.getByLabel('Private key').setInputFiles({
    name: 'my-app.private-key.pem',
    mimeType: 'application/x-pem-file',
    buffer: Buffer.from(PEM),
  });
  await expect(form.getByText('my-app.private-key.pem', { exact: true })).toBeVisible();
}

interface TypedApp {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
}

const APP: TypedApp = { appId: '12345', slug: 'my-app', clientId: 'Iv1.typed', clientSecret: 'typed-secret-value' };

async function fillGithubApp(form: Locator, values: TypedApp): Promise<void> {
  await form.getByLabel('App ID').fill(values.appId);
  await form.getByLabel('App slug').fill(values.slug);
  await pickPrivateKey(form);
  await form.getByLabel('Client ID', { exact: true }).fill(values.clientId);
  await form.getByLabel('Client secret', { exact: true }).fill(values.clientSecret);
}

async function expectGithubAppKept(form: Locator, values: TypedApp): Promise<void> {
  await expect(form.getByLabel('App ID')).toHaveValue(values.appId);
  await expect(form.getByLabel('App slug')).toHaveValue(values.slug);
  await expect(form.getByText('my-app.private-key.pem', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Client ID', { exact: true })).toHaveValue(values.clientId);
  await expect(form.getByLabel('Client secret', { exact: true })).toHaveValue(values.clientSecret);
}

/** Lists `row` as the project's only connection and presses Reconnect on it. */
async function reconnect(page: Page, row: ProjectConnectionItemDto, name: string): Promise<Locator> {
  await setProjectConnectionsScenario(page, 'no-plugin');
  await seedLists(page, { runs: { total: 3 } });
  await answerCatalog(page);
  await answerJson(page, [{ path: '^/api/projects/[^/]+/connections$', body: [row] }]);
  await openConnections(page);
  await page.getByRole('button', { name: `Actions for ${name} connection` }).click();
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
  await expect(pane(page).getByRole('heading', { name: `Reconnect ${name}`, level: 2 })).toBeVisible();
  return pane(page);
}

test.describe('BR-1: the guide line on Add connection', () => {
  test('TC-1.1: GitHub method choice shows the line under the method cards', async ({ page }) => {
    const form = await startConnect(page, 'GitHub');

    await expect(methodRadio(form, 'GitHub App')).toBeChecked();
    await expectGuideLine(form, 'GitHub');
    const cards = form.getByRole('radiogroup');
    const box = await cards.boundingBox();
    if (box === null) throw new Error('the method cards are not on screen');
    const gap = (await top(askLine(form, 'GitHub'))) - (box.y + box.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    // Directly under the cards: the pane's own spacing (about 18px), with nothing in between.
    expect(gap).toBeLessThanOrEqual(32);
  });

  test('TC-1.2: the top of the GitHub App fields step shows the line', async ({ page }) => {
    const form = await githubAppFields(page);

    await expectGuideLine(form, 'GitHub');
    expect(await top(askLine(form, 'GitHub'))).toBeLessThan(await top(form.getByLabel('App ID')));
    expect(await top(askLine(form, 'GitHub'))).toBeLessThan(await top(form.getByText('Callback URL', { exact: true })));
  });

  test('TC-1.3: GitLab shows the line on the method choice and on the fields', async ({ page }) => {
    const form = await startConnect(page, 'GitLab');

    await expectGuideLine(form, 'GitLab');
    await toFields(form);
    await expect(form.getByLabel('Access token', { exact: true })).toBeVisible();
    await expectGuideLine(form, 'GitLab');
  });

  for (const [id, name] of [
    ['TC-1.4', 'Jira'],
    ['TC-1.5', 'Trello'],
  ] as const) {
    test(`${id}: the ${name} pane shows the line`, async ({ page }) => {
      const form = await startConnect(page, name);

      await expectGuideLine(form, name);
    });
  }

  test('TC-1.6: the plugin picker shows no guide line', async ({ page }) => {
    await answerCatalog(page);
    await openConnections(page);
    const picker = await openChoices(page);

    await expect(picker.getByRole('radio', { name: 'GitHub', exact: true })).toBeVisible();
    await expectNoGuide(picker);
  });

  test('TC-1.7: the waiting step shows no guide line', async ({ page, context }) => {
    await context.route('https://github.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Install the App</h1>' }),
    );
    await answerJson(page, [
      {
        method: 'POST',
        path: '^/api/projects/[^/]+/connection-requests$',
        body: { url: 'https://github.invalid/install', requestId: ids.connection.harbor },
      },
      {
        path: '^/api/projects/[^/]+/connection-requests/[^/]+$',
        body: { status: 'waiting', approval: false },
      },
    ]);
    const form = await githubAppFields(page);
    await fillGithubApp(form, APP);
    await form.getByRole('button', { name: 'Continue to GitHub' }).click();

    await expect(form.getByRole('heading', { name: 'Waiting for GitHub' })).toBeVisible();
    await expectNoGuide(form);
  });

  test('BR-4: a guide open when the waiting step starts does not come back', async ({ page, context }) => {
    await context.route('https://github.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Install the App</h1>' }),
    );
    // The start is answered only once the guide is open, so the waiting step arrives under it.
    await page.addInitScript((requestId) => {
      const original = window.fetch.bind(window);
      const held = new Promise<void>((resolve) => window.addEventListener('answer-start', () => resolve()));
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const { pathname } = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'POST' || !/\/connection-requests$/.test(pathname)) return original(input, init);
        await held;
        return Response.json({ url: 'https://github.invalid/install', requestId });
      };
    }, ids.connection.harbor);
    await answerJson(page, [
      { path: '^/api/projects/[^/]+/connection-requests/[^/]+$', body: { status: 'waiting', approval: false } },
    ]);
    const form = await githubAppFields(page);
    await fillGithubApp(form, APP);
    await form.getByRole('button', { name: 'Continue to GitHub' }).click();
    const dialog = await openGuide(page, form, 'GitHub setup guide: GitHub App');

    await page.evaluate(() => window.dispatchEvent(new Event('answer-start')));

    await expect(form.getByRole('heading', { name: 'Waiting for GitHub' })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await form.getByRole('button', { name: 'Back to the details' }).click();
    await expect(form.getByLabel('App ID')).toBeVisible();
    await expect(dialog).toHaveCount(0);
  });
});

test.describe('BR-2: the guide line on Reconnect', () => {
  const rows: { id: string; name: string; title: string; text: string; row: ProjectConnectionItemDto }[] = [
    {
      id: 'TC-2.1',
      name: 'GitHub',
      title: 'GitHub setup guide: Personal access token',
      text: 'Sample steps for GitHub personal access token.',
      row: {
        ...projectConnectionItems.githubRepositoryOnly,
        method: { id: 'pat', label: 'Personal access token' },
        displayValues: [],
      },
    },
    {
      id: 'TC-2.2',
      name: 'GitLab',
      title: 'GitLab setup guide: Personal access token',
      text: 'Sample steps for GitLab personal access token.',
      row: projectConnectionItems.gitlabPersonalWorking,
    },
    {
      id: 'TC-2.3',
      name: 'Jira',
      title: 'Jira setup guide',
      text: 'Sample steps for Jira API token.',
      row: projectConnectionItems.jiraBoardOnly,
    },
    {
      id: 'TC-2.4',
      name: 'Trello',
      title: 'Trello setup guide',
      text: 'Sample steps for Trello API key and token.',
      row: {
        ...projectConnectionItems.jiraBoardOnly,
        provider: 'trello',
        accountName: 'Harbor Labs board',
        method: { id: 'api-key', label: 'API key and token' },
      },
    },
  ];
  for (const c of rows) {
    test(`${c.id}: Reconnect on ${c.name} opens the guide of the saved method`, async ({ page }) => {
      const form = await reconnect(page, c.row, c.name);

      await expectGuideLine(form, c.name);
      const dialog = await openGuide(page, form, c.title);
      await expect(guideBody(dialog)).toContainText(c.text);
    });
  }
});

test.describe('BR-3: the dialog shows the selected guide', () => {
  test('TC-3.1: GitHub App guide, named, with Close', async ({ page }) => {
    const form = await startConnect(page, 'GitHub');

    const dialog = await openGuide(page, form, 'GitHub setup guide: GitHub App');
    await expect(guideBody(dialog)).toContainText('Install it on your account.');
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
  });

  test('TC-3.2: GitLab Bot account guide', async ({ page }) => {
    const form = await startConnect(page, 'GitLab');
    await expect(methodRadio(form, 'Bot account')).toBeChecked();

    const dialog = await openGuide(page, form, 'GitLab setup guide: Bot account');
    await expect(guideBody(dialog)).toContainText('Sample steps for GitLab bot account.');
  });

  test('TC-3.3: a plugin with one method has no choice name in the title', async ({ page }) => {
    const form = await startConnect(page, 'Jira');

    const dialog = await openGuide(page, form, 'Jira setup guide');
    await expect(guideBody(dialog)).toContainText('Sample steps for Jira API token.');
  });

  test('TC-3.4: the guide is formatted, with no raw Markdown marks', async ({ page }) => {
    const form = await startConnect(page, 'GitHub');

    const body = guideBody(await openGuide(page, form, 'GitHub setup guide: GitHub App'));
    await expect(body.getByRole('heading', { name: 'GitHub App sample guide' })).toBeVisible();
    await expect(body.getByRole('list')).toBeVisible();
    await expect(body.getByRole('listitem')).toHaveText(['Create a GitHub App.', 'Install it on your account.']);
    await expect(body.getByRole('table')).toBeVisible();
    await expect(body.getByRole('cell').locator('code')).toHaveText(CALLBACK);
    await expect(body.locator('pre')).toContainText('Contents: Read and write');
    const shown = await body.innerText();
    expect(shown).not.toContain('`');
    expect(shown).not.toMatch(/(^|\n)\s*#/);
    expect(shown).not.toContain('|');
  });
});

test.describe('BR-4: closing the guide keeps the form', () => {
  for (const [id, how] of [
    ['TC-4.1', 'Close'],
    ['TC-4.2', 'Escape'],
  ] as const) {
    test(`${id}: ${how} closes only the guide and keeps what was typed`, async ({ page }) => {
      const form = await githubAppFields(page);
      await fillGithubApp(form, APP);
      const dialog = await openGuide(page, form, 'GitHub setup guide: GitHub App');

      if (how === 'Close') await closeGuide(dialog);
      else {
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
      }

      await expect(form.getByRole('button', { name: 'Continue to GitHub' })).toBeVisible();
      await expectGithubAppKept(form, APP);
      await expect(guideButton(form)).toBeFocused();
    });
  }
});

test.describe('BR-5: the GitHub App callback URL', () => {
  async function expectCallback(form: Locator): Promise<void> {
    await expect(form.getByText('Callback URL', { exact: true })).toBeVisible();
    await expect(form.getByText(CALLBACK, { exact: true })).toBeVisible();
    await expect(form.getByRole('button', { name: 'Copy Callback URL' })).toBeVisible();
  }

  test('TC-5.1: the fields step shows the callback URL with Copy and its help', async ({ page }) => {
    const form = await githubAppFields(page);

    await expect(form.getByLabel('Client ID', { exact: true })).toHaveValue('');
    await expectCallback(form);
    await expect(form.getByText(CALLBACK_HELP, { exact: true })).toBeVisible();
  });

  test('TC-5.2: the callback URL stays when Client ID is filled', async ({ page }) => {
    const form = await githubAppFields(page);

    await form.getByLabel('Client ID', { exact: true }).fill('Iv1.typed');

    await expectCallback(form);
  });

  test('TC-5.3: Copy puts the shown URL on the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const form = await githubAppFields(page);
    await page.evaluate(() => navigator.clipboard.writeText('stale'));

    await form.getByRole('button', { name: 'Copy Callback URL' }).click();

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(CALLBACK);
  });

  test('TC-5.4: Reconnect on a GitHub App connection shows the callback URL', async ({ page }) => {
    const form = await reconnect(page, projectConnectionItems.githubBoth, 'GitHub');

    await expect(form.getByLabel('App ID')).toBeVisible();
    await expectCallback(form);
  });

  test('TC-5.5: the personal access token fields show no callback URL', async ({ page }) => {
    const form = await startConnect(page, 'GitHub');

    await methodRadio(form, 'Personal access token').check();
    await toFields(form);

    await expect(form.getByLabel('Personal access token', { exact: true })).toBeVisible();
    await expect(form.getByText('Callback URL', { exact: true })).toHaveCount(0);
    await expect(form.getByText('/api/connections/github/callback')).toHaveCount(0);
  });
});

test.describe('BR-11: no guide, no button (connections)', () => {
  test('TC-11.1: a plugin with no guide shows no line on either step', async ({ page }) => {
    const form = await startConnect(page, 'GitLab', providersWithout('gitlab'));

    await expect(methodRadio(form, 'Bot account')).toBeVisible();
    await expectNoGuide(form);
    await toFields(form);
    await expect(form.getByLabel('Access token', { exact: true })).toBeVisible();
    await expectNoGuide(form);
  });

  test('TC-11.6: a method with no guide does not offer the other method’s guide', async ({ page }) => {
    const form = await startConnect(page, 'GitHub', providersWithout('github', 'pat'));
    await expectGuideLine(form, 'GitHub');

    await methodRadio(form, 'Personal access token').check();
    await expectNoGuide(form);
    await toFields(form);
    await expect(form.getByLabel('Personal access token', { exact: true })).toBeVisible();
    await expectNoGuide(form);
  });
});

test.describe('BR-12: typed values are never in the guide', () => {
  test('TC-12.1: the GitHub App guide holds none of the typed values', async ({ page }) => {
    const form = await githubAppFields(page);
    const typed: TypedApp = {
      appId: 'TYPED-APPID-751',
      slug: 'typed-slug-751',
      clientId: 'TYPED-CLIENT-751',
      clientSecret: 'TYPED-SECRET-751',
    };
    // The private key file (PEM) holds TYPED-KEY-751.
    await fillGithubApp(form, typed);

    const dialog = await openGuide(page, form, 'GitHub setup guide: GitHub App');

    await expect(guideBody(dialog)).toContainText('Install it on your account.');
    for (const value of [...Object.values(typed), 'TYPED-KEY-751']) await expect(dialog).not.toContainText(value);
  });
});

test.describe('BR-15: links in a guide', () => {
  test('TC-15.1: a link in the GitHub App guide opens in a new tab', async ({ page }) => {
    const form = await startConnect(page, 'GitHub');
    const dialog = await openGuide(page, form, 'GitHub setup guide: GitHub App');

    const link = guideBody(dialog).getByRole('link', { name: 'Registering a GitHub App' });

    await expect(link).toHaveAttribute('href', 'https://docs.github.com/en/apps/creating-github-apps');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(dialog).toBeVisible();
    await expect(methodRadio(form, 'GitHub App')).toBeChecked();
  });
});

test.describe('BR-43: the method radio changes the guide', () => {
  const cases = [
    {
      id: 'TC-43.1',
      provider: 'GitHub',
      first: 'GitHub App',
      second: 'Personal access token',
      text: 'Sample steps for GitHub personal access token.',
    },
    {
      id: 'TC-43.3',
      provider: 'GitLab',
      first: 'Bot account',
      second: 'Personal access token',
      text: 'Sample steps for GitLab personal access token.',
    },
  ] as const;
  for (const c of cases) {
    test(`${c.id}: selecting ${c.second} on ${c.provider} opens its guide`, async ({ page }) => {
      const form = await startConnect(page, c.provider);
      await closeGuide(await openGuide(page, form, `${c.provider} setup guide: ${c.first}`));

      await methodRadio(form, c.second).check();

      const dialog = await openGuide(page, form, `${c.provider} setup guide: ${c.second}`);
      await expect(guideBody(dialog)).toContainText(c.text);
    });
  }

  const back = [
    { id: 'TC-43.2', provider: 'GitHub', first: 'GitHub App', text: 'Install it on your account.' },
    { id: 'TC-43.4', provider: 'GitLab', first: 'Bot account', text: 'Sample steps for GitLab bot account.' },
  ] as const;
  for (const c of back) {
    test(`${c.id}: selecting ${c.first} again on ${c.provider} restores its guide`, async ({ page }) => {
      const form = await startConnect(page, c.provider);
      await methodRadio(form, 'Personal access token').check();

      await methodRadio(form, c.first).check();

      const dialog = await openGuide(page, form, `${c.provider} setup guide: ${c.first}`);
      await expect(guideBody(dialog)).toContainText(c.text);
    });
  }
});

// ---- Login methods and first run ----

const LOGIN_PAGE = '/platform/login-methods';

async function openLoginMethods(page: Page, scenario: LoginScenario = 'several'): Promise<void> {
  await seedPlatform(page, 'platformAdminOrgs');
  await seedLoginMethods(page, scenario);
  await page.goto(LOGIN_PAGE);
  await expect(page.getByRole('heading', { name: 'Login methods', level: 1 })).toBeVisible();
}

async function openLoginAdd(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Add login method' }).first().click();
  const form = page.getByRole('dialog', { name: 'Add login method', exact: true });
  await expect(form.getByRole('group', { name: 'Login plugin' })).toBeVisible();
  return form;
}

async function pickLoginPlugin(form: Locator, name: string): Promise<void> {
  await form.getByRole('radio', { name, exact: true }).check({ force: true });
  await form.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(form.getByRole('heading', { name: 'Before you start' })).toBeVisible();
}

async function addLoginMethod(page: Page, name: string): Promise<Locator> {
  await openLoginMethods(page);
  const form = await openLoginAdd(page);
  await pickLoginPlugin(form, name);
  return form;
}

const formCallback = (form: Locator): Locator => form.locator('code').filter({ hasText: '/auth/callback/' });
const guideCallback = (dialog: Locator): Locator =>
  guideBody(dialog).locator('code').filter({ hasText: '/auth/callback/' });

/** Opens the guide and checks its redirect URL is, character for character, the one on the form. */
async function expectSameCallback(page: Page, form: Locator, url: string): Promise<Locator> {
  await expect(formCallback(form)).toHaveText(url);
  const dialog = await openGuide(page, form, 'GitHub setup guide');
  await expect(guideCallback(dialog)).toHaveText(url);
  await expect(dialog).not.toContainText('<slug>');
  return dialog;
}

test.describe('BR-4: the guide of a login method', () => {
  test('TC-4.3: Escape closes only the guide and keeps the login method dialog', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await form.getByLabel('Slug', { exact: true }).fill('acme-sso');
    await form.getByLabel('Client ID', { exact: true }).fill('Iv1.typed');
    await form.getByLabel('Client secret', { exact: true }).fill('typed-secret-value');
    const dialog = await openGuide(page, form, 'GitHub setup guide');

    await page.keyboard.press('Escape');

    await expect(dialog).toHaveCount(0);
    await expect(form).toBeVisible();
    await expect(form.getByLabel('Slug', { exact: true })).toHaveValue('acme-sso');
    await expect(form.getByLabel('Client ID', { exact: true })).toHaveValue('Iv1.typed');
    await expect(form.getByLabel('Client secret', { exact: true })).toHaveValue('typed-secret-value');
  });
});

test.describe('BR-7: the guide of each login method', () => {
  for (const [id, name] of [
    ['TC-7.1', 'GitHub'],
    ['TC-7.2', 'GitLab'],
    ['TC-7.3', 'Google'],
    ['TC-7.4', 'Keycloak'],
    ['TC-7.5', 'OpenID Connect'],
  ] as const) {
    test(`${id}: adding ${name} offers its sign-in guide`, async ({ page }) => {
      const form = await addLoginMethod(page, name);

      await expectGuideLine(form, name);
      const dialog = await openGuide(page, form, `${name} setup guide`);
      await expect(guideBody(dialog).getByRole('heading', { name: `${name} sign-in sample guide` })).toBeVisible();
    });
  }

  test('TC-7.6: editing a saved GitHub method offers the guide', async ({ page }) => {
    await openLoginMethods(page);
    await page.getByRole('button', { name: 'Edit GitHub', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Edit login method', exact: true });

    await expectGuideLine(form, 'GitHub');
    const dialog = await openGuide(page, form, 'GitHub setup guide');
    await expect(guideBody(dialog).getByRole('heading', { name: 'GitHub sign-in sample guide' })).toBeVisible();
  });

  test('TC-7.7: going back and picking another method shows its guide', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await closeGuide(await openGuide(page, form, 'GitHub setup guide'));

    await form.getByRole('button', { name: 'Back', exact: true }).click();
    await pickLoginPlugin(form, 'GitLab');

    const dialog = await openGuide(page, form, 'GitLab setup guide');
    await expect(guideBody(dialog).getByRole('heading', { name: 'GitLab sign-in sample guide' })).toBeVisible();
    await expect(dialog).not.toContainText('GitHub sign-in');
  });

  test('TC-7.8: the pick step has no guide line', async ({ page }) => {
    await openLoginMethods(page);
    const form = await openLoginAdd(page);

    await expect(form.getByRole('radio', { name: 'GitHub', exact: true })).toBeAttached();
    await expectNoGuide(form);
  });
});

test.describe('BR-8: the redirect URL matches the form', () => {
  test('TC-8.1: a typed slug is in the guide URL', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await form.getByLabel('Slug', { exact: true }).fill('acme-sso');

    await expectSameCallback(page, form, `${MOCK_PUBLIC_ORIGIN}/auth/callback/acme-sso`);
  });

  test('TC-8.2: an empty slug gives the method id', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await form.getByLabel('Slug', { exact: true }).fill('');

    await expectSameCallback(page, form, `${MOCK_PUBLIC_ORIGIN}/auth/callback/github`);
  });

  test('TC-8.3: a changed slug changes the guide URL', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await form.getByLabel('Slug', { exact: true }).fill('first');
    await closeGuide(await expectSameCallback(page, form, `${MOCK_PUBLIC_ORIGIN}/auth/callback/first`));

    await form.getByLabel('Slug', { exact: true }).fill('second');

    await expectSameCallback(page, form, `${MOCK_PUBLIC_ORIGIN}/auth/callback/second`);
  });

  test('TC-8.4: editing shows the saved redirect URL', async ({ page }) => {
    // Its own URL: a slug that is not the plugin id.
    const saved = `${MOCK_PUBLIC_ORIGIN}/auth/callback/github-emea`;
    const row = { ...loginMethodDtos[0], slug: 'github-emea', callbackUrl: saved };
    await answerJson(page, [
      { path: '^/api/platform/login-methods$', body: { items: [row], page: 1, pageSize: 20, total: 1 } },
    ]);
    await openLoginMethods(page);
    await page.getByRole('button', { name: 'Edit GitHub', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Edit login method', exact: true });

    await expectSameCallback(page, form, saved);
  });
});

async function openFirstRunGitHub(page: Page): Promise<Locator> {
  await startSignedOut(page);
  await seedLoginMethods(page, 'first-run');
  await page.goto('/sign-in');
  await expect(page.getByRole('heading', { name: 'Set up how people sign in', level: 1 })).toBeVisible();
  await page.getByLabel('Setup code').fill(MOCK_SETUP_CODE);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('radio', { name: 'GitHub', exact: true }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  const form = page.getByRole('region', { name: 'Set up login method' });
  await expect(form.getByLabel('Client ID', { exact: true })).toBeVisible();
  return form;
}

test.describe('BR-9: the guide at first-run setup', () => {
  test('TC-9.1: the first login method form offers the guide', async ({ page }) => {
    const form = await openFirstRunGitHub(page);

    await expectGuideLine(form, 'GitHub');
    const dialog = await openGuide(page, form, 'GitHub setup guide');
    await expect(guideBody(dialog).getByRole('heading', { name: 'GitHub sign-in sample guide' })).toBeVisible();
  });

  test('TC-9.2: Close keeps the typed values', async ({ page }) => {
    const form = await openFirstRunGitHub(page);
    await form.getByLabel('Client ID', { exact: true }).fill('Iv1.typed');
    await form.getByLabel('Client secret', { exact: true }).fill('typed-secret-value');

    await closeGuide(await openGuide(page, form, 'GitHub setup guide'));

    await expect(form.getByLabel('Client ID', { exact: true })).toHaveValue('Iv1.typed');
    await expect(form.getByLabel('Client secret', { exact: true })).toHaveValue('typed-secret-value');
  });
});

test.describe('BR-11: no guide, no button (login methods)', () => {
  test('TC-11.3: a login plugin with no guide shows the rest of the form only', async ({ page }) => {
    await answerJson(page, [
      {
        path: '^/api/platform/login-plugins$',
        body: loginPluginDtos.map((p) => (p.id === 'github' ? { ...p, guide: undefined } : p)),
      },
    ]);
    const form = await addLoginMethod(page, 'GitHub');

    await expect(form.getByLabel('Client ID', { exact: true })).toBeVisible();
    await expect(form.getByLabel('Client secret', { exact: true })).toBeVisible();
    await expectNoGuide(form);
  });
});

test.describe('BR-12: typed login values are never in the guide', () => {
  test('TC-12.3: the GitHub sign-in guide holds neither typed value', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    await form.getByLabel('Client ID', { exact: true }).fill('TYPED-LOGIN-ID-751');
    await form.getByLabel('Client secret', { exact: true }).fill('TYPED-LOGIN-SECRET-751');

    const dialog = await openGuide(page, form, 'GitHub setup guide');

    await expect(guideBody(dialog).getByRole('heading', { name: 'GitHub sign-in sample guide' })).toBeVisible();
    await expect(dialog).not.toContainText('TYPED-LOGIN-ID-751');
    await expect(dialog).not.toContainText('TYPED-LOGIN-SECRET-751');
  });
});

test.describe('BR-15: links in a sign-in guide', () => {
  test('TC-15.2: a link in the GitHub sign-in guide opens in a new tab', async ({ page }) => {
    const form = await addLoginMethod(page, 'GitHub');
    const dialog = await openGuide(page, form, 'GitHub setup guide');

    const link = guideBody(dialog).getByRole('link', { name: 'Creating an OAuth app' });

    await expect(link).toHaveAttribute('href', 'https://docs.github.com/en/apps/oauth-apps');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
  });
});

// ---- Agent pane ----

/** The plugin choices name the plugin, the guide names the agent's label. */
const PLUGIN_NAME = { 'Claude Code': 'Claude', 'OpenAI Codex': 'Codex', OpenCode: 'OpenCode' } as const;
type Agent = keyof typeof PLUGIN_NAME;

/** A copy of the agent catalog with the guide of the given credential types dropped (all of them when none is named). */
const agentsWithout = (pluginId: string, ...types: string[]): AgentPluginDto[] =>
  agentPluginDtos.map((p) =>
    p.id !== pluginId
      ? p
      : {
          ...p,
          capabilities: {
            ...p.capabilities,
            credentialTypes: p.capabilities.credentialTypes.map((t) =>
              types.length === 0 || types.includes(t.type) ? { ...t, guide: undefined } : t,
            ),
          },
        },
  );

const agentsWithRealNoSignIn = (): AgentPluginDto[] =>
  agentPluginDtos.map((p) =>
    p.id === 'opencode' ? { ...p, capabilities: { ...p.capabilities, noCredentialGuide: NO_SIGN_IN_GUIDE } } : p,
  );

async function answerAgentPlugins(page: Page, agents: AgentPluginDto[]): Promise<void> {
  await answerJson(page, [
    { path: '^/api/projects/[^/]+/available-plugins$', body: { agents, connectors: providerFixtures } },
  ]);
}

const addPane = (page: Page): Locator => page.getByRole('complementary', { name: 'Add agent' });
const editPane = (page: Page): Locator => page.getByRole('complementary', { name: 'Edit agent' });
const viewPane = (page: Page): Locator => page.getByRole('complementary', { name: 'View agent' });
const authChoice = (form: Locator, name: string): Locator =>
  form.getByRole('radiogroup', { name: 'Authentication' }).getByRole('radio', { name, exact: true });
const agentRow = (page: Page, name: string): Locator =>
  page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) });

async function pickAgent(page: Page, agent: Agent): Promise<Locator> {
  const choices = await openChoices(page);
  await choices.getByRole('radio', { name: new RegExp(`^${PLUGIN_NAME[agent]}`) }).click();
  await expect(addPane(page)).toBeVisible();
  return addPane(page);
}

async function startAgentAdd(page: Page, agent: Agent): Promise<Locator> {
  await openConnections(page);
  return pickAgent(page, agent);
}

/** The session holds what a reader of agents holds: `agent:read`, no `agent:update`. */
async function signInAsAgentReader(page: Page): Promise<void> {
  const permissions = ['project:read', 'run:read', 'agent:read', 'connection:read', 'setup:read'];
  await answerJson(page, [
    {
      path: '/me/access$',
      body: {
        userId: ids.user.alice,
        platformAdmin: false,
        assignments: [
          {
            roleKey: 'agent-reader',
            scope: { type: 'org' },
            permissions: permissions.map((permission) => ({ permission, condition: 'any' })),
          },
        ],
      },
    },
  ]);
}

/** The seeded agents, with the Codex one holding an API key instead of a sign-in file. */
async function answerCodexWithApiKey(page: Page): Promise<void> {
  const items = agentsFixture.map((a) =>
    a.name === 'Codex' ? { ...a, credential: { ...a.credential, type: 'api_key' as const } } : a,
  );
  await answerJson(page, [
    { path: '^/api/projects/[^/]+/agents$', body: { items, page: 1, pageSize: 100, total: items.length } },
  ]);
}

async function openEditAgent(page: Page, name: string): Promise<Locator> {
  await openConnections(page);
  await page.getByRole('button', { name: `Edit ${name}`, exact: true }).click();
  await expect(editPane(page).getByLabel('Name', { exact: true })).toHaveValue(name);
  return editPane(page);
}

async function openViewAgent(page: Page, name: string): Promise<Locator> {
  await openConnections(page);
  await agentRow(page, name).getByRole('button', { name: 'View', exact: true }).click();
  await expect(viewPane(page).getByLabel('Name', { exact: true })).toHaveValue(name);
  return viewPane(page);
}

/** Opens the guide, checks its text, and returns the dialog. */
async function expectAgentGuide(page: Page, form: Locator, title: string, text: string): Promise<Locator> {
  const dialog = await openGuide(page, form, title);
  await expect(guideBody(dialog)).toContainText(text);
  return dialog;
}

const CLAUDE_SUB = ['Claude Code setup guide: Subscription token', 'Sample steps for Claude Code subscription token.'];
const CLAUDE_KEY = ['Claude Code setup guide: API key', 'Sample steps for Claude Code API key.'];
// The choice's label is the manifest's own, "Sign-in file (auth.json)".
const CODEX_FILE = ['OpenAI Codex setup guide: Sign-in file (auth.json)', 'Sample steps for Codex sign-in file.'];
const CODEX_KEY = ['OpenAI Codex setup guide: API key', 'Sample steps for Codex API key.'];
const OPENCODE_FILE = ['OpenCode setup guide: Credentials file', 'Sample steps for OpenCode sign-in file.'];
const OPENCODE_KEY = ['OpenCode setup guide: API endpoint and key', 'Sample steps for OpenCode API key.'];
type Guide = string[];
const expectGuide = (page: Page, form: Locator, [title = '', text = '']: Guide): Promise<Locator> =>
  expectAgentGuide(page, form, title, text);

test.describe('BR-4 and BR-12: the agent pane keeps and hides the credential', () => {
  test('TC-4.4: Escape closes only the guide and keeps the typed credential', async ({ page }) => {
    const form = await startAgentAdd(page, 'Claude Code');
    await form.getByLabel('Subscription token', { exact: true }).fill('typed-credential-value');
    const dialog = await expectGuide(page, form, CLAUDE_SUB);

    await page.keyboard.press('Escape');

    await expect(dialog).toHaveCount(0);
    await expect(form).toBeVisible();
    await expect(form.getByLabel('Subscription token', { exact: true })).toHaveValue('typed-credential-value');
  });

  test('TC-4.4: Escape keeps the typed credential after the page re-renders under the guide', async ({ page }) => {
    await page.clock.install();
    const form = await startAgentAdd(page, 'Claude Code');
    await form.getByLabel('Subscription token', { exact: true }).fill('typed-credential-value');
    const dialog = await expectGuide(page, form, CLAUDE_SUB);
    // The page's shared 30 s clock ticks while the guide is open, and the page renders again.
    await page.clock.fastForward(30_000);

    await page.keyboard.press('Escape');

    await expect(dialog).toHaveCount(0);
    await expect(form).toBeVisible();
    await expect(form.getByLabel('Subscription token', { exact: true })).toHaveValue('typed-credential-value');
  });

  test('TC-12.2: the guide holds nothing of the typed credential', async ({ page }) => {
    const form = await startAgentAdd(page, 'Claude Code');
    await form.getByLabel('Subscription token', { exact: true }).fill('TYPED-CREDENTIAL-751');

    const dialog = await expectGuide(page, form, CLAUDE_SUB);

    await expect(dialog).not.toContainText('TYPED-CREDENTIAL-751');
  });
});

test.describe('BR-10: the agent guide follows the choice', () => {
  const added: { id: string; agent: Agent; choice: string; guide: Guide }[] = [
    { id: 'TC-10.1', agent: 'Claude Code', choice: 'Subscription token', guide: CLAUDE_SUB },
    { id: 'TC-10.2', agent: 'Claude Code', choice: 'API key', guide: CLAUDE_KEY },
    { id: 'TC-10.3', agent: 'OpenAI Codex', choice: 'Sign-in file (auth.json)', guide: CODEX_FILE },
    { id: 'TC-10.4', agent: 'OpenAI Codex', choice: 'API key', guide: CODEX_KEY },
    { id: 'TC-10.5', agent: 'OpenCode', choice: 'Credentials file', guide: OPENCODE_FILE },
    { id: 'TC-10.6', agent: 'OpenCode', choice: 'API endpoint and key', guide: OPENCODE_KEY },
  ];
  for (const c of added) {
    test(`${c.id}: ${c.agent} with ${c.choice} opens that guide`, async ({ page }) => {
      const form = await startAgentAdd(page, c.agent);

      await authChoice(form, c.choice).click();

      await expectGuide(page, form, c.guide);
    });
  }

  test('TC-10.7: editing a saved Codex API key opens the API key guide', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    await answerCodexWithApiKey(page);
    const form = await openEditAgent(page, 'Codex');

    await expectGuide(page, form, CODEX_KEY);
  });

  const viewed: { id: string; name: string; codexKey?: true; guide: Guide }[] = [
    { id: 'TC-10.8', name: 'Claude - Work', guide: CLAUDE_KEY },
    { id: 'TC-10.9', name: 'Codex', codexKey: true, guide: CODEX_KEY },
    { id: 'TC-10.10', name: 'OpenCode - Own endpoint', guide: OPENCODE_KEY },
  ];
  for (const c of viewed) {
    test(`${c.id}: viewing ${c.name} opens the guide of its saved type`, async ({ page }) => {
      // The pane is a view only for someone who cannot update agents.
      await signInAsAgentReader(page);
      await seedAgents(page, 'perAgentModels');
      if (c.codexKey) await answerCodexWithApiKey(page);
      const form = await openViewAgent(page, c.name);

      await expectGuide(page, form, c.guide);
    });
  }

  test('TC-10.12: there is no guide line before a provider is picked', async ({ page }) => {
    await openConnections(page);
    const choices = await openChoices(page);

    await expect(choices.getByRole('radio', { name: /^Claude/ })).toBeVisible();
    await expectNoGuide(choices);
  });
});

test.describe('BR-11: no guide, no button (agents)', () => {
  test('TC-11.2: an agent with no guide shows no line', async ({ page }) => {
    await answerAgentPlugins(page, agentsWithout('claude'));
    const form = await startAgentAdd(page, 'Claude Code');

    await expect(form.getByLabel('Subscription token', { exact: true })).toBeVisible();
    await expectNoGuide(form);
  });

  test('TC-11.5: a credential type with no guide does not offer the other type’s', async ({ page }) => {
    await answerAgentPlugins(page, agentsWithout('claude', 'api_key'));
    const form = await startAgentAdd(page, 'Claude Code');
    await expectGuideLine(form, 'Claude Code');

    await authChoice(form, 'API key').click();

    await expect(form.getByLabel('API key', { exact: true })).toBeVisible();
    await expectNoGuide(form);
  });

  test('BR-11: a saved agent whose plugin is off shows no guide', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    await answerAgentPlugins(
      page,
      agentPluginDtos.filter((p) => p.id !== 'claude'),
    );
    const form = await openViewAgent(page, 'Claude - Work');
    await expectNoGuide(form);
  });
});

test.describe('BR-21: a read-only view', () => {
  async function openReadOnly(page: Page): Promise<Locator> {
    await signInAsAgentReader(page);
    await seedAgents(page, 'perAgentModels');
    return openViewAgent(page, 'Claude - Work');
  }

  test('TC-21.1: the guide button after the disabled fields is enabled', async ({ page }) => {
    const form = await openReadOnly(page);

    await expect(form.getByLabel('Name', { exact: true })).toBeDisabled();
    await expect(form.getByLabel('Default model')).toBeDisabled();
    await expect(guideButton(form)).toBeEnabled();
    expect(await top(guideButton(form))).toBeGreaterThan(await top(form.getByLabel('Default model')));
  });

  test('TC-21.2: the guide opens and closes and the view stays read-only', async ({ page }) => {
    const form = await openReadOnly(page);

    await closeGuide(await expectGuide(page, form, CLAUDE_KEY));

    await expect(form.getByLabel('Name', { exact: true })).toBeDisabled();
    await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Claude - Work');
    await expect(form.getByLabel('Default model')).toBeDisabled();
    await expect(form.getByRole('button', { name: 'Save agent' })).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Replace', exact: true })).toHaveCount(0);
  });

  test('TC-21.3: a Viewer has no agent form and no agent guide', async ({ page }) => {
    await seedOnboarding(page, 'viewer');
    // The Viewer is a member of Acme only, so this is that org's Connections page.
    await page.goto(`/o/acme/p/${INVOICER_API}/desk/connections`);

    await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
    await expect(page.getByRole('complementary', { name: /agent/i })).toHaveCount(0);
    await expect(page.getByText(/Not sure what to set up at/)).toHaveCount(0);
    await expect(guideButton(page)).toHaveCount(0);
  });
});

test.describe('BR-44: the credential choice changes the guide', () => {
  const cases: { id: string; agent: Agent; first: string; second: string; guides: [Guide, Guide] }[] = [
    {
      id: 'TC-44.1',
      agent: 'Claude Code',
      first: 'Subscription token',
      second: 'API key',
      guides: [CLAUDE_KEY, CLAUDE_SUB],
    },
    {
      id: 'TC-44.2',
      agent: 'OpenAI Codex',
      first: 'Sign-in file (auth.json)',
      second: 'API key',
      guides: [CODEX_KEY, CODEX_FILE],
    },
    {
      id: 'TC-44.3',
      agent: 'OpenCode',
      first: 'Credentials file',
      second: 'API endpoint and key',
      guides: [OPENCODE_KEY, OPENCODE_FILE],
    },
  ];
  for (const c of cases) {
    test(`${c.id}: changing the ${c.agent} choice and back changes the guide and restores it`, async ({ page }) => {
      const form = await startAgentAdd(page, c.agent);
      await authChoice(form, c.first).click();

      await authChoice(form, c.second).click();
      await closeGuide(await expectGuide(page, form, c.guides[0]));
      await authChoice(form, c.first).click();

      await expectGuide(page, form, c.guides[1]);
    });
  }

  test('TC-44.4: replacing changes the guide and Cancel restores the saved one', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    const form = await openEditAgent(page, 'Claude - Personal');

    await form.getByRole('button', { name: 'Replace', exact: true }).click();
    await authChoice(form, 'API key').click();
    await closeGuide(await expectGuide(page, form, CLAUDE_KEY));
    await form.getByRole('group', { name: 'Credential' }).getByRole('button', { name: 'Cancel' }).click();

    await expectGuide(page, form, CLAUDE_SUB);
  });
});

test.describe('BR-45: OpenCode with no sign-in', () => {
  const TITLE = 'OpenCode setup guide: No sign-in';

  async function expectNoSignInGuide(page: Page, form: Locator): Promise<void> {
    const dialog = await openGuide(page, form, TITLE);
    await expect(guideBody(dialog)).toContainText('You can use OpenCode in Agent Desk without signing in anywhere.');
    await expect(guideBody(dialog)).toContainText(
      'select a choice under Authentication (Credentials file or API endpoint and key) to see its guide.',
    );
  }

  test('TC-45.1: nothing selected opens the no sign-in guide', async ({ page }) => {
    await answerAgentPlugins(page, agentsWithRealNoSignIn());
    const form = await startAgentAdd(page, 'OpenCode');
    await expect(
      form.getByRole('radiogroup', { name: 'Authentication' }).getByRole('radio', { checked: true }),
    ).toHaveCount(0);

    await expectNoSignInGuide(page, form);
  });

  test('TC-45.3: changing the provider and back clears the choice', async ({ page }) => {
    await answerAgentPlugins(page, agentsWithRealNoSignIn());
    const form = await startAgentAdd(page, 'OpenCode');
    await authChoice(form, 'Credentials file').click();

    await form.getByRole('button', { name: 'Back to the choices' }).click();
    await pane(page)
      .getByRole('radio', { name: /^Claude/ })
      .click();
    await addPane(page).getByRole('button', { name: 'Back to the choices' }).click();
    await pane(page)
      .getByRole('radio', { name: /^OpenCode/ })
      .click();

    await expectNoSignInGuide(page, addPane(page));
  });

  test('TC-45.4: a selected credentials file opens its own guide', async ({ page }) => {
    await answerAgentPlugins(page, agentsWithRealNoSignIn());
    const form = await startAgentAdd(page, 'OpenCode');

    await authChoice(form, 'Credentials file').click();

    await expectGuide(page, form, OPENCODE_FILE);
    await expect(guideDialog(page, TITLE)).toHaveCount(0);
  });
});

test.describe('tier1 BR-18: the guide follows the selected Gemini CLI choice', () => {
  test('TC-18.6: after the API key guide, selecting Vertex AI opens the Vertex AI guide', async ({ page }) => {
    await openConnections(page);
    const choices = await openChoices(page);
    await choices.getByRole('radio', { name: /^Gemini CLI/ }).click();
    const form = addPane(page);
    await expect(authChoice(form, 'API key')).toBeChecked();
    const first = await expectAgentGuide(
      page,
      form,
      'Gemini CLI setup guide: API key',
      'Sample steps for Gemini CLI API key.',
    );
    await closeGuide(first);

    await authChoice(form, 'Vertex AI').click();

    const second = await expectAgentGuide(
      page,
      form,
      'Gemini CLI setup guide: Vertex AI',
      'Sample steps for Gemini CLI Vertex AI.',
    );
    await expect(guideBody(second)).not.toContainText('Sample steps for Gemini CLI API key.');
  });
});
