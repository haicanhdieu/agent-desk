import { expect, test, type Locator, type Page } from '@playwright/test';
import { PLUGINS_SCENARIO_KEY, type PluginsScenario } from '../../src/mocks/msw/plugins';
import { INVOICER_API, ORG, seedAgents } from './mock';

/*
 * The project's Agents and Connections pages follow the plugin settings (spec plugin-management: TC-18.1, TC-18.2,
 * TC-19.1 to TC-19.3). The default plugin state has Claude and GitHub on at both levels; Codex and GitLab are off at the
 * platform, OpenCode and Jira are off in this org. `empty` leaves no plugin at all.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const AGENTS = `/o/${ORG}/p/${INVOICER_API}/desk/agent`;
const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

async function seedPlugins(page: Page, scenario: PluginsScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PLUGINS_SCENARIO_KEY, scenario] as const,
  );
}

const agentRows = (page: Page): Locator => page.getByRole('region', { name: 'Agents list' }).getByRole('listitem');
const agentRow = (page: Page, name: string): Locator =>
  agentRows(page).filter({ has: page.getByText(name, { exact: true }) });
const pane = (page: Page): Locator => page.getByRole('complementary');

async function openAgents(page: Page, plugins: PluginsScenario = 'mixed'): Promise<void> {
  // `perAgentModels` seeds the project's Claude, Codex and OpenCode agents.
  await seedAgents(page, 'perAgentModels');
  await seedPlugins(page, plugins);
  await page.goto(AGENTS);
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
}

async function openConnections(page: Page, plugins: PluginsScenario = 'mixed'): Promise<void> {
  await seedPlugins(page, plugins);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
}

test.describe('BR-18: a disabled plugin stays readable', () => {
  test('TC-18.1: an agent on a disabled plugin reads Unavailable with View only and no menu', async ({ page }) => {
    await openAgents(page);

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
    await openConnections(page);

    // The seeded Fake connection's plugin has no enabled setting, so its row reads as turned off.
    const row = page.getByRole('listitem', { name: 'Fake connection' });
    await expect(row).toContainText('Unavailable');
    await expect(row).toContainText('Fake is turned off. Existing settings are kept.');
  });
});

test.describe('BR-19: the add choices follow the plugin settings', () => {
  test('TC-19.1: the add choices list only plugins on at both levels', async ({ page }) => {
    await openAgents(page);
    await page.getByRole('button', { name: 'Add agent' }).click();
    await expect(pane(page).getByRole('radio')).toHaveCount(1);
    await expect(pane(page).getByRole('radio', { name: 'Claude Code', exact: true })).toBeVisible();
    await expect(pane(page).getByRole('radio', { name: 'Codex', exact: true })).toHaveCount(0);
    await expect(pane(page).getByRole('radio', { name: 'OpenCode', exact: true })).toHaveCount(0);

    await page.goto(CONNECTIONS);
    await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    await expect(pane(page).getByRole('radio', { name: 'GitHub', exact: true })).toBeVisible();
    await expect(pane(page).getByRole('radio', { name: 'Jira', exact: true })).toHaveCount(0);
    await expect(pane(page).getByRole('radio', { name: 'GitLab', exact: true })).toHaveCount(0);
  });

  test('TC-19.2: with no agent plugin on, the add pane says no agents are enabled', async ({ page }) => {
    await openAgents(page, 'empty');
    await page.getByRole('button', { name: 'Add agent' }).click();

    await expect(
      pane(page).getByText('No agents are enabled for this organization. Ask an organization admin.', { exact: true }),
    ).toBeVisible();
    await expect(pane(page).getByRole('radio')).toHaveCount(0);
  });

  test('TC-19.3: with no connector plugin on, the add pane shows its empty state', async ({ page }) => {
    await openConnections(page, 'empty');
    await page.getByRole('button', { name: 'Add connection' }).first().click();

    await expect(pane(page).getByText('No plugins are available to connect.')).toBeVisible();
    await expect(pane(page).getByRole('radio')).toHaveCount(0);
  });
});
