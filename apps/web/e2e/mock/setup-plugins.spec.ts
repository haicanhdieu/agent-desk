import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, seedAgents } from './mock';

// The Plugins panel of a runner's Setup script tab against the mock server (#677, #778). The panel has one block per
// agent kind of the project, each a preview of what the repo enables for that agent, with its last test.
// `--fake-plugin-failed=<id>` in the script makes the mocked setup test fail that plugin.

const SUPERPOWERS = 'superpowers@claude-plugins-official';
const CONTEXT7 = 'context7@claude-plugins-official';
const ACME = 'acme-lint@acme-tools';
const CODEX_PLUGIN = 'linear@openai-curated';
const FAILED = 'Install failed, the run continued without it';

const openScriptTab = async (page: Page): Promise<void> => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/runners?tab=script`);
  await expect(page.getByRole('textbox', { name: 'Setup script' })).toBeVisible();
};

const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Plugins and history' });

const rowOf = (page: Page, id: string) => page.getByRole('listitem').filter({ has: page.getByTitle(id) });

/** Runs a setup test whose script makes the third-party plugin fail, and waits for its result. */
async function testWithFailingPlugin(page: Page): Promise<void> {
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially(`\n# --fake-plugin-failed=${ACME}`);
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText(/^Last test passed/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/2 plugins installed, 1 failed/)).toBeVisible();
}

test('the panel previews every plugin the repo enables, from any marketplace, and the test shows what failed', async ({
  page,
}) => {
  await openScriptTab(page);
  const panel = panelOf(page);
  await expect(panel.getByText('Same for every runner')).toBeVisible();
  for (const id of [SUPERPOWERS, CONTEXT7, ACME]) await expect(rowOf(page, id)).toContainText('Will install');
  await expect(panel.getByText(/approved/i)).toHaveCount(0);

  await testWithFailingPlugin(page);
  await page.getByRole('button', { name: 'View log' }).click();
  await expect(rowOf(page, SUPERPOWERS)).toContainText('Installed');
  await expect(rowOf(page, CONTEXT7)).toContainText('Installed');
  await expect(rowOf(page, ACME)).toContainText(FAILED);
  await expect(page.getByRole('list', { name: 'Setup phases' })).toContainText('2 installed, 1 failed');
});

test("with Codex as the default agent its block previews Codex's plugins, next to Claude Code's", async ({ page }) => {
  // The scenario's default agent is Codex.
  await seedAgents(page, 'swapDeleteFails');
  await openScriptTab(page);
  const panel = panelOf(page);
  const codex = panel.getByRole('group', { name: 'OpenAI Codex (default)' });
  await expect(codex.getByText('.codex/config.toml')).toBeVisible();
  await expect(codex.getByRole('listitem').filter({ has: page.getByTitle(CODEX_PLUGIN) })).toContainText(
    'Will install',
  );
  await expect(codex.getByText('Not tested on this runner')).toBeVisible();
  const claude = panel.getByRole('group', { name: 'Claude Code' });
  await expect(claude.getByText('.claude/settings.json')).toBeVisible();

  await testWithFailingPlugin(page);
  await expect(codex.getByText(/^Tested today .*: passed, 1 plugin failed$/)).toBeVisible();
  await expect(claude.getByText('Not tested on this runner')).toBeVisible();
});

/** A new project with its agent step done, on the wizard's "Prepare the workspace" step. */
async function openWorkspaceStep(page: Page, agent: string): Promise<void> {
  // A new project, then back to the wizard from the project list (the mock keeps it until the page reloads).
  await page.goto(`/o/${ORG}/projects/new/repo`);
  await page.getByRole('textbox', { name: 'Project name' }).fill('demo');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/desk\/connections$/);
  await page
    .getByRole('link', { name: /all projects/i })
    .first()
    .click();
  await page.getByRole('link', { name: 'Resume setup for demo' }).click();
  await page.getByRole('radio', { name: agent }).check();
  if (agent === 'Claude Code') {
    await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  } else {
    await page.getByRole('radio', { name: 'API key' }).check();
    await page.getByLabel('API key', { exact: true }).last().fill('sk-e2e-not-a-real-key');
  }
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
}

test('the onboarding workspace step lists what its test installed and what failed', async ({ page }) => {
  await openWorkspaceStep(page, 'Claude Code');
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially(`\n# --fake-plugin-failed=${ACME}`);
  await page.getByRole('button', { name: 'Test setup' }).click();
  // The test workspace is deleted once the result is recorded; the card keeps what that test did.
  await expect(page.getByText(/Clone, 1 failed, setup passed/)).toBeVisible({ timeout: 15_000 });
  await expect(rowOf(page, ACME)).toContainText(FAILED);
  await expect(page.getByText('Will install')).toHaveCount(0);
  await expect(page.getByText('Setup passed, 1 plugin failed', { exact: true })).toBeVisible();
});

test('the onboarding workspace step previews the plugins of a Codex default agent', async ({ page }) => {
  await openWorkspaceStep(page, 'OpenAI Codex');
  await expect(page.getByText('Plugins enabled in .codex/config.toml')).toBeVisible();
  await expect(rowOf(page, CODEX_PLUGIN)).toContainText('Will install');
  await expect(page.getByText(/cannot preview/)).toHaveCount(0);
});

/** A runner with a Setup only secret installs its plugins after the script, away from that secret. */
async function addSetupOnlySecret(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Environment' }).click();
  const secrets = page.getByRole('region', { name: 'Secrets' });
  await secrets.getByRole('button', { name: 'Add secret' }).click();
  const form = secrets.getByRole('group', { name: 'Add secret' });
  await form.getByRole('textbox', { name: 'Name' }).fill('DEPLOY_KEY');
  await form.getByLabel('Value', { exact: true }).fill('test-token-not-real-12');
  await form.getByRole('radio', { name: /^Setup only/ }).check();
  await form.getByRole('button', { name: 'Add secret' }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole('tab', { name: 'Setup script' }).click();
}

test('the plugins install before the setup script, with no secret that is for setup only', async ({ page }) => {
  await openScriptTab(page);
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  // Holds the test before its setup result, as in the fake pod.
  await editor.pressSequentially('\n# --fake-setup-hold');
  await page.getByRole('button', { name: 'Test setup' }).click();

  await expect(page.getByRole('log', { name: 'Test workspace terminal' })).toContainText('Restore complete');
  const phases = page.getByRole('list', { name: 'Setup phases' }).getByRole('listitem');
  await expect(phases).toContainText(['Clone', 'Plugins', 'Setup']);
  await expect(phases.nth(1)).toContainText('3 installed');
  await expect(page.getByText('Plugins install after setup.')).toHaveCount(0);
});

test('while setup runs the test says the plugins install after it, not that there are none', async ({ page }) => {
  await openScriptTab(page);
  await addSetupOnlySecret(page);
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  // Holds the test before its setup result, as in the fake pod.
  await editor.pressSequentially('\n# --fake-setup-hold');
  await page.getByRole('button', { name: 'Test setup' }).click();

  const panel = page.getByRole('complementary', { name: 'Test result' });
  await expect(page.getByRole('log', { name: 'Test workspace terminal' })).toContainText('Restore complete');
  await expect(panel.getByText('Plugins install after setup.')).toBeVisible();
  await expect(panel.getByText(/enables no plugins/)).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Setup phases' }).getByRole('listitem')).toContainText([
    'Clone',
    'Setup',
    'Plugins',
  ]);
});
