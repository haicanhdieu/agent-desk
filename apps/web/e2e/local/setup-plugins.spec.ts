import { expect, test, type Page } from '@playwright/test';
import { signInAndCreateProject } from './helpers';

// Installed and failed plugins on a runner's Setup script tab, on the real stack with the fake pod (#677). The fake pod
// installs nothing: each `--fake-plugin-installed=<id>` or `--fake-plugin-failed=<id>` in the setup script makes it log
// that result, which the worker stores on the setup test and the tab shows. The real installs are covered by the
// runner entrypoint tests.

test.describe.configure({ timeout: 240_000 });

const INSTALLED = 'superpowers@claude-plugins-official';
const FAILED = 'acme-lint@acme-tools';
const FAILED_STATE = 'Install failed, the run continued without it';

const rowOf = (page: Page, id: string) => page.getByRole('listitem').filter({ has: page.getByTitle(id) });
const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Plugins and history' });

async function openScriptTab(page: Page, handle: string, projectId: string): Promise<void> {
  await page.goto(`/o/${handle}/p/${projectId}/desk/runners?tab=script`);
  await expect(page.getByRole('textbox', { name: 'Setup script' })).toBeVisible({ timeout: 30_000 });
}

async function testPlugins(page: Page): Promise<void> {
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially(`\n# --fake-plugin-installed=${INSTALLED}\n# --fake-plugin-failed=${FAILED}`);
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText(/1 plugin installed, 1 failed/)).toBeVisible({ timeout: 90_000 });
}

test('AC19: a setup test shows the plugin that installed and the one that failed', async ({ page }) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  await openScriptTab(page, handle, projectId);
  await testPlugins(page);

  await page.getByRole('button', { name: 'View log' }).click();
  await expect(rowOf(page, INSTALLED)).toContainText('Installed');
  await expect(rowOf(page, FAILED)).toContainText(FAILED_STATE);
  await expect(page.getByRole('list', { name: 'Setup phases' })).toContainText('1 installed, 1 failed');
});

test("AC19: a Codex project with no plugin config says so and keeps its last test's result", async ({ page }) => {
  const { handle, projectId } = await signInAndCreateProject(page, 'codex');
  await openScriptTab(page, handle, projectId);
  const codex = panelOf(page).getByRole('group', { name: /Codex \(default\)/ });
  // The fake repo has no `.codex/config.toml`, and no other agent has plugins: not a warning.
  await expect(codex.getByText('No plugins', { exact: true })).toBeVisible();
  // The setup wizard already ran one test, which had no plugins.
  await expect(codex.getByText(/^Tested today .*: passed$/)).toBeVisible();
  await testPlugins(page);

  await expect(codex.getByText(/^Tested today .*: passed, 1 plugin failed$/)).toBeVisible();
  await page.getByRole('button', { name: 'View log' }).click();
  await expect(rowOf(page, INSTALLED)).toContainText('Installed');
  await expect(rowOf(page, FAILED)).toContainText(FAILED_STATE);
});
