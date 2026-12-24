import { expect, test, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { ORG, answerJson, seedShell, startSignedOut } from './mock';

/**
 * Step 1 asks for the project's name only (BR-22): creating the project opens its Connections page, and the
 * wizard goes on from the project list ("Resume setup for <name>"). The mock keeps a project until the page reloads, so
 * the way back to the wizard is in-app.
 */
async function createProject(page: Page, name = 'demo') {
  await page.getByRole('textbox', { name: 'Project name' }).fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/desk\/connections$/);
}

async function resumeSetup(page: Page, name = 'demo') {
  await page
    .getByRole('link', { name: /all projects/i })
    .first()
    .click();
  await page.getByRole('link', { name: `Resume setup for ${name}` }).click();
  await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();
}

/** From a new wizard: name the project, create it, and come back to step 2, the agent. */
async function openAgentStep(page: Page) {
  await page.goto(`/o/${ORG}/projects/new/repo`);
  await createProject(page);
  await resumeSetup(page);
}

test('sign in with GitHub, set up a project in five steps and land on its runs', async ({ page }) => {
  await startSignedOut(page);
  await page.goto(`/o/${ORG}/projects/new/repo`);

  // Signed out: the guard sends us to sign-in, keeping where we were going.
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByRole('button', { name: 'Sign in with GitHub' }).click();

  // Step 1: the name only. The project opens on Repository and board; the wizard goes on from the project list.
  await expect(page.getByRole('heading', { name: 'Name your project', level: 1 })).toBeVisible();
  await expect(page.getByText('Step 1 of 5')).toBeVisible();
  await createProject(page);
  await resumeSetup(page);

  // Step 2: the agent (nothing is picked on a first visit).
  await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();
  await expect(page.getByText('Step 2 of 5')).toBeVisible();
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  await page.getByRole('button', { name: 'Continue' }).click();

  // Step 3: prepare the workspace (optional). The starter script is saved as version 1.
  await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
  await expect(page.getByText('Step 3 of 5, optional')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Setup script' })).toHaveValue(/scripts\/runner-setup\.sh/);
  await page.getByRole('button', { name: 'Save and continue' }).click();

  // Step 4: skill templates (both picked by default). The project has no repository yet, so committing them is refused.
  await expect(page.getByRole('heading', { name: 'Start from skill templates', level: 1 })).toBeVisible();
  await expect(page.getByText('Step 4 of 5, optional')).toBeVisible();
  await page.getByRole('button', { name: 'Commit 2 skills and continue' }).click();
  await expect(page.getByText('This project has no repository connected.')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();

  // Step 5: the first rule (prefilled /code-build plus the /code-review follow-up).
  await expect(page.getByRole('heading', { name: 'Add your first spawner', level: 1 })).toBeVisible();
  await expect(page.getByText('Step 5 of 5')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Command' })).toHaveValue('code-build');
  await page.getByRole('button', { name: 'Save spawners and finish' }).click();

  // Ready: the summary of what was set up.
  await expect(page.getByRole('heading', { name: 'Trigger your first run from GitHub', level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/new\/ready\?project=/);
  const summary = page.getByRole('main');
  await expect(summary.getByRole('definition').filter({ hasText: '/code-build' })).toBeVisible();

  // The saved script was never tested: a warning, not a block.
  await expect(page.getByText('The setup script of runner Default has not passed a test yet')).toBeVisible();

  // The token never shows again.
  await expect(page.getByText('sk-ant-oat01-e2e-not-a-real-token')).toHaveCount(0);

  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/runs$`));
  await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch project, currently demo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'All 0' })).toBeVisible();
});

test('a failing setup test warns on the Ready step and does not block going to runs', async ({ page }) => {
  await openAgentStep(page);
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  await page.getByRole('button', { name: 'Continue' }).click();

  // The mock fails a script with a line `exit <non-zero>`.
  await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.click();
  await editor.press('ControlOrMeta+A');
  await editor.pressSequentially('exit 1');
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText('Setup failed')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Save and continue' }).click();

  await page.getByRole('button', { name: 'Skip' }).click();
  await page.getByRole('button', { name: 'Save spawners and finish' }).click();

  await expect(page.getByRole('heading', { name: 'Trigger your first run from GitHub', level: 1 })).toBeVisible();
  await expect(page.getByText('The last setup test of runner Default failed')).toBeVisible();
  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/runs$`));
});

test('TC-40.4: skipping the workspace, skills and first spawner steps still finishes setup, and Ready says no spawner yet', async ({
  page,
}) => {
  await openAgentStep(page);
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByText('Step 3 of 5, optional')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByText('Step 4 of 5, optional')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByText('Step 5 of 5, optional')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'Add first rule' }).getByText('optional')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();

  // Ready, with no rule: an empty state that points to adding one.
  await expect(page).toHaveURL(/\/new\/ready\?project=/);
  await expect(page.getByRole('heading', { name: 'Add a spawner to trigger runs', level: 1 })).toBeVisible();
  await expect(page.getByText('Project ready')).toBeVisible();
  await expect(page.getByText('No spawner yet')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add a spawner' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/runs$`));
});

test('the Ready step of a mixed project shows a trigger row per side and a listening line naming each side', async ({
  page,
}) => {
  // invoicer-api: the board on Webhook (hook registered), the repository on another connection, Polling every 10 min.
  await seedShell(page, 'webhookMixed');
  // The board's hook is registered and has heard no comment yet; the repository was checked by its poll.
  const mixed = triggerSideFixtures['mixed'];
  if (!mixed) throw new Error('no per-side fixture named mixed');
  await answerJson(page, [
    {
      path: '^/api/projects/[^/]+/connection$',
      body: { ...mixed, webhook: { lastEventAt: null, lastEventAction: null } },
    },
  ]);
  await page.goto(`/o/${ORG}/projects/new/ready?project=${ids.project.invoicerApi}`);

  await expect(page.getByRole('heading', { name: 'Trigger your first run from GitHub', level: 1 })).toBeVisible();
  const repository = page.getByText('Repository trigger', { exact: true });
  const board = page.getByText('Board trigger', { exact: true });
  await expect(repository).toBeVisible();
  await expect(board).toBeVisible();
  await expect(repository.locator('xpath=following::*[1]')).toContainText('Polling');
  await expect(repository.locator('xpath=following::*[1]')).toContainText('10 min');
  await expect(board.locator('xpath=following::*[1]')).toContainText('Webhook');

  const listening = page.getByText('Listening for your first command').locator('xpath=ancestor::*[1]');
  await expect(listening).toContainText('Board: Webhook set up, no comment yet.');
  await expect(listening).toContainText('Repository: last checked');
  await expect(listening).toContainText('(polling)');
});

/** From a new wizard to step 5, the first spawner: the agent is added, the workspace and skill steps are skipped. */
async function openSpawnerStep(page: Page) {
  await openAgentStep(page);
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Step 3 of 5, optional')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByText('Step 4 of 5, optional')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByRole('heading', { name: 'Add your first spawner', level: 1 })).toBeVisible();
}

test.describe('BR-40: setup says spawner', () => {
  test('TC-40.1: the spawner step says spawner, never routing rule', async ({ page }) => {
    await openSpawnerStep(page);
    await expect(page.getByText('Also add the follow-up spawner')).toBeVisible();
    await expect(page.getByText(/routing rule/i)).toHaveCount(0);
  });

  test('TC-40.2: the step fixes When to By command, with no switch to On a schedule', async ({ page }) => {
    await openSpawnerStep(page);
    await expect(page.getByRole('textbox', { name: 'Command' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'On a schedule' })).toHaveCount(0);
    await expect(page.getByRole('radio', { name: 'By command' })).toHaveCount(0);
  });

  test('TC-40.3: the spawner the step creates is listed under By command', async ({ page }) => {
    await openSpawnerStep(page);
    await page.getByRole('textbox', { name: 'Command' }).fill('update-wiki');
    await page.getByRole('button', { name: 'Save spawners and finish' }).click();
    await expect(page).toHaveURL(/\/new\/ready\?project=/);

    await page.getByRole('link', { name: 'Go to runs' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/runs$`));
    await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Spawners' }).click();
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await page.getByRole('tab', { name: 'By command', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Edit spawner .*update-wiki/ })).toBeVisible();
  });
});

const collapseMenu = (page: Page) => page.getByRole('button', { name: 'Collapse menu' });
const expandMenu = (page: Page) => page.getByRole('button', { name: 'Expand menu' });
const exitSetup = (page: Page) => page.getByRole('link', { name: 'Exit setup' });
const progress = (page: Page) => page.getByRole('complementary', { name: 'Setup progress' });

/** Wizard step 1 saved with project "demo": the agent step is open. Client-side navigation only (a reload reseeds). */
async function startWizard(page: Page) {
  await page.goto(`/o/${ORG}/projects`);
  await page.getByRole('link', { name: 'New project' }).click();
  await expect(page.getByRole('heading', { name: 'Name your project', level: 1 })).toBeVisible();
}

async function saveRepoAndAgent(page: Page) {
  await createProject(page);
  await resumeSetup(page);
  await page.getByRole('radio', { name: 'Claude Code' }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
}

test.describe('BR-36: the stepper replaces the side menu', () => {
  for (const width of [1024, 1440]) {
    test(`TC-36.1: at ${width} the stepper is open with no section menu, tabs or collapse control`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await startWizard(page);
      await expect(progress(page)).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Organization menu' })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: 'Organization sections' })).toHaveCount(0);
      await expect(collapseMenu(page)).toHaveCount(0);
      await expect(expandMenu(page)).toHaveCount(0);
    });
  }

  test('TC-36.2 and TC-36.3: the wizard has no repository step (BR-22), and a menu collapsed on Projects does not collapse the stepper and is still collapsed after Exit setup', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(`/o/${ORG}/projects`);
    await collapseMenu(page).click();
    await expect(expandMenu(page)).toBeVisible();
    await page.getByRole('link', { name: 'New project' }).click();
    await expect(page.getByRole('heading', { name: 'Name your project', level: 1 })).toBeVisible();
    await expect(progress(page)).toBeVisible();
    await expect(progress(page).getByText('Connect repository')).toHaveCount(0);
    for (const label of ['Add agent', 'Prepare workspace', 'Add skills', 'Add first rule']) {
      await expect(progress(page).getByRole('listitem').filter({ hasText: label })).toBeVisible();
    }
    await expect(expandMenu(page)).toHaveCount(0);
    await exitSetup(page).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    await expect(expandMenu(page)).toBeVisible();
  });

  test('TC-36.4: an expanded menu is still expanded after the wizard and Exit setup', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(`/o/${ORG}/projects`);
    await expect(collapseMenu(page)).toBeVisible();
    await page.getByRole('link', { name: 'New project' }).click();
    await expect(progress(page)).toBeVisible();
    await exitSetup(page).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    await expect(collapseMenu(page)).toBeVisible();
  });
});

test.describe('BR-37: Exit setup', () => {
  test('TC-37.1: Exit setup on step 3 asks no confirm, opens Projects, and resuming shows the saved steps', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await startWizard(page);
    await saveRepoAndAgent(page);
    let dialogs = 0;
    page.on('dialog', (d) => {
      dialogs += 1;
      void d.dismiss();
    });
    await exitSetup(page).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    expect(dialogs).toBe(0);
    await page.getByRole('link', { name: 'Resume setup for demo' }).click();
    await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Back' }).click();
    await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Claude Code' })).toBeChecked();
    await page.getByRole('link', { name: 'Back' }).click();
    await expect(page.getByRole('heading', { name: 'Name your project', level: 1 })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('demo');
  });

  test('TC-37.2: at 1024 Exit setup is in the stepper column once, the label is above the title, and there is no header row', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await startWizard(page);
    await expect(exitSetup(page)).toHaveCount(1);
    await expect(progress(page).getByRole('link', { name: 'Exit setup' })).toBeVisible();
    const label = page.getByText('Step 1 of 5');
    await expect(label).toHaveCount(1);
    const labelBox = await label.boundingBox();
    const titleBox = await page.getByRole('heading', { name: 'Name your project', level: 1 }).boundingBox();
    expect(labelBox && titleBox && labelBox.y < titleBox.y).toBe(true);
    // The label is not on the same line as Exit setup: there is no header row.
    const exitBox = await exitSetup(page).boundingBox();
    expect(labelBox && exitBox && Math.abs(labelBox.y - exitBox.y) > 8).toBe(true);
  });

  for (const width of [1023, 390]) {
    test(`TC-37.3: at ${width} a header row holds Step N of M and Exit setup, neither repeated, and Exit setup opens Projects`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await startWizard(page);
      await saveRepoAndAgent(page);
      const label = page.getByText('Step 3 of 5, optional');
      await expect(label).toHaveCount(1);
      await expect(exitSetup(page)).toHaveCount(1);
      const labelBox = await label.boundingBox();
      const exitBox = await exitSetup(page).boundingBox();
      expect(labelBox && exitBox && Math.abs(labelBox.y - exitBox.y) < 20).toBe(true);
      await page.getByRole('button', { name: 'Open menu' }).click();
      const drawer = progress(page);
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole('link', { name: 'Exit setup' })).toHaveCount(0);
      await expect(drawer.getByText(/^Step \d of 5/)).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(exitSetup(page)).toHaveCount(1);
      await exitSetup(page).click();
      await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    });
  }

  test('TC-37.4: at the final Project ready step at 390 the row holds only Exit setup and it opens Projects', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await startWizard(page);
    await saveRepoAndAgent(page);
    await page.getByRole('button', { name: 'Save and continue' }).click();
    // The new project has no repository yet, so the templates cannot be committed: skip them.
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByRole('button', { name: 'Save spawners and finish' }).click();
    await expect(page.getByText('Project ready')).toBeVisible();
    await expect(page.getByText(/^Step \d of 5/)).toHaveCount(0);
    await expect(exitSetup(page)).toHaveCount(1);
    // The row above the content holds only Exit setup: nothing else is on its line.
    const row = await exitSetup(page).boundingBox();
    const heading = await page.getByText('Project ready').boundingBox();
    expect(row && heading && row.y + row.height <= heading.y).toBe(true);
    const inRow = await page
      .getByRole('main')
      .locator('a, button, span, b')
      .evaluateAll(
        (els, y) => els.filter((e) => Math.abs(e.getBoundingClientRect().y - y) < 6).map((e) => e.textContent),
        row?.y ?? 0,
      );
    expect(inRow.filter((t) => t && t.trim() !== '' && t.trim() !== 'Exit setup')).toEqual([]);
    await exitSetup(page).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
  });
});

/** From the wizard's last step, finish (every optional step skipped) and open the project's Runners page in the app. */
async function finishAndOpenRunners(page: Page) {
  await expect(page).toHaveURL(/\/new\/ready\?project=/);
  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/[0-9a-f-]+/runs$`));
  await page
    .getByRole('navigation', { name: 'Project menu' })
    .getByRole('link', { name: /^Runners/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
}

const runnersList = (page: Page) => page.getByRole('navigation', { name: 'Runners list' });

test.describe('BR-34: the wizard spawner step has no runner choice (runners spec)', () => {
  test('BR-34: TC-34.1: the spawner step has no Where section and no runner choice', async ({ page }) => {
    await openSpawnerStep(page);
    await expect(page.getByRole('heading', { name: 'Where', exact: true })).toHaveCount(0);
    await expect(page.getByText('The runner each run starts on')).toHaveCount(0);
    await expect(page.getByRole('radio', { name: /^Project default/ })).toHaveCount(0);
  });

  test('BR-34: TC-34.2: the spawner the wizard made shows no runner chip and has Project default picked', async ({
    page,
  }) => {
    await openSpawnerStep(page);
    await page.getByRole('textbox', { name: 'Command' }).fill('update-wiki');
    await page.getByRole('button', { name: 'Save spawners and finish' }).click();
    await expect(page).toHaveURL(/\/new\/ready\?project=/);
    await page.getByRole('link', { name: 'Go to runs' }).click();
    await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Spawners' }).click();
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();

    const open = page.getByRole('button', { name: /^Edit spawner .*update-wiki/ });
    await expect(open).toBeVisible();
    const row = open.locator('xpath=ancestor::div[contains(@class, "ruleRow")][1]');
    await expect(row).not.toContainText(/Runner /);
    await open.click();
    const pane = page.getByRole('complementary', { name: 'Edit spawner' });
    await expect(pane.getByRole('radio', { name: /^Project default/ })).toBeChecked();
  });
});

test.describe('BR-54: the wizard writes the default runner (runners spec)', () => {
  test('BR-54: TC-54.1: the runner size set in the Add agent step lands on the only runner, Default', async ({
    page,
  }) => {
    await openAgentStep(page);
    await page.getByRole('radio', { name: 'Claude Code' }).check();
    await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
    await page.getByLabel('CPU (cores)', { exact: true }).fill('3');
    await page.getByLabel('Memory (GB)', { exact: true }).fill('6');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Step 3 of 5, optional')).toBeVisible();
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByRole('button', { name: 'Skip' }).click();

    await finishAndOpenRunners(page);
    const rows = runnersList(page).getByRole('link');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Default');
    await expect(rows.first()).toContainText('3 cores · 6 GB');
  });

  test('BR-54: TC-54.2: the setup script saved in Prepare workspace is Default setup version 1', async ({ page }) => {
    await openAgentStep(page);
    await page.getByRole('radio', { name: 'Claude Code' }).check();
    await page.getByRole('textbox', { name: 'Token' }).fill('sk-ant-oat01-e2e-not-a-real-token');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible();
    const editor = page.getByRole('textbox', { name: 'Setup script' });
    await editor.click();
    await editor.press('ControlOrMeta+A');
    await editor.pressSequentially('echo hello e2e');
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page.getByText('Step 4 of 5, optional')).toBeVisible();
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByRole('button', { name: 'Skip' }).click();

    await finishAndOpenRunners(page);
    const row = runnersList(page).getByRole('link', { name: /^Default/ });
    await expect(row).toContainText('setup v1');
    await page.getByRole('tab', { name: 'Setup script' }).click();
    await expect(page.getByRole('textbox', { name: 'Setup script' })).toHaveValue(/^echo hello e2e\n?$/);
  });
});
