import { expect, test, type Locator, type Page } from '@playwright/test';
import { agentFixtures, agentsFixture } from '../../src/mocks/dto/agents';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { agentListId, ids } from '../../src/mocks/dto/ids';
import { agentPluginDtos } from '../../src/mocks/dto/plugins';
import { providerFixtures } from '../../src/mocks/dto/providers';
import { PLUGINS_SCENARIO_KEY } from '../../src/mocks/msw/plugins';
import {
  INVOICER_API,
  NO_CREDENTIAL_RUN,
  ORG,
  OTHER_PROJECT,
  answerJson,
  answerRequest,
  openSideMenu,
  seedAgents,
  seedLoginMethods,
  seedOnboarding,
  seedProjectConnectionMissing,
  setProjectConnectionsScenario,
} from './mock';

/*
 * The merged Connections page (merge-agents-into-connectors, mocked): one list of the project's agents, repositories
 * and boards with a type filter in the address, one Add connector button, one pane beside the list, and the old Agents
 * address redirecting here. Cases are named by their TC id from the spec's "E2E requirements". The roles that hold
 * exactly the stated permissions (Q7) are made by replacing the session's access answer, as desk-access.spec.ts does;
 * the API's own 403 for them is proved by the local specs.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const P1 = INVOICER_API;
const BASE = `/o/${ORG}/p/${P1}`;
const CONNECTIONS = `${BASE}/desk/connections`;

const CONNECTIONS_PATH = '^/api/projects/[^/]+/connections$';
const PLUGINS_PATH = '^/api/projects/[^/]+/available-plugins$';
const AGENTS_PATH = '^/api/projects/[^/]+/agents$';

/** The agent the project is seeded with, and the connections the common data adds (repository, board, both). */
const AGENT = agentFixtures[0];
if (AGENT === undefined) throw new Error('the agents fixture is empty');
const { githubRepositoryOnly, jiraBoardOnly, gitlabBotWorking } = projectConnectionItems;
const REPO = {
  ...githubRepositoryOnly,
  accountName: 'repo-only-account',
  capabilities: { code: true, board: false },
};
const BOARD = jiraBoardOnly;
const BOTH = gitlabBotWorking;
const COMMON = [BOARD, REPO, BOTH];

// --- Roles (Q7): a session that holds exactly these permissions ---

const BASE_READ = ['project:read', 'run:read', 'setup:read'] as const;

async function signInWith(page: Page, permissions: readonly string[]): Promise<void> {
  await answerJson(page, [
    {
      path: '/me/access$',
      body: {
        userId: ids.user.alice,
        platformAdmin: false,
        assignments: [
          {
            roleKey: 'custom',
            scope: { type: 'org' },
            permissions: [...BASE_READ, ...permissions].map((permission) => ({ permission, condition: 'any' })),
          },
        ],
      },
    },
  ]);
}

/** A reader who holds `connection:read` and not `agent:read` (a member or viewer seat has neither; a reader seat does). */
const asReader = (page: Page) => signInWith(page, ['connection:read']);
/** A reader who holds `connection:read` and `agent:read` and may add nothing. */
const asReaderAgents = (page: Page) => signInWith(page, ['connection:read', 'agent:read']);

// --- Page helpers ---

const heading = (page: Page) => page.getByRole('heading', { name: 'Connections', level: 1, exact: true });
const list = (page: Page) => page.getByRole('region', { name: 'Connectors list' });
const rows = (page: Page) => list(page).getByRole('listitem');
const agentRow = (page: Page) =>
  rows(page).filter({ has: page.getByRole('button', { name: `Edit ${AGENT.name}`, exact: true }) });
const connectionRow = (page: Page, provider: string) =>
  list(page).getByRole('listitem', { name: `${provider} connection` });
const chip = (page: Page, name: 'Agent' | 'Repository' | 'Board') => page.getByRole('button', { name, exact: true });
const addButtons = (page: Page) => page.getByRole('button', { name: /^Add connector$/ });
const pane = (page: Page) => page.getByRole('complementary');
const toast = (page: Page, text: string) => page.getByText(text, { exact: true });

async function seedCommon(page: Page): Promise<void> {
  await answerJson(page, [{ path: CONNECTIONS_PATH, body: COMMON }]);
}

async function open(page: Page, search = ''): Promise<void> {
  await page.goto(`${CONNECTIONS}${search}`);
  await expect(heading(page)).toBeVisible();
  await expect(page.getByRole('status', { name: 'Loading connectors' })).toHaveCount(0);
}

/** Lets the request that `answerRequest` held go on to the mock API. */
const releaseHeld = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const go: unknown = Reflect.get(window, '__releaseHeldRequest');
    if (typeof go === 'function') go();
  });

const expectPressed = async (page: Page, name: 'Agent' | 'Repository' | 'Board', on: boolean): Promise<void> => {
  await expect(chip(page, name)).toHaveAttribute('aria-pressed', on ? 'true' : 'false');
};

/** The plugins the org enabled, as the project's available-plugins answer. */
const github = providerFixtures.find((p) => p.id === 'github');
const jira = providerFixtures.find((p) => p.id === 'jira');
const claude = agentPluginDtos.find((p) => p.id === 'claude');
if (github === undefined || jira === undefined || claude === undefined) throw new Error('plugin fixtures are missing');
const repoPlugin = { ...github, capabilities: { ...github.capabilities, code: true, board: false } };
const boardPlugin = { ...jira, capabilities: { ...jira.capabilities, code: false, board: true } };

const answerPlugins = (page: Page, body: { agents: unknown[]; connectors: unknown[] }) =>
  answerJson(page, [{ path: PLUGINS_PATH, body }]);

test.describe('BR-1: one list with typed rows', () => {
  test('TC-1.1: one list holds the rows with logo, name, account or model, type chips and status, with no sections', async ({
    page,
  }) => {
    await seedCommon(page);
    await open(page);
    await expect(rows(page)).toHaveCount(4);
    await expect(list(page).getByRole('heading')).toHaveCount(0);

    const agent = agentRow(page);
    await expect(agent.locator('svg').first()).toBeVisible();
    await expect(agent).toContainText(AGENT.name);
    await expect(agent).toContainText(AGENT.model);
    await expect(agent.getByText('Agent', { exact: true })).toBeVisible();
    await expect(agent).toContainText(/Ready|Not tested|Needs credential|No credential|Credential rejected/);

    const repo = connectionRow(page, 'GitHub');
    await expect(repo.locator('svg').first()).toBeVisible();
    await expect(repo).toContainText('repo-only-account');
    await expect(repo.getByText('Repository', { exact: true })).toBeVisible();
    await expect(repo.getByText('Board', { exact: true })).toHaveCount(0);
    await expect(repo).toContainText('Working');

    const board = connectionRow(page, 'Jira');
    await expect(board.locator('svg').first()).toBeVisible();
    await expect(board).toContainText(BOARD.accountName);
    await expect(board.getByText('Board', { exact: true })).toBeVisible();
    await expect(board.getByText('Repository', { exact: true })).toHaveCount(0);
    await expect(board).toContainText('Working');

    const both = connectionRow(page, 'GitLab');
    await expect(both.locator('svg').first()).toBeVisible();
    await expect(both).toContainText(BOTH.accountName);
    await expect(both.getByText('Repository', { exact: true })).toBeVisible();
    await expect(both.getByText('Board', { exact: true })).toBeVisible();
    await expect(both).toContainText('Working');
  });

  test('TC-1.2: the side menu has a Connections item and no Agents item', async ({ page }) => {
    await seedCommon(page);
    await open(page);
    const menu = await openSideMenu(page);
    await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Agents', exact: true })).toHaveCount(0);
  });
});

test.describe('BR-3: no filter means every readable kind on', () => {
  test('TC-3.1: an admin sees all three chips on and all four rows', async ({ page }) => {
    await seedCommon(page);
    await open(page);
    for (const name of ['Agent', 'Repository', 'Board'] as const) await expectPressed(page, name, true);
    await expect(rows(page)).toHaveCount(4);
  });

  test('TC-3.2: a reader sees the Repository and Board chips on and all repository and board rows', async ({
    page,
  }) => {
    await asReader(page);
    await seedCommon(page);
    await open(page);
    await expectPressed(page, 'Repository', true);
    await expectPressed(page, 'Board', true);
    await expect(rows(page)).toHaveCount(3);
  });
});

test.describe('BR-4: turning a kind off or on', () => {
  test.beforeEach(async ({ page }) => {
    await seedCommon(page);
    await open(page);
  });

  test('TC-4.1: turning Agent off hides the agent row and keeps the others', async ({ page }) => {
    await chip(page, 'Agent').click();
    await expect(agentRow(page)).toHaveCount(0);
    await expect(connectionRow(page, 'GitHub')).toBeVisible();
    await expect(connectionRow(page, 'Jira')).toBeVisible();
    await expect(connectionRow(page, 'GitLab')).toBeVisible();
  });

  test('TC-4.2: turning Agent back on returns the agent row', async ({ page }) => {
    await chip(page, 'Agent').click();
    await expect(agentRow(page)).toHaveCount(0);
    await chip(page, 'Agent').click();
    await expect(agentRow(page)).toBeVisible();
  });

  test('TC-4.3: turning Repository off hides the repository row and keeps the row that is also a board', async ({
    page,
  }) => {
    await chip(page, 'Repository').click();
    await expect(connectionRow(page, 'GitHub')).toHaveCount(0);
    await expect(connectionRow(page, 'GitLab')).toBeVisible();
    await expect(connectionRow(page, 'Jira')).toBeVisible();
  });

  test('TC-4.4: with Repository and Board both off only the agent row shows', async ({ page }) => {
    await chip(page, 'Repository').click();
    await chip(page, 'Board').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(agentRow(page)).toBeVisible();
    await expect(connectionRow(page, 'GitLab')).toHaveCount(0);
  });

  test('TC-4.5: with only Board on the board rows show and no agent or repository-only row', async ({ page }) => {
    await chip(page, 'Agent').click();
    await chip(page, 'Repository').click();
    await expect(agentRow(page)).toHaveCount(0);
    await expect(connectionRow(page, 'GitHub')).toHaveCount(0);
    await expect(connectionRow(page, 'Jira')).toBeVisible();
    await expect(connectionRow(page, 'GitLab')).toBeVisible();
  });
});

test.describe('BR-5: the last kind stays on', () => {
  test('TC-5.1: pressing the only kind that is on leaves it on and the list is not blank', async ({ page }) => {
    await seedCommon(page);
    await open(page, '?kind=agent');
    await expectPressed(page, 'Agent', true);
    await chip(page, 'Agent').click();
    await expectPressed(page, 'Agent', true);
    await expect(agentRow(page)).toBeVisible();
  });

  test('TC-5.2: a reader pressing the only kind that is on leaves it on', async ({ page }) => {
    await asReader(page);
    await seedCommon(page);
    await open(page, '?kind=board');
    await expectPressed(page, 'Board', true);
    await chip(page, 'Board').click();
    await expectPressed(page, 'Board', true);
    await expect(connectionRow(page, 'Jira')).toBeVisible();
  });

  test('TC-5.3: with several kinds on one turns off', async ({ page }) => {
    await seedCommon(page);
    await open(page);
    await chip(page, 'Board').click();
    await expectPressed(page, 'Board', false);
    await expectPressed(page, 'Agent', true);
  });
});

test.describe('BR-6: the filter lives in the address', () => {
  test('TC-6.1: the address holds the filter and it survives a reload', async ({ page }) => {
    await seedCommon(page);
    await open(page);
    await chip(page, 'Agent').click();
    await expect(page).toHaveURL(/[?&]kind=/);
    await page.reload();
    await expect(heading(page)).toBeVisible();
    await expectPressed(page, 'Agent', false);
    await expect(agentRow(page)).toHaveCount(0);
  });

  test('TC-6.2: an address with kind=board shows only Board on, with the board rows', async ({ page }) => {
    await seedCommon(page);
    await open(page, '?kind=board');
    await expectPressed(page, 'Board', true);
    await expectPressed(page, 'Agent', false);
    await expectPressed(page, 'Repository', false);
    await expect(connectionRow(page, 'Jira')).toBeVisible();
    await expect(connectionRow(page, 'GitLab')).toBeVisible();
    await expect(connectionRow(page, 'GitHub')).toHaveCount(0);
  });

  test('TC-6.3: Back after turning Agent off shows Agent on again', async ({ page }) => {
    await seedCommon(page);
    await open(page);
    await chip(page, 'Agent').click();
    await expectPressed(page, 'Agent', false);
    await page.goBack();
    await expectPressed(page, 'Agent', true);
    await expect(agentRow(page)).toBeVisible();
  });

  test('TC-6.4: an empty or unknown kind shows every kind on and all rows, with no error', async ({ page }) => {
    await seedCommon(page);
    for (const search of ['?kind=', '?kind=bogus']) {
      await open(page, search);
      for (const name of ['Agent', 'Repository', 'Board'] as const) await expectPressed(page, name, true);
      await expect(rows(page)).toHaveCount(4);
    }
  });

  test('TC-6.5: a reader with kind=agent has no Agent chip and sees the repository and board rows', async ({
    page,
  }) => {
    await asReader(page);
    await seedCommon(page);
    await open(page, '?kind=agent');
    await expect(chip(page, 'Agent')).toHaveCount(0);
    await expectPressed(page, 'Repository', true);
    await expectPressed(page, 'Board', true);
    await expect(rows(page)).toHaveCount(3);
  });
});

test.describe('BR-7: order agent, repository, board', () => {
  test('TC-7.1: rows read agent, then repository, then board', async ({ page }) => {
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [BOARD, REPO] }]);
    await open(page);
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).nth(0)).toContainText(AGENT.name);
    await expect(rows(page).nth(1)).toContainText('repo-only-account');
    await expect(rows(page).nth(2)).toContainText(BOARD.accountName);
  });

  test('TC-7.2: a row that is a repository and a board sits with the repositories, before the board row', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [BOARD, BOTH, REPO] }]);
    await open(page);
    await expect(rows(page).nth(1)).toContainText(BOTH.accountName);
    await expect(rows(page).nth(2)).toContainText('repo-only-account');
    await expect(rows(page).nth(3)).toContainText(BOARD.accountName);
  });

  test('TC-7.3: two repository rows keep the order they had', async ({ page }) => {
    const first = { ...REPO, id: 'c0000000-0000-4000-8000-0000000000a1', accountName: 'zeta-account' };
    const second = { ...REPO, id: 'c0000000-0000-4000-8000-0000000000a2', accountName: 'alpha-account' };
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [first, second] }]);
    await open(page);
    await expect(rows(page).nth(1)).toContainText('zeta-account');
    await expect(rows(page).nth(2)).toContainText('alpha-account');
  });
});

test.describe('BR-8: one Add connector button', () => {
  test('TC-8.1: an admin sees exactly one Add connector, in the page title row, and no other add button', async ({
    page,
  }) => {
    await seedCommon(page);
    await open(page);
    await expect(addButtons(page)).toHaveCount(1);
    const header = heading(page).locator('xpath=ancestor::header[1]');
    await expect(header.getByRole('button', { name: 'Add connector', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Add (agent|connection)/ })).toHaveCount(0);
  });

  test('TC-8.2: a reader sees no Add connector', async ({ page }) => {
    await asReaderAgents(page);
    await seedCommon(page);
    await open(page);
    await expect(rows(page)).not.toHaveCount(0);
    await expect(addButtons(page)).toHaveCount(0);
  });

  test('TC-8.3: a user who may add only repositories and boards sees one Add connector', async ({ page }) => {
    await signInWith(page, ['connection:read', 'connection:create']);
    await seedCommon(page);
    await open(page);
    await expect(addButtons(page)).toHaveCount(1);
  });

  test('TC-8.4: while the lists load the button is not shown, and once they are ready it shows once', async ({
    page,
  }) => {
    await seedCommon(page);
    await answerRequest(page, { method: 'GET', path: AGENTS_PATH, times: 1, hold: true });
    await page.goto(CONNECTIONS);
    await expect(heading(page)).toBeVisible();
    await expect(page.getByRole('status', { name: 'Loading connectors' })).toBeVisible();
    await expect(addButtons(page)).toHaveCount(0);
    await releaseHeld(page);
    await expect(rows(page)).toHaveCount(4);
    await expect(addButtons(page)).toHaveCount(1);
  });
});

test.describe('BR-9: Add connector choices', () => {
  const openChoices = async (page: Page): Promise<Locator> => {
    await open(page);
    await addButtons(page).click();
    const choices = pane(page);
    await expect(choices.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
    return choices;
  };

  test('TC-9.1: the pane lists one choice per enabled plugin with logo, name and type', async ({ page }) => {
    await answerPlugins(page, { agents: [claude], connectors: [repoPlugin, boardPlugin] });
    await seedCommon(page);
    const choices = await openChoices(page);
    await expect(choices.getByRole('group', { name: 'Connector' })).toBeVisible();
    await expect(choices.getByText('Pick what to connect to this project.', { exact: true })).toBeVisible();
    await expect(choices.getByRole('radio')).toHaveCount(3);
    // The card is the label and the type chip beside it, in the same wrapper.
    const card = (name: string) =>
      choices.getByRole('radio', { name: new RegExp(name) }).locator('xpath=ancestor::label[1]/parent::*');
    await expect(card('Claude').locator('svg').first()).toBeVisible();
    await expect(card('Claude')).toContainText('Agent');
    await expect(card('GitHub').locator('svg').first()).toBeVisible();
    await expect(card('GitHub')).toContainText('Repository');
    await expect(card('Jira').locator('svg').first()).toBeVisible();
    await expect(card('Jira')).toContainText('Board');
  });

  test('TC-9.2: a user with connection:create and no agent:update sees the repository and board plugins only', async ({
    page,
  }) => {
    await signInWith(page, ['connection:read', 'connection:create', 'agent:read']);
    await answerPlugins(page, { agents: [claude], connectors: [repoPlugin, boardPlugin] });
    await seedCommon(page);
    const choices = await openChoices(page);
    await expect(choices.getByRole('radio')).toHaveCount(2);
    await expect(choices.getByRole('radio', { name: /Claude/ })).toHaveCount(0);
  });

  test('TC-9.3: a user with agent:update and no connection:create sees the agent plugin only', async ({ page }) => {
    await signInWith(page, ['connection:read', 'agent:read', 'agent:update']);
    await answerPlugins(page, { agents: [claude], connectors: [repoPlugin, boardPlugin] });
    await seedCommon(page);
    const choices = await openChoices(page);
    await expect(choices.getByRole('radio')).toHaveCount(1);
    await expect(choices.getByRole('radio', { name: /Claude/ })).toBeVisible();
  });

  test('TC-9.4: when the org enabled one kind of plugin only that kind shows', async ({ page }) => {
    await answerPlugins(page, { agents: [], connectors: [repoPlugin, boardPlugin] });
    await seedCommon(page);
    const choices = await openChoices(page);
    await expect(choices.getByRole('radio')).toHaveCount(2);
    await expect(choices.getByRole('radio', { name: /Claude/ })).toHaveCount(0);
  });

  test('TC-9.5: a plugin that is not enabled for the org is not in the choices', async ({ page }) => {
    await page.addInitScript(
      ([key, value]) => {
        sessionStorage.setItem(key, value);
      },
      [PLUGINS_SCENARIO_KEY, 'mixed'] as const,
    );
    await seedCommon(page);
    const choices = await openChoices(page);
    await expect(choices.getByRole('radio', { name: /Claude/ })).toBeVisible();
    // The `mixed` plugin settings turn Codex off for the platform, and OpenCode and Jira off for the org.
    for (const off of ['Codex', 'OpenCode', 'Jira']) {
      await expect(choices.getByRole('radio', { name: new RegExp(off) })).toHaveCount(0);
    }
  });

  test('TC-9.6: when the plugins cannot be loaded the pane says so', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: PLUGINS_PATH, times: 20 });
    await seedCommon(page);
    await open(page);
    await addButtons(page).click();
    await expect(pane(page).getByText('The plugins could not be loaded.')).toBeVisible({ timeout: 15_000 });
  });
});

test.describe('BR-10: no login plugin', () => {
  test('TC-10.1: the choices hold the agent and connector plugins only, even with a platform login method set up', async ({
    page,
  }) => {
    await seedLoginMethods(page, 'one');
    await seedCommon(page);
    await open(page);
    await addButtons(page).click();
    const choices = pane(page);
    // The mock catalog also offers the Fake test providers (they follow no setting, so they are on); with no logo, their
    // label starts with the monogram of the avatar.
    const known = [...agentPluginDtos, ...providerFixtures]
      .map((p) => p.displayName)
      .concat(['FAFake', 'FBFake Board']);
    const shown = await choices
      .getByRole('radio')
      .evaluateAll((els) => els.map((el) => el.closest('label')?.textContent?.trim() ?? ''));
    expect(shown.length).toBeGreaterThan(0);
    for (const text of shown) expect(known.some((name) => text.startsWith(name))).toBe(true);
    await expect(choices.getByRole('radio', { name: /sign.?in|login|oidc|google/i })).toHaveCount(0);
  });

  test('TC-10.2: the list has no row for a login plugin', async ({ page }) => {
    await seedLoginMethods(page, 'one');
    await seedCommon(page);
    await open(page);
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).filter({ hasText: /sign.?in|login|oidc|google/i })).toHaveCount(0);
  });
});

test.describe('BR-11: picking a plugin opens its form', () => {
  const pick = async (page: Page, name: string): Promise<Locator> => {
    await open(page);
    await addButtons(page).click();
    const choices = pane(page);
    await expect(choices.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
    // Click, not check: the pane moves on at once, so the radio is gone before a check could read it back.
    await choices.getByRole('radio', { name: new RegExp(`^${name}`) }).click();
    return pane(page);
  };

  test('TC-11.1: an agent plugin opens the agent form with Back to the choices and no second provider picker', async ({
    page,
  }) => {
    await seedCommon(page);
    const form = await pick(page, 'Claude');
    await expect(form.getByRole('heading', { level: 2 })).toContainText('Add agent');
    // The plugin's logo and name sit in the form's fixed Provider field.
    const providerField = form.locator('[class*="providerStatic"]');
    await expect(providerField).toContainText('Claude');
    await expect(providerField.locator('svg').first()).toBeVisible();
    await expect(form.getByLabel('Name', { exact: true })).toBeVisible();
    await expect(form.getByRole('button', { name: 'Back to the choices' })).toBeVisible();
    await expect(form.getByRole('radio', { name: /OpenAI Codex|Codex/ })).toHaveCount(0);
    await expect(form.getByText('Pick a provider to set up its name, login and model.')).toHaveCount(0);
  });

  test('TC-11.2: a repository plugin opens the connect form under its name with Back to the choices', async ({
    page,
  }) => {
    await seedCommon(page);
    const form = await pick(page, 'GitHub');
    const header = form.getByRole('heading', { level: 2 });
    // The header names the plugin: its logo, then its name.
    await expect(header).toHaveAccessibleName('Add connection GitHub');
    await expect(header.getByText('GitHub', { exact: true })).toBeVisible();
    await expect(header.locator('svg').first()).toBeVisible();
    // The connect methods of the plugin.
    await expect(form.getByText('How should Agent Desk connect?')).toBeVisible();
    await expect(form.getByRole('button', { name: 'Back to the choices' })).toBeVisible();
    await expect(form.getByRole('button', { name: /^(Connect|Continue)/ })).toBeVisible();
  });

  test('TC-11.3: a board plugin opens the connect form under its name with Back to the choices', async ({ page }) => {
    await seedCommon(page);
    const form = await pick(page, 'Jira');
    const header = form.getByRole('heading', { level: 2 });
    await expect(header).toHaveAccessibleName('Add connection Jira');
    await expect(header.getByText('Jira', { exact: true })).toBeVisible();
    await expect(form.getByRole('button', { name: 'Back to the choices' })).toBeVisible();
    await expect(form.getByLabel('Jira site', { exact: true })).toBeVisible();
  });

  test('TC-11.5: in every form pane Back to the choices sits below the fields and left of the primary action', async ({
    page,
  }) => {
    await seedCommon(page);
    const cases = [
      { plugin: 'Claude', field: (f: Locator) => f.getByLabel('Name', { exact: true }), primary: /^Save agent$/ },
      {
        plugin: 'GitHub',
        field: (f: Locator) => f.getByText('How should Agent Desk connect?'),
        primary: /^(Connect|Continue)/,
      },
      {
        plugin: 'Jira',
        field: (f: Locator) => f.getByLabel('Jira site', { exact: true }),
        primary: /^(Connect|Continue)/,
      },
    ];
    for (const c of cases) {
      const form = await pick(page, c.plugin);
      const back = await form.getByRole('button', { name: 'Back to the choices' }).boundingBox();
      const primary = await form.getByRole('button', { name: c.primary }).boundingBox();
      const field = await c.field(form).boundingBox();
      if (!back || !primary || !field) throw new Error(`${c.plugin}: footer or field not laid out`);
      // Left of the primary action, on the same footer row.
      expect(back.x + back.width, `${c.plugin}: Back left of the primary action`).toBeLessThanOrEqual(primary.x);
      expect(Math.abs(back.y - primary.y), `${c.plugin}: same footer row`).toBeLessThan(back.height);
      // Below the form fields.
      expect(back.y, `${c.plugin}: Back below the fields`).toBeGreaterThanOrEqual(field.y + field.height);
    }
  });

  test('TC-11.4: Back to the choices from an agent form shows the choices and saves nothing', async ({ page }) => {
    await seedCommon(page);
    const form = await pick(page, 'Claude');
    await form.getByRole('button', { name: 'Back to the choices' }).click();
    await expect(pane(page).getByRole('group', { name: 'Connector' })).toBeVisible();
    await expect(pane(page).getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
    await expect(rows(page)).toHaveCount(4);
  });
});

test.describe('BR-12: saving', () => {
  const pick = async (page: Page, name: string): Promise<Locator> => {
    await open(page);
    await addButtons(page).click();
    await pane(page)
      .getByRole('radio', { name: new RegExp(`^${name}`) })
      .click();
    return pane(page);
  };

  test('TC-12.1: saving valid agent credentials closes the pane, shows a success message and lists the new agent row', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    const form = await pick(page, 'Claude');
    await form.getByLabel('Name', { exact: true }).fill('Claude - Added');
    await form.getByLabel('Subscription token', { exact: true }).fill('sk-ant-oat01-e2e-not-a-real-token');
    await form.getByRole('button', { name: 'Save agent' }).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(toast(page, 'Agent saved')).toBeVisible();
    const added = rows(page).filter({ has: page.getByRole('button', { name: 'Edit Claude - Added', exact: true }) });
    await expect(added).toBeVisible();
    // Under the agent rows: before the repository row.
    await expect(rows(page).nth(1)).toContainText('Claude - Added');
    await expect(rows(page).last()).toContainText('GitHub');
  });

  test('TC-12.2: saving valid board values closes the pane, shows a success message and lists the new row among the boards', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    const form = await pick(page, 'Jira');
    await form.getByLabel('Jira site', { exact: true }).fill('https://your-team.atlassian.net');
    await form.getByLabel('Account email', { exact: true }).fill('you@example.com');
    await form.getByLabel('API token', { exact: true }).fill('test-token-not-real');
    await form.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(toast(page, 'Connected Jira.')).toBeVisible();
    await expect(connectionRow(page, 'Jira')).toBeVisible();
    await expect(rows(page).last()).toContainText('Jira');
  });

  test('TC-12.3: a refused agent field keeps the pane open with an error and adds no row', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    const form = await pick(page, 'Claude');
    await form.getByLabel('Subscription token', { exact: true }).fill('sk-ant-oat01-e2e-not-a-real-token');
    // The name is left empty: the form refuses it.
    await form.getByRole('button', { name: 'Save agent' }).click();
    await expect(form.getByLabel('Name', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(pane(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(2);
  });

  test('TC-12.4: a refused connector field keeps the pane open with an error and adds no row', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    const form = await pick(page, 'Jira');
    await form.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(form.getByLabel('Jira site', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(pane(page)).toBeVisible();
    await expect(connectionRow(page, 'Jira')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2);
  });
});

test.describe('BR-13: row actions and panes', () => {
  test('TC-13.1: Edit on an agent row opens the agent edit form in the pane', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: `Edit ${AGENT.name}`, exact: true }).click();
    const edit = page.getByRole('complementary', { name: 'Edit agent' });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(AGENT.name);
  });

  test('TC-13.2: Reconnect on a connection that needs it opens the reconnect pane', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await open(page);
    await connectionRow(page, 'GitHub').getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect(pane(page).getByRole('heading', { name: 'Reconnect GitHub', level: 2 })).toBeVisible();
  });

  test('TC-13.3: Test and Delete on an agent row and Disconnect on a connection row do what they did', async ({
    page,
  }) => {
    await seedAgents(page, 'perAgentModels');
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await open(page);
    const work = rows(page).filter({ has: page.getByRole('button', { name: 'Edit Claude - Work', exact: true }) });

    const tested = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/agents\/[^/]+\/test$/.test(new URL(r.url()).pathname),
    );
    await work.getByRole('button', { name: 'Actions for Claude - Work' }).click();
    await page.getByRole('button', { name: 'Test connection', exact: true }).click();
    await tested;

    await work.getByRole('button', { name: 'Actions for Claude - Work' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    const deleting = page.getByRole('dialog', { name: /Delete agent Claude - Work\?/ });
    await expect(deleting).toBeVisible();
    await deleting.getByRole('button', { name: 'Keep agent' }).click();
    await expect(deleting).toHaveCount(0);

    await connectionRow(page, 'GitHub').getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(page.getByRole('dialog').filter({ hasText: /Disconnect/ })).toBeVisible();
  });

  test('TC-13.4: opening a connection pane while the agent pane is open closes the agent pane', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await open(page);
    await page.getByRole('button', { name: `Edit ${AGENT.name}`, exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Edit agent' })).toBeVisible();
    await connectionRow(page, 'GitHub').getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect(pane(page)).toHaveCount(1);
    await expect(pane(page).getByRole('heading', { name: 'Reconnect GitHub', level: 2 })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Edit agent' })).toHaveCount(0);
  });

  test('TC-13.5: pressing Edit on an agent row while a connection pane is open closes the connection pane', async ({
    page,
  }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await open(page);
    await connectionRow(page, 'GitHub').getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect(pane(page).getByRole('heading', { name: 'Reconnect GitHub', level: 2 })).toBeVisible();
    await page.getByRole('button', { name: `Edit ${AGENT.name}`, exact: true }).click();
    await expect(pane(page)).toHaveCount(1);
    await expect(page.getByRole('complementary', { name: 'Edit agent' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reconnect GitHub', level: 2 })).toHaveCount(0);
  });

  test('TC-13.6: a reader who can read agents but not update them gets no write actions on an agent row', async ({
    page,
  }) => {
    await asReaderAgents(page);
    await seedCommon(page);
    await open(page);
    const agent = agentRow(page).or(rows(page).filter({ hasText: AGENT.name }));
    await expect(agent.getByRole('button', { name: 'View', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: `Edit ${AGENT.name}`, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Actions for ${AGENT.name}` })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
  });

  test('TC-13.7: a user with connection:read and no connection:create gets only the actions they may do on a connection row', async ({
    page,
  }) => {
    await signInWith(page, ['connection:read', 'agent:read', 'connection-user-mapping:read']);
    await seedCommon(page);
    await open(page);
    await connectionRow(page, 'Jira').getByRole('button', { name: 'Actions for Jira connection' }).click();
    await expect(page.getByRole('button', { name: 'Provider users', exact: true })).toBeVisible();
    for (const name of ['Reconnect', 'Disconnect', 'Configure webhook']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
  });
});

test.describe('BR-15: loading and partial failure', () => {
  test('TC-15.1: loading rows show with the label Loading connectors until the rows arrive', async ({ page }) => {
    await seedCommon(page);
    await answerRequest(page, { method: 'GET', path: AGENTS_PATH, times: 1, hold: true });
    await page.goto(CONNECTIONS);
    await expect(page.getByRole('status', { name: 'Loading connectors' })).toBeVisible();
    await releaseHeld(page);
    await expect(page.getByRole('status', { name: 'Loading connectors' })).toHaveCount(0);
    await expect(rows(page)).toHaveCount(4);
  });

  test('TC-15.2: when the agents read fails the other rows show with an error and Retry', async ({ page }) => {
    await seedCommon(page);
    await answerRequest(page, { method: 'GET', path: AGENTS_PATH, times: 20 });
    await page.goto(CONNECTIONS);
    await expect(list(page).getByText('Agents could not be loaded.')).toBeVisible({ timeout: 15_000 });
    await expect(list(page).getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(connectionRow(page, 'GitHub')).toBeVisible();
    await expect(connectionRow(page, 'Jira')).toBeVisible();
    await expect(connectionRow(page, 'GitLab')).toBeVisible();
  });

  test('TC-15.3: when the connections read fails the agent rows show with an error and Retry', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: CONNECTIONS_PATH, times: 20 });
    await page.goto(CONNECTIONS);
    await expect(list(page).getByText('Repositories and boards could not be loaded.')).toBeVisible({ timeout: 15_000 });
    await expect(list(page).getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(agentRow(page)).toBeVisible();
  });

  test('TC-15.4: Retry after the read works removes the error and shows the agent rows with the rest', async ({
    page,
  }) => {
    await seedCommon(page);
    // The first load and its two retries fail; the read made by Retry works.
    await answerRequest(page, { method: 'GET', path: AGENTS_PATH, times: 3 });
    await page.goto(CONNECTIONS);
    await expect(list(page).getByText('Agents could not be loaded.')).toBeVisible({ timeout: 15_000 });
    await list(page).getByRole('button', { name: 'Retry' }).click();
    await expect(list(page).getByText('Agents could not be loaded.')).toHaveCount(0);
    await expect(agentRow(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(4);
  });

  test('TC-15.5: when both reads fail the page error shows, not an empty list', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: AGENTS_PATH, times: 20 });
    await answerRequest(page, { method: 'GET', path: CONNECTIONS_PATH, times: 20 });
    await page.goto(CONNECTIONS);
    // The page error with its Retry (Q2: its wording is not in the sources, so only that it shows is asserted).
    const error = list(page).getByRole('alert');
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(error.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByText('No connectors yet')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
  });
});

test.describe('BR-16: empty state', () => {
  const none = async (page: Page): Promise<void> => {
    await seedAgents(page, 'agentsEmpty');
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [] }]);
  };

  test('TC-16.1: an admin with no connectors sees one empty state and the Add connector button', async ({ page }) => {
    await none(page);
    await open(page);
    await expect(page.getByRole('heading', { name: 'No connectors yet', level: 2 })).toBeVisible();
    await expect(page.getByText("Add a connector. Then pick this project's repository and board.")).toBeVisible();
    await expect(addButtons(page)).toHaveCount(1);
    await expect(addButtons(page)).toBeVisible();
  });

  test('TC-16.2: a reader with no connectors sees the empty state and no Add connector button', async ({ page }) => {
    await asReaderAgents(page);
    await none(page);
    await open(page);
    await expect(page.getByRole('heading', { name: 'No connectors yet', level: 2 })).toBeVisible();
    await expect(addButtons(page)).toHaveCount(0);
  });

  test('TC-16.3: with one kind on and none of it the empty state names the kind and Add connector shows', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [] }]);
    await open(page, '?kind=repo');
    await expect(rows(page)).toHaveCount(0);
    const title = page.getByRole('heading', { level: 2, name: /^No .+ connectors yet$/ });
    await expect(title).toBeVisible();
    await expect(title).not.toHaveText('No connectors yet');
    await expect(addButtons(page)).toHaveCount(1);
    await expect(addButtons(page)).toBeVisible();
  });

  test('TC-16.4: with two kinds on and none of them the empty state says no connectors of these kinds', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTIONS_PATH, body: [] }]);
    await open(page, '?kind=repo&kind=board');
    await expect(page.getByRole('heading', { name: 'No connectors of these kinds yet', level: 2 })).toBeVisible();
  });
});

test.describe('BR-18: the old Agents address', () => {
  const connectionsUrl = new RegExp(`/o/${ORG}/p/${P1}/desk/connections(\\?|$)`);

  test('TC-18.1: the Agents address with no tab lands on Connections', async ({ page }) => {
    await page.goto(`${BASE}/desk/agent`);
    await expect(page).toHaveURL(connectionsUrl);
    await expect(heading(page)).toBeVisible();
  });

  test('TC-18.2: an old agent link opens that agent’s edit form on Connections', async ({ page }) => {
    await page.goto(`${BASE}/desk/agent?agent=${AGENT.id}`);
    await expect(page).toHaveURL(connectionsUrl);
    const edit = page.getByRole('complementary', { name: 'Edit agent' });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(AGENT.name);
  });

  test('TC-18.3: an old new-agent link opens the Add connector choices on Connections', async ({ page }) => {
    await page.goto(`${BASE}/desk/agent?agent=new`);
    await expect(page).toHaveURL(connectionsUrl);
    await expect(pane(page).getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  });

  test('TC-18.4: an old paging link lands on Connections', async ({ page }) => {
    await page.goto(`${BASE}/desk/agent?page=2`);
    await expect(page).toHaveURL(connectionsUrl);
    await expect(heading(page)).toBeVisible();
  });

  test('TC-18.5: the side menu has no Agents entry', async ({ page }) => {
    await open(page);
    const menu = await openSideMenu(page);
    await expect(menu.getByRole('link', { name: 'Agents', exact: true })).toHaveCount(0);
  });

  test('TC-18.6: an agent address whose id is not a uuid lands on Connections with no pane and no error page', async ({
    page,
  }) => {
    await page.goto(`${BASE}/desk/agent?agent=not-a-uuid`);
    await expect(page).toHaveURL(connectionsUrl);
    await expect(heading(page)).toBeVisible();
    await expect(pane(page)).toHaveCount(0);
    await expect(page.getByText("You don't have access")).toHaveCount(0);
  });
});

test.describe('BR-19: in-app links', () => {
  const connectionsOf = (project: string) => new RegExp(`/o/${ORG}/p/${project}/desk/connections$`);

  test('TC-19.1: the project list link that opened Agents opens Connections', async ({ page }) => {
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await page
      .getByRole('dialog', { name: 'Actions for invoicer-api' })
      .getByRole('link', { name: 'Agent & settings' })
      .click();
    await expect(page).toHaveURL(connectionsOf(P1));
    await expect(heading(page)).toBeVisible();
  });

  test('TC-19.2: switching project from the switcher lands on the other project’s Connections', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: /^Switch project, currently/ }).click();
    await page
      .getByRole('dialog', { name: 'Projects' })
      .getByRole('link', { name: /invoicer-web/ })
      .click();
    await expect(page).toHaveURL(connectionsOf(OTHER_PROJECT));
    await expect(heading(page)).toBeVisible();
  });

  test('TC-19.3: finishing project creation lands on Connections', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'no-plugin');
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('link', { name: 'New project' }).click();
    await page.getByRole('textbox', { name: 'Project name' }).fill('demo');
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/desk/connections$`));
    await expect(heading(page)).toBeVisible();
  });

  test('TC-19.4: the onboarding checklist’s agent step opens Connections', async ({ page }) => {
    await seedOnboarding(page, 'checklistPartial');
    await page.goto('/o/acme/projects');
    const card = page.getByRole('heading', { level: 2, name: 'Get started' }).locator('..');
    await card
      .getByRole('listitem')
      .filter({ has: page.getByText('Add an agent', { exact: true }) })
      .getByRole('link', { name: 'Start' })
      .click();
    await expect(page).toHaveURL(/\/desk\/connections$/);
    await expect(heading(page)).toBeVisible();
  });

  test('TC-19.5: Replace credential on a run opens Connections with that agent’s form', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    await page.goto(`${BASE}/runs/${NO_CREDENTIAL_RUN}`);
    await page.getByRole('link', { name: 'Replace credential' }).click();
    // The run's agent is the first of the seven-agent list.
    const runAgent = agentsFixture.find((a) => a.id === agentListId(1));
    if (runAgent === undefined) throw new Error('the run agent is missing from the agents fixture');
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${P1}/desk/connections\\?edit=${runAgent.id}$`));
    await expect(heading(page)).toBeVisible();
    const edit = page.getByRole('complementary', { name: 'Edit agent' });
    await expect(edit.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(runAgent.name);
  });

  /*
   * The run page's own health buttons (Connection details, Switch to polling) stay on the Repository and board tab by
   * decision (R5), so this case follows the Open Connections action of a connection notice. The mock gives the project
   * notice its state from the project's own health fields, which no seeder sets to needs-reconnect; the missing-board
   * notice is the one the mock can show, and it carries the same Open Connections action. Only the landing is asserted.
   */
  test('TC-19.6: the Open Connections action of a connection notice lands on Connections', async ({ page }) => {
    await seedProjectConnectionMissing(page, 'board');
    await page.goto(`${BASE}/runs`);
    await page.getByRole('link', { name: 'Open Connections' }).click();
    await expect(page).toHaveURL(connectionsOf(P1));
    await expect(heading(page)).toBeVisible();
  });
});
