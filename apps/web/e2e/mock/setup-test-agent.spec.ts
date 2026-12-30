import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, seedAgents, seedOnboarding } from './mock';

// The setup test's agent on a runner's Setup script tab against the mock server (#778). The scenario's project has a
// default Claude Code agent, a Codex agent and OpenCode agents; the mock repo has config files for Claude Code and
// Codex, and none for OpenCode.

const ACME = 'acme-lint@acme-tools';
const CODEX_PLUGIN = 'linear@openai-curated';
const scriptTab = (org: string) => `/o/${org}/p/${INVOICER_API}/desk/runners?tab=script`;

async function openScriptTab(page: Page): Promise<void> {
  await seedAgents(page, 'opencodeEndpointModels');
  await page.goto(scriptTab(ORG));
  await expect(page.getByRole('textbox', { name: 'Setup script' })).toBeVisible();
}

const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Plugins and history' });
const blockOf = (page: Page, name: string) => panelOf(page).getByRole('group', { name, exact: true });
const picker = (page: Page) => page.getByRole('combobox', { name: 'Test with' });

test('#778: a setup test run with a non-default agent says which agent it tested', async ({ page }) => {
  await openScriptTab(page);
  // One choice per agent kind, the default preselected.
  await expect(picker(page).getByRole('option')).toHaveText(['Claude Code (default)', 'OpenAI Codex', 'OpenCode']);
  await expect(picker(page).locator('option:checked')).toHaveText('Claude Code (default)');

  await picker(page).selectOption({ label: 'OpenCode' });
  await page.getByRole('button', { name: 'Test setup' }).click();

  await expect(page.getByText(/^Last test passed/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Tested with OpenCode\./)).toBeVisible();
  await page.getByRole('button', { name: 'View log' }).click();
  await expect(
    page.getByRole('complementary', { name: 'Test result' }).getByText('OpenCode', { exact: true }),
  ).toBeVisible();
});

test('#778: the tab shows for each agent what will install or that there is no config', async ({ page }) => {
  await openScriptTab(page);

  const claude = blockOf(page, 'Claude Code (default)');
  await expect(claude.getByText('.claude/settings.json')).toBeVisible();
  await expect(claude.getByRole('listitem').first()).toContainText('Will install');

  const codex = blockOf(page, 'OpenAI Codex');
  await expect(codex.getByText('.codex/config.toml')).toBeVisible();
  await expect(codex.getByRole('listitem').filter({ has: page.getByTitle(CODEX_PLUGIN) })).toContainText(
    'Will install',
  );

  const opencode = blockOf(page, 'OpenCode');
  await expect(opencode.getByText('No plugin config. Runs install none.')).toBeVisible();
  await expect(opencode.getByText('Add opencode.json')).toBeVisible();
  await expect(opencode.getByRole('listitem')).toHaveCount(0);
});

test('#778: a test with a failed plugin says so next to passed, on the tested agent only', async ({ page }) => {
  await openScriptTab(page);
  await picker(page).selectOption({ label: 'OpenAI Codex' });
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially(`\n# --fake-plugin-failed=${ACME}`);
  await page.getByRole('button', { name: 'Test setup' }).click();

  await expect(page.getByText(/^Last test passed, 1 plugin failed/)).toBeVisible({ timeout: 15_000 });
  await expect(blockOf(page, 'OpenAI Codex').getByText(/^Tested today .*: passed, 1 plugin failed$/)).toBeVisible();
  await expect(blockOf(page, 'Claude Code (default)').getByText('Not tested on this runner')).toBeVisible();
  await expect(blockOf(page, 'OpenCode').getByText('Not tested on this runner')).toBeVisible();

  await page.getByRole('button', { name: 'View log' }).click();
  await expect(page.getByText('Setup passed, 1 plugin failed', { exact: true })).toBeVisible();
});

test('#778: the test controls and the help text fit the editor column at phone and narrow widths', async ({ page }) => {
  await openScriptTab(page);
  const expectHeadFits = async (button: string) => {
    for (const width of [390, 640, 1024, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      // The CSS follows the new width at once; the app shell docks or drops its side menu one frame later.
      await page.evaluate(
        () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      );
      const head = page.getByRole('button', { name: button }).locator('..');
      const fit = await head.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        clippedDown: el.scrollHeight - el.clientHeight,
        help: el.querySelector('p')?.getBoundingClientRect().width ?? 0,
      }));
      expect.soft(fit.overflow, `${button} at ${width}: sideways overflow`).toBeLessThanOrEqual(0);
      expect.soft(fit.clippedDown, `${button} at ${width}: cut off below`).toBeLessThanOrEqual(0);
      expect.soft(fit.help, `${button} at ${width}: help text width`).toBeGreaterThanOrEqual(200);
    }
  };
  await expectHeadFits('Test setup');

  await page.setViewportSize({ width: 1280, height: 844 });
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByRole('button', { name: 'Test again' })).toBeVisible();
  await expectHeadFits('Test again');
});

test('#778: a saved script change marks the earlier test as run on an older script', async ({ page }) => {
  await openScriptTab(page);
  await page.getByRole('button', { name: 'Test setup' }).click();
  const claude = blockOf(page, 'Claude Code (default)');
  await expect(claude.getByText(/^Tested today .*: passed$/)).toBeVisible({ timeout: 15_000 });

  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially('\n# changed');
  await page.getByRole('button', { name: /^Save version/ }).click();

  await expect(claude.getByText(/^Tested today .* on an older script: passed$/)).toBeVisible();
});

test('#778: a config that cannot be read says so on its agent block', async ({ page }) => {
  await seedAgents(page, 'pluginConfigUnreadable');
  await page.goto(scriptTab(ORG));

  const claude = blockOf(page, 'Claude Code (default)');
  await expect(claude.getByText('Could not read .claude/settings.json from the repository.')).toBeVisible();
  await expect(claude.getByRole('listitem')).toHaveCount(0);
});

test('#778: a list longer than the preview limit says how many plugins it leaves out', async ({ page }) => {
  await seedAgents(page, 'pluginListLong');
  await page.goto(scriptTab(ORG));

  const claude = blockOf(page, 'Claude Code (default)');
  await expect(claude.getByRole('listitem')).toHaveCount(100);
  await expect(claude.getByText('And 3 more, not listed.')).toBeVisible();
});

test('#778: a last test with no recorded agent is not contradicted by the agent blocks', async ({ page }) => {
  await openScriptTab(page);
  // This runner's seeded test is from before agents were stored.
  await page.getByRole('navigation', { name: 'Runners list' }).getByRole('link', { name: /large/i }).click();
  await page.getByRole('tab', { name: 'Setup script' }).click();

  await expect(page.getByText(/Agent not recorded/)).toBeVisible();
  await expect(blockOf(page, 'Claude Code (default)').getByText('No test recorded for this agent')).toBeVisible();
  await expect(panelOf(page).getByText('Not tested on this runner')).toHaveCount(0);
});

test('#778: the picked agent stays after viewing a version and switching runners', async ({ page }) => {
  await openScriptTab(page);
  await picker(page).selectOption({ label: 'OpenCode' });

  // A second version, so that the first can be viewed.
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially('\n# changed');
  await page.getByRole('button', { name: /^Save version/ }).click();
  await page
    .getByRole('button', { name: /^View version/ })
    .first()
    .click();
  // The old version is in a new editor.
  await expect(editor).not.toContainText('# changed');
  await expect(picker(page).locator('option:checked')).toHaveText('OpenCode');

  const runners = page.getByRole('navigation', { name: 'Runners list' }).getByRole('link');
  await runners.nth(1).click();
  await page.getByRole('tab', { name: 'Setup script' }).click();
  await expect(picker(page).locator('option:checked')).toHaveText('OpenCode');
});

test('#778: the agent blocks follow a new default agent without a reload', async ({ page }) => {
  await openScriptTab(page);
  await expect(blockOf(page, 'Claude Code (default)')).toBeVisible();
  const nav = page
    .getByRole('navigation')
    .filter({ has: page.getByRole('link', { name: 'Connections', exact: true }) });

  await nav.getByRole('link', { name: 'Connections', exact: true }).click();
  await page.getByRole('button', { name: 'Actions for Codex', exact: true }).click();
  await page.getByRole('button', { name: 'Set as default', exact: true }).click();
  await expect(page.getByText('Default agent changed. New runs only.', { exact: true })).toBeVisible();
  await nav.getByRole('link', { name: 'Runners', exact: true }).click();
  await page.getByRole('tab', { name: 'Setup script' }).click();

  await expect(blockOf(page, 'OpenAI Codex (default)')).toBeVisible({ timeout: 5_000 });
});

for (const role of ['member', 'viewer'] as const) {
  test(`#778: a ${role} gets no agent picker and no per-agent list`, async ({ page }) => {
    await seedOnboarding(page, role);
    const seen: string[] = [];
    page.on('request', (req) => seen.push(new URL(req.url()).pathname));
    // These scenarios' member and viewer belong to Acme only, which then holds the project.
    await page.goto(scriptTab('acme'));

    await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
    await expect(picker(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Test setup' })).toHaveCount(0);
    await expect(panelOf(page)).toHaveCount(0);
    expect(seen.filter((path) => /^\/api\/.*\/(setup-tests|plugins|agents)(\/|$)/.test(path))).toEqual([]);
  });
}
