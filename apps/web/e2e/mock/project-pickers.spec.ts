import { expect, test, type Locator, type Page } from '@playwright/test';
import { PLUGINS_SCENARIO_KEY, type PluginsScenario } from '../../src/mocks/msw/plugins';
import { INVOICER_API, ORG, seedAgents } from './mock';

/*
 * The project's Connections page (agents, repositories and boards in one list) follows the plugin settings (spec
 * plugin-management: TC-18.1, TC-18.2, TC-19.1 to TC-19.3). The default plugin state has Claude and GitHub on at both
 * levels; Codex and GitLab are off at the platform, OpenCode and Jira are off in this org. `empty` leaves no plugin at all.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

async function seedPlugins(page: Page, scenario: PluginsScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PLUGINS_SCENARIO_KEY, scenario] as const,
  );
}

const agentRows = (page: Page): Locator => page.getByRole('region', { name: 'Connectors list' }).getByRole('listitem');
const agentRow = (page: Page, name: string): Locator =>
  agentRows(page).filter({ has: page.getByText(name, { exact: true }) });
const pane = (page: Page): Locator => page.getByRole('complementary');

async function openConnections(page: Page, plugins: PluginsScenario = 'mixed'): Promise<void> {
  // `perAgentModels` seeds the project's Claude, Codex and OpenCode agents.
  await seedAgents(page, 'perAgentModels');
  await seedPlugins(page, plugins);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
}

test.describe('BR-18: a disabled plugin stays readable', () => {
  test('TC-18.1: an agent on a disabled plugin reads Unavailable with View only and no menu', async ({ page }) => {
    await openConnections(page);

    const codex = agentRow(page, 'Codex');
    await expect(codex).toContainText('Unavailable');
    await expect(codex.getByRole('button', { name: 'View', exact: true })).toBeVisible();
    await expect(codex.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Actions for Codex', exact: true })).toHaveCount(0);

    // An agent on an enabled plugin keeps its Edit button and its menu.
    const claude = agentRow(page, 'Claude - Personal');
    await expect(claude.getByRole('button', { name: 'Edit Claude - Personal', exact: true })).toBeVisible();
    await expect(claude).not.toContainText('Unavailable');

    // The configuration stays readable.
    await codex.getByRole('button', { name: 'View', exact: true }).click();
    await expect(pane(page).getByRole('heading', { name: 'View agent' })).toBeVisible();
    await expect(pane(page).getByRole('textbox', { name: 'Name' })).toHaveValue('Codex');
  });

  test('TC-18.2: a connection on a disabled plugin reads Unavailable and says its settings are kept', async ({
    page,
  }) => {
    // The `empty` scenario has no plugin at all, so the seeded Fake connection's plugin is off and its row reads so
    // (in `mixed` the Fake providers follow no setting and stay on).
    await openConnections(page, 'empty');

    const row = page.getByRole('listitem', { name: 'Fake connection' });
    await expect(row).toContainText('Unavailable');
    await expect(row).toContainText('Fake is turned off. Existing settings are kept.');
  });
});

test.describe('BR-19: the add choices follow the plugin settings', () => {
  test('TC-19.1: the add choices list only plugins on at both levels', async ({ page }) => {
    await openConnections(page);
    await page.getByRole('button', { name: 'Add connector', exact: true }).click();
    // One list of choices: the agent plugin, the repository plugin and the board plugin that are on at both levels.
    await expect(pane(page).getByRole('radio', { name: /Claude/ })).toBeVisible();
    await expect(pane(page).getByRole('radio', { name: /GitHub/ })).toBeVisible();
    await expect(pane(page).getByRole('radio', { name: /Trello/ })).toBeVisible();
    // The Fake and Fake Board test providers have no plugin setting, so the mock catalog offers them too.
    await expect(pane(page).getByRole('radio', { name: 'Fake', exact: true })).toBeVisible();
    await expect(pane(page).getByRole('radio', { name: 'Fake Board', exact: true })).toBeVisible();
    await expect(pane(page).getByRole('radio')).toHaveCount(5);
    for (const off of ['Codex', 'OpenCode', 'Jira', 'GitLab']) {
      await expect(pane(page).getByRole('radio', { name: new RegExp(off) })).toHaveCount(0);
    }
  });

  test('TC-19.4: the Agent kind chip uses the same default tone as the Repository and Board chips', async ({
    page,
  }) => {
    await openConnections(page);
    await page.getByRole('button', { name: 'Add connector', exact: true }).click();

    // Each chip is read inside its own row, so other plugins' chips of the same name do not clash.
    const look = (chip: Locator) =>
      chip.evaluate((el) => {
        const s = getComputedStyle(el);
        return { background: s.backgroundColor, color: s.color, border: s.borderTopColor, size: s.fontSize };
      });
    const agent = await look(pane(page).getByText('Agent', { exact: true }));
    const repository = pane(page)
      .getByRole('list', { name: 'Capabilities of GitHub' })
      .getByText('Repository', { exact: true });
    const board = pane(page).getByRole('list', { name: 'Capabilities of Trello' }).getByText('Board', { exact: true });
    expect(await look(repository)).toEqual(agent);
    expect(await look(board)).toEqual(agent);
  });

  test('TC-19.5: the kind chips in the Connections list share one neutral tone', async ({ page }) => {
    await openConnections(page);

    const look = (chip: Locator) =>
      chip.evaluate((el) => {
        const s = getComputedStyle(el);
        return { background: s.backgroundColor, color: s.color, border: s.borderTopColor, size: s.fontSize };
      });
    const agent = await look(agentRow(page, 'Claude - Personal').getByText('Agent', { exact: true }));
    const connection = page.getByRole('listitem', { name: 'GitHub connection' });
    // The row says "Repository" twice: the kind chip beside the name (first in the title line) and the capability chip.
    const repository = await look(connection.getByText('Repository', { exact: true }).first());
    expect(repository).toEqual(agent);

    // The reference is the picker's Agent chip, which always used the default tone. The old list rows used the idle
    // tone, so this fails on the old code even though both list chips were equal then.
    await page.getByRole('button', { name: 'Add connector', exact: true }).click();
    const picker = await look(pane(page).getByText('Agent', { exact: true }));
    expect(agent).toEqual(picker);
    expect(repository).toEqual(picker);
  });

  test('TC-19.2: with no plugin on, the add pane shows its empty state', async ({ page }) => {
    await openConnections(page, 'empty');
    await page.getByRole('button', { name: 'Add connector', exact: true }).click();

    await expect(pane(page).getByText('No plugins are available to connect.')).toBeVisible();
    await expect(pane(page).getByRole('radio')).toHaveCount(0);
  });
});
