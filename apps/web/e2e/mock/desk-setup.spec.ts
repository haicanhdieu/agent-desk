import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// Desk workspace setup against the mock server (MSW in the page): edit and save a version, then test the script in a
// throwaway workspace. The mock plays a short setup (about 4 s) once the test's event stream opens, then deletes the
// workspace as the backend does once the result is recorded: the result stays on the page.

test('save a setup script version, test it, and see the result after the workspace is gone', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/runners?tab=script`);
  await expect(page.getByText('Version 1, saved by kim-hale')).toBeVisible();
  await expect(page.getByText('superpowers')).toBeVisible();
  await expect(page.getByText('Not tested yet')).toBeVisible();

  // Save version 2 with a note.
  await page.getByRole('textbox', { name: 'Setup script' }).press('Control+End');
  await page.getByRole('textbox', { name: 'Setup script' }).pressSequentially('\ndotnet build');
  await page.getByRole('textbox', { name: /Change note/ }).fill('Build once');
  await page.getByRole('button', { name: 'Save version 2' }).click();
  await expect(page.getByText(/Version 2, saved by alice/)).toBeVisible();
  await expect(page.getByRole('list', { name: 'Setup script versions' })).toContainText('Build once');

  // Test the saved text: the workspace goes through the phases, with no terminal to open.
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText('Setting up')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Setup phases' })).toContainText('a91c3e2');
  await expect(page.getByRole('tab', { name: 'Terminal' })).toHaveCount(0);

  // The pass is recorded and the workspace deleted at once: no End test, no countdown, the result is reported.
  await expect(page.getByText('Last test passed, matches the saved script')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'End test' })).toHaveCount(0);

  // The stored log stays readable.
  await page.getByRole('button', { name: 'View log' }).click();
  await expect(page.getByText('Setup passed', { exact: true })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Setup phases' })).toContainText('3 installed');

  // The sidebar of the log keeps This test and Plugins, with no Limits section (#683).
  const panel = page.getByRole('complementary', { name: 'Test result' });
  await expect(panel.getByText('This test', { exact: true })).toBeVisible();
  await expect(panel.getByText('Plugins', { exact: true })).toBeVisible();
  await expect(panel.getByText('Limits', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Private package feeds need a secret')).toHaveCount(0);
});

test('find marks matches in the setup log and Copy all puts the log on the clipboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/runners?tab=script`);
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText('Last test passed, matches the saved script')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'View log' }).click();

  const log = page.getByRole('log', { name: 'Test workspace terminal' });
  await expect(log).toBeVisible();

  // Find: type a term, every match is marked, and Next moves the focused one.
  await page.getByRole('button', { name: 'Find in scrollback' }).click();
  const box = page.getByRole('searchbox', { name: 'Find in log' });
  await expect(box).toBeFocused();
  await box.fill('setup');
  const marks = log.locator('mark');
  const count = await marks.count();
  expect(count).toBeGreaterThan(0);
  await expect(page.getByText(`1 of ${count}`)).toBeVisible();
  await expect(marks.first()).toHaveAttribute('aria-current', 'true');
  await box.fill('no such text in the log');
  await expect(page.getByText('No matches')).toBeVisible();
  await expect(marks).toHaveCount(0);
  await page.getByRole('button', { name: 'Close find' }).click();
  await expect(box).toHaveCount(0);

  // Copy all: the clipboard holds the whole log.
  await page.getByRole('button', { name: 'Copy all' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(await log.evaluate((el) => Array.from(el.children, (row) => row.textContent ?? '').join('\n')));
  expect(copied.length).toBeGreaterThan(0);
});

// Runners: the Setup script tab of each runner (BR-23, BR-25, BR-27, BR-47). The drawn runner set is the mock store's
// seed: Default, GPU experiments, Large build, Nightly dependency check, Triage and the long-name runner. The store is
// lost on a full reload, so each test goes to another runner by clicking its row, then its tab.

const SETUP_TEST_SIZE_NOTE = "Setup tests run at this runner's size.";
const LONG_NAME = 'Nightly full regression with browser matrix and load';

const rowOf = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Runners list' }).getByRole('link', { name });
const versionsList = (page: Page) => page.getByRole('list', { name: 'Setup script versions' });
const editorOf = (page: Page) => page.getByRole('textbox', { name: 'Setup script' });
const versionOf = async (row: Locator) => Number(/setup v(\d+)/.exec(await row.innerText())?.[1]);

/** Opens a runner's row, then its Setup script tab (a row always opens on General). */
async function openScript(page: Page, name: RegExp) {
  await rowOf(page, name).click();
  await page.getByRole('tab', { name: 'Setup script' }).click();
  await expect(editorOf(page)).toBeVisible();
}

async function openRunners(page: Page) {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/runners?tab=script`);
  await expect(editorOf(page)).toBeVisible();
}

// The text a runner with no saved script starts from (issue #679), spelled out here: the script as the issue gives it.
const STARTER_SCRIPT = [
  '#!/usr/bin/env bash',
  "# Generic runner bootstrap: runs the repo's own setup script if it has one.",
  '# Set RUNNER_SETUP_SCRIPT to use a path other than scripts/runner-setup.sh.',
  'set -euo pipefail',
  '',
  'SETUP_REL="${RUNNER_SETUP_SCRIPT:-scripts/runner-setup.sh}"',
  '',
  '# Find the repo root: current checkout first, then the usual runner locations.',
  'ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"',
  'if [ -z "$ROOT" ] || [ ! -d "$ROOT" ]; then',
  '  ROOT=""',
  '  for d in "$PWD" /workspace /workspace/* "$HOME/work" "$HOME/repo"; do',
  '    if [ -f "$d/$SETUP_REL" ]; then',
  '      ROOT="$d"',
  '      break',
  '    fi',
  '  done',
  'fi',
  '',
  'if [ -n "$ROOT" ] && [ -f "$ROOT/$SETUP_REL" ]; then',
  '  echo "[bootstrap] found $ROOT/$SETUP_REL, running it"',
  '  cd "$ROOT"',
  '  bash "$SETUP_REL"',
  'else',
  '  echo "[bootstrap] $SETUP_REL not found (repo root: ${ROOT:-none}), skipping"',
  'fi',
  '',
].join('\n');

test('a runner with no saved script starts from the project-independent starter and saves it as version 1', async ({
  page,
}) => {
  await openRunners(page);
  await openScript(page, /^Triage/);
  await expect(
    page.getByText('No setup script: runs on this runner start the agent right after cloning.'),
  ).toBeVisible();
  await expect(editorOf(page)).toHaveValue(STARTER_SCRIPT);
  await expect(page.getByText(/A setup test gets only the secrets this script names/)).toBeVisible();

  await page.getByRole('button', { name: 'Save version 1' }).click();
  await expect(rowOf(page, /^Triage/)).toContainText('setup v1');
  await expect(versionsList(page).getByRole('listitem')).toHaveCount(1);
  await expect(editorOf(page)).toHaveValue(STARTER_SCRIPT);
});

test.describe('BR-23: a script version belongs to one runner', () => {
  test('BR-23: TC-23.1: saving a version on Large build advances its version and history', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    const n = await versionOf(rowOf(page, /^Large build/));
    await editorOf(page).press('Control+End');
    await editorOf(page).pressSequentially('\necho e2e');
    await page.getByRole('textbox', { name: /Change note/ }).fill('e2e');
    await page.getByRole('button', { name: `Save version ${n + 1}` }).click();
    await expect(versionsList(page).getByRole('listitem').first()).toContainText(`v${n + 1}`);
    await expect(versionsList(page).getByRole('listitem').first()).toContainText('e2e');
    await expect(rowOf(page, /^Large build/)).toContainText(`setup v${n + 1}`);
  });

  test('BR-23: TC-23.2: after Large build saves, Default keeps its version and history', async ({ page }) => {
    await openRunners(page);
    const m = await versionOf(rowOf(page, /^Default/));
    await openScript(page, /^Large build/);
    const n = await versionOf(rowOf(page, /^Large build/));
    await editorOf(page).press('Control+End');
    await editorOf(page).pressSequentially('\necho e2e');
    await page.getByRole('textbox', { name: /Change note/ }).fill('e2e');
    await page.getByRole('button', { name: `Save version ${n + 1}` }).click();
    await expect(rowOf(page, /^Large build/)).toContainText(`setup v${n + 1}`);

    await openScript(page, /^Default/);
    await expect(rowOf(page, /^Default/)).toContainText(`setup v${m}`);
    await expect(versionsList(page).getByRole('listitem').first()).toContainText(`v${m}`);
    await expect(versionsList(page)).not.toContainText(`v${m + 1}`);
    await expect(versionsList(page)).not.toContainText('e2e');
  });

  test('BR-23: TC-23.3: View on an older version of Large build shows that version of its script', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    const saved = await editorOf(page).inputValue();
    await editorOf(page).fill('echo a draft that is not any version');
    await versionsList(page).getByRole('button', { name: 'View version 1' }).click();
    await expect(editorOf(page)).toHaveValue(saved);
  });

  test('BR-23: TC-23.4: Restore on Large build adds a version there and leaves Default unchanged', async ({ page }) => {
    await openRunners(page);
    const m = await versionOf(rowOf(page, /^Default/));
    await openScript(page, /^Large build/);
    const n = await versionOf(rowOf(page, /^Large build/));
    await versionsList(page).getByRole('button', { name: 'Restore version 1' }).click();
    await expect(versionsList(page).getByRole('listitem').first()).toContainText('Restored from version 1');
    await expect(rowOf(page, /^Large build/)).toContainText(`setup v${n + 1}`);

    await openScript(page, /^Default/);
    await expect(rowOf(page, /^Default/)).toContainText(`setup v${m}`);
    await expect(versionsList(page)).not.toContainText('Restored from version');
    await expect(versionsList(page)).not.toContainText(`v${m + 1}`);
  });
});

test.describe("BR-25: the last-test banner is the open runner's", () => {
  test('BR-25: TC-25.1: Nightly dependency check shows that its last test failed', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^Nightly dependency check/);
    await expect(page.getByText('Last test failed', { exact: true })).toBeVisible();
  });

  test('BR-25: TC-25.2: Large build shows that its last test passed', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    await expect(page.getByText('Last test passed, matches the saved script', { exact: true })).toBeVisible();
  });

  test('BR-25: TC-25.3: GPU experiments, never tested, shows the not-tested banner with the setup test note', async ({
    page,
  }) => {
    await openRunners(page);
    await openScript(page, /^GPU experiments/);
    await expect(page.getByText('Not tested yet', { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        `Test runs the editor's script in a throwaway workspace with this runner's variables and secrets. ${SETUP_TEST_SIZE_NOTE}`,
      ),
    ).toBeVisible();
  });

  test('BR-25: TC-25.4: the long-name runner shows that its last test passed and the script changed since', async ({
    page,
  }) => {
    await openRunners(page);
    await openScript(page, new RegExp(`^${LONG_NAME}`));
    await expect(page.getByText('Last test passed, but the script changed since', { exact: true })).toBeVisible();
  });
});

test.describe('BR-27: the Plugins panel is the same on every runner', () => {
  test('BR-27: TC-27.1: Large build shows the project plugins and "Same for every runner"', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    const panel = page.getByRole('complementary', { name: 'Plugins and history' });
    await expect(panel.getByText('Same for every runner')).toBeVisible();
    await expect(panel.getByText('superpowers')).toBeVisible();
  });

  test('BR-27: TC-27.2: Default lists the same plugins as Large build, with "Same for every runner"', async ({
    page,
  }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    const panel = page.getByRole('complementary', { name: 'Plugins and history' });
    await expect(panel.getByText('superpowers')).toBeVisible();
    const plugins = await panel.getByRole('list').first().innerText();

    await openScript(page, /^Default/);
    await expect(panel.getByText('Same for every runner')).toBeVisible();
    // innerText on both sides: toHaveText compares textContent, which has no line breaks.
    await expect(async () => {
      expect(await panel.getByRole('list').first().innerText()).toBe(plugins);
    }).toPass();
  });
});

test.describe("BR-47: setup tests run at the runner's own size", () => {
  test("BR-47: TC-47.1: Large build, with a last test, says setup tests run at this runner's size", async ({
    page,
  }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    await expect(
      page.getByText(new RegExp(`Runs on this runner use the saved version.*${SETUP_TEST_SIZE_NOTE}$`)),
    ).toBeVisible();
  });

  test('BR-47: TC-47.2: GPU experiments, untested, includes the note in its not-tested banner', async ({ page }) => {
    await openRunners(page);
    await openScript(page, /^GPU experiments/);
    await expect(page.getByText(SETUP_TEST_SIZE_NOTE)).toBeVisible();
  });

  test('BR-47: TC-47.3: testing Large build shows Runner "Large build" and its own Size "4 cores · 8 GB"', async ({
    page,
  }) => {
    await openRunners(page);
    await openScript(page, /^Large build/);
    await page.getByRole('button', { name: 'Test setup' }).click();
    const facts = page.getByRole('complementary', { name: 'Test result' });
    await expect(facts.getByText('Runner', { exact: true })).toBeVisible();
    await expect(facts.getByText('Large build', { exact: true })).toBeVisible();
    await expect(facts.getByText('Size', { exact: true })).toBeVisible();
    await expect(facts.getByText('4 cores · 8 GB', { exact: true })).toBeVisible();
    await expect(facts.getByText('Platform default', { exact: true })).toHaveCount(0);
  });
});
